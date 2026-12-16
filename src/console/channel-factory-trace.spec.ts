import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BrowserContext } from 'playwright'
import type { CdpDiscovery, CdpPageTarget } from './page-discovery.js'
import type { ConsoleChannel } from './ports.js'
import { createConsoleTracer, resetConsoleTraceLocksForTest } from './trace.js'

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

const BROWSER_URL = 'ws://127.0.0.1:9223/devtools/browser/test'
const CONSOLE_URL = 'https://console.example/instance/list'

class FakeTracing {
  async start(): Promise<void> {
    return undefined
  }

  async stop(options?: { readonly path?: string }): Promise<void> {
    if (options?.path !== undefined) {
      await writeFile(options.path, 'fake-trace-zip', 'utf8')
    }
  }

  async group(): Promise<unknown> {
    return {}
  }

  async groupEnd(): Promise<void> {
    return undefined
  }
}

function fakeChannel(options: {
  readonly context: BrowserContext
  readonly gotoError?: Error
}): ConsoleChannel {
  return {
    context: async () => options.context,
    goto: async () => {
      if (options.gotoError !== undefined) {
        throw options.gotoError
      }
    },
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
  } as unknown as ConsoleChannel
}

const temporaryDirs: string[] = []

afterEach(async () => {
  resetConsoleTraceLocksForTest()
  mocks.ensureChromeRunning.mockReset()
  mocks.createPlaywrightChannel.mockReset()
  await Promise.all(
    temporaryDirs.splice(0).map(async (dir) => await rm(dir, { recursive: true, force: true })),
  )
})

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'deploydeck-channel-trace-'))
  temporaryDirs.push(dir)
  return dir
}

describe('openConsoleSession trace 生命周期：打开阶段失败不泄漏录制', () => {
  it('导航失败时结束录制、释放互斥锁并保留原错误', async () => {
    const logDir = await tempDir()
    const tracing = new FakeTracing()
    const context = { tracing } as unknown as BrowserContext
    const gotoError = new Error('导航失败')
    const closePage = vi.fn(async () => undefined)
    const pageTarget: CdpPageTarget = { id: 'PAGE-1', url: 'about:blank' } as CdpPageTarget
    const discovery = {
      listPages: async () => [pageTarget],
      createPage: async () => pageTarget,
      browserWebSocketUrl: async () => BROWSER_URL,
      closePage,
    } as unknown as CdpDiscovery
    mocks.ensureChromeRunning.mockResolvedValue({
      port: 9223,
      debugBaseUrl: 'http://127.0.0.1:9223',
      launched: false,
      executablePath: '/bin/chrome',
      profileDir: 'C:\\profile',
    })
    mocks.createPlaywrightChannel.mockReturnValue(fakeChannel({ context, gotoError }))
    const onPageTarget = vi.fn()

    await expect(
      openConsoleSession({
        consoleUrl: CONSOLE_URL,
        port: 9223,
        chromeProfileDir: 'C:\\profile',
        pageBinding: 'dedicated',
        backgroundLaunch: true,
        discovery,
        onPageTarget,
        trace: { enabled: true, logDir, autoStart: true, label: 'shell' },
      }),
    ).rejects.toBe(gotoError)
    expect(onPageTarget).toHaveBeenCalledWith('PAGE-1')

    const index = await readFile(join(logDir, 'traces', 'index.jsonl'), 'utf8')
    const entry = JSON.parse(index.trim()) as Record<string, unknown>
    expect(entry['actionStatus']).toBe('failed')
    expect(entry['traceStatus']).toBe('ok')
    expect(closePage).toHaveBeenCalledWith('PAGE-1')

    // 锁已释放：同一个浏览器地址可以开始下一次录制。
    const nextDir = await tempDir()
    const nextTracer = createConsoleTracer({
      enabled: true,
      logDir: nextDir,
      contextProvider: async () => context,
      lockKey: BROWSER_URL,
    })
    await expect(nextTracer.run('next', async () => 'ok')).resolves.toBe('ok')
    const nextEntry = JSON.parse(
      (await readFile(join(nextDir, 'traces', 'index.jsonl'), 'utf8')).trim(),
    ) as Record<string, unknown>
    expect(nextEntry['traceStatus']).toBe('ok')
  })

  it('keepPage 时导航失败也先交出页面 id，且不关闭服务持有的页面', async () => {
    const context = { tracing: new FakeTracing() } as unknown as BrowserContext
    const gotoError = new Error('导航失败')
    const closePage = vi.fn(async () => undefined)
    const pageTarget: CdpPageTarget = { id: 'PAGE-7', url: 'about:blank' } as CdpPageTarget
    const discovery = {
      listPages: async () => [pageTarget],
      createPage: async () => pageTarget,
      browserWebSocketUrl: async () => BROWSER_URL,
      closePage,
    } as unknown as CdpDiscovery
    mocks.ensureChromeRunning.mockResolvedValue({
      port: 9223,
      debugBaseUrl: 'http://127.0.0.1:9223',
      launched: false,
      executablePath: '/bin/chrome',
      profileDir: 'C:\\profile',
    })
    mocks.createPlaywrightChannel.mockReturnValue(fakeChannel({ context, gotoError }))
    const onPageTarget = vi.fn()

    await expect(
      openConsoleSession({
        consoleUrl: CONSOLE_URL,
        port: 9223,
        chromeProfileDir: 'C:\\profile',
        pageBinding: 'dedicated',
        keepPage: true,
        backgroundLaunch: true,
        discovery,
        onPageTarget,
      }),
    ).rejects.toBe(gotoError)

    expect(onPageTarget).toHaveBeenCalledWith('PAGE-7')
    expect(closePage).not.toHaveBeenCalled()
  })
})

