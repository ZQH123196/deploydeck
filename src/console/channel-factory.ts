import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { Logger } from '../logging/logger.js'
import { createAbortableChannel } from './abortable-channel.js'
import type { ConsoleAccessGate } from './access-gate.js'
import { isSameConsoleUrl } from './console-url.js'
import { createGuardedConsoleChannel } from './guarded-channel.js'
import {
  ensureChromeRunning,
  type ChromeEnvironment,
  type ChromeSession,
} from './chrome.js'
import { assertLoggedIn, decideLoginState, readLoginProbe } from './login.js'
import { createEmbeddedMcp, mcpToolAccessKind, type EmbeddedMcp } from './mcp-embed.js'
import { createHttpDiscovery, type CdpDiscovery, type CdpPageTarget } from './page-discovery.js'
import { selectPageTarget } from './page-scripts.js'
import { selectConsolePageTarget } from './console-page-claim.js'
import type { TraceStorageCheckOptions } from './trace-storage.js'
import { createPlaywrightChannel, type PlaywrightChannel } from './playwright-channel.js'
import type { ConsoleChannel } from './ports.js'
import { createConsoleTracer, type ConsoleTraceOutcome, type ConsoleTracer } from './trace.js'
import { createTracedConsoleChannel } from './traced-channel.js'

/**
 * 控制面门面：把 Chrome 启动、浏览器通道、内嵌 MCP、登录态判定装成单一入口。
 *
 * 后续工单只依赖本门面：取 `channel` 做动作，动作前先 `ensureLoggedIn()`。
 * 上层不需要知道浏览器协议、页面标签怎么选。
 *
 * Chrome 的启动与 profile 核对由 `chrome.ts` 负责，与本文件的通道装配是两件事：
 * 前者回答「浏览器在不在、是不是本进程要用的那个」，后者回答「怎么驱动一个页面」。
 */

export interface ConsoleSessionOptions {
  /** 控制台地址。也是 Chrome 冷启动时打开的页面。 */
  readonly consoleUrl: string
  readonly port: number
  /** 专用 Chrome 的 user-data-dir。登录态存在这里。 */
  readonly chromeProfileDir: string
  readonly chromeExecutablePath?: string
  readonly startupTimeoutMs?: number
  /** 启动 Chrome 时不抢前台。默认 false。 */
  readonly backgroundLaunch?: boolean
  /** 是否由 WSL 启动 Windows Chrome。与 `environment` 同源；缺省按运行环境探测。 */
  readonly wsl?: boolean
  /** 可选的每浏览器代理地址（Colab 专用 Chrome 用）。 */
  readonly proxyServer?: string
  readonly navigationTimeoutMs?: number
  /** 外部边界。只给测试与特殊环境注入，正常运行不用传。 */
  readonly environment?: ChromeEnvironment
  readonly discovery?: CdpDiscovery
  readonly logger?: Logger
  /**
   * 页面标签的归属。
   *
   * `shared`：复用已有的控制台标签页（单进程单命令时用）。
   * `dedicated`：优先认领专用 Chrome 内已有的控制台标签页（冷启动/无钉住 id 时），
   * 没有控制台页才复用空白页或新建（并发命令时用，页面互不干扰）。
   * 没有默认值：并发形态是显式选择，不靠猜。
   */
  readonly pageBinding: 'shared' | 'dedicated'
  /**
   * 固定驱动的页面 id。
   *
   * 给出时只驱动这一页：页面还在就复用它；失效时优先认领已有 AutoDL 控制台标签页，
   * 再退回空白页或新建。服务用它把控制台页面钉成自己持有的那一页（ADR-0005）。不给时按 `pageBinding` 选页。
   */
  readonly pageTargetId?: string
  /**
   * 页面选定后立即回调，早于导航与登录检查。
   *
   * 服务用它在打开失败时也能记住自己持有的页面，避免下一次重开造成孤儿标签页。
   */
  readonly onPageTarget?: (targetId: string) => void
  /**
   * 会话结束时不关页面。
   *
   * 只给服务用：页面归服务所有，随服务退出关闭，不随命令关闭。
   */
  readonly keepPage?: boolean
  /**
   * 中止信号。每个控制台动作开始前检查一次，已中止即抛出。
   */
  readonly abortSignal?: AbortSignal
  /**
   * 本步的证据目录。给了它才启用内嵌 MCP：MCP 的调用记录与自动命名产物落在这里。
   * 不给就不加载 MCP 的任何工具定义。
   */
  readonly mcpLogDir?: string
  /** 控制台访问闸门。真实运行必须给；单测可省略。 */
  readonly accessGate?: ConsoleAccessGate
  /**
   * Playwright trace 录制。没给或 enabled=false 时不录制，通道行为与之前完全相同。
   * 证据落 `<logDir>/traces/`；autoStart=true 时随会话开关启停录制。
   */
  readonly trace?: ConsoleSessionTraceOptions
}

