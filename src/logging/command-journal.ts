import { randomUUID } from 'node:crypto'
import type {
  CommandOrigin,
  CommandOutcome,
  CommandPage,
} from '../domain/command-journal.js'
import type { PowerOnMode } from '../domain/profile.js'
import { DeploydeckError, EXIT_HUMAN_REQUIRED, EXIT_OK, type ExitCode } from '../errors.js'
import type { CommandJournalStore } from '../state/command-journal-store.js'
import { beijingIso } from '../util/time.js'

/**
 * 命令记录的切面。
 *
 * 位置判据：`executeCommand` 是本地与服务共用的唯一入口，切面包在它外层。
 * 一个出口覆盖全部命令，不需要每条命令自己记。
 *
 * 记录分两行：开始行先落盘，再执行命令。这样进程被杀也能看到跑到哪一步。
 */

/** 凭据值被替换成的占位符。 */
export const REDACTED_VALUE = '***'

/**
 * 要抹掉值的开关名。
 *
 * 判据：值本身是凭据，记录里只允许留引用名。按开关名判断，不猜值内容。
 */
const SENSITIVE_FLAG = /^--[a-z0-9-]*(?:password|passwd|token|secret|key|passphrase)$/i

/** 抹掉 `--password xxx` 与 `--password=xxx` 里的值。 */
export function redactArgv(argv: readonly string[]): string[] {
  const redacted: string[] = []
  let redactNext = false
  for (const argument of argv) {
    if (redactNext) {
      redacted.push(REDACTED_VALUE)
      redactNext = false
      continue
    }
    const separatorIndex = argument.indexOf('=')
    const flag = separatorIndex === -1 ? argument : argument.slice(0, separatorIndex)
    if (!flag.startsWith('--') || !SENSITIVE_FLAG.test(flag)) {
      redacted.push(argument)
      continue
    }
    if (separatorIndex === -1) {
      redacted.push(argument)
      redactNext = true
      continue
    }
    redacted.push(`${flag}=${REDACTED_VALUE}`)
  }
  return redacted
}

/** 命令执行时补进结束行的字段。只有对得上的命令才给。 */
export interface CommandJournalNote {
  /** 远端进程的退出码。`shell --` 才有。 */
  readonly remoteExitCode?: number | null
  /** 动作完成后的目标形态。开关机与切换才有。 */
  readonly powerOnMode?: PowerOnMode
}

/** 服务才知道的结论：超时与被 kill 在执行收尾之后才能判定。 */
export interface CommandOutcomeHint {
  readonly outcome: CommandOutcome
  readonly detail: string
}

export interface CommandJournalBeginInput {
  readonly command: string
  readonly argv: readonly string[]
  readonly cwd: string
}

export interface CommandJournalFinishInput {
  readonly exitCode: ExitCode
  /** 命令抛出的错误。没有抛错时不传。 */
  readonly error?: unknown
  /**
   * 调用方已经判定的结论。给了就用它，不再按错误类型推导。
   *
   * 判据：参数错误这类用法错误不是崩溃，调用方比这里更清楚它是什么。
   */
  readonly hint?: CommandOutcomeHint
}

export interface CommandJournal {
  /** 写开始行。已有未收尾的记录即抛错。 */
  begin(input: CommandJournalBeginInput): Promise<void>
  /**
   * 补字段。没有正在收尾的记录时什么也不做。
   *
   * 判据：命令实现可以脱离 `executeCommand` 被直接调用（验收用例就这么调）。
   * 那种调用不产生命令记录，补字段自然无处可写。
   */
  note(note: CommandJournalNote): void
  /** 写结束行。没有开始过即抛错。 */
  finish(input: CommandJournalFinishInput): Promise<void>
}

export interface CommandJournalOptions {
  readonly store: CommandJournalStore
  /** 注入时钟，毫秒。 */
  readonly now: () => number
  readonly origin: CommandOrigin
  /** 当前页面。命令执行过程中页面可能才被创建，所以每次调用都重读。 */
  readonly page: () => CommandPage | null
  /** 服务给的中止结论。到收尾时求值。 */
  readonly outcomeHint?: () => CommandOutcomeHint | null
  readonly pid?: number
  readonly idFactory?: () => string
}

interface ActiveCommand {
  readonly id: string
  readonly command: string
  readonly startedAtMs: number
  readonly notes: CommandJournalNote
}

interface Conclusion {
  readonly outcome: CommandOutcome
  readonly errorCode: string | null
  readonly detail: string | null
}

/** 从错误与退出码得结论。服务给了中止结论就用它，那比退出码更准。 */
function conclude(
  input: CommandJournalFinishInput,
  hint: CommandOutcomeHint | null,
): Conclusion {
  if (hint !== null) {
    return {
      outcome: hint.outcome,
      errorCode: errorCodeOf(input.error),
      detail: hint.detail,
    }
  }
  // 帮助与版本走 commander 的异常出口，退出码仍是 0。它们不算失败。
  if (input.error === undefined || input.exitCode === EXIT_OK) {
    return { outcome: 'succeeded', errorCode: null, detail: null }
  }
  if (input.error instanceof DeploydeckError) {
    return {
      outcome: input.exitCode === EXIT_HUMAN_REQUIRED ? 'human-required' : 'failed',
      errorCode: input.error.code,
      detail: input.error.message,
    }
  }
  // 非 DeploydeckError 说明有未预料的异常穿透到这里。单独一档，便于排查。
  return {
    outcome: 'crashed',
    errorCode: null,
    detail: input.error instanceof Error ? input.error.message : String(input.error),
  }
}

function errorCodeOf(error: unknown): string | null {
  return error instanceof DeploydeckError ? error.code : null
}

export function createCommandJournal(options: CommandJournalOptions): CommandJournal {
  const pid = options.pid ?? process.pid
  const idFactory = options.idFactory ?? randomUUID
  let active: ActiveCommand | null = null

  return {
    begin: async (input) => {
      if (active !== null) {
        throw new Error(`命令记录尚未收尾：${active.command}`)
      }
      const startedAtMs = options.now()
      const id = idFactory()
      await options.store.append({
        phase: 'start',
        id,
        at: beijingIso(new Date(startedAtMs)),
        command: input.command,
        argv: redactArgv(input.argv),
        origin: options.origin,
        cwd: input.cwd,
        pid,
        page: options.page(),
      })
      active = { id, command: input.command, startedAtMs, notes: {} }
    },

    note: (note) => {
      if (active === null) {
        return
      }
      Object.assign(active.notes, note)
    },

    finish: async (input) => {
      const command = active
      if (command === null) {
        throw new Error('命令记录没有开始行，不能写结束行')
      }
      active = null
      const finishedAtMs = options.now()
      const hint = input.hint ?? options.outcomeHint?.() ?? null
      const conclusion = conclude(input, hint)
      await options.store.append({
        phase: 'end',
        id: command.id,
        at: beijingIso(new Date(finishedAtMs)),
        command: command.command,
        durationMs: Math.max(0, finishedAtMs - command.startedAtMs),
        exitCode: input.exitCode,
        outcome: conclusion.outcome,
        errorCode: conclusion.errorCode,
        detail: conclusion.detail,
        page: options.page(),
        ...(command.notes.remoteExitCode === undefined
          ? {}
          : { remoteExitCode: command.notes.remoteExitCode }),
        ...(command.notes.powerOnMode === undefined
          ? {}
          : { powerOnMode: command.notes.powerOnMode }),
      })
    },
  }
}