describe('openConsoleSession 页面回收：选定页面后、进入动作前的构造失败', () => {
  function fakeChrome(): void {
    mocks.ensureChromeRunning.mockResolvedValue({
      port: 9223,
      debugBaseUrl: 'http://127.0.0.1:9223',
      launched: false,
      executablePath: '/bin/chrome',
      profileDir: 'C:\\profile',
    })
  }

  it('browserWebSocketUrl 失败时关闭 dedicated 非 keepPage 的已选页面', async () => {
    fakeChrome()
    const error = new Error('浏览器地址读取失败')
    const closePage = vi.fn(async () => undefined)
    const pageTarget: CdpPageTarget = { id: 'PAGE-8', url: 'about:blank' } as CdpPageTarget
    const discovery = {
      listPages: async () => [pageTarget],
      createPage: async () => pageTarget,
      browserWebSocketUrl: async () => {
        throw error
      },
      closePage,
    } as unknown as CdpDiscovery
    const onPageTarget = vi.fn()

    await expect(
      openConsoleSession({
        consoleUrl: CONSOLE_URL,
        port: 9223,
        chromeProfileDir: 'C:\\profile',
        pageBinding: 'dedicated',
        backgroundLaunch: true,
        discovery,
        onPageTarget,
      }),
    ).rejects.toBe(error)

    expect(onPageTarget).toHaveBeenCalledWith('PAGE-8')
    expect(closePage).toHaveBeenCalledWith('PAGE-8')
    expect(mocks.createPlaywrightChannel).not.toHaveBeenCalled()
  })

  it('keepPage 时同一失败不关闭服务持有的页面', async () => {
    fakeChrome()
    const error = new Error('浏览器地址读取失败')
    const closePage = vi.fn(async () => undefined)
    const pageTarget: CdpPageTarget = { id: 'PAGE-9', url: 'about:blank' } as CdpPageTarget
    const discovery = {
      listPages: async () => [pageTarget],
      createPage: async () => pageTarget,
      browserWebSocketUrl: async () => {
        throw error
      },
      closePage,
    } as unknown as CdpDiscovery

    await expect(
      openConsoleSession({
        consoleUrl: CONSOLE_URL,
        port: 9223,
        chromeProfileDir: 'C:\\profile',
        pageBinding: 'dedicated',
        keepPage: true,
        backgroundLaunch: true,
        discovery,
      }),
    ).rejects.toBe(error)

    expect(closePage).not.toHaveBeenCalled()
  })

  it('通道构造抛错时同样关闭页面并保留原错误', async () => {
    fakeChrome()
    const error = new Error('通道构造失败')
    const closePage = vi.fn(async () => undefined)
    const pageTarget: CdpPageTarget = { id: 'PAGE-10', url: 'about:blank' } as CdpPageTarget
    const discovery = {
      listPages: async () => [pageTarget],
      createPage: async () => pageTarget,
      browserWebSocketUrl: async () => BROWSER_URL,
      closePage,
    } as unknown as CdpDiscovery
    mocks.createPlaywrightChannel.mockImplementation(() => {
      throw error
    })

    await expect(
      openConsoleSession({
        consoleUrl: CONSOLE_URL,
        port: 9223,
        chromeProfileDir: 'C:\\profile',
        pageBinding: 'dedicated',
        backgroundLaunch: true,
        discovery,
      }),
    ).rejects.toBe(error)

    expect(closePage).toHaveBeenCalledWith('PAGE-10')
  })
})
