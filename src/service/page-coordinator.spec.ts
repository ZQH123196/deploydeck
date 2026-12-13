import { describe, expect, it } from 'vitest'
import { CommandAbortedError, ConsolePageBusyError } from '../errors.js'
import { createPageCoordinator, formatRunningFor } from './page-coordinator.js'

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
