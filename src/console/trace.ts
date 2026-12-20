import { appendFile, mkdir, rename, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { BrowserContext } from 'playwright'
import type { Logger } from '../logging/logger.js'
import type { Clock } from '../util/clock.js'
import { systemClock } from '../util/clock.js'
import { createId } from '../util/id.js'
import { beijingIso } from '../util/time.js'
import {
  checkAndWarnTraceStorage,
  TRACE_INDEX_FILE_NAME,
  TRACES_DIRECTORY_NAME,
  type TraceStorageCheckOptions,
} from './trace-storage.js'
import { ConfigError } from '../errors.js'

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
export const CONSOLE_TRACE_DIRECTORY_NAME = TRACES_DIRECTORY_NAME
/** 录制清单文件名。一行一次录制，只追加。 */
export const CONSOLE_TRACE_INDEX_NAME = TRACE_INDEX_FILE_NAME

/** 结束录制等待上限，毫秒。超时按录制失败记，不阻塞动作收尾。 */
const TRACE_STOP_TIMEOUT_MS = 15_000
/** 启动录制等待上限，毫秒。浏览器无响应时不能拖住原动作。 */
const TRACE_START_TIMEOUT_MS = 15_000

/** trace 操作超时错误。用于区分超时与其他失败，决定是否延迟释放浏览器级锁。 */
class TraceTimeoutError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TraceTimeoutError'
  }
}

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
  /** 相对证据目录的 zip 路径，例如 `traces/trace-...zip` 或部署目录的 `traces/raw/...zip`；落盘失败时为 null。 */
  readonly traceFile: string | null
  readonly traceError: string | null
  readonly actionStatus: 'succeeded' | 'failed' | 'unknown'
  /** zip 字节数；未落盘时为 null。 */
  readonly sizeBytes: number | null
}

export interface ConsoleTracerOptions {
  readonly enabled: boolean
  /** 证据目录（动作目录、部署目录或 run 目录）。trace 落 `<logDir>/traces/`。 */
  readonly logDir: string
  readonly contextProvider: () => Promise<BrowserContext>
  /** 同浏览器上的录制互斥键，通常是浏览器 CDP WebSocket 地址。 */
  readonly lockKey?: string
  readonly logger?: Logger
  readonly clock?: Clock
  readonly randomSuffix?: () => string
  /** 结束录制等待上限，毫秒。缺省 15 秒；测试注入短超时。 */
  readonly stopTimeoutMs?: number
  /** 启动录制等待上限，毫秒。缺省 15 秒；测试注入短超时。 */
  readonly startTimeoutMs?: number
  /**
   * zip 在 `traces/` 下的子目录名，例如部署目录归档用 `raw`。
   * 缺省直接落 `traces/<file>.zip`（状态目录兜底布局）。
   */
  readonly rawSubdirectory?: string
  /** trace 磁盘占用超阈值检查（只提示，不自动删除）。 */
  readonly storageCheck?: TraceStorageCheckOptions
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
  private readonly rawSubdirectory: string | undefined
  private readonly stopTimeoutMs: number
  private readonly startTimeoutMs: number
  private recording: Recording | undefined
  private startFailure: StartFailure | undefined
  private heldLock: { readonly key: string; readonly traceId: string } | undefined
  private pendingFailure: string | undefined

  constructor(options: ConsoleTracerOptions) {
    this.options = options
    this.clock = options.clock ?? systemClock
    this.traceDirectory = join(options.logDir, CONSOLE_TRACE_DIRECTORY_NAME)
    const raw = options.rawSubdirectory?.replace(/^\/+|\/+$/g, '')
    if (raw !== undefined && raw.length > 0 && !/^[A-Za-z0-9_-]+$/.test(raw)) {
      throw new ConfigError(
        `trace rawSubdirectory 只允许单段字母数字/连字符，当前值：${options.rawSubdirectory ?? ''}`,
      )
    }
    this.rawSubdirectory = raw !== undefined && raw.length > 0 ? raw : undefined
    this.stopTimeoutMs = options.stopTimeoutMs ?? TRACE_STOP_TIMEOUT_MS
    this.startTimeoutMs = options.startTimeoutMs ?? TRACE_START_TIMEOUT_MS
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
    let id = `trace-${String(startedAtMs)}`
    try {
      id = createId('trace', {
        now: () => now,
        ...(this.options.randomSuffix === undefined
          ? {}
          : { randomSuffix: this.options.randomSuffix }),
      })
    } catch (error: unknown) {
      this.startFailure = {
        id,
        label,
        startedAtMs,
        startedAt: beijingIso(now),
        error: `生成录制 id 失败：${describeError(error)}`,
      }
      return
    }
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

    const fileName = `${id}${slugSuffix(label)}.zip`
    const outputDirectory =
      this.rawSubdirectory === undefined
        ? this.traceDirectory
        : join(this.traceDirectory, this.rawSubdirectory)
    const relativeFile =
      this.rawSubdirectory === undefined
        ? `${CONSOLE_TRACE_DIRECTORY_NAME}/${fileName}`
        : `${CONSOLE_TRACE_DIRECTORY_NAME}/${this.rawSubdirectory}/${fileName}`
    let context: BrowserContext
    try {
      await mkdir(outputDirectory, { recursive: true })
      context = await withTimeout(
        this.options.contextProvider(),
        this.startTimeoutMs,
        `启动录制超时（${String(this.startTimeoutMs)}ms）`,
      )
    } catch (error: unknown) {
      this.releaseLock()
      this.startFailure = {
        ...base,
        error: `录制启动失败：${describeError(error)}`,
      }
      return
    }
    const tracing = context.tracing
    const startPromise = tracing.start({
      screenshots: true,
      snapshots: true,
      sources: true,
      title: `deploydeck ${label}`,
    })
    try {
      await withTimeout(
        startPromise,
        this.startTimeoutMs,
        `启动录制超时（${String(this.startTimeoutMs)}ms）`,
      )
    } catch (error: unknown) {
      if (error instanceof TraceTimeoutError) {
        // 迟到的 start 成功不能把 trace 留在上下文上；等它结束后清理并释放锁。
        const cleanup = async (): Promise<void> => {
          try {
            await withTimeout(
              tracing.stop().catch(() => undefined),
              Math.min(2_000, this.startTimeoutMs),
              '清理录制状态超时',
            )
          } catch {
            // 清理超时只影响锁的持有时间，不覆盖启动失败本身。
          } finally {
            this.releaseLock()
          }
        }
        void startPromise.then(cleanup, cleanup)
      } else {
        this.releaseLock()
      }
      this.startFailure = {
        ...base,
        error: `录制启动失败：${describeError(error)}`,
      }
      return
    }
    this.recording = {
      ...base,
      tracing,
      fileName,
      relativeFile,
      absoluteFile: join(outputDirectory, fileName),
      temporaryFile: join(outputDirectory, `.${fileName}.tmp`),
      traceDirectory: this.traceDirectory,
    }
  }

