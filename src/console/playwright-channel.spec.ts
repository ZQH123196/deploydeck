import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildClipboardIsolationScript } from './clipboard-isolation.js'

const mockState = vi.hoisted(() => ({
  connectOverCDP: vi.fn(),
}))

vi.mock('playwright', () => ({
  chromium: {
    connectOverCDP: mockState.connectOverCDP,
  },
}))

import { createPlaywrightChannel, type PlaywrightChannel } from './playwright-channel.js'

/** 超时错误形状与 Playwright 一致：只靠 name 识别。 */
function timeoutError(message = 'page.screenshot: Timeout 10000ms exceeded.'): Error {
  const error = new Error(message)
  error.name = 'TimeoutError'
  return error
}

class FakeCdpSession extends EventEmitter {
  readonly sent: { readonly method: string; readonly params: unknown; readonly options: unknown }[] = []
  private readonly handlers = new Map<string, (params: unknown) => unknown | Promise<unknown>>()

  onSend(method: string, handler: (params: unknown) => unknown | Promise<unknown>): void {
    this.handlers.set(method, handler)
  }

  async send(method: string, params?: unknown, options?: unknown): Promise<unknown> {
    this.sent.push({ method, params, options })
    const handler = this.handlers.get(method)
    if (handler === undefined) {
      return {}
    }
    return await handler(params)
  }

  methods(): readonly string[] {
    return this.sent.map((entry) => entry.method)
  }
}

interface FixtureOptions {
  readonly windowState?: string
  readonly windowStateError?: boolean
  readonly screenshot?: (callIndex: number) => Promise<Buffer>
  /** undefined 表示不发送 screencast 帧。 */
  readonly frame?: Buffer
  readonly currentUrl?: string
}

interface Fixture {
  readonly session: FakeCdpSession
  readonly page: {
    readonly screenshot: ReturnType<typeof vi.fn>
    readonly bringToFront: ReturnType<typeof vi.fn>
    readonly goto: ReturnType<typeof vi.fn>
    readonly context: () => unknown
    readonly url: () => string
    readonly isClosed: () => boolean
    readonly evaluate: ReturnType<typeof vi.fn>
  }
  readonly context: {
    readonly addInitScript: ReturnType<typeof vi.fn>
  }
  readonly browser: unknown
}

function createFixture(options: FixtureOptions = {}): Fixture {
  const session = new FakeCdpSession()
  let screenshotCall = 0
  const screenshot = vi.fn(async () => {
    screenshotCall += 1
    if (options.screenshot !== undefined) {
      return await options.screenshot(screenshotCall)
    }
    return Buffer.from('playwright-png')
  })
  const bringToFront = vi.fn(async () => undefined)
  const goto = vi.fn(async () => null)
  const evaluate = vi.fn(async () => undefined)

  const page = {
    screenshot,
    bringToFront,
    goto,
    context: () => context,
    url: () => options.currentUrl ?? 'https://www.autodl.com/console/instance/list',
    isClosed: () => false,
    evaluate,
  }
  const addInitScript = vi.fn(async () => undefined)
  const context = {
    pages: () => [page],
    newCDPSession: async () => session,
    addInitScript,
  }
  const browser = {
    isConnected: () => true,
    contexts: () => [context],
    close: async () => undefined,
  }

  session.onSend('Browser.getWindowForTarget', () => {
    if (options.windowStateError === true) {
      throw new Error('Browser.getWindowForTarget unavailable')
    }
    return {
      windowId: 1,
      bounds: { left: 0, top: 0, width: 1265, height: 1372, windowState: options.windowState ?? 'normal' },
    }
  })
  session.onSend('Page.startScreencast', () => {
    if (options.frame !== undefined) {
      const frame = options.frame
      setTimeout(() => {
        session.emit('Page.screencastFrame', {
          data: frame.toString('base64'),
          sessionId: 42,
          metadata: {},
        })
      }, 0)
    }
    return {}
  })

  return { session, page, context, browser }
}

