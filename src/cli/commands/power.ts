import type { PowerOnMode } from '../../console/ports.js'
import { powerInstance, type PowerCommandOptions, type PowerCommandResult } from '../../app/instances.js'
import { writeJson, writeLine } from '../output.js'
import { formatPowerOnMode, type CommandContext } from './shared.js'

export {
  POWER_EVIDENCE_DIRECTORY,
  matchesTargetPowerOnMode,
  resolvePowerOnModeOverride,
  type PowerAction,
  type PowerCommandOptions,
  type PowerCommandResult,
} from '../../app/instances.js'

/** `power` 命令实现：业务在共享应用层，CLI 负责命令记录与输出。 */
export async function runPowerCommand(
  context: CommandContext,
  options: PowerCommandOptions,
): Promise<void> {
  try {
    const result = await powerInstance(context.deps, options)
    context.deps.commandJournal?.note({ powerOnMode: result.powerOnMode })
    emitPowerResult(context, result)
  } catch (error) {
    const noteMode: PowerOnMode | null = options.modeOverride
    if (noteMode !== null) {
      context.deps.commandJournal?.note({ powerOnMode: noteMode })
    }
    throw error
  }
}

function emitPowerResult(context: CommandContext, result: PowerCommandResult): void {
  if (context.json) {
    writeJson(context.deps.stdout, result)
    return
  }
  const actionText = result.action === 'on' ? '开机' : '关机'
  writeLine(
    context.deps.stdout,
    `实例 ${result.instanceId} ${actionText}完成：目标形态${formatPowerOnMode(result.powerOnMode)}，` +
      `当前状态「${result.statusRaw}」。`,
  )
}
