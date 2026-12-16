import { loadProjects } from '../config/project-loader.js'
import { resolvePlanGuardEnabled, resolveProjectsDir } from '../config/paths.js'
import type { AppDependencies } from '../app/dependencies.js'
import { runIdleGuardServiceLoop } from '../app/idle-guard.js'
import { runPlanGuardServiceLoop } from '../app/plan-guard.js'
import {
  DEFAULT_IDLE_GUARD_INTERVAL_MINUTES,
  DEFAULT_PLAN_GUARD_INTERVAL_MINUTES,
} from '../app/guards.js'
import { ConsoleAccessBlockedError, isDeploydeckErrorWithCode } from '../errors.js'
import type { Logger } from '../logging/logger.js'
import type { PageCoordinator } from './page-coordinator.js'


/**
 * 服务内的常驻守护。
 *
 * 判据：
 * - 循环在服务进程里装配，不经过 HTTP，不产生长连接。
 * - `idle-guard` 常开。`plan-guard` 由 `DEPLOYDECK_PLAN_GUARD_ENABLED` 控制，默认关。
 * - 单次失败不让进程退出：记日志，按退避时间重试。登录失效退避一小时。
 * - 同一进程只装配一次，重复调用不会叠加循环。
 */

export interface DaemonOptions {
  readonly deps: AppDependencies
  readonly logger: Logger
  /** 服务页面协调器。给出时每个守护轮次独占共享页面，避免与命令并发驱动同一页。 */
  readonly pageCoordinator?: PageCoordinator
}

export interface DaemonHandle {
  /**
   * 停止接收新的循环轮次，并中止/等待正在占用共享页面的守护轮次释放租约。
   *
   * 最多等 5 秒，避免极端卡死拖住进程退出；等待结束也不关闭页面，页面由服务关闭。
   */
  stop(): Promise<void>
}

/** 普通失败的重试间隔，毫秒。 */
const RETRY_DELAY_MS = 60_000

/** 未登录的重试间隔，毫秒。 */
const LOGIN_RETRY_DELAY_MS = 60 * 60_000

/**
 * 硬停后的最短重查间隔，毫秒。
 *
 * 判据：硬停要等人许可。许可可能在任意时刻到达，频繁重查没有意义，
 * 但也不能像普通失败那样每 60 秒重试。10 分钟是窗口滑动的最小尺度。
 */
const ACCESS_BLOCKED_MIN_RECHECK_MS = 10 * 60_000

/** 硬停且给不出恢复时刻时的重查间隔，毫秒。 */
const ACCESS_BLOCKED_RECHECK_MS = 60 * 60_000

/** 守护单轮占用共享控制台页面的上限，毫秒。 */
const GUARD_PAGE_LEASE_TIMEOUT_MS = 5 * 60_000

/**
 * 把守护轮次套进页面租约。
 *
 * 判据（单页复用）：守护与 REST 共用服务持有的同一页，轮次之间必须串行。
 * 页面被命令占用时，`acquire` 立即抛错，由守护循环按普通失败退避。
 */
export function createPageLeaseRunner(
  coordinator: PageCoordinator | undefined,
  timeoutMs = GUARD_PAGE_LEASE_TIMEOUT_MS,
): <Result>(
  name: string,
  action: (signal: AbortSignal | undefined) => Promise<Result>,
) => Promise<Result> {
  return async (name, action) => {
    if (coordinator === undefined) {
      return await action(undefined)
    }
    const lease = coordinator.acquire(name, timeoutMs)
    try {
      // 把租约信号交给本轮动作，让它绑定到本轮 provider/channel：
      // 超时或 POST /v1/kill 才能在动作边界中止并释放页面，而不是只 abort 一个没人看的信号。
      return await action(lease.signal)
    } finally {
      lease.release()
    }
  }
}

let started = false

