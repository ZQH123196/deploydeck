import type { Browser, BrowserContext, CDPSession, Page } from 'playwright'
import { chromium } from 'playwright'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { BrowserChannelError, ConsoleParseError } from '../errors.js'
import { buildClipboardIsolationScript } from './clipboard-isolation.js'
import { isSameConsoleUrl } from './console-url.js'
import { pollUntil } from '../util/poll.js'
import {
  DEEP_QUERY_HELPER_JS,
  buildHasElementScript,
  buildNoAnimationScript,
  buildReadGeometryScript,
  buildReadInputValueScript,
  describeGeometry,
  isClickableGeometry,
  isSameElementRect,
  parsePageGeometry,
} from './page-scripts.js'
import type { ConsoleChannel } from './ports.js'

/**
 * 浏览器通道：Playwright over CDP。
 *
 * 三条实测事实决定了本文件的形状：
 *
 * 1. 点击必须走真实鼠标事件。JS `.click()` 对 Element Plus 按钮无效。
 * 2. 控制台表格比视口宽，右侧「操作」列默认在视口外。点击前必须先把元素滚进可视区。
 * 3. 页面标签在后台（`visibilityState === 'hidden'`）时 CSS 过渡不推进，
 *    弹层卡在半开状态、`getBoundingClientRect()` 高度为 0。
 *
 * 对第 3 条，本通道不依赖「动画是否跑完」，改成两道保险：
 *
 * - 每次连接后往页面注入零时长过渡/动画样式，并对新文档预注册注入脚本。
 * - 点击前轮询几何尺寸，要求连续两次读数一致、非退化、中心点在视口内，才发鼠标事件。
 *
 * 为什么不用 `locator.click()`：它的「元素稳定」判据靠连续两帧几何比对，帧由
 * `requestAnimationFrame` 驱动。窗口最小化时 Chrome 停止向该窗口派帧，判据不返回。
 * 本项目的窗口全程最小化，所以点击走 CDP 的鼠标事件，坐标由本文件自己算。
 *
 * 为什么鼠标事件与按键都发在 CDP 会话上：Playwright 的这套原语要先解析出页面对象，
 * 在这条连接上的开销不比直发小，而直发与既有几何判据是同一套坐标来源。
 */

const DEFAULT_NAVIGATION_TIMEOUT_MS = 30_000
const DEFAULT_GEOMETRY_SETTLE_TIMEOUT_MS = 2_000
const DEFAULT_GEOMETRY_SETTLE_INTERVAL_MS = 20
const NAVIGATION_POLL_INTERVAL_MS = 100
const CDP_CONNECT_TIMEOUT_MS = 30_000

/**
 * 单次截图的等待上限。
 *
 * 比 Playwright 的 30 秒默认值短：截图是证据，不是业务动作，不该占掉半个动作超时预算。
 */
const DEFAULT_SCREENSHOT_TIMEOUT_MS = 10_000

/**
 * 建立连接允许的尝试次数。
 *
 * 只重连一次：连续断线说明 Chrome 侧不稳定，继续重连会让上层分不清
 * 「短暂抖动」与「浏览器已经不可用」。第二次失败原样报错。
 */
const MAX_CONNECT_ATTEMPTS = 2

export interface PlaywrightChannelOptions {
  /** 浏览器级 CDP 地址，形如 `ws://127.0.0.1:9223/devtools/browser/<id>`。 */
  readonly browserUrl: string
  /**
   * 要驱动的页面标签标识。通道按它选页，也按它做页面身份校验。
   *
   * 不传时退到会话对象自己的标签标识：会话建立时设一次，之后它就知道自己绑的是哪一页。
   */
  targetPageId?(): string
  readonly navigationTimeoutMs?: number
  readonly geometrySettleTimeoutMs?: number
  readonly geometrySettleIntervalMs?: number
  /** 单次截图的等待上限。缺省 10 秒。 */
  readonly screenshotTimeoutMs?: number
  /**
   * 截图与最小化兼容路径都失败后，是否允许把页面带到前台再试一次。
   *
   * 后台模式必须为 false：实测 Windows 最小化 Chrome 上 `Page.bringToFront` 会把窗口
   * 恢复（`iconic=false`）并抢走前台，违反「后台最小化、不抢用户焦点」硬判据。
   * 后台模式截图改走不激活窗口的 CDP screencast 兜底。
   */
  readonly allowBringToFront?: boolean
}

