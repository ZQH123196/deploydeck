import { runPlanGuardLoop, type PlanGuardDependencies, type PlanGuardRoundReport } from '../guard/plan-guard.js'
import type { AppDependencies } from './dependencies.js'
import { DEFAULT_PLAN_GUARD_INTERVAL_MINUTES } from './guards.js'
import { createAppStores } from './stores.js'

export interface PlanGuardRunOptions {
  /** 巡检间隔，分钟。默认 5。 */
  readonly intervalMinutes?: number
  /** 每轮结束回调，供服务守护打进度日志。 */
  readonly onRound?: (roundReport: PlanGuardRoundReport, round: number) => void
  /** 服务守护传入：每轮在共享控制台页面的租约内执行。 */
  readonly withPageLease?: <Result>(action: () => Promise<Result>) => Promise<Result>
}

function buildGuardDeps(deps: AppDependencies): PlanGuardDependencies {
  const stores = createAppStores(deps)
  return {
    planStore: stores.planStore,
    runs: stores.runs,
    ledger: stores.ledger,
    stateStore: stores.stateStore,
    clock: deps.clock,
    logger: deps.logger,
    openProvider: async (providerOptions) => await deps.openProvider(providerOptions),
  }
}

/**
 * 跑一轮 plan-guard 巡检并返回报告。
 *
 * 余额告警阈值必须显式配置；缺失时启动期即抛 `ConfigError`，不猜默认值。
 */
export async function runPlanGuardOnce(deps: AppDependencies): Promise<PlanGuardRoundReport> {
  const balanceWarnBelowYuan = deps.readBalanceWarnBelowYuan()
  const report = await runPlanGuardLoop(buildGuardDeps(deps), {
    balanceWarnBelowYuan,
    intervalMs: DEFAULT_PLAN_GUARD_INTERVAL_MINUTES * 60_000,
    once: true,
  })
  if (report === null) {
    throw new Error('plan-guard 单轮巡检意外返回空结果。')
  }
  return report
}

/** 常驻循环：由服务进程内的守护装配调用，永不返回（出错/退出由上层处理）。 */
export async function runPlanGuardServiceLoop(
  deps: AppDependencies,
  options: PlanGuardRunOptions = {},
): Promise<void> {
  const balanceWarnBelowYuan = deps.readBalanceWarnBelowYuan()
  const intervalMinutes = options.intervalMinutes ?? DEFAULT_PLAN_GUARD_INTERVAL_MINUTES
  if (!Number.isInteger(intervalMinutes) || intervalMinutes <= 0) {
    throw new Error(`intervalMinutes 必须是正整数，当前值：${String(intervalMinutes)}`)
  }
  let round = 0
  await runPlanGuardLoop(buildGuardDeps(deps), {
    balanceWarnBelowYuan,
    intervalMs: intervalMinutes * 60_000,
    once: false,
    onRound: (roundReport) => {
      round += 1
      options.onRound?.(roundReport, round)
    },
    ...(options.withPageLease === undefined ? {} : { withPageLease: options.withPageLease }),
  })
}
