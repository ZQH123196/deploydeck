import { describe, expect, it } from 'vitest'
import { ConsoleAccessBlockedError, LoginRequiredError } from '../errors.js'
import type { Logger } from '../logging/logger.js'
import type { Clock } from '../util/clock.js'
import { beijingIso } from '../util/time.js'
import { computeRetryDelayMs, superviseDaemonLoop } from './daemons.js'

/**
 * 守护退避的用例。
 *
 * 判据：全部等待由注入的假时钟推进，不真实等待，也不连浏览器。
 */

const NOW_MS = Date.parse('2026-12-11T08:00:00+08:00')

interface FakeClock extends Clock {
  readonly sleeps: number[]
}

function createFakeClock(onSleep?: () => void): FakeClock {
  let currentMs = NOW_MS
  const sleeps: number[] = []
  return {
    sleeps,
    now: () => currentMs,
    sleep: async (milliseconds: number) => {
      sleeps.push(milliseconds)
      currentMs += milliseconds
      onSleep?.()
    },
  }
}

function createFakeLogger(): Logger {
  return { info: () => undefined, warn: () => undefined, error: () => undefined }
}

describe('守护：失败后的退避', () => {
  it('硬停按 retryAt 等待，不按 60 秒重试', () => {
    // Arrange
    const retryAt = beijingIso(new Date(NOW_MS + 30 * 60_000))
    const error = new ConsoleAccessBlockedError('控制台访问已硬停。', { retryAt })

    // Act
    const delay = computeRetryDelayMs(error, NOW_MS)

    // Assert
    expect(delay).toBe(30 * 60_000)
  })

  it('硬停没有恢复时刻时等一小时', () => {
    const error = new ConsoleAccessBlockedError('控制台访问已硬停。', { retryAt: null })
    expect(computeRetryDelayMs(error, NOW_MS)).toBe(60 * 60_000)
  })

  it('硬停的 retryAt 已过去时至少等十分钟', () => {
    const retryAt = beijingIso(new Date(NOW_MS - 60_000))
    const error = new ConsoleAccessBlockedError('控制台访问已硬停。', { retryAt })
    expect(computeRetryDelayMs(error, NOW_MS)).toBe(10 * 60_000)
  })

  it('登录失效等一小时，普通失败等六十秒', () => {
    expect(computeRetryDelayMs(new LoginRequiredError(), NOW_MS)).toBe(60 * 60_000)
    expect(computeRetryDelayMs(new Error('通道断开'), NOW_MS)).toBe(60_000)
  })

  it('循环按硬停的 retryAt 睡眠一次后停止', async () => {
    // Arrange
    let stopped = false
    const clock = createFakeClock(() => {
      stopped = true
    })
    const error = new ConsoleAccessBlockedError('控制台访问已硬停。', {
      retryAt: beijingIso(new Date(NOW_MS + 45 * 60_000)),
    })

    // Act
    await superviseDaemonLoop(
      'plan-guard',
      async () => {
        throw error
      },
      createFakeLogger(),
      { clock },
      () => stopped,
    )

    // Assert
    expect(clock.sleeps).toEqual([45 * 60_000])
  })
})
