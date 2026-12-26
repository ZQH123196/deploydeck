import { spawn, type ChildProcess } from 'node:child_process'
import { mkdir, unlink } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ColabConfig } from '../config/paths.js'
import {
  ColabTunnelError,
  ConfigError,
  DeploydeckError,
  isDeploydeckErrorWithCode,
} from '../errors.js'
import type { Logger } from '../logging/logger.js'
import { systemClock, type Clock } from '../util/clock.js'
import { beijingIso } from '../util/time.js'
import type { ColabCliPort } from './cli.js'
import {
  createHttpQueueProxy,
  type HttpQueueProxy,
  type HttpQueueProxyOptions,
  type HttpQueueProxyStats,
} from './http-queue-proxy.js'
import {
  createColabFilesClient,
  normalizeColabDirectFilesRoute,
  type ColabDirectFilesRoute,
  type ColabDirectFilesRouteInput,
  type ColabFilesClient,
} from './files-proxy.js'

/**
 * Colab SSH ControlMaster 隧道与只读探活管理器。
 *
 * 判据（Item 139）：
 * - 控制 socket 与证据全部落在 deploydeck 受管状态目录，严禁写系统 /tmp/；
 * - 仅允许回环监听；
 * - 携带 ServerAliveInterval=30 / ServerAliveCountMax=3；
 * - 端口转发经官方 /colab/ssh 桥接脚本（仅调用官方 colab-cli），不引入第三方公网隧道；
 * - 可选在指定端口前挂本地 HTTP 下载排队代理；
 * - 服务退出时关闭全部隧道、代理与进程。
 */

export const COLAB_SSH_CONTROL_HOST = 'root@colab-runtime'
export const COLAB_TUNNEL_LISTEN_HOST = '127.0.0.1'
export const COLAB_SSH_SERVER_ALIVE_INTERVAL_SEC = 30
export const COLAB_SSH_SERVER_ALIVE_COUNT_MAX = 3
export const DEFAULT_COLAB_SSH_CONNECT_TIMEOUT_SEC = 20
export const DEFAULT_COLAB_PROBE_TIMEOUT_MS = 45_000
export const COLAB_PROBE_MARKER = '__DEPLOYDECK_DF__'
export const COLAB_PROBE_COMMAND =
  'nvidia-smi --query-gpu=name,memory.total --format=csv,noheader,nounits; ' +
  `echo ${COLAB_PROBE_MARKER}; df -B1 /content`

export interface ColabTunnelForwardInput {
  readonly remotePort: number
  readonly localPort: number
  readonly queueHttp?: boolean
  /** 可选：声明式 A1 原生 /files/ 透明分流路由。 */
  readonly directFilesRoutes?: readonly ColabDirectFilesRouteInput[]
}

export interface StartColabTunnelInput {
  readonly session: string
  readonly forwards: readonly ColabTunnelForwardInput[]
  readonly maxHttpConcurrency?: number
}

export interface ColabTunnelForwardView {
  readonly remotePort: number
  readonly localPort: number
  readonly queueHttp: boolean
  /** 开启排队代理时，SSH 转发实际绑定的内部回环端口；否则为 null。 */
  readonly internalPort: number | null
  /** 排队代理实时统计；直连转发为 null。 */
  readonly stats: HttpQueueProxyStats | null
  /** 已配置的 A1 直连文件分流路由；未配置为空数组。 */
  readonly directFilesRoutes: readonly ColabDirectFilesRoute[]
}

export interface ColabTunnelView {
  readonly tunnelId: string
  readonly session: string
  readonly state: 'open' | 'closed' | 'failed'
  readonly openedAt: string
  readonly closedAt: string | null
  readonly closeReason: string | null
  readonly error: { readonly code: string; readonly message: string } | null
  readonly forwards: readonly ColabTunnelForwardView[]
  readonly controlSocketPath: string
  readonly links: { readonly self: string; readonly stop: string }
}

