import { getStatus } from '../../app/status.js'
import { formatNullable, formatYuan, writeJson, writeLine, writeTable } from '../output.js'
import type { CommandContext } from './shared.js'

export {
  type StatusCommandResult,
  type StatusPlanView,
} from '../../app/status.js'

/** `status`：CLI 只负责把共享用例结果按人读/JSON 输出。 */
export async function runStatusCommand(context: CommandContext): Promise<void> {
  const result = await getStatus(context.deps)

  if (context.json) {
    writeJson(context.deps.stdout, result)
    return
  }

  if (result.plans.length === 0) {
    writeLine(context.deps.stdout, '没有生效中的计划。用 plan create 创建一份。')
  } else {
    writeTable(
      context.deps.stdout,
      ['计划ID', '部署配置', '实例', '实例状态', '单价(元/时)', '已花费(元)', '预算(元)', '剩余(分)'],
      result.plans.map((view) => [
        view.planId,
        view.profileId,
        formatNullable(view.instanceId),
        formatNullable(view.instanceStatusRaw),
        view.unitPriceYuanPerHour === null ? '-' : formatYuan(view.unitPriceYuanPerHour),
        formatYuan(view.spentYuan),
        formatYuan(view.budgetCapYuan),
        String(view.remainingMinutes),
      ]),
    )
  }

  writeLine(context.deps.stdout, formatLedgerSummary(result.ledger))
  if (result.ledger.recentEntries.length > 0) {
    writeTable(
      context.deps.stdout,
      ['计划', '执行', '实例', '规格', '金额(元)'],
      result.ledger.recentEntries.map((entry) => [
        entry.planId,
        entry.runId,
        entry.instanceId,
        entry.gpuSpec,
        formatYuan(entry.amountYuan),
      ]),
    )
  }
}

function formatLedgerSummary(ledger: {
  readonly status: 'missing' | 'present'
  readonly entryCount: number
  readonly recentEntries: readonly unknown[]
}): string {
  if (ledger.status === 'missing') {
    return '账本：文件不存在（状态目录里没有 ledger.jsonl；可能尚未结算过，也可能文件被删除）'
  }
  return `账本：${String(ledger.entryCount)} 行（最近 ${String(ledger.recentEntries.length)} 行见下）`
}
