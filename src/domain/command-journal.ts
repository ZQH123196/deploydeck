import { z } from 'zod'
import { PowerOnModeSchema } from './profile.js'

/**
 * 命令记录：一行开始、一行结束，两行用 `id` 配对。
 *
 * 判据（ADR-0006）：
 * - 所有命令都记，不分本地与服务，不分读与写。
 * - 开始行先落盘，再执行命令。进程被杀也能看到跑到哪一步。
 * - 只追加，不改写。记录的是「发生过什么」。
 * - `argv` 里的凭据值只落占位符。
 */
export const CommandOriginSchema = z.enum(['service', 'cli'])
export type CommandOrigin = z.infer<typeof CommandOriginSchema>

/** 命令终态。措辞与 `Run` 的状态对齐，另加中止、超时与崩溃三种。 */
export const CommandOutcomeSchema = z.enum([
  'succeeded',
  'failed',
  'human-required',
  'timeout',
  'aborted',
  'crashed',
])
export type CommandOutcome = z.infer<typeof CommandOutcomeSchema>

/** 命令用到的控制台页面。没有页面的命令记 null。 */
export const CommandPageSchema = z.object({
  /** 浏览器标签页标识。 */
  targetId: z.string().min(1),
  /** 页面地址。 */
  url: z.string().min(1),
})
export type CommandPage = z.infer<typeof CommandPageSchema>

export const CommandStartRecordSchema = z.object({
  phase: z.literal('start'),
  /** 与结束行配对的标识。 */
  id: z.string().min(1),
  /** 开始时刻，北京时间 ISO 串。 */
  at: z.string().min(1),
  /** 命令名。没有位置参数时为空串：那次调用显示的是帮助。 */
  command: z.string(),
  /** 完整参数。凭据值已替换为占位符。 */
  argv: z.array(z.string()),
  origin: CommandOriginSchema,
  /** 发起进程的工作目录。 */
  cwd: z.string(),
  pid: z.number().int().positive(),
  page: CommandPageSchema.nullable(),
})

export const CommandEndRecordSchema = z.object({
  phase: z.literal('end'),
  id: z.string().min(1),
  at: z.string().min(1),
  command: z.string(),
  /** 起止之间的毫秒数。 */
  durationMs: z.number().int().nonnegative(),
  /** CLI 退出码。0 成功、1 业务失败、2 需要人工。 */
  exitCode: z.number().int(),
  outcome: CommandOutcomeSchema,
  /** 错误码。成功时为 null。 */
  errorCode: z.string().nullable(),
  /** 人可读的结论。成功时为 null。 */
  detail: z.string().nullable(),
  /** 结束时刻的页面。命令自己建的页也在这里体现。 */
  page: CommandPageSchema.nullable(),
  /** 远端进程的退出码。只有 `shell --` 有：它与 CLI 退出码不是一回事。 */
  remoteExitCode: z.number().int().nullable().optional(),
  /** 开关机与切换才有：动作完成后的目标形态。 */
  powerOnMode: PowerOnModeSchema.optional(),
})

export const CommandRecordSchema = z.discriminatedUnion('phase', [
  CommandStartRecordSchema,
  CommandEndRecordSchema,
])
export type CommandRecord = z.infer<typeof CommandRecordSchema>