/**
 * 建立通道。
 *
 * 首次调用任一动作时才连接：构造通道本身不碰网络。
 */
export function createPlaywrightChannel(options: PlaywrightChannelOptions): PlaywrightChannel {
  return new PlaywrightConsoleChannel(options)
}

/** 通道对外的两个面：动作面与控制面。 */
export interface PlaywrightChannel extends ConsoleChannel {
  /** 交出已接好的浏览器上下文。内嵌 MCP 用它。 */
  context(): Promise<BrowserContext>
}

/** 连接断开导致的失败。只在通道内部流转，用尽重试后包装成 `BrowserChannelError`。 */
class ChannelDisconnectedError extends BrowserChannelError {
  readonly connectionLost = true
}

function isConnectionLostFailure(error: unknown): boolean {
  return (
    error !== null &&
    typeof error === 'object' &&
    (error as { readonly connectionLost?: unknown }).connectionLost === true
  )
}

/** Playwright 的超时错误。截图超时才重试，别的失败不重试。 */
function isPlaywrightTimeout(error: unknown): boolean {
  return error instanceof Error && error.name === 'TimeoutError'
}

/** 一条连接：浏览器、上下文、页面、CDP 会话。 */
interface Connection {
  readonly browser: Browser
  readonly context: BrowserContext
  readonly page: Page
  readonly session: CDPSession
}

class PlaywrightConsoleChannel implements PlaywrightChannel {
  private readonly options: PlaywrightChannelOptions
  private readonly navigationTimeoutMs: number
  private readonly geometrySettleTimeoutMs: number
  private readonly geometrySettleIntervalMs: number
  private readonly screenshotTimeoutMs: number
  private readonly allowBringToFront: boolean
  private connection: Connection | undefined
  private connecting: Promise<Connection> | undefined
  private closed = false

  constructor(options: PlaywrightChannelOptions) {
    this.options = options
    this.navigationTimeoutMs = options.navigationTimeoutMs ?? DEFAULT_NAVIGATION_TIMEOUT_MS
    this.geometrySettleTimeoutMs =
      options.geometrySettleTimeoutMs ?? DEFAULT_GEOMETRY_SETTLE_TIMEOUT_MS
    this.screenshotTimeoutMs = options.screenshotTimeoutMs ?? DEFAULT_SCREENSHOT_TIMEOUT_MS
    this.allowBringToFront = options.allowBringToFront ?? true
    this.geometrySettleIntervalMs =
      options.geometrySettleIntervalMs ?? DEFAULT_GEOMETRY_SETTLE_INTERVAL_MS
  }

  async goto(url: string): Promise<void> {
    if (isSameConsoleUrl(await this.currentUrl(), url)) {
      return
    }
    const connection = await this.connectionOrConnect()
    await this.call(async () => {
      await connection.page.goto(url, {
        timeout: this.navigationTimeoutMs,
        waitUntil: 'load',
      })
    })
    await this.waitForDocumentReady(url)
    // 导航产生的文档要再注入一次：预注册脚本在文档创建期可能挂不上节点。
    await this.injectNoAnimationStyles()
    await this.injectClipboardIsolation()
  }

  async currentUrl(): Promise<string> {
    const connection = await this.connectionOrConnect()
    const url = await this.call(async () => await connection.page.url())
    if (typeof url !== 'string' || url.length === 0) {
      throw new ConsoleParseError(`读取页面 URL 失败：${JSON.stringify(url)}`)
    }
    return url
  }

  async evaluate<Result>(script: string): Promise<Result> {
    const connection = await this.connectionOrConnect()
    try {
      return await this.call(async () => (await connection.page.evaluate(script)) as Result)
    } catch (error: unknown) {
      if (isConnectionLostFailure(error)) {
        throw error
      }
      throw new ConsoleParseError(`页面求值抛错：${describeCause(error)}`, { cause: error })
    }
  }

