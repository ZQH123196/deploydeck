import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { ConfigError } from '../errors.js'
import type { ConsoleAccessStatus } from '../console/access-gate.js'
import type { ConsolePageInventory } from './page-inventory.js'
import type { PageOccupant } from './page-coordinator.js'

/**
 * deploydeck 常驻服务的 HTTP 端口。
 *
 * 对外入口：
 *
 * - `GET /v1/health`：服务在不在。
 * - `POST /v1/exec`：执行一条命令，按行返回输出与退出码。
 * - `GET /v1/access/status`：读控制台访问额度。
 * - `POST /v1/access/permit`：追加一次固定许可额度。
 * - `GET /v1/pages`：列出浏览器标签页。只读。
 * - `POST /v1/kill`：中止当前占用控制台页面的命令或执行。
 *
 * 传输格式：每行一个 JSON 对象，`stream` 帧带输出，`exit` 帧带退出码。
 * 客户端拿到的东西与本地执行完全相同。
 */

export interface ExecInput {
  readonly argv: readonly string[]
  readonly cwd: string
  readonly write: (stream: 'stdout' | 'stderr', text: string) => void
}

/** 执行一条命令，返回退出码。 */
export type ExecExecutor = (input: ExecInput) => Promise<number>

export interface ServiceMeta {
  readonly version: string
  readonly startedAt: string
}

export interface StartServiceOptions {
  readonly host: string
  readonly port: number
  readonly meta: ServiceMeta
  readonly execute: ExecExecutor
  /** 控制台访问额度。缺省时不暴露额度端点。 */
  readonly access?: AccessControl
  /** 标签页清单。缺省时不暴露清单端点。 */
  readonly pages?: PagesControl
  /** 中止当前占用者。缺省时不暴露 kill 端点。 */
  readonly kill?: KillControl
}

export interface AccessControl {
  status(): Promise<ConsoleAccessStatus>
  /** 追加一次固定额度。每次固定 +1000，调用方不能指定数量。 */
  permit(): Promise<ConsoleAccessStatus>
}

export interface PagesControl {
  list(): Promise<ConsolePageInventory>
}

export interface KillControl {
  /** 没有占用者时返回 null。 */
  kill(): PageOccupant | null
}

export interface ServiceHandle {
  /** 实际监听地址。端口给 0 时由系统分配，这里回真实的那个。 */
  readonly url: string
  close(): Promise<void>
}

/** 请求体上限。命令行参数不会接近这个量级，超过即视为错误请求。 */
const MAX_REQUEST_BODY_BYTES = 1024 * 1024

interface ExecRequestBody {
  readonly argv: readonly string[]
  readonly cwd: string
}

class HttpError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

export async function startHttpService(options: StartServiceOptions): Promise<ServiceHandle> {
  const server = createServer((request, response) => {
    void handleRequest(request, response, options).catch((error: unknown) => {
      writeErrorResponse(response, error)
    })
  })

  await new Promise<void>((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException): void => {
      if (error.code === 'EADDRINUSE') {
        reject(
          new ConfigError(
            `端口 ${String(options.port)} 已被占用，服务未启动。先停掉占用者，或换 DEPLOYDECK_SERVICE_PORT。`,
          ),
        )
        return
      }
      reject(error)
    }
    server.once('error', onError)
    server.listen(options.port, options.host, () => {
      server.off('error', onError)
      resolve()
    })
  })

  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : options.port
  const host = options.host === '0.0.0.0' || options.host === '::' ? '127.0.0.1' : options.host
  const bracketHost = host.includes(':') ? `[${host}]` : host

  return {
    url: `http://${bracketHost}:${String(port)}`,
    close: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      })
    },
  }
}

