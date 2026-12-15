import { z } from 'zod'

/**
 * Web PTY WebSocket 消息协议。
 *
 * 客户端 -> 服务端：
 * - `input`：键盘/粘贴文本，UTF-8 字节数不超过限制。
 * - `resize`：终端行列数，行列均有上下限。
 *
 * 服务端 -> 客户端：
 * - `ready`：远端 PTY 已建立，附带当前行列数。
 * - `data`：远端输出（PTY 下 stdout 与 stderr 已合流）。
 * - `exit`：远端会话终态，`code` 为远端退出码；拿不到时为 `null`，`transportFailure` 说明原因。
 * - `error`：显式错误，保留 `DeploydeckError` 的稳定 `code`、`message` 与 `exitCode`。
 */

/** 远端终端类型，写入 `$TERM`。 */
export const PTY_TERM = 'xterm-256color'

/** 缺省终端尺寸。客户端连接后会用 resize 同步实际尺寸。 */
export const DEFAULT_PTY_SIZE = Object.freeze({ columns: 80, rows: 24 })

/** 单条 input 消息允许的最大 UTF-8 字节数。 */
export const MAX_PTY_INPUT_BYTES = 64 * 1024

/** 单条 input 字符串的最大字符数（防止极端转义前的超大载荷）。 */
export const MAX_PTY_INPUT_CHARS = 64 * 1024

/** 终端列数限制。 */
export const MIN_PTY_COLUMNS = 1
export const MAX_PTY_COLUMNS = 500

/** 终端行数限制。 */
export const MIN_PTY_ROWS = 1
export const MAX_PTY_ROWS = 300

/** WebSocket 层单帧上限，覆盖最大 input 消息加 JSON 转义开销。 */
export const MAX_PTY_WS_PAYLOAD_BYTES = 256 * 1024

const PtyInputSchema = z
  .object({
    type: z.literal('input'),
    data: z
      .string()
      .min(1)
      .max(MAX_PTY_INPUT_CHARS)
      .refine((data) => Buffer.byteLength(data, 'utf8') <= MAX_PTY_INPUT_BYTES, {
        message: `input 数据超过 ${String(MAX_PTY_INPUT_BYTES)} 字节上限。`,
      }),
  })
  .strict()

const PtyResizeSchema = z
  .object({
    type: z.literal('resize'),
    cols: z.number().int().min(MIN_PTY_COLUMNS).max(MAX_PTY_COLUMNS),
    rows: z.number().int().min(MIN_PTY_ROWS).max(MAX_PTY_ROWS),
  })
  .strict()

export const PtyClientMessageSchema = z.discriminatedUnion('type', [
  PtyInputSchema,
  PtyResizeSchema,
])

export type PtyClientMessage = z.infer<typeof PtyClientMessageSchema>

export interface PtyReadyMessage {
  readonly type: 'ready'
  readonly sessionId: string
  readonly cols: number
  readonly rows: number
}

export interface PtyDataMessage {
  readonly type: 'data'
  readonly data: string
}

export interface PtyExitMessage {
  readonly type: 'exit'
  readonly code: number | null
  readonly transportFailure: string | null
}

export interface PtyErrorMessage {
  readonly type: 'error'
  readonly code: string
  readonly message: string
  readonly exitCode?: number
}

export type PtyServerMessage =
  | PtyReadyMessage
  | PtyDataMessage
  | PtyExitMessage
  | PtyErrorMessage

/** 把原始 WebSocket 帧转成 UTF-8 文本。兼容 ws 的 Buffer / ArrayBuffer / Buffer[] / string。 */
export function rawSocketDataToString(raw: unknown): string {
  if (typeof raw === 'string') {
    return raw
  }
  if (Buffer.isBuffer(raw)) {
    return raw.toString('utf8')
  }
  if (Array.isArray(raw)) {
    return Buffer.concat(raw.map((item) => (Buffer.isBuffer(item) ? item : Buffer.from(item)))).toString('utf8')
  }
  if (raw instanceof ArrayBuffer) {
    return Buffer.from(raw).toString('utf8')
  }
  if (ArrayBuffer.isView(raw)) {
    return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('utf8')
  }
  return String(raw)
}
