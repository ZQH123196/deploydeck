import { appendFile, mkdir, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { BrowserContext } from 'playwright'
import type { Logger } from '../logging/logger.js'
import type { Clock } from '../util/clock.js'
import { systemClock } from '../util/clock.js'
import { createId } from '../util/id.js'
import { beijingIso } from '../util/time.js'

/**
 * 控制台动作的 Playwright trace 录制。
 *
 * 选型与边界见 ADR-0010：
 * - trace 录在现有 CDP 连接的浏览器上下文上，不新开浏览器、不调用 `Page.bringToFront`。
 * - `screenshots` 走 Playwright 自己的 screencast，最小化窗口下也能出帧；
 *   `snapshots` 录 DOM 快照，`sources` 带源码位置。网络、控制台与 Evaluate 参数由 Playwright 自动记录。
 * - 我们的点击/输入走原始 CDP 事件，Playwright 不会把它们记成动作；
 *   因此在通道外层用 `tracing.group` 标出 `deploydeck click <selector>` 这类逻辑动作。
 * - 录制是调试辅助，不是业务动作本身：录制启动、标记或落盘失败时写 manifest 并打 error 日志，
 *   不改变原动作的返回值与错误。原动作抛错时始终原样抛出，录制清理失败不会覆盖它。
 */

/** trace 落点目录名。相对证据目录（动作目录或 run 目录）。 */
export const CONSOLE_TRACE_DIRECTORY_NAME = 'traces'
/** 录制清单文件名。一行一次录制，只追加。 */
export const CONSOLE_TRACE_INDEX_NAME = 'index.jsonl'

/** 结束录制等待上限，毫秒。超时按录制失败记，不阻塞动作收尾。 */
const TRACE_STOP_TIMEOUT_MS = 15_000

/** 同一浏览器上同一时刻只允许一条录制。值是占用者的 trace id。 */
const activeTraceLocks = new Map<string, string>()

export interface ConsoleTraceOutcome {
  readonly failed: boolean
  readonly error?: unknown
}

export interface ConsoleTraceArtifact {
  readonly id: string
  readonly label: string
  readonly traceStatus: 'ok' | 'failed'
  /** 相对证据目录的 zip 路径，例如 `traces/trace-...zip`；落盘失败时为 null。 */
  readonly traceFile: string | null
  readonly traceError: string | null
  readonly actionStatus: 'succeeded' | 'failed' | 'unknown'
}

export interface ConsoleTracerOptions {
  readonly enabled: boolean
  /** 证据目录（动作目录或 run 目录）。trace 落 `<logDir>/traces/`。 */
  readonly logDir: string
  readonly contextProvider: () => Promise<BrowserContext>
  /** 同浏览器上的录制互斥键，通常是浏览器 CDP WebSocket 地址。 */
  readonly lockKey?: string
  readonly logger?: Logger
  readonly clock?: Clock
  readonly randomSuffix?: () => string
}

export interface ConsoleTracer {
  readonly enabled: boolean
  readonly active: boolean
  /** 开始一次录制。失败不抛：记下失败原因，由 finish 写 manifest 并打日志。 */
  begin(label: string): Promise<void>
  /** 结束录制并落盘。失败不抛，原动作错误由调用方保留。 */
  finish(outcome?: ConsoleTraceOutcome): Promise<ConsoleTraceArtifact | undefined>
  /** 录一段完整动作：未在录制时开始并结束一次录制，已在录制时并入当前 trace 的一个分组。 */
  run<Result>(label: string, work: () => Promise<Result>): Promise<Result>
  /** 在录制中添加逻辑动作分组。未录制时直接执行。 */
  group<Result>(name: string, work: () => Promise<Result>): Promise<Result>
}

interface Recording {
  readonly id: string
  readonly label: string
  readonly startedAtMs: number
  readonly startedAt: string
  readonly tracing: BrowserContext['tracing']
  readonly fileName: string
  readonly relativeFile: string
  readonly absoluteFile: string
  readonly temporaryFile: string
  readonly traceDirectory: string
}

interface StartFailure {
  readonly id: string
  readonly label: string
  readonly startedAtMs: number
  readonly startedAt: string
  readonly error: string
}

class DisabledConsoleTracer implements ConsoleTracer {
  readonly enabled = false
  readonly active = false

  async begin(_label: string): Promise<void> {
    return undefined
  }

  async finish(_outcome?: ConsoleTraceOutcome): Promise<ConsoleTraceArtifact | undefined> {
    return undefined
  }

  async run<Result>(_label: string, work: () => Promise<Result>): Promise<Result> {
    return await work()
  }

  async group<Result>(_name: string, work: () => Promise<Result>): Promise<Result> {
    return await work()
  }
}

class RecordingConsoleTracer implements ConsoleTracer {
  readonly enabled = true
  private readonly options: ConsoleTracerOptions
  private readonly clock: Clock
  private readonly traceDirectory: string
  private recording: Recording | undefined
  private startFailure: StartFailure | undefined
  private heldLock: { readonly key: string; readonly traceId: string } | undefined
  private pendingFailure: string | undefined

  constructor(options: ConsoleTracerOptions) {
    this.options = options
    this.clock = options.clock ?? systemClock
    this.traceDirectory = join(options.logDir, CONSOLE_TRACE_DIRECTORY_NAME)
  }

  get active(): boolean {
    return this.recording !== undefined
  }

  async begin(label: string): Promise<void> {
    if (this.recording !== undefined || this.startFailure !== undefined) {
      this.noteFailure(`录制已在进行中，忽略重复开始：${label}`)
      return
    }
    const startedAtMs = this.clock.now()
    const now = new Date(startedAtMs)
    const id = createId('trace', {
      now: () => now,
      ...(this.options.randomSuffix === undefined ? {} : { randomSuffix: this.options.randomSuffix }),
    })
    const base = { id, label, startedAtMs, startedAt: beijingIso(now) }

    const lockKey = this.options.lockKey
    if (lockKey !== undefined && activeTraceLocks.has(lockKey)) {
      this.startFailure = {
        ...base,
        error: `同一浏览器上已有录制在进行中（占用者 ${activeTraceLocks.get(lockKey) ?? '未知'}），本次不录制。`,
      }
      return
    }
    // 先占位再 await，避免两个并发 begin 同时通过检查。
    if (lockKey !== undefined) {
      activeTraceLocks.set(lockKey, id)
      this.heldLock = { key: lockKey, traceId: id }
    }

    try {
      await mkdir(this.traceDirectory, { recursive: true })
      const context = await this.options.contextProvider()
      const tracing = context.tracing
      await tracing.start({
        screenshots: true,
        snapshots: true,
        sources: true,
        title: `deploydeck ${label}`,
      })
      const fileName = `${id}${slugSuffix(label)}.zip`
      this.recording = {
        ...base,
        tracing,
        fileName,
        relativeFile: `${CONSOLE_TRACE_DIRECTORY_NAME}/${fileName}`,
        absoluteFile: join(this.traceDirectory, fileName),
        temporaryFile: join(this.traceDirectory, `.${fileName}.tmp`),
        traceDirectory: this.traceDirectory,
      }
    } catch (error: unknown) {
      this.releaseLock()
      this.startFailure = {
        ...base,
        error: `录制启动失败：${describeError(error)}`,
      }
    }
  }

  async finish(outcome?: ConsoleTraceOutcome): Promise<ConsoleTraceArtifact | undefined> {
    try {
      return await this.finishInternal(outcome)
    } catch (error: unknown) {
      // finish 在动作的 finally 里调用：任何意外都不能抛出去覆盖原动作结果/错误。
      this.recording = undefined
      this.startFailure = undefined
      this.releaseLock()
      this.options.logger?.error('console.trace.failed', {
        label: 'unknown',
        logDir: this.options.logDir,
        error: `录制收尾异常：${describeError(error)}`,
      })
      return undefined
    }
  }

  private async finishInternal(outcome?: ConsoleTraceOutcome): Promise<ConsoleTraceArtifact | undefined> {
    const recording = this.recording
    const startFailure = this.startFailure
    if (recording === undefined && startFailure === undefined) {
      return undefined
    }
    this.recording = undefined
    this.startFailure = undefined
    const pendingFailure = this.pendingFailure
    this.pendingFailure = undefined

    if (recording === undefined && startFailure !== undefined) {
      const artifact: ConsoleTraceArtifact = {
        id: startFailure.id,
        label: startFailure.label,
        traceStatus: 'failed',
        traceFile: null,
        traceError: startFailure.error,
        actionStatus: actionStatusOf(outcome),
      }
      await this.writeIndex({
        id: startFailure.id,
        label: startFailure.label,
        startedAt: startFailure.startedAt,
        finishedAt: beijingIso(new Date(this.clock.now())),
        durationMs: Math.max(0, this.clock.now() - startFailure.startedAtMs),
        actionStatus: artifact.actionStatus,
        traceStatus: artifact.traceStatus,
        traceFile: artifact.traceFile,
        traceError: artifact.traceError,
      })
      this.options.logger?.error('console.trace.failed', {
        traceId: startFailure.id,
        label: startFailure.label,
        logDir: this.options.logDir,
        error: startFailure.error,
      })
      return artifact
    }

    if (recording === undefined) {
      return undefined
    }

    let traceError: string | undefined = pendingFailure
    let traceFile: string | null = null
    try {
      await withTimeout(
        recording.tracing.stop({ path: recording.temporaryFile }),
        TRACE_STOP_TIMEOUT_MS,
        `结束录制超时（${String(TRACE_STOP_TIMEOUT_MS)}ms）`,
      )
      await rename(recording.temporaryFile, recording.absoluteFile)
      traceFile = recording.relativeFile
    } catch (error: unknown) {
      traceError = mergeFailure(traceError, `录制落盘失败：${describeError(error)}`)
      await rm(recording.temporaryFile, { force: true }).catch(() => undefined)
      await rm(recording.absoluteFile, { force: true }).catch(() => undefined)
      // 尽力停掉上下文上的 trace，避免把下一次录制卡在「已开始」状态。
      // 不等待太久：收尾不能拖住动作。
      await withTimeout(
        recording.tracing.stop().catch(() => undefined),
        2_000,
        '清理录制状态超时',
      ).catch(() => undefined)
    } finally {
      this.releaseLock()
    }

    const finishedAtMs = this.clock.now()
    const actionStatus = actionStatusOf(outcome)
    const artifact: ConsoleTraceArtifact = {
      id: recording.id,
      label: recording.label,
      traceStatus: traceError === undefined ? 'ok' : 'failed',
      traceFile,
      traceError: traceError ?? null,
      actionStatus,
    }
    await this.writeIndex({
      id: recording.id,
      label: recording.label,
      startedAt: recording.startedAt,
      finishedAt: beijingIso(new Date(finishedAtMs)),
      durationMs: Math.max(0, finishedAtMs - recording.startedAtMs),
      actionStatus,
      traceStatus: artifact.traceStatus,
      traceFile: artifact.traceFile,
      traceError: artifact.traceError,
    })
    if (traceError !== undefined) {
      this.options.logger?.error('console.trace.failed', {
        traceId: recording.id,
        label: recording.label,
        logDir: this.options.logDir,
        error: traceError,
        actionStatus,
      })
    } else {
      this.options.logger?.info('console.trace.saved', {
        traceId: recording.id,
        label: recording.label,
        traceFile,
        actionStatus,
      })
    }
    return artifact
  }

  async run<Result>(label: string, work: () => Promise<Result>): Promise<Result> {
    if (this.recording !== undefined || this.startFailure !== undefined) {
      return await this.group(label, work)
    }
    await this.begin(label)
    let result!: Result
    let failed = false
    let actionError: unknown
    try {
      result = await work()
    } catch (error: unknown) {
      failed = true
      actionError = error
    }
    await this.finish(failed ? { failed: true, error: actionError } : { failed: false })
    if (failed) {
      throw actionError
    }
    return result
  }

  async group<Result>(name: string, work: () => Promise<Result>): Promise<Result> {
    const recording = this.recording
    if (recording === undefined) {
      return await work()
    }
    let groupStarted = false
    try {
      await recording.tracing.group(name)
      groupStarted = true
    } catch (error: unknown) {
      this.noteFailure(`添加录制分组「${name}」失败：${describeError(error)}`)
      return await work()
    }
    let result!: Result
    let failed = false
    let workError: unknown
    try {
      result = await work()
    } catch (error: unknown) {
      failed = true
      workError = error
    }
    if (groupStarted) {
      try {
        await recording.tracing.groupEnd()
      } catch (error: unknown) {
        this.noteFailure(`结束录制分组「${name}」失败：${describeError(error)}`)
      }
    }
    if (failed) {
      throw workError
    }
    return result
  }

  /** 分组操作失败时先记内存；结束时并入 traceError 写 manifest。 */
  private noteFailure(message: string): void {
    this.pendingFailure = mergeFailure(this.pendingFailure, message)
    if (this.recording !== undefined) {
      this.options.logger?.error('console.trace.failed', {
        traceId: this.recording.id,
        label: this.recording.label,
        logDir: this.options.logDir,
        error: message,
      })
    } else {
      this.options.logger?.error('console.trace.failed', {
        label: 'unknown',
        logDir: this.options.logDir,
        error: message,
      })
    }
  }

  private releaseLock(): void {
    const held = this.heldLock
    if (held === undefined) {
      return
    }
    this.heldLock = undefined
    if (activeTraceLocks.get(held.key) === held.traceId) {
      activeTraceLocks.delete(held.key)
    }
  }

  private async writeIndex(entry: {
    readonly id: string
    readonly label: string
    readonly startedAt: string
    readonly finishedAt: string
    readonly durationMs: number
    readonly actionStatus: 'succeeded' | 'failed' | 'unknown'
    readonly traceStatus: 'ok' | 'failed'
    readonly traceFile: string | null
    readonly traceError: string | null
  }): Promise<void> {
    try {
      await mkdir(this.traceDirectory, { recursive: true })
      await appendFile(
        join(this.traceDirectory, CONSOLE_TRACE_INDEX_NAME),
        `${JSON.stringify(entry)}\n`,
        'utf8',
      )
    } catch (error: unknown) {
      // manifest 写不进去时至少留下结构化错误日志，不静默丢录制失败。
      this.options.logger?.error('console.trace.index_failed', {
        traceId: entry.id,
        label: entry.label,
        logDir: this.options.logDir,
        error: describeError(error),
        traceStatus: entry.traceStatus,
        traceError: entry.traceError,
      })
    }
  }
}

/**
 * 创建 trace 录制器。关闭时返回零开销的空实现：不连浏览器、不写目录。
 */
export function createConsoleTracer(options: ConsoleTracerOptions): ConsoleTracer {
  if (!options.enabled) {
    return new DisabledConsoleTracer()
  }
  return new RecordingConsoleTracer(options)
}

/** 只用于测试：清空进程内录制互斥表。 */
export function resetConsoleTraceLocksForTest(): void {
  activeTraceLocks.clear()
}

function actionStatusOf(outcome: ConsoleTraceOutcome | undefined): 'succeeded' | 'failed' | 'unknown' {
  if (outcome === undefined) {
    return 'unknown'
  }
  return outcome.failed ? 'failed' : 'succeeded'
}

function mergeFailure(current: string | undefined, next: string): string {
  return current === undefined || current.length === 0 ? next : `${current}；${next}`
}

function slugSuffix(label: string): string {
  const slug = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  return slug.length === 0 ? '' : `-${slug}`
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function withTimeout<Result>(
  promise: Promise<Result>,
  timeoutMs: number,
  message: string,
): Promise<Result> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(message))
        }, timeoutMs)
      }),
    ])
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer)
    }
  }
}
