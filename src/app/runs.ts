import type { AppDependencies } from '../app/dependencies.js'
import type { Plan } from '../domain/plan.js'
import type { Profile } from '../domain/profile.js'
import type { Project } from '../domain/project.js'
import { createRunEngine, type RunSummary } from '../engine/run-engine.js'
import { RUNS_DIRECTORY, type RunLayout } from '../engine/run-store.js'
import { ConfigError, PlanInvalidError } from '../errors.js'
import { requireProfile } from './common.js'
import { createAppStores } from './stores.js'

export interface RunSourceOptions {
  readonly planId?: string
  readonly profileId?: string
  readonly createPlan?: boolean
}

export interface RunLaunch {
  readonly plan: Plan
  readonly profile: Profile
  readonly project: Project
  readonly createdPlanId?: string
}

export interface RunExecutionResult {
  readonly summary: RunSummary
  readonly layout: RunLayout
  readonly createdPlanId?: string
}

/** 校验 planId/profileId/createPlan 的组合。 */
export function assertRunSource(options: RunSourceOptions): void {
  const hasPlan = options.planId !== undefined
  const hasProfile = options.profileId !== undefined
  if (hasPlan === hasProfile) {
    throw new ConfigError('必须且只能给出 planId 或 profileId 其中之一。')
  }
  if (options.createPlan === true && !hasProfile) {
    throw new ConfigError(
      'createPlan 只能与 profileId 一起用：它表示「允许为这份部署配置新建计划」。',
    )
  }
}

function requirePlanProfile(profiles: readonly Profile[], plan: Plan): Profile {
  const profile = profiles.find((candidate) => candidate.id === plan.profileId)
  if (profile === undefined) {
    const available = profiles.map((candidate) => candidate.id).join('、')
    throw new ConfigError(
      `计划 ${plan.id} 引用的部署配置 ${plan.profileId} 不存在。` +
        (available.length > 0 ? `现有配置：${available}。` : '配置目录里没有任何部署配置。'),
    )
  }
  return profile
}

/**
 * 解析本次执行使用的计划、部署配置与项目。
 *
 * `planId` 直接用；`profileId` 找该配置唯一生效计划，多于一份拒绝；没有时只有
 * `createPlan=true` 才新建计划（授权窗口必须显式）。
 */
export async function resolveRunLaunch(
  deps: AppDependencies,
  options: RunSourceOptions,
): Promise<RunLaunch> {
  assertRunSource(options)
  const stores = createAppStores(deps)
  let resolvedPlanId: string
  let createdPlanId: string | undefined

  if (options.planId !== undefined) {
    resolvedPlanId = options.planId
  } else {
    const profileId = options.profileId ?? ''
    const profiles = await deps.loadProfiles()
    const profile = requireProfile(profiles, profileId)
    const activePlans = (await stores.planService.listActivePlans()).filter(
      (candidate) => candidate.profileId === profile.id,
    )
    if (activePlans.length > 1) {
      throw new PlanInvalidError(
        `部署配置 ${profile.id} 有 ${String(activePlans.length)} 份生效计划：` +
          `${activePlans.map((candidate) => candidate.id).join('、')}。` +
          '无法判定该用哪一份，请指定 planId 为其中一份。未做任何动作。',
      )
    }
    const existing = activePlans[0]
    if (existing !== undefined) {
      resolvedPlanId = existing.id
    } else {
      if (options.createPlan !== true) {
        throw new PlanInvalidError(
          `部署配置 ${profile.id} 没有生效计划，拒绝创建或开机实例（spec 第 9.1 节）。` +
            `先通过 POST /v1/plans 为配置 ${profile.id} 创建计划，` +
            '或用 createPlan: true 显式授权本次自动建计划。未做任何动作。',
        )
      }
      const created = await stores.planService.createPlan({
        profile,
        provider: deps.readProviderCapabilities(profile.provider),
      })
      resolvedPlanId = created.id
      createdPlanId = created.id
    }
  }

  const plan = await stores.planService.requireActivePlan(resolvedPlanId)
  const profiles = await deps.loadProfiles()
  const profile = requirePlanProfile(profiles, plan)
  const project = await deps.loadProject(profile.project)
  return {
    plan,
    profile,
    project,
    ...(createdPlanId === undefined ? {} : { createdPlanId }),
  }
}

/**
 * 打开 provider、建 run 布局并运行执行引擎。
 *
 * 调用方给 runId 并在回调里拿 layout 以便落日志/进度；`abortSignal` 传到引擎与 provider，
 * 中止发生在动作边界或等待中。
 */
export async function executeRun(
  deps: AppDependencies,
  launch: RunLaunch,
  options: {
    readonly runId: string
    readonly abortSignal?: AbortSignal
    readonly onLayout?: (layout: RunLayout) => void | Promise<void>
  },
): Promise<RunExecutionResult> {
  const stores = createAppStores(deps)
  const layout = await stores.runs.createLayout(options.runId)
  const runsRoot = await stores.stateStore.resolve(RUNS_DIRECTORY)
  if (options.onLayout !== undefined) {
    await options.onLayout(layout)
  }
  const summary = await deps.withProvider(
    layout.runDirectory,
    async (provider) => {
      const engine = createRunEngine({
        provider,
        plans: stores.planService,
        planStore: stores.planStore,
        runs: stores.runs,
        ledger: stores.ledger,
        clock: deps.clock,
        logger: deps.logger,
        workdirLogRoot: runsRoot,
        providerLogDir: layout.runDirectory,
        ...(options.abortSignal === undefined ? {} : { abortSignal: options.abortSignal }),
      })
      return await engine.run({
        planId: launch.plan.id,
        profile: launch.profile,
        project: launch.project,
        runId: options.runId,
      })
    },
    { traceLabel: 'run' },
  )
  return {
    summary,
    layout,
    ...(launch.createdPlanId === undefined ? {} : { createdPlanId: launch.createdPlanId }),
  }
}