  /**
   * 点击匹配元素。
   *
   * 分三步：等元素出现 → 等几何稳定并取中心点 → 发鼠标事件。
   * 三步都不看动画事件，只看几何事实与时间上限。
   */
  async click(selector: string): Promise<void> {
    await this.waitForGeometry(selector, true)
    const point = await this.waitForClickablePoint(selector)
    await this.dispatchClick(point)
  }

  /**
   * 点击并等待一次匹配的响应。
   *
   * 通用能力：点击并等待一次匹配的页面响应，供需要的动作精确等待页面重渲染。
   */
  async clickAndWaitForResponse(
    selector: string,
    urlIncludes: string,
    timeoutMs: number,
  ): Promise<boolean> {
    const connection = await this.connectionOrConnect()
    const responsePromise = connection.page
      .waitForResponse((response) => response.url().includes(urlIncludes), { timeout: timeoutMs })
      .catch((error: unknown) => {
        // 只有等待超时可以退回固定窗口。断连、页面崩溃等错误必须上抛。
        if (isPlaywrightTimeout(error)) {
          return null
        }
        throw error
      })
    await this.click(selector)
    return (await responsePromise) !== null
  }

  /** 数可见元素。`getBoundingClientRect` 为 0 的元素不算可见。 */
  async countVisible(selector: string): Promise<number> {
    return await this.evaluate<number>(`(() => {
${DEEP_QUERY_HELPER_JS}
  const elements = __deepQueryAll(${JSON.stringify(selector)})
  return elements.filter((element) => {
    const rect = element.getBoundingClientRect()
    return rect.width > 0 && rect.height > 0
  }).length
})()`)
  }

  async type(selector: string, text: string): Promise<void> {
    await this.click(selector)
    // 先清空再写。Element Plus 输入框只认真实按键事件，直接改 value 不会更新组件状态。
    await this.dispatchKey({ key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 })
    await this.dispatchKey({ key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 })
    const connection = await this.connectionOrConnect()
    await this.call(async () => {
      await connection.session.send('Input.insertText', { text })
    })
    await this.waitForInputValue(selector, text)
  }

  async waitFor(selector: string, timeoutMs: number): Promise<void> {
    const outcome = await pollUntil<true>({
      description: `等待元素出现：${selector}`,
      probe: async () => ((await this.hasElement(selector)) ? true : undefined),
      timeoutMs,
      intervalMs: this.geometrySettleIntervalMs,
    })
    if (outcome.status === 'timeout') {
      throw new ConsoleParseError(`等待元素出现超时（${String(timeoutMs)}ms）：${selector}`)
    }
  }

  async waitForGone(selector: string, timeoutMs: number): Promise<void> {
    const outcome = await pollUntil<true>({
      description: `等待元素消失：${selector}`,
      probe: async () => ((await this.hasElement(selector)) ? undefined : true),
      timeoutMs,
      intervalMs: this.geometrySettleIntervalMs,
    })
    if (outcome.status === 'timeout') {
      throw new ConsoleParseError(`等待元素消失超时（${String(timeoutMs)}ms）：${selector}`)
    }
  }

  async screenshot(filePath: string): Promise<void> {
    const connection = await this.connectionOrConnect()
    const buffer = await this.call(async () => await this.captureScreenshot(connection))
    await mkdir(dirname(filePath), { recursive: true })
    await writeFile(filePath, buffer)
  }

