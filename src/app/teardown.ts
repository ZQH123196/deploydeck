import type { AppDependencies } from '../app/dependencies.js'
import type { ConsoleInstanceSnapshot } from '../domain/instance.js'
import type { Plan, PlanState } from '../domain/plan.js'
import { RUNS_DIRECTORY } from '../engine/run-store.js'
import {
  HumanRequiredError,
  InstanceNotGoneError,
  PlanInvalidError,
  StateFileMissingError,
} from '../errors.js'
import {
  buildLedgerEntry,
  closePlanWithLedger,
  findInstanceEntry,
  markPlanEscalated,
  requireRunAccounting,
} from '../plan/settlement.js'
import type { LedgerEntry } from '../state/ledger.js'
import type { LedgerSnapshot } from '../state/ledger-store.js'
import { beijingIso } from '../util/time.js'
import { createAppStores, type AppStores } from './stores.js'
import {
  assertReleaseArchiveArchived,
  type ReleaseArchivePaths,
  type ReleaseArchiveGateResult,
} from './deploy-gates.js'

/** teardown 的结果形状。 */
export interface TeardownCommandResult {
  readonly planId: string
  readonly instanceId: string
  readonly state: PlanState
  readonly ledgerEntry: LedgerEntry | null
  readonly accountedStoppedAt: string | null
  readonly settledBeforeThisRun: boolean
  readonly spentYuan: number
  readonly budgetCapYuan: number
  readonly budgetExhausted: boolean
}

/** teardown 的可选门禁参数。默认 Fail Fast：未归档证据且未显式确认时拒绝释放。 */
export interface TeardownPlanOptions {
  /** 本机证据目录；服务层传入 DEPLOYDECK_DEPLOY_DIR。 */
  readonly evidenceDir?: string
  /** 显式归档路径；省略时在证据目录里按内容识别。 */
  readonly archive?: ReleaseArchivePaths
  /** 显式确认在归档缺失时仍允许释放。 */
  readonly confirmReleaseWithoutArchive?: boolean
}

/**
 * 销毁计划绑定实例，确认消失后记账并关闭计划。
 *
 * 同步完成：沿用既有 teardown 语义（实例从列表消失才算成功，未消失转 ESCALATED）。
 * 账本每封口一行同步投影回计划 spentYuan。
 */
export async function teardownPlan(
  deps: AppDependencies,
  planId: string,
  options: TeardownPlanOptions = {},
): Promise<TeardownCommandResult> {
  const stores = createAppStores(deps)
  const plan = await readPlanForTeardown(stores, planId)
  const instanceId = plan.instanceId
  if (instanceId === null) {
    throw new PlanInvalidError(
      `计划 ${planId} 没有绑定实例，没有可销毁的对象。` +
        '只有执行过 run 的计划才会绑定实例。',
    )
  }
  const runs = await stores.runs.listForPlan(planId)
  const run = [...runs].reverse().find((candidate) => candidate.instanceId === instanceId)
  if (run === undefined) {
    throw new HumanRequiredError(
      `计划 ${planId} 绑定了实例 ${instanceId}，但状态目录里找不到绑定该实例的执行记录，` +
        '无法取到账本需要的实例到手时刻、规格与单价。未做任何销毁动作。' +
        '请人工核对状态目录的 runs/ 后重试。',
    )
  }
  const ledgerSnapshot = await stores.ledger.readSnapshot()
  assertLedgerNotLost(plan, ledgerSnapshot)
  const existingEntry = await findInstanceEntry(stores.ledger, planId, instanceId)
  const accounting = existingEntry === null ? requireRunAccounting(run) : null
  // 释放前门禁：本机证据目录必须已归档本轮 sglang Decode 原始日志与采样 JSONL。
  // 默认 Fail Fast；只有显式确认标记才允许越过。门禁在任何控制台动作之前，失败时零销毁动作。
  const releaseArchiveGate: ReleaseArchiveGateResult = await assertReleaseArchiveArchived({
    ...(options.evidenceDir === undefined ? {} : { evidenceDir: options.evidenceDir }),
    ...(options.archive === undefined ? {} : { archive: options.archive }),
    ...(options.confirmReleaseWithoutArchive === undefined
      ? {}
      : { confirmReleaseWithoutArchive: options.confirmReleaseWithoutArchive }),
  })
  if (releaseArchiveGate.mode === 'confirmed-without-archive') {
    deps.logger.warn('teardown.release_archive.overridden', {
      planId,
      instanceId,
      runId: run.id,
      evidenceDir: releaseArchiveGate.evidenceDir,
    })
  } else {
    deps.logger.info('teardown.release_archive.verified', {
      planId,
      instanceId,
      runId: run.id,
      evidenceDir: releaseArchiveGate.evidenceDir,
      sglangDecodeLogPaths: releaseArchiveGate.sglangDecodeLogPaths,
      samplerJsonlPaths: releaseArchiveGate.samplerJsonlPaths,
    })
  }
  const logDir = await stores.stateStore.resolve(`${RUNS_DIRECTORY}/${run.id}`)
  return await deps.withProvider(logDir, async (provider) => {
    const snapshots = await provider.listInstances({ refresh: true })
    const snapshot = snapshots.find((candidate) => candidate.instanceId === instanceId)
    if (snapshot === undefined) {
      if (existingEntry === null) {
        throw new HumanRequiredError(
          `实例 ${instanceId} 已不在控制台实例列表里，但账本没有它的记录，无法确定停止时刻与金额。` +
            `计划 ${planId} 保持原状态，未做任何改动。请人工核对账本与状态目录。`,
        )
      }
      const closed = await closePlanWithLedger(stores, planId, instanceId, null)
      recordTeardownClosed(deps, planId, instanceId, run.id, closed)
      return teardownResult(planId, instanceId, closed)
    }
    const outcome = await provider.destroy(instanceId)
    if (outcome.state === 'escalated') {
      await markPlanEscalated(stores, planId)
      throw new InstanceNotGoneError(
        `销毁实例 ${instanceId} 未确认消失：${outcome.reason}。` +
          `计划 ${planId} 已标记为 ESCALATED，钱可能还在烧，请立即在控制台确认。`,
      )
    }
    const entry =
      accounting === null
        ? null
        : buildLedgerEntry({
            planId,
            runId: run.id,
            instanceId,
            ...accounting,
            stoppedAt: beijingIso(new Date(deps.clock.now())),
          })
    const closed = await closePlanWithLedger(stores, planId, instanceId, entry)
    recordTeardownClosed(deps, planId, instanceId, run.id, closed)
    return teardownResult(planId, instanceId, closed)
  }, { traceLabel: 'teardown' })
}

