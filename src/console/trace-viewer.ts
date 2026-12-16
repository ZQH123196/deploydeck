import { createReadStream } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createRequire } from 'node:module'
import { dirname, extname, join, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { ConfigError } from '../errors.js'
import { isErrnoCode, isInsideOrEqual } from '../util/validate.js'

/**
 * 本地 Playwright Trace Viewer 静态服务。
 *
 * 判据（ADR-0010，2026-12-16 修正）：trace 查看与自动验证绝不能自动打开用户默认浏览器、
 * 拉起可见 Chromium/Windows 窗口或触碰用户 profile/前台。
 * Playwright 自带的 Trace Viewer 命令行入口在带端口/主机参数时会经系统 opener 打开浏览器
 * （WSL 下会拉起 Windows 默认浏览器）；不带参数则直接启动 Playwright 自带可见 Chromium。
 * 因此本仓不用它，改成这个只读静态服务：
 *
 * 1. 只监听回环 127.0.0.1，打印 URL 由人自己决定用哪个浏览器打开。
 * 2. 服务进程不启动任何子进程、不调用任何系统 opener、不创建任何浏览器窗口。
 * 3. `/trace/file?path=` 只允许读取启动时指定的那一个 trace zip，避免暴露同目录其它状态文件。
 * 4. Trace Viewer 静态资源直接来自当前锁定的 playwright-core 包，不复制、不改上游。
 */

const LOOPBACK_HOST = '127.0.0.1'
const TRACE_FILE_ROUTE = '/trace/file'
const TRACE_PREFIX = '/trace/'

/**
 * Trace Viewer 静态页 CSP：仍允许上游自带的 inline script 与 eval，
 * 但禁止加载外部脚本/连接，降低本地服务被其它页面或恶意内容利用的风险。
 */
const VIEWER_CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' 'unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "media-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self' blob: data:",
  "worker-src 'self' blob:",
  "frame-src 'self' data: blob: about:",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join('; ')

const CONTENT_TYPES: Readonly<Record<string, string>> = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ttf': 'font/ttf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
})

export interface TraceViewerServerOptions {
  /** 要查看的 trace.zip 路径。 */
  readonly traceFile: string
  /** 监听端口。缺省 0，由系统分配空闲端口。 */
  readonly port?: number
  /** 测试可注入静态资源目录；正常用 playwright-core 自带 Trace Viewer。 */
  readonly viewerRoot?: string
}

export interface TraceViewerServer {
  /** 由人自行在浏览器打开的地址；服务本身不调用任何 opener。 */
  readonly url: string
  readonly host: typeof LOOPBACK_HOST
  readonly port: number
  readonly traceFile: string
  readonly viewerRoot: string
  close(): Promise<void>
}

/**
 * 定位当前锁定版本 playwright-core 自带的 Trace Viewer 静态资源目录。
 */
export function resolveTraceViewerRoot(): string {
  const requireFromHere = createRequire(import.meta.url)
  let playwrightPackage: string
  try {
    playwrightPackage = requireFromHere.resolve('playwright/package.json')
  } catch (error: unknown) {
    throw new ConfigError(
      `找不到 playwright 包，无法定位 Trace Viewer 静态资源：${describeError(error)}`,
    )
  }
  const requireFromPlaywright = createRequire(playwrightPackage)
  let corePackage: string
  try {
    corePackage = requireFromPlaywright.resolve('playwright-core/package.json')
  } catch (error: unknown) {
    throw new ConfigError(
      `找不到 playwright-core 包，无法定位 Trace Viewer 静态资源：${describeError(error)}`,
    )
  }
  return join(dirname(corePackage), 'lib', 'vite', 'traceViewer')
}

/**
 * 启动只打印/提供 URL 的本地 Trace Viewer 服务。不会打开浏览器或创建可见窗口。
 */