async function handleRequest(
  request: IncomingMessage,
  response: ServerResponse,
  options: StartServiceOptions,
): Promise<void> {
  const url = new URL(request.url ?? '/', 'http://localhost')

  if (request.method === 'GET' && url.pathname === '/v1/health') {
    writeJson(response, 200, {
      status: 'ok',
      pid: process.pid,
      version: options.meta.version,
      startedAt: options.meta.startedAt,
    })
    return
  }

  if (request.method === 'POST' && url.pathname === '/v1/exec') {
    await handleExec(request, response, options)
    return
  }

  if (request.method === 'GET' && url.pathname === '/v1/access/status') {
    if (options.access === undefined) {
      throw new HttpError(404, 'NOT_FOUND', '没有配置访问额度。')
    }
    writeJson(response, 200, await options.access.status())
    return
  }

  if (request.method === 'POST' && url.pathname === '/v1/access/permit') {
    if (options.access === undefined) {
      throw new HttpError(404, 'NOT_FOUND', '没有配置访问额度。')
    }
    assertPermitBody(await readBody(request))
    writeJson(response, 200, await options.access.permit())
    return
  }

  if (request.method === 'GET' && url.pathname === '/v1/pages') {
    if (options.pages === undefined) {
      throw new HttpError(404, 'NOT_FOUND', '没有配置标签页清单。')
    }
    writeJson(response, 200, await options.pages.list())
    return
  }

  if (request.method === 'POST' && url.pathname === '/v1/kill') {
    if (options.kill === undefined) {
      throw new HttpError(404, 'NOT_FOUND', '没有配置中止入口。')
    }
    const occupant = options.kill.kill()
    writeJson(response, 200, { killed: occupant !== null, occupant })
    return
  }

  throw new HttpError(404, 'NOT_FOUND', `没有这个入口：${request.method ?? '?'} ${url.pathname}`)
}

/**
 * 许可端点不接受自定义额度。
 *
 * 判据：ADR-0003 规定每次许可固定 +1000。允许调用方传数量，等于把额度上限交给调用方。
 * 空体与 `{}` 合法；出现任何字段即拒绝，避免静默忽略一个看起来生效的参数。
 */
function assertPermitBody(text: string): void {
  if (text.trim().length === 0) {
    return
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new HttpError(400, 'CONFIG_INVALID', '请求体不是合法 JSON。')
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new HttpError(400, 'CONFIG_INVALID', '请求体必须是对象。')
  }
  if (Object.keys(parsed).length > 0) {
    throw new HttpError(
      400,
      'CONFIG_INVALID',
      'permit 每次固定追加 1000 次额度，不接受 count 或其他字段。',
    )
  }
}

async function handleExec(
  request: IncomingMessage,
  response: ServerResponse,
  options: StartServiceOptions,
): Promise<void> {
  const body = parseExecBody(await readBody(request))
  response.writeHead(200, {
    'content-type': 'application/x-ndjson; charset=utf-8',
    'cache-control': 'no-store',
  })

  // 客户端断开后继续写会触发未处理的 error 事件，把服务打挂。
  // 命令本身继续跑：它的收尾逻辑（关机、写账本）不能因为人关了终端而停。
  let clientGone = false
  response.on('close', () => {
    clientGone = true
  })
  response.on('error', () => {
    clientGone = true
  })
  const write = (stream: 'stdout' | 'stderr', text: string): void => {
    if (clientGone || response.writableEnded || response.destroyed) {
      return
    }
    response.write(`${JSON.stringify({ type: 'stream', stream, text })}\n`)
  }

  let code: number
  try {
    code = await options.execute({ argv: body.argv, cwd: body.cwd, write })
  } catch (error: unknown) {
    write('stderr', `[UNEXPECTED] ${error instanceof Error ? error.message : String(error)}\n`)
    code = 1
  }

  if (!clientGone && !response.writableEnded) {
    response.end(`${JSON.stringify({ type: 'exit', code })}\n`)
  }
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
    size += buffer.length
    if (size > MAX_REQUEST_BODY_BYTES) {
      throw new HttpError(413, 'CONFIG_INVALID', '请求体超过 1 MiB。')
    }
    chunks.push(buffer)
  }
  return Buffer.concat(chunks).toString('utf8')
}

function parseExecBody(text: string): ExecRequestBody {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new HttpError(400, 'CONFIG_INVALID', '请求体不是合法 JSON。')
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new HttpError(400, 'CONFIG_INVALID', '请求体必须是对象。')
  }
  const record = parsed as Record<string, unknown>
  const argv = record['argv']
  const cwd = record['cwd']
  if (!Array.isArray(argv) || argv.length === 0 || argv.some((item) => typeof item !== 'string')) {
    throw new HttpError(400, 'CONFIG_INVALID', 'argv 必须是非空字符串数组。')
  }
  if (typeof cwd !== 'string' || cwd.length === 0) {
    throw new HttpError(400, 'CONFIG_INVALID', 'cwd 必须是非空字符串。')
  }
  return { argv: argv as string[], cwd }
}

function writeJson(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  response.end(`${JSON.stringify(value)}\n`)
}

function writeErrorResponse(response: ServerResponse, error: unknown): void {
  if (response.headersSent) {
    response.end()
    return
  }
  if (error instanceof HttpError) {
    writeJson(response, error.status, { error: { code: error.code, message: error.message } })
    return
  }
  writeJson(response, 500, {
    error: {
      code: 'UNEXPECTED',
      message: error instanceof Error ? error.message : String(error),
    },
  })
}