const channels: PlaywrightChannel[] = []
const temporaryDirs: string[] = []

beforeEach(() => {
  mockState.connectOverCDP.mockReset()
})

afterEach(async () => {
  await Promise.all(channels.splice(0).map(async (channel) => await channel.close()))
  await Promise.all(temporaryDirs.splice(0).map(async (dir) => await rm(dir, { recursive: true, force: true })))
})

async function outputPath(name = 'shot.png'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'deploydeck-channel-'))
  temporaryDirs.push(dir)
  return join(dir, name)
}

function startChannel(
  fixture: Fixture,
  options: { readonly allowBringToFront?: boolean; readonly screenshotTimeoutMs?: number } = {},
): PlaywrightChannel {
  mockState.connectOverCDP.mockResolvedValue(fixture.browser)
  const channel = createPlaywrightChannel({
    browserUrl: 'ws://127.0.0.1:9223/devtools/browser/test',
    screenshotTimeoutMs: options.screenshotTimeoutMs ?? 80,
    ...(options.allowBringToFront === undefined
      ? {}
      : { allowBringToFront: options.allowBringToFront }),
  })
  channels.push(channel)
  return channel
}

describe('Playwright 通道截图：后台最小化与超时兜底', () => {
  it('窗口正常时用 Playwright 截图，不启动 screencast、不激活页面', async () => {
    const fixture = createFixture({ windowState: 'normal' })
    const channel = startChannel(fixture)
    const file = await outputPath()

    await channel.screenshot(file)

    expect(await readFile(file)).toEqual(Buffer.from('playwright-png'))
    expect(fixture.page.screenshot).toHaveBeenCalledTimes(1)
    expect(fixture.page.bringToFront).not.toHaveBeenCalled()
    expect(fixture.session.methods()).toContain('Browser.getWindowForTarget')
    expect(fixture.session.methods()).not.toContain('Page.startScreencast')
    expect(fixture.session.methods()).not.toContain('Page.bringToFront')
  })

  it('窗口最小化时直接走 CDP screencast，保持不激活窗口且不等 10 秒超时', async () => {
    const frame = Buffer.from('minimized-frame-png')
    const fixture = createFixture({
      windowState: 'minimized',
      frame,
      screenshot: async () => {
        throw new Error('最小化时不应先走 Playwright 截图等待超时')
      },
    })
    const channel = startChannel(fixture)
    const file = await outputPath()

    await channel.screenshot(file)

    expect(await readFile(file)).toEqual(frame)
    expect(fixture.page.screenshot).not.toHaveBeenCalled()
    expect(fixture.page.bringToFront).not.toHaveBeenCalled()
    const methods = fixture.session.methods()
    expect(methods).toContain('Page.startScreencast')
    expect(methods).toContain('Page.screencastFrameAck')
    expect(methods).toContain('Page.stopScreencast')
    expect(methods).not.toContain('Page.bringToFront')
    const start = fixture.session.sent.find((entry) => entry.method === 'Page.startScreencast')
    expect(start?.params).toEqual({ format: 'png', everyNthFrame: 1 })
  })

  it('窗口正常但 Playwright 截图超时时，重试 screencast 成功且不激活页面', async () => {
    const frame = Buffer.from('timeout-fallback-frame')
    const fixture = createFixture({
      windowState: 'normal',
      frame,
      screenshot: async () => {
        throw timeoutError()
      },
    })
    const channel = startChannel(fixture)
    const file = await outputPath()

    await channel.screenshot(file)

    expect(await readFile(file)).toEqual(frame)
    expect(fixture.page.screenshot).toHaveBeenCalledTimes(1)
    expect(fixture.page.bringToFront).not.toHaveBeenCalled()
    expect(fixture.session.methods()).toContain('Page.startScreencast')
    expect(fixture.session.methods()).not.toContain('Page.bringToFront')
  })

  it('非超时错误原样抛出，不进入 screencast 重试', async () => {
    const fixture = createFixture({
      windowState: 'normal',
      screenshot: async () => {
        throw new Error('page crashed')
      },
    })
    const channel = startChannel(fixture)
    const file = await outputPath()

    await expect(channel.screenshot(file)).rejects.toThrow('page crashed')

    expect(fixture.page.screenshot).toHaveBeenCalledTimes(1)
    expect(fixture.session.methods()).not.toContain('Page.startScreencast')
    expect(fixture.page.bringToFront).not.toHaveBeenCalled()
  })

  it('后台模式两条路径都失败时抛原始超时错误，绝不调用 bringToFront', async () => {
    const original = timeoutError('playwright timeout original')
    const fixture = createFixture({
      windowState: 'normal',
      screenshot: async () => {
        throw original
      },
      // 不发帧，让 screencast 也超时。
    })
    const channel = startChannel(fixture, { allowBringToFront: false, screenshotTimeoutMs: 25 })
    const file = await outputPath()

    await expect(channel.screenshot(file)).rejects.toBe(original)

    expect(fixture.page.screenshot).toHaveBeenCalledTimes(1)
    expect(fixture.page.bringToFront).not.toHaveBeenCalled()
    expect(fixture.session.methods()).not.toContain('Page.bringToFront')
    expect(fixture.session.methods()).toContain('Page.startScreencast')
    expect(fixture.session.methods()).toContain('Page.stopScreencast')
  })

  it('最小化模式 screencast 超时时直接报错，不退回 Playwright 或激活窗口', async () => {
    const fixture = createFixture({
      windowState: 'minimized',
      screenshot: async () => Buffer.from('should-not-use-playwright'),
    })
    const channel = startChannel(fixture, { allowBringToFront: false, screenshotTimeoutMs: 25 })
    const file = await outputPath()

    await expect(channel.screenshot(file)).rejects.toThrow('等待最小化窗口截图帧超时')

    expect(fixture.page.screenshot).not.toHaveBeenCalled()
    expect(fixture.page.bringToFront).not.toHaveBeenCalled()
    expect(fixture.session.methods()).not.toContain('Page.bringToFront')
    expect(fixture.session.methods()).toContain('Page.stopScreencast')
  })

  it('仅当前台模式显式允许且前两条路都失败时，才 bringToFront 并重试 Playwright', async () => {
    const fixture = createFixture({
      windowState: 'normal',
      screenshot: async (callIndex) => {
        if (callIndex === 1) {
          throw timeoutError()
        }
        return Buffer.from('after-bring-to-front')
      },
      // 不发帧，让 screencast 也失败。
    })
    const channel = startChannel(fixture, { allowBringToFront: true, screenshotTimeoutMs: 25 })
    const file = await outputPath()

    await channel.screenshot(file)

    expect(await readFile(file)).toEqual(Buffer.from('after-bring-to-front'))
    expect(fixture.page.screenshot).toHaveBeenCalledTimes(2)
    expect(fixture.page.bringToFront).toHaveBeenCalledTimes(1)
    expect(fixture.session.methods()).toContain('Page.startScreencast')
  })
})


describe('Playwright 通道 goto：缓存破坏参数不刷新整页', () => {
  it('当前地址只多 _random_ 时不调用 page.goto', async () => {
    const fixture = createFixture({
      currentUrl:
        'https://www.autodl.com/console/instance/list?_random_=1797453591752',
    })
    const channel = startChannel(fixture)

    await channel.goto('https://www.autodl.com/console/instance/list')

    expect(fixture.page.goto).not.toHaveBeenCalled()
  })
})

describe('Playwright 通道剪贴板隔离', () => {
  it('连接时向上下文注册 init 脚本，并对当前文档求值安装', async () => {
    const fixture = createFixture()
    const channel = startChannel(fixture)

    await channel.currentUrl()

    expect(fixture.context.addInitScript).toHaveBeenCalledWith({
      content: buildClipboardIsolationScript(),
    })
    expect(fixture.page.evaluate).toHaveBeenCalledWith(buildClipboardIsolationScript())
  })
})
