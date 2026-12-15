import type { AppDependencies } from '../app/dependencies.js'
import type { OnDeployFailure } from '../domain/profile.js'
import type { Plan } from '../domain/plan.js'
import { RUNS_DIRECTORY } from '../engine/run-store.js'
import { PlanInvalidError, StateFileMissingError } from '../errors.js'
import { computeTimedShutdownAt, type PlanView } from '../plan/plan-service.js'
import { requireProfile } from './common.js'
import { createAppStores } from './stores.js'

export interface CreatePlanInput {
  readonly profileId: string
  readonly ttlMinutes?: number
  readonly budgetCapYuan?: number
}

export interface CreatePlanResult {
  readonly plan: Plan
  readonly timedShutdownAt: string
  readonly onDeployFailure: OnDeployFailure
}

/** 用 Provider 静态能力校验并创建一份计划（纯本地，不打开浏览器）。 */
export async function createPlan(
  deps: AppDependencies,
  input: CreatePlanInput,
): Promise<CreatePlanResult> {
  const { planService } = createAppStores(deps)
  const profiles = await deps.loadProfiles()
  const profile = requireProfile(profiles, input.profileId)
  const provider = deps.readProviderCapabilities(profile.provider)
  const plan = await planService.createPlan({
    profile,
    provider,
    ...(input.ttlMinutes === undefined ? {} : { ttlMinutes: input.ttlMinutes }),
    ...(input.budgetCapYuan === undefined ? {} : { budgetCapYuan: input.budgetCapYuan }),
  })
  return {
    plan,
    timedShutdownAt: computeTimedShutdownAt(plan),
    onDeployFailure: profile.onDeployFailure,
  }
}

/** 列出计划视图。缺省只列生效计划；`all` 列出全部落盘计划。 */
export async function listPlans(
  deps: AppDependencies,
  options: { readonly status?: 'active' | 'all' } = {},
): Promise<{ readonly plans: readonly PlanView[] }> {
  const stores = createAppStores(deps)
  if (options.status === 'all') {
    const all = await stores.planStore.listAll()
    const views: PlanView[] = []
    for (const plan of all) {
      views.push(await stores.planService.showPlan(plan.id))
    }
    return { plans: views }
  }
  const active = await stores.planService.listActivePlans()
  const views: PlanView[] = []
  for (const plan of active) {
    views.push(await stores.planService.showPlan(plan.id))
  }
  return { plans: views }
}

/** 查看单份计划。文件缺失统一翻译成「计划不存在」。 */
export async function getPlanView(
  deps: AppDependencies,
  planId: string,
): Promise<PlanView> {
  const { planService } = createAppStores(deps)
  try {
    return await planService.showPlan(planId)
  } catch (error: unknown) {
    if (error instanceof StateFileMissingError) {
      throw new PlanInvalidError(`计划不存在：${planId}。请先通过 POST /v1/plans 创建计划。`)
    }
    throw error
  }
}

/**
 * 读取账户余额。只读控制台动作，不改变实例状态；必须显式调用。
 * 证据目录指到 runs 根：余额读取不产生截图。
 */
export async function readAccountBalance(deps: AppDependencies): Promise<number> {
  const stores = createAppStores(deps)
  const logDir = await stores.stateStore.resolve(RUNS_DIRECTORY)
  const session = await deps.openProvider({ logDir })
  try {
    return await session.provider.readBalance()
  } finally {
    await session.close()
  }
}
