import { isAbsolute } from 'node:path'
import { openConsoleSession, type ConsoleSession } from '../../console/channel-factory.js'
import type { ConsoleAccessGate } from '../../console/access-gate.js'
import { createCloneActions } from '../../console/clone.js'
import { createImageActions } from '../../console/images.js'
import { createProActions } from '../../console/pro.js'
import { createInstanceListActions } from '../../console/instance-list.js'
import type {
  ConsoleActionContext,
  ConsoleChannel,
  ConsoleRuntimeContext,
} from '../../console/ports.js'
import { createPowerActions } from '../../console/power.js'
import { createTeardownActions } from '../../console/release.js'
import { createPriceActions } from '../../console/timed-shutdown.js'
import { ConfigError } from '../../errors.js'
import type { Logger } from '../../logging/logger.js'
import type { Provider, ProviderCapabilities } from '../provider.js'
import { createSshPort } from '../../ssh/channel.js'
import { createShellPort, DEFAULT_SHELL_CONNECT_TIMEOUT_MS } from '../../ssh/shell-channel.js'
import type { SshShellPort } from '../../ssh/ports.js'
import type { Clock } from '../../util/clock.js'
import { assertPositiveInteger, isInsideOrEqual } from '../../util/validate.js'
import { withTracedProvider } from '../traced-provider.js'

/**
 * AutoDL provider 的真实装配。
 *
 * 顺序判据：先开控制面通道（`openConsoleSession`），建立后立刻判登录态
 * （未登录时任何控制台动作都只会得到「页面结构不符」这类误导性错误），
 * 再按 `ConsoleActionContext` / `ConsoleRuntimeContext` 装出五组控制台动作与 SSH 数据面，
 * 最后组合成 `Provider`。
 *
 * 本文件是唯一允许出现「AutoDL」这个名字与 CDP、SSH 库的地方（provider 工厂例外条款，
 * 见 docs/provider-contract.md 第 6 节）。执行引擎只认 `Provider`。
 */

/** provider id。上层不按它分支，只用来打日志与按能力询问。 */
export const AUTODL_PROVIDER_ID = 'autodl'

/**
 * AutoDL 的能力声明。
 *
 * `noGpuMode: true`：控制台「更多」里有「无卡模式开机」，deploydeck 能走这条路径。
 * 是否真的走它由部署配置的 `powerOnMode` 决定，引擎不得自行降级或升级。
 * 与 docs/provider-contract.md 第 2 节的能力表一致。
 *
 * `imageSnapshot: true` / `proCreate: true`：通过控制台网页真实交互保存/查询私有镜像，
 * 并通过创建页网页表单创建容器实例Pro；不调用 AutoDL 的任何 HTTP/内部接口。
 * 页面事实与操作流程见 docs/refs/autodl/pro-web.md。
 */
export const AUTODL_CAPABILITIES: ProviderCapabilities = {
  create: true,
  powerCycle: true,
  noGpuMode: true,
  timedShutdown: true,
  accessInfo: true,
  imageSnapshot: true,
  clone: true,
  proCreate: true,
}

/** 建立 SSH 连接（含握手与认证）的超时，毫秒。经验值：跨公网建连正常在 1 秒内。 */
const SSH_CONNECT_TIMEOUT_MS = 30_000

/** SSH 断线重连次数。本期固定 1，见 docs/specs/deploydeck-phase2.md 第 8 节。 */
const SSH_RECONNECT_ATTEMPTS = 1

