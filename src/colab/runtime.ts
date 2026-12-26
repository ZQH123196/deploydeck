import type { ColabConfig } from '../config/paths.js'
import {
  ColabAcquireConflictError,
  ColabAcquireExhaustedError,
  ColabLoginRequiredError,
  ColabTeardownEscalatedError,
  CommandAbortedError,
  ConfigError,
  DeploydeckError,
} from '../errors.js'
import type { Logger } from '../logging/logger.js'
import { systemClock, type Clock } from '../util/clock.js'
import { createId } from '../util/id.js'
import { beijingIso } from '../util/time.js'
import type { ColabCliPort, ColabSession, ColabUsage } from './cli.js'
import { isGpuAllowed, type ColabPageProbe, type ColabWebDriver } from './page.js'

/**
 * Colab 网页端防降级分卡与两重验证停机状态机。
 *
 * 判据（Item 139）：
 * - 单飞互斥：同一时刻只允许一个 acquire job；
 * - 未登录快速失败，不重试、不弹可见窗；
 * - 连上后立即对照权威 `colab sessions` 的真实硬件；命中静默降级（如 L4/T4/CPU）
 *   立即停机归零并按 retryDelayRangeSec 随机等待后重试；
 * - 停机房先停全部受管隧道与本地代理，再尝试网页断开删除，最后用权威
 *   `colab sessions` / `colab usage` 复核；凡仍有活跃 assignment 立即补发
 *   `colab stop --session <endpoint>`，超期仍非零抛 COLAB_TEARDOWN_ESCALATED。
 */

export const DEFAULT_COLAB_MAX_ATTEMPTS = 6
export const MAX_COLAB_MAX_ATTEMPTS = 12
export const DEFAULT_COLAB_RETRY_DELAY_RANGE_SEC: readonly [number, number] = [180, 300]
export const DEFAULT_COLAB_CONNECT_TIMEOUT_MS = 5 * 60_000
export const DEFAULT_COLAB_CONNECT_POLL_INTERVAL_MS = 3_000
export const DEFAULT_COLAB_TEARDOWN_VERIFY_ATTEMPTS = 10
export const DEFAULT_COLAB_TEARDOWN_VERIFY_INTERVAL_MS = 2_000

const DEFAULT_COLAB_CLOSE_WAIT_TIMEOUT_MS = 2_000
const CDP_PROBE_TIMEOUT_MS = 2_000

function defaultProbeCdp(debugBaseUrl: string): Promise<boolean> {
  return fetch(`${debugBaseUrl}/json/version`, {
    signal: AbortSignal.timeout(CDP_PROBE_TIMEOUT_MS),
  }).then(
    (response) => response.ok,
    () => false,
  )
}

