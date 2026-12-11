import { describe, expect, it } from 'vitest'
import { mcpToolAccessKind } from './mcp-embed.js'

/**
 * MCP 工具的访问计数分类。
 *
 * 判据（ADR-0003 第 6 条）：只有导航、点击、输入计一次控制台访问；
 * 快照、截图、求值、网络记录等纯读取不计数。
 */
describe('MCP 工具计数分类', () => {
  it('导航、点击、输入分别对应三种访问类型', () => {
    expect(mcpToolAccessKind('browser_navigate')).toBe('navigation')
    expect(mcpToolAccessKind('browser_click')).toBe('click')
    expect(mcpToolAccessKind('browser_type')).toBe('input')
  })

  it('表单与按键按点击或输入计数', () => {
    expect(mcpToolAccessKind('browser_press_key')).toBe('click')
    expect(mcpToolAccessKind('browser_select_option')).toBe('click')
    expect(mcpToolAccessKind('browser_fill_form')).toBe('input')
  })

  it('新建带 URL 的标签页按导航计数，其他标签页操作不计数', () => {
    expect(mcpToolAccessKind('browser_tabs', { action: 'new', url: 'https://www.autodl.com' })).toBe(
      'navigation',
    )
    expect(mcpToolAccessKind('browser_tabs', { action: 'new' })).toBeNull()
    expect(mcpToolAccessKind('browser_tabs', { action: 'select', index: 0 })).toBeNull()
    expect(mcpToolAccessKind('browser_tabs', { action: 'close', index: 0 })).toBeNull()
  })

  it('任意 Playwright 代码按一次点击保守计数', () => {
    expect(mcpToolAccessKind('browser_run_code_unsafe')).toBe('click')
  })

  it('纯读取工具不计数', () => {
    expect(mcpToolAccessKind('browser_snapshot')).toBeNull()
    expect(mcpToolAccessKind('browser_take_screenshot')).toBeNull()
    expect(mcpToolAccessKind('browser_evaluate')).toBeNull()
    expect(mcpToolAccessKind('browser_network_requests')).toBeNull()
    expect(mcpToolAccessKind('browser_console_messages')).toBeNull()
  })

  it('未知工具不计数', () => {
    expect(mcpToolAccessKind('browser_invented_tool')).toBeNull()
  })
})