export interface AutodlProviderOptions {
  /** 控制台地址。 */
  readonly consoleUrl: string
  /** 专用 Chrome 的 CDP 端口。 */
  readonly cdpPort: number
  /** 专用 Chrome 的 user-data-dir。登录态存在这里。 */
  readonly chromeProfileDir: string
  /** SSH 主机密钥指纹文件。必须落在状态目录内。 */
  readonly knownHostsPath: string
  /**
   * 控制台标签页归属：`dedicated` 给并发命令用，`shared` 给单命令进程用。
   * 没有默认值：并发形态由调用方显式声明。
   */
  readonly pageBinding: 'shared' | 'dedicated'
  /** 固定驱动的页面 id。服务用它复用自己持有的那一页（ADR-0005）。 */
  readonly pageTargetId?: string
  /** 会话结束不关页面。只给服务用。 */
  readonly keepPage?: boolean
  /** 中止信号。命令超时与 `kill` 经它传到控制台动作边界。 */
  readonly abortSignal?: AbortSignal
  /** 会话打开后回报页面 id。服务据此记住复用的页面。 */
  readonly onPageTarget?: (targetId: string) => void
  /**
   * 控制面证据（步骤日志与截图）的落点。
   *
   * `Provider` 端口没有「按调用传 logDir」的位置，所以一个进程只能用同一个目录。
   * 按 run 分目录需要扩端口，属后续工作。
   */
  readonly logDir: string
  /** 状态目录。 */
  readonly stateDir: string
  /** 配置目录。人写，机器只读。 */
  readonly configDir: string
  /** 单次控制台动作的默认超时。 */
  readonly timeoutMs: number
  /** 等状态变化时的轮询间隔。 */
  readonly pollIntervalMs: number
  /** 启动 Chrome 时不抢前台。默认 false。真机测试必须置 true。 */
  readonly backgroundLaunch?: boolean
  /** 是否由 WSL 启动 Windows Chrome。真机测试必须显式给 true。 */
  readonly wsl?: boolean
  /** 注入时钟。测试用；真实运行不传。 */
  readonly clock?: Clock
  readonly logger?: Logger
  /** 控制台访问闸门。真实运行必须给；单测可省略。 */
  readonly accessGate?: ConsoleAccessGate
  /** 是否录制 Playwright trace。装配方按 `DEPLOYDECK_TRACE`（默认开启）决定传入；直接调用默认不录。 */
  readonly trace?: boolean
  /** 部署目录。给出时 trace 归档到 `<部署目录>/traces/`。 */
  readonly traceDeployDir?: string
  /** trace 磁盘占用告警阈值，字节。缺省 1 GiB。 */
  readonly traceStorageThresholdBytes?: number
}

export interface AutodlRuntime {
  readonly provider: Provider
  /**
   * 交互式终端端口。
   *
   * 它不进 `Provider`：`Provider` 是执行引擎的依赖，引擎只跑非交互命令。
   * 终端是给人用的入口，走自己的端口，引擎拿不到它也就不会误用。
   */
  readonly shell: SshShellPort
  readonly session: ConsoleSession
  /** 关闭通道。不关闭浏览器：登录态要留到下一次运行。 */
  close(): Promise<void>
}

/**
 * 打开 AutoDL provider。
 *
 * 未登录时抛 `LoginRequiredError`（退出码 2），且不装出任何端口：
 * 调用方拿不到 provider，就无从在未登录状态点任何按钮。
 */
export async function openAutodlProvider(options: AutodlProviderOptions): Promise<AutodlRuntime> {
  assertProviderOptions(options)

  const session = await openConsoleSession({
    consoleUrl: options.consoleUrl,
    port: options.cdpPort,
    chromeProfileDir: options.chromeProfileDir,
    pageBinding: options.pageBinding,
    ...(options.pageTargetId === undefined ? {} : { pageTargetId: options.pageTargetId }),
    ...(options.keepPage === true ? { keepPage: true } : {}),
    ...(options.onPageTarget === undefined ? {} : { onPageTarget: options.onPageTarget }),
    ...(options.abortSignal === undefined ? {} : { abortSignal: options.abortSignal }),
    backgroundLaunch: options.backgroundLaunch ?? false,
    ...(options.accessGate === undefined ? {} : { accessGate: options.accessGate }),
    ...(options.wsl === undefined ? {} : { wsl: options.wsl }),
    ...(options.logger === undefined ? {} : { logger: options.logger }),
    ...(options.trace === true
      ? {
          trace: {
            enabled: true,
            logDir: options.traceDeployDir ?? options.logDir,
            autoStart: false,
            ...(options.traceDeployDir === undefined ? {} : { rawSubdirectory: 'raw' }),
            storageCheck: {
              stateDir: options.stateDir,
              ...(options.traceDeployDir === undefined
                ? {}
                : { deployDir: options.traceDeployDir }),
              ...(options.traceStorageThresholdBytes === undefined
                ? {}
                : { thresholdBytes: options.traceStorageThresholdBytes }),
            },
          },
        }
      : {}),
  })

  try {
    await session.ensureLoggedIn()
  } catch (error: unknown) {
    await session.close()
    throw error
  }

  const provider = withTracedProvider(
    createAutodlProvider({
      channel: session.channel,
      consoleUrl: options.consoleUrl,
      logDir: options.logDir,
      timeoutMs: options.timeoutMs,
      pollIntervalMs: options.pollIntervalMs,
      knownHostsPath: options.knownHostsPath,
      ...(options.abortSignal === undefined ? {} : { abortSignal: options.abortSignal }),
      ...(options.clock === undefined ? {} : { clock: options.clock }),
      ...(options.logger === undefined ? {} : { logger: options.logger }),
    }),
    session.trace,
  )

  const shellContext: ConsoleActionContext = {
    channel: session.channel,
    consoleUrl: options.consoleUrl,
    logDir: options.logDir,
    timeoutMs: options.timeoutMs,
    pollIntervalMs: options.pollIntervalMs,
    ...(options.abortSignal === undefined ? {} : { abortSignal: options.abortSignal }),
    ...(options.clock === undefined ? {} : { clock: options.clock }),
    ...(options.logger === undefined ? {} : { logger: options.logger }),
  }
  const shell = createShellPort({
    context: { ...shellContext, instances: createInstanceListActions(shellContext) },
    knownHostsPath: options.knownHostsPath,
    connectTimeoutMs: DEFAULT_SHELL_CONNECT_TIMEOUT_MS,
  })

  return {
    provider,
    shell,
    session,
    close: async () => {
      await session.close()
    },
  }
}