export interface ColabProbeResult {
  readonly session: string
  readonly reachable: true
  readonly gpuModel: string | null
  readonly vramMiB: number | null
  readonly contentFreeBytes: number | null
  readonly durationMs: number
}

export interface ColabPortForwardStartRequest {
  readonly tunnelId: string
  readonly session: string
  readonly forwards: readonly {
    readonly listenPort: number
    readonly remotePort: number
  }[]
  readonly controlSocketPath: string
  readonly proxyUrl: string
  readonly cliBin: string
  readonly logger?: Logger
}

export interface ColabPortForwardProcess {
  /** 转发进程意外退出时 reject；正常停止时 resolve。 */
  wait(): Promise<void>
  stop(): Promise<void>
}

export interface ColabProbeCommandRequest {
  readonly session: string
  readonly command: string
  readonly proxyUrl: string
  readonly cliBin: string
  readonly timeoutMs: number
}

export interface ColabProbeCommandResult {
  readonly exitCode: number | null
  readonly stdout: string
  readonly stderr: string
  readonly timedOut: boolean
  readonly durationMs: number
}

export interface ColabSshRunner {
  startPortForward(request: ColabPortForwardStartRequest): Promise<ColabPortForwardProcess>
  runProbe(request: ColabProbeCommandRequest): Promise<ColabProbeCommandResult>
}

export interface ColabTunnelManagerOptions {
  readonly config: ColabConfig
  readonly cli?: ColabCliPort
  readonly runner?: ColabSshRunner
  readonly proxyFactory?: (options: HttpQueueProxyOptions) => HttpQueueProxy
  /** A1 原生 /files/ 客户端；缺省按 config 构造并在 close 时回收。 */
  readonly filesClient?: ColabFilesClient
  readonly clock?: Clock
  readonly logger?: Logger
  readonly tunnelIdGenerator?: () => string
  readonly now?: () => number
}

export interface ColabTunnelManager {
  startTunnel(input: StartColabTunnelInput): Promise<ColabTunnelView>
  listTunnels(): readonly ColabTunnelView[]
  stopTunnel(tunnelId: string): Promise<ColabTunnelView | null>
  probe(input: { readonly session?: string }): Promise<ColabProbeResult>
  stopAll(reason: string): Promise<void>
  close(): Promise<void>
}

