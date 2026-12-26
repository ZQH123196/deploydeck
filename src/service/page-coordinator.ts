import { CommandAbortedError, ConsolePageBusyError } from '../errors.js'

/**
 * 控制台页面的占用协调器。
 *
 * 判据（ADR-0005）：
 * - 服务只持有一个控制台页面，同一时刻只允许一条命令或一次执行驱动它。
 * - 页面被占时新命令立即失败，不排队。错误里带占用者与已运行时长。
 * - 每条命令有层超时：命令 5 分钟，执行 35 分钟。到点中止并释放页面。
 * - `kill` 只中止当前占用者，不关闭页面：页面归服务所有。
 *
 * 协调器不碰浏览器，只记占用者、发中止信号。中止经 `AbortSignal` 传到通道的动作边界。
 */

export interface PageOccupant {
  /** 占用者名称，例如 `status` 或 `run-deploy`。 */
  readonly name: string
  /** 开始占用的时刻，毫秒时间戳。 */
  readonly startedAtMs: number
}

/** 一次占用的句柄。`release` 必须且只能调一次。 */
export interface PageLease {
  readonly signal: AbortSignal
  /** 没有中止时返回 null。 */
  abortReason(): 'timeout' | 'killed' | null
  release(): void
}

export interface PageCoordinator {
  /**
   * 取页。页面已被占即抛 `ConsolePageBusyError`。
   *
   * `timeoutMs` 是这次占用的上限，到点自动中止。
   */
  acquire(name: string, timeoutMs: number): PageLease
  /** 中止当前占用者。没有占用者时返回 null。 */
  kill(): PageOccupant | null
  /** 当前占用者。没有时返回 null。 */
  current(): PageOccupant | null
}

export interface PageCoordinatorOptions {
  /** 注入的时钟，毫秒。测试用。 */
  readonly now?: () => number
}

/** 已运行时长的中文说法。错误消息要人一眼看懂等了多久。 */
export function formatRunningFor(milliseconds: number): string {
  const totalSeconds = Math.max(0, Math.floor(milliseconds / 1000))
  if (totalSeconds < 60) {
    return `${String(totalSeconds)} 秒`
  }
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return `${String(minutes)} 分 ${String(seconds)} 秒`
}

interface Holder {
  readonly name: string
  readonly startedAtMs: number
  readonly controller: AbortController
  reason: 'timeout' | 'killed' | null
}

/** 瞬时页面占用（如 idle-guard 巡检）默认有限退避重试次数与间隔（毫秒）。 */
export const DEFAULT_PAGE_BUSY_MAX_RETRIES = 3
export const DEFAULT_PAGE_BUSY_BACKOFF_MS: readonly number[] = [2_000, 3_000, 4_000]

export interface PageLeaseRetryOptions {
  /** 遇到 CONSOLE_PAGE_BUSY 时最多额外重试次数（0 表示不重试）。默认 3。 */
  readonly maxRetries?: number
  /** 每次重试前的退避毫秒数序列；超出长度沿用最后一项。默认 [2000, 3000, 4000]。 */
  readonly backoffMs?: readonly number[]
  /** 等待实现；单测可注入无延迟假等待。默认使用 setTimeout。 */
  readonly sleep?: (milliseconds: number) => Promise<void>
  /** 每次即将退避重试前的观察回调（用于日志记录或单测断言）。 */
  readonly onRetry?: (info: {
    readonly attempt: number
    readonly maxRetries: number
    readonly delayMs: number
    readonly occupant: string
    readonly runningFor: string
  }) => void
}

async function defaultSleep(milliseconds: number): Promise<void> {
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, milliseconds)
    timer.unref()
  })
}

/**
 * 获取页面租约，并对瞬时 CONSOLE_PAGE_BUSY（如 idle-guard 短暂巡检）做有限次退避重试。
 *
 * 判据：
 * - 不无限等待、不中止/不杀当前占用者（绝不调用 `coordinator.kill()`）；
 * - 退避耗尽仍被占用时 Fail Fast，抛 `ConsolePageBusyError` 并标明已重试次数；
 * - 非 `ConsolePageBusyError` 异常直接透传，不重试。
 */
export async function acquirePageLeaseWithRetry(
  coordinator: PageCoordinator,
  name: string,
  timeoutMs: number,
  options: PageLeaseRetryOptions = {},
): Promise<PageLease> {
  const maxRetries = options.maxRetries ?? DEFAULT_PAGE_BUSY_MAX_RETRIES
  if (!Number.isInteger(maxRetries) || maxRetries < 0) {
    throw new RangeError(`maxRetries 必须是非负整数，当前值：${String(maxRetries)}。`)
  }
  const backoffMs = options.backoffMs ?? DEFAULT_PAGE_BUSY_BACKOFF_MS
  if (
    maxRetries > 0 &&
    (backoffMs.length === 0 || backoffMs.some((delay) => !Number.isFinite(delay) || delay <= 0))
  ) {
    throw new RangeError('backoffMs 必须是非空的正数数组。')
  }
  const sleep = options.sleep ?? defaultSleep

  for (let attempt = 0; ; attempt += 1) {
    try {
      return coordinator.acquire(name, timeoutMs)
    } catch (error: unknown) {
      if (!(error instanceof ConsolePageBusyError)) {
        throw error
      }
      if (attempt >= maxRetries) {
        if (attempt === 0) {
          throw error
        }
        throw new ConsolePageBusyError(error.occupant, error.runningFor, {
          retriesExhausted: attempt,
        })
      }
      const delayMs = backoffMs[Math.min(attempt, backoffMs.length - 1)]!
      options.onRetry?.({
        attempt: attempt + 1,
        maxRetries,
        delayMs,
        occupant: error.occupant,
        runningFor: error.runningFor,
      })
      await sleep(delayMs)
    }
  }
}

export function createPageCoordinator(
  options: PageCoordinatorOptions = {},
): PageCoordinator {
  const now = options.now ?? Date.now
  let holder: Holder | null = null

  const occupantOf = (current: Holder): PageOccupant => ({
    name: current.name,
    startedAtMs: current.startedAtMs,
  })

  return {
    acquire(name: string, timeoutMs: number): PageLease {
      if (holder !== null) {
        const runningFor = formatRunningFor(now() - holder.startedAtMs)
        throw new ConsolePageBusyError(holder.name, runningFor)
      }

      const startedAtMs = now()
      const controller = new AbortController()
      const current: Holder = {
        name,
        startedAtMs,
        controller,
        reason: null,
      }
      const timer = setTimeout(() => {
        current.reason = 'timeout'
        controller.abort(
          new CommandAbortedError(
            'timeout',
            `${name} 已运行 ${formatRunningFor(now() - startedAtMs)}，超过上限 ` +
              `${formatRunningFor(timeoutMs)}。`,
          ),
        )
      }, timeoutMs)
      // 定时器不能让进程吊住：服务要能随时退出。
      timer.unref()
      holder = current

      return {
        signal: controller.signal,
        abortReason: () => current.reason,
        release: () => {
          clearTimeout(timer)
          if (holder === current) {
            holder = null
          }
        },
      }
    },

    kill(): PageOccupant | null {
      if (holder === null) {
        return null
      }
      const current = holder
      current.reason = 'killed'
      current.controller.abort(
        new CommandAbortedError(
          'killed',
          `${current.name} 已运行 ${formatRunningFor(now() - current.startedAtMs)}。`,
        ),
      )
      return occupantOf(current)
    },

    current(): PageOccupant | null {
      return holder === null ? null : occupantOf(holder)
    },
  }
}
