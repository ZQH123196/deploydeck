import { createRequire } from 'node:module'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import fastifyStatic from '@fastify/static'
import fastifyWebsocket from '@fastify/websocket'
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify'
import type { ConsoleAccessStatus } from '../console/access-gate.js'
import { ConfigError } from '../errors.js'
import type { Logger } from '../logging/logger.js'
import type { SshShellPort } from '../ssh/ports.js'
import type { ConsolePageInventory } from './page-inventory.js'
import type { PageOccupant } from './page-coordinator.js'
import { HttpError, errorPayload, toHttpError } from './http-errors.js'
import { createPtyManager, type PtyManager } from './pty-manager.js'
import { MAX_PTY_WS_PAYLOAD_BYTES } from './pty-protocol.js'
import { registerRestRoutes } from './rest-routes.js'
import type { RestApi } from './rest-api.js'
import { registerMcpRoutes, type McpHttpService } from './mcp-http.js'

/**
 * deploydeck 常驻服务的 HTTP / WebSocket 端口。
 *
 * 对外入口：
 *
 * - `GET /v1/health`：服务在不在。
 * - `POST /v1/exec`：执行一条命令，按行返回输出与退出码。
 * - `GET /v1/access/status`：读控制台访问额度。
 * - `POST /v1/access/permit`：追加一次固定许可额度。
 * - `GET /v1/pages`：列出浏览器标签页。只读。
 * - `POST /v1/kill`：中止当前占用控制台页面的命令或执行。
 * - `GET /v1/instances/:instanceId/pty`：WebSocket 直连实例交互式 PTY。
 * - `GET /terminal`：最小 Web 终端页面（xterm.js）。
 *
 * 传输格式：`/v1/exec` 每行一个 JSON 对象，`stream` 帧带输出，`exit` 帧带退出码。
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

/** Web PTY 服务配置。 */
export interface PtyServiceOptions {
  /** 已接入服务端凭据/known-hosts 的交互式 shell 入口。 */
  readonly provider: SshShellPort
  /** 并发、空闲与最长会话限制。缺省见 DEFAULT_PTY_SERVICE_LIMITS。 */
  readonly limits?: {
    readonly maxSessions?: number
    readonly idleTimeoutMs?: number
    readonly sessionTimeoutMs?: number
  }
  /** 允许的浏览器 Origin 精确列表。缺省按实际监听地址生成回环白名单。 */
  readonly allowedOrigins?: readonly string[]
  readonly logger?: Logger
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
  /** Web PTY。缺省时不暴露 `/v1/instances/:instanceId/pty`。 */
  readonly pty?: PtyServiceOptions
  /** 资源型 REST API。缺省时不注册 `/v1/profiles` 等新入口。 */
  readonly api?: RestApi
  /** MCP Streamable HTTP 入口（/mcp、/v1/mcp/status）。 */
  readonly mcp?: McpHttpService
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

/** 页面与 xterm 静态资源根目录（源码与构建产物均在模块同级的 web/ 下）。 */
const WEB_ROOT = fileURLToPath(new URL('./web', import.meta.url))

interface ExecRequestBody {
  readonly argv: readonly string[]
  readonly cwd: string
}

function sendJsonError(reply: FastifyReply, status: number, code: string, message: string): void {
  void reply.code(status).send(errorPayload(new HttpError(status, code, message)))
}

function resolveLoopbackOrigins(host: string, port: number): readonly string[] {
  const hosts = new Set<string>(['127.0.0.1', 'localhost', '[::1]'])
  if (host !== '0.0.0.0' && host !== '::') {
    const normalized = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
    hosts.add(normalized)
  }
  return [...hosts].map((item) => `http://${item}:${String(port)}`)
}

function bodyTextOf(request: FastifyRequest): string {
  const body = request.body
  if (typeof body === 'string') {
    return body
  }
  if (Buffer.isBuffer(body)) {
    return body.toString('utf8')
  }
  if (body === undefined || body === null) {
    return ''
  }
  return String(body)
}

export async function startHttpService(options: StartServiceOptions): Promise<ServiceHandle> {
  const app = Fastify({
    logger: false,
    bodyLimit: MAX_REQUEST_BODY_BYTES,
    forceCloseConnections: true,
  })

  let allowedOrigins = new Set<string>(
    options.pty?.allowedOrigins ??
      (options.port === 0 ? [] : resolveLoopbackOrigins(options.host, options.port)),
  )
  let ptyManager: PtyManager | undefined

  // 现有 API 不约束 Content-Type（curl 不带时也工作），错误格式要求 HTTP 400/413
  // 返回 {error:{code:"CONFIG_INVALID",message:...}}，所以这里统一收成字符串，由各
  // 路由自行按既有规则解析 JSON 与校验字段。
  app.removeContentTypeParser('application/json')
  app.addContentTypeParser('*', { parseAs: 'string' }, (_request, body, done) => {
    done(null, body)
  })

  // 对改变状态的浏览器跨源请求保持与 Web PTY 一致的 Origin 白名单策略：
  // 浏览器跨站 POST 会带 Origin；非浏览器客户端（curl/CLI）不带，仍允许本机调用。
  app.addHook('onRequest', async (request) => {
    if (request.method === 'GET' || request.method === 'HEAD' || request.method === 'OPTIONS') {
      return
    }
    const origin = request.headers.origin
    if (typeof origin === 'string' && !allowedOrigins.has(origin)) {
      throw new HttpError(403, 'FORBIDDEN_ORIGIN', '请求 Origin 不在允许列表内。')
    }
  })

  await app.register(fastifyWebsocket, {
    options: { maxPayload: MAX_PTY_WS_PAYLOAD_BYTES },
  })
  await app.register(fastifyStatic, {
    root: WEB_ROOT,
    prefix: '/ui/terminal/',
    decorateReply: true,
    cacheControl: false,
  })
  {
    const require = createRequire(import.meta.url)
    await app.register(fastifyStatic, {
      root: dirname(require.resolve('@xterm/xterm/package.json')),
      prefix: '/vendor/xterm/',
      decorateReply: false,
      cacheControl: false,
    })
    await app.register(fastifyStatic, {
      root: dirname(require.resolve('@xterm/addon-fit/package.json')),
      prefix: '/vendor/addon-fit/',
      decorateReply: false,
      cacheControl: false,
    })
  }

  app.setNotFoundHandler((request, reply) => {
    const path = request.url.split('?')[0] ?? '/'
    sendJsonError(reply, 404, 'NOT_FOUND', `没有这个入口：${request.method} ${path}`)
  })

  app.setErrorHandler((error, _request, reply) => {
    if (reply.sent) {
      return
    }
    const statusCode = (error as { statusCode?: number }).statusCode
    const code = (error as { code?: string }).code
    if (statusCode === 413 || code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
      sendJsonError(reply, 413, 'CONFIG_INVALID', '请求体超过 1 MiB。')
      return
    }
    const httpError = toHttpError(error)
    void reply.code(httpError.status).send(errorPayload(httpError))
  })

  app.get('/v1/health', async () => ({
    status: 'ok',
    pid: process.pid,
    version: options.meta.version,
    startedAt: options.meta.startedAt,
  }))

  app.post('/v1/exec', async (request, reply) => {
    const body = parseExecBody(bodyTextOf(request))
    const response = reply.raw
    reply.hijack()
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
  })

  app.get('/v1/access/status', async () => {
    if (options.access === undefined) {
      throw new HttpError(404, 'NOT_FOUND', '没有配置访问额度。')
    }
    return await options.access.status()
  })

  app.post('/v1/access/permit', async (request) => {
    if (options.access === undefined) {
      throw new HttpError(404, 'NOT_FOUND', '没有配置访问额度。')
    }
    assertPermitBody(bodyTextOf(request))
    return await options.access.permit()
  })

  app.get('/v1/pages', async () => {
    if (options.pages === undefined) {
      throw new HttpError(404, 'NOT_FOUND', '没有配置标签页清单。')
    }
    return await options.pages.list()
  })

  app.post('/v1/kill', async () => {
    if (options.kill === undefined) {
      throw new HttpError(404, 'NOT_FOUND', '没有配置中止入口。')
    }
    const occupant = options.kill.kill()
    return { killed: occupant !== null, occupant }
  })

  app.get('/terminal', async (_request, reply) => {
    reply.header('cache-control', 'no-store')
    reply.type('text/html; charset=utf-8')
    return await reply.sendFile('terminal.html', WEB_ROOT)
  })

  if (options.pty !== undefined) {
    const ptyOptions = options.pty
    ptyManager = createPtyManager({
      provider: ptyOptions.provider,
      ...(ptyOptions.limits === undefined ? {} : { limits: ptyOptions.limits }),
      ...(ptyOptions.logger === undefined ? {} : { logger: ptyOptions.logger }),
    })
    const manager = ptyManager

    app.get(
      '/v1/instances/:instanceId/pty',
      {
        websocket: true,
        preValidation: async (request, reply) => {
          const origin = request.headers.origin
          if (typeof origin !== 'string' || !allowedOrigins.has(origin)) {
            sendJsonError(reply, 403, 'FORBIDDEN_ORIGIN', 'WebSocket Origin 不在允许列表内。')
            return reply
          }
        },
      },
      (socket, request) => {
        const params = request.params as { instanceId?: string }
        const instanceId = params.instanceId ?? ''
        manager.attach(socket, instanceId)
      },
    )
  }

  if (options.api !== undefined) {
    registerRestRoutes(app, options.api)
  }
  if (options.mcp !== undefined) {
    registerMcpRoutes(app, options.mcp, allowedOrigins)
  }

  try {
    await app.listen({ host: options.host, port: options.port })
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') {
      await app.close().catch(() => undefined)
      throw new ConfigError(
        `端口 ${String(options.port)} 已被占用，服务未启动。先停掉占用者，或换 DEPLOYDECK_SERVICE_PORT。`,
      )
    }
    throw error
  }

  const address = app.server.address()
  const port = typeof address === 'object' && address !== null ? address.port : options.port
  const host = options.host === '0.0.0.0' || options.host === '::' ? '127.0.0.1' : options.host
  const bracketHost = host.includes(':') ? `[${host}]` : host
  if (options.pty?.allowedOrigins === undefined) {
    allowedOrigins.clear()
    for (const origin of resolveLoopbackOrigins(options.host, port)) {
      allowedOrigins.add(origin)
    }
  }

  return {
    url: `http://${bracketHost}:${String(port)}`,
    close: async () => {
      if (ptyManager !== undefined) {
        await ptyManager.closeAll('service_shutdown')
      }
      if (options.api !== undefined) {
        await options.api.close()
      }
      if (options.mcp !== undefined) {
        await options.mcp.close()
      }
      await app.close()
    },
  }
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
