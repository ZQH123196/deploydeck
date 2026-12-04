import { describe, expect, it } from 'vitest'
import { buildMcpCallRecord, summarizeResult, toJsonLine } from './mcp-call-log.js'

/**
 * MCP 调用记录。
 *
 * 记录要回答一个问题：agent 在本次 Run 里经 MCP 做了什么。
 * 它落独立文件，不混进 Run 主记录：MCP 调用量大，混进去会让主记录失控。
 */

const startedAt = '2026-12-05T01:00:00.000Z'
const finishedAt = '2026-12-05T01:00:00.250Z'

describe('summarizeResult', () => {
  it('字符串不超过上限时原样保留', () => {
    expect(summarizeResult('完成')).toBe('完成')
  })

  it('超长结果截断并写明原长', () => {
    const summary = summarizeResult('x'.repeat(20), 10)
    expect(summary.startsWith('x'.repeat(10))).toBe(true)
    expect(summary).toContain('共 20 字符')
  })

  it('对象按 JSON 序列化后再截断', () => {
    expect(summarizeResult({ ok: true })).toBe('{"ok":true}')
  })

  it('序列化不了的对象退回 String()，不抛错', () => {
    const circle: Record<string, unknown> = {}
    circle['self'] = circle
    expect(summarizeResult(circle)).toBe('[object Object]')
  })
})

describe('buildMcpCallRecord', () => {
  it('记录含工具名、参数、起止时间与耗时', () => {
    const record = buildMcpCallRecord({
      toolName: 'browser_snapshot',
      arguments: { target: 'e1' },
      startedAt,
      finishedAt,
      succeeded: true,
      outcome: 'snapshot text',
    })
    expect(record.toolName).toBe('browser_snapshot')
    expect(record.arguments).toEqual({ target: 'e1' })
    expect(record.durationMs).toBe(250)
    expect(record.succeeded).toBe(true)
    expect(record.resultSummary).toBe('snapshot text')
  })

  it('失败调用也落记录，摘要是错误信息', () => {
    const record = buildMcpCallRecord({
      toolName: 'browser_click',
      arguments: { target: 'e9' },
      startedAt,
      finishedAt,
      succeeded: false,
      outcome: '元素不可见',
    })
    expect(record.succeeded).toBe(false)
    expect(record.resultSummary).toBe('元素不可见')
  })

  it('时间戳读不出来时耗时记 0，不抛错', () => {
    const record = buildMcpCallRecord({
      toolName: 'browser_close',
      arguments: {},
      startedAt: 'not-a-date',
      finishedAt,
      succeeded: true,
      outcome: '',
    })
    expect(record.durationMs).toBe(0)
  })
})

describe('toJsonLine', () => {
  it('一行一条，末尾带换行，可直接追加到文件', () => {
    const line = toJsonLine(
      buildMcpCallRecord({
        toolName: 'browser_navigate',
        arguments: { url: 'https://example.com' },
        startedAt,
        finishedAt,
        succeeded: true,
        outcome: 'ok',
      }),
    )
    expect(line.endsWith('\n')).toBe(true)
    expect(line.trimEnd().split('\n')).toHaveLength(1)
    expect(JSON.parse(line)).toMatchObject({ toolName: 'browser_navigate' })
  })
})