export async function startTraceViewerServer(
  options: TraceViewerServerOptions,
): Promise<TraceViewerServer> {
  const traceFile = await resolveExistingFile(options.traceFile, 'trace 文件')
  const viewerRoot = await resolveExistingDirectory(
    options.viewerRoot ?? resolveTraceViewerRoot(),
    'Trace Viewer 静态资源目录',
  )
  const port = options.port ?? 0
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new ConfigError(`trace 查看端口必须是 0-65535 的整数，当前值：${String(port)}。`)
  }

  const query = new URLSearchParams()
  query.set('trace', `file?path=${encodeURIComponent(traceFile)}`)
  const indexPath = `${TRACE_PREFIX}index.html?${query.toString()}`

  const requestContext: RequestContext = { traceFile, viewerRoot, indexPath, port: 0 }
  const server = createServer((request, response) => {
    void handleRequest(request, response, requestContext).catch((error: unknown) => {
      if (response.headersSent) {
        response.destroy()
        return
      }
      sendText(request, response, 500, `本地 trace 查看服务内部错误：${describeError(error)}`)
    })
  })

  try {
    await new Promise<void>((resolvePromise, rejectPromise) => {
      const onError = (error: Error): void => {
        server.off('listening', onListening)
        rejectPromise(error)
      }
      const onListening = (): void => {
        server.off('error', onError)
        resolvePromise()
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(port, LOOPBACK_HOST)
    })
  } catch (error: unknown) {
    if (isErrnoCode(error, 'EADDRINUSE')) {
      throw new ConfigError(
        `端口 ${String(port)} 已被占用。换一个 --port，或不传 --port 让系统分配空闲端口。`,
      )
    }
    throw error
  }

  const address = server.address()
  if (address === null || typeof address === 'string') {
    await new Promise<void>((resolvePromise) => {
      server.close(() => {
        resolvePromise()
      })
    })
    throw new ConfigError('本地 trace 查看服务没有取到监听端口。')
  }
  requestContext.port = address.port
  const url = `http://${LOOPBACK_HOST}:${String(address.port)}${indexPath}`
  return {
    url,
    host: LOOPBACK_HOST,
    port: address.port,
    traceFile,
    viewerRoot,
    close: async () =>
      await new Promise<void>((resolvePromise, rejectPromise) => {
        server.close((error) => {
          if (error) {
            rejectPromise(error)
            return
          }
          resolvePromise()
        })
      }),
  }
}

interface RequestContext {
  readonly traceFile: string
  readonly viewerRoot: string
  readonly indexPath: string
  port: number
}

function isAllowedHostHeader(header: string | undefined, port: number): boolean {
  if (header === undefined) {
    return false
  }
  const normalized = header.trim().toLowerCase()
  return (
    normalized === `${LOOPBACK_HOST}:${String(port)}` ||
    normalized === `localhost:${String(port)}`
  )
}

async function handleRequest(
  request: IncomingMessage,
  response: ServerResponse,
  context: RequestContext,
): Promise<void> {
  const method = request.method ?? 'GET'
  if (method !== 'GET' && method !== 'HEAD') {
    response.writeHead(405, { allow: 'GET, HEAD' })
    response.end()
    return
  }
  // 校验 Host 头，防止 DNS rebinding 借用户浏览器读取本地 trace 服务。
  if (!isAllowedHostHeader(request.headers.host, context.port)) {
    sendText(request, response, 403, '只允许通过本机回环地址访问 trace 查看服务。')
    return
  }
  let url: URL
  try {
    url = new URL(request.url ?? '/', `http://${LOOPBACK_HOST}`)
  } catch {
    sendText(request, response, 400, '请求地址非法。')
    return
  }

  if (url.pathname === '/') {
    response.writeHead(302, { location: context.indexPath, 'cache-control': 'no-store' })
    response.end()
    return
  }

  if (url.pathname === TRACE_FILE_ROUTE) {
    const requested = url.searchParams.get('path')
    if (requested === null || requested.length === 0) {
      sendText(request, response, 400, '缺少 path 参数。')
      return
    }
    if (resolve(requested) !== context.traceFile) {
      sendText(request, response, 403, '只允许读取启动时指定的那一个 trace 文件。')
      return
    }
    let traceSize: number
    try {
      const info = await stat(context.traceFile)
      if (!info.isFile()) {
        sendText(request, response, 404, 'trace 文件不存在。')
        return
      }
      traceSize = info.size
    } catch {
      sendText(request, response, 404, 'trace 文件不存在。')
      return
    }
    await sendFile(request, response, context.traceFile, traceSize, 'application/zip', {
      'content-security-policy': 'sandbox',
      'x-content-type-options': 'nosniff',
      'cache-control': 'no-store',
    })
    return
  }

  if (url.pathname.startsWith(TRACE_PREFIX)) {
    let relativePath: string
    try {
      relativePath = decodeURIComponent(url.pathname.slice(TRACE_PREFIX.length))
    } catch {
      sendText(request, response, 400, '请求路径非法。')
      return
    }
    if (relativePath.length === 0 || relativePath.includes('\0')) {
      sendText(request, response, 404, '资源不存在。')
      return
    }
    const candidate = resolve(context.viewerRoot, relativePath)
    if (!isInsideOrEqual(context.viewerRoot, candidate)) {
      sendText(request, response, 403, '只允许读取 Trace Viewer 静态资源。')
      return
    }
    let realCandidate: string
    let fileSize: number
    try {
      realCandidate = await realpath(candidate)
      const info = await stat(realCandidate)
      if (!info.isFile()) {
        sendText(request, response, 404, '资源不存在。')
        return
      }
      fileSize = info.size
    } catch {
      sendText(request, response, 404, '资源不存在。')
      return
    }
    if (!isInsideOrEqual(context.viewerRoot, realCandidate)) {
      sendText(request, response, 403, '只允许读取 Trace Viewer 静态资源。')
      return
    }
    const contentType =
      CONTENT_TYPES[extname(realCandidate).toLowerCase()] ?? 'application/octet-stream'
    await sendFile(request, response, realCandidate, fileSize, contentType, {
      'x-content-type-options': 'nosniff',
      'content-security-policy': VIEWER_CONTENT_SECURITY_POLICY,
    })
    return
  }

  sendText(request, response, 404, '资源不存在。')
}

