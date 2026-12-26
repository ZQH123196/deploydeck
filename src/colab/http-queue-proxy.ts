import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { connect as netConnect, type Socket } from 'node:net'
import { ConfigError, ColabFilesProxyError, ColabTunnelError, isDeploydeckErrorWithCode } from '../errors.js'
import type { Logger } from '../logging/logger.js'
import {
  createColabFifoLimiter,
  normalizeColabDirectFilesRoute,
  resolveColabDirectFilesRoutePath,
  type ColabConcurrencyLimiter,
  type ColabDirectFilesRoute,
  type ColabDirectFilesRouteInput,
  type ColabFileOpenInput,
  type ColabFileUpstreamResponse,
} from './files-proxy.js'

/**
 * 本地回环 HTTP 下载排队 + WebSocket 全透传反向代理。
 *
 * 判据（Item 139 实测）：官方 /colab/ssh 单条 WebSocket 桥接在 23 路高并发 HTTP 下载下会假死，
 * 但降低 TTS 并发会饿死 GPU。本代理只对普通 HTTP 请求做 FIFO 排队（默认并发 3），
 * 对 HTTP Upgrade/WebSocket 连接直接原始 TCP 双向透传、零排队。
 *
 * 零外部依赖：只用 node:http 与 node:net。只绑定回环地址。
 */

export const DEFAULT_COLAB_MAX_HTTP_CONCURRENCY = 3
export const MIN_COLAB_HTTP_CONCURRENCY = 1
export const MAX_COLAB_HTTP_CONCURRENCY = 16
const LOOPBACK_LISTEN_HOST = '127.0.0.1'
const DEFAULT_CONNECT_TIMEOUT_MS = 15_000

export interface HttpQueueProxyDirectFilesOptions {
  /** A1 原生 /files/ 通道使用的 Colab session（官方 endpoint）。 */
  readonly session: string
  readonly routes: readonly ColabDirectFilesRouteInput[]
  readonly openFile: (input: ColabFileOpenInput) => Promise<ColabFileUpstreamResponse>
}

export interface HttpQueueProxyOptions {
  /** 仅允许 127.0.0.1。缺省 127.0.0.1。 */
  readonly listenHost?: string
  /** 监听端口；0 表示由系统分配。 */
  readonly listenPort: number
  /** 上游地址，只接受回环主机。 */
  readonly upstreamHost: string
  readonly upstreamPort: number
  /** HTTP 请求最大并发；合法范围 1..16，默认 3。 */
  readonly maxHttpConcurrency?: number
  readonly connectTimeoutMs?: number
  /** 可选：声明式 A1 原生 /files/ 分流路由。 */
  readonly directFiles?: HttpQueueProxyDirectFilesOptions
  readonly logger?: Logger
}

export interface HttpQueueProxyStats {
  /** 当前活跃 WebSocket 透传连接数。 */
  readonly activeWs: number
  /** 当前正在处理的普通 HTTP 请求数。 */
  readonly activeHttp: number
  /** 正在 FIFO 队列里等待的普通 HTTP 请求数。 */
  readonly queued: number
  /** 收到的普通 HTTP 请求总数。 */
  readonly totalHttp: number
  /** 完成的普通 HTTP 下载响应总数。 */
  readonly totalDownload: number
  /** 当前正在执行的 A1 直连文件请求数。 */
  readonly directFilesActive: number
  /** 当前在 A1 直连队列中等待的文件请求数。 */
  readonly directFilesQueued: number
  /** 命中 directFilesRoutes 的文件请求总数。 */
  readonly directFilesTotal: number
  /** 经 A1 直连转发的响应体字节数。 */
  readonly directFilesBytes: number
  /** A1 直连失败、拒绝或非成功状态的文件请求数。 */
  readonly directFilesErrors: number
}

export interface HttpQueueProxy {
  readonly listenHost: string
  readonly listenPort: number
  readonly upstreamHost: string
  readonly upstreamPort: number
  readonly maxHttpConcurrency: number
  stats(): HttpQueueProxyStats
  readonly ready: Promise<void>
  close(): Promise<void>
}

interface QueuedRequest {
  readonly request: IncomingMessage
  readonly response: ServerResponse
}

function isLoopbackHost(host: string): boolean {
  const value = host.trim().toLowerCase()
  return value === '127.0.0.1' || value === '::1' || value === 'localhost'
}

