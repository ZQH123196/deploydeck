import type { Readable } from 'node:stream'
import type { ConsoleSession } from '../console/channel-factory.js'
import { openConsoleSession } from '../console/channel-factory.js'
import { detectWsl } from '../console/chrome.js'
import { readProcessEnv, resolveColabConfig, type ColabConfig } from '../config/paths.js'
import {
  ColabFileNotFoundError,
  ColabFilesProxyError,
  InvalidInputError,
} from '../errors.js'
import type { Logger } from '../logging/logger.js'
import { HttpError } from '../service/http-errors.js'
import { systemClock, type Clock } from '../util/clock.js'
import {
  createColabCli,
  type ColabCliPort,
  type ColabProcessExecutor,
  type ColabUsage,
} from './cli.js'
import {
  createColabTunnelManager,
  type ColabProbeResult,
  type ColabTunnelManager,
  type ColabTunnelView,
  type StartColabTunnelInput,
} from './tunnels.js'
import {
  createColabRuntimeManager,
  type AcquireColabRuntimeInput,
  type ColabAcquireJobView,
  type ColabRuntimeManager,
  type ColabStopResult,
} from './runtime.js'
import {
  createColabFilesClient,
  createColabFifoLimiter,
  normalizeColabContentFilePath,
  type ColabFileRequestHeaders,
  type ColabFilesClient,
} from './files-proxy.js'
import {
  buildColabLoginCommand,
  createColabWebDriverFromSession,
  decideColabLoginState,
  type ColabWebDriver,
} from './page.js'

export interface ColabFileDownloadInput {
  readonly session: string
  readonly path: string
  readonly method: 'GET' | 'HEAD'
  readonly range?: string
  readonly ifRange?: string
  readonly ifNoneMatch?: string
  readonly signal?: AbortSignal
}

export interface ColabFileDownload {
  readonly statusCode: number
  readonly headers: Readonly<Record<string, string>>
  readonly body: Readable | null
}

/** Colab 服务对外契约（REST 路由只依赖这个接口）。 */
export interface ColabApi {
  getUsage(): Promise<ColabUsage>
  getStatus(): Promise<ColabStatusView>
  probe(input: { readonly session?: string }): Promise<ColabProbeResult>
  startTunnel(input: StartColabTunnelInput): Promise<ColabTunnelView>
  listTunnels(): Promise<{ readonly tunnels: readonly ColabTunnelView[] }>
  stopTunnel(tunnelId: string): Promise<ColabTunnelView>
  startAcquire(input: AcquireColabRuntimeInput): Promise<ColabAcquireJobView>
  getAcquire(jobId: string): Promise<ColabAcquireJobView>
  cancelAcquire(jobId: string): Promise<ColabAcquireJobView>
  stopRuntime(): Promise<ColabStopResult>
  /** 经 A1 原生 /files/ 通道打开受管只读文件下载流。 */
  openFile(input: ColabFileDownloadInput): Promise<ColabFileDownload>
  /** 服务退出时清理全部 Colab 隧道、代理与资源。 */
  close(): Promise<void>
}

export interface ColabStatusView {
  readonly cdpPort: number
  readonly cdpReachable: boolean
  readonly signedIn: boolean
  readonly loginRequired: boolean
  readonly colabUrl: string
  readonly proxyUrl: string
  readonly chromeProfileDir: string
  readonly loginCommand: string | null
}

export interface ColabServiceOptions {
  readonly config: ColabConfig
  /** 官方 colab-cli 适配器。缺省按 config 构造。 */
  readonly cli?: ColabCliPort
  /** 页面驱动工厂。缺省按独立 Chrome 配置打开最小化专用 Chrome。 */
  readonly createDriver?: () => Promise<ColabWebDriver>
  /** CDP 只读连通检查。缺省对 `/json/version` 发短超时探测。 */
  readonly probeCdp?: (debugBaseUrl: string) => Promise<boolean>
  readonly clock?: Clock
  readonly logger?: Logger
  /** 隧道与探活管理器。缺省按 config 与 cli 构造。 */
  readonly tunnelManager?: ColabTunnelManager
  /** 分卡状态机。缺省按 config、cli 与页面驱动工厂构造。 */
  readonly runtimeManager?: ColabRuntimeManager
  /** 官方 CLI 命令执行器注入（测试用）。 */
  readonly executeCli?: ColabProcessExecutor
  /** A1 原生 /files/ 客户端注入（测试用）。 */
  readonly filesClient?: ColabFilesClient
  readonly baseEnv?: NodeJS.ProcessEnv
}