function sendText(
  request: IncomingMessage,
  response: ServerResponse,
  status: number,
  text: string,
): void {
  const body = Buffer.from(`${text}\n`, 'utf8')
  response.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'content-length': String(body.byteLength),
    'cache-control': 'no-store',
  })
  response.end(request.method === 'HEAD' ? undefined : body)
}

async function sendFile(
  request: IncomingMessage,
  response: ServerResponse,
  filePath: string,
  size: number,
  contentType: string,
  extraHeaders: Readonly<Record<string, string>>,
): Promise<void> {
  const range = parseRangeHeader(request.headers.range, size)
  if (range === 'invalid') {
    response.writeHead(416, {
      'content-range': `bytes */${String(size)}`,
      ...extraHeaders,
    })
    response.end()
    return
  }
  const headers: Record<string, string> = {
    'content-type': contentType,
    'accept-ranges': 'bytes',
    ...extraHeaders,
  }
  const isHead = request.method === 'HEAD'
  if (range === undefined) {
    response.writeHead(200, { ...headers, 'content-length': String(size) })
    if (isHead) {
      response.end()
      return
    }
    await pipeline(createReadStream(filePath), response)
    return
  }
  const length = range.end - range.start + 1
  response.writeHead(206, {
    ...headers,
    'content-length': String(length),
    'content-range': `bytes ${String(range.start)}-${String(range.end)}/${String(size)}`,
  })
  if (isHead) {
    response.end()
    return
  }
  await pipeline(createReadStream(filePath, { start: range.start, end: range.end }), response)
}

function parseRangeHeader(
  header: string | undefined,
  size: number,
): { readonly start: number; readonly end: number } | 'invalid' | undefined {
  if (header === undefined || header.trim().length === 0) {
    return undefined
  }
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (match === null || size <= 0) {
    return 'invalid'
  }
  const startRaw = match[1] ?? ''
  const endRaw = match[2] ?? ''
  if (startRaw.length === 0 && endRaw.length === 0) {
    return 'invalid'
  }
  let start: number
  let end: number
  if (startRaw.length === 0) {
    const suffix = Number(endRaw)
    if (!Number.isSafeInteger(suffix) || suffix <= 0) {
      return 'invalid'
    }
    start = Math.max(0, size - suffix)
    end = size - 1
  } else {
    start = Number(startRaw)
    end = endRaw.length === 0 ? size - 1 : Number(endRaw)
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 0 ||
      start >= size ||
      end < start
    ) {
      return 'invalid'
    }
    end = Math.min(end, size - 1)
  }
  return { start, end }
}

async function resolveExistingFile(inputPath: string, label: string): Promise<string> {
  const absolute = resolve(inputPath)
  let realPath: string
  try {
    realPath = await realpath(absolute)
    const info = await stat(realPath)
    if (!info.isFile()) {
      throw new ConfigError(`${label}不是普通文件：${inputPath}`)
    }
  } catch (error: unknown) {
    if (error instanceof ConfigError) {
      throw error
    }
    throw new ConfigError(`${label}不存在或读不到：${inputPath}（${describeError(error)}）`)
  }
  return realPath
}

async function resolveExistingDirectory(inputPath: string, label: string): Promise<string> {
  const absolute = resolve(inputPath)
  try {
    const realPath = await realpath(absolute)
    const info = await stat(realPath)
    if (!info.isDirectory()) {
      throw new ConfigError(`${label}不是目录：${inputPath}`)
    }
    return realPath
  } catch (error: unknown) {
    if (error instanceof ConfigError) {
      throw error
    }
    throw new ConfigError(`${label}不存在或读不到：${inputPath}（${describeError(error)}）`)
  }
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
