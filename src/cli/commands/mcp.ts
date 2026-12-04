/** `mcp`：把内嵌的 Playwright MCP 挂到标准输入输出上，供 agent 驱动同一个控制台。 */

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import type { ConsoleSession } from '../../console/channel-factory.js'
import { writeLine } from '../output.js'
import type { CommandContext } from './shared.js'

/**
 * 起 MCP 并按 stdin 的生死挂住进程。
 *
 * 三条判据：
 *
 * 1. 先开控制台会话并判登录态。没登录就让 agent 连上，只会得到一串误导性报错。
 * 2. stdout 只走 MCP 协议。任何提示都写 stderr，否则会把协议流冲坏。
 * 3. action 不许提前返回：一返回，用户输入被关闭，协议流就断了。
 */
export async function runMcpCommand(context: CommandContext): Promise<void> {
  const session = await context.deps.openConsoleSession()
  if (session.mcp === undefined) {
    throw new Error(
      'MCP 没有启用。设置 DEPLOYDECK_MCP=1 再试；没有它，进程不会加载 MCP 的工具定义。',
    )
  }
  await session.ensureLoggedIn()
  await session.mcp.server.connect(new StdioServerTransport())
  writeLine(context.deps.stderr, 'MCP 已就绪，等待 agent 连接。')
  try {
    await new Promise<void>((resolve) => {
      process.stdin.once('end', resolve)
      process.stdin.once('close', resolve)
    })
  } finally {
    await session.close()
  }
}

export type { ConsoleSession }
