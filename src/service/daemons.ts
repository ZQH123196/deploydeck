import { loadProjects } from '../config/project-loader.js'
import { resolvePlanGuardEnabled, resolveProjectsDir } from '../config/paths.js'
import type { CliDependencies } from '../cli/dependencies.js'
import {
  DEFAULT_IDLE_GUARD_INTERVAL_MINUTES,
  runIdleGuardCommand,
} from '../cli/commands/idle-guard.js'
import {
  DEFAULT_PLAN_GUARD_INTERVAL_MINUTES,
  runPlanGuardCommand,
} from '../cli/commands/plan-guard.js'
import { ConsoleAccessBlockedError, isDeploydeckErrorWithCode } from '../errors.js'
import type { Logger } from '../logging/logger.js'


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
  readonly deps: CliDependencies
  readonly logger: Logger
}

export interface DaemonHandle {
  /** 停止接收新的循环重试。已进入的循环随进程退出一起结束。 */
  stop(): void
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

let started = false

export async function startDaemonLoops(options: DaemonOptions): Promise<DaemonHandle> {
  if (started) {
    throw new Error('守护循环已经装配过：同一进程只允许一份。')
  }
  started = true

  let stopped = false
  const handle: DaemonHandle = {
    stop: () => {
      stopped = true
    },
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
        await runIdleGuardCommand(
          { deps: options.deps, json: false },
          { once: false, intervalMinutes: DEFAULT_IDLE_GUARD_INTERVAL_MINUTES },
        ),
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
        await runPlanGuardCommand(
          { deps: options.deps, json: false },
          { once: false, intervalMinutes: DEFAULT_PLAN_GUARD_INTERVAL_MINUTES },
        ),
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
  deps: Pick<CliDependencies, 'clock'>,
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
