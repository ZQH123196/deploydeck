import { spawn } from 'node:child_process'
import {
  Agent as HttpAgent,
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type ClientRequest,
} from 'node:http'
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https'
import { isIP } from 'node:net'
import type { Readable } from 'node:stream'
import { connect as tlsConnect, type ConnectionOptions as TlsConnectionOptions } from 'node:tls'
import { fileURLToPath } from 'node:url'
import type { ColabConfig } from '../config/paths.js'
import { DEFAULT_COLAB_PROXY_URL, readProcessEnv } from '../config/paths.js'
import {
  ColabFilesProxyError,
  ColabSessionNotFoundError,
  ConfigError,
  InvalidInputError,
} from '../errors.js'
import type { Logger } from '../logging/logger.js'
import { buildColabCliEnv } from './cli.js'

/**
 * Colab A1 原生 /files/ 流式下载客户端（Item 145）。
 *
 * 判据：
 * - 官方凭据只在内存短时缓存，按 session（endpoint）复用官方
 *   `colab_cli` 的 `list_assignments()` 解析，绝不调用会建机的 `colab ssh -s`；
 * - 原生 HTTPS 请求经配置的本机代理（HTTP CONNECT）发出，纯流式转发，不整文件缓冲；
 * - 仅允许 /content 下的规范文件路径，拒绝任何路径穿越与编码逃逸；
 * - 401/403 或缓存凭据首次 404 时强制刷新凭据并重试一次，严格不循环；
 * - 错误消息与日志永远不含官方 proxy token 或底层系统码。
 */

export const DEFAULT_COLAB_FILES_MAX_CONCURRENCY = 3
export const MIN_COLAB_FILES_CONCURRENCY = 1
export const MAX_COLAB_FILES_CONCURRENCY = 16
export const DEFAULT_COLAB_CREDENTIAL_CACHE_TTL_MS = 5 * 60_000
export const DEFAULT_COLAB_FILES_CONNECT_TIMEOUT_MS = 30_000