  /**
   * 截图。优先用 Playwright；最小化窗口或 Playwright 超时时改走非激活路径。
   *
   * 实测（2026-12-16，真机 Windows Chrome 最小化）：
   * - 窗口最小化时 `Page.captureScreenshot`（Playwright 默认路径）超时；
   *   `fromSurface:false` 仍超时，`Emulation.setDeviceMetricsOverride` 也不解决。
   * - `Page.startScreencast` 能在最小化状态下拿到当前页面的 PNG 帧，且不激活窗口/标签。
   * - `Page.bringToFront` 会把窗口恢复（`iconic=false`）并把前台抢到专用 Chrome，
   *   破坏后台最小化硬判据，所以后台模式不能走它。
   *
   * 判据：
   * - 先读窗口状态；`minimized` 直接走 screencast，不等 10 秒超时。
   * - 窗口正常时先试 Playwright；只有超时才重试 screencast，其余错误原样抛。
   * - 仅当前台模式显式允许（`allowBringToFront=true`）且前两条路都失败时，才激活页面再试一次。
   * - 所有路径都失败时抛错，不返回空图、不吞掉证据缺失。
   */
  private async captureScreenshot(connection: Connection): Promise<Buffer> {
    const windowState = await this.readWindowState(connection)
    if (windowState === 'minimized') {
      return await this.captureScreenshotForMinimizedWindow(connection)
    }
    try {
      return await connection.page.screenshot({
        type: 'png',
        timeout: this.screenshotTimeoutMs,
      })
    } catch (error: unknown) {
      if (!isPlaywrightTimeout(error)) {
        throw error
      }
      try {
        return await this.captureScreenshotViaScreencast(connection)
      } catch {
        if (!this.allowBringToFront) {
          throw error
        }
        return await this.captureScreenshotAfterBringToFront(connection)
      }
    }
  }

  private async captureScreenshotForMinimizedWindow(connection: Connection): Promise<Buffer> {
    try {
      return await this.captureScreenshotViaScreencast(connection)
    } catch (error: unknown) {
      if (!this.allowBringToFront) {
        throw error
      }
      return await this.captureScreenshotAfterBringToFront(connection)
    }
  }

  private async captureScreenshotAfterBringToFront(connection: Connection): Promise<Buffer> {
    await connection.page.bringToFront()
    return await connection.page.screenshot({
      type: 'png',
      timeout: this.screenshotTimeoutMs,
    })
  }

  /** 读当前窗口状态；读不到时不猜，按正常窗口走 Playwright + 超时兜底。 */
  private async readWindowState(connection: Connection): Promise<string | undefined> {
    try {
      const result = (await connection.session.send(
        'Browser.getWindowForTarget',
        {},
        { timeout: Math.min(this.screenshotTimeoutMs, 2_000) },
      )) as { readonly bounds?: { readonly windowState?: unknown } }
      const state = result.bounds?.windowState
      return typeof state === 'string' ? state : undefined
    } catch {
      return undefined
    }
  }

