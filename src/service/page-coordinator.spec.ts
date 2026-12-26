import { describe, expect, it, vi } from 'vitest'
import { CommandAbortedError, ConsolePageBusyError } from '../errors.js'
import {
  acquirePageLeaseWithRetry,
  createPageCoordinator,
  DEFAULT_PAGE_BUSY_BACKOFF_MS,
  DEFAULT_PAGE_BUSY_MAX_RETRIES,
  formatRunningFor,
} from './page-coordinator.js'

/**
 * 页面占用协调器。
 *
 * 判据（ADR-0005）：命令与执行共用一个页面；被占时新命令立即失败并带上占用者；
 * 超时与 kill 都经 AbortSignal 生效。
 */

const COMMAND_TIMEOUT_MS = 60_000

describe('页面占用', () => {
  it('空闲时可以取页，占用者能被读到', () => {
    const coordinator = createPageCoordinator({ now: () => 1_000 })

    const lease = coordinator.acquire('status', COMMAND_TIMEOUT_MS)

    expect(coordinator.current()).toEqual({ name: 'status', startedAtMs: 1_000 })
    lease.release()
    expect(coordinator.current()).toBeNull()
  })

  it('被占时立即失败，错误里带占用者与已运行时长', () => {
    let now = 1_000
    const coordinator = createPageCoordinator({ now: () => now })
    const lease = coordinator.acquire('run-deploy', COMMAND_TIMEOUT_MS)
    now = 1_000 + 125_000

    // Act
    let caught: unknown
    try {
      coordinator.acquire('status', COMMAND_TIMEOUT_MS)
    } catch (error: unknown) {
      caught = error
    }

    // Assert：不排队，直接给出占用事实。
    expect(caught).toBeInstanceOf(ConsolePageBusyError)
    expect((caught as Error).message).toContain('run-deploy')
    expect((caught as Error).message).toContain('2 分 5 秒')
    lease.release()
  })

  it('释放后可以再次取页', () => {
    const coordinator = createPageCoordinator()

    coordinator.acquire('status', COMMAND_TIMEOUT_MS).release()
    const second = coordinator.acquire('pages', COMMAND_TIMEOUT_MS)

    expect(coordinator.current()?.name).toBe('pages')
    second.release()
  })

  it('kill 中止当前占用者并交出它的名字', () => {
    const coordinator = createPageCoordinator()
    const lease = coordinator.acquire('run-deploy', COMMAND_TIMEOUT_MS)

    const occupant = coordinator.kill()

    expect(occupant?.name).toBe('run-deploy')
    expect(lease.signal.aborted).toBe(true)
    expect(lease.abortReason()).toBe('killed')
    expect(lease.signal.reason).toBeInstanceOf(CommandAbortedError)
    lease.release()
  })

  it('没有占用者时 kill 返回 null', () => {
    const coordinator = createPageCoordinator()

    expect(coordinator.kill()).toBeNull()
  })

  it('超过时限自动中止', async () => {
    const coordinator = createPageCoordinator()
    const lease = coordinator.acquire('status', 5)

    await new Promise<void>((resolve) => {
      lease.signal.addEventListener('abort', () => resolve(), { once: true })
    })

    expect(lease.abortReason()).toBe('timeout')
    expect(lease.signal.reason).toBeInstanceOf(CommandAbortedError)
    lease.release()
  })
})

describe('formatRunningFor', () => {
  it('不足一分钟按秒说', () => {
    expect(formatRunningFor(9_000)).toBe('9 秒')
  })

  it('超过一分钟给分与秒', () => {
    expect(formatRunningFor(125_000)).toBe('2 分 5 秒')
  })
})

