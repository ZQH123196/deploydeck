import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { Logger } from '../logging/logger.js'
import type { ConsoleAccessGate } from './access-gate.js'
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
import { createPlaywrightChannel, type PlaywrightChannel } from './playwright-channel.js'
import type { ConsoleChannel } from './ports.js'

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
  readonly navigationTimeoutMs?: number
  /** 外部边界。只给测试与特殊环境注入，正常运行不用传。 */
  readonly environment?: ChromeEnvironment
  readonly discovery?: CdpDiscovery
  readonly logger?: Logger
  /**
   * 页面标签的归属。
   *
   * `shared`：复用已有的控制台标签页（单进程单命令时用）。
   * `dedicated`：本次会话新建一个标签页，结束即关（并发命令时用，页面互不干扰）。
   * 没有默认值：并发形态是显式选择，不靠猜。
   */
  readonly pageBinding: 'shared' | 'dedicated'
  /**
   * 本步的证据目录。给了它才启用内嵌 MCP：MCP 的调用记录与自动命名产物落在这里。
   * 不给就不加载 MCP 的任何工具定义。
   */
  readonly mcpLogDir?: string
  /** 控制台访问闸门。真实运行必须给；单测可省略。 */
  readonly accessGate?: ConsoleAccessGate
}

export interface ConsoleSession {
  readonly channel: ConsoleChannel
  readonly chrome: ChromeSession
  /** 未启用内嵌 MCP 时为 undefined。 */
  readonly mcp: EmbeddedMcp | undefined
  /** 判断登录态。未登录返回 false。 */
  isLoggedIn(): Promise<boolean>
  /** 未登录即抛 `LoginRequiredError`（退出码 2）。 */
  ensureLoggedIn(): Promise<void>
  /** 关闭通道与内嵌 MCP。不关闭浏览器：登录态要留到下一次运行。 */
  close(): Promise<void>
}

/**
 * Chrome 冷启动时打开的地址。
 *
 * 判据：独占标签页会另开页面并走一次计数导航。若冷启动直接打开控制台，
 * 这次整页加载就绕过了闸门。此时先开空白页，真正的导航由 `channel.goto` 记账。
 * `shared` 形态复用已有页面，仍然直接打开控制台。
 */
export function resolveChromeStartUrl(
  options: Pick<ConsoleSessionOptions, 'consoleUrl' | 'pageBinding' | 'accessGate'>,
): string {
  if (options.pageBinding === 'dedicated' && options.accessGate !== undefined) {
    return 'about:blank'
  }
  return options.consoleUrl
}

/**
 * 选出本次会话要驱动的页面。
 *
 * `dedicated` 每次都新建：并发命令各自独占一页，页面状态互不干扰。
 * `shared` 优先复用已在控制台域名下的页面，没有才新建。
 */
async function resolveTargetPage(
  discovery: CdpDiscovery,
  options: ConsoleSessionOptions,
): Promise<CdpPageTarget> {
  if (options.pageBinding === 'dedicated') {
    // 先开空白页，再让通道执行一次真实导航：这样访问闸门能记到这次整页加载。
    return await discovery.createPage('about:blank')
  }
  const selected = selectPageTarget(await discovery.listPages(), options.consoleUrl)
  return selected ?? (await discovery.createPage('about:blank'))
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
    ...(options.environment === undefined ? {} : { environment: options.environment }),
    ...(options.logger === undefined ? {} : { logger: options.logger }),
  })

  const discovery = options.discovery ?? createHttpDiscovery(chrome.debugBaseUrl)
  const target = await resolveTargetPage(discovery, options)

  const rawChannel: PlaywrightChannel = createPlaywrightChannel({
    browserUrl: await discovery.browserWebSocketUrl(),
    targetPageId: () => target.id,
    allowBringToFront: options.backgroundLaunch !== true,
    ...(options.navigationTimeoutMs === undefined
      ? {}
      : { navigationTimeoutMs: options.navigationTimeoutMs }),
  })

  const channel =
    options.accessGate === undefined
      ? rawChannel
      : createGuardedConsoleChannel(rawChannel, options.accessGate)
  await channel.goto(options.consoleUrl)

  const mcp = await openMcpIfEnabled(options, rawChannel)

  return {
    channel,
    chrome,
    mcp,
    isLoggedIn: async () => decideLoginState(await readLoginProbe(channel)) === 'logged-in',
    ensureLoggedIn: async () => {
      await assertLoggedIn(channel)
    },
    close: async () => {
      await mcp?.close()
      await channel.close()
      if (options.pageBinding === 'dedicated') {
        await discovery.closePage(target.id)
      }
    },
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