export async function startDaemonLoops(options: DaemonOptions): Promise<DaemonHandle> {
  if (started) {
    throw new Error('守护循环已经装配过：同一进程只允许一份。')
  }
  started = true

  let stopped = false
  const guardNames = new Set(['idle-guard', 'plan-guard'])
  const handle: DaemonHandle = {
    stop: async () => {
      stopped = true
      const coordinator = options.pageCoordinator
      const current = coordinator?.current() ?? null
      if (current !== null && guardNames.has(current.name)) {
        coordinator?.kill()
      }
      if (coordinator === undefined) {
        return
      }
      const deadline = Date.now() + 5_000
      while (Date.now() < deadline) {
        const occupant = coordinator.current()
        if (occupant === null || !guardNames.has(occupant.name)) {
          return
        }
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
    },
  }

  const runWithPageLease = createPageLeaseRunner(options.pageCoordinator)
  const leaseForGuard = async <Result>(
    name: string,
    action: (signal: AbortSignal | undefined) => Promise<Result>,
  ): Promise<Result> => {
    if (stopped) {
      throw new Error('服务正在关闭，守护轮次不再启动。')
    }
    return await runWithPageLease(name, action)
  }
  const idleGuardProjects = await loadProjects(resolveProjectsDir(options.deps.configDir))
  const watched = idleGuardProjects.filter((project) => project.idleShutdown !== undefined)
  if (watched.length === 0) {
    options.logger.warn('daemon.idle-guard.skipped', {
      message: '没有任何项目声明 idleShutdown，闲置停机循环不启动。',
    })
  } else {
    void superviseDaemonLoop(
      'idle-guard',
      async () =>
        await runIdleGuardServiceLoop(options.deps, {
          intervalMinutes: DEFAULT_IDLE_GUARD_INTERVAL_MINUTES,
          withPageLease: async (action) => await leaseForGuard('idle-guard', action),
        }),
      options.logger,
      options.deps,
      () => stopped,
    )
  }

  if (resolvePlanGuardEnabled()) {
    // 启动期校验：缺阈值即失败，不在第一次读余额时才炸。
    options.deps.readBalanceWarnBelowYuan()
    void superviseDaemonLoop(
      'plan-guard',
      async () =>
        await runPlanGuardServiceLoop(options.deps, {
          intervalMinutes: DEFAULT_PLAN_GUARD_INTERVAL_MINUTES,
          withPageLease: async (action) => await leaseForGuard('plan-guard', action),
        }),
      options.logger,
      options.deps,
      () => stopped,
    )
  } else {
    options.logger.info('daemon.plan-guard.disabled', {
      message: 'plan-guard 未启用。设置 DEPLOYDECK_PLAN_GUARD_ENABLED=1 才会启动。',
    })
  }

  return handle
}

/**
 * 一次失败后该等多久。
 *
 * 判据：`CONSOLE_ACCESS_BLOCKED` 不是普通失败。它要求等人许可或等窗口滑出，
 * 按 60 秒重试只会继续撞硬停线。登录失效等一小时；其余按普通失败重试。
 */
export function computeRetryDelayMs(error: unknown, nowMs: number): number {
  if (isDeploydeckErrorWithCode(error, 'LOGIN_REQUIRED')) {
    return LOGIN_RETRY_DELAY_MS
  }
  if (isDeploydeckErrorWithCode(error, 'CONSOLE_ACCESS_BLOCKED')) {
    const retryAtMs = readRetryAtMs(error)
    if (retryAtMs === null) {
      return ACCESS_BLOCKED_RECHECK_MS
    }
    return Math.max(ACCESS_BLOCKED_MIN_RECHECK_MS, retryAtMs - nowMs)
  }
  return RETRY_DELAY_MS
}

function readRetryAtMs(error: ConsoleAccessBlockedError): number | null {
  if (typeof error.retryAt !== 'string') {
    return null
  }
  // 这里在错误处理路径上，不能再抛错。解析失败按“没有恢复时刻”处理。
  const parsed = Date.parse(error.retryAt)
  return Number.isFinite(parsed) ? parsed : null
}

export async function superviseDaemonLoop(
  name: string,
  run: () => Promise<void>,
  logger: Logger,
  deps: Pick<AppDependencies, 'clock'>,
  stopped: () => boolean,
): Promise<void> {
  for (;;) {
    if (stopped()) {
      return
    }
    try {
      await run()
      logger.warn('daemon.returned', { name, message: '常驻循环意外返回，准备重启。' })
    } catch (error: unknown) {
      logger.error('daemon.failed', {
        name,
        error: error instanceof Error ? `${error.name}：${error.message}` : String(error),
      })
      const delay = computeRetryDelayMs(error, deps.clock.now())
      logger.warn('daemon.backoff', {
        name,
        delayMs: delay,
        reason: isDeploydeckErrorWithCode(error, 'CONSOLE_ACCESS_BLOCKED')
          ? 'console-access-blocked'
          : 'retry',
      })
      if (stopped()) {
        return
      }
      await deps.clock.sleep(delay)
      continue
    }
    if (stopped()) {
      return
    }
    await deps.clock.sleep(RETRY_DELAY_MS)
  }
}
