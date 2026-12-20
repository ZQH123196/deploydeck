import { join } from 'node:path'
import { loadProfiles } from '../config/loader.js'
import {
  probeWindowsProfileRoot,
  readProcessEnv,
  resolveBalanceWarnBelowYuan,
  resolveCdpPort,
  resolveChromeProfileDirForChrome,
  resolveConfigDir,
  resolveConsoleTraceEnabled,
  resolveKnownHostsPath,
  resolveMcpEnabled,
  resolveConsoleInstanceListUrl,
  resolveProfilesDir,
  resolveProjectsDir,
  resolveStateDir,
  resolveTraceDeployDir,
  resolveTraceStorageWarnBytes,
} from '../config/paths.js'
import { loadProject } from '../config/project-loader.js'
import { openConsoleSession, type ConsoleSession } from '../console/channel-factory.js'
import { resolveConsoleListUrlForInstance } from '../console/selectors.js'
import {
  createConsoleAccessGate,
  DEFAULT_CONSOLE_ACCESS_LIMITS,
  type ConsoleAccessGate,
} from '../console/access-gate.js'
import {
  createInstanceListActions,
  readInstanceStatus,
  type InstanceStatusProbe,
} from '../console/instance-list.js'
import type { ConsoleRuntimeContext } from '../console/ports.js'
import type { ConsoleTraceOutcome, ConsoleTracer } from '../console/trace.js'
import type { Profile } from '../domain/profile.js'
import type { Project } from '../domain/project.js'
import { ConfigError, InstanceNotRunningError } from '../errors.js'
import { createStderrLogger, type Logger } from '../logging/logger.js'
import { AUTODL_CAPABILITIES, AUTODL_PROVIDER_ID, openAutodlProvider } from '../providers/autodl/runtime.js'
import type { Provider, ProviderCapabilities } from '../providers/provider.js'
import {
  createShellPortWithOverrides,
  DEFAULT_SHELL_CONNECT_TIMEOUT_MS,
} from '../ssh/shell-channel.js'
import { createSshPortWithOverrides } from '../ssh/channel.js'
import { connectShellWithSsh2, createSsh2Connector } from '../ssh/ssh-channel.js'
import {
  createCredentialsPort,
  readSshCredentials,
  type CredentialsPort,
} from '../ssh/credentials.js'
import { createKnownHosts } from '../ssh/known-hosts.js'
import { forwardPortWithSsh2, type ForwardedPort } from '../ssh/ssh-channel.js'
import type {
  SshCredentials,
  SshExecOptions,
  SshExecResult,
  SshShellPort,
} from '../ssh/ports.js'
import type { StateStore } from '../state/ports.js'
import { createStateStore } from '../state/store.js'
import { systemClock, type Clock } from '../util/clock.js'

/**
 * 应用/服务层的依赖装配点。
 *
 * 共享用例与服务只依赖这个接口：打开 provider、创建状态存储、时钟、配置目录与状态目录。
 * 测试注入假实现，共享用例的业务逻辑（计划校验、执行编排、账本结算）照常跑。
 *
 * 判据：用例实现不直接 `new` 外部依赖，也不直接读 `process.env`；
 * 环境变量只在 `src/config/paths.ts` 一处读取。
 */

/** 控制台动作的默认超时，毫秒。经验值：一次页面动作加等待状态变化远小于 2 分钟。 */
export const CONSOLE_ACTION_TIMEOUT_MS = 120_000

/**
 * 等控制台状态变化的默认轮询间隔，毫秒。
 *
 * 判据：列表页不会自动刷新，轮询时每轮都点刷新。10 秒足够发现分钟级状态变化，
 * 同时把一次克隆的轮询量从 300 次/10 分钟压到 60 次/10 分钟。
 */
export const CONSOLE_POLL_INTERVAL_MS = 10_000

/** 取状态锁的总等待上限，毫秒。 */
export const STATE_LOCK_TIMEOUT_MS = 10_000