/** 托管桥接脚本路径。源码与 dist 同构：`<colab>/scripts/colab-ssh-bridge.mjs`。 */
export function resolveColabSshBridgeScriptPath(): string {
  return fileURLToPath(new URL('./scripts/colab-ssh-bridge.mjs', import.meta.url))
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

/** 构造 OpenSSH ProxyCommand：经托管桥接脚本调用官方 colab-cli。 */
export function buildColabProxyCommand(input: {
  readonly session: string
  readonly cliBin: string
  readonly proxyUrl: string
  readonly bridgeScriptPath?: string
  readonly nodePath?: string
}): string {
  const bridge = input.bridgeScriptPath ?? resolveColabSshBridgeScriptPath()
  const node = input.nodePath ?? process.execPath
  return [
    shellQuote(node),
    shellQuote(bridge),
    '--session',
    shellQuote(input.session),
    '--cli',
    shellQuote(input.cliBin),
    '--proxy',
    shellQuote(input.proxyUrl),
  ].join(' ')
}

export interface ColabSshArgsInput {
  readonly controlSocketPath: string
  readonly proxyCommand: string
  readonly forwards: readonly { readonly listenPort: number; readonly remotePort: number }[]
}

/** 构造 ControlMaster 端口转发的 OpenSSH 参数（纯函数，单测可断言）。 */
export function buildColabTunnelSshArgs(input: ColabSshArgsInput): readonly string[] {
  const args = [
    '-M',
    '-N',
    '-S',
    input.controlSocketPath,
    '-o',
    'ControlMaster=yes',
    '-o',
    `ControlPath=${input.controlSocketPath}`,
    '-o',
    `ServerAliveInterval=${String(COLAB_SSH_SERVER_ALIVE_INTERVAL_SEC)}`,
    '-o',
    `ServerAliveCountMax=${String(COLAB_SSH_SERVER_ALIVE_COUNT_MAX)}`,
    '-o',
    'ExitOnForwardFailure=yes',
    '-o',
    'BatchMode=yes',
    '-o',
    'StrictHostKeyChecking=no',
    '-o',
    'UserKnownHostsFile=/dev/null',
    '-o',
    'LogLevel=ERROR',
    '-o',
    `ProxyCommand=${input.proxyCommand}`,
  ]
  for (const forward of input.forwards) {
    args.push(
      '-L',
      `${COLAB_TUNNEL_LISTEN_HOST}:${String(forward.listenPort)}:${COLAB_TUNNEL_LISTEN_HOST}:${String(forward.remotePort)}`,
    )
  }
  args.push(COLAB_SSH_CONTROL_HOST)
  return args
}

/** 构造只读探活的 OpenSSH 参数（纯函数）。 */
export function buildColabProbeSshArgs(input: {
  readonly proxyCommand: string
  readonly command: string
}): readonly string[] {
  return [
    '-T',
    '-o',
    'BatchMode=yes',
    '-o',
    'StrictHostKeyChecking=no',
    '-o',
    'UserKnownHostsFile=/dev/null',
    '-o',
    'LogLevel=ERROR',
    '-o',
    `ConnectTimeout=${String(DEFAULT_COLAB_SSH_CONNECT_TIMEOUT_SEC)}`,
    '-o',
    `ServerAliveInterval=${String(COLAB_SSH_SERVER_ALIVE_INTERVAL_SEC)}`,
    '-o',
    `ServerAliveCountMax=${String(COLAB_SSH_SERVER_ALIVE_COUNT_MAX)}`,
    '-o',
    `ProxyCommand=${input.proxyCommand}`,
    COLAB_SSH_CONTROL_HOST,
    input.command,
  ]
}

function createProcessHandle(
  child: ChildProcess,
  label: string,
): ColabPortForwardProcess {
  let stopping = false
  let settled = false
  let resolveWait: () => void = () => undefined
  let rejectWait: (error: unknown) => void = () => undefined
  const waitPromise = new Promise<void>((resolve, reject) => {
    resolveWait = resolve
    rejectWait = reject
  })
  let stderrTail = ''
  child.stderr?.on('data', (chunk: Buffer) => {
    stderrTail = `${stderrTail}${chunk.toString('utf8')}`.slice(-4000)
  })
  child.once('error', (error) => {
    if (settled) return
    settled = true
    rejectWait(new ColabTunnelError(`${label} 进程启动失败：${error.message}`, { cause: error }))
  })
  child.once('close', (code, signal) => {
    if (settled) return
    settled = true
    if (stopping) {
      resolveWait()
      return
    }
    rejectWait(
      new ColabTunnelError(
        `${label} 进程异常退出（退出码 ${String(code)}，信号 ${signal ?? '无'}）` +
          `${stderrTail.trim().length > 0 ? `：${stderrTail.trim()}` : '。'}`,
      ),
    )
  })
  return {
    wait: () => waitPromise,
    stop: async () => {
      if (stopping) {
        await waitPromise.catch(() => undefined)
        return
      }
      stopping = true
      if (settled) {
        await waitPromise.catch(() => undefined)
        return
      }
      child.kill('SIGTERM')
      const timer = setTimeout(() => {
        if (!settled) {
          child.kill('SIGKILL')
        }
      }, 3_000)
      timer.unref()
      await waitPromise.catch(() => undefined)
      clearTimeout(timer)
    },
  }
}

export interface ColabDefaultSshRunnerOptions {
  readonly spawnProcess?: typeof spawn
  /** 探活超时先发 SIGTERM；等待该毫秒数后仍存活则升级 SIGKILL。 */
  readonly probeKillGraceMs?: number
}

/** 构造默认真实 SSH 执行器。spawn 可注入，测试可验证超时升级与必收敛。 */
export function createDefaultColabSshRunner(
  options: ColabDefaultSshRunnerOptions = {},
): ColabSshRunner {
  const spawnProcess = options.spawnProcess ?? spawn
  const probeKillGraceMs = options.probeKillGraceMs ?? 500
  return {
    async startPortForward(request) {
      const proxyCommand = buildColabProxyCommand({
        session: request.session,
        cliBin: request.cliBin,
        proxyUrl: request.proxyUrl,
      })
      const args = buildColabTunnelSshArgs({
        controlSocketPath: request.controlSocketPath,
        proxyCommand,
        forwards: request.forwards,
      })
      request.logger?.info('colab.ssh.forward_start', {
        tunnelId: request.tunnelId,
        session: request.session,
        controlSocketPath: request.controlSocketPath,
        command: `ssh ${args.join(' ')}`,
      })
      const child = spawnProcess('ssh', [...args], {
        stdio: ['ignore', 'ignore', 'pipe'],
        detached: false,
      })
      await new Promise<void>((resolve, reject) => {
        child.once('spawn', () => resolve())
        child.once('error', (error) => reject(new ColabTunnelError(`无法启动 ssh：${error.message}`, { cause: error })))
      })
      return createProcessHandle(child, `Colab SSH 隧道 ${request.tunnelId}`)
    },

    async runProbe(request) {
      const startedAt = Date.now()
      const proxyCommand = buildColabProxyCommand({
        session: request.session,
        cliBin: request.cliBin,
        proxyUrl: request.proxyUrl,
      })
      const args = buildColabProbeSshArgs({ proxyCommand, command: request.command })
      return await new Promise<ColabProbeCommandResult>((resolve) => {
        const child = spawnProcess('ssh', [...args], { stdio: ['ignore', 'pipe', 'pipe'] })
        let stdout = ''
        let stderr = ''
        let timedOut = false
        let settled = false
        let timeoutTimer: NodeJS.Timeout | undefined
        let killTimer: NodeJS.Timeout | undefined
        let settleTimer: NodeJS.Timeout | undefined
        const clearTimers = (): void => {
          if (timeoutTimer !== undefined) clearTimeout(timeoutTimer)
          if (killTimer !== undefined) clearTimeout(killTimer)
          if (settleTimer !== undefined) clearTimeout(settleTimer)
        }
        child.stdout?.on('data', (chunk: Buffer) => {
          stdout += chunk.toString('utf8')
        })
        child.stderr?.on('data', (chunk: Buffer) => {
          stderr += chunk.toString('utf8')
        })
        const finish = (exitCode: number | null, errorCode?: string): void => {
          if (settled) return
          settled = true
          clearTimers()
          if (errorCode !== undefined) {
            stderr = `${stderr}${errorCode}`
          }
          resolve({
            exitCode,
            stdout,
            stderr,
            timedOut,
            durationMs: Math.max(0, Date.now() - startedAt),
          })
        }
        child.once('error', (error) => finish(null, error.message))
        child.once('close', (code) => finish(code))
        timeoutTimer = setTimeout(() => {
          timedOut = true
          child.kill('SIGTERM')
          killTimer = setTimeout(() => {
            if (settled) return
            child.kill('SIGKILL')
            settleTimer = setTimeout(() => {
              if (settled) return
              child.stdout?.destroy()
              child.stderr?.destroy()
              finish(null, 'probe_sigkill_timeout')
            }, probeKillGraceMs)
            settleTimer.unref()
          }, probeKillGraceMs)
          killTimer.unref()
        }, request.timeoutMs)
        timeoutTimer.unref()
      })
    },
  }
}

/** 解析 nvidia-smi 与 /content 磁盘探活输出。格式不符即抛错，不猜值。 */
export function parseColabProbeOutput(stdout: string): {
  readonly gpuModel: string | null
  readonly vramMiB: number | null
  readonly contentFreeBytes: number | null
} {
  const markerIndex = stdout.indexOf(COLAB_PROBE_MARKER)
  if (markerIndex < 0) {
    throw new ColabTunnelError(
      `Colab 探活输出缺少分隔标记 ${COLAB_PROBE_MARKER}：${JSON.stringify(stdout.slice(0, 500))}`,
    )
  }
  const gpuPart = stdout.slice(0, markerIndex).trim()
  const dfPart = stdout.slice(markerIndex + COLAB_PROBE_MARKER.length).trim()
  let gpuModel: string | null = null
  let vramMiB: number | null = null
  if (gpuPart.length > 0) {
    const firstLine = gpuPart.split('\n').map((line) => line.trim()).find((line) => line.length > 0)
    if (firstLine !== undefined && !/no devices|not found|error|failed/i.test(firstLine)) {
      const [modelRaw, memoryRaw] = firstLine.split(',').map((part) => part.trim())
      if (modelRaw !== undefined && modelRaw.length > 0) {
        gpuModel = modelRaw
      }
      if (memoryRaw !== undefined && /^\d+(?:\.\d+)?$/.test(memoryRaw)) {
        vramMiB = Number(memoryRaw)
      }
    }
  }
  let contentFreeBytes: number | null = null
  for (const rawLine of dfPart.split('\n')) {
    const line = rawLine.trim()
    if (line.length === 0 || /^Filesystem/i.test(line)) {
      continue
    }
    const match = /^(\S+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)%\s+(.+)$/.exec(line)
    if (match !== null) {
      const available = Number(match[4])
      if (Number.isSafeInteger(available) && available >= 0) {
        contentFreeBytes = available
        break
      }
    }
  }
  if (contentFreeBytes === null) {
    throw new ColabTunnelError(
      `无法从 Colab 探活输出解析 /content 剩余磁盘：${JSON.stringify(dfPart.slice(0, 500))}`,
    )
  }
  return { gpuModel, vramMiB, contentFreeBytes }
}

function assertPort(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw new ConfigError(`${label} 必须是 1-65535 的整数，当前值：${String(value)}`)
  }
}

