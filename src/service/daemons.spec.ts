import { describe, expect, it } from 'vitest'
import { CommandAbortedError, ConsoleAccessBlockedError, LoginRequiredError } from '../errors.js'
import type { Logger } from '../logging/logger.js'
import type { Clock } from '../util/clock.js'
import { beijingIso } from '../util/time.js'
import { computeRetryDelayMs, createPageLeaseRunner, superviseDaemonLoop } from './daemons.js'
import { createPageCoordinator } from './page-coordinator.js'
import { ConsolePageBusyError } from '../errors.js'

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


describe('守护页面租约：单页串行与失败释放', () => {
  it('轮次持有共享页面租约，期间命令取页失败，结束后释放', async () => {
    // Arrange
    const coordinator = createPageCoordinator()
    const run = createPageLeaseRunner(coordinator)

    // Act
    const result = await run('idle-guard', async () => {
      // Assert：守护轮次占用页面时，命令立即报占用者。
      expect(() => coordinator.acquire('balance', 60_000)).toThrow(ConsolePageBusyError)
      return 42
    })

    expect(result).toBe(42)
    expect(coordinator.current()).toBeNull()
  })

  it('轮次失败也释放租约，不把页面卡死', async () => {
    const coordinator = createPageCoordinator()
    const run = createPageLeaseRunner(coordinator)

    await expect(
      run('idle-guard', async () => {
        throw new Error('轮次失败（测试注入）')
      }),
    ).rejects.toThrow('轮次失败（测试注入）')

    expect(coordinator.current()).toBeNull()
    const next = coordinator.acquire('balance', 60_000)
    next.release()
  })

  it('把租约 signal 交给动作；kill 立即中止信号，动作返回后释放租约', async () => {
    const coordinator = createPageCoordinator()
    const run = createPageLeaseRunner(coordinator)

    const result = await run('idle-guard', async (signal) => {
      expect(signal).toBeInstanceOf(AbortSignal)
      expect(signal?.aborted).toBe(false)
      const killed = coordinator.kill()
      expect(killed?.name).toBe('idle-guard')
      expect(signal?.aborted).toBe(true)
      expect(signal?.reason).toBeInstanceOf(CommandAbortedError)
      return '已中止'
    })

    expect(result).toBe('已中止')
    expect(coordinator.current()).toBeNull()
  })

  it('租约超时也会中止传给动作的 signal', async () => {
    const coordinator = createPageCoordinator()
    const run = createPageLeaseRunner(coordinator, 10)

    const reason = await run('idle-guard', async (signal) => {
      await new Promise<void>((resolve) => {
        signal?.addEventListener('abort', () => resolve(), { once: true })
      })
      return signal?.reason
    })

    expect(reason).toBeInstanceOf(CommandAbortedError)
    expect(coordinator.current()).toBeNull()
  })
})