export interface ConsoleSessionTraceOptions {
  readonly enabled: boolean
  readonly logDir: string
  /** 清单与 trace 标题里的动作名，例如 `login`、`shell`。 */
  readonly label?: string
  /**
   * 打开会话即开始录制，关闭会话结束。
   * 一次性的控制台会话用 true；长生命周期 provider 会话用 false，由每次调用自己开范围。
   */
  readonly autoStart?: boolean
  /** zip 在 `traces/` 下的子目录名（部署目录归档用 `raw`）；缺省直接落 `traces/`。 */
  readonly rawSubdirectory?: string
  /** trace 磁盘占用超阈值检查。 */
  readonly storageCheck?: TraceStorageCheckOptions
}

export interface ConsoleSession {
  readonly channel: ConsoleChannel
  readonly chrome: ChromeSession
  /** 本次会话驱动的页面 id。服务据此在下次会话复用它。 */
  readonly pageTargetId: string
  /** 未启用内嵌 MCP 时为 undefined。 */
  readonly mcp: EmbeddedMcp | undefined
  /** 本次会话的 trace 录制器。未启用时为空实现。 */
  readonly trace: ConsoleTracer
  /** 判断登录态。未登录返回 false。 */
  isLoggedIn(): Promise<boolean>
  /** 未登录即抛 `LoginRequiredError`（退出码 2）。 */
  ensureLoggedIn(): Promise<void>
  /** 关闭通道与内嵌 MCP。不关闭浏览器：登录态要留到下一次运行。 */
  close(outcome?: ConsoleTraceOutcome): Promise<void>
}

/**
 * Chrome 冷启动时打开的地址。
 *
 * 判据：独占标签页会另开页面并走一次计数导航。若冷启动直接打开控制台，
 * 这次整页加载就绕过了闸门。此时先开空白页，真正的导航由 `channel.goto` 记账。
 * `shared` 形态复用已有页面，仍然直接打开控制台。
 */
export function resolveChromeStartUrl(
  options: Pick<
    ConsoleSessionOptions,
    'consoleUrl' | 'pageBinding' | 'accessGate' | 'pageTargetId'
  >,
): string {
  const createsOwnPage =
    options.pageBinding === 'dedicated' || options.pageTargetId !== undefined
  if (createsOwnPage && options.accessGate !== undefined) {
    return 'about:blank'
  }
  return options.consoleUrl
}

/**
 * 选出本次会话要驱动的页面。
 *
 * `dedicated`：先认领专用 Chrome 内已有的 AutoDL 控制台标签页；
 * 没有控制台页时再复用冷启动留下的空白页，仍没有再新建。
 * 这样冷启动或服务重启后不会每次新建一页，避免旧控制台页变成孤儿。
 * 钉住 id 时只认那一页：还在就复用它；不在时同样先认领已有控制台页，再退回空白页。
 * `shared` 优先复用已在控制台域名下的页面，没有才新建。
 */
