import type { AppDependencies } from '../app/dependencies.js'
import type { PowerOnMode } from '../console/ports.js'
import { DEFAULT_LOGIN_TIMEOUT_SECONDS } from '../console/login.js'
import type { Profile } from '../domain/profile.js'
import type { Run, RunMode, RunState, StepResult } from '../domain/run.js'
import {
  CommandAbortedError,
  DeploydeckError,
  LoginRequiredError,
  StateFileMissingError,
} from '../errors.js'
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
import {
  assertDispatchEvidenceReady,
  assertLocalTransAppHealthy,
  assertPublicOpenApiDual200,
  type DispatchEvidenceGateOptions,
  type DispatchEvidenceGateResult,
  type GateFetch,
  type LocalHealthGateResult,
  type PublicOpenApiGateResult,
  type PublicServiceAddressInput,
} from '../app/deploy-gates.js'
import { readInstanceCredentials } from '../app/credentials.js'
import {
  getImage as getImageApp,
  listImages as listImagesApp,
  saveImage as saveImageApp,
  waitForImage as waitForImageApp,
  type SaveImageCommandOptions,
  type SaveImageCommandResult,
} from '../app/images.js'
import {
  createProInstance as createProInstanceApp,
  type CreateProInstanceCommandOptions,
  type CreateProInstanceCommandResult,
} from '../app/pro.js'
import type { PrivateImageSnapshot } from '../domain/image.js'
import { loginToConsole } from '../app/login.js'
import { assertTunnelPort, openTunnelForward } from '../app/tunnels.js'
import { getGuardsStatus, type GuardsStatus } from '../app/guards.js'
import { runPlanGuardOnce } from '../app/plan-guard.js'
import { runIdleGuardOnce } from '../app/idle-guard.js'
import type { ForwardedPort } from '../ssh/ssh-channel.js'
import type { PlanView } from '../plan/plan-service.js'
import { createId } from '../util/id.js'
import { beijingIso, parseIso } from '../util/time.js'
import { HttpError } from './http-errors.js'
import {
  acquirePageLeaseWithRetry,
  type PageCoordinator,
  type PageLease,
  type PageLeaseRetryOptions,
} from './page-coordinator.js'

/** REST 命令/执行层默认超时。 */
export const REST_COMMAND_TIMEOUT_MS = 5 * 60_000
export const REST_EXECUTION_TIMEOUT_MS = 35 * 60_000
export const DEFAULT_TUNNEL_TIMEOUT_MS = 2 * 60 * 60_000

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

export interface CredentialsResponse {
  readonly instanceId: string
  readonly host: string
  readonly port: number
  readonly user: string
  readonly password: string
}

export type LoginJobState = 'pending' | 'running' | 'succeeded' | 'timed_out' | 'failed'

export interface LoginJobView {
  readonly loginId: string
  readonly state: LoginJobState
  readonly startedAt: string
  readonly finishedAt: string | null
  readonly timeoutSeconds: number
  readonly url: string | null
  readonly elapsedMs: number | null
  readonly error: { readonly code: string; readonly message: string } | null
  readonly links: { readonly self: string }
}

export type TunnelState = 'open' | 'closed' | 'failed'

export interface TunnelView {
  readonly tunnelId: string
  readonly instanceId: string
  readonly localPort: number
  readonly remotePort: number
  readonly listenHost: string
  readonly remoteHost: string
  readonly state: TunnelState
  readonly openedAt: string
  readonly closedAt: string | null
  readonly closeReason: string | null
  readonly error: { readonly code: string; readonly message: string } | null
  readonly links: { readonly self: string; readonly stop: string }
}

export type { GuardsStatus }