function assertPort(port: number, label: string, allowZero: boolean): void {
  if (!Number.isInteger(port) || port < (allowZero ? 0 : 1) || port > 65535) {
    throw new ConfigError(
      `${label} 必须是 ${allowZero ? '0-65535' : '1-65535'} 的整数，当前值：${String(port)}`,
    )
  }
}

function writeProxyError(response: ServerResponse, status: number, message: string): void {
  if (response.headersSent) {
    response.destroy()
    return
  }
  const payload = JSON.stringify({
    error: { code: 'COLAB_TUNNEL_ERROR', message },
  })
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    connection: 'close',
  })
  response.end(payload)
}

interface DirectFilesHttpError {
  readonly status: number
  readonly code: string
  readonly message: string
}

function mapDirectFilesError(error: unknown): DirectFilesHttpError | null {
  if (error instanceof Error && error.name === 'AbortError') {
    return null
  }
  if (isDeploydeckErrorWithCode(error, 'INVALID_INPUT')) {
    return { status: 400, code: 'INVALID_INPUT', message: error.message }
  }
  if (isDeploydeckErrorWithCode(error, 'COLAB_SESSION_NOT_FOUND')) {
    return { status: 404, code: 'COLAB_SESSION_NOT_FOUND', message: error.message }
  }
  if (isDeploydeckErrorWithCode(error, 'COLAB_FILE_NOT_FOUND')) {
    return { status: 404, code: 'COLAB_FILE_NOT_FOUND', message: error.message }
  }
  if (isDeploydeckErrorWithCode(error, 'COLAB_FILES_PROXY_ERROR')) {
    return { status: 502, code: 'COLAB_FILES_PROXY_ERROR', message: error.message }
  }
  return { status: 502, code: 'COLAB_FILES_PROXY_ERROR', message: 'Colab A1 文件通道失败。' }
}

function writeDirectFilesError(response: ServerResponse, error: unknown): void {
  const mapped = mapDirectFilesError(error)
  if (response.headersSent || response.destroyed) {
    response.destroy()
    return
  }
  if (mapped === null) {
    response.destroy()
    return
  }
  const payload = JSON.stringify({ error: { code: mapped.code, message: mapped.message } })
  response.writeHead(mapped.status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    connection: 'close',
  })
  response.end(payload)
}

function firstHeaderValue(value: string | string[] | undefined): string | undefined {
  if (typeof value === 'string') return value
  if (Array.isArray(value) && value.length > 0) return value[0]
  return undefined
}