async function resolveTargetPage(
  discovery: CdpDiscovery,
  options: ConsoleSessionOptions,
): Promise<CdpPageTarget> {
  if (options.pageTargetId !== undefined) {
    const pages = await discovery.listPages()
    const pinned = pages.find((page) => page.id === options.pageTargetId)
    // 页面被关掉时优先认领已有的 AutoDL 控制台页；没有才复用空白页或新建。
    return (
      pinned ??
      selectConsolePageTarget(pages, options.consoleUrl) ??
      (await findBlankPageOrCreate(discovery, pages))
    )
  }
  if (options.pageBinding === 'dedicated') {
    // 先开空白页，再让通道执行一次真实导航：这样访问闸门能记到这次整页加载。
    const pages = await discovery.listPages()
    const claimed = selectConsolePageTarget(pages, options.consoleUrl)
    if (claimed !== undefined) {
      return claimed
    }
    return await findBlankPageOrCreate(discovery, pages)
  }
  const selected = selectPageTarget(await discovery.listPages(), options.consoleUrl)
  return selected ?? (await discovery.createPage('about:blank'))
}

/** 复用已有的空白页。没有才新建：冷启动的初始页就是空白页。 */
async function findBlankPageOrCreate(
  discovery: CdpDiscovery,
  pages: readonly CdpPageTarget[],
): Promise<CdpPageTarget> {
  const blank = pages.find((page) => page.url === 'about:blank')
  return blank ?? (await discovery.createPage('about:blank'))
}

/**
 * 页面已经在目标地址时不需要导航。
 *
 * 判据（ADR-0005 第 7 条）：一次整页刷新就是一次控制台访问，地址一致时跳过它。
 */
export function needsNavigation(currentUrl: string, wantedUrl: string): boolean {
  return !isSameConsoleUrl(currentUrl, wantedUrl)
}