/** 取状态锁失败后的重试间隔，毫秒。 */
export const STATE_LOCK_RETRY_INTERVAL_MS = 50

/**
 * 建立 SSH 连接（含握手与认证）的超时，毫秒。
 *
 * 与 provider 装配里的同一个取值：`shell -- <command>` 与 `run` 的每一步走同一条数据面，
 * 两条入口对「建连多久算失败」不该给出不同答案。
 */
export const SSH_CONNECT_TIMEOUT_MS = 30_000

/** SSH 断线重连次数。本期固定 1，与 provider 装配同源。 */
export const SSH_RECONNECT_ATTEMPTS = 1

/** 一次 provider 会话。`close` 只关通道，不关浏览器：登录态要留到下一次运行。 */
export interface ProviderSession {
  readonly provider: Provider
  /** 本次会话的 trace 录制器。测试假 provider 可不提供。 */
  readonly trace?: ConsoleTracer
  close(): Promise<void>
}

/**
 * 一次终端通道会话。
 *
 * `shell` 的交互形态只提供「开一条 shell」这一个动作。关闭会话即释放浏览器通道；
 * SSH 会话本身的关闭由返回的 `InteractiveShellSession.close()` 负责。
 *
 * `exec` 是同一批凭据下的数据面出口。它给非交互形态用：非交互形态不需要 PTY，
 * 需要的是「跑完一条命令拿退出码」。
 *
 * `readInstanceStatus` 是同一批凭据下的实例状态读数。非交互形态在 `exec` 之前用它判
 * 「实例在运行中」：`exec` 通道不带这条判断，而终端通道带了。判据只有一条
 * 「只连运行中的实例」，两种形态各自守一遍，读数走同一个控制台动作。
 */
export interface ShellSession {
  readonly shell: SshShellPort
  /** 与交互形态同一套凭据与指纹校验的数据面出口。 */
  exec(instanceId: string, command: string, options: SshExecOptions): Promise<SshExecResult>
  /** 读实例状态。不在列表里即抛 `InstanceNotFoundError`。 */
  readInstanceStatus(instanceId: string): Promise<InstanceStatusProbe>
  close(): Promise<void>
}

/** provider 的静态能力声明。它不打开浏览器，创建计划靠它做前置校验。 */
export interface ProviderCapabilityDeclaration {
  readonly id: string
  readonly capabilities: ProviderCapabilities
}