describe('acquirePageLeaseWithRetry（瞬时 CONSOLE_PAGE_BUSY 退避重试）', () => {
  it('空闲时立即获取租约，不触发 sleep', async () => {
    const coordinator = createPageCoordinator()
    const sleep = vi.fn(async () => undefined)

    const lease = await acquirePageLeaseWithRetry(coordinator, 'shell', COMMAND_TIMEOUT_MS, {
      sleep,
    })

    expect(coordinator.current()?.name).toBe('shell')
    expect(sleep).not.toHaveBeenCalled()
    lease.release()
  })

  it('瞬时被 idle-guard 占用后退避重试成功，不杀守护', async () => {
    let now = 1_000
    const coordinator = createPageCoordinator({ now: () => now })
    const killSpy = vi.spyOn(coordinator, 'kill')
    const guardLease = coordinator.acquire('idle-guard', COMMAND_TIMEOUT_MS)
    const sleptMs: number[] = []
    const retries: Array<{ attempt: number; occupant: string; delayMs: number }> = []

    const lease = await acquirePageLeaseWithRetry(coordinator, 'shell', COMMAND_TIMEOUT_MS, {
      sleep: async (ms) => {
        sleptMs.push(ms)
        now += ms
        // 第 2 次退避期间 idle-guard 完成巡检释放租约。
        if (sleptMs.length === 2) {
          guardLease.release()
        }
      },
      onRetry: (info) => {
        retries.push({
          attempt: info.attempt,
          occupant: info.occupant,
          delayMs: info.delayMs,
        })
      },
    })

    expect(sleptMs).toEqual([DEFAULT_PAGE_BUSY_BACKOFF_MS[0], DEFAULT_PAGE_BUSY_BACKOFF_MS[1]])
    expect(retries).toEqual([
      { attempt: 1, occupant: 'idle-guard', delayMs: 2_000 },
      { attempt: 2, occupant: 'idle-guard', delayMs: 3_000 },
    ])
    expect(coordinator.current()?.name).toBe('shell')
    expect(killSpy).not.toHaveBeenCalled()
    expect(guardLease.signal.aborted).toBe(false)
    lease.release()
  })

  it('退避重试耗尽仍被占用时 Fail Fast 抛 CONSOLE_PAGE_BUSY 且不杀守护', async () => {
    let now = 1_000
    const coordinator = createPageCoordinator({ now: () => now })
    const killSpy = vi.spyOn(coordinator, 'kill')
    const guardLease = coordinator.acquire('idle-guard', COMMAND_TIMEOUT_MS)
    const sleptMs: number[] = []

    const error = await acquirePageLeaseWithRetry(coordinator, 'status', COMMAND_TIMEOUT_MS, {
      sleep: async (ms) => {
        sleptMs.push(ms)
        now += ms
      },
    }).then(
      () => undefined,
      (caught: unknown) => caught,
    )

    expect(sleptMs).toEqual([...DEFAULT_PAGE_BUSY_BACKOFF_MS])
    expect(sleptMs).toHaveLength(DEFAULT_PAGE_BUSY_MAX_RETRIES)
    expect(error).toBeInstanceOf(ConsolePageBusyError)
    expect(error).toMatchObject({
      code: 'CONSOLE_PAGE_BUSY',
      occupant: 'idle-guard',
      retriesExhausted: DEFAULT_PAGE_BUSY_MAX_RETRIES,
    })
    expect((error as Error).message).toContain('idle-guard')
    expect((error as Error).message).toContain('已退避重试 3 次仍被占用')
    expect(killSpy).not.toHaveBeenCalled()
    expect(guardLease.signal.aborted).toBe(false)
    expect(coordinator.current()?.name).toBe('idle-guard')
    guardLease.release()
  })

  it('maxRetries 为 0 时立即失败不等待，非法参数抛 RangeError', async () => {
    const coordinator = createPageCoordinator()
    const held = coordinator.acquire('run-deploy', COMMAND_TIMEOUT_MS)
    const sleep = vi.fn(async () => undefined)
    try {
      const error = await acquirePageLeaseWithRetry(coordinator, 'status', COMMAND_TIMEOUT_MS, {
        maxRetries: 0,
        sleep,
      }).then(
        () => undefined,
        (caught: unknown) => caught,
      )
      expect(error).toBeInstanceOf(ConsolePageBusyError)
      expect((error as ConsolePageBusyError).retriesExhausted).toBe(0)
      expect((error as Error).message).not.toContain('已退避重试')
      expect(sleep).not.toHaveBeenCalled()

      await expect(
        acquirePageLeaseWithRetry(coordinator, 'status', COMMAND_TIMEOUT_MS, { maxRetries: -1 }),
      ).rejects.toThrow(RangeError)
      await expect(
        acquirePageLeaseWithRetry(coordinator, 'status', COMMAND_TIMEOUT_MS, { backoffMs: [] }),
      ).rejects.toThrow(RangeError)
    } finally {
      held.release()
    }
  })
})
