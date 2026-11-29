import type { ActionKind, ActionOutcome } from '../../domain/action.js'
import type { PowerOnMode, Profile } from '../../domain/profile.js'
import { ConfigError } from '../../errors.js'
import { createLedgerStore, type LedgerStore } from '../../state/ledger-store.js'
import type { StateStore } from '../../state/ports.js'
import { createPlanService, type PlanService } from '../../plan/plan-service.js'
import { createPlanStore, type PlanStore } from '../../plan/plan-store.js'
import type { RunStore } from '../../engine/run-store.js'
import { createRunStore } from '../../engine/run-store.js'
import { createActionStore, type ActionStore } from '../../state/action-store.js'
import { beijingIso } from '../../util/time.js'
import type { CliDependencies } from '../dependencies.js'
import { writeJson, writeLine } from '../output.js'

/** 每条命令共享的上下文：依赖与输出模式。 */
export interface CommandContext {
  readonly deps: CliDependencies
  /** 是否 `--json` 模式。true 时 stdout 只允许一个 JSON 对象。 */
  readonly json: boolean
}

/** 命令用到的存储与服务。全部由状态存储装配，不从命令里各自 new。 */
export interface CommandStores {
  readonly stateStore: StateStore
  readonly planStore: PlanStore
  readonly planService: PlanService
  readonly runs: RunStore
  readonly ledger: LedgerStore
  readonly actions: ActionStore
}

export function createCommandStores(context: CommandContext): CommandStores {
  const stateStore = context.deps.createStateStore()
  const planStore = createPlanStore(stateStore)
  return {
    stateStore,
    planStore,
    planService: createPlanService({ plans: planStore, clock: context.deps.clock }),
    runs: createRunStore(stateStore),
    ledger: createLedgerStore(stateStore),
    actions: createActionStore(stateStore),
  }
}

/** 动作记录的入参。命令只给起点与结果，结束时刻与耗时可读钟算出。 */
export interface ActionRecordInput {
  readonly kind: ActionKind
  readonly instanceId: string
  /** 动作开始的毫秒时刻，取自 `deps.clock.now()`。 */
  readonly startedAtMs: number
  readonly outcome: ActionOutcome
  /** 开关机与切换才有：目标形态。 */
  readonly powerOnMode?: PowerOnMode
  /** 只有 `shell --` 才有：远端退出码。没拿到时为 null。 */
  readonly exitCode?: number | null
}

/**
 * 写一行动作记录。
 *
 * 判据：起止时刻取同一个钟（`deps.clock`），耗时由两者相减得到。
 * 不单独再取一次钟：两次取钟会得到三个互不一致的数字。
 */
export async function recordAction(
  context: CommandContext,
  input: ActionRecordInput,
): Promise<void> {
  const stores = createCommandStores(context)
  const finishedAtMs = context.deps.clock.now()
  await stores.actions.append({
    kind: input.kind,
    instanceId: input.instanceId,
    startedAt: beijingIso(new Date(input.startedAtMs)),
    finishedAt: beijingIso(new Date(finishedAtMs)),
    durationMs: Math.max(0, finishedAtMs - input.startedAtMs),
    outcome: input.outcome,
    ...(input.powerOnMode === undefined ? {} : { powerOnMode: input.powerOnMode }),
    ...(input.exitCode === undefined ? {} : { exitCode: input.exitCode }),
  })
}

/** 开机形态的人读写法。人读输出只做展示，取值本身不进这个函数。 */
export function formatPowerOnMode(mode: Profile['powerOnMode']): string {
  return mode === 'no-gpu' ? '无卡' : '有卡'
}

/** 按 id 取部署配置。找不到即抛错并列出可用 id，不猜。 */
export function requireProfile(profiles: readonly Profile[], profileId: string): Profile {
  const profile = profiles.find((candidate) => candidate.id === profileId)
  if (profile !== undefined) {
    return profile
  }
  const available = profiles.map((candidate) => candidate.id).join('、')
  throw new ConfigError(
    `部署配置不存在：${profileId}。` +
      (available.length > 0 ? `现有配置：${available}。` : '配置目录里没有任何部署配置。'),
  )
}

/** 正整数选项。非法即抛错，不猜默认值。 */
export function readPositiveIntegerOption(raw: string, optionName: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new ConfigError(`${optionName} 必须是正整数，当前值：${raw}`)
  }
  const value = Number(raw)
  if (value <= 0) {
    throw new ConfigError(`${optionName} 必须是正整数，当前值：${raw}`)
  }
  return value
}

/** 正数选项（金额可以是小数）。非法即抛错，不猜默认值。 */
export function readPositiveNumberOption(raw: string, optionName: string): number {
  const value = Number(raw)
  if (!Number.isFinite(value) || value <= 0) {
    throw new ConfigError(`${optionName} 必须是正数，当前值：${raw}`)
  }
  return value
}

/** JSON 模式写一个对象；人读模式写给定的文本行。两条路互斥。 */
export function emitResult(
  context: CommandContext,
  value: unknown,
  humanLines: readonly string[],
): void {
  if (context.json) {
    writeJson(context.deps.stdout, value)
    return
  }
  for (const line of humanLines) {
    writeLine(context.deps.stdout, line)
  }
}

/** 人读模式下写一行进度。JSON 模式下必须闭嘴：stdout 只能有那个 JSON 对象。 */
export function emitProgress(context: CommandContext, line: string): void {
  if (context.json) {
    return
  }
  writeLine(context.deps.stderr, line)
}

export function formatOnDeployFailure(onDeployFailure: Profile['onDeployFailure']): string {
  return onDeployFailure === 'keep-container' ? '保留容器' : '销毁容器'
}