export interface AppDependencies {
  /** 配置目录。人写，机器只读。 */
  readonly configDir: string
  /** 状态目录。机器写。 */
  readonly stateDir: string
  /** 控制台地址。`login` 与 provider 装配共用这一个来源。 */
  readonly consoleUrl: string
  /** 注入时钟。测试用假时钟。 */
  readonly clock: Clock
  /** 结构化日志。人读进度与引擎日志都走它（stderr）。 */
  readonly logger: Logger
  /**
   * 打开 provider。
   *
   * `logDir` 是本次动作的控制面证据落点。未登录抛 `LoginRequiredError`（退出码 2），
   * 此时不返回 provider：调用方拿不到端口，就无从在未登录状态点任何按钮。
   */
  openProvider(options: {
    readonly logDir: string
    readonly abortSignal?: AbortSignal
  }): Promise<ProviderSession>
  /** 打开控制台通道，给 `login` 与 MCP 会话用。 */
  openConsoleSession(options?: {
    readonly logDir?: string
    readonly traceLabel?: string
  }): Promise<ConsoleSession>
  /**
   * 打开交互式终端通道。
   *
   * 每调用一次都要给定本次会话的证据目录、终端类型与目标实例。它内部会先读实例状态，
   * 实例不在运行中即抛 `InstanceNotRunningError`（退出码 1），不建立 SSH 连接。
   * 凭据与状态读完立刻还页（ADR-0005 第 8 条）：终端只带 SSH 连接，不需要控制台页面。
   * 返回的 `exec` 是非交互形态的数据面出口，与 `shell` 共用一套凭据与指纹校验。
   */
  openShell(options: {
    readonly logDir: string
    readonly term: string
    readonly instanceId: string
  }): Promise<ShellSession>
  /**
   * 打开只读凭据通道，供凭据 REST 用例取 SSH 登录信息。
   *
   * 与 `openShell` 共用同一个控制台会话入口：开控制台、判登录只有一份实现。
   * 调用方拿到端口后在 `finally` 里 `close()`。
   */
  openCredentials(options: { readonly logDir: string }): Promise<CredentialsPort>
  /**
   * 打开本地端口转发，供 tunnel REST 用例把远端端口接到本机。
   *
   * 凭据来源与主机密钥校验和 `exec`、`shell` 同源。`signal` 中止时实现方关掉通道。
   */
  openForward(request: {
    readonly instanceId: string
    readonly localPort: number
    readonly remotePort: number
    readonly listenHost: string
    readonly remoteHost: string
    readonly logDir: string
    readonly signal: AbortSignal
  }): Promise<ForwardedPort>
  /**
   * 在一条 provider 会话里跑一段动作。开、调、关三件事只在这里发生一次。
   *
   * 判据（会话生命周期只有一个来源）：用例不自己 `openProvider`/`close`。
   * 否则迟早有一个用例忘了关，或者关了两次。
   */
  withProvider<Result>(
    logDir: string,
    action: (provider: Provider) => Promise<Result>,
    options?: { readonly traceLabel?: string },
  ): Promise<Result>
  /**
   * 不带 run 的动作证据目录：`<stateDir>/<动作名>/<instanceId>`。
   *
   * 判据：`runs/` 下只允许有 `<runId>` 一级目录。动作证据塞进 `runs/` 会让
   * 「runs 目录里有什么」这个判据失去意义。
   */
  commandEvidenceDir(command: string, instanceId: string): Promise<string>
  /** 读 provider 能力声明。不连浏览器。未知 provider 即抛错。 */
  readProviderCapabilities(providerId: string): ProviderCapabilityDeclaration
  /** 创建状态存储。每次调用一个新实例，全部指向同一个状态目录。 */
  createStateStore(): StateStore
  /**
   * 本进程唯一的控制台访问闸门。
   *
   * 判据：服务内 REST、守护与额度端点必须共用同一对象，否则告警去重与等待队列会分裂。
   * 测试可注入自己的闸门。
   */
  accessGate(): Promise<ConsoleAccessGate>
  /** 读全部部署配置。目录不存在或任一文件非法即抛错。 */
  loadProfiles(): Promise<readonly Profile[]>
  /** 按 id 读一份项目清单。找不到即抛错。 */
  loadProject(projectId: string): Promise<Project>
  /**
   * 守护进程的余额告警阈值，元。
   *
   * 只有 `plan-guard` 调它。没配置时抛 `ConfigError`（退出码 2），信息里写清要配哪个变量。
   */
  readBalanceWarnBelowYuan(): number
}

export interface RealAppDependenciesOptions {
  /** 注入环境变量。测试用；真实运行不传。 */
  readonly env?: NodeJS.ProcessEnv
  /** 注入时钟。测试用；真实运行不传。 */
  readonly clock?: Clock
  readonly logger?: Logger
  /**
   * 是否后台启动 Chrome。必须显式给出。
   *
   * 服务与守护传 true：窗口不得出现在前台。只有 `login` 传 false。
   */
  readonly backgroundLaunch: boolean
  /**
   * 控制台标签页归属。
   *
   * `dedicated` = 每次动作一个标签页，动作之间互不干扰；常驻服务用它。
   * `shared` = 复用同一页；只适合测试或单动作场景。
   */
  readonly pageBinding: 'shared' | 'dedicated'
  /**
   * 服务持有的页面。给出时，页面 id 在这里读取与回写。
   *
   * 判据（ADR-0005 第 1 条）：页面归服务所有，动作只借用。
   */
  readonly consolePage?: { targetId: string | null }
  /**
   * 服务页面 id 选定或变更后的回调。服务用它写状态目录持久化记录。
   * 测试可不传。
   */
  readonly onServicePageTarget?: (targetId: string) => void
  /** 会话结束不关页面。只给服务用。 */
  readonly keepPage?: boolean
  /** 中止信号。超时与 `kill` 经它传到控制台动作边界。 */
  readonly abortSignal?: AbortSignal
  /**
   * 复用外部已建好的访问闸门。
   *
   * 服务进程把它传给每个请求/动作的依赖，保证整个服务只有一份计数与告警状态。
   * 不传时本依赖装配自己建一份，只适合测试或单动作场景。
   */
  readonly accessGate?: ConsoleAccessGate
}