const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f]/
const FORBIDDEN_PATH_CHARACTER_PATTERN = /[\\%?#]/
const ENCODED_TRAVERSAL_PATTERN = /%2e|%2f|%5c/i
const RESPONSE_HEADER_NAMES = [
  'content-type',
  'content-length',
  'content-range',
  'accept-ranges',
  'etag',
  'last-modified',
] as const

/** 客户端中止或连接清理使用的内部错误，不映射为 Deploydeck 错误码。 */
export class ColabFilesAbortedError extends Error {
  readonly code = 'ABORT_ERR'
  constructor(message = 'Colab 文件请求已中止。') {
    super(message)
    this.name = 'AbortError'
  }
}

export interface ColabRuntimeProxyCredentials {
  readonly url: string
  readonly token: string
  readonly expiresAt?: string
}

export interface ColabCredentialResolveOptions {
  readonly signal?: AbortSignal
}

export interface ColabFilesCredentialResolver {
  resolve(
    session: string,
    options?: ColabCredentialResolveOptions,
  ): Promise<ColabRuntimeProxyCredentials>
}

export interface OfficialColabFilesCredentialResolverOptions {
  readonly cliBin: string
  readonly proxyUrl?: string
  readonly timeoutMs?: number
  readonly killGraceMs?: number
  readonly baseEnv?: NodeJS.ProcessEnv
  readonly spawnProcess?: typeof spawn
}

/** 托管凭据解析脚本路径。源码与 dist 同构：`<colab>/scripts/colab-files-credentials.mjs`。 */
export function resolveColabFilesCredentialsScriptPath(): string {
  return fileURLToPath(new URL('./scripts/colab-files-credentials.mjs', import.meta.url))
}

/**
 * 默认官方凭据解析器：调用托管脚本，脚本读取官方 `list_assignments()` 并输出 JSON。
 * stdout/stderr 永不进入错误消息或日志。
 */
export function createOfficialColabFilesCredentialResolver(
  options: OfficialColabFilesCredentialResolverOptions,
): ColabFilesCredentialResolver {
  const cliBin = options.cliBin.trim()
  if (cliBin.length === 0) {
    throw new ConfigError('Colab 官方 CLI 可执行路径不能为空。')
  }
  const proxyUrl = options.proxyUrl ?? DEFAULT_COLAB_PROXY_URL
  let parsedProxy: URL
  try {
    parsedProxy = new URL(proxyUrl)
  } catch {
    throw new ConfigError('Colab 代理 URL 非法。')
  }
  if (parsedProxy.protocol !== 'http:' && parsedProxy.protocol !== 'https:') {
    throw new ConfigError('Colab 代理 URL 只接受 http 或 https。')
  }
  const timeoutMs = options.timeoutMs ?? 60_000
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    throw new ConfigError(`凭据解析超时必须是正整数，当前值：${String(timeoutMs)}`)
  }
  const killGraceMs = options.killGraceMs ?? 500
  if (!Number.isInteger(killGraceMs) || killGraceMs <= 0) {
    throw new ConfigError(`凭据解析终止宽限必须是正整数，当前值：${String(killGraceMs)}`)
  }
  const baseEnv = options.baseEnv ?? readProcessEnv()
  const spawnEnv = buildColabCliEnv(proxyUrl, baseEnv)
  const spawnProcess = options.spawnProcess ?? spawn
  const scriptPath = resolveColabFilesCredentialsScriptPath()

  return {
    async resolve(
      session: string,
      resolveOptions?: ColabCredentialResolveOptions,
    ): Promise<ColabRuntimeProxyCredentials> {
      const endpoint = session.trim()
      if (endpoint.length === 0) {
        throw new InvalidInputError('session 不能为空。')
      }
      const abortSignal = resolveOptions?.signal
      if (abortSignal?.aborted === true) {
        throw new ColabFilesAbortedError('Colab 文件客户端已关闭。')
      }
      const maxStdoutBytes = 64 * 1024
      return await new Promise<ColabRuntimeProxyCredentials>((resolve, reject) => {
        let settled = false
        let timedOut = false
        let stdoutText = ''
        let stdoutBytes = 0
        let killTimer: NodeJS.Timeout | undefined
        let killEscalationPending = false
        let timeoutTimer: NodeJS.Timeout | undefined
        let child: ReturnType<typeof spawn>
        try {
          child = spawnProcess(
            process.execPath,
            [
              scriptPath,
              '--session',
              endpoint,
              '--cli',
              cliBin,
              '--proxy',
              proxyUrl,
            ],
            {
              env: spawnEnv,
              stdio: ['ignore', 'pipe', 'pipe'],
            },
          )
        } catch {
          reject(
            new ColabFilesProxyError(
              `无法启动 Colab 官方凭据解析（session=${endpoint}）。`,
            ),
          )
          return
        }
        const childExited = (): boolean => {
          const record = child as unknown as {
            readonly exitCode?: number | null
            readonly signalCode?: string | null
          }
          return record.exitCode !== undefined && record.exitCode !== null
            ? true
            : record.signalCode !== undefined && record.signalCode !== null
        }
        const clearKillTimer = (): void => {
          if (killTimer !== undefined) {
            clearTimeout(killTimer)
            killTimer = undefined
          }
          killEscalationPending = false
        }
        const escalateKill = (): void => {
          if (childExited()) return
          killEscalationPending = true
          child.kill('SIGTERM')
          if (killTimer === undefined) {
            killTimer = setTimeout(() => {
              killTimer = undefined
              killEscalationPending = false
              if (!childExited()) {
                child.kill('SIGKILL')
              }
            }, killGraceMs)
            killTimer.unref()
          }
        }
        const removeAbortListener = (): void => {
          if (abortSignal !== undefined) {
            abortSignal.removeEventListener('abort', onAbort)
          }
        }
        const finish = (error?: Error, value?: ColabRuntimeProxyCredentials): void => {
          if (settled) return
          settled = true
          if (timeoutTimer !== undefined) clearTimeout(timeoutTimer)
          removeAbortListener()
          if (!killEscalationPending) {
            clearKillTimer()
          }
          if (error !== undefined) {
            reject(error)
          } else if (value !== undefined) {
            resolve(value)
          }
        }
        const onAbort = (): void => {
          escalateKill()
          finish(new ColabFilesAbortedError('Colab 文件客户端已关闭。'))
        }
        if (abortSignal !== undefined) {
          abortSignal.addEventListener('abort', onAbort, { once: true })
        }
        timeoutTimer = setTimeout(() => {
          timedOut = true
          escalateKill()
          finish(
            new ColabFilesProxyError(
              `Colab 官方凭据解析超时（session=${endpoint}）。`,
            ),
          )
        }, timeoutMs)
        timeoutTimer.unref()
        child.stdout?.on('data', (chunk: Buffer | string) => {
          if (settled) return
          stdoutBytes += Buffer.byteLength(chunk)
          if (stdoutBytes > maxStdoutBytes) {
            escalateKill()
            finish(
              new ColabFilesProxyError(
                `Colab 官方凭据解析输出异常（session=${endpoint}）。`,
              ),
            )
            return
          }
          stdoutText += chunk.toString()
        })
        // stderr 只丢弃，绝不写入错误消息或日志（避免任何凭据外泄）。
        child.stderr?.on('data', () => undefined)
        child.once('error', () => {
          clearKillTimer()
          finish(
            new ColabFilesProxyError(
              `无法启动 Colab 官方凭据解析（session=${endpoint}）。`,
            ),
          )
        })
        child.once('close', (code) => {
          clearKillTimer()
          if (settled) return
          if (timedOut) {
            finish(
              new ColabFilesProxyError(
                `Colab 官方凭据解析超时（session=${endpoint}）。`,
              ),
            )
            return
          }
          if (code === 3) {
            finish(new ColabSessionNotFoundError(endpoint))
            return
          }
          if (code !== 0) {
            finish(
              new ColabFilesProxyError(
                `无法解析官方 Colab runtime proxy 凭据（session=${endpoint}）。`,
              ),
            )
            return
          }
          let parsed: unknown
          try {
            parsed = JSON.parse(stdoutText)
          } catch {
            finish(
              new ColabFilesProxyError(
                `官方 Colab runtime proxy 凭据格式非法（session=${endpoint}）。`,
              ),
            )
            return
          }
          if (
            typeof parsed !== 'object' ||
            parsed === null ||
            typeof (parsed as Record<string, unknown>)['url'] !== 'string' ||
            typeof (parsed as Record<string, unknown>)['token'] !== 'string'
          ) {
            finish(
              new ColabFilesProxyError(
                `官方 Colab runtime proxy 凭据缺少 url 或 token（session=${endpoint}）。`,
              ),
            )
            return
          }
          const record = parsed as Record<string, unknown>
          const url = (record['url'] as string).trim()
          const token = record['token'] as string
          if (url.length === 0 || token.length === 0) {
            finish(
              new ColabFilesProxyError(
                `官方 Colab runtime proxy 凭据为空（session=${endpoint}）。`,
              ),
            )
            return
          }
          const expiresAt =
            typeof record['expiresAt'] === 'string' && record['expiresAt'].trim().length > 0
              ? (record['expiresAt'] as string)
              : undefined
          finish(undefined, {
            url,
            token,
            ...(expiresAt === undefined ? {} : { expiresAt }),
          })
        })
      })
    },
  }
}

