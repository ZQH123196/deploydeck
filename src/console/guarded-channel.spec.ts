import { describe, expect, it, vi } from 'vitest'
import type { ConsoleAccessGate } from './access-gate.js'
import { createGuardedConsoleChannel } from './guarded-channel.js'
import type { ConsoleChannel } from './ports.js'

/**
 * 闸门与底层的 URL 比较必须一致忽略 `_random_`：
 * 否则刷新按钮改过地址后，下一次动作会多记一次导航并整页刷新。
 */
const CONSOLE_URL = 'https://www.autodl.com/console/instance/list'

function gate(acquire: ReturnType<typeof vi.fn>): ConsoleAccessGate {
  return {
    acquire,
    status: async () => {
      throw new Error('本用例不读额度状态。')
    },
    permit: async () => {
      throw new Error('本用例不追加许可。')
    },
  } as unknown as ConsoleAccessGate
}

function baseChannel(currentUrl: string, goto: ReturnType<typeof vi.fn>): ConsoleChannel {
  const unsupported = async (): Promise<never> => {
    throw new Error('本用例只验证 goto。')
  }
  return {
    goto,
    currentUrl: async () => currentUrl,
    evaluate: unsupported,
    click: unsupported,
    type: unsupported,
    clickAndWaitForResponse: unsupported,
    countVisible: unsupported,
    waitFor: unsupported,
    waitForGone: unsupported,
    screenshot: unsupported,
    close: async () => undefined,
  }
}

describe('guarded-channel：缓存破坏参数不重复计费', () => {
  it('当前地址只多 _random_ 时不申请导航额度', async () => {
    const acquire = vi.fn(async () => undefined)
    const goto = vi.fn(async () => undefined)
    const channel = createGuardedConsoleChannel(
      baseChannel(`${CONSOLE_URL}?_random_=1797453591752`, goto),
      gate(acquire),
    )

    await channel.goto(CONSOLE_URL)

    expect(acquire).not.toHaveBeenCalled()
    expect(goto).toHaveBeenCalledWith(CONSOLE_URL)
  })

  it('其它查询参数不同仍申请一次导航额度', async () => {
    const acquire = vi.fn(async () => undefined)
    const goto = vi.fn(async () => undefined)
    const channel = createGuardedConsoleChannel(
      baseChannel(`${CONSOLE_URL}?status=%5B%22running%22%5D`, goto),
      gate(acquire),
    )

    await channel.goto(CONSOLE_URL)

    expect(acquire).toHaveBeenCalledWith('navigation', CONSOLE_URL)
  })
})
