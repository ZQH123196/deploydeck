import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { Server } from '@modelcontextprotocol/sdk/server'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import type { Logger } from '../logging/logger.js'
import { errorPayload, HttpError, toHttpError } from './http-errors.js'
import type { PageCoordinator, PageLease } from './page-coordinator.js'

/** 一条 MCP 会话底层对应的控制台/Playwright MCP 会话。 */
export interface McpBackendSession {
  readonly server: Server
  close(): Promise<void>
}

export interface McpHttpServiceOptions {
  readonly enabled: boolean
  readonly createSession: (abortSignal?: AbortSignal) => Promise<McpBackendSession>
  readonly pageCoordinator?: PageCoordinator
  readonly commandTimeoutMs?: number
  readonly maxSessions?: number
  readonly idleTimeoutMs?: number
  readonly logger?: Logger
  readonly now?: () => number
}

export interface McpStatus {
  readonly enabled: boolean
  readonly transport: 'streamable-http'
  readonly activeSessions: number
  readonly maxSessions: number
  readonly idleTimeoutMs: number
}

export interface McpHttpService {
  status(): McpStatus
  /** 处理 /mcp 的 Node 请求；parsedBody 为已解析 JSON（POST）或 undefined（GET/DELETE）。 */
  handleNodeRequest(
    request: IncomingMessage,
    response: ServerResponse,
    parsedBody?: unknown,
  ): Promise<void>
  close(): Promise<void>
}

interface McpSessionRecord {
  sessionId: string | undefined
  readonly transport: StreamableHTTPServerTransport
  readonly backend: McpBackendSession
  readonly createdAt: number
  lastActiveAt: number
  timer: NodeJS.Timeout | undefined
  closed: boolean
}

const DEFAULT_MAX_MCP_SESSIONS = 4
const DEFAULT_MCP_IDLE_TIMEOUT_MS = 30 * 60_000
const DEFAULT_COMMAND_TIMEOUT_MS = 5 * 60_000

function writeJsonResponse(response: ServerResponse, status: number, body: unknown): void {
  if (response.headersSent || response.writableEnded || response.destroyed) {
    return
  }
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  response.end(`${JSON.stringify(body)}\n`)
}

function writeMcpError(response: ServerResponse, error: unknown): void {
  const httpError = toHttpError(error)
  writeJsonResponse(response, httpError.status, errorPayload(httpError))
}

function writeJsonRpcError(
  response: ServerResponse,
  status: number,
  code: number,
  message: string,
): void {
  writeJsonResponse(response, status, {
    jsonrpc: '2.0',
    error: { code, message },
    id: null,
  })
}

function sessionIdOf(request: IncomingMessage): string | undefined {
  const raw = request.headers['mcp-session-id']
  if (Array.isArray(raw)) {
    return raw[0]
  }
  return typeof raw === 'string' && raw.length > 0 ? raw : undefined
}

function isInitializeBody(body: unknown): boolean {
  return (
    typeof body === 'object' &&
    body !== null &&
    !Array.isArray(body) &&
    (body as { readonly method?: unknown }).method === 'initialize'
  )
}

function methodOfBody(body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return undefined
  }
  const method = (body as { readonly method?: unknown }).method
  return typeof method === 'string' ? method : undefined
}

/**
 * 把既有内嵌 Playwright MCP 服务以 Streamable HTTP 提供给本机 agent。
 *
 * - 默认关闭（与 DEPLOYDECK_MCP=1 一致）：关闭时只返回 status/503，不加载工具定义。
 * - 每个 MCP 会话绑定一条真实控制台/Playwright MCP 会话；会话关闭/空闲超时/服务退出都会清理。
 * - 工具调用走既有 EmbeddedMcp 记录层与 beforeToolCall accessGate；同时按请求获取页面协调器租约，
 *   避免与命令/执行并发驱动同一个控制台页面。
 * - 不额外暴露新工具，只复用既有 MCP 工具边界。
 */