/** 默认依赖：真实路径。全部环境变量读取都经 `src/config/paths.ts`。 */
export function createRealAppDependencies(
  options: RealAppDependenciesOptions,
): AppDependencies {
  const env = options.env ?? readProcessEnv()
  const configDir = resolveConfigDir(env)
  const stateDir = resolveStateDir(env)
  const clock = options.clock ?? systemClock
  const logger = options.logger ?? createStderrLogger()
  // WSL 下 profile 要落 Windows 本地磁盘。Windows 目录只能问一次 cmd.exe，结果缓存起来。
  let chromeProfileDirPromise: Promise<string> | undefined
  const resolveChromeProfileDir = (): Promise<string> => {
    chromeProfileDirPromise ??= probeWindowsProfileRoot(env).then((windowsRoot) =>
      resolveChromeProfileDirForChrome(env, process.platform, windowsRoot),
    )
    return chromeProfileDirPromise
  }
  const backgroundLaunch = options.backgroundLaunch
  // 启动期校验并固定列表页地址：Pro 与容器实例是两个页面，同一个进程只能操作其中一个。
  const consoleInstanceListUrl = resolveConsoleInstanceListUrl(env)
  const mcpEnabled = resolveMcpEnabled(env)
  const traceEnabled = resolveConsoleTraceEnabled(env)
  const traceDeployDir = resolveTraceDeployDir(env)
  const traceStorageWarnBytes = resolveTraceStorageWarnBytes(env)

  const newStateStore = (): StateStore =>
    createStateStore({
      stateDir,
      configDir,
      lockTimeoutMs: STATE_LOCK_TIMEOUT_MS,
      lockRetryIntervalMs: STATE_LOCK_RETRY_INTERVAL_MS,
      now: () => clock.now(),
      sleep: (milliseconds) => clock.sleep(milliseconds),
    })

  /**
   * 访问闸门按状态目录 + 域名 + Chrome profile 计数。
   *
   * 每个依赖装配实例各持一个对象；计数落在同一份 JSONL，跨进程读到的是一份事实。
   */
  let accessGatePromise: Promise<ConsoleAccessGate> | undefined
  const getAccessGate = async (): Promise<ConsoleAccessGate> => {
    if (options.accessGate !== undefined) {
      return options.accessGate
    }
    accessGatePromise ??= (async () =>
      createConsoleAccessGate({
        stateStore: newStateStore(),
        domain: new URL(consoleInstanceListUrl).hostname,
        profileKey: await resolveChromeProfileDir(),
        clock,
        logger,
        limits: DEFAULT_CONSOLE_ACCESS_LIMITS,
      }))()
    return await accessGatePromise
  }

  /**
   * 内嵌 MCP 的装配项。
   *
   * 判据：MCP 默认关闭。打开时才给 `mcpLogDir`，`openConsoleSession` 见不到它就不加载 MCP。
   * 记录落调用方给的目录：登录走状态目录，动作走本次动作的证据目录。
   */
  const mcpOptions = (mcpLogDir: string): { readonly mcpLogDir?: string } =>
    mcpEnabled ? { mcpLogDir } : {}

  /**
   * trace 录制选项。默认开启；`DEPLOYDECK_TRACE=0` 时关闭，通道行为与旧版完全一致。
   * 配置部署目录时 trace 归档到 `<部署目录>/traces/`（raw 子目录 + index.jsonl），
   * 否则保持证据目录 `traces/` 兜底布局。
   */
  const traceOptions = (
    logDir: string,
    label: string,
    autoStart: boolean,
  ): {
    readonly trace?: {
      readonly enabled: true
      readonly logDir: string
      readonly label: string
      readonly autoStart: boolean
      readonly rawSubdirectory?: string
      readonly storageCheck: {
        readonly stateDir: string
        readonly deployDir?: string
        readonly thresholdBytes: number
      }
    }
  } =>
    traceEnabled
      ? {
          trace: {
            enabled: true,
            logDir: traceDeployDir ?? logDir,
            label,
            autoStart,
            ...(traceDeployDir === undefined ? {} : { rawSubdirectory: 'raw' }),
            storageCheck: {
              stateDir,
              ...(traceDeployDir === undefined ? {} : { deployDir: traceDeployDir }),
              thresholdBytes: traceStorageWarnBytes,
            },
          },
        }
      : {}

  /** 记下本次会话驱动的页面 id。服务据此把下一次会话钉到同一页并持久化。 */
  const rememberPage = (targetId: string): void => {
    if (options.consolePage !== undefined) {
      options.consolePage.targetId = targetId
    }
    options.onServicePageTarget?.(targetId)
  }

    /**
     * 开一次已登录的控制台会话。
     *
     * 判据（三处共用，不各写一套）：
     * 1. 它只负责「开控制台、判登录、给出运转上下文」，不建任何具体端口。
     *    端口由调用方按需建（`shell` 建终端与数据面端口，`creds` 建凭据端口，`tunnel` 建转发）。
     * 2. 它返回可关闭的会话。调用方必须在 `finally` 里关它：关了一个另一个还开着，
     *    就会在同一个登录态上留下两个 Chrome 标签页。
     * 3. 一次动作调用只调一次。同一个动作开两次等于两个标签页，第二个容易读到脏状态。
     */
    const openConsoleActionSession = async (
      logDir: string,
      label: string,
    ): Promise<{
      readonly context: ConsoleRuntimeContext
      close(outcome?: ConsoleTraceOutcome): Promise<void>
    }> => {
      const session = await openConsoleSession({
        consoleUrl: consoleInstanceListUrl,
        port: resolveCdpPort(env),
        chromeProfileDir: await resolveChromeProfileDir(),
        backgroundLaunch,
        logger,
        pageBinding: options.pageBinding,
        ...(options.consolePage?.targetId === null || options.consolePage?.targetId === undefined
          ? {}
          : { pageTargetId: options.consolePage.targetId }),
        ...(options.keepPage === true ? { keepPage: true } : {}),
        onPageTarget: rememberPage,
        ...(options.abortSignal === undefined ? {} : { abortSignal: options.abortSignal }),
        accessGate: await getAccessGate(),
        ...mcpOptions(logDir),
        ...traceOptions(logDir, label, true),
      })
      try {
        // 未登录时直接抛 LoginRequiredError：此时不返回端口，调用方无从建立任何连接。
        await session.ensureLoggedIn()
      } catch (error: unknown) {
        await session.close({ failed: true, error }).catch((closeError: unknown) => {
          logger.error('console.session.close_failed', {
            error: closeError instanceof Error ? closeError.message : String(closeError),
          })
        })
        throw error
      }
      const context: ConsoleRuntimeContext = {
        channel: session.channel,
        consoleUrl: consoleInstanceListUrl,
        logDir,
        timeoutMs: CONSOLE_ACTION_TIMEOUT_MS,
        pollIntervalMs: CONSOLE_POLL_INTERVAL_MS,
        clock,
        logger,
        ...(options.abortSignal === undefined ? {} : { abortSignal: options.abortSignal }),
        instances: createInstanceListActions({
          channel: session.channel,
          consoleUrl: consoleInstanceListUrl,
          logDir,
          timeoutMs: CONSOLE_ACTION_TIMEOUT_MS,
          pollIntervalMs: CONSOLE_POLL_INTERVAL_MS,
          clock,
          logger,
          ...(options.abortSignal === undefined ? {} : { abortSignal: options.abortSignal }),
        }),
      }
      return {
        context,
        close: async (outcome) => {
          await session.close(outcome)
        },
      }
    }

    const realOpenProvider = async (
      logDir: string,
      abortSignalOverride?: AbortSignal,
    ): Promise<ProviderSession> => {
      const effectiveAbortSignal = abortSignalOverride ?? options.abortSignal
      const runtime = await openAutodlProvider({
        pageBinding: options.pageBinding,
        ...(options.consolePage?.targetId === null || options.consolePage?.targetId === undefined
          ? {}
          : { pageTargetId: options.consolePage.targetId }),
        ...(options.keepPage === true ? { keepPage: true } : {}),
        ...(effectiveAbortSignal === undefined ? {} : { abortSignal: effectiveAbortSignal }),
        onPageTarget: rememberPage,
        consoleUrl: consoleInstanceListUrl,
        cdpPort: resolveCdpPort(env),
        chromeProfileDir: await resolveChromeProfileDir(),
        backgroundLaunch,
        accessGate: await getAccessGate(),
        knownHostsPath: resolveKnownHostsPath(stateDir),
        logDir,
        stateDir,
        configDir,
        timeoutMs: CONSOLE_ACTION_TIMEOUT_MS,
        pollIntervalMs: CONSOLE_POLL_INTERVAL_MS,
        clock,
        logger,
        trace: traceEnabled,
        ...(traceDeployDir === undefined ? {} : { traceDeployDir }),
        traceStorageThresholdBytes: traceStorageWarnBytes,
      })
      return {
        provider: runtime.provider,
        trace: runtime.session.trace,
        close: async () => {
          await runtime.close()
        },
      }
    }

  return {
    configDir,
    stateDir,
    consoleUrl: consoleInstanceListUrl,
    clock,
    logger,
    accessGate: getAccessGate,

    openProvider: async ({ logDir, abortSignal }) =>
      await realOpenProvider(logDir, abortSignal),

    openConsoleSession: async (sessionOptions) => {
      const label = sessionOptions?.traceLabel ?? 'console-session'
      const relativeTraceDir =
        label === 'login' ? 'login/session' : label === 'mcp' ? 'mcp/session' : 'console/session'
      const traceLogDir =
        traceEnabled && traceDeployDir === undefined
          ? (sessionOptions?.logDir ?? (await newStateStore().resolve(relativeTraceDir)))
          : undefined
      const session = await openConsoleSession({
        consoleUrl: consoleInstanceListUrl,
        port: resolveCdpPort(env),
        chromeProfileDir: await resolveChromeProfileDir(),
        backgroundLaunch,
        logger,
        pageBinding: options.pageBinding,
        ...(options.consolePage?.targetId === null || options.consolePage?.targetId === undefined
          ? {}
          : { pageTargetId: options.consolePage.targetId }),
        ...(options.keepPage === true ? { keepPage: true } : {}),
        onPageTarget: rememberPage,
        ...(options.abortSignal === undefined ? {} : { abortSignal: options.abortSignal }),
        accessGate: await getAccessGate(),
        ...mcpOptions(join(stateDir, 'mcp', 'session')),
        ...traceOptions(traceLogDir ?? join(stateDir, relativeTraceDir), label, true),
      })
      return session
    },

    /**
     * 开一次终端通道。
     *
     * 判据（ADR-0005 第 8 条）：页面只用来读凭据与实例状态。
     * 两样读完立刻还页，SSH 连接不依赖浏览器。`tunnel` 早就是这个做法。
     *
     * 页面关掉之后端口不再碰 `context.channel`：凭据与状态都用读到的值注入，
     * 重连复用同一份凭据。
     */
    openShell: async ({ logDir, term, instanceId }) => {
      const session = await openConsoleActionSession(logDir, 'shell')
      let credentials: SshCredentials | null = null
      let status: InstanceStatusProbe
      try {
        // 先读状态：实例不在运行中时 SSH 登录列读不到，先读凭据只会得到误导性的解析错误。
        await session.context.channel.goto(resolveConsoleListUrlForInstance(session.context.consoleUrl, instanceId))
        status = await readInstanceStatus(session.context, instanceId)
        if (status.status === 'running') {
          credentials = await readSshCredentials(session.context, instanceId)
        }
      } finally {
        await session.close()
      }

      const shellContext = session.context
      const readCredential = async (): Promise<SshCredentials> => {
        if (credentials === null) {
          // 端口在读凭据之前自己会判运行中；走到这里说明判据被绕过了，直接报同一件事。
          throw new InstanceNotRunningError(instanceId, status.statusRaw)
        }
        return credentials
      }
      const shell = createShellPortWithOverrides(
        {
          context: shellContext,
          knownHostsPath: resolveKnownHostsPath(stateDir),
          connectTimeoutMs: DEFAULT_SHELL_CONNECT_TIMEOUT_MS,
          term,
        },
        {
          connector: connectShellWithSsh2,
          readCredentials: readCredential,
          readStatus: async () => status,
        },
      )
      // 非交互形态走数据面：与终端通道同一套凭据来源、同一份 known-hosts。
      const ssh = createSshPortWithOverrides(
        {
          context: shellContext,
          knownHostsPath: resolveKnownHostsPath(stateDir),
          connectTimeoutMs: SSH_CONNECT_TIMEOUT_MS,
          reconnectAttempts: SSH_RECONNECT_ATTEMPTS,
        },
        { connector: createSsh2Connector(), readCredentials: readCredential },
      )
      return {
        shell,
        exec: async (targetInstanceId, command, execOptions) =>
          await ssh.exec(targetInstanceId, command, execOptions),
        // 与终端通道同一条状态读数：`createShellPort` 里的运行中判断用的就是它，
        // 这里把它交出去，非交互形态才不会绕过这条判据。
        readInstanceStatus: async () => status,
        // 页面已经还回去了：关闭会话不再有浏览器资源可释放。
        close: async () => undefined,
      }
    },

    /**
     * 开一次控制台会话，交给调用方取凭据。凭据 REST 用例经它读 SSH 登录信息。
     *
     * 端口从这里按需建：本函数只管会话与凭据读取，不决定调用方要拿凭据做什么。
     */
    openCredentials: async ({ logDir }) => {
      const session = await openConsoleActionSession(logDir, 'creds')
      const port = createCredentialsPort(
        async (instanceId) => await readSshCredentials(session.context, instanceId),
        async () => {
          await session.close()
        },
      )
      return port
    },

    /**
     * 开一次本地端口转发。tunnel REST 用例经它把远端端口接到本机。
     *
     * 判据：
     * - 凭据来源与 `shell`/`creds` 同一个：`readSshCredentials` 读控制台 SSH 登录列。
     * - 主机密钥指纹校验用同一份 known-hosts 文件，与 `exec`、`shell` 完全一致。
     *   转发等于把远端当成本地可信网络，不验指纹就是把自己的一半网络交给不确定的主机。
     * - 端口被占用由实现方翻译成 `TunnelLocalPortInUseError`，这里不再二次判定。
     */
    openForward: async (request) => {
      const session = await openConsoleActionSession(request.logDir, 'tunnel')
      let forwarded: ForwardedPort
      try {
        const credentials = await readSshCredentials(session.context, request.instanceId)
        const knownHosts = createKnownHosts({ filePath: resolveKnownHostsPath(stateDir) })
        forwarded = await forwardPortWithSsh2({
          instanceId: request.instanceId,
          host: credentials.host,
          port: credentials.port,
          user: credentials.user,
          password: credentials.password,
          timeoutMs: SSH_CONNECT_TIMEOUT_MS,
          verifyHostKey: async (fingerprint: string) => {
            await knownHosts.verify({
              instanceId: request.instanceId,
              host: credentials.host,
              port: credentials.port,
              fingerprint,
            })
          },
          listenHost: request.listenHost,
          localPort: request.localPort,
          remoteHost: request.remoteHost,
          remotePort: request.remotePort,
          signal: request.signal,
        })
      } catch (error: unknown) {
        await session.close({ failed: true, error })
        throw error
      }
      // 凭据到手、转发建好，浏览器会话立刻关：转发是独立的 SSH 连接，不需要控制台。
      // 判据：让 Chrome 跟着转发一直挂着，等于把登录态暴露在整个转发会话期间，
      // 而转发本身把远端当成本地可信网络 —— 那段时间留着浏览器没有任何用处，只是风险面。
      // 所以 `ForwardedPort` 的生命周期不等于 `ConsoleSession` 的生命周期。
      await session.close()
      return forwarded
    },

    /**
     * 在一条 provider 会话里跑一段动作。
     *
     * 判据（会话生命周期只有一个来源）：开、调、关三件事只在装配方发生一次。
     * 调用方只给 `logDir` 与动作函数，不自己 `open`/`close` ——
     * 否则迟早有一个用例忘了关，或者关了两次。
     */
    withProvider: async (logDir, action, providerOptions) => {
      const session = await realOpenProvider(logDir)
      try {
        if (session.trace === undefined) {
          return await action(session.provider)
        }
        return await session.trace.run(
          providerOptions?.traceLabel ?? 'action',
          async () => await action(session.provider),
        )
      } finally {
        await session.close()
      }
    },

    /**
     * 不带 run 的动作证据目录：`<stateDir>/<动作名>/<instanceId>`。
     *
     * 判据：`runs/` 下只允许有 `<runId>` 一级目录，那里是「一次 run 执行的现场」。
     * 动作证据塞进 `runs/` 会把「runs 目录里有什么」这个判据弄脏。
     */
    commandEvidenceDir: async (command, instanceId) => {
      assertEvidenceCommandName(command)
      return await createStateStore({
        stateDir,
        configDir,
        lockTimeoutMs: STATE_LOCK_TIMEOUT_MS,
        lockRetryIntervalMs: STATE_LOCK_RETRY_INTERVAL_MS,
        now: () => clock.now(),
        sleep: (milliseconds) => clock.sleep(milliseconds),
      }).resolve(`${command}/${instanceId}`)
    },

    readProviderCapabilities: (providerId) => {
      if (providerId === AUTODL_PROVIDER_ID) {
        return { id: AUTODL_PROVIDER_ID, capabilities: AUTODL_CAPABILITIES }
      }
      throw new ConfigError(
        `未知的 provider：${providerId}。当前只接入了 ${AUTODL_PROVIDER_ID}。` +
          '部署配置的 provider 字段必须指向一个已接入的实现。',
      )
    },

    createStateStore: newStateStore,

    loadProfiles: async () => {
      const result = await loadProfiles(resolveProfilesDir(configDir))
      return result.profiles
    },

    loadProject: async (projectId) =>
      await loadProject(resolveProjectsDir(configDir), projectId),

    readBalanceWarnBelowYuan: () => resolveBalanceWarnBelowYuan(env),
  }
}

/**
 * 证据目录的动作名只允许单段文件名。
 *
 * 判据：动作名会拼进状态路径，出现路径分隔符或 `..` 就会写到状态目录之外。
 * 取值来自本文件里的常量（`power`、`switch` 等），这里防的是以后有人用外部输入拼它。
 */
function assertEvidenceCommandName(command: string): void {
  if (!/^[a-z][a-z0-9-]*$/.test(command)) {
    throw new ConfigError(
      `证据目录的动作名只允许小写字母、数字与连字符，当前值：${JSON.stringify(command)}。`,
    )
  }
}
