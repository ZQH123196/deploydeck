import type { CliDependencies } from '../cli/dependencies.js'
import type { PowerOnMode } from '../console/ports.js'
import type { Profile } from '../domain/profile.js'
import type { Run, RunMode, RunState, StepResult } from '../domain/run.js'
import { CommandAbortedError, DeploydeckError, StateFileMissingError } from '../errors.js'
import { createAppStores } from '../app/stores.js'
import { listProfiles as listProfilesApp } from '../app/profiles.js'
import {
  createPlan as createPlanApp,
  getPlanView,
  listPlans as listPlansApp,
  readAccountBalance,
  type CreatePlanInput,
  type CreatePlanResult,
} from '../app/plans.js'
import { getStatus as getStatusApp, type StatusCommandResult } from '../app/status.js'
import { executeRun, resolveRunLaunch, type RunLaunch, type RunSourceOptions } from '../app/runs.js'
import {
  addressesForInstance,
  execInstance as execInstanceApp,
  powerInstance as powerInstanceApp,
  probeInstance as probeInstanceApp,
  switchInstance as switchInstanceApp,
  type AddressesCommandResult,
  type ExecInstanceResult,
  type PowerCommandResult,
  type ProbeCommandResult,
  type SwitchCommandResult,
} from '../app/instances.js'
import { teardownPlan as teardownPlanApp, type TeardownCommandResult } from '../app/teardown.js'
import type { PlanView } from '../plan/plan-service.js'
import { createId } from '../util/id.js'
import { beijingIso, parseIso } from '../util/time.js'
import { HttpError } from './http-errors.js'
import type { PageCoordinator, PageLease } from './page-coordinator.js'

/** CLI 命令层与执行层的默认超时，与常驻服务 /v1/exec 一致。 */
export const REST_COMMAND_TIMEOUT_MS = 5 * 60_000
export const REST_EXECUTION_TIMEOUT_MS = 35 * 60_000

export type RestRunState = RunState | 'queued'

/** REST 的 Run 资源：兼容既有 Run 记录字段，并补充取消/失败/链接信息。 */
export interface RestRunView {
  readonly id: string
  readonly runId: string
  readonly planId: string
  readonly profileId: string | null
  readonly state: RestRunState
  readonly mode: RunMode | null
  readonly instanceId: string | null
  readonly commitSha: string | null
  readonly startedAt: string
  readonly finishedAt: string | null
  readonly logDir: string | null
  readonly instanceAcquiredAt: string | null
  readonly gpuSpec: string | null
  readonly unitPriceYuanPerHour: number | null
  readonly steps: readonly StepResult[]
  readonly createdPlanId?: string
  readonly cancelRequested: boolean
  readonly cancelRequestedAt: string | null
  readonly error: { readonly code: string; readonly message: string } | null
  readonly links: {
    readonly self: string
    readonly cancel: string
  }
}

export interface CreateRunInput extends RunSourceOptions {}

export interface RunListQuery {
  readonly planId?: string
  readonly profileId?: string
  readonly state?: RestRunState
  readonly limit?: number
}

export interface RestApiOptions {
  /** 每个操作一份依赖；后台 run 用带中止信号的依赖，接入共享 accessGate/consolePage。 */
  readonly createDeps: (abortSignal?: AbortSignal) => CliDependencies
  readonly pageCoordinator: PageCoordinator
  /** 当前时刻，毫秒。测试可注入假时钟。 */
  readonly now?: () => number
  readonly runIdGenerator?: () => string
  readonly commandTimeoutMs?: number
  readonly executionTimeoutMs?: number
}