/* ------------------------------------------------------------------ */
/* 路径安全校验                                                        */
/* ------------------------------------------------------------------ */

/** 校验并归一化 /content 目录下的规范文件路径。非法输入抛 INVALID_INPUT。 */
export function normalizeColabContentFilePath(rawPath: string): string {
  if (typeof rawPath !== 'string' || rawPath.length === 0) {
    throw new InvalidInputError('path 不能为空。')
  }
  if (CONTROL_CHARACTER_PATTERN.test(rawPath)) {
    throw new InvalidInputError('path 含控制字符。')
  }
  if (FORBIDDEN_PATH_CHARACTER_PATTERN.test(rawPath)) {
    throw new InvalidInputError('path 含非法字符或编码。')
  }
  if (!rawPath.startsWith('/content/')) {
    throw new InvalidInputError('path 必须位于 /content 目录下的规范文件路径。')
  }
  if (rawPath.endsWith('/')) {
    throw new InvalidInputError('path 不能指向目录。')
  }
  const segments = rawPath.split('/')
  for (let index = 2; index < segments.length; index += 1) {
    const segment = segments[index]
    if (segment === undefined || segment.length === 0 || segment === '.' || segment === '..') {
      throw new InvalidInputError('path 不能包含空段、. 或 ..。')
    }
  }
  return rawPath
}

/** 校验并归一化 /content 下的基目录。 */
export function normalizeColabRemoteBaseDir(rawDir: string): string {
  if (typeof rawDir !== 'string' || rawDir.length === 0) {
    throw new InvalidInputError('remoteBaseDir 不能为空。')
  }
  if (CONTROL_CHARACTER_PATTERN.test(rawDir) || FORBIDDEN_PATH_CHARACTER_PATTERN.test(rawDir)) {
    throw new InvalidInputError('remoteBaseDir 含非法字符或编码。')
  }
  if (rawDir !== '/content' && !rawDir.startsWith('/content/')) {
    throw new InvalidInputError('remoteBaseDir 必须位于 /content 下。')
  }
  let normalized = rawDir
  while (normalized.length > '/content'.length && normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1)
  }
  const segments = normalized.split('/')
  for (let index = 2; index < segments.length; index += 1) {
    const segment = segments[index]
    if (segment === undefined || segment.length === 0 || segment === '.' || segment === '..') {
      throw new InvalidInputError('remoteBaseDir 不能包含空段、. 或 ..。')
    }
  }
  return normalized
}

export interface ColabDirectFilesRouteInput {
  readonly urlPrefix: string
  readonly remoteBaseDir: string
  readonly maxConcurrency?: number
}

export interface ColabDirectFilesRoute {
  readonly urlPrefix: string
  readonly remoteBaseDir: string
  readonly maxConcurrency: number
}

