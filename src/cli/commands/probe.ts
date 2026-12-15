import { probeInstance, type ProbeCommandOptions, type ProbeCommandResult } from '../../app/instances.js'
import { emitResult, type CommandContext } from './shared.js'

export {
  PROBE_EVIDENCE_DIRECTORY,
  PROBE_LOG_FILE,
  type ProbeCommandOptions,
  type ProbeCommandResult,
  type ProbeSession,
} from '../../app/instances.js'

/** `probe` 命令实现：业务在共享应用层，CLI 负责人读/JSON 输出。 */
export async function runProbeCommand(
  context: CommandContext,
  options: ProbeCommandOptions,
): Promise<void> {
  const payload: ProbeCommandResult = await probeInstance(context.deps, options)
  emitResult(context, payload, [
    `实例 ${payload.instanceId} 可达：true 退出码 0，耗时 ${String(payload.durationMs)} ms。`,
  ])
}