function teardownResult(
  planId: string,
  instanceId: string,
  closed: Awaited<ReturnType<typeof closePlanWithLedger>>,
): TeardownCommandResult {
  const settledBeforeThisRun = closed.writtenEntry === null
  return {
    planId,
    instanceId,
    state: closed.plan.state,
    ledgerEntry: closed.writtenEntry,
    accountedStoppedAt: settledBeforeThisRun ? (closed.existingEntry?.stoppedAt ?? null) : null,
    settledBeforeThisRun,
    spentYuan: closed.plan.spentYuan,
    budgetCapYuan: closed.plan.budgetCapYuan,
    budgetExhausted: closed.plan.spentYuan >= closed.plan.budgetCapYuan,
  }
}

function recordTeardownClosed(
  deps: AppDependencies,
  planId: string,
  instanceId: string,
  runId: string,
  closed: Awaited<ReturnType<typeof closePlanWithLedger>>,
): void {
  deps.logger.info('teardown.closed', {
    planId,
    instanceId,
    runId,
    wroteLedgerEntry: closed.writtenEntry !== null,
    amountYuan: closed.writtenEntry === null ? 0 : closed.writtenEntry.amountYuan,
    accountedStoppedAt: closed.writtenEntry?.stoppedAt ?? closed.existingEntry?.stoppedAt ?? null,
    spentYuan: closed.plan.spentYuan,
    budgetExhausted: closed.plan.spentYuan >= closed.plan.budgetCapYuan,
  })
}

export function assertLedgerNotLost(plan: Plan, snapshot: LedgerSnapshot): void {
  if (snapshot.status !== 'missing' || plan.spentYuan === 0) {
    return
  }
  throw new HumanRequiredError(
    `计划 ${plan.id} 的 spentYuan 已是 ${String(plan.spentYuan)} 元，说明至少发生过一次账本结算，` +
      '但状态目录里没有账本文件 ledger.jsonl。账本丢失时无法判断这台实例是否已经记账，' +
      '继续结算会重复记账。未做任何销毁动作。请人工恢复账本或核对实例的生命周期后处理。',
  )
}

async function readPlanForTeardown(stores: AppStores, planId: string): Promise<Plan> {
  let plan: Plan
  try {
    plan = await stores.planStore.read(planId)
  } catch (error: unknown) {
    if (error instanceof StateFileMissingError) {
      throw new PlanInvalidError(`计划不存在：${planId}。请先通过 POST /v1/plans 创建计划。`)
    }
    throw error
  }
  if (plan.state === 'closed') {
    throw new PlanInvalidError(`计划 ${planId} 已关闭，没有可销毁的实例。`)
  }
  return plan
}

export type { ConsoleInstanceSnapshot }
