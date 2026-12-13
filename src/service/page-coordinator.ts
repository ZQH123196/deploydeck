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