  /**
   * 非激活截图：经 CDP screencast 取第一帧 PNG。
   *
   * 不调用 `Page.bringToFront`，窗口保持最小化、不抢用户焦点。每帧都要 ack，
   * 否则 Chrome 会停止继续发帧。取到第一帧或超时后停止 screencast。
   */
  private async captureScreenshotViaScreencast(connection: Connection): Promise<Buffer> {
    const { session } = connection
    let resolveFrame: (buffer: Buffer) => void = () => undefined
    const framePromise = new Promise<Buffer>((resolve) => {
      resolveFrame = resolve
    })
    let settled = false
    const onFrame = (event: unknown): void => {
      if (typeof event !== 'object' || event === null) {
        return
      }
      const record = event as { readonly data?: unknown; readonly sessionId?: unknown }
      if (typeof record.sessionId === 'number') {
        void session
          .send('Page.screencastFrameAck', { sessionId: record.sessionId }, { timeout: 2_000 })
          .catch(() => undefined)
      }
      if (settled || typeof record.data !== 'string' || record.data.length === 0) {
        return
      }
      const buffer = Buffer.from(record.data, 'base64')
      if (buffer.length === 0) {
        return
      }
      settled = true
      resolveFrame(buffer)
    }
    session.on('Page.screencastFrame', onFrame)
    let timer: NodeJS.Timeout | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`等待最小化窗口截图帧超时（${String(this.screenshotTimeoutMs)}ms）。`))
      }, this.screenshotTimeoutMs)
    })
    try {
      return await Promise.race([
        (async () => {
          await session.send(
            'Page.startScreencast',
            { format: 'png', everyNthFrame: 1 },
            { timeout: this.screenshotTimeoutMs },
          )
          return await framePromise
        })(),
        timeout,
      ])
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer)
      }
      session.off('Page.screencastFrame', onFrame)
      void session
        .send('Page.stopScreencast', {}, { timeout: 2_000 })
        .catch(() => undefined)
    }
  }

  /**
   * 交出已接好的浏览器上下文。
   *
   * 内嵌 MCP 用它：MCP 与命令面因此操作同一个浏览器，agent 看到的现场就是命令正在用的现场。
   * 未连接时先连上。不预建页面：页面归属仍由会话决定。
   */
  async context(): Promise<BrowserContext> {
    const connection = await this.connect()
    return connection.context
  }

  /** 只关连接，不关浏览器。可重复调用。 */
  async close(): Promise<void> {
    if (this.closed) {
      return
    }
    this.closed = true
    const connection = this.connection
    this.connection = undefined
    // 断开 CDP 连接。Chrome 进程不受影响：它是人留着复用的登录态。
    await connection?.browser.close().catch(() => undefined)
  }

  /**
   * 执行一次需要连接的调用，断线时重连一次再试。
   *
   * 重连后必须能找回同一个页面标签：找不回说明页面被关了或被换掉，
   * 这不是「抖动」，直接报错。
   */
  private async call<Result>(work: () => Promise<Result>): Promise<Result> {
    let attempts = 0
    for (;;) {
      const connection = await this.connect()
      try {
        // 判据：每次动作前确认页面仍是本次会话绑定的那一页。
        // MCP 或其他客户端把页面换掉时，命令必须立刻停，不能接着在别人的页面上操作。
        await this.assertPageIdentity(connection.context, connection.page)
        return await work()
      } catch (error: unknown) {
        if (!isConnectionLostFailure(error)) {
          throw error
        }
        attempts += 1
        this.connection = undefined
        if (attempts >= MAX_CONNECT_ATTEMPTS) {
          throw new BrowserChannelError(`CDP 连接断开后重连仍未成功：${describeCause(error)}`, {
            cause: error,
          })
        }
      }
    }
  }

  private async connect(): Promise<Connection> {
    if (this.closed) {
      throw new BrowserChannelError('浏览器通道已关闭，不能再发起请求')
    }
    const existing = this.connection
    if (existing !== undefined && isConnectionAlive(existing)) {
      return existing
    }
    const connecting = this.connecting
    if (connecting !== undefined) {
      return await connecting
    }
    const promise = this.openConnection()
    this.connecting = promise
    try {
      return await promise
    } finally {
      this.connecting = undefined
    }
  }

  private async openConnection(): Promise<Connection> {
    const browser = await chromium.connectOverCDP(this.options.browserUrl, {
      timeout: CDP_CONNECT_TIMEOUT_MS,
    })
    try {
      const page = await this.findPage(browser)
      const context = page.context()
      const session = await context.newCDPSession(page)
      this.connection = { browser, context, page, session }
      await context.addInitScript({ content: buildClipboardIsolationScript() })
      await page.evaluate(buildClipboardIsolationScript())
      await this.initializeSession(session)
      if (this.closed) {
        throw new BrowserChannelError('浏览器通道已关闭')
      }
      return this.connection
    } catch (error: unknown) {
      this.connection = undefined
      await browser.close().catch(() => undefined)
      throw error
    }
  }

  /** 按标签标识找本次要驱动的页面。找不到就是找不到，不退回别的页面。 */
  private async findPage(browser: Browser): Promise<Page> {
    const [context] = browser.contexts()
    if (context === undefined) {
      throw new BrowserChannelError('连接的浏览器没有任何上下文')
    }
    const pages = context.pages()
    const targetId = this.options.targetPageId?.()
    if (targetId === undefined) {
      // 会话还没绑定标签：用第一个页面。绑定发生在会话建立时，之后一律按标识找。
      const [first] = pages
      if (first === undefined) {
        throw new BrowserChannelError('连接的浏览器没有任何页面')
      }
      return first
    }
    for (const page of pages) {
      if ((await readTargetId(context, page)) === targetId) {
        return page
      }
    }
    throw new BrowserChannelError(
      `浏览器里找不到本次会话的页面：期望标签 ${targetId}，实际有 ${String(pages.length)} 个页面`,
    )
  }

  /**
   * 连接建立后的页内准备。三件事都失败即抛错，不吞。
   *
   * 1. 对后续文档预注册零时长动画脚本。控制台是 SPA，导航后样式仍要存在。
   * 2. 模拟「聚焦且活跃」。窗口被遮挡或最小化时页面拿不到焦点，
   *    Element Plus 的对话框过渡会停在半路：外壳渲染出来但表单不出现。
   *
   * 刻意不调 `Page.bringToFront`：它会把标签页提到最前，可能把人正在用的窗口还原到桌面。
   * 「窗口全程最小化」是本项目的硬判据，不能为了保险去破坏它。
   */
  private async initializeSession(session: CDPSession): Promise<void> {
    await session.send('Page.addScriptToEvaluateOnNewDocument', {
      source: buildNoAnimationScript(),
    })
    await session.send('Emulation.setFocusEmulationEnabled', { enabled: true })
  }

  /** 当页注入零时长动画样式。导航之后要再调一次。 */
  private async injectNoAnimationStyles(): Promise<void> {
    await this.evaluate<unknown>(buildNoAnimationScript())
  }

  /** 当页安装剪贴板隔离。新文档由 `addInitScript` 预装；当前文档与导航后再补一次。 */
  private async injectClipboardIsolation(): Promise<void> {
    await this.evaluate<unknown>(buildClipboardIsolationScript())
  }

  /** 每次动作前确认页面仍是本次会话绑定的那一页。 */
  private async assertPageIdentity(context: BrowserContext, page: Page): Promise<void> {
    const expected = this.options.targetPageId?.()
    if (expected === undefined) {
      return
    }
    const actual = await readTargetId(context, page)
    if (actual === undefined) {
      throw new BrowserChannelError(
        `当前页面已不是本次会话的页面：期望标签 ${expected}，实际读不到标签标识。不恢复，直接报错。`,
      )
    }
    if (actual !== expected) {
      throw new BrowserChannelError(
        `当前页面已不是本次会话的页面：期望标签 ${expected}，实际 ${actual}。不恢复，直接报错。`,
      )
    }
  }

  private async hasElement(selector: string): Promise<boolean> {
    const present = await this.evaluate<unknown>(buildHasElementScript(selector))
    if (typeof present !== 'boolean') {
      throw new ConsoleParseError(`元素存在性求值失败：${selector}（${JSON.stringify(present)}）`)
    }
    return present
  }

  /** 等元素出现并量出几何，可选先滚进可视区。 */
  private async waitForGeometry(selector: string, scrollIntoView: boolean) {
    const outcome = await pollUntil<NonNullable<Awaited<ReturnType<typeof parsePageGeometry>>>>({
      description: `等待元素出现并量出几何：${selector}`,
      probe: async () =>
        parsePageGeometry(await this.evaluate<unknown>(buildReadGeometryScript(selector, scrollIntoView))),
      timeoutMs: this.geometrySettleTimeoutMs,
      intervalMs: this.geometrySettleIntervalMs,
    })
    if (outcome.status === 'timeout') {
      throw new ConsoleParseError(`选择器匹配不到元素：${selector}`)
    }
    return outcome.value
  }

  /**
   * 等到几何稳定，返回可点击的中心点。
   *
   * 判据是连续两次读数一致、非退化、中心点在视口内。不看动画事件，
   * 所以页面标签在后台、过渡停在半开状态时同样能判出来。
   */
  private async waitForClickablePoint(selector: string): Promise<{ x: number; y: number }> {
    let previous: Awaited<ReturnType<typeof parsePageGeometry>> | undefined
    const outcome = await pollUntil<{ x: number; y: number }>({
      description: `等待元素几何稳定：${selector}`,
      probe: async () => {
        const geometry = parsePageGeometry(
          await this.evaluate<unknown>(buildReadGeometryScript(selector, false)),
        )
        if (geometry === undefined || !isClickableGeometry(geometry)) {
          previous = undefined
          return undefined
        }
        const stable = previous !== undefined && isSameElementRect(previous.rect, geometry.rect)
        previous = geometry
        if (!stable) {
          return undefined
        }
        return {
          x: geometry.rect.x + geometry.rect.width / 2,
          y: geometry.rect.y + geometry.rect.height / 2,
        }
      },
      timeoutMs: this.geometrySettleTimeoutMs,
      intervalMs: this.geometrySettleIntervalMs,
    })
    if (outcome.status === 'timeout') {
      const detail = previous === undefined ? '元素不存在或几何退化' : describeGeometry(previous)
      throw new ConsoleParseError(
        `元素无法点击：${selector} 在 ${String(this.geometrySettleTimeoutMs)}ms 内没有稳定几何（${detail}）`,
      )
    }
    return outcome.value
  }

  private async dispatchClick(point: { x: number; y: number }): Promise<void> {
    const connection = await this.connectionOrConnect()
    await this.call(async () => {
      await connection.session.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x: point.x,
        y: point.y,
        button: 'none',
        clickCount: 0,
      })
      await connection.session.send('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x: point.x,
        y: point.y,
        button: 'left',
        clickCount: 1,
      })
      await connection.session.send('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x: point.x,
        y: point.y,
        button: 'left',
        clickCount: 1,
      })
    })
  }

  private async dispatchKey(input: {
    readonly key: string
    readonly code: string
    readonly windowsVirtualKeyCode: number
    readonly modifiers?: number
  }): Promise<void> {
    const connection = await this.connectionOrConnect()
    const base = {
      key: input.key,
      code: input.code,
      windowsVirtualKeyCode: input.windowsVirtualKeyCode,
      nativeVirtualKeyCode: input.windowsVirtualKeyCode,
    }
    const withModifiers = input.modifiers === undefined ? base : { ...base, modifiers: input.modifiers }
    await this.call(async () => {
      await connection.session.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...withModifiers })
      await connection.session.send('Input.dispatchKeyEvent', { type: 'keyUp', ...withModifiers })
    })
  }

  private async waitForInputValue(selector: string, text: string): Promise<void> {
    const outcome = await pollUntil<string>({
      description: `等待输入框写入：${selector}`,
      probe: async () => {
        const value = await this.evaluate<unknown>(buildReadInputValueScript(selector))
        if (typeof value !== 'string') {
          return undefined
        }
        return value.includes(text) ? value : undefined
      },
      timeoutMs: this.geometrySettleTimeoutMs,
      intervalMs: this.geometrySettleIntervalMs,
    })
    if (outcome.status === 'timeout') {
      throw new ConsoleParseError(
        `输入框写入未生效：${selector} 的值里没有「${text}」（${String(this.geometrySettleTimeoutMs)}ms）`,
      )
    }
  }

  private async waitForDocumentReady(targetUrl: string): Promise<void> {
    const outcome = await pollUntil<true>({
      description: `等待页面加载完成：${targetUrl}`,
      probe: async () => {
        if (this.closed) {
          throw new BrowserChannelError('浏览器通道已关闭')
        }
        try {
          const state = await this.evaluate<unknown>('document.readyState')
          return state === 'complete' ? true : undefined
        } catch (error: unknown) {
          // 导航会销毁旧执行上下文，求值会短暂失败。这是预期内的，继续等。
          if (error instanceof BrowserChannelError || error instanceof ConsoleParseError) {
            return undefined
          }
          throw error
        }
      },
      timeoutMs: this.navigationTimeoutMs,
      intervalMs: NAVIGATION_POLL_INTERVAL_MS,
    })
    if (outcome.status === 'timeout') {
      throw new BrowserChannelError(
        `页面加载超时（${String(this.navigationTimeoutMs)}ms）：${targetUrl}`,
      )
    }
  }

  private async connectionOrConnect(): Promise<Connection> {
    return await this.connect()
  }
}

function isConnectionAlive(connection: Connection): boolean {
  return connection.browser.isConnected() && !connection.page.isClosed()
}

async function readTargetId(context: BrowserContext, page: Page): Promise<string | undefined> {
  try {
    const session = await context.newCDPSession(page)
    try {
      const info = (await session.send('Target.getTargetInfo')) as {
        readonly targetInfo?: { readonly targetId?: unknown }
      }
      const id = info.targetInfo?.targetId
      return typeof id === 'string' ? id : undefined
    } finally {
      await session.detach().catch(() => undefined)
    }
  } catch {
    return undefined
  }
}

function describeCause(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