export interface RestApi {
  listProfiles(): Promise<{ readonly profiles: readonly Profile[] }>
  listPlans(options: { readonly status: 'active' | 'all'; readonly balance: boolean }): Promise<{
    readonly plans: readonly PlanView[]
    readonly balanceYuan: number | null
  }>
  createPlan(input: CreatePlanInput): Promise<CreatePlanResult>
  getPlan(planId: string, options: { readonly balance: boolean }): Promise<
    PlanView & { readonly balanceYuan: number | null }
  >
  getBalance(): Promise<{ readonly balanceYuan: number }>
  getStatus(): Promise<StatusCommandResult>
  createRun(input: CreateRunInput): Promise<RestRunView>
  listRuns(query: RunListQuery): Promise<{ readonly runs: readonly RestRunView[] }>
  getRun(runId: string): Promise<RestRunView>
  cancelRun(runId: string): Promise<RestRunView>
  powerInstance(
    instanceId: string,
    input: { readonly action: 'on' | 'off'; readonly mode?: PowerOnMode; readonly profileId?: string },
  ): Promise<PowerCommandResult>
  switchInstance(instanceId: string, input: { readonly targetMode: PowerOnMode }): Promise<SwitchCommandResult>
  probeInstance(instanceId: string): Promise<ProbeCommandResult>
  getAddresses(instanceId: string): Promise<AddressesCommandResult>
  execInstance(
    instanceId: string,
    input: { readonly command: string; readonly timeoutSeconds?: number },
  ): Promise<ExecInstanceResult>
  teardownPlan(planId: string): Promise<TeardownCommandResult>
  close(): Promise<void>
}

interface ActiveRunJob {
  readonly runId: string
  readonly planId: string
  readonly profileId: string
  readonly createdPlanId?: string
  readonly createdAt: string
  readonly startedAt: string
  readonly lease: PageLease
  readonly controller: AbortController
  readonly signal: AbortSignal
  cancelRequestedAt: string | null
  error: { readonly code: string; readonly message: string } | null
  finished: boolean
  settled: Promise<void>
}

