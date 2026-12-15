import type { InstanceStatusProbe } from '../console/instance-list.js'
import type { AppDependencies } from '../app/dependencies.js'
import { InstanceNotRunningError } from '../errors.js'
import type { SshExecResult } from '../ssh/ports.js'

/** 交互式终端证据目录名（Shell 命令沿用）。 */
export const SHELL_EVIDENCE_DIRECTORY = 'shell'

/** 非交互命令完整输出落盘文件名。 */
export const SHELL_COMMAND_OUTPUT_FILE = 'command.log'

/** 非交互命令超时，秒。 */
export const SHELL_COMMAND_TIMEOUT_SECONDS = 600

/** 终端类型。 */
export const DEFAULT_COMMAND_TERM = 'xterm-256color'

/** 把一个字符串包成单引号形式，供 POSIX shell 逐字还原。 */
export function shellQuote(raw: string): string {
  return `'${raw.split("'").join(`'\\''`)}'`
}

/** 远端要执行的完整命令行：命令原文包进交互 shell（读 ~/.bashrc）。 */
export function loginShellCommand(rawCommand: string): string {
  return `bash -ic ${shellQuote(rawCommand)} 2>/dev/null`
}

/** 实例状态不是运行中时的错误构造。 */
export function requireRunningInstance(probe: InstanceStatusProbe): InstanceStatusProbe {
  if (probe.status !== 'running') {
    throw new InstanceNotRunningError(probe.instanceId, probe.statusRaw)
  }
  return probe
}

export interface ExecNonInteractiveResult {
  readonly remoteCommand: string
  readonly result: SshExecResult
  readonly logPath: string
}

/**
 * 非交互命令执行共享用例：只连运行中实例，经同一 openShell 凭据/known-hosts 打开
 * 数据面 exec，命令包进交互 shell，完整输出由 SSH 通道写入 logPath。
 */
export async function execNonInteractiveCommand(
  deps: AppDependencies,
  options: {
    readonly instanceId: string
    readonly command: string
    readonly timeoutSeconds: number
    readonly logPath: string
    readonly term: string
  },
): Promise<ExecNonInteractiveResult> {
  const session = await deps.openShell({
    logDir: deps.stateDir,
    term: options.term,
    instanceId: options.instanceId,
  })
  try {
    requireRunningInstance(await session.readInstanceStatus(options.instanceId))
    const remoteCommand = loginShellCommand(options.command)
    const result = await session.exec(options.instanceId, remoteCommand, {
      timeoutSeconds: options.timeoutSeconds,
      logPath: options.logPath,
    })
    return { remoteCommand, result, logPath: options.logPath }
  } finally {
    await session.close()
  }
}