/** 校验并归一化隧道声明式 A1 分流路由。 */
export function normalizeColabDirectFilesRoute(
  input: ColabDirectFilesRouteInput,
): ColabDirectFilesRoute {
  const urlPrefix = input.urlPrefix
  if (typeof urlPrefix !== 'string' || urlPrefix.length === 0) {
    throw new ConfigError('directFilesRoutes[].urlPrefix 不能为空。')
  }
  if (!urlPrefix.startsWith('/')) {
    throw new ConfigError('directFilesRoutes[].urlPrefix 必须以 / 开头。')
  }
  if (CONTROL_CHARACTER_PATTERN.test(urlPrefix)) {
    throw new ConfigError('directFilesRoutes[].urlPrefix 含控制字符。')
  }
  if (/[\\%?#]/.test(urlPrefix) || urlPrefix.includes('..')) {
    throw new ConfigError('directFilesRoutes[].urlPrefix 不能包含查询串、编码或 ..。')
  }
  if (urlPrefix !== '/') {
    const trimmedPrefix = urlPrefix.endsWith('/') ? urlPrefix.slice(0, -1) : urlPrefix
    const prefixSegments = trimmedPrefix.split('/').slice(1)
    for (const segment of prefixSegments) {
      if (segment.length === 0 || segment === '.' || segment === '..') {
        throw new ConfigError('directFilesRoutes[].urlPrefix 不能包含空段、. 或 ..。')
      }
    }
  }
  let remoteBaseDir: string
  try {
    remoteBaseDir = normalizeColabRemoteBaseDir(input.remoteBaseDir)
  } catch (error: unknown) {
    throw new ConfigError(
      error instanceof Error ? error.message : 'directFilesRoutes[].remoteBaseDir 非法。',
    )
  }
  const maxConcurrency = input.maxConcurrency ?? DEFAULT_COLAB_FILES_MAX_CONCURRENCY
  if (
    !Number.isInteger(maxConcurrency) ||
    maxConcurrency < MIN_COLAB_FILES_CONCURRENCY ||
    maxConcurrency > MAX_COLAB_FILES_CONCURRENCY
  ) {
    throw new ConfigError(
      `directFilesRoutes[].maxConcurrency 必须在 ${String(MIN_COLAB_FILES_CONCURRENCY)}-${String(MAX_COLAB_FILES_CONCURRENCY)} 之间，当前值：${String(maxConcurrency)}`,
    )
  }
  return { urlPrefix, remoteBaseDir, maxConcurrency }
}

/**
 * 判断请求是否命中 directFilesRoutes 并解析远端路径。
 * 未命中返回 null；命中前缀但相对路径非法时抛 INVALID_INPUT（绝不回落到隧道）。
 */
export function resolveColabDirectFilesRoutePath(
  route: ColabDirectFilesRoute,
  method: string,
  requestUrl: string,
): string | null {
  if (method !== 'GET' && method !== 'HEAD') {
    return null
  }
  const queryIndex = requestUrl.indexOf('?')
  const rawPath = queryIndex >= 0 ? requestUrl.slice(0, queryIndex) : requestUrl
  if (!rawPath.startsWith(route.urlPrefix)) {
    return null
  }
  const rawRelative = rawPath.slice(route.urlPrefix.length)
  if (rawRelative.length === 0) {
    throw new InvalidInputError('下载路径缺少文件名。')
  }
  if (CONTROL_CHARACTER_PATTERN.test(rawRelative) || rawRelative.includes('\\')) {
    throw new InvalidInputError('下载路径含控制字符或反斜杠。')
  }
  if (ENCODED_TRAVERSAL_PATTERN.test(rawRelative)) {
    throw new InvalidInputError('下载路径含编码穿越。')
  }
  let decoded: string
  try {
    decoded = decodeURIComponent(rawRelative)
  } catch {
    throw new InvalidInputError('下载路径含非法编码。')
  }
  if (decoded.includes('%') || CONTROL_CHARACTER_PATTERN.test(decoded) || /[\\?#]/.test(decoded)) {
    throw new InvalidInputError('下载路径含二次编码或非法字符。')
  }
  if (decoded.endsWith('/')) {
    throw new InvalidInputError('下载路径不能指向目录。')
  }
  const segments = decoded.split('/')
  for (const segment of segments) {
    if (segment.length === 0 || segment === '.' || segment === '..') {
      throw new InvalidInputError('下载路径不能包含空段、. 或 ..。')
    }
  }
  const basePrefix = route.remoteBaseDir === '/content' ? '' : route.remoteBaseDir
  return normalizeColabContentFilePath(`${basePrefix}/${decoded}`)
}

/* ------------------------------------------------------------------ */
/* FIFO 并发限制器                                                     */
/* ------------------------------------------------------------------ */

export interface ColabConcurrencyLimiterStats {
  readonly active: number
  readonly queued: number
}

export interface ColabConcurrencyLimiter {
  readonly maxConcurrency: number
  acquire(signal?: AbortSignal): Promise<() => void>
  stats(): ColabConcurrencyLimiterStats
  close(): void
}

/** 内置 FIFO 并发限制器；排队与取消响应 AbortSignal。 */
export function createColabFifoLimiter(maxConcurrency: number): ColabConcurrencyLimiter {
  if (
    !Number.isInteger(maxConcurrency) ||
    maxConcurrency < MIN_COLAB_FILES_CONCURRENCY ||
    maxConcurrency > MAX_COLAB_FILES_CONCURRENCY
  ) {
    throw new ConfigError(
      `并发上限必须在 ${String(MIN_COLAB_FILES_CONCURRENCY)}-${String(MAX_COLAB_FILES_CONCURRENCY)} 之间，当前值：${String(maxConcurrency)}`,
    )
  }
  let active = 0
  let closed = false
  interface Waiter {
    readonly resolve: (release: () => void) => void
    readonly reject: (error: Error) => void
    readonly cleanup: () => void
  }
  const queue: Waiter[] = []

  const makeRelease = (): (() => void) => {
    let released = false
    return () => {
      if (released) return
      released = true
      active = Math.max(0, active - 1)
      pump()
    }
  }

  function pump(): void {
    while (!closed && active < maxConcurrency && queue.length > 0) {
      const waiter = queue.shift()
      if (waiter === undefined) return
      waiter.cleanup()
      active += 1
      waiter.resolve(makeRelease())
    }
  }

  return {
    maxConcurrency,
    acquire: (signal?: AbortSignal): Promise<() => void> => {
      if (closed) {
        return Promise.reject(new ColabFilesAbortedError('Colab 文件通道已关闭。'))
      }
      if (signal?.aborted === true) {
        return Promise.reject(new ColabFilesAbortedError())
      }
      if (active < maxConcurrency && queue.length === 0) {
        active += 1
        return Promise.resolve(makeRelease())
      }
      return new Promise<() => void>((resolve, reject) => {
        const onAbort = (): void => {
          const index = queue.indexOf(waiter)
          if (index >= 0) {
            queue.splice(index, 1)
          }
          reject(new ColabFilesAbortedError())
        }
        const waiter: Waiter = {
          resolve,
          reject,
          cleanup: () => {
            if (signal !== undefined) {
              signal.removeEventListener('abort', onAbort)
            }
          },
        }
        if (signal !== undefined) {
          signal.addEventListener('abort', onAbort, { once: true })
        }
        queue.push(waiter)
      })
    },
    stats: () => ({ active, queued: queue.length }),
    close: () => {
      closed = true
      for (const waiter of queue.splice(0)) {
        waiter.cleanup()
        waiter.reject(new ColabFilesAbortedError('Colab 文件通道已关闭。'))
      }
    },
  }
}

/* ------------------------------------------------------------------ */
/* A1 原生 /files/ 流式客户端                                          */
/* ------------------------------------------------------------------ */

export interface ColabFileRequestHeaders {
  readonly range?: string
  readonly ifRange?: string
  readonly ifNoneMatch?: string
}

export interface ColabFileOpenInput {
  readonly session: string
  readonly remotePath: string
  readonly method: 'GET' | 'HEAD'
  readonly headers?: ColabFileRequestHeaders
  readonly signal?: AbortSignal
}

export interface ColabFileUpstreamResponse {
  readonly statusCode: number
  readonly headers: Readonly<Record<string, string>>
  readonly body: Readable | null
  destroy(): void
}

export interface ColabFilesClient {
  openFile(input: ColabFileOpenInput): Promise<ColabFileUpstreamResponse>
  close(): Promise<void>
  /** 诊断/测试用：当前登记的活动上游响应句柄数。 */
  activeResponseCount?(): number
}

export interface ColabFilesTlsOptions {
  readonly ca?: string | Buffer
  readonly rejectUnauthorized?: boolean
}

export interface ColabFilesClientOptions {
  readonly config: ColabConfig
  readonly credentialResolver?: ColabFilesCredentialResolver
  readonly credentialCacheTtlMs?: number
  readonly connectTimeoutMs?: number
  readonly tlsOptions?: ColabFilesTlsOptions
  readonly baseEnv?: NodeJS.ProcessEnv
  readonly logger?: Logger
  readonly now?: () => number
}

interface CredentialCacheEntry {
  readonly credentials: ColabRuntimeProxyCredentials
  readonly expiresAtMillis: number
}

function combineAbortSignals(...signals: ReadonlyArray<AbortSignal | undefined>): AbortSignal {
  const active = signals.filter((signal): signal is AbortSignal => signal !== undefined)
  if (active.length === 0) {
    return new AbortController().signal
  }
  const first = active[0]
  if (active.length === 1 && first !== undefined) {
    return first
  }
  return AbortSignal.any(active)
}

function awaitWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void promise.catch(() => undefined)
    return Promise.reject(new ColabFilesAbortedError('Colab 文件客户端已关闭。'))
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      cleanup()
      reject(new ColabFilesAbortedError('Colab 文件客户端已关闭。'))
    }
    const cleanup = (): void => {
      signal.removeEventListener('abort', onAbort)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        cleanup()
        resolve(value)
      },
      (error: unknown) => {
        cleanup()
        reject(error)
      },
    )
  })
}

