import { mkdir, appendFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { createConnection } from '@playwright/mcp'
import { Server } from '@modelcontextprotocol/sdk/server'
import {
  CallToolRequestSchema,
  CallToolResultSchema,
  ListToolsRequestSchema,
  type CallToolRequest,
} from '@modelcontextprotocol/sdk/types.js'
import type { BrowserContext } from 'playwright'
import type { ConsoleAccessKind } from './access-gate.js'
import { buildMcpCallRecord, toJsonLine } from './mcp-call-log.js'

/**
 * 把 Playwright MCP 嵌进本进程。
 *
 * MCP 是给 agent 用的灵活路径：命令面只做写死的结构化动作，站点改版或遇到没覆盖的页面时，
 * agent 需要一条能自己判断的路。它提供快照、locator 生成、录制、坐标操作、网络与存储工具。
 *
 * 两条设计判据：
 *
 * 1. 与命令面共享同一个浏览器上下文。交给 MCP 的上下文就是我们自己接好的那个，
 *    agent 看到的现场就是命令正在用的现场。
 * 2. 工具调用经本文件记录后再转发。MCP 若跑成独立进程，它调用的动作不会进 Run 记录。
 *
 * 怎么记录：MCP 服务的请求处理表是 MCP SDK 的内部结构，对外没有只读访问口。
 * 本文件不改它、也不 fork 上游，改为「包一层」：
 *
 * 1. 建完之后从它身上取到 `tools/list` 与 `tools/call` 这两个处理器，原样保存。
 * 2. 新建一个外层 `Server`，注册自己的处理器：`tools/call` 先记录再转调，
 *    `tools/list` 只转调不记录。
 * 3. 对外只交出外层 `Server`。参数校验、错误文案、动态工具清单仍由内层决定。
 *
 * 判据：只记 `tools/call`。`tools/list` 是能力查询，不产生动作；客户端可能反复拉取，
 * 记下来只会把动作记录冲淡。需要知道 agent 做过什么，看的是 call 那一行。
 *
 * 对 SDK 内部结构的这次读取集中在本文件一处。读不到即抛错，不兜底。

 */

/**
 * 能力组。原样全开，不做裁剪。
 *
 * `devtools` 里有录制，`testing` 里有 locator 生成，`storage` 里有存储管理。
 * 少开一组就等于少一份能力，与嵌入的目的相反。
 */
export const MCP_CAPABILITIES = [
  'config',
  'core',
  'devtools',
  'network',
  'pdf',
  'storage',
  'testing',
  'vision',
] as const

/**
 * MCP 工具到控制台访问类型的映射。
 *
 * 判据（ADR-0003 第 6 条）：只计会发出控制台请求的动作。快照、截图、求值、
 * 控制台消息、网络记录都只读本地页面，不计数。`browser_evaluate` 可能读写 DOM，
 * 但它不是导航、点击或输入，按“纯读取不计”处理。
 */
const MCP_TOOL_ACCESS_KINDS: Readonly<Record<string, ConsoleAccessKind>> = Object.freeze({
  browser_navigate: 'navigation',
  browser_navigate_back: 'navigation',
  browser_click: 'click',
  browser_press_key: 'click',
  browser_select_option: 'click',
  browser_file_upload: 'click',
  browser_drag: 'click',
  browser_drop: 'click',
  browser_handle_dialog: 'click',
  browser_hover: 'click',
  browser_mouse_click_xy: 'click',
  browser_mouse_down: 'click',
  browser_mouse_up: 'click',
  browser_mouse_drag_xy: 'click',
  // 任意 Playwright 代码无法判断是读还是写。按一次点击保守计数，避免绕过闸门。
  browser_run_code_unsafe: 'click',
  browser_type: 'input',
  browser_fill_form: 'input',
})

/**
 * 一个 MCP 工具对应的访问类型。只读工具返回 null，不计数。
 *
 * `browser_tabs` 要读参数：只有 `action=new` 且带 `url` 才产生一次整页加载；
 * 列出、选择、关闭标签页都不发控制台请求。
 */
export function mcpToolAccessKind(toolName: string, args?: unknown): ConsoleAccessKind | null {
  if (toolName === 'browser_tabs') {
    const action = readStringField(args, 'action')
    const url = readStringField(args, 'url')
    return action === 'new' && url !== null && url.length > 0 ? 'navigation' : null
  }
  return MCP_TOOL_ACCESS_KINDS[toolName] ?? null
}

function readStringField(value: unknown, field: string): string | null {
  if (typeof value !== 'object' || value === null) {
    return null
  }
  const fieldValue = (value as Record<string, unknown>)[field]
  return typeof fieldValue === 'string' ? fieldValue : null
}

/** MCP 服务内部的一条请求处理器。 */
type RequestHandler = (request: unknown, extra: unknown) => Promise<unknown>

/**
 * 从 MCP 服务身上取出两个请求处理器。
 *
 * 读不到就抛错：说明上游改了内部结构，此时继续跑会得到一个「看起来能用、实际不记录」的服务。
 */
function readRequestHandlers(server: unknown): {
  readonly listTools: RequestHandler
  readonly callTool: RequestHandler
} {
  const handlers = (server as { readonly _requestHandlers?: unknown })._requestHandlers
  if (!(handlers instanceof Map)) {
    throw new Error('MCP 服务的请求处理表不是 Map，读不到，无法接入记录层')
  }
  const listTools = handlers.get('tools/list') as RequestHandler | undefined
  const callTool = handlers.get('tools/call') as RequestHandler | undefined
  if (listTools === undefined || callTool === undefined) {
    throw new Error('MCP 服务没有注册工具清单或工具调用处理器，无法接入记录层')
  }
  return {
    listTools: (request, extra) => listTools(request, extra),
    callTool: (request, extra) => callTool(request, extra),
  }
}

export interface EmbeddedMcpOptions {
  /** 交回本进程已经接好的浏览器上下文。MCP 在它上面工作。 */
  readonly contextProvider: () => Promise<BrowserContext>
  /** 调用记录的落盘路径。一行一次调用。 */
  readonly callLogPath: string
  /** 自动命名产物（截图等）的落盘目录。 */
  readonly outputDir: string
  /** 每次工具调用前的闸门钩子。硬停时抛错，调用不转发。 */
  readonly beforeToolCall?: (toolName: string, args: unknown) => Promise<void>
}

export interface EmbeddedMcp {
  /** 对外的 MCP 服务。记录层已经接在它前面。 */
  readonly server: Server
  /** 断开所有客户端并停掉内层服务。不关浏览器上下文。 */
  close(): Promise<void>
}

/**
 * 建一个嵌进本进程的 MCP 服务。
 *
 * 只在显式打开时调用：打开后进程会加载 MCP 的全部工具定义。
 */
export async function createEmbeddedMcp(options: EmbeddedMcpOptions): Promise<EmbeddedMcp> {
  const inner = await createConnection(
    {
      capabilities: [...MCP_CAPABILITIES],
      outputDir: options.outputDir,
      // 共享上下文：命令面与 MCP 用同一份 cookie、同一份页面清单。
      sharedBrowserContext: true,
    },
    options.contextProvider,
  )
  const handlers = readRequestHandlers(inner)
  await mkdir(dirname(options.callLogPath), { recursive: true })

  const server = new Server(
    { name: 'deploydeck-mcp', version: '0.0.0' },
    { capabilities: { tools: { listChanged: true } } },
  )
  server.setRequestHandler(ListToolsRequestSchema, async (request, extra) => {
    const result = await handlers.listTools(request, extra)
    return result as Awaited<ReturnType<Parameters<typeof server.setRequestHandler<typeof ListToolsRequestSchema>>[1]>>
  })
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const typed = request as CallToolRequest
    const startedAt = new Date().toISOString()
    let outcome: unknown
    let succeeded = false
    try {
      await options.beforeToolCall?.(typed.params.name, typed.params.arguments)
      const result = (await handlers.callTool(request, extra)) as { readonly isError?: boolean }
      outcome = result
      succeeded = result.isError !== true
      return result as Awaited<ReturnType<Parameters<typeof server.setRequestHandler<typeof CallToolRequestSchema>>[1]>>
    } catch (error: unknown) {
      outcome = error instanceof Error ? error.message : String(error)
      throw error
    } finally {
      const record = buildMcpCallRecord({
        toolName: typed.params.name,
        arguments: typed.params.arguments,
        startedAt,
        finishedAt: new Date().toISOString(),
        succeeded,
        outcome,
      })
      // 判据：记录写不进去就是「记录全部调用」这条判据失效。
      // 不吞：写失败必须冒出来，不能跑出一个看起来在记、实际没记的服务。
      await appendFile(options.callLogPath, toJsonLine(record), 'utf8')
    }
  })

  return {
    server,
    close: async () => {
      await server.close().catch(() => undefined)
      await inner.close().catch(() => undefined)
    },
  }
}