async function waitForTasksAtMost(
  tasks: readonly Promise<void>[],
  timeoutMs: number,
): Promise<void> {
  if (tasks.length === 0) return
  let timer: NodeJS.Timeout | undefined
  try {
    await Promise.race([
      Promise.allSettled(tasks).then(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, Math.max(0, timeoutMs))
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export interface AcquireColabRuntimeInput {
  readonly preferredGpus: readonly string[]
  readonly allowedGpus: readonly string[]
  readonly highRam?: boolean
  readonly maxAttempts?: number
  readonly retryDelayRangeSec?: readonly [number, number]
}

export type ColabAcquireJobState =
  | 'pending'
  | 'running'
  | 'waiting'
  | 'succeeded'
  | 'failed'
  | 'cancelled'

export interface ColabAcquireJobView {
  readonly jobId: string
  readonly state: ColabAcquireJobState
  readonly startedAt: string
  readonly finishedAt: string | null
  readonly preferredGpus: readonly string[]
  readonly allowedGpus: readonly string[]
  readonly highRam: boolean
  readonly maxAttempts: number
  readonly attempts: number
  readonly retryDelayRangeSec: readonly [number, number]
  readonly nextRetryAt: string | null
  readonly selectedGpu: string | null
  readonly assignedGpu: string | null
  readonly session: string | null
  readonly cancelRequestedAt: string | null
  readonly error: { readonly code: string; readonly message: string } | null
  readonly links: { readonly self: string; readonly cancel: string }
}

export interface ColabStopResult {
  readonly verified: true
  readonly sessions: readonly ColabSession[]
  readonly usage: ColabUsage
  readonly webDisconnect: {
    readonly attempted: boolean
    readonly disconnected: boolean
    readonly reason: string | null
  }
  readonly fallbackStoppedEndpoints: readonly string[]
  readonly verifiedAt: string
}

export interface ColabRuntimeTunnelControl {
  stopAll(reason: string): Promise<void>
}

export interface ColabRuntimeManagerOptions {
  readonly config: ColabConfig
  readonly cli: ColabCliPort
  readonly createDriver: () => Promise<ColabWebDriver>
  readonly tunnelManager?: ColabRuntimeTunnelControl
  readonly clock?: Clock
  readonly logger?: Logger
  /** 随机源，返回 [0,1)。测试注入确定值。 */
  readonly random?: () => number
  readonly now?: () => number
  readonly jobIdGenerator?: () => string
  readonly connectTimeoutMs?: number
  readonly connectPollIntervalMs?: number
  readonly teardownVerifyAttempts?: number
  readonly teardownVerifyIntervalMs?: number
  /** CDP 连通探测；缺省对 `127.0.0.1:<cdpPort>/json/version` 发短超时探测。 */
  readonly probeCdp?: (debugBaseUrl: string) => Promise<boolean>
  /** close 等待活跃分卡任务收敛的上限，超时后已强制关闭驱动。 */
  readonly closeWaitTimeoutMs?: number
}

export interface ColabRuntimeManager {
  startAcquire(input: AcquireColabRuntimeInput): Promise<ColabAcquireJobView>
  getJob(jobId: string): Promise<ColabAcquireJobView | null>
  cancelJob(jobId: string): Promise<ColabAcquireJobView | null>
  stopRuntime(): Promise<ColabStopResult>
  close(): Promise<void>
}

interface InternalJob {
  readonly jobId: string
  readonly preferredGpus: readonly string[]
  readonly allowedGpus: readonly string[]
  readonly highRam: boolean
  readonly maxAttempts: number
  readonly retryDelayRangeSec: readonly [number, number]
  readonly startedAt: string
  readonly controller: AbortController
  state: ColabAcquireJobState
  finishedAt: string | null
  attempts: number
  nextRetryAt: string | null
  selectedGpu: string | null
  assignedGpu: string | null
  session: string | null
  cancelRequestedAt: string | null
  error: { readonly code: string; readonly message: string } | null
}

function abortError(signal: AbortSignal): unknown {
  return signal.reason ?? new CommandAbortedError('killed', 'Colab 分卡任务已被取消。')
}

async function sleepWithAbort(
  clock: Clock,
  milliseconds: number,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) {
    throw abortError(signal)
  }
  let removeAbort = (): void => undefined
  const abortPromise = new Promise<never>((_resolve, reject) => {
    const onAbort = (): void => {
      reject(abortError(signal))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    removeAbort = () => {
      signal.removeEventListener('abort', onAbort)
    }
  })
  try {
    await Promise.race([clock.sleep(milliseconds), abortPromise])
  } finally {
    removeAbort()
  }
}

function validateInput(input: AcquireColabRuntimeInput): void {
  if (!Array.isArray(input.preferredGpus) || input.preferredGpus.length === 0) {
    throw new ConfigError('preferredGpus 至少需要一个加速器名称。')
  }
  if (!Array.isArray(input.allowedGpus) || input.allowedGpus.length === 0) {
    throw new ConfigError('allowedGpus 至少需要一个加速器名称。')
  }
  if (input.maxAttempts !== undefined) {
    if (
      !Number.isInteger(input.maxAttempts) ||
      input.maxAttempts < 1 ||
      input.maxAttempts > MAX_COLAB_MAX_ATTEMPTS
    ) {
      throw new ConfigError(
        `maxAttempts 必须在 1-${String(MAX_COLAB_MAX_ATTEMPTS)} 之间，当前值：${String(input.maxAttempts)}`,
      )
    }
  }
  if (input.retryDelayRangeSec !== undefined) {
    const [min, max] = input.retryDelayRangeSec
    if (
      !Number.isInteger(min) ||
      !Number.isInteger(max) ||
      min < 0 ||
      max < 0 ||
      min > max
    ) {
      throw new ConfigError(
        `retryDelayRangeSec 必须是 [最小秒, 最大秒] 且最小不大于最大，当前值：${JSON.stringify(input.retryDelayRangeSec)}`,
      )
    }
  }
}

export function createColabRuntimeManager(
  options: ColabRuntimeManagerOptions,
): ColabRuntimeManager {
  const clock = options.clock ?? systemClock
  const nowMillis = options.now ?? (() => clock.now())
  const logger = options.logger
  const random = options.random ?? Math.random
  const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_COLAB_CONNECT_TIMEOUT_MS
  const connectPollIntervalMs =
    options.connectPollIntervalMs ?? DEFAULT_COLAB_CONNECT_POLL_INTERVAL_MS
  const teardownVerifyAttempts =
    options.teardownVerifyAttempts ?? DEFAULT_COLAB_TEARDOWN_VERIFY_ATTEMPTS
  const teardownVerifyIntervalMs =
    options.teardownVerifyIntervalMs ?? DEFAULT_COLAB_TEARDOWN_VERIFY_INTERVAL_MS
  const probeCdp = options.probeCdp ?? defaultProbeCdp
  const closeWaitTimeoutMs =
    options.closeWaitTimeoutMs ?? DEFAULT_COLAB_CLOSE_WAIT_TIMEOUT_MS
  const debugBaseUrl = `http://127.0.0.1:${String(options.config.cdpPort)}`
  const jobs = new Map<string, InternalJob>()
  const jobPromises = new Map<string, Promise<void>>()
  const activeDrivers = new Map<string, ColabWebDriver>()
  let activeJobId: string | null = null
  let idCounter = 0

  const nowIso = (): string => beijingIso(new Date(nowMillis()))
  const nextJobId = (): string => {
    if (options.jobIdGenerator !== undefined) {
      return options.jobIdGenerator()
    }
    idCounter += 1
    return createId('colab-acquire', {
      now: () => new Date(nowMillis()),
      randomSuffix: () => `${String(idCounter).padStart(4, '0')}`,
    })
  }

  const viewOf = (job: InternalJob): ColabAcquireJobView => ({
    jobId: job.jobId,
    state: job.state,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    preferredGpus: job.preferredGpus,
    allowedGpus: job.allowedGpus,
    highRam: job.highRam,
    maxAttempts: job.maxAttempts,
    attempts: job.attempts,
    retryDelayRangeSec: job.retryDelayRangeSec,
    nextRetryAt: job.nextRetryAt,
    selectedGpu: job.selectedGpu,
    assignedGpu: job.assignedGpu,
    session: job.session,
    cancelRequestedAt: job.cancelRequestedAt,
    error: job.error,
    links: {
      self: `/v1/colab/runtime/jobs/${encodeURIComponent(job.jobId)}`,
      cancel: `/v1/colab/runtime/jobs/${encodeURIComponent(job.jobId)}/cancel`,
    },
  })

  const randomDelayMs = (range: readonly [number, number]): number => {
    const [min, max] = range
    const offset = Math.floor(random() * (max - min + 1))
    return (min + offset) * 1000
  }

  async function queryState(): Promise<{
    readonly sessions: readonly ColabSession[]
    readonly usage: ColabUsage
  }> {
    const sessions = await options.cli.listSessions()
    const usage = await options.cli.getUsage()
    return { sessions, usage }
  }

  function isZeroBilling(sessions: readonly ColabSession[], usage: ColabUsage): boolean {
    return (
      sessions.length === 0 && usage.usageRatePerHr === 0 && usage.activeAssignments === 0
    )
  }

  async function closeDriverForJob(jobId: string, driver: ColabWebDriver): Promise<void> {
    if (activeDrivers.get(jobId) !== driver) {
      return
    }
    activeDrivers.delete(jobId)
    await driver.close().catch(() => undefined)
  }

  async function performTeardown(
    providedDriver?: ColabWebDriver,
  ): Promise<ColabStopResult> {
    await options.tunnelManager?.stopAll('runtime_stop')
    let webDisconnect = {
      attempted: false,
      disconnected: false,
      reason: 'no_driver' as string | null,
    }
    let driver = providedDriver
    let ownsDriver = false
    if (driver === undefined) {
      const cdpReachable = await probeCdp(debugBaseUrl)
      if (!cdpReachable) {
        webDisconnect = {
          attempted: false,
          disconnected: false,
          reason: 'cdp_unreachable',
        }
      } else {
        try {
          driver = await options.createDriver()
          ownsDriver = true
        } catch (error: unknown) {
          webDisconnect = {
            attempted: true,
            disconnected: false,
            reason: `driver_unavailable: ${error instanceof Error ? error.message : String(error)}`,
          }
        }
      }
    }
    try {
      if (driver !== undefined) {
        try {
          if (ownsDriver) {
            await driver.open()
          }
          const outcome = await driver.disconnectAndDeleteRuntime()
          webDisconnect = {
            attempted: outcome.attempted,
            disconnected: outcome.disconnected,
            reason: outcome.reason,
          }
        } catch (error: unknown) {
          webDisconnect = {
            attempted: true,
            disconnected: false,
            reason: error instanceof Error ? error.message : String(error),
          }
        }
      }
    } finally {
      if (ownsDriver && driver !== undefined) {
        await driver.close().catch(() => undefined)
      }
    }

    const stoppedEndpoints = new Set<string>()
    const issueFallbackStops = async (sessions: readonly ColabSession[]): Promise<void> => {
      for (const session of sessions) {
        try {
          await options.cli.stopSession(session.endpoint)
          stoppedEndpoints.add(session.endpoint)
        } catch (error: unknown) {
          logger?.warn('colab.teardown.stop_session_failed', {
            endpoint: session.endpoint,
            error: error instanceof Error ? error.message : String(error),
          })
        }
      }
    }
    const successResult = (current: {
      readonly sessions: readonly ColabSession[]
      readonly usage: ColabUsage
    }): ColabStopResult => {
      logger?.info('colab.teardown.verified', {
        webDisconnected: webDisconnect.disconnected,
        webReason: webDisconnect.reason,
        fallbackStoppedEndpoints: [...stoppedEndpoints],
        balanceCu: current.usage.balanceCu,
      })
      return {
        verified: true,
        sessions: current.sessions,
        usage: current.usage,
        webDisconnect,
        fallbackStoppedEndpoints: [...stoppedEndpoints],
        verifiedAt: nowIso(),
      }
    }

    let current = await queryState()
    let lastSessions = current.sessions
    let lastUsage = current.usage
    if (!isZeroBilling(current.sessions, current.usage)) {
      await issueFallbackStops(current.sessions)
    }
    for (let attempt = 1; attempt <= teardownVerifyAttempts; attempt += 1) {
      if (attempt > 1) {
        await clock.sleep(teardownVerifyIntervalMs)
      }
      current = await queryState()
      lastSessions = current.sessions
      lastUsage = current.usage
      if (isZeroBilling(current.sessions, current.usage)) {
        return successResult(current)
      }
      await issueFallbackStops(current.sessions)
    }
    current = await queryState()
    lastSessions = current.sessions
    lastUsage = current.usage
    if (isZeroBilling(current.sessions, current.usage)) {
      return successResult(current)
    }

    throw new ColabTeardownEscalatedError(
      `Colab 停机兜底后仍未归零：费率 ${String(lastUsage.usageRatePerHr)}/hr，` +
        `活跃分配 ${String(lastUsage.activeAssignments)}，会话 ${String(lastSessions.length)} 个` +
        `${lastSessions.length > 0 ? `（${lastSessions.map((session) => `${session.hardware}@${session.endpoint}`).join('、')}）` : ''}。` +
        '计费风险未解除，请人工在 Colab 页面与官方 colab sessions/usage 核对并释放。',
    )
  }

  function finishFailure(job: InternalJob, error: unknown): void {
    if (job.state === 'cancelled') {
      return
    }
    // 只透传已知的 DeploydeckErrorCode；系统错误码（ECONNREFUSED/ENOENT 等）不得外泄。
    const code = error instanceof DeploydeckError ? error.code : 'UNEXPECTED'
    const message = error instanceof Error ? error.message : String(error)
    job.state = 'failed'
    job.finishedAt = nowIso()
    job.nextRetryAt = null
    job.error = { code, message }
    logger?.error('colab.acquire.failed', { jobId: job.jobId, code, message })
  }

  async function runJob(job: InternalJob): Promise<void> {
    try {
      for (let attempt = 1; attempt <= job.maxAttempts; attempt += 1) {
        if (job.controller.signal.aborted) {
          throw abortError(job.controller.signal)
        }
        job.attempts = attempt
        job.state = 'running'
        job.nextRetryAt = null
        let driver: ColabWebDriver | undefined
        try {
          driver = await options.createDriver()
          activeDrivers.set(job.jobId, driver)
          await driver.open()
          await driver.ensureLoggedIn()
          const selection = await driver.selectRuntime({
            preferredGpus: job.preferredGpus,
            highRam: job.highRam,
          })
          job.selectedGpu = selection.selectedGpu
          const existingEndpoints = (await options.cli.listSessions()).map(
            (session) => session.endpoint,
          )
          await driver.connect()
          const session = await driver.waitConnected({
            listSessions: async () => await options.cli.listSessions(),
            timeoutMs: connectTimeoutMs,
            pollIntervalMs: connectPollIntervalMs,
            existingEndpoints,
            signal: job.controller.signal,
          })
          if (job.controller.signal.aborted) {
            throw abortError(job.controller.signal)
          }
          job.session = session.endpoint
          job.assignedGpu = session.hardware

          if (!isGpuAllowed(session.hardware, job.allowedGpus)) {
            logger?.warn('colab.acquire.downgraded', {
              jobId: job.jobId,
              attempt,
              assignedGpu: session.hardware,
              allowedGpus: job.allowedGpus,
              session: session.endpoint,
            })
            await performTeardown(driver)
            if (attempt >= job.maxAttempts) {
              throw new ColabAcquireExhaustedError(attempt, session.hardware)
            }
            const delayMs = randomDelayMs(job.retryDelayRangeSec)
            job.state = 'waiting'
            // nextRetryAt 表示本次等待结束后的预计重试时刻。
            job.nextRetryAt = beijingIso(new Date(nowMillis() + delayMs))
            await sleepWithAbort(clock, delayMs, job.controller.signal)
            job.nextRetryAt = null
            continue
          }

          job.state = 'succeeded'
          job.finishedAt = nowIso()
          job.nextRetryAt = null
          job.error = null
          logger?.info('colab.acquire.succeeded', {
            jobId: job.jobId,
            attempts: attempt,
            assignedGpu: session.hardware,
            session: session.endpoint,
          })
          return
        } catch (error: unknown) {
          if (job.controller.signal.aborted) {
            throw abortError(job.controller.signal)
          }
          if (
            error instanceof ColabLoginRequiredError ||
            error instanceof ColabTeardownEscalatedError ||
            error instanceof ColabAcquireExhaustedError
          ) {
            throw error
          }
          // 未分类错误立即失败：不盲目刷新或重复申请 Colab。
          throw error
        } finally {
          if (driver !== undefined) {
            await closeDriverForJob(job.jobId, driver)
          }
        }
      }
      throw new ColabAcquireExhaustedError(job.maxAttempts, job.assignedGpu)
    } catch (error: unknown) {
      if (job.controller.signal.aborted || job.state === 'cancelled') {
        job.state = 'cancelled'
        job.finishedAt = job.finishedAt ?? nowIso()
        job.nextRetryAt = null
        job.error = { code: 'COMMAND_ABORTED', message: 'Colab 分卡任务已被取消。' }
        logger?.info('colab.acquire.cancelled', { jobId: job.jobId, attempts: job.attempts })
        return
      }
      finishFailure(job, error)
    } finally {
      if (activeJobId === job.jobId) {
        activeJobId = null
      }
    }
  }

  return {
    async startAcquire(input: AcquireColabRuntimeInput): Promise<ColabAcquireJobView> {
      validateInput(input)
      if (activeJobId !== null) {
        const active = jobs.get(activeJobId)
        if (
          active !== undefined &&
          (active.state === 'pending' || active.state === 'running' || active.state === 'waiting')
        ) {
          throw new ColabAcquireConflictError(active.jobId)
        }
        activeJobId = null
      }
      const jobId = nextJobId()
      const job: InternalJob = {
        jobId,
        preferredGpus: [...input.preferredGpus],
        allowedGpus: [...input.allowedGpus],
        highRam: input.highRam ?? true,
        maxAttempts: input.maxAttempts ?? DEFAULT_COLAB_MAX_ATTEMPTS,
        retryDelayRangeSec: input.retryDelayRangeSec ?? DEFAULT_COLAB_RETRY_DELAY_RANGE_SEC,
        startedAt: nowIso(),
        controller: new AbortController(),
        state: 'pending',
        finishedAt: null,
        attempts: 0,
        nextRetryAt: null,
        selectedGpu: null,
        assignedGpu: null,
        session: null,
        cancelRequestedAt: null,
        error: null,
      }
      jobs.set(jobId, job)
      activeJobId = jobId
      logger?.info('colab.acquire.started', {
        jobId,
        preferredGpus: job.preferredGpus,
        allowedGpus: job.allowedGpus,
        highRam: job.highRam,
        maxAttempts: job.maxAttempts,
        retryDelayRangeSec: job.retryDelayRangeSec,
      })
      const task = runJob(job)
      jobPromises.set(jobId, task)
      void task.then(
        () => {
          if (jobPromises.get(jobId) === task) {
            jobPromises.delete(jobId)
          }
        },
        () => {
          if (jobPromises.get(jobId) === task) {
            jobPromises.delete(jobId)
          }
        },
      )
      return viewOf(job)
    },

    async getJob(jobId: string): Promise<ColabAcquireJobView | null> {
      const job = jobs.get(jobId)
      return job === undefined ? null : viewOf(job)
    },

    async cancelJob(jobId: string): Promise<ColabAcquireJobView | null> {
      const job = jobs.get(jobId)
      if (job === undefined) {
        return null
      }
      if (job.state === 'pending' || job.state === 'running' || job.state === 'waiting') {
        job.cancelRequestedAt = nowIso()
        job.state = 'cancelled'
        job.finishedAt = nowIso()
        job.nextRetryAt = null
        job.controller.abort(new CommandAbortedError('killed', 'Colab 分卡任务已被取消。'))
        if (activeJobId === job.jobId) {
          activeJobId = null
        }
        const driver = activeDrivers.get(job.jobId)
        if (driver !== undefined) {
          await closeDriverForJob(job.jobId, driver)
        }
      }
      return viewOf(job)
    },

    stopRuntime: performTeardown,

    close: async (): Promise<void> => {
      const activeJobs: InternalJob[] = []
      for (const job of jobs.values()) {
        if (job.state === 'pending' || job.state === 'running' || job.state === 'waiting') {
          activeJobs.push(job)
          job.cancelRequestedAt = nowIso()
          job.state = 'cancelled'
          job.finishedAt = nowIso()
          job.nextRetryAt = null
          job.controller.abort(new CommandAbortedError('killed', 'Colab 分卡任务随服务关闭被取消。'))
        }
      }
      activeJobId = null
      for (const job of activeJobs) {
        const driver = activeDrivers.get(job.jobId)
        if (driver !== undefined) {
          await closeDriverForJob(job.jobId, driver)
        }
      }
      const tasks = activeJobs
        .map((job) => jobPromises.get(job.jobId))
        .filter((task): task is Promise<void> => task !== undefined)
      await waitForTasksAtMost(tasks, closeWaitTimeoutMs)
    },
  }
}