/** 装配 AutoDL provider 所需的边界。全部可替换，测试用假通道即可。 */
export interface AutodlProviderInput {
  readonly channel: ConsoleChannel
  /** 控制台实例列表页地址。操作容器实例Pro 时必须传 Pro 的列表页。 */
  readonly consoleUrl?: string
  readonly logDir: string
  readonly timeoutMs: number
  readonly pollIntervalMs: number
  readonly knownHostsPath: string
  /** 本会话的中止信号。动作上下文带下去，供轮询等待及时退出。 */
  readonly abortSignal?: AbortSignal
  readonly clock?: Clock
  /** 本次运行的日志器。控制台动作模块用它记运行日志。 */
  readonly logger?: Logger
}

/**
 * 把五组控制台动作与 SSH 数据面装成一个 `Provider`。
 *
 * 纯装配：不连浏览器、不判登录态。`openAutodlProvider` 在这一层之上补上通道与登录态。
 */
export function createAutodlProvider(input: AutodlProviderInput): Provider {
  const actionContext: ConsoleActionContext = {
    channel: input.channel,
    ...(input.consoleUrl === undefined ? {} : { consoleUrl: input.consoleUrl }),
    logDir: input.logDir,
    timeoutMs: input.timeoutMs,
    pollIntervalMs: input.pollIntervalMs,
    ...(input.abortSignal === undefined ? {} : { abortSignal: input.abortSignal }),
    ...(input.clock === undefined ? {} : { clock: input.clock }),
    ...(input.logger === undefined ? {} : { logger: input.logger }),
  }
  // 控制台动作里有四组需要「先定位到某一行」，它们收带列表能力的运行时上下文。
  const runtimeContext: ConsoleRuntimeContext = {
    ...actionContext,
    instances: createInstanceListActions(actionContext),
  }

  const instances = runtimeContext.instances
  const power = createPowerActions(runtimeContext)
  const clone = createCloneActions(runtimeContext)
  const price = createPriceActions(runtimeContext)
  const teardown = createTeardownActions(runtimeContext)
  const images = createImageActions(runtimeContext)
  const pro = createProActions(actionContext)
  const ssh = createSshPort({
    context: runtimeContext,
    knownHostsPath: input.knownHostsPath,
    connectTimeoutMs: SSH_CONNECT_TIMEOUT_MS,
    reconnectAttempts: SSH_RECONNECT_ATTEMPTS,
  })

  // 端口对象的方法一律经箭头转发：端口实现内部即使将来用到 this，组合后也不会丢绑定。
  return {
    id: AUTODL_PROVIDER_ID,
    capabilities: AUTODL_CAPABILITIES,
    listInstances: async (options) => {
      if (options?.instanceId !== undefined && /^pro-[0-9a-z]+$/i.test(options.instanceId)) {
        return await pro.listInstances(options)
      }
      return await instances.listInstances(options)
    },
    powerOn: async (instanceId, mode) =>
      /^pro-[0-9a-z]+$/i.test(instanceId)
        ? await pro.powerOn(instanceId, mode)
        : await power.powerOn(instanceId, mode),
    powerOff: async (instanceId) =>
      /^pro-[0-9a-z]+$/i.test(instanceId)
        ? await pro.powerOff(instanceId)
        : await power.powerOff(instanceId),
    readCloneQuota: async (sourceInstanceId) => await clone.readCloneQuota(sourceInstanceId),
    clone: async (request) => await clone.clone(request),
    readPriceQuote: async (instanceId, ttlMinutes) => await price.readPriceQuote(instanceId, ttlMinutes),
    setTimedShutdown: async (instanceId, shutdownAt) =>
      await price.setTimedShutdown(instanceId, shutdownAt),
    clearTimedShutdown: async (instanceId) => await price.clearTimedShutdown(instanceId),
    readBalance: async () => await price.readBalance(),
    destroy: async (instanceId) => await teardown.destroy(instanceId),
    waitUntilReady: async (instanceId, timeoutMs) => await ssh.waitUntilReady(instanceId, timeoutMs),
    exec: async (instanceId, command, options) => await ssh.exec(instanceId, command, options),
    listImages: async () => await images.listImages(),
    getImage: async (imageUuid) => await images.getImage(imageUuid),
    saveImage: async (request) => await images.saveImage(request),
    waitForImage: async (imageUuid, options) => await images.waitForImage(imageUuid, options),
    createProInstance: async (request) => await pro.port.createProInstance(request),
  }
}

