import { resolvePlanGuardEnabled, resolveProjectsDir } from '../config/paths.js'
import { loadProjects } from '../config/project-loader.js'
import type { AppDependencies } from '../app/dependencies.js'

export const DEFAULT_PLAN_GUARD_INTERVAL_MINUTES = 5
export const DEFAULT_IDLE_GUARD_INTERVAL_MINUTES = 5
export const IDLE_GUARD_BACKOFF_MINUTES = 60

/**
 * 在共享控制台页面的本轮租约内执行动作。
 *
 * 服务守护传入时会把租约的中止信号交给动作；动作应把它绑定到本轮的
 * provider/channel，租约超时或被 kill 时在下一个动作边界中止并还页。
 */
export type WithPageLease = <Result>(
  action: (signal: AbortSignal | undefined) => Promise<Result>,
) => Promise<Result>

export interface GuardedProjectStatus {
  readonly projectId: string
  readonly apps: readonly string[]
  readonly idleMinutes: number
}

export interface GuardsStatus {
  readonly planGuard: {
    readonly name: 'plan-guard'
    readonly enabled: boolean
    readonly defaultEnabled: false
    readonly intervalMinutes: number
    readonly balanceWarnBelowYuan: number | null
    readonly configValid: boolean
    readonly configError: string | null
    readonly mutationEndpoints: true
  }
  readonly idleGuard: {
    readonly name: 'idle-guard'
    readonly enabled: boolean
    readonly defaultEnabled: true
    readonly intervalMinutes: number
    readonly backoffMinutes: number
    readonly projects: readonly GuardedProjectStatus[]
    readonly configValid: boolean
    readonly configError: string | null
    readonly mutationEndpoints: true
  }
}

export interface GuardsStatusOptions {
  /** 测试/状态查询注入；缺省读 DEPLOYDECK_PLAN_GUARD_ENABLED。 */
  readonly planGuardEnabled?: boolean
}

/**
 * 只读的 guard 配置/状态查询：不启动/停止/触发任何守护，不改变默认关闭/常开行为。
 *
 * plan-guard 默认关闭；idle-guard 由项目是否声明 idleShutdown 决定是否有可巡检范围。
 * 配置非法只如实报告，不在查询端点里触发动作。
 */
export async function getGuardsStatus(
  deps: AppDependencies,
  options: GuardsStatusOptions = {},
): Promise<GuardsStatus> {
  const planGuardEnabled = options.planGuardEnabled ?? resolvePlanGuardEnabled()
  let balanceWarnBelowYuan: number | null = null
  let planError: string | null = null
  try {
    balanceWarnBelowYuan = deps.readBalanceWarnBelowYuan()
  } catch (error: unknown) {
    planError = error instanceof Error ? error.message : String(error)
  }

  let projects: GuardedProjectStatus[] = []
  let idleError: string | null = null
  try {
    const loaded = await loadProjects(resolveProjectsDir(deps.configDir))
    projects = loaded
      .filter((project) => project.idleShutdown !== undefined)
      .map((project) => ({
        projectId: project.id,
        apps: project.idleShutdown?.apps ?? [],
        idleMinutes: project.idleShutdown?.idleMinutes ?? 0,
      }))
  } catch (error: unknown) {
    idleError = error instanceof Error ? error.message : String(error)
  }

  return {
    planGuard: {
      name: 'plan-guard',
      enabled: planGuardEnabled,
      defaultEnabled: false,
      intervalMinutes: DEFAULT_PLAN_GUARD_INTERVAL_MINUTES,
      balanceWarnBelowYuan,
      configValid: planError === null,
      configError: planError,
      mutationEndpoints: true,
    },
    idleGuard: {
      name: 'idle-guard',
      enabled: idleError === null && projects.length > 0,
      defaultEnabled: true,
      intervalMinutes: DEFAULT_IDLE_GUARD_INTERVAL_MINUTES,
      backoffMinutes: IDLE_GUARD_BACKOFF_MINUTES,
      projects,
      configValid: idleError === null,
      configError: idleError,
      mutationEndpoints: true,
    },
  }
}