function assertManagedPath(path: string): void {
  const normalized = path.replaceAll('\\', '/')
  if (
    normalized === '/tmp' ||
    normalized.startsWith('/tmp/') ||
    normalized === '/var/tmp' ||
    normalized.startsWith('/var/tmp/')
  ) {
    throw new ConfigError(
      `Colab 隧道控制 socket 不能落在系统临时目录：${path}。请使用 deploydeck 受管状态目录。`,
    )
  }
}

function allocateLoopbackPort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen({ host: COLAB_TUNNEL_LISTEN_HOST, port: 0 }, () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      server.close(() => {
        if (!Number.isInteger(port) || port <= 0) {
          reject(new ColabTunnelError('无法分配 Colab 排队代理内部回环端口。'))
          return
        }
        resolve(port)
      })
    })
  })
}

interface ManagedForward {
  readonly remotePort: number
  readonly localPort: number
  readonly queueHttp: boolean
  readonly internalPort: number | null
  readonly proxy: HttpQueueProxy | null
  readonly directFilesRoutes: readonly ColabDirectFilesRoute[]
}

interface ManagedTunnel {
  readonly tunnelId: string
  readonly session: string
  readonly openedAt: string
  closedAt: string | null
  state: 'open' | 'closed' | 'failed'
  closeReason: string | null
  error: { readonly code: string; readonly message: string } | null
  readonly forwards: readonly ManagedForward[]
  readonly controlSocketPath: string
  readonly process: ColabPortForwardProcess
  closed: boolean
}

