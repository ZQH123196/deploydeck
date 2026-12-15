import type { PlanState } from '../../domain/plan.js'
import {
  createPlan,
  getPlanView,
  listPlans,
  readAccountBalance,
} from '../../app/plans.js'
import type { PlanView } from '../../plan/plan-service.js'
import { minutesBetweenIso } from '../../util/time.js'
import { formatNumber, formatYuan, writeJson, writeLine, writeTable } from '../output.js'
import {
  emitResult,
  formatOnDeployFailure,
  readPositiveIntegerOption,
  readPositiveNumberOption,
  type CommandContext,
} from './shared.js'

export interface PlanShowCommandOptions {
  readonly balance: boolean
}

export interface PlanCreateCommandOptions {
  readonly profile: string
  readonly ttl?: string
  readonly budget?: string
}

/** `plan create`：CLI 负责解析字符串选项，业务创建走共享用例层。 */
export async function runPlanCreateCommand(
  context: CommandContext,
  options: PlanCreateCommandOptions,
): Promise<void> {
  const result = await createPlan(context.deps, {
    profileId: options.profile,
    ...(options.ttl === undefined
      ? {}
      : { ttlMinutes: readPositiveIntegerOption(options.ttl, '--ttl') }),
    ...(options.budget === undefined
      ? {}
      : { budgetCapYuan: readPositiveNumberOption(options.budget, '--budget') }),
  })
  const { plan, timedShutdownAt } = result

  emitResult(
    context,
    { plan, timedShutdownAt, onDeployFailure: result.onDeployFailure },
    [
      `已创建计划 ${plan.id}`,
      `  部署配置：${plan.profileId}`,
      `  过期时刻：${plan.expiresAt}`,
      `  平台定时关机：${timedShutdownAt}`,
      `  失败策略：${formatOnDeployFailure(result.onDeployFailure)}`,
      `  时长：${formatNumber(minutesBetweenIso(plan.createdAt, plan.expiresAt))} 分钟`,
      `  预算上限：${formatYuan(plan.budgetCapYuan)} 元`,
    ],
  )
}

/** `plan show [planId]`：展示逻辑与共享用例分离；余额按需显式读取。 */
export async function runPlanShowCommand(
  context: CommandContext,
  planId: string | undefined,
  options: PlanShowCommandOptions,
): Promise<void> {
  const balanceYuan = options.balance ? await readAccountBalance(context.deps) : null

  if (planId === undefined) {
    const { plans } = await listPlans(context.deps, { status: 'active' })
    const views: PlanView[] = [...plans]
    if (context.json) {
      writeJson(context.deps.stdout, { plans: views, balanceYuan })
      return
    }
    if (views.length === 0) {
      writeLine(context.deps.stdout, '没有生效中的计划。用 plan create 创建一份。')
      writeLine(context.deps.stdout, formatBalanceLine(balanceYuan))
      return
    }
    writeTable(
      context.deps.stdout,
      ['计划ID', '部署配置', '剩余(分)', '过期时刻', '定时关机', '已花费(元)', '预算余量(元)'],
      views.map((view) => [
        view.plan.id,
        view.plan.profileId,
        String(Math.floor(view.remainingMinutes)),
        view.plan.expiresAt,
        view.timedShutdownAt,
        formatYuan(view.spentYuan),
        formatYuan(view.remainingBudgetYuan),
      ]),
    )
    writeLine(context.deps.stdout, formatBalanceLine(balanceYuan))
    return
  }

  const view = await getPlanView(context.deps, planId)
  emitResult(
    context,
    { ...view, balanceYuan },
    [
      `计划：${view.plan.id}`,
      `  状态：${formatPlanState(view.state)}`,
      `  部署配置：${view.plan.profileId}`,
      `  创建时刻：${view.plan.createdAt}`,
      `  过期时刻：${view.plan.expiresAt}`,
      `  剩余：${String(Math.floor(view.remainingMinutes))} 分钟`,
      `  平台定时关机：${view.timedShutdownAt}`,
      `  已花费：${formatYuan(view.spentYuan)} 元`,
      `  预算余量：${formatYuan(view.remainingBudgetYuan)} 元`,
      `  绑定实例：${view.plan.instanceId ?? '-'}`,
      `  ${formatBalanceLine(balanceYuan)}`,
    ],
  )
}

function formatBalanceLine(balanceYuan: number | null): string {
  return balanceYuan === null
    ? '账户余额：未读取（加 --balance 读取）'
    : `账户余额：${formatYuan(balanceYuan)} 元`
}

export function formatPlanState(state: PlanState): string {
  if (state === 'active') {
    return '生效中'
  }
  if (state === 'closed') {
    return '已关闭'
  }
  if (state === 'expired') {
    return '已过期'
  }
  if (state === 'stopped-pending-settlement') {
    return '已停机·待结算（钱已停，账未结）'
  }
  return 'ESCALATED（需人工确认，钱可能还在烧）'
}
