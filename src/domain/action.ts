import { z } from 'zod'
import { PowerOnModeSchema } from './profile.js'

/**
 * 动作记录：不带 `run` 的命令也留的一条轻量记录。
 *
 * 判据：`power`、`switch`、`shell --` 不改钱的账，所以不进账本。
 * 但它们的起止时刻与耗时是部署耗时报告的唯一自动来源，必须落盘。
 * 落点与字段口径见 `docs/state-layout.md` 第 2 节。
 */
export const ActionKindSchema = z.enum(['power', 'switch', 'shell'])
export type ActionKind = z.infer<typeof ActionKindSchema>

/** 动作终态。与 `Run` 的 `state` 同一套措辞：`succeeded` 与 `failed`。 */
export const ActionOutcomeSchema = z.enum(['succeeded', 'failed'])
export type ActionOutcome = z.infer<typeof ActionOutcomeSchema>

export const ActionRecordSchema = z.object({
  kind: ActionKindSchema,
  instanceId: z.string().min(1),
  /** 动作开始的北京时间 ISO 串。 */
  startedAt: z.string().min(1),
  /** 动作结束的北京时间 ISO 串。 */
  finishedAt: z.string().min(1),
  /** 起止之间的毫秒数。由两个时刻算出，不单独取钟。 */
  durationMs: z.number().int().nonnegative(),
  outcome: ActionOutcomeSchema,
  /** 开关机与切换才有：动作完成后的目标形态。 */
  powerOnMode: PowerOnModeSchema.optional(),
  /** 只有 `shell --` 才有：远端退出码。没拿到退出码时为 null。 */
  exitCode: z.number().int().nullable().optional(),
})

export type ActionRecord = z.infer<typeof ActionRecordSchema>
