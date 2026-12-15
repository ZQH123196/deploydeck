import type { AppDependencies } from '../app/dependencies.js'
import type { ConsoleInstanceSnapshot } from '../domain/instance.js'
import type { Plan, PlanState } from '../domain/plan.js'
import { RUNS_DIRECTORY } from '../engine/run-store.js'
import {
  DEFAULT_POWER_ON_MODE,
  readObservedPrice,
  resolvePriceSlot,
  type PriceSlot,
} from '../plan/price-cache.js'
import type { LedgerEntry } from '../state/ledger.js'
import type { LedgerSnapshot } from '../state/ledger-store.js'
import { beijingIso, minutesBetweenIso } from '../util/time.js'
import { createAppStores, type AppStores } from './stores.js'

/** 状态查询一份计划的展示值。字段名直接进输出。 */
export interface StatusPlanView {
  readonly planId: string
  readonly profileId: string
  readonly state: PlanState
  readonly expiresAt: string
  readonly remainingMinutes: number
  readonly instanceId: string | null
  readonly instanceStatus: string | null
  readonly instanceStatusRaw: string | null
  readonly gpuSpec: string | null
  readonly unitPriceYuanPerHour: number | null
  readonly spentYuan: number
  readonly budgetCapYuan: number
}

/** 状态查询的输出形状。 */
export interface StatusCommandResult {
  readonly plans: readonly StatusPlanView[]
  readonly ledger: {
    readonly status: 'missing' | 'present'
    readonly entryCount: number
    readonly recentEntries: readonly LedgerEntry[]
  }
}

const LEDGER_RECENT_LIMIT = 5

/**
 * 读全部生效计划、绑定实例、当前状态、单价与账本摘要。
 *
 * 只读：不写状态目录；有生效计划时才打开控制台，且经由既有 provider/listInstances，
 * 控制台访问仍走共享访问闸门。
 */
export async function getStatus(deps: AppDependencies): Promise<StatusCommandResult> {
  const stores = createAppStores(deps)
  const plans = await stores.planService.listActivePlans()
  const ledgerSnapshot = await stores.ledger.readSnapshot()
  const ledgerEntries = ledgerSnapshot.status === 'present' ? ledgerSnapshot.entries : []
  const snapshots = plans.length === 0 ? [] : await readInstanceSnapshots(deps, stores)

  const views: StatusPlanView[] = []
  for (const plan of plans) {
    views.push(await buildPlanView(deps, stores, plan, snapshots))
  }
  return {
    plans: views,
    ledger: {
      status: ledgerSnapshot.status,
      entryCount: ledgerEntries.length,
      recentEntries: ledgerEntries.slice(-LEDGER_RECENT_LIMIT),
    },
  }
}

async function readInstanceSnapshots(
  deps: AppDependencies,
  stores: AppStores,
): Promise<readonly ConsoleInstanceSnapshot[]> {
  // 状态查询是只读动作：不开 trace 时不创建任何证据目录，保持旧行为。
  const logDir =
    deps.traceEnabled === true
      ? await deps.commandEvidenceDir('status', 'console')
      : await stores.stateStore.resolve(RUNS_DIRECTORY)
  return await deps.withProvider(
    logDir,
    async (provider) => provider.listInstances({ refresh: true }),
    { traceLabel: 'status' },
  )
}

async function buildPlanView(
  deps: AppDependencies,
  stores: AppStores,
  plan: Plan,
  snapshots: readonly ConsoleInstanceSnapshot[],
): Promise<StatusPlanView> {
  const snapshot =
    plan.instanceId === null
      ? undefined
      : snapshots.find((candidate) => candidate.instanceId === plan.instanceId)
  const priceSlot: PriceSlot =
    snapshot?.noGpuMode === true || snapshot?.noGpuMode === false
      ? resolvePriceSlot({ powerOnMode: DEFAULT_POWER_ON_MODE, instanceNoGpuMode: snapshot.noGpuMode })
      : DEFAULT_POWER_ON_MODE
  const observation = await readObservedPrice(stores.stateStore, plan.profileId, priceSlot)
  const remainingMinutes = Math.max(
    0,
    Math.floor(minutesBetweenIso(beijingIso(new Date(deps.clock.now())), plan.expiresAt)),
  )
  return {
    planId: plan.id,
    profileId: plan.profileId,
    state: plan.state,
    expiresAt: plan.expiresAt,
    remainingMinutes,
    instanceId: plan.instanceId,
    instanceStatus: snapshot?.status ?? null,
    instanceStatusRaw: snapshot?.statusRaw ?? null,
    gpuSpec: snapshot?.gpuSpec ?? null,
    unitPriceYuanPerHour: observation?.unitPriceYuanPerHour ?? null,
    spentYuan: plan.spentYuan,
    budgetCapYuan: plan.budgetCapYuan,
  }
}

/** 保持导出兼容（旧类型引用）。 */
export type { LedgerSnapshot }