const CDP_PROBE_TIMEOUT_MS = 2_000

function defaultProbeCdp(debugBaseUrl: string): Promise<boolean> {
  return fetch(`${debugBaseUrl}/json/version`, {
    signal: AbortSignal.timeout(CDP_PROBE_TIMEOUT_MS),
  }).then(
    (response) => response.ok,
    () => false,
  )
}

async function openColabSession(config: ColabConfig, logger?: Logger): Promise<ConsoleSession> {
  return await openConsoleSession({
    consoleUrl: config.colabUrl,
    port: config.cdpPort,
    chromeProfileDir: config.chromeProfileDir,
    proxyServer: config.proxyUrl,
    wsl: detectWsl(),
    backgroundLaunch: true,
    pageBinding: 'dedicated',
    keepPage: true,
    ...(logger === undefined ? {} : { logger }),
  })
}

export function createColabService(options: ColabServiceOptions): ColabApi {
  const config = options.config
  const clock = options.clock ?? systemClock
  const cli =
    options.cli ??
    createColabCli({
      cliBin: config.cliBin,
      proxyUrl: config.proxyUrl,
      timeoutMs: config.cliTimeoutMs,
      ...(options.executeCli === undefined ? {} : { execute: options.executeCli }),
      ...(options.baseEnv === undefined ? {} : { baseEnv: options.baseEnv }),
    })
  const probeCdp = options.probeCdp ?? defaultProbeCdp
  const filesClient =
    options.filesClient ??
    createColabFilesClient({
      config,
      ...(options.logger === undefined ? {} : { logger: options.logger }),
      ...(options.baseEnv === undefined ? {} : { baseEnv: options.baseEnv }),
    })
  const filesLimiter = createColabFifoLimiter(3)
  const tunnelManager =
    options.tunnelManager ??
    createColabTunnelManager({
      config,
      cli,
      filesClient,
      clock,
      ...(options.logger === undefined ? {} : { logger: options.logger }),
    })
  const loginCommand = buildColabLoginCommand(config)
  const debugBaseUrl = `http://127.0.0.1:${String(config.cdpPort)}`

  const createDriver =
    options.createDriver ??
    (async (): Promise<ColabWebDriver> => {
      const session = await openColabSession(config, options.logger)
      return createColabWebDriverFromSession(session, config, clock)
    })
  const runtimeManager =
    options.runtimeManager ??
    createColabRuntimeManager({
      config,
      cli,
      createDriver,
      tunnelManager,
      clock,
      probeCdp,
      ...(options.logger === undefined ? {} : { logger: options.logger }),
    })

  return {
    getUsage: async (): Promise<ColabUsage> => {
      return await cli.getUsage()
    },

    getStatus: async (): Promise<ColabStatusView> => {
      const cdpReachable = await probeCdp(debugBaseUrl)
      if (!cdpReachable) {
        return {
          cdpPort: config.cdpPort,
          cdpReachable: false,
          signedIn: false,
          loginRequired: true,
          colabUrl: config.colabUrl,
          proxyUrl: config.proxyUrl,
          chromeProfileDir: config.chromeProfileDir,
          loginCommand,
        }
      }
      const driver = await createDriver()
      try {
        await driver.open()
        const probe = await driver.readProbe()
        const signedIn = decideColabLoginState(probe) === 'logged-in'
        return {
          cdpPort: config.cdpPort,
          cdpReachable: true,
          signedIn,
          loginRequired: !signedIn,
          colabUrl: config.colabUrl,
          proxyUrl: config.proxyUrl,
          chromeProfileDir: config.chromeProfileDir,
          loginCommand: signedIn ? null : loginCommand,
        }
      } finally {
        await driver.close().catch(() => undefined)
      }
    },

    probe: async (input) => await tunnelManager.probe(input),

    startTunnel: async (input) => await tunnelManager.startTunnel(input),

    listTunnels: async () => ({ tunnels: tunnelManager.listTunnels() }),

    stopTunnel: async (tunnelId: string) => {
      const view = await tunnelManager.stopTunnel(tunnelId)
      if (view === null) {
        throw new HttpError(404, 'COLAB_TUNNEL_NOT_FOUND', `Colab 隧道不存在：${tunnelId}。`)
      }
      return view
    },

    startAcquire: async (input) => await runtimeManager.startAcquire(input),

    getAcquire: async (jobId: string) => {
      const view = await runtimeManager.getJob(jobId)
      if (view === null) {
        throw new HttpError(404, 'COLAB_ACQUIRE_NOT_FOUND', `Colab 分卡任务不存在：${jobId}。`)
      }
      return view
    },

    cancelAcquire: async (jobId: string) => {
      const view = await runtimeManager.cancelJob(jobId)
      if (view === null) {
        throw new HttpError(404, 'COLAB_ACQUIRE_NOT_FOUND', `Colab 分卡任务不存在：${jobId}。`)
      }
      return view
    },

    stopRuntime: async () => await runtimeManager.stopRuntime(),

    openFile: async (input: ColabFileDownloadInput): Promise<ColabFileDownload> => {
      const session = input.session.trim()
      if (session.length === 0) {
        throw new InvalidInputError('session 不能为空。')
      }
      const remotePath = normalizeColabContentFilePath(input.path)
      const release = await filesLimiter.acquire(input.signal)
      let released = false
      const releaseOnce = (): void => {
        if (released) return
        released = true
        release()
      }
      const requestHeaders: ColabFileRequestHeaders = {
        ...(input.range === undefined ? {} : { range: input.range }),
        ...(input.ifRange === undefined ? {} : { ifRange: input.ifRange }),
        ...(input.ifNoneMatch === undefined ? {} : { ifNoneMatch: input.ifNoneMatch }),
      }
      let upstream: Awaited<ReturnType<ColabFilesClient['openFile']>>
      try {
        upstream = await filesClient.openFile({
          session,
          remotePath,
          method: input.method,
          headers: requestHeaders,
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        })
      } catch (error: unknown) {
        releaseOnce()
        throw error
      }
      let removeAbortListener = (): void => undefined
      const cleanupStream = (): void => {
        removeAbortListener()
        releaseOnce()
      }
      if (input.signal !== undefined) {
        const signal = input.signal
        const onAbort = (): void => {
          upstream.destroy()
        }
        if (signal.aborted) {
          onAbort()
        } else {
          signal.addEventListener('abort', onAbort, { once: true })
          removeAbortListener = (): void => {
            signal.removeEventListener('abort', onAbort)
          }
        }
      }
      if (upstream.statusCode === 404) {
        upstream.destroy()
        cleanupStream()
        throw new ColabFileNotFoundError(remotePath)
      }
      if (
        upstream.statusCode !== 200 &&
        upstream.statusCode !== 206 &&
        upstream.statusCode !== 304 &&
        upstream.statusCode !== 416
      ) {
        upstream.destroy()
        cleanupStream()
        throw new ColabFilesProxyError(
          `Colab runtime proxy 返回非法状态（session=${session}，HTTP ${String(upstream.statusCode)}）。`,
        )
      }
      if (upstream.body === null) {
        cleanupStream()
      } else {
        const body = upstream.body
        body.once('end', cleanupStream)
        body.once('close', cleanupStream)
        body.once('error', cleanupStream)
      }
      return {
        statusCode: upstream.statusCode,
        headers: upstream.headers,
        body: upstream.body,
      }
    },

    close: async (): Promise<void> => {
      try {
        await runtimeManager.close()
      } finally {
        try {
          await tunnelManager.close()
        } finally {
          filesLimiter.close()
          await filesClient.close().catch(() => undefined)
        }
      }
    },
  }
}

/** 生产装配：从进程环境解析 Colab 配置并构造服务。 */
export function createRealColabService(logger?: Logger): ColabApi {
  const config = resolveColabConfig(readProcessEnv())
  return createColabService({
    config,
    ...(logger === undefined ? {} : { logger }),
  })
}