function isValidStatus(statusCode: number): boolean {
  return (
    statusCode === 200 ||
    statusCode === 206 ||
    statusCode === 304 ||
    statusCode === 404 ||
    statusCode === 416
  )
}

function pickResponseHeaders(raw: IncomingHttpHeaders): Record<string, string> {
  const picked: Record<string, string> = {}
  for (const name of RESPONSE_HEADER_NAMES) {
    const value = raw[name]
    if (typeof value === 'string' && value.length > 0) {
      picked[name] = value
    } else if (Array.isArray(value) && value.length > 0) {
      picked[name] = value.join(', ')
    }
  }
  return picked
}

function parseExpiryMillis(expiresAt: string | undefined): number | undefined {
  if (expiresAt === undefined) return undefined
  const millis = Date.parse(expiresAt)
  return Number.isFinite(millis) ? millis : undefined
}

/** 构造 A1 原生 /files/ 流式客户端。 */
export function createColabFilesClient(options: ColabFilesClientOptions): ColabFilesClient {
  const config = options.config
  let proxyUrl: URL
  try {
    proxyUrl = new URL(config.proxyUrl)
  } catch {
    throw new ConfigError('Colab 代理 URL 非法。')
  }
  if (proxyUrl.protocol !== 'http:' && proxyUrl.protocol !== 'https:') {
    throw new ConfigError('Colab 代理 URL 只接受 http 或 https。')
  }
  const cacheTtlMs = options.credentialCacheTtlMs ?? DEFAULT_COLAB_CREDENTIAL_CACHE_TTL_MS
  if (!Number.isInteger(cacheTtlMs) || cacheTtlMs <= 0) {
    throw new ConfigError(`凭据缓存时长必须是正整数，当前值：${String(cacheTtlMs)}`)
  }
  const connectTimeoutMs =
    options.connectTimeoutMs ?? DEFAULT_COLAB_FILES_CONNECT_TIMEOUT_MS
  if (!Number.isInteger(connectTimeoutMs) || connectTimeoutMs <= 0) {
    throw new ConfigError(`连接超时必须是正整数，当前值：${String(connectTimeoutMs)}`)
  }
  const logger = options.logger
  const now = options.now ?? (() => Date.now())
  const resolver =
    options.credentialResolver ??
    createOfficialColabFilesCredentialResolver({
      cliBin: config.cliBin,
      proxyUrl: config.proxyUrl,
      timeoutMs: config.cliTimeoutMs,
      ...(options.baseEnv === undefined ? {} : { baseEnv: options.baseEnv }),
    })
  const cache = new Map<string, CredentialCacheEntry>()
  const inflight = new Map<string, Promise<CredentialCacheEntry>>()
  const activeResponses = new Set<ColabFileUpstreamResponse>()
  const shutdownController = new AbortController()

  const cacheEntryExpired = (entry: CredentialCacheEntry): boolean =>
    entry.expiresAtMillis <= now()

  async function resolveCredentialEntry(
    session: string,
    staleEntry?: CredentialCacheEntry,
  ): Promise<{ readonly entry: CredentialCacheEntry; readonly fromCache: boolean }> {
    const existing = cache.get(session)
    if (staleEntry === undefined) {
      if (existing !== undefined && !cacheEntryExpired(existing)) {
        return { entry: existing, fromCache: true }
      }
    } else if (existing !== undefined && existing !== staleEntry && !cacheEntryExpired(existing)) {
      return { entry: existing, fromCache: false }
    } else if (existing === staleEntry) {
      cache.delete(session)
    }
    let pending = inflight.get(session)
    if (pending === undefined) {
      pending = (async (): Promise<CredentialCacheEntry> => {
        const credentials = await resolver.resolve(session, {
          signal: shutdownController.signal,
        })
        const resolvedAt = now()
        let expiresAtMillis = resolvedAt + cacheTtlMs
        const declaredExpiry = parseExpiryMillis(credentials.expiresAt)
        if (declaredExpiry !== undefined && declaredExpiry < expiresAtMillis) {
          expiresAtMillis = declaredExpiry
        }
        return { credentials, expiresAtMillis }
      })()
      const tracked = pending
      inflight.set(session, tracked)
      void tracked.then(
        () => {
          if (inflight.get(session) === tracked) inflight.delete(session)
        },
        () => {
          if (inflight.get(session) === tracked) inflight.delete(session)
        },
      )
    }
    const entry = await pending
    if (entry.expiresAtMillis > now()) {
      cache.set(session, entry)
    }
    return { entry, fromCache: false }
  }

  function buildTarget(
    runtimeUrl: string,
    remotePath: string,
  ): {
    readonly url: URL
    readonly targetPath: string
    readonly targetPort: number
    readonly targetHostHeader: string
  } {
    let url: URL
    try {
      url = new URL(runtimeUrl)
    } catch {
      throw new ColabFilesProxyError('官方 Colab runtime proxy URL 非法。')
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      throw new ColabFilesProxyError('官方 Colab runtime proxy URL 只接受 http 或 https。')
    }
    const basePath = url.pathname.replace(/\/+$/, '')
    const encodedPath = remotePath
      .split('/')
      .slice(1)
      .map((segment) => encodeURIComponent(segment))
      .join('/')
    const targetPath = `${basePath}/files/${encodedPath}`
    const targetPort = url.port.length > 0 ? Number(url.port) : url.protocol === 'https:' ? 443 : 80
    return {
      url,
      targetPath,
      targetPort,
      targetHostHeader: url.host,
    }
  }

  function connectProxyTunnel(
    targetHost: string,
    targetPort: number,
    signal: AbortSignal | undefined,
  ): Promise<{ readonly socket: import('node:net').Socket; readonly destroy: () => void }> {
    return new Promise((resolve, reject) => {
      let settled = false
      let request: ClientRequest | undefined
      const timer = setTimeout(() => {
        fail(new ColabFilesProxyError('连接本机代理超时。'))
      }, connectTimeoutMs)
      timer.unref()
      const cleanup = (): void => {
        clearTimeout(timer)
        if (signal !== undefined) signal.removeEventListener('abort', onAbort)
      }
      const fail = (error: Error): void => {
        if (settled) return
        settled = true
        cleanup()
        request?.destroy()
        reject(error)
      }
      const onAbort = (): void => {
        fail(new ColabFilesAbortedError())
      }
      if (signal?.aborted === true) {
        fail(new ColabFilesAbortedError())
        return
      }
      if (signal !== undefined) {
        signal.addEventListener('abort', onAbort, { once: true })
      }
      const headers: Record<string, string> = {
        Host: `${targetHost}:${String(targetPort)}`,
      }
      if (proxyUrl.username.length > 0 || proxyUrl.password.length > 0) {
        const raw = `${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`
        headers['Proxy-Authorization'] = `Basic ${Buffer.from(raw).toString('base64')}`
      }
      const proxyPort =
        proxyUrl.port.length > 0 ? Number(proxyUrl.port) : proxyUrl.protocol === 'https:' ? 443 : 80
      const requestFn = proxyUrl.protocol === 'https:' ? httpsRequest : httpRequest
      try {
        request = requestFn(
          {
            host: proxyUrl.hostname,
            port: proxyPort,
            method: 'CONNECT',
            path: `${targetHost}:${String(targetPort)}`,
            headers,
            agent: false,
          },
          (response) => {
            response.resume()
            fail(
              new ColabFilesProxyError(
                `本机代理未接受 CONNECT（HTTP ${String(response.statusCode ?? 0)}）。`,
              ),
            )
          },
        )
      } catch {
        fail(new ColabFilesProxyError('无法连接本机代理。'))
        return
      }
      request.once('connect', (response, socket) => {
        if (settled) {
          socket.destroy()
          return
        }
        if (response.statusCode !== 200) {
          socket.destroy()
          fail(
            new ColabFilesProxyError(
              `本机代理 CONNECT 失败（HTTP ${String(response.statusCode ?? 0)}）。`,
            ),
          )
          return
        }
        settled = true
        cleanup()
        resolve({ socket, destroy: () => socket.destroy() })
      })
      request.once('error', () => {
        fail(new ColabFilesProxyError('连接本机代理失败。'))
      })
      request.end()
    })
  }

  async function performRequest(input: {
    readonly session: string
    readonly credentials: ColabRuntimeProxyCredentials
    readonly remotePath: string
    readonly method: 'GET' | 'HEAD'
    readonly requestHeaders: ColabFileRequestHeaders
    readonly signal?: AbortSignal
  }): Promise<ColabFileUpstreamResponse> {
    const target = buildTarget(input.credentials.url, input.remotePath)
    const targetHost = target.url.hostname
    const tunnel = await connectProxyTunnel(targetHost, target.targetPort, input.signal)
    const isHttps = target.url.protocol === 'https:'
    const agent = isHttps
      ? new HttpsAgent({ keepAlive: false, maxSockets: 1 })
      : new HttpAgent({ keepAlive: false, maxSockets: 1 })
    const tlsOptions: TlsConnectionOptions = { socket: tunnel.socket }
    if (isIP(targetHost) === 0) {
      tlsOptions.servername = targetHost
    }
    if (options.tlsOptions?.ca !== undefined) {
      tlsOptions.ca = options.tlsOptions.ca
    }
    if (options.tlsOptions?.rejectUnauthorized !== undefined) {
      tlsOptions.rejectUnauthorized = options.tlsOptions.rejectUnauthorized
    }
    const createConnection = (
      _createOptions: unknown,
      callback: (error: Error | null, stream: import('node:stream').Duplex) => void,
    ): import('node:net').Socket | undefined => {
      try {
        if (isHttps) {
          const tlsSocket = tlsConnect(tlsOptions)
          tlsSocket.once('secureConnect', () => {
            callback(null, tlsSocket)
          })
          tlsSocket.once('error', (error) => {
            callback(error, tlsSocket)
          })
          return tlsSocket
        }
        callback(null, tunnel.socket)
        return tunnel.socket
      } catch (error: unknown) {
        callback(error instanceof Error ? error : new Error('TLS 连接失败'), tunnel.socket)
        return undefined
      }
    }
    ;(agent as HttpAgent).createConnection =
      createConnection as unknown as HttpAgent['createConnection']

    const headers: Record<string, string> = {
      Host: target.targetHostHeader,
      'X-Colab-Runtime-Proxy-Token': input.credentials.token,
      'X-Colab-Client-Agent': 'colab-cli',
      'accept-encoding': 'identity',
      connection: 'close',
    }
    if (input.requestHeaders.range !== undefined) {
      headers['range'] = input.requestHeaders.range
    }
    if (input.requestHeaders.ifRange !== undefined) {
      headers['if-range'] = input.requestHeaders.ifRange
    }
    if (input.requestHeaders.ifNoneMatch !== undefined) {
      headers['if-none-match'] = input.requestHeaders.ifNoneMatch
    }
    const requestFn = isHttps ? httpsRequest : httpRequest
    return await new Promise<ColabFileUpstreamResponse>((resolve, reject) => {
      let settled = false
      let responseTimer: NodeJS.Timeout | undefined
      const cleanup = (): void => {
        if (responseTimer !== undefined) clearTimeout(responseTimer)
        if (input.signal !== undefined) input.signal.removeEventListener('abort', onAbort)
      }
      const fail = (error: Error): void => {
        if (settled) return
        settled = true
        cleanup()
        agent.destroy()
        tunnel.destroy()
        reject(error)
      }
      const onAbort = (): void => {
        fail(new ColabFilesAbortedError())
      }
      if (input.signal?.aborted === true) {
        fail(new ColabFilesAbortedError())
        return
      }
      if (input.signal !== undefined) {
        input.signal.addEventListener('abort', onAbort, { once: true })
      }
      responseTimer = setTimeout(() => {
        fail(new ColabFilesProxyError('等待 Colab runtime proxy 响应超时。'))
      }, connectTimeoutMs)
      responseTimer.unref()
      let request: ClientRequest
      try {
        request = requestFn(
          {
            host: targetHost,
            port: target.targetPort,
            path: target.targetPath,
            method: input.method,
            headers,
            agent,
          },
          (response: IncomingMessage) => {
            if (settled) {
              response.destroy()
              return
            }
            settled = true
            const statusCode = response.statusCode ?? 502
            if (responseTimer !== undefined) clearTimeout(responseTimer)
            if (input.signal !== undefined) input.signal.removeEventListener('abort', onAbort)
            const responseHeaders = pickResponseHeaders(response.headers)
            const hasBody = input.method !== 'HEAD' && statusCode !== 304 && statusCode !== 204
            let body: Readable | null = null
            if (hasBody) {
              body = response
            } else {
              response.once('error', () => undefined)
              response.resume()
            }
            let finished = false
            let handle: ColabFileUpstreamResponse
            const finish = (): void => {
              if (finished) return
              finished = true
              if (input.signal !== undefined) {
                input.signal.removeEventListener('abort', onStreamAbort)
              }
              activeResponses.delete(handle)
              agent.destroy()
              tunnel.destroy()
            }
            const onStreamAbort = (): void => {
              handle.destroy()
            }
            handle = {
              statusCode,
              headers: responseHeaders,
              body,
              destroy: () => {
                if (input.signal !== undefined) {
                  input.signal.removeEventListener('abort', onStreamAbort)
                }
                response.destroy()
                request.destroy()
                agent.destroy()
                tunnel.destroy()
                finish()
              },
            }
            if (!finished) {
              activeResponses.add(handle)
            }
            if (input.signal !== undefined) {
              input.signal.addEventListener('abort', onStreamAbort, { once: true })
              if (input.signal.aborted) {
                onStreamAbort()
              }
            }
            if (!finished) {
              if (body !== null) {
                body.once('end', finish)
                body.once('close', finish)
                body.once('error', finish)
              } else {
                finish()
              }
            }
            resolve(handle)
          },
        )
      } catch {
        fail(new ColabFilesProxyError(`无法请求 Colab runtime proxy（session=${input.session}）。`))
        return
      }
      request.once('error', () => {
        fail(new ColabFilesProxyError(`请求 Colab runtime proxy 失败（session=${input.session}）。`))
      })
      request.end()
    })
  }

  return {
    async openFile(input: ColabFileOpenInput): Promise<ColabFileUpstreamResponse> {
      const session = input.session.trim()
      if (session.length === 0) {
        throw new InvalidInputError('session 不能为空。')
      }
      const remotePath = normalizeColabContentFilePath(input.remotePath)
      const requestHeaders = input.headers ?? {}
      const requestSignal = combineAbortSignals(input.signal, shutdownController.signal)
      if (requestSignal.aborted) {
        throw new ColabFilesAbortedError('Colab 文件客户端已关闭。')
      }
      let current = await awaitWithAbort(resolveCredentialEntry(session), requestSignal)
      let retried = false
      for (;;) {
        const response = await performRequest({
          session,
          credentials: current.entry.credentials,
          remotePath,
          method: input.method,
          requestHeaders,
          signal: requestSignal,
        })
        const statusCode = response.statusCode
        if (
          !retried &&
          (statusCode === 401 ||
            statusCode === 403 ||
            (statusCode === 404 && current.fromCache))
        ) {
          response.destroy()
          current = await awaitWithAbort(
            resolveCredentialEntry(session, current.entry),
            requestSignal,
          )
          retried = true
          continue
        }
        if (statusCode === 401 || statusCode === 403) {
          response.destroy()
          cache.delete(session)
          throw new ColabFilesProxyError(
            `官方 Colab runtime proxy 拒绝访问令牌（session=${session}，HTTP ${String(statusCode)}）。`,
          )
        }
        if (!isValidStatus(statusCode)) {
          response.destroy()
          throw new ColabFilesProxyError(
            `Colab runtime proxy 返回非法状态（session=${session}，HTTP ${String(statusCode)}）。`,
          )
        }
        logger?.info('colab.files.upstream_response', {
          session,
          path: remotePath,
          method: input.method,
          status: statusCode,
          retried,
        })
        return response
      }
    },

    close: async (): Promise<void> => {
      shutdownController.abort(new ColabFilesAbortedError('Colab 文件客户端已关闭。'))
      for (const response of [...activeResponses]) {
        response.destroy()
      }
      activeResponses.clear()
      cache.clear()
    },

    activeResponseCount: (): number => activeResponses.size,
  }
}

export type { ColabFilesClient as ColabFilesProxyClient }
