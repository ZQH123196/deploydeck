import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CdpDiscovery, CdpPageTarget } from './page-discovery.js'
import type { ConsoleChannel } from './ports.js'

const mocks = vi.hoisted(() => ({
  ensureChromeRunning: vi.fn(),
  createPlaywrightChannel: vi.fn(),
}))

vi.mock('./chrome.js', () => ({
  ensureChromeRunning: mocks.ensureChromeRunning,
}))

vi.mock('./playwright-channel.js', () => ({
  createPlaywrightChannel: mocks.createPlaywrightChannel,
}))

import { openConsoleSession } from './channel-factory.js'

const BROWSER_URL = 'ws://127.0.0.1:9222/devtools/browser/test'
const CONSOLE_URL = 'https://www.autodl.com/console/instance/list'

afterEach(() => {
  mocks.ensureChromeRunning.mockReset()
  mocks.createPlaywrightChannel.mockReset()
})

function target(id: string, url: string): CdpPageTarget {
  return { id, url, webSocketDebuggerUrl: `${BROWSER_URL}/${id}` }
}

function setupDiscovery(pages: readonly CdpPageTarget[]): {
  readonly discovery: CdpDiscovery
  readonly goto: ReturnType<typeof vi.fn>
  readonly createPage: ReturnType<typeof vi.fn>
} {
  const goto = vi.fn(async () => undefined)
  const createPage = vi.fn(async () => target('CREATED', 'about:blank'))
  const closePage = vi.fn(async () => undefined)
  mocks.ensureChromeRunning.mockResolvedValue({
    port: 9222,
    debugBaseUrl: 'http://127.0.0.1:9222',
    launched: false,
    executablePath: '/bin/chrome',
    profileDir: '/tmp/profile',
  })
  const channel: ConsoleChannel = {
    goto,
    currentUrl: async () => 'about:blank',
    evaluate: async <Result>() => true as Result,
    click: async () => undefined,
    type: async () => undefined,
    clickAndWaitForResponse: async () => true,
    countVisible: async () => 0,
    waitFor: async () => undefined,
    waitForGone: async () => undefined,
    screenshot: async () => undefined,
    close: async () => undefined,
  }
  mocks.createPlaywrightChannel.mockReturnValue(channel)
  return {
    discovery: {
      listPages: async () => pages,
      createPage,
      closePage,
      browserWebSocketUrl: async () => BROWSER_URL,
    },
    goto,
    createPage,
  }
}

describe('openConsoleSession：页面认领与复用（防重复 AutoDL 标签页）', () => {
  it('持久化 id 失效时认领已有控制台页；地址只差 _random_ 则不导航', async () => {
    const { discovery, goto, createPage } = setupDiscovery([
      target('OTHER', 'https://example.com/secret'),
      target('EXISTING', `${CONSOLE_URL}?_random_=123456`),
    ])
    const onPageTarget = vi.fn()

    const session = await openConsoleSession({
      consoleUrl: CONSOLE_URL,
      port: 9222,
      chromeProfileDir: '/tmp/profile',
      pageBinding: 'dedicated',
      keepPage: true,
      backgroundLaunch: true,
      pageTargetId: 'PERSISTED-BUT-GONE',
      discovery,
      onPageTarget,
    })
    try {
      expect(onPageTarget).toHaveBeenCalledWith('EXISTING')
      expect(goto).not.toHaveBeenCalled()
      expect(createPage).not.toHaveBeenCalled()
      expect(session.pageTargetId).toBe('EXISTING')
    } finally {
      await session.close()
    }
  })

  it('认领到的控制台页地址不同时只导航这一次，不新建标签页', async () => {
    const { discovery, goto, createPage } = setupDiscovery([
      target('PRO', 'https://www.autodl.com/console/instance/pro/list'),
    ])
    const onPageTarget = vi.fn()

    const session = await openConsoleSession({
      consoleUrl: CONSOLE_URL,
      port: 9222,
      chromeProfileDir: '/tmp/profile',
      pageBinding: 'dedicated',
      keepPage: true,
      backgroundLaunch: true,
      pageTargetId: 'PERSISTED-BUT-GONE',
      discovery,
      onPageTarget,
    })
    try {
      expect(onPageTarget).toHaveBeenCalledWith('PRO')
      expect(goto).toHaveBeenCalledTimes(1)
      expect(goto).toHaveBeenCalledWith(CONSOLE_URL)
      expect(createPage).not.toHaveBeenCalled()
    } finally {
      await session.close()
    }
  })

  it('没有控制台页时复用空白页，不新建孤儿页；其它域名不认领', async () => {
    const { discovery, goto, createPage } = setupDiscovery([
      target('OTHER', 'https://example.com/'),
      target('BLANK', 'about:blank'),
    ])
    const onPageTarget = vi.fn()

    const session = await openConsoleSession({
      consoleUrl: CONSOLE_URL,
      port: 9222,
      chromeProfileDir: '/tmp/profile',
      pageBinding: 'dedicated',
      keepPage: true,
      backgroundLaunch: true,
      pageTargetId: 'GONE',
      discovery,
      onPageTarget,
    })
    try {
      expect(onPageTarget).toHaveBeenCalledWith('BLANK')
      expect(goto).toHaveBeenCalledWith(CONSOLE_URL)
      expect(createPage).not.toHaveBeenCalled()
    } finally {
      await session.close()
    }
  })

  it('无钉住 id 的 dedicated 会话也先认领已有控制台页，不新建', async () => {
    const { discovery, goto, createPage } = setupDiscovery([
      target('OTHER', 'https://example.com/'),
      target('EXISTING', CONSOLE_URL),
    ])
    const onPageTarget = vi.fn()

    const session = await openConsoleSession({
      consoleUrl: CONSOLE_URL,
      port: 9222,
      chromeProfileDir: '/tmp/profile',
      pageBinding: 'dedicated',
      keepPage: true,
      backgroundLaunch: true,
      discovery,
      onPageTarget,
    })
    try {
      expect(onPageTarget).toHaveBeenCalledWith('EXISTING')
      expect(goto).not.toHaveBeenCalled()
      expect(createPage).not.toHaveBeenCalled()
    } finally {
      await session.close()
    }
  })

  it('钉住 id 仍有效时优先复用该页，即使它不是列表里的第一个页面', async () => {
    const { discovery, goto, createPage } = setupDiscovery([
      target('OTHER', 'https://example.com/'),
      target('PINNED', `${CONSOLE_URL}?_random_=42`),
    ])
    const onPageTarget = vi.fn()

    const session = await openConsoleSession({
      consoleUrl: CONSOLE_URL,
      port: 9222,
      chromeProfileDir: '/tmp/profile',
      pageBinding: 'dedicated',
      keepPage: true,
      backgroundLaunch: true,
      pageTargetId: 'PINNED',
      discovery,
      onPageTarget,
    })
    try {
      expect(onPageTarget).toHaveBeenCalledWith('PINNED')
      expect(goto).not.toHaveBeenCalled()
      expect(createPage).not.toHaveBeenCalled()
    } finally {
      await session.close()
    }
  })
})
