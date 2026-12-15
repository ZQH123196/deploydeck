import {
  switchInstance,
  type SwitchCommandOptions,
  type SwitchCommandResult,
} from '../../app/instances.js'
import { writeJson, writeLine } from '../output.js'
import { formatPowerOnMode, type CommandContext } from './shared.js'

export {
  SWITCH_EVIDENCE_DIRECTORY,
  switchInstanceForm,
  type SwitchCommandOptions,
  type SwitchCommandResult,
  type SwitchPowerPorts,
} from '../../app/instances.js'

/** `switch` 命令实现：业务在共享应用层，CLI 负责命令记录与输出。 */
export async function runSwitchCommand(
  context: CommandContext,
  options: SwitchCommandOptions,
): Promise<void> {
  try {
    const result = await switchInstance(context.deps, options)
    context.deps.commandJournal?.note({ powerOnMode: result.targetMode })
    emitSwitchResult(context, result)
  } catch (error) {
    context.deps.commandJournal?.note({ powerOnMode: options.targetMode })
    throw error
  }
}

function emitSwitchResult(context: CommandContext, result: SwitchCommandResult): void {
  if (context.json) {
    writeJson(context.deps.stdout, result)
    return
  }
  writeLine(
    context.deps.stdout,
    `实例 ${result.instanceId} 已切换到${formatPowerOnMode(result.targetMode)}形态：` +
      `当前状态「${result.statusRaw}」。实例 ID 未变，未做任何销毁动作。`,
  )
}