/** 打开控制面：保证 Chrome 在跑 → 连上浏览器 → 驱动控制台页面。不判登录态。 */
export async function openConsoleSession(options: ConsoleSessionOptions): Promise<ConsoleSession> {
  const chrome = await ensureChromeRunning({
    port: options.port,
    profileDir: options.chromeProfileDir,
    targetUrl: resolveChromeStartUrl(options),
    background: options.backgroundLaunch ?? false,
    ...(options.wsl === undefined ? {} : { wsl: options.wsl }),
    ...(options.chromeExecutablePath === undefined
      ? {}
      : { executablePath: options.chromeExecutablePath }),
    ...(options.startupTimeoutMs === undefined
      ? {}
      : { startupTimeoutMs: options.startupTimeoutMs }),
    ...(options.proxyServer === undefined ? {} : { proxyServer: options.proxyServer }),
    ...(options.environment === undefined ? {} : { environment: options.environment }),
    ...(options.logger === undefined ? {} : { logger: options.logger }),
  })

  const discovery = options.discovery ?? createHttpDiscovery(chrome.debugBaseUrl)
  const target = await resolveTargetPage(discovery, options)
  // 页面一旦选定就交给调用方记住：后面的导航/登录失败时，服务仍能识别并回收这一页。
  options.onPageTarget?.(target.id)

  let activeChannel: ConsoleChannel | undefined
  let tracer: ReturnType<typeof createConsoleTracer> | undefined
  let mcp: EmbeddedMcp | undefined
  try {
    const browserUrl = await discovery.browserWebSocketUrl()
    const rawChannel: PlaywrightChannel = createPlaywrightChannel({
      browserUrl,
      targetPageId: () => target.id,
      allowBringToFront: options.backgroundLaunch !== true,
      ...(options.navigationTimeoutMs === undefined
        ? {}
        : { navigationTimeoutMs: options.navigationTimeoutMs }),
    })
    activeChannel = rawChannel

    const channel =
      options.accessGate === undefined
        ? rawChannel
        : createGuardedConsoleChannel(rawChannel, options.accessGate)
    activeChannel = channel
    const abortable =
      options.abortSignal === undefined
        ? channel
        : createAbortableChannel(channel, options.abortSignal)
    activeChannel = abortable

    const traceEnabled = options.trace?.enabled === true && options.trace.logDir.length > 0
    const activeTracer = createConsoleTracer({
      enabled: traceEnabled,
      logDir: traceEnabled ? (options.trace?.logDir ?? '') : '',
      contextProvider: async () => await rawChannel.context(),
      lockKey: browserUrl,
      ...(options.logger === undefined ? {} : { logger: options.logger }),
      ...(options.trace?.rawSubdirectory === undefined
        ? {}
        : { rawSubdirectory: options.trace.rawSubdirectory }),
      ...(options.trace?.storageCheck === undefined
        ? {}
        : { storageCheck: options.trace.storageCheck }),
    })
    tracer = activeTracer
    const channelWithTrace = createTracedConsoleChannel(abortable, activeTracer)
    if (options.trace?.autoStart === true && activeTracer.enabled) {
      await activeTracer.begin(options.trace.label ?? 'console-session')
    }
    // 页面已经在目标地址时不整页刷新：一次导航就是一次控制台访问（ADR-0005 第 7 条）。
    if (needsNavigation(target.url, options.consoleUrl)) {
      await channelWithTrace.goto(options.consoleUrl)
    }
    mcp = await openMcpIfEnabled(options, rawChannel)
    return {
      channel: channelWithTrace,
      chrome,
      pageTargetId: target.id,
      mcp,
      trace: activeTracer,
      isLoggedIn: async () =>
        decideLoginState(await readLoginProbe(channelWithTrace)) === 'logged-in',
      ensureLoggedIn: async () => {
        await assertLoggedIn(channelWithTrace)
      },
      close: async (outcome) => {
        // 先停 trace 再断连接：tracing.stop 需要浏览器连接还在。
        await activeTracer.finish(outcome)
        await mcp?.close()
        await abortable.close()
        if (options.pageBinding === 'dedicated' && options.keepPage !== true) {
          await discovery.closePage(target.id)
        }
      },
    }
  } catch (error: unknown) {
    // 打开阶段失败也必须收尾已开始的录制、通道与页面；
    // 选定页面后的 browserWebSocketUrl/channel/tracer 构造失败同样在这里回收，避免泄漏标签页。
    await tracer?.finish({ failed: true, error }).catch(() => undefined)
    await mcp?.close().catch(() => undefined)
    await activeChannel?.close().catch(() => undefined)
    if (options.pageBinding === 'dedicated' && options.keepPage !== true) {
      await discovery.closePage(target.id).catch(() => undefined)
    }
    throw error
  }
}

/**
 * 按需打开内嵌 MCP。
 *
 * 记录与自动命名产物落本次动作的目录：它们属于这一次动作的证据，不属于进程。
 */
async function openMcpIfEnabled(
  options: ConsoleSessionOptions,
  channel: PlaywrightChannel,
): Promise<EmbeddedMcp | undefined> {
  if (options.mcpLogDir === undefined) {
    return undefined
  }
  const mcpDir = join(options.mcpLogDir, 'mcp')
  await mkdir(mcpDir, { recursive: true })
  return await createEmbeddedMcp({
    contextProvider: async () => await channel.context(),
    callLogPath: join(mcpDir, 'calls.jsonl'),
    outputDir: mcpDir,
    ...(options.accessGate === undefined
      ? {}
      : {
          beforeToolCall: async (toolName: string, args: unknown) => {
            const kind = mcpToolAccessKind(toolName, args)
            if (kind !== null) {
              await options.accessGate?.acquire(kind, `mcp:${toolName}`)
            }
          },
        }),
  })
}