export interface RestApiOptions {
  /** 每个操作一份依赖；后台 run/登录用带中止信号的依赖，接入共享 accessGate/consolePage。 */
  readonly createDeps: (
    abortSignal?: AbortSignal,
    overrides?: { readonly backgroundLaunch?: boolean },
  ) => AppDependencies
  readonly pageCoordinator: PageCoordinator
  /** 当前时刻，毫秒。测试可注入假时钟。 */
  readonly now?: () => number
  readonly runIdGenerator?: () => string
  readonly loginIdGenerator?: () => string
  readonly tunnelIdGenerator?: () => string
  readonly commandTimeoutMs?: number
  readonly executionTimeoutMs?: number
  readonly tunnelTimeoutMs?: number
  /** 测试/状态查询注入；缺省读 DEPLOYDECK_PLAN_GUARD_ENABLED。 */
  readonly planGuardEnabled?: boolean
  /** 遇到瞬时 CONSOLE_PAGE_BUSY 时的退避重试策略；默认最多重试 3 次（2s/3s/4s）。 */
  readonly pageBusyRetry?: PageLeaseRetryOptions
  /** 本机证据目录（DEPLOYDECK_DEPLOY_DIR）；teardown 前归档门禁在这里核验。 */
  readonly deployDir?: string
  /** 部署门禁的 HTTP 探活实现；单测注入假实现，避免真实网络请求。 */
  readonly gateFetch?: GateFetch
}

export interface TeardownPlanInput {
  readonly confirmReleaseWithoutArchive?: boolean
  readonly archive?: {
    readonly sglangDecodeLogPaths: readonly string[]
    readonly samplerJsonlPaths: readonly string[]
  }
}

export interface LocalHealthGateInput {
  readonly baseUrl: string
  readonly preset?: string
}

