import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ConsoleAccessGate } from '../console/access-gate.js'
import type { ConsoleSession } from '../console/channel-factory.js'
import type { ConsoleChannel } from '../console/ports.js'
import type { ChromeSession } from '../console/chrome.js'
import { LoginRequiredError } from '../errors.js'
import type { Logger } from '../logging/logger.js'

const mocks = vi.hoisted(() => ({
  openConsoleSession: vi.fn(),
}))

vi.mock('../console/channel-factory.js', () => ({
  openConsoleSession: mocks.openConsoleSession,
}))

import { createRealAppDependencies } from './dependencies.js'

const temporaryDirs: string[] = []

afterEach(async () => {
  mocks.openConsoleSession.mockReset()
  await Promise.all(
    temporaryDirs.splice(0).map(async (dir) => await rm(dir, { recursive: true, force: true })),
  )
})

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'deploydeck-deps-session-'))
  temporaryDirs.push(dir)
  return dir
}

function fakeLogger(): { readonly logger: Logger; readonly errors: string[] } {
  const errors: string[] = []
  const logger: Logger = {
    info: () => undefined,
    warn: () => undefined,
    error: (event) => {
      errors.push(event)
    },
  }
  return { logger, errors }
}

describe('openConsoleActionSession：未登录失败时关闭会话并释放资源', () => {
  it('ensureLoggedIn 抛 LoginRequiredError 时调用 close 并原样抛出', async () => {
    const root = await tempDir()
    const configDir = join(root, 'config')
    const stateDir = join(root, 'state')
    const loginError = new LoginRequiredError()
    const close = vi.fn(async () => undefined)
    const session = {
      channel: {} as ConsoleChannel,
      chrome: {} as ChromeSession,
      pageTargetId: 'PAGE-1',
      mcp: undefined,
      trace: undefined,
      isLoggedIn: async () => false,
      ensureLoggedIn: async () => {
        throw loginError
      },
      close,
    } as unknown as ConsoleSession
    mocks.openConsoleSession.mockResolvedValue(session)
    const { logger, errors } = fakeLogger()
    const gate = {
      acquire: async () => undefined,
      status: async () => {
        throw new Error('not used')
      },
      permit: async () => {
        throw new Error('not used')
      },
    } as unknown as ConsoleAccessGate
    const deps = createRealAppDependencies({
      env: {
        DEPLOYDECK_CONFIG_DIR: configDir,
        DEPLOYDECK_STATE_DIR: stateDir,
        DEPLOYDECK_WINDOWS_PROFILE_ROOT: 'C:\\profiles',
      },
      logger,
      backgroundLaunch: true,
      pageBinding: 'dedicated',
      accessGate: gate,
    })

    await expect(
      deps.openShell({
        logDir: join(stateDir, 'shell', 'inst-1'),
        term: 'xterm-256color',
        instanceId: 'inst-1',
      }),
    ).rejects.toBe(loginError)

    expect(close).toHaveBeenCalledTimes(1)
    expect(close).toHaveBeenCalledWith({ failed: true, error: loginError })
    expect(errors).toEqual([])
  })

  it('页面选定即回调：导航失败时 consolePage 仍记住页面 id', async () => {
    const root = await tempDir()
    const configDir = join(root, 'config')
    const stateDir = join(root, 'state')
    const navError = new Error('导航失败')
    mocks.openConsoleSession.mockImplementation(async (options: {
      readonly onPageTarget?: (id: string) => void
    }) => {
      options.onPageTarget?.('PAGE-EARLY')
      throw navError
    })
    const { logger } = fakeLogger()
    const gate = {
      acquire: async () => undefined,
      status: async () => {
        throw new Error('not used')
      },
      permit: async () => {
        throw new Error('not used')
      },
    } as unknown as ConsoleAccessGate
    const consolePage: { targetId: string | null } = { targetId: null }
    const deps = createRealAppDependencies({
      env: {
        DEPLOYDECK_CONFIG_DIR: configDir,
        DEPLOYDECK_STATE_DIR: stateDir,
        DEPLOYDECK_WINDOWS_PROFILE_ROOT: 'C:\\profiles',
      },
      logger,
      backgroundLaunch: true,
      pageBinding: 'dedicated',
      keepPage: true,
      consolePage,
      accessGate: gate,
    })

    await expect(
      deps.openShell({
        logDir: join(stateDir, 'shell', 'inst-1'),
        term: 'xterm-256color',
        instanceId: 'inst-1',
      }),
    ).rejects.toBe(navError)

    expect(consolePage.targetId).toBe('PAGE-EARLY')
  })
})