/** 构造本地 HTTP 下载排队代理。构造同步校验参数并开始监听。 */
export function createHttpQueueProxy(options: HttpQueueProxyOptions): HttpQueueProxy {
  const listenHost = options.listenHost ?? LOOPBACK_LISTEN_HOST
  if (listenHost !== LOOPBACK_LISTEN_HOST) {
    throw new ConfigError(
      `Colab 本地队列代理只能绑定 ${LOOPBACK_LISTEN_HOST}，当前值：${listenHost}`,
    )
  }
  assertPort(options.listenPort, 'listenPort', true)
  assertPort(options.upstreamPort, 'upstreamPort', false)
  if (options.upstreamHost.trim().length === 0 || !isLoopbackHost(options.upstreamHost)) {
    throw new ConfigError(
      `Colab 本地队列代理的上游必须是回环主机，当前值：${options.upstreamHost}`,
    )
  }
  const maxHttpConcurrency = options.maxHttpConcurrency ?? DEFAULT_COLAB_MAX_HTTP_CONCURRENCY
  if (
    !Number.isInteger(maxHttpConcurrency) ||
    maxHttpConcurrency < MIN_COLAB_HTTP_CONCURRENCY ||
    maxHttpConcurrency > MAX_COLAB_HTTP_CONCURRENCY
  ) {
    throw new ConfigError(
      `maxHttpConcurrency 必须在 ${String(MIN_COLAB_HTTP_CONCURRENCY)}-${String(MAX_COLAB_HTTP_CONCURRENCY)} 之间，当前值：${String(maxHttpConcurrency)}`,
    )
  }
  const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS
  if (!Number.isInteger(connectTimeoutMs) || connectTimeoutMs <= 0) {
    throw new ConfigError(`connectTimeoutMs 必须是正整数，当前值：${String(connectTimeoutMs)}`)
  }
  let directFilesSession = ''
  const directFilesOpen: ((input: ColabFileOpenInput) => Promise<ColabFileUpstreamResponse>) | undefined =
    options.directFiles?.openFile
  const directRouteEntries: Array<{
    readonly route: ColabDirectFilesRoute
    readonly limiter: ColabConcurrencyLimiter
  }> = []
  if (options.directFiles !== undefined) {
    directFilesSession = options.directFiles.session.trim()
    if (directFilesSession.length === 0) {
      throw new ConfigError('directFiles.session 不能为空。')
    }
    if (options.directFiles.routes.length === 0) {
      throw new ConfigError('directFiles.routes 至少需要一条路由。')
    }
    if (directFilesOpen === undefined) {
      throw new ConfigError('directFiles.openFile 必须提供。')
    }
    for (const routeInput of options.directFiles.routes) {
      const route = normalizeColabDirectFilesRoute(routeInput)
      directRouteEntries.push({
        route,
        limiter: createColabFifoLimiter(route.maxConcurrency),
      })
    }
  }

  let activeWs = 0
  let activeHttp = 0
  let totalHttp = 0
  let totalDownload = 0
  let directFilesTotal = 0
  let directFilesBytes = 0
  let directFilesErrors = 0
  const activeDirectControllers = new Set<AbortController>()
  const queue: QueuedRequest[] = []
  const clientSockets = new Set<Socket>()
  const upgradeSockets = new Set<Socket>()
  let actualListenPort = options.listenPort
  let closing = false
  let closePromise: Promise<void> | undefined

  const directStats = (): { readonly active: number; readonly queued: number } => {
    let active = 0
    let queued = 0
    for (const entry of directRouteEntries) {
      const stats = entry.limiter.stats()
      active += stats.active
      queued += stats.queued
    }
    return { active, queued }
  }

  function handleDirectFile(
    request: IncomingMessage,
    response: ServerResponse,
    entry: { readonly route: ColabDirectFilesRoute; readonly limiter: ColabConcurrencyLimiter },
    remotePath: string,
    method: 'GET' | 'HEAD',
  ): void {
    if (directFilesOpen === undefined) {
      directFilesErrors += 1
      writeDirectFilesError(response, new ColabFilesProxyError('Colab A1 文件通道未配置。'))
      return
    }
    directFilesTotal += 1
    const controller = new AbortController()
    activeDirectControllers.add(controller)
    let finished = false
    let release: (() => void) | undefined
    let upstream: ColabFileUpstreamResponse | undefined

    const cleanupListeners = (): void => {
      request.removeListener('aborted', onClientGone)
      response.removeListener('close', onClientGone)
    }
    const finish = (failed: boolean): void => {
      if (finished) return
      finished = true
      if (failed) directFilesErrors += 1
      if (release !== undefined) {
        release()
        release = undefined
      }
      activeDirectControllers.delete(controller)
      cleanupListeners()
    }
    const onClientGone = (): void => {
      if (response.writableEnded) return
      controller.abort()
      upstream?.destroy()
      finish(true)
    }
    request.once('aborted', onClientGone)
    response.once('close', onClientGone)

    void entry.limiter.acquire(controller.signal).then(
      async (releaseFn) => {
        release = releaseFn
        if (finished || controller.signal.aborted || response.destroyed) {
          finish(true)
          return
        }
        let opened: ColabFileUpstreamResponse
        try {
          const headers: {
            range?: string
            ifRange?: string
            ifNoneMatch?: string
          } = {}
          const range = firstHeaderValue(request.headers['range'])
          const ifRange = firstHeaderValue(request.headers['if-range'])
          const ifNoneMatch = firstHeaderValue(request.headers['if-none-match'])
          if (range !== undefined) headers.range = range
          if (ifRange !== undefined) headers.ifRange = ifRange
          if (ifNoneMatch !== undefined) headers.ifNoneMatch = ifNoneMatch
          opened = await directFilesOpen({
            session: directFilesSession,
            remotePath,
            method,
            headers,
            signal: controller.signal,
          })
        } catch (error: unknown) {
          if (finished || controller.signal.aborted || response.destroyed) {
            finish(true)
            return
          }
          directFilesErrors += 1
          finish(false)
          writeDirectFilesError(response, error)
          return
        }
        upstream = opened
        if (finished || controller.signal.aborted || response.destroyed) {
          opened.destroy()
          finish(true)
          return
        }
        const statusCode = opened.statusCode
        const headers: Record<string, string> = {
          ...opened.headers,
          connection: 'close',
        }
        if (statusCode >= 400) {
          directFilesErrors += 1
        }
        response.writeHead(statusCode, headers)
        if (method === 'HEAD' || opened.body === null) {
          opened.body?.destroy()
          if (!response.writableEnded) response.end()
          finish(false)
          return
        }
        const body = opened.body
        body.on('data', (chunk: Buffer | string) => {
          directFilesBytes += typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length
        })
        body.once('error', () => {
          if (!response.writableEnded) response.destroy()
          finish(true)
        })
        body.once('end', () => finish(false))
        body.once('close', () => finish(false))
        body.pipe(response)
      },
      (error: unknown) => {
        if (finished) return
        const aborted = error instanceof Error && error.name === 'AbortError'
        finish(true)
        if (!aborted && !response.destroyed) {
          writeDirectFilesError(response, new ColabFilesProxyError('Colab A1 文件通道已关闭。'))
        }
      },
    )
  }

  const server: Server = createServer((request, response) => {
    if (closing) {
      writeProxyError(response, 503, 'Colab 本地排队代理正在关闭。')
      return
    }
    const method = request.method ?? 'GET'
    if (directRouteEntries.length > 0 && (method === 'GET' || method === 'HEAD')) {
      const rawUrl = request.url ?? '/'
      for (const entry of directRouteEntries) {
        let remotePath: string | null
        try {
          remotePath = resolveColabDirectFilesRoutePath(entry.route, method, rawUrl)
        } catch (error: unknown) {
          directFilesTotal += 1
          directFilesErrors += 1
          writeDirectFilesError(response, error)
          return
        }
        if (remotePath !== null) {
          handleDirectFile(request, response, entry, remotePath, method)
          return
        }
      }
    }
    totalHttp += 1
    queue.push({ request, response })
    pump()
  })

  server.on('connection', (socket) => {
    clientSockets.add(socket)
    socket.once('close', () => {
      clientSockets.delete(socket)
    })
    socket.once('error', () => {
      socket.destroy()
    })
  })

  server.on('upgrade', (request, rawSocket, head) => {
    const socket = rawSocket as Socket
    if (closing) {
      socket.destroy()
      return
    }
    activeWs += 1
    upgradeSockets.add(socket)
    const upstream = netConnect({ host: options.upstreamHost, port: options.upstreamPort })
    let settled = false
    const cleanup = (): void => {
      if (settled) {
        return
      }
      settled = true
      activeWs = Math.max(0, activeWs - 1)
      upgradeSockets.delete(socket)
      socket.destroy()
      upstream.destroy()
    }
    upstream.setNoDelay(true)
    socket.setNoDelay(true)
    const timer = setTimeout(() => {
      cleanup()
    }, connectTimeoutMs)
    timer.unref()
    upstream.once('connect', () => {
      clearTimeout(timer)
      const headerLines: string[] = [
        `${request.method ?? 'GET'} ${request.url ?? '/'} HTTP/${request.httpVersion}`,
      ]
      for (let index = 0; index < request.rawHeaders.length; index += 2) {
        const name = request.rawHeaders[index]
        const value = request.rawHeaders[index + 1]
        if (name !== undefined && value !== undefined) {
          headerLines.push(`${name}: ${value}`)
        }
      }
      headerLines.push('', '')
      upstream.write(headerLines.join('\r\n'))
      if (head.length > 0) {
        upstream.write(head)
      }
      socket.pipe(upstream)
      upstream.pipe(socket)
    })
    upstream.on('error', () => {
      clearTimeout(timer)
      cleanup()
    })
    socket.on('error', () => {
      clearTimeout(timer)
      cleanup()
    })
    socket.once('close', () => {
      clearTimeout(timer)
      cleanup()
    })
    upstream.once('close', () => {
      clearTimeout(timer)
      cleanup()
    })
  })

  server.on('clientError', (_error, socket) => {
    socket.destroy()
  })

  server.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code === 'EADDRINUSE') {
      options.logger?.error('colab.queue_proxy.listen_failed', {
        listenPort: options.listenPort,
        message: error.message,
      })
    }
  })

  function pump(): void {
    while (!closing && activeHttp < maxHttpConcurrency && queue.length > 0) {
      const next = queue.shift()
      if (next === undefined) {
        return
      }
      activeHttp += 1
      handleHttp(next)
    }
  }

  function finishHttp(done: boolean): void {
    if (done) {
      totalDownload += 1
    }
    activeHttp = Math.max(0, activeHttp - 1)
    pump()
  }

  function handleHttp(entry: QueuedRequest): void {
    const { request, response } = entry
    if (closing) {
      finishHttp(false)
      writeProxyError(response, 503, 'Colab 本地排队代理正在关闭。')
      return
    }
    const headers: Record<string, string | string[] | undefined> = {
      ...request.headers,
      connection: 'close',
    }
    // 避免上游按 keep-alive 复用连接造成 CLOSE_WAIT 堆积。
    delete headers['proxy-connection']
    delete headers['keep-alive']
    const proxyRequest = httpRequest(
      {
        host: options.upstreamHost,
        port: options.upstreamPort,
        method: request.method ?? 'GET',
        path: request.url ?? '/',
        headers,
        agent: false,
      },
      (upstreamResponse) => {
        const responseHeaders = { ...upstreamResponse.headers, connection: 'close' }
        response.writeHead(upstreamResponse.statusCode ?? 502, responseHeaders)
        let done = false
        const markDone = (): void => {
          if (done) {
            return
          }
          done = true
          finishHttp(true)
        }
        upstreamResponse.once('end', markDone)
        upstreamResponse.once('close', () => {
          if (!upstreamResponse.complete) {
            if (!done) {
              done = true
              finishHttp(false)
            }
          }
        })
        upstreamResponse.once('error', () => {
          if (!done) {
            done = true
            finishHttp(false)
          }
          response.destroy()
        })
        upstreamResponse.pipe(response)
      },
    )
    let failed = false
    const fail = (status: number, message: string): void => {
      if (failed) {
        return
      }
      failed = true
      proxyRequest.destroy()
      writeProxyError(response, status, message)
      finishHttp(false)
    }
    proxyRequest.setTimeout(connectTimeoutMs, () => {
      fail(504, `连接上游 ${options.upstreamHost}:${String(options.upstreamPort)} 超时。`)
    })
    proxyRequest.once('error', (error) => {
      fail(502, `转发到上游失败：${error.message}`)
    })
    response.once('close', () => {
      if (!response.writableEnded && !failed) {
        failed = true
        proxyRequest.destroy()
        finishHttp(false)
      }
    })
    request.once('aborted', () => {
      if (!failed) {
        failed = true
        proxyRequest.destroy()
        finishHttp(false)
      }
    })
    request.once('error', () => {
      if (!failed) {
        failed = true
        proxyRequest.destroy()
        finishHttp(false)
      }
    })
    request.pipe(proxyRequest)
  }

  const listening = new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => {
      reject(
        error instanceof ColabTunnelError
          ? error
          : new ColabTunnelError(
              `Colab 本地队列代理监听 ${listenHost}:${String(options.listenPort)} 失败：${error.message}`,
              { cause: error },
            ),
      )
    }
    server.once('error', onError)
    server.listen({ host: listenHost, port: options.listenPort }, () => {
      server.removeListener('error', onError)
      const address = server.address()
      if (typeof address === 'object' && address !== null) {
        actualListenPort = address.port
      }
      options.logger?.info('colab.queue_proxy.listening', {
        listenHost,
        listenPort: actualListenPort,
        upstreamHost: options.upstreamHost,
        upstreamPort: options.upstreamPort,
        maxHttpConcurrency,
      })
      resolve()
    })
  })
  // 防止调用方还没挂 ready 处理时出现未处理拒绝。
  listening.catch(() => undefined)

  const close = (): Promise<void> => {
    if (closePromise !== undefined) {
      return closePromise
    }
    closing = true
    closePromise = new Promise<void>((resolve) => {
      for (const queued of queue.splice(0)) {
        writeProxyError(queued.response, 503, 'Colab 本地排队代理正在关闭。')
      }
      for (const entry of directRouteEntries) {
        entry.limiter.close()
      }
      for (const controller of [...activeDirectControllers]) {
        controller.abort()
      }
      activeDirectControllers.clear()
      for (const socket of upgradeSockets) {
        socket.destroy()
      }
      upgradeSockets.clear()
      for (const socket of clientSockets) {
        socket.destroy()
      }
      clientSockets.clear()
      server.close(() => {
        resolve()
      })
    })
    return closePromise
  }

  return {
    listenHost,
    get listenPort() {
      return actualListenPort
    },
    upstreamHost: options.upstreamHost,
    upstreamPort: options.upstreamPort,
    maxHttpConcurrency,
    ready: listening,
    stats: () => {
      const direct = directStats()
      return {
        activeWs,
        activeHttp,
        queued: queue.length,
        totalHttp,
        totalDownload,
        directFilesActive: direct.active,
        directFilesQueued: direct.queued,
        directFilesTotal,
        directFilesBytes,
        directFilesErrors,
      }
    },
    close,
  }
}
