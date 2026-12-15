import type { Profile } from '../../domain/profile.js'
import { ConfigError } from '../../errors.js'
import type { AppStores } from '../../app/stores.js'
import { createAppStores } from '../../app/stores.js'
import type { CliDependencies } from '../dependencies.js'
import { writeJson, writeLine } from '../output.js'

/** 每条命令共享的上下文：依赖与输出模式。 */
export interface CommandContext {
  readonly deps: CliDependencies
  /** 是否 `--json` 模式。true 时 stdout 只允许一个 JSON 对象。 */
  readonly json: boolean
}

/** 命令用到的存储与服务。别名指向共享应用层，避免 CLI 与 REST 两套装配。 */
export type CommandStores = AppStores

export function createCommandStores(context: CommandContext): CommandStores {
  return createAppStores(context.deps)
}

export { requireProfile } from '../../app/common.js'

/** 开机形态的人读写法。人读输出只做展示，取值本身不进这个函数。 */
export function formatPowerOnMode(mode: Profile['powerOnMode']): string {
  return mode === 'no-gpu' ? '无卡' : '有卡'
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