/**
 * 选项校验。装配错误一律在这里崩：迟到的报错会伪装成控制台或 SSH 的问题。
 */
export function assertProviderOptions(options: AutodlProviderOptions): void {
  assertHttpUrl(options.consoleUrl, 'consoleUrl')
  if (!Number.isInteger(options.cdpPort) || options.cdpPort < 1 || options.cdpPort > 65535) {
    throw new ConfigError(`cdpPort 必须是 1-65535 的整数，当前值：${String(options.cdpPort)}。`)
  }
  assertAbsolutePath(options.chromeProfileDir, 'chromeProfileDir')
  assertAbsolutePath(options.knownHostsPath, 'knownHostsPath')
  assertAbsolutePath(options.logDir, 'logDir')
  assertAbsolutePath(options.stateDir, 'stateDir')
  assertAbsolutePath(options.configDir, 'configDir')
  assertPositiveInteger(options.timeoutMs, 'timeoutMs')
  assertPositiveInteger(options.pollIntervalMs, 'pollIntervalMs')

  // 主机密钥指纹是机器写的状态，必须落在状态目录内：落到别处等于绕过状态目录的并发约定。
  if (!isInsideOrEqual(options.stateDir, options.knownHostsPath)) {
    throw new ConfigError(
      `knownHostsPath 必须落在状态目录内：${options.knownHostsPath}（状态目录 ${options.stateDir}）。`,
    )
  }
  // 状态目录落在配置目录内，等于每一次状态写入都是写配置目录。
  if (isInsideOrEqual(options.configDir, options.stateDir)) {
    throw new ConfigError(
      `状态目录不能位于配置目录内：状态目录 ${options.stateDir}，配置目录 ${options.configDir}。` +
        '配置目录由人写，机器只读。',
    )
  }
}

function assertHttpUrl(value: string, label: string): void {
  if (value.trim().length === 0) {
    throw new ConfigError(`${label} 不能为空。`)
  }
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    throw new ConfigError(`${label} 不是合法 URL：${value}。`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ConfigError(`${label} 必须是 http 或 https 地址，当前协议：${parsed.protocol}。`)
  }
}

/** Windows 盘符绝对路径，例如 `C:\Users\x\y` 或 `C:/Users/x/y`。 */
const WINDOWS_ABSOLUTE_PATH = /^[A-Za-z]:[\\/]/

/**
 * WSL 下 Chrome 的 user-data-dir 必须落 Windows 本地磁盘，取值天然是 Windows 路径。
 * 用 POSIX 的 `isAbsolute` 判它恒为假，会把唯一可用的取值判成非法。
 * 判据：POSIX 绝对路径与 Windows 盘符路径都算绝对。
 */
function assertAbsolutePath(value: string, label: string): void {
  if (value.trim().length === 0) {
    throw new ConfigError(`${label} 不能为空。`)
  }
  if (!isAbsolute(value) && !WINDOWS_ABSOLUTE_PATH.test(value)) {
    throw new ConfigError(`${label} 必须是绝对路径，当前值：${value}。`)
  }
}