  async finish(outcome?: ConsoleTraceOutcome): Promise<ConsoleTraceArtifact | undefined> {
    try {
      return await this.finishInternal(outcome)
    } catch (error: unknown) {
      // finish 在动作的 finally 里调用：任何意外都不能抛出去覆盖原动作结果/错误。
      this.recording = undefined
      this.startFailure = undefined
      this.pendingFailure = undefined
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
      const mergedError = mergeFailure(pendingFailure, startFailure.error)
      const artifact: ConsoleTraceArtifact = {
        id: startFailure.id,
        label: startFailure.label,
        traceStatus: 'failed',
        traceFile: null,
        traceError: mergedError,
        actionStatus: actionStatusOf(outcome),
        sizeBytes: null,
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
        sizeBytes: artifact.sizeBytes,
      })
      this.options.logger?.error('console.trace.failed', {
        traceId: startFailure.id,
        label: startFailure.label,
        logDir: this.options.logDir,
        error: mergedError,
      })
      await this.checkStorage()
      return artifact
    }

    if (recording === undefined) {
      return undefined
    }

    let traceError: string | undefined = pendingFailure
    let traceFile: string | null = null
    let sizeBytes: number | null = null
    let deferredLockRelease = false
    const stopPromise = recording.tracing.stop({ path: recording.temporaryFile })
    try {
      await withTimeout(
        stopPromise,
        this.stopTimeoutMs,
        `结束录制超时（${String(this.stopTimeoutMs)}ms）`,
      )
      await rename(recording.temporaryFile, recording.absoluteFile)
      traceFile = recording.relativeFile
      try {
        sizeBytes = (await stat(recording.absoluteFile)).size
      } catch {
        // 文件已 rename 到目标位置但读取大小失败：路径仍可用，大小记 null。
        sizeBytes = null
      }
    } catch (error: unknown) {
      traceError = mergeFailure(traceError, `录制落盘失败：${describeError(error)}`)
      if (error instanceof TraceTimeoutError) {
        // 超时后底层 stop 可能仍在运行：不并发再次 stop，也不立即释放浏览器级锁。
        // 等第一次 stop 真正结束后清理临时文件并释放锁，避免下一次录制与残留 stop 打架。
        deferredLockRelease = true
        const cleanup = async (): Promise<void> => {
          await rm(recording.temporaryFile, { force: true }).catch(() => undefined)
          await rm(recording.absoluteFile, { force: true }).catch(() => undefined)
          this.releaseLock()
        }
        void stopPromise.then(cleanup, cleanup)
      } else {
        await rm(recording.temporaryFile, { force: true }).catch(() => undefined)
        await rm(recording.absoluteFile, { force: true }).catch(() => undefined)
        // 第一次 stop 已结束（失败）；串行做一次清理 stop，避免录制状态卡在「已开始」。
        await withTimeout(
          recording.tracing.stop().catch(() => undefined),
          Math.min(2_000, this.stopTimeoutMs),
          '清理录制状态超时',
        ).catch(() => undefined)
      }
    } finally {
      if (!deferredLockRelease) {
        this.releaseLock()
      }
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
      sizeBytes,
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
      sizeBytes: artifact.sizeBytes,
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
        sizeBytes,
        actionStatus,
      })
    }
    await this.checkStorage()
    return artifact
  }

  /** 落盘后检查 trace 目录占用；超阈值打 warning，只提示不删除。 */
  private async checkStorage(): Promise<void> {
    const storage = this.options.storageCheck
    if (storage === undefined) {
      return
    }
    try {
      await checkAndWarnTraceStorage({
        ...storage,
        ...(this.options.logger === undefined ? {} : { logger: this.options.logger }),
      })
    } catch (error: unknown) {
      this.options.logger?.error('console.trace.storage_check_failed', {
        logDir: this.options.logDir,
        error: describeError(error),
      })
    }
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
    readonly sizeBytes: number | null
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
          reject(new TraceTimeoutError(message))
        }, timeoutMs)
      }),
    ])
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer)
    }
  }
}