export function createRestApi(options: RestApiOptions): RestApi {
  const coordinator = options.pageCoordinator
  const now = options.now ?? Date.now
  const commandTimeoutMs = options.commandTimeoutMs ?? REST_COMMAND_TIMEOUT_MS
  const executionTimeoutMs = options.executionTimeoutMs ?? REST_EXECUTION_TIMEOUT_MS
  const activeRuns = new Map<string, ActiveRunJob>()

  const nowIso = (): string => beijingIso(new Date(now()))

  const withLease = async <Result>(
    name: string,
    timeoutMs: number,
    action: (deps: CliDependencies, lease: PageLease) => Promise<Result>,
  ): Promise<Result> => {
    const lease = coordinator.acquire(name, timeoutMs)
    try {
      const deps = options.createDeps(lease.signal)
      return await action(deps, lease)
    } finally {
      lease.release()
    }
  }

  const depsForLocal = (): CliDependencies => options.createDeps()

  const runLinks = (runId: string) => ({
    self: `/v1/runs/${encodeURIComponent(runId)}`,
    cancel: `/v1/runs/${encodeURIComponent(runId)}/cancel`,
  })

  const resolveViewState = (record: Run | null, finished: boolean): RestRunState => {
    if (record === null) return 'queued'
    if (finished) return record.state
    if (record.state === 'succeeded' || record.state === 'failed' || record.state === 'stray') {
      return 'running'
    }
    return record.state
  }

  const errorFromRecord = (record: Run): { readonly code: string; readonly message: string } | null => {
    if (record.errorCode !== undefined && record.errorCode !== null) {
      return { code: record.errorCode, message: record.errorMessage ?? '' }
    }
    if (record.state !== 'failed' && record.state !== 'stray') {
      return null
    }
    const last =
      [...record.steps].reverse().find((step) => step.exitCode === null) ??
      (record.steps.length > 0 ? record.steps[record.steps.length - 1] : undefined)
    if (last !== undefined && last.stderrTail.trim().length > 0) {
      const text = last.stderrTail.trim()
      const separator = text.indexOf('：')
      const prefix = separator > 0 ? text.slice(0, separator) : ''
      const code = /^[A-Z][A-Z0-9_]*$/.test(prefix) ? prefix : 'RUN_FAILED'
      return { code, message: text }
    }
    return { code: 'RUN_FAILED', message: `执行状态为 ${record.state}。` }
  }

  const buildView = (input: {
    readonly runId: string
    readonly planId: string
    readonly profileId: string | null
    readonly record: Run | null
    readonly createdAt: string
    readonly createdPlanId?: string
    readonly cancelRequestedAt: string | null
    readonly error: { readonly code: string; readonly message: string } | null
    readonly finished: boolean
  }): RestRunView => {
    const record = input.record
    const state = resolveViewState(input.record, input.finished)
    return {
      id: input.runId,
      runId: input.runId,
      planId: input.planId,
      profileId: input.profileId,
      state,
      mode: record?.mode ?? null,
      instanceId: record?.instanceId ?? null,
      commitSha: record?.commitSha ?? null,
      startedAt: record?.startedAt ?? input.createdAt,
      finishedAt: record?.finishedAt ?? null,
      logDir: record?.logDir ?? null,
      instanceAcquiredAt: record?.instanceAcquiredAt ?? null,
      gpuSpec: record?.gpuSpec ?? null,
      unitPriceYuanPerHour: record?.unitPriceYuanPerHour ?? null,
      steps: record?.steps ?? [],
      ...(input.createdPlanId === undefined ? {} : { createdPlanId: input.createdPlanId }),
      cancelRequested: input.cancelRequestedAt !== null,
      cancelRequestedAt: input.cancelRequestedAt,
      error: input.error ?? (record === null ? null : errorFromRecord(record)),
      links: runLinks(input.runId),
    }
  }

  const readRecordOrNull = async (
    deps: CliDependencies,
    runId: string,
  ): Promise<Run | null> => {
    const stores = createAppStores(deps)
    try {
      return await stores.runs.read(runId)
    } catch (error: unknown) {
      if (error instanceof StateFileMissingError) {
        return null
      }
      throw error
    }
  }

  const buildJobView = async (job: ActiveRunJob): Promise<RestRunView> => {
    const deps = depsForLocal()
    const record = await readRecordOrNull(deps, job.runId)
    return buildView({
      runId: job.runId,
      planId: job.planId,
      profileId: job.profileId,
      record,
      createdAt: job.createdAt,
      ...(job.createdPlanId === undefined ? {} : { createdPlanId: job.createdPlanId }),
      cancelRequestedAt: job.cancelRequestedAt,
      error: job.error,
      finished: job.finished,
    })
  }

  const annotateFailure = async (
    job: ActiveRunJob,
    code: string,
    message: string,
  ): Promise<void> => {
    const deps = depsForLocal()
    const stores = createAppStores(deps)
    const finishedAt = nowIso()
    const record = await readRecordOrNull(deps, job.runId)
    if (record !== null) {
      await stores.runs.save({
        ...record,
        errorCode: code,
        errorMessage: message,
        cancelRequestedAt: job.cancelRequestedAt,
        finishedAt: record.finishedAt ?? finishedAt,
      })
      return
    }
    const layout = await stores.runs.createLayout(job.runId)
    await stores.runs.save({
      id: job.runId,
      planId: job.planId,
      mode: 'reuse',
      instanceId: null,
      commitSha: null,
      state: 'failed',
      startedAt: job.startedAt,
      finishedAt,
      logDir: layout.logDirectory,
      instanceAcquiredAt: null,
      gpuSpec: null,
      unitPriceYuanPerHour: null,
      steps: [],
      errorCode: code,
      errorMessage: message,
      cancelRequestedAt: job.cancelRequestedAt,
    })
  }

  const runJob = async (
    job: ActiveRunJob,
    launch: RunLaunch,
    deps: CliDependencies,
  ): Promise<void> => {
    try {
      await executeRun(deps, launch, {
        runId: job.runId,
        abortSignal: job.signal,
      })
    } catch (error: unknown) {
      const code = error instanceof DeploydeckError ? error.code : 'UNEXPECTED'
      const message = error instanceof Error ? error.message : String(error)
      job.error = { code, message }
      await annotateFailure(job, code, message).catch((annotateError: unknown) => {
        deps.logger.error('rest.run.annotate_failed', {
          runId: job.runId,
          error: annotateError instanceof Error ? annotateError.message : String(annotateError),
        })
      })
    } finally {
      job.finished = true
      job.lease.release()
      activeRuns.delete(job.runId)
    }
  }

  const readAllRunViews = async (
    deps: CliDependencies,
  ): Promise<{ readonly views: RestRunView[]; readonly byId: Map<string, RestRunView> }> => {
    const stores = createAppStores(deps)
    const plans = await stores.planStore.listAll().catch(() => [])
    const planProfile = new Map(plans.map((plan) => [plan.id, plan.profileId]))
    const records = await stores.runs.listAll()
    const views: RestRunView[] = []
    const byId = new Map<string, RestRunView>()
    for (const record of records) {
      const view = buildView({
        runId: record.id,
        planId: record.planId,
        profileId: planProfile.get(record.planId) ?? null,
        record,
        createdAt: record.startedAt,
        cancelRequestedAt: record.cancelRequestedAt ?? null,
        error: null,
        finished: true,
      })
      views.push(view)
      byId.set(view.runId, view)
    }
    for (const job of activeRuns.values()) {
      const view = await buildJobView(job)
      const index = views.findIndex((candidate) => candidate.runId === view.runId)
      if (index >= 0) {
        views[index] = view
      } else {
        views.push(view)
      }
      byId.set(view.runId, view)
    }
    views.sort((left, right) => {
      const delta = parseIso(left.startedAt).getTime() - parseIso(right.startedAt).getTime()
      return delta !== 0 ? delta : left.runId.localeCompare(right.runId)
    })
    return { views, byId }
  }

  return {
    listProfiles: async () => await listProfilesApp(depsForLocal()),

    listPlans: async (query) =>
      await withMaybeLease(query.balance, 'plan-show', async (deps) => {
        const { plans } = await listPlansApp(deps, { status: query.status })
        const balanceYuan = query.balance ? await readAccountBalance(deps) : null
        return { plans, balanceYuan }
      }),

    createPlan: async (input) => await createPlanApp(depsForLocal(), input),

    getPlan: async (planId, query) =>
      await withMaybeLease(query.balance, 'plan-show', async (deps) => {
        const view = await getPlanView(deps, planId)
        const balanceYuan = query.balance ? await readAccountBalance(deps) : null
        return { ...view, balanceYuan }
      }),

    getBalance: async () =>
      await withLease('account-balance', commandTimeoutMs, async (deps) => ({
        balanceYuan: await readAccountBalance(deps),
      })),

    getStatus: async () =>
      await withLease('status', commandTimeoutMs, async (deps) => await getStatusApp(deps)),

    createRun: async (input) => {
      const lease = coordinator.acquire('run-deploy', executionTimeoutMs)
      let handedOff = false
      try {
        const baseDeps = options.createDeps(lease.signal)
        const launch = await resolveRunLaunch(baseDeps, input)
        const runId =
          options.runIdGenerator?.() ??
          createId('run', { now: () => new Date(now()) })
        const controller = new AbortController()
        const signal = AbortSignal.any([lease.signal, controller.signal])
        const jobDeps = options.createDeps(signal)
        const createdIso = nowIso()
        const job: ActiveRunJob = {
          runId,
          planId: launch.plan.id,
          profileId: launch.profile.id,
          ...(launch.createdPlanId === undefined ? {} : { createdPlanId: launch.createdPlanId }),
          createdAt: createdIso,
          startedAt: createdIso,
          lease,
          controller,
          signal,
          cancelRequestedAt: null,
          error: null,
          finished: false,
          settled: Promise.resolve(),
        }
        activeRuns.set(runId, job)
        job.settled = runJob(job, launch, jobDeps)
        handedOff = true
        return await buildJobView(job)
      } finally {
        if (!handedOff) {
          lease.release()
        }
      }
    },

    listRuns: async (query) => {
      const deps = depsForLocal()
      const { views } = await readAllRunViews(deps)
      let filtered = views
      if (query.planId !== undefined) {
        filtered = filtered.filter((run) => run.planId === query.planId)
      }
      if (query.profileId !== undefined) {
        filtered = filtered.filter((run) => run.profileId === query.profileId)
      }
      if (query.state !== undefined) {
        filtered = filtered.filter((run) => run.state === query.state)
      }
      if (query.limit !== undefined && filtered.length > query.limit) {
        filtered = filtered.slice(-query.limit)
      }
      return { runs: filtered }
    },

    getRun: async (runId) => {
      const job = activeRuns.get(runId)
      if (job !== undefined) {
        return await buildJobView(job)
      }
      const deps = depsForLocal()
      const stores = createAppStores(deps)
      let record: Run
      try {
        record = await stores.runs.read(runId)
      } catch (error: unknown) {
        if (error instanceof StateFileMissingError) {
          throw new HttpError(404, 'RUN_NOT_FOUND', `执行记录不存在：${runId}。`)
        }
        throw error
      }
      const plan = await stores.planStore.read(record.planId).catch(() => null)
      return buildView({
        runId: record.id,
        planId: record.planId,
        profileId: plan?.profileId ?? null,
        record,
        createdAt: record.startedAt,
        cancelRequestedAt: record.cancelRequestedAt ?? null,
        error: null,
        finished: true,
      })
    },

    cancelRun: async (runId) => {
      const job = activeRuns.get(runId)
      if (job === undefined) {
        const deps = depsForLocal()
        const stores = createAppStores(deps)
        let record: Run
        try {
          record = await stores.runs.read(runId)
        } catch (error: unknown) {
          if (error instanceof StateFileMissingError) {
            throw new HttpError(404, 'RUN_NOT_FOUND', `执行记录不存在：${runId}。`)
          }
          throw error
        }
        throw new HttpError(
          409,
          'RUN_NOT_CANCELLABLE',
          `执行 ${runId} 已结束（状态 ${record.state}），不能取消。`,
        )
      }
      if (job.cancelRequestedAt === null) {
        job.cancelRequestedAt = nowIso()
        job.controller.abort(
          new CommandAbortedError('killed', `执行 ${runId} 已被取消请求中止。`),
        )
      }
      return await buildJobView(job)
    },

    powerInstance: async (instanceId, input) =>
      await withLease('power', commandTimeoutMs, async (deps) =>
        await powerInstanceApp(deps, {
          instanceId,
          action: input.action,
          profileId: input.profileId ?? null,
          modeOverride: input.mode ?? null,
        }),
      ),

    switchInstance: async (instanceId, input) =>
      await withLease('switch', commandTimeoutMs, async (deps) =>
        await switchInstanceApp(deps, { instanceId, targetMode: input.targetMode }),
      ),

    probeInstance: async (instanceId) =>
      await withLease('probe', commandTimeoutMs, async (deps) =>
        await probeInstanceApp(deps, { instanceId }),
      ),

    getAddresses: async (instanceId) =>
      await withLease('addresses', commandTimeoutMs, async (deps) =>
        await addressesForInstance(deps, { instanceId }),
      ),

    execInstance: async (instanceId, input) => {
      const timeoutSeconds = input.timeoutSeconds ?? 600
      const timeoutMs = Math.max(commandTimeoutMs, timeoutSeconds * 1000 + 60_000)
      return await withLease('shell', timeoutMs, async (deps) =>
        await execInstanceApp(deps, {
          instanceId,
          command: input.command,
          ...(input.timeoutSeconds === undefined ? {} : { timeoutSeconds: input.timeoutSeconds }),
        }),
      )
    },

    teardownPlan: async (planId) =>
      await withLease('teardown', commandTimeoutMs, async (deps) =>
        await teardownPlanApp(deps, planId),
      ),

    close: async () => {
      const jobs = [...activeRuns.values()]
      for (const job of jobs) {
        if (job.cancelRequestedAt === null) {
          job.cancelRequestedAt = nowIso()
        }
        job.controller.abort(new CommandAbortedError('killed', '服务正在关闭，执行被中止。'))
      }
      await Promise.allSettled(jobs.map((job) => job.settled))
    },
  }

  async function withMaybeLease<Result>(
    needsLease: boolean,
    name: string,
    action: (deps: CliDependencies) => Promise<Result>,
  ): Promise<Result> {
    if (!needsLease) {
      return await action(depsForLocal())
    }
    return await withLease(name, commandTimeoutMs, async (deps) => await action(deps))
  }
}