export function createMcpHttpService(options: McpHttpServiceOptions): McpHttpService {
  const enabled = options.enabled
  const coordinator = options.pageCoordinator
  const commandTimeoutMs = options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS
  const maxSessions = options.maxSessions ?? DEFAULT_MAX_MCP_SESSIONS
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_MCP_IDLE_TIMEOUT_MS
  if (!Number.isInteger(maxSessions) || maxSessions <= 0) {
    throw new Error(`maxSessions 必须是正整数，当前值：${String(maxSessions)}`)
  }
  if (!Number.isInteger(idleTimeoutMs) || idleTimeoutMs <= 0) {
    throw new Error(`idleTimeoutMs 必须是正整数，当前值：${String(idleTimeoutMs)}`)
  }
  const sessions = new Map<string, McpSessionRecord>()
  const now = options.now ?? Date.now

  const closeRecord = async (record: McpSessionRecord, reason: string): Promise<void> => {
    if (record.closed) return
    record.closed = true
    if (record.timer !== undefined) {
      clearTimeout(record.timer)
      record.timer = undefined
    }
    if (record.sessionId !== undefined) {
      sessions.delete(record.sessionId)
    }
    try {
      await record.transport.close()
    } catch {
      // 清理阶段不覆盖原始关闭原因。
    }
    try {
      await record.backend.close()
    } catch {
      // 浏览器/控制台会话关闭失败不阻塞其他会话清理。
    }
    options.logger?.info('mcp.session.closed', {
      sessionId: record.sessionId ?? null,
      reason,
      active: sessions.size,
    })
  }

  const touch = (record: McpSessionRecord): void => {
    record.lastActiveAt = now()
    if (record.timer !== undefined) {
      clearTimeout(record.timer)
    }
    record.timer = setTimeout(() => {
      void closeRecord(record, 'idle_timeout')
    }, idleTimeoutMs)
    record.timer.unref()
  }

  const openRecord = async (): Promise<McpSessionRecord> => {
    let lease: PageLease | undefined
    if (coordinator !== undefined) {
      lease = coordinator.acquire('mcp', commandTimeoutMs)
    }
    let backend: McpBackendSession
    try {
      backend = await options.createSession(lease?.signal)
    } catch (error: unknown) {
      lease?.release()
      throw error
    }
    lease?.release()
    let record: McpSessionRecord | undefined
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      enableJsonResponse: true,
      onsessioninitialized: (sessionId: string) => {
        if (record === undefined) {
          return
        }
        record.sessionId = sessionId
        sessions.set(sessionId, record)
        touch(record)
        options.logger?.info('mcp.session.opened', {
          sessionId,
          active: sessions.size,
        })
      },
    })
    record = {
      sessionId: undefined,
      transport,
      backend,
      createdAt: now(),
      lastActiveAt: now(),
      timer: undefined,
      closed: false,
    }
    const current = record
    transport.onclose = () => {
      void closeRecord(current, 'transport_closed')
    }
    try {
      await backend.server.connect(transport)
    } catch (error: unknown) {
      await closeRecord(current, 'connect_failed')
      throw error
    }
    return current
  }

  const handlePost = async (
    request: IncomingMessage,
    response: ServerResponse,
    parsedBody: unknown,
  ): Promise<void> => {
    const sessionId = sessionIdOf(request)
    if (sessionId !== undefined) {
      const record = sessions.get(sessionId)
      if (record === undefined) {
        writeJsonRpcError(response, 404, -32001, 'Session not found')
        return
      }
      touch(record)
      let lease: PageLease | undefined
      if (methodOfBody(parsedBody) === 'tools/call' && coordinator !== undefined) {
        try {
          lease = coordinator.acquire('mcp-tool', commandTimeoutMs)
        } catch (error: unknown) {
          writeMcpError(response, error)
          return
        }
      }
      try {
        await record.transport.handleRequest(request, response, parsedBody)
      } catch (error: unknown) {
        if (!response.headersSent) {
          writeMcpError(response, error)
        } else {
          response.destroy()
        }
      } finally {
        lease?.release()
      }
      return
    }

    if (!isInitializeBody(parsedBody)) {
      writeJsonRpcError(response, 400, -32000, 'Bad Request: No valid session ID provided')
      return
    }
    if (sessions.size >= maxSessions) {
      writeJsonRpcError(response, 503, -32000, 'Too many open sessions')
      return
    }
    let record: McpSessionRecord
    try {
      record = await openRecord()
    } catch (error: unknown) {
      writeMcpError(response, error)
      return
    }
    try {
      await record.transport.handleRequest(request, response, parsedBody)
    } catch (error: unknown) {
      await closeRecord(record, 'initialize_failed')
      if (!response.headersSent) {
        writeMcpError(response, error)
      } else {
        response.destroy()
      }
    }
  }

  const handleSessionRequest = async (
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> => {
    const method = request.method ?? 'GET'
    const sessionId = sessionIdOf(request)
    if (sessionId === undefined) {
      writeJsonRpcError(
        response,
        400,
        -32000,
        method === 'GET' ? 'Missing session ID' : 'Bad Request: No valid session ID provided',
      )
      return
    }
    const record = sessions.get(sessionId)
    if (record === undefined) {
      writeJsonRpcError(response, 404, -32001, 'Session not found')
      return
    }
    touch(record)
    try {
      await record.transport.handleRequest(request, response)
    } catch (error: unknown) {
      if (!response.headersSent) {
        writeMcpError(response, error)
      } else {
        response.destroy()
      }
      return
    }
    if (method === 'DELETE') {
      await closeRecord(record, 'delete')
    }
  }

  return {
    status: () => ({
      enabled,
      transport: 'streamable-http',
      activeSessions: sessions.size,
      maxSessions,
      idleTimeoutMs,
    }),

    handleNodeRequest: async (request, response, parsedBody) => {
      if (!enabled) {
        writeMcpError(
          response,
          new HttpError(
            503,
            'MCP_DISABLED',
            'MCP 未启用。设置 DEPLOYDECK_MCP=1 后重启服务；新旧 stdio 入口仍保留到阶段 4。',
          ),
        )
        return
      }
      const method = request.method ?? 'GET'
      if (method === 'POST') {
        await handlePost(request, response, parsedBody)
        return
      }
      if (method === 'GET' || method === 'DELETE') {
        await handleSessionRequest(request, response)
        return
      }
      writeJsonRpcError(response, 405, -32000, 'Method not allowed.')
    },

    close: async () => {
      const records = [...new Set(sessions.values())]
      await Promise.all(records.map(async (record) => await closeRecord(record, 'service_shutdown')))
    },
  }
}

