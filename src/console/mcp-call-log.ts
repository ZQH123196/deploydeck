/**
 * MCP 工具调用的记录条目。
 *
 * 记录是纯函数：给工具名、参数、耗时与结果，产出一行结构化数据。
 * 落盘与聚合不在这里，这里只回答「一次调用长什么样」。
 *
 * 判据：MCP 调用量大，记录落独立文件，不混进 Run 主记录。
 */

/** 结果摘要最多留这么多字符。工具返回值可能很长（快照、代码），全留会把记录撑爆。 */
const DEFAULT_RESULT_SUMMARY_LIMIT = 500

export interface McpCallRecordInput {
  readonly toolName: string
  readonly arguments: unknown
  readonly startedAt: string
  readonly finishedAt: string
  readonly succeeded: boolean
  /** 成功时是工具返回的内容，失败时是错误信息。 */
  readonly outcome: unknown
  /** 结果摘要的字符上限。 */
  readonly resultSummaryLimit?: number
}

export interface McpCallRecord {
  readonly toolName: string
  readonly arguments: unknown
  readonly startedAt: string
  readonly finishedAt: string
  readonly durationMs: number
  readonly succeeded: boolean
  readonly resultSummary: string
}

/**
 * 把工具结果压成一段可读摘要。
 *
 * 字符串原样截断；对象按 JSON 序列化后截断；序列化不了的退回 String()。
 */
export function summarizeResult(outcome: unknown, limit = DEFAULT_RESULT_SUMMARY_LIMIT): string {
  const text = typeof outcome === 'string' ? outcome : stringifySafely(outcome)
  if (text.length <= limit) {
    return text
  }
  return `${text.slice(0, limit)}…（共 ${String(text.length)} 字符）`
}

function stringifySafely(value: unknown): string {
  if (value === undefined) {
    return ''
  }
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

/** 造一条调用记录。耗时由两个时间戳相减得出，不另外计时。 */
export function buildMcpCallRecord(input: McpCallRecordInput): McpCallRecord {
  const startedMs = Date.parse(input.startedAt)
  const finishedMs = Date.parse(input.finishedAt)
  const durationMs = Number.isFinite(startedMs) && Number.isFinite(finishedMs) ? finishedMs - startedMs : 0
  return {
    toolName: input.toolName,
    arguments: input.arguments,
    startedAt: input.startedAt,
    finishedAt: input.finishedAt,
    durationMs,
    succeeded: input.succeeded,
    resultSummary: summarizeResult(input.outcome, input.resultSummaryLimit ?? DEFAULT_RESULT_SUMMARY_LIMIT),
  }
}

/** 一行 JSONL。末尾带换行，直接追加到文件即可。 */
export function toJsonLine(record: McpCallRecord): string {
  return `${JSON.stringify(record)}\n`
}