export function createColabTunnelManager(
  options: ColabTunnelManagerOptions,
): ColabTunnelManager {
  const config = options.config
  const clock = options.clock ?? systemClock
  const nowMillis = options.now ?? (() => clock.now())
  const logger = options.logger
  const runner = options.runner ?? createDefaultColabSshRunner()
  const proxyFactory = options.proxyFactory ?? createHttpQueueProxy
  const ownsFilesClient = options.filesClient === undefined
  const filesClient =
    options.filesClient ??
    createColabFilesClient({
      config,
      ...(logger === undefined ? {} : { logger }),
    })
  assertManagedPath(config.tunnelStateDir)
  const tunnels = new Map<string, ManagedTunnel>()
  let idCounter = 0
  const nextTunnelId = (): string => {
    if (options.tunnelIdGenerator !== undefined) {
      return options.tunnelIdGenerator()
    }
    idCounter += 1
    const stamp = new Date(nowMillis()).toISOString().replace(/[-:T.Z]/g, '').slice(0, 14)
    return `colab-tunnel-${stamp}-${String(idCounter)}`
  }
  const nowIso = (): string => beijingIso(new Date(nowMillis()))

  const forwardView = (forward: ManagedForward): ColabTunnelForwardView => ({
    remotePort: forward.remotePort,
    localPort: forward.localPort,
    queueHttp: forward.queueHttp,
    internalPort: forward.internalPort,
    stats: forward.proxy === null ? null : forward.proxy.stats(),
    directFilesRoutes: forward.directFilesRoutes,
  })

  const viewOf = (record: ManagedTunnel): ColabTunnelView => ({
    tunnelId: record.tunnelId,
    session: record.session,
    state: record.state,
    openedAt: record.openedAt,
    closedAt: record.closedAt,
    closeReason: record.closeReason,
    error: record.error,
    forwards: record.forwards.map(forwardView),
    controlSocketPath: record.controlSocketPath,
    links: {
      self: `/v1/colab/tunnels/${encodeURIComponent(record.tunnelId)}`,
      stop: `/v1/colab/tunnels/${encodeURIComponent(record.tunnelId)}/stop`,
    },
  })

  async function finalizeTunnel(
    record: ManagedTunnel,
    reason: string,
    failure?: unknown,
  ): Promise<void> {
    if (record.closed) {
      return
    }
    record.closed = true
    record.state = failure === undefined ? 'closed' : 'failed'
    record.closedAt = nowIso()
    record.closeReason = reason
    record.error =
      failure === undefined
        ? null
        : {
            code: failure instanceof DeploydeckError ? failure.code : 'COLAB_TUNNEL_ERROR',
            message: failure instanceof Error ? failure.message : String(failure),
          }
    for (const forward of record.forwards) {
      if (forward.proxy !== null) {
        await forward.proxy.close().catch(() => undefined)
      }
    }
    await record.process.stop().catch(() => undefined)
    await unlink(record.controlSocketPath).catch(() => undefined)
    logger?.info('colab.tunnel.closed', {
      tunnelId: record.tunnelId,
      session: record.session,
      reason,
      errorCode: record.error?.code ?? null,
    })
  }

  const stopAll = async (reason: string): Promise<void> => {
    const open = [...tunnels.values()].filter((record) => !record.closed)
    await Promise.all(open.map(async (record) => await finalizeTunnel(record, reason)))
  }

  return {
    async startTunnel(input: StartColabTunnelInput): Promise<ColabTunnelView> {
      const session = input.session.trim()
      if (session.length === 0) {
        throw new ConfigError('session 不能为空。')
      }
      if (!Array.isArray(input.forwards) || input.forwards.length === 0) {
        throw new ConfigError('forwards 至少需要一条端口转发。')
      }
      const seenLocalPorts = new Set<number>()
      for (const forward of input.forwards) {
        assertPort(forward.remotePort, 'forwards[].remotePort')
        assertPort(forward.localPort, 'forwards[].localPort')
        if (seenLocalPorts.has(forward.localPort)) {
          throw new ConfigError(`forwards 中存在重复 localPort：${String(forward.localPort)}`)
        }
        seenLocalPorts.add(forward.localPort)
      }
      if (input.maxHttpConcurrency !== undefined) {
        if (
          !Number.isInteger(input.maxHttpConcurrency) ||
          input.maxHttpConcurrency < 1 ||
          input.maxHttpConcurrency > 16
        ) {
          throw new ConfigError(
            `maxHttpConcurrency 必须在 1-16 之间，当前值：${String(input.maxHttpConcurrency)}`,
          )
        }
      }
      const tunnelId = nextTunnelId()
      const controlSocketPath = join(config.tunnelStateDir, `${tunnelId}.sock`)
      assertManagedPath(controlSocketPath)
      await mkdir(config.tunnelStateDir, { recursive: true })

      const resolvedForwards: Array<{
        readonly remotePort: number
        readonly localPort: number
        readonly queueHttp: boolean
        readonly listenPort: number
        readonly internalPort: number | null
        readonly directFilesRoutes: readonly ColabDirectFilesRoute[]
      }> = []
      for (const forward of input.forwards) {
        if (
          forward.directFilesRoutes !== undefined &&
          !Array.isArray(forward.directFilesRoutes)
        ) {
          throw new ConfigError('forwards[].directFilesRoutes 必须是数组。')
        }
        const routeInputs: readonly ColabDirectFilesRouteInput[] =
          forward.directFilesRoutes ?? []
        const directFilesRoutes = routeInputs.map((route) =>
          normalizeColabDirectFilesRoute(route),
        )
        const queueHttp = forward.queueHttp === true || directFilesRoutes.length > 0
        if (queueHttp) {
          const internalPort = await allocateLoopbackPort()
          resolvedForwards.push({
            remotePort: forward.remotePort,
            localPort: forward.localPort,
            queueHttp,
            listenPort: internalPort,
            internalPort,
            directFilesRoutes,
          })
        } else {
          resolvedForwards.push({
            remotePort: forward.remotePort,
            localPort: forward.localPort,
            queueHttp,
            listenPort: forward.localPort,
            internalPort: null,
            directFilesRoutes,
          })
        }
      }

      let process: ColabPortForwardProcess
      try {
        process = await runner.startPortForward({
          tunnelId,
          session,
          forwards: resolvedForwards.map((forward) => ({
            listenPort: forward.listenPort,
            remotePort: forward.remotePort,
          })),
          controlSocketPath,
          proxyUrl: config.proxyUrl,
          cliBin: config.cliBin,
          ...(logger === undefined ? {} : { logger }),
        })
      } catch (error: unknown) {
        if (error instanceof ConfigError || isDeploydeckErrorWithCode(error, 'COLAB_TUNNEL_ERROR')) {
          throw error
        }
        throw new ColabTunnelError(
          `启动 Colab SSH 隧道失败：${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        )
      }

      const proxies: HttpQueueProxy[] = []
      const managedForwards: ManagedForward[] = []
      try {
        for (const forward of resolvedForwards) {
          let proxy: HttpQueueProxy | null = null
          if (forward.queueHttp && forward.internalPort !== null) {
            proxy = proxyFactory({
              listenHost: COLAB_TUNNEL_LISTEN_HOST,
              listenPort: forward.localPort,
              upstreamHost: COLAB_TUNNEL_LISTEN_HOST,
              upstreamPort: forward.internalPort,
              ...(input.maxHttpConcurrency === undefined
                ? {}
                : { maxHttpConcurrency: input.maxHttpConcurrency }),
              ...(forward.directFilesRoutes.length === 0
                ? {}
                : {
                    directFiles: {
                      session,
                      routes: forward.directFilesRoutes,
                      openFile: async (openInput) => await filesClient.openFile(openInput),
                    },
                  }),
              ...(logger === undefined ? {} : { logger }),
            })
            await proxy.ready
            proxies.push(proxy)
          }
          managedForwards.push({
            remotePort: forward.remotePort,
            localPort: forward.localPort,
            queueHttp: forward.queueHttp,
            internalPort: forward.internalPort,
            proxy,
            directFilesRoutes: forward.directFilesRoutes,
          })
        }
      } catch (error: unknown) {
        for (const proxy of proxies) {
          await proxy.close().catch(() => undefined)
        }
        await process.stop().catch(() => undefined)
        await unlink(controlSocketPath).catch(() => undefined)
        throw error instanceof ConfigError
          ? error
          : new ColabTunnelError(
              `挂载 Colab 本地下载排队代理失败：${error instanceof Error ? error.message : String(error)}`,
              { cause: error },
            )
      }

      const record: ManagedTunnel = {
        tunnelId,
        session,
        openedAt: nowIso(),
        closedAt: null,
        state: 'open',
        closeReason: null,
        error: null,
        forwards: managedForwards,
        controlSocketPath,
        process,
        closed: false,
      }
      tunnels.set(tunnelId, record)
      logger?.info('colab.tunnel.opened', {
        tunnelId,
        session,
        forwards: managedForwards.map((forward) => ({
          remotePort: forward.remotePort,
          localPort: forward.localPort,
          queueHttp: forward.queueHttp,
          directFilesRoutes: forward.directFilesRoutes.map((route) => route.urlPrefix),
        })),
      })
      void process.wait().then(
        () => {
          if (!record.closed) {
            void finalizeTunnel(record, 'forward_ended')
          }
        },
        (error: unknown) => {
          if (!record.closed) {
            void finalizeTunnel(record, 'forward_failed', error)
          }
        },
      )
      return viewOf(record)
    },

    listTunnels: (): readonly ColabTunnelView[] => {
      const records = [...tunnels.values()]
      records.sort((left, right) => left.openedAt.localeCompare(right.openedAt))
      return records.map(viewOf)
    },

    stopTunnel: async (tunnelId: string): Promise<ColabTunnelView | null> => {
      const record = tunnels.get(tunnelId)
      if (record === undefined) {
        return null
      }
      await finalizeTunnel(record, 'requested')
      return viewOf(record)
    },

    probe: async (input): Promise<ColabProbeResult> => {
      let session = input.session?.trim() ?? ''
      if (session.length === 0) {
        if (options.cli === undefined) {
          throw new ColabTunnelError('probe 需要显式给出 session，或装配 colab-cli 以解析唯一活跃会话。')
        }
        const sessions = await options.cli.listSessions()
        const first = sessions[0]
        if (first === undefined) {
          throw new ColabTunnelError('没有活跃的 Colab 会话，无法执行只读探活。')
        }
        session = first.endpoint
      }
      const result = await runner.runProbe({
        session,
        command: COLAB_PROBE_COMMAND,
        proxyUrl: config.proxyUrl,
        cliBin: config.cliBin,
        timeoutMs: DEFAULT_COLAB_PROBE_TIMEOUT_MS,
      })
      if (result.timedOut) {
        throw new ColabTunnelError(
          `Colab 只读探活超时（${String(DEFAULT_COLAB_PROBE_TIMEOUT_MS)}ms）：session=${session}`,
        )
      }
      if (result.exitCode !== 0) {
        throw new ColabTunnelError(
          `Colab 只读探活失败（退出码 ${String(result.exitCode)}）：${result.stderr.trim() || result.stdout.trim() || '无输出'}`,
        )
      }
      const parsed = parseColabProbeOutput(result.stdout)
      return {
        session,
        reachable: true,
        gpuModel: parsed.gpuModel,
        vramMiB: parsed.vramMiB,
        contentFreeBytes: parsed.contentFreeBytes,
        durationMs: result.durationMs,
      }
    },

    stopAll,

    close: async (): Promise<void> => {
      await stopAll('service_shutdown')
      if (ownsFilesClient) {
        await filesClient.close().catch(() => undefined)
      }
    },
  }
}
