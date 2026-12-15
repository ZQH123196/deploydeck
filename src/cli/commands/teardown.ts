import { teardownPlan, type TeardownCommandResult } from '../../app/teardown.js'
import { formatYuan, writeJson, writeLine } from '../output.js'
import type { CommandContext } from './shared.js'

export {
  assertLedgerNotLost,
  type TeardownCommandResult,
} from '../../app/teardown.js'

/** `teardown <planId>`：业务在共享应用层，CLI 负责命令记录与输出。 */
export async function runTeardownCommand(
  context: CommandContext,
  planId: string,
): Promise<void> {
  const result = await teardownPlan(context.deps, planId)
  emitTeardownResult(context, result)
}

function emitTeardownResult(context: CommandContext, result: TeardownCommandResult): void {
  if (context.json) {
    writeJson(context.deps.stdout, result)
    return
  }
  writeLine(context.deps.stdout, `已销毁实例 ${result.instanceId}（计划 ${result.planId} 已关闭）`)
  if (result.ledgerEntry !== null) {
    writeLine(
      context.deps.stdout,
      `  账本：新增一行，金额 ${formatYuan(result.ledgerEntry.amountYuan)} 元` +
        `（单价 ${formatYuan(result.ledgerEntry.unitPriceYuanPerHour)} 元/时）`,
    )
  } else {
    writeLine(
      context.deps.stdout,
      `  账本：本次没有新增账本行。该实例的费用已在停机时刻 ${String(result.accountedStoppedAt)} 封口，` +
        '金额已记在计划已花费里。',
    )
  }
  writeLine(
    context.deps.stdout,
    `  计划已花费：${formatYuan(result.spentYuan)} / 上限 ${formatYuan(result.budgetCapYuan)} 元`,
  )
  if (result.budgetExhausted) {
    writeLine(context.deps.stdout, '  预算已用尽：本计划不能再发起 run。')
  }
}