export interface PublicOpenApiGateInput {
  readonly services: readonly PublicServiceAddressInput[]
  readonly ttsPort?: number
  readonly faPort?: number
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
  teardownPlan(planId: string, input?: TeardownPlanInput): Promise<TeardownCommandResult>
  checkLocalHealth(input: LocalHealthGateInput): Promise<LocalHealthGateResult>
  checkPublicOpenApi(input: PublicOpenApiGateInput): Promise<PublicOpenApiGateResult>
  checkDispatchEvidence(input: DispatchEvidenceGateOptions): Promise<DispatchEvidenceGateResult>
  readCredentials(instanceId: string): Promise<CredentialsResponse>
  listImages(): Promise<{ readonly images: readonly PrivateImageSnapshot[] }>
  getImage(imageUuid: string): Promise<{ readonly image: PrivateImageSnapshot }>
  saveImage(input: SaveImageCommandOptions): Promise<SaveImageCommandResult>
  waitForImage(
    imageUuid: string,
    input: { readonly timeoutSeconds?: number },
  ): Promise<{ readonly image: PrivateImageSnapshot }>
  createProInstance(input: CreateProInstanceCommandOptions): Promise<CreateProInstanceCommandResult>
  startLogin(input: { readonly timeoutSeconds?: number }): Promise<LoginJobView>
  getLogin(loginId: string): Promise<LoginJobView>
  listLogins(): Promise<{ readonly logins: readonly LoginJobView[] }>
  startTunnel(input: {
    readonly instanceId: string
    readonly localPort: number
    readonly remotePort: number
  }): Promise<TunnelView>
  listTunnels(query: { readonly state?: TunnelState | 'all' }): Promise<{
    readonly tunnels: readonly TunnelView[]
  }>
  getTunnel(tunnelId: string): Promise<TunnelView>
  stopTunnel(tunnelId: string): Promise<TunnelView>
  getGuards(): Promise<GuardsStatus>
  runPlanGuard(): Promise<{ readonly report: Awaited<ReturnType<typeof runPlanGuardOnce>> }>
  runIdleGuard(): Promise<{
    readonly report: Awaited<ReturnType<typeof runIdleGuardOnce>>['report']
    readonly hadRunningInstance: boolean
  }>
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

interface ActiveLoginJob {
  readonly loginId: string
  state: LoginJobState
  readonly startedAt: string
  finishedAt: string | null
  readonly timeoutSeconds: number
  url: string | null
  elapsedMs: number | null
  error: { readonly code: string; readonly message: string } | null
  readonly lease: PageLease
  settled: Promise<void>
}

interface ManagedTunnel {
  readonly tunnelId: string
  readonly instanceId: string
  readonly localPort: number
  readonly remotePort: number
  readonly listenHost: string
  readonly remoteHost: string
  state: TunnelState
  readonly openedAt: string
  closedAt: string | null
  closeReason: string | null
  error: { readonly code: string; readonly message: string } | null
  readonly controller: AbortController
  readonly forwarding: ForwardedPort
  readonly logger: AppDependencies['logger']
  timer: NodeJS.Timeout | undefined
  closed: boolean
}

export function createRestApi(options: RestApiOptions): RestApi {
  const coordinator = options.pageCoordinator
  const now = options.now ?? Date.now
  const commandTimeoutMs = options.commandTimeoutMs ?? REST_COMMAND_TIMEOUT_MS
  const executionTimeoutMs = options.executionTimeoutMs ?? REST_EXECUTION_TIMEOUT_MS
  const tunnelTimeoutMs = options.tunnelTimeoutMs ?? DEFAULT_TUNNEL_TIMEOUT_MS
  if (!Number.isInteger(tunnelTimeoutMs) || tunnelTimeoutMs <= 0) {
    throw new Error(`tunnelTimeoutMs 必须是正整数，当前值：${String(tunnelTimeoutMs)}`)
  }
  const activeRuns = new Map<string, ActiveRunJob>()
  const loginJobs = new Map<string, ActiveLoginJob>()
  const tunnels = new Map<string, ManagedTunnel>()

  const nowIso = (): string => beijingIso(new Date(now()))

  const buildLoginView = (job: ActiveLoginJob): LoginJobView => ({
    loginId: job.loginId,
    state: job.state,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    timeoutSeconds: job.timeoutSeconds,
    url: job.url,
    elapsedMs: job.elapsedMs,
    error: job.error,
    links: { self: `/v1/login/${encodeURIComponent(job.loginId)}` },
  })

  const tunnelView = (record: ManagedTunnel): TunnelView => ({
    tunnelId: record.tunnelId,
    instanceId: record.instanceId,
    localPort: record.localPort,
    remotePort: record.remotePort,
    listenHost: record.listenHost,
    remoteHost: record.remoteHost,
    state: record.state,
    openedAt: record.openedAt,
    closedAt: record.closedAt,
    closeReason: record.closeReason,
    error: record.error,
    links: {
      self: `/v1/tunnels/${encodeURIComponent(record.tunnelId)}`,
      stop: `/v1/tunnels/${encodeURIComponent(record.tunnelId)}/stop`,
    },
  })

  const finalizeTunnel = async (
    record: ManagedTunnel,
    reason: string,
    failure?: unknown,
  ): Promise<void> => {
    if (record.closed) return
    record.closed = true
    if (record.timer !== undefined) {
      clearTimeout(record.timer)
      record.timer = undefined
    }
    record.state = failure === undefined ? 'closed' : 'failed'
    record.closedAt = nowIso()
    record.closeReason = reason
    record.error =
      failure === undefined
        ? null
        : {
            code: failure instanceof DeploydeckError ? failure.code : 'TUNNEL_FAILED',
            message: failure instanceof Error ? failure.message : String(failure),
          }
    record.controller.abort()
    try {
      await record.forwarding.close()
    } catch {
      // 清理失败不覆盖原始关闭原因。
    }
    record.logger.info('tunnel.closed', {
      instanceId: record.instanceId,
      localPort: record.localPort,
      tunnelId: record.tunnelId,
      reason,
      errorCode: record.error?.code ?? null,
    })
  }


  const acquireLease = async (name: string, timeoutMs: number): Promise<PageLease> =>
    await acquirePageLeaseWithRetry(coordinator, name, timeoutMs, options.pageBusyRetry)

  const withLease = async <Result>(
    name: string,
    timeoutMs: number,
    action: (deps: AppDependencies, lease: PageLease) => Promise<Result>,
  ): Promise<Result> => {
    const lease = await acquireLease(name, timeoutMs)
    try {
      const deps = options.createDeps(lease.signal)
      return await action(deps, lease)
    } finally {
      lease.release()
    }
  }

  const depsForLocal = (): AppDependencies => options.createDeps()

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
    deps: AppDependencies,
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
    deps: AppDependencies,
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
    deps: AppDependencies,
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
      const lease = await acquireLease('run-deploy', executionTimeoutMs)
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

    teardownPlan: async (planId, input) =>
      await withLease('teardown', commandTimeoutMs, async (deps) =>
        await teardownPlanApp(deps, planId, {
          ...(options.deployDir === undefined ? {} : { evidenceDir: options.deployDir }),
          ...(input?.confirmReleaseWithoutArchive === undefined
            ? {}
            : { confirmReleaseWithoutArchive: input.confirmReleaseWithoutArchive }),
          ...(input?.archive === undefined ? {} : { archive: input.archive }),
        }),
      ),

    checkLocalHealth: async (input) => {
      const deps = depsForLocal()
      const optionsForGate = {
        baseUrl: input.baseUrl,
        ...(input.preset === undefined ? {} : { preset: input.preset }),
        ...(options.gateFetch === undefined ? {} : { fetchImpl: options.gateFetch }),
      }
      try {
        const result = await assertLocalTransAppHealthy(optionsForGate)
        deps.logger.info('gates.local_health.ok', {
          baseUrl: result.baseUrl,
          healthStatus: result.healthStatus,
          preset: result.preset,
          presetStatus: result.presetStatus,
        })
        return result
      } catch (error: unknown) {
        deps.logger.error('gates.local_health.failed', {
          baseUrl: input.baseUrl,
          preset: input.preset ?? null,
          code: error instanceof DeploydeckError ? error.code : 'UNEXPECTED',
          message: error instanceof Error ? error.message : String(error),
        })
        throw error
      }
    },

    checkPublicOpenApi: async (input) => {
      const deps = depsForLocal()
      const optionsForGate = {
        services: input.services,
        ...(input.ttsPort === undefined ? {} : { ttsPort: input.ttsPort }),
        ...(input.faPort === undefined ? {} : { faPort: input.faPort }),
        ...(options.gateFetch === undefined ? {} : { fetchImpl: options.gateFetch }),
      }
      try {
        const result = await assertPublicOpenApiDual200(optionsForGate)
        deps.logger.info('gates.public_openapi.ok', {
          ttsPort: result.ttsPort,
          faPort: result.faPort,
          checks: result.checks.map((check) => ({
            role: check.role,
            port: check.port,
            status: check.status,
            probeUrl: check.probeUrl,
          })),
        })
        return result
      } catch (error: unknown) {
        deps.logger.error('gates.public_openapi.failed', {
          code: error instanceof DeploydeckError ? error.code : 'UNEXPECTED',
          message: error instanceof Error ? error.message : String(error),
        })
        throw error
      }
    },

    checkDispatchEvidence: async (input) =>
      await withLease('dispatch-evidence', commandTimeoutMs, async (deps) => {
        try {
          const result = await assertDispatchEvidenceReady(deps, input)
          deps.logger.info('gates.dispatch_evidence.ok', {
            instanceId: result.instanceId,
            checks: result.checks,
            ...(result.faCheck === undefined ? {} : { faCheck: result.faCheck }),
          })
          return result
        } catch (error: unknown) {
          deps.logger.error('gates.dispatch_evidence.failed', {
            instanceId: input.instanceId,
            code: error instanceof DeploydeckError ? error.code : 'UNEXPECTED',
            message: error instanceof Error ? error.message : String(error),
          })
          throw error
        }
      }),

    readCredentials: async (instanceId) =>
      await withLease('creds', commandTimeoutMs, async (deps) => {
        const credentials = await readInstanceCredentials(deps, { instanceId })
        return {
          instanceId,
          host: credentials.host,
          port: credentials.port,
          user: credentials.user,
          password: credentials.password,
        }
      }),

    listImages: async () =>
      await withLease('image-list', commandTimeoutMs, async (deps) => ({
        images: await listImagesApp(deps),
      })),

    getImage: async (imageUuid) =>
      await withLease('image-get', commandTimeoutMs, async (deps) => ({
        image: await getImageApp(deps, imageUuid),
      })),

    saveImage: async (input) => {
      const waitSeconds = input.wait === true ? (input.timeoutSeconds ?? 600) : 0
      const timeoutMs = Math.max(commandTimeoutMs, waitSeconds * 1000 + 180_000)
      return await withLease('image-save', timeoutMs, async (deps) =>
        await saveImageApp(deps, input),
      )
    },

    waitForImage: async (imageUuid, input) => {
      const timeoutMs = Math.max(commandTimeoutMs, (input.timeoutSeconds ?? 600) * 1000 + 120_000)
      return await withLease('image-wait', timeoutMs, async (deps) => ({
        image: await waitForImageApp(deps, imageUuid, {
          ...(input.timeoutSeconds === undefined ? {} : { timeoutSeconds: input.timeoutSeconds }),
        }),
      }))
    },

    createProInstance: async (input) =>
      await withLease('pro-create', Math.max(commandTimeoutMs, 15 * 60_000), async (deps) =>
        await createProInstanceApp(deps, input),
      ),

    startLogin: async (input) => {
      const timeoutSeconds = input.timeoutSeconds ?? DEFAULT_LOGIN_TIMEOUT_SECONDS
      const leaseTimeout = Math.max(commandTimeoutMs, timeoutSeconds * 1000 + 60_000)
      const lease = await acquireLease('login', leaseTimeout)
      let handedOff = false
      try {
        const deps = options.createDeps(lease.signal, { backgroundLaunch: false })
        const loginId =
          options.loginIdGenerator?.() ??
          createId('login', { now: () => new Date(now()) })
        const job: ActiveLoginJob = {
          loginId,
          state: 'pending',
          startedAt: nowIso(),
          finishedAt: null,
          timeoutSeconds,
          url: null,
          elapsedMs: null,
          error: null,
          lease,
          settled: Promise.resolve(),
        }
        loginJobs.set(loginId, job)
        job.settled = (async () => {
          job.state = 'running'
          try {
            const result = await loginToConsole(deps, { timeoutSeconds })
            job.state = 'succeeded'
            job.url = result.url
            job.elapsedMs = result.elapsedMs
          } catch (error: unknown) {
            if (error instanceof LoginRequiredError) {
              job.state = 'timed_out'
              job.error = { code: error.code, message: error.message }
            } else if (error instanceof DeploydeckError) {
              job.state = 'failed'
              job.error = { code: error.code, message: error.message }
            } else {
              job.state = 'failed'
              job.error = {
                code: 'UNEXPECTED',
                message: error instanceof Error ? error.message : String(error),
              }
            }
          } finally {
            job.finishedAt = nowIso()
            lease.release()
          }
        })()
        handedOff = true
        return buildLoginView(job)
      } finally {
        if (!handedOff) lease.release()
      }
    },

    getLogin: async (loginId) => {
      const job = loginJobs.get(loginId)
      if (job === undefined) {
        throw new HttpError(404, 'LOGIN_NOT_FOUND', `登录任务不存在：${loginId}。`)
      }
      return buildLoginView(job)
    },

    listLogins: async () => ({
      logins: [...loginJobs.values()].map(buildLoginView),
    }),

    startTunnel: async (input) => {
      const localPort = assertTunnelPort(input.localPort, 'localPort')
      const remotePort = assertTunnelPort(input.remotePort, 'remotePort')
      const controller = new AbortController()
      const lease = await acquireLease('tunnel', commandTimeoutMs)
      let forwarding: ForwardedPort
      let tunnelLogger: AppDependencies['logger']
      try {
        const deps = options.createDeps(lease.signal)
        tunnelLogger = deps.logger
        forwarding = await openTunnelForward(deps, {
          instanceId: input.instanceId,
          localPort,
          remotePort,
          signal: controller.signal,
        })
      } finally {
        lease.release()
      }
      const tunnelId =
        options.tunnelIdGenerator?.() ??
        createId('tunnel', { now: () => new Date(now()) })
      const record: ManagedTunnel = {
        tunnelId,
        instanceId: input.instanceId,
        localPort,
        remotePort,
        listenHost: '127.0.0.1',
        remoteHost: '127.0.0.1',
        state: 'open',
        openedAt: nowIso(),
        closedAt: null,
        closeReason: null,
        error: null,
        controller,
        forwarding,
        logger: tunnelLogger,
        timer: undefined,
        closed: false,
      }
      tunnels.set(tunnelId, record)
      record.timer = setTimeout(() => {
        void finalizeTunnel(record, 'timeout')
      }, tunnelTimeoutMs)
      record.timer.unref()
      void forwarding.wait().then(
        () => {
          if (!record.closed) {
            void finalizeTunnel(record, 'forward_ended')
          }
        },
        (error: unknown) => {
          if (!record.closed) {
            void finalizeTunnel(record, 'forward_failed', error)
          }
        },
      )
      return tunnelView(record)
    },

    listTunnels: async (query) => {
      let records = [...tunnels.values()]
      if (query.state !== undefined && query.state !== 'all') {
        records = records.filter((record) => record.state === query.state)
      }
      records.sort((left, right) =>
        parseIso(left.openedAt).getTime() - parseIso(right.openedAt).getTime(),
      )
      return { tunnels: records.map(tunnelView) }
    },

    getTunnel: async (tunnelId) => {
      const record = tunnels.get(tunnelId)
      if (record === undefined) {
        throw new HttpError(404, 'TUNNEL_NOT_FOUND', `隧道不存在：${tunnelId}。`)
      }
      return tunnelView(record)
    },

    stopTunnel: async (tunnelId) => {
      const record = tunnels.get(tunnelId)
      if (record === undefined) {
        throw new HttpError(404, 'TUNNEL_NOT_FOUND', `隧道不存在：${tunnelId}。`)
      }
      await finalizeTunnel(record, 'requested')
      return tunnelView(record)
    },

    getGuards: async () =>
      await getGuardsStatus(depsForLocal(), {
        ...(options.planGuardEnabled === undefined
          ? {}
          : { planGuardEnabled: options.planGuardEnabled }),
      }),

    runPlanGuard: async () =>
      await withLease('plan-guard', commandTimeoutMs, async (deps) => ({
        report: await runPlanGuardOnce(deps),
      })),

    runIdleGuard: async () =>
      await withLease('idle-guard', commandTimeoutMs, async (deps) => await runIdleGuardOnce(deps)),

    close: async () => {
      const openTunnels = [...tunnels.values()].filter((record) => !record.closed)
      await Promise.all(
        openTunnels.map(async (record) => await finalizeTunnel(record, 'service_shutdown')),
      )
      const jobs = [...activeRuns.values()]
      for (const job of jobs) {
        if (job.cancelRequestedAt === null) {
          job.cancelRequestedAt = nowIso()
        }
        job.controller.abort(new CommandAbortedError('killed', '服务正在关闭，执行被中止。'))
      }
      const activeLogins = [...loginJobs.values()].filter(
        (job) => job.state === 'pending' || job.state === 'running',
      )
      if (activeLogins.length > 0 && coordinator.current()?.name === 'login') {
        coordinator.kill()
      }
      await Promise.allSettled([
        ...jobs.map((job) => job.settled),
        ...activeLogins.map((job) => job.settled),
      ])
    },
  }

  async function withMaybeLease<Result>(
    needsLease: boolean,
    name: string,
    action: (deps: AppDependencies) => Promise<Result>,
  ): Promise<Result> {
    if (!needsLease) {
      return await action(depsForLocal())
    }
    return await withLease(name, commandTimeoutMs, async (deps) => await action(deps))
  }
}