function bodyTextOf(request: FastifyRequest): string {
  const body = request.body
  if (typeof body === 'string') return body
  if (Buffer.isBuffer(body)) return body.toString('utf8')
  if (body === undefined || body === null) return ''
  return String(body)
}

function assertMcpOrigin(
  request: FastifyRequest,
  allowedOrigins: ReadonlySet<string>,
): void {
  const origin = request.headers.origin
  if (typeof origin === 'string' && !allowedOrigins.has(origin)) {
    throw new HttpError(403, 'FORBIDDEN_ORIGIN', '请求 Origin 不在允许列表内。')
  }
}

/** 注册 /mcp 与 /v1/mcp/status。POST 要求 JSON，Origin 存在时必须精确命中白名单。 */
export function registerMcpRoutes(
  app: FastifyInstance,
  mcp: McpHttpService,
  allowedOrigins: ReadonlySet<string>,
): void {
  app.get('/v1/mcp/status', async () => mcp.status())

  app.post('/mcp', async (request, reply) => {
    assertMcpOrigin(request, allowedOrigins)
    const contentType = request.headers['content-type']
    if (
      typeof contentType !== 'string' ||
      !contentType.toLowerCase().trim().startsWith('application/json')
    ) {
      throw new HttpError(415, 'UNSUPPORTED_MEDIA_TYPE', 'MCP 请求体必须是 application/json。')
    }
    const text = bodyTextOf(request)
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      throw new HttpError(400, 'CONFIG_INVALID', 'MCP 请求体不是合法 JSON。')
    }
    reply.hijack()
    await mcp.handleNodeRequest(request.raw, reply.raw, parsed)
  })

  for (const method of ['GET', 'DELETE'] as const) {
    app.route({
      method,
      url: '/mcp',
      handler: async (request, reply) => {
        assertMcpOrigin(request, allowedOrigins)
        reply.hijack()
        await mcp.handleNodeRequest(request.raw, reply.raw)
      },
    })
  }
}
