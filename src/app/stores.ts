import type { AppDependencies } from '../app/dependencies.js'
import { createPlanService, type PlanService } from '../plan/plan-service.js'
import { createPlanStore, type PlanStore } from '../plan/plan-store.js'
import { createRunStore, type RunStore } from '../engine/run-store.js'
import { createLedgerStore, type LedgerStore } from '../state/ledger-store.js'
import type { StateStore } from '../state/ports.js'

/** 应用用例共享的存储与服务。全部由同一个状态存储装配，不各自 new。 */
export interface AppStores {
  readonly stateStore: StateStore
  readonly planStore: PlanStore
  readonly planService: PlanService
  readonly runs: RunStore
  readonly ledger: LedgerStore
}

export function createAppStores(deps: AppDependencies): AppStores {
  const stateStore = deps.createStateStore()
  const planStore = createPlanStore(stateStore)
  return {
    stateStore,
    planStore,
    planService: createPlanService({ plans: planStore, clock: deps.clock }),
    runs: createRunStore(stateStore),
    ledger: createLedgerStore(stateStore),
  }
}
