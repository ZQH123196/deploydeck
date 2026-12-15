import { afterEach, describe, expect, it } from 'vitest'
import { Server } from '@modelcontextprotocol/sdk/server'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { createMcpHttpService, type McpBackendSession } from './mcp-http.js'
import { createPageCoordinator } from './page-coordinator.js'
import { startHttpService, type ServiceHandle } from './server.js'

const handles: ServiceHandle[] = []

afterEach(async () => {
  await Promise.all(handles.splice(0).map(async (handle) => await handle.close().catch(() => undefined)))
})

interface FakeMcpBackend {
  readonly sessions: { closed: number; calls: string[] }[]
  readonly createSession: (signal?: AbortSignal) => Promise<McpBackendSession>
}

function createFakeBackend(): FakeMcpBackend {
  const sessions: { closed: number; calls: string[] }[] = []
  return {
    sessions,
    createSession: async () => {
      const state = { closed: 0, calls: [] as string[] }
      sessions.push(state)
      const server = new Server(
        { name: 'fake-playwright-mcp', version: '0.0.0' },
        { capabilities: { tools: {} } },
      )
      server.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: [
          {
            name: 'browser_snapshot',
            description: 'fake 快照工具',
            inputSchema: { type: 'object', properties: {} },
          },
        ],
      }))
      server.setRequestHandler(CallToolRequestSchema, async (request) => {
        state.calls.push(request.params.name)
        return { content: [{ type: 'text', text: `called ${request.params.name}` }] }
      })
      return {
        server,
        close: async () => {
          state.closed += 1
          await server.close().catch(() => undefined)
        },
      }
    },
  }
}

async function startMcp(
  options: {
    readonly enabled?: boolean
    readonly backend?: FakeMcpBackend
    readonly pageCoordinator?: ReturnType<typeof createPageCoordinator>
    readonly idleTimeoutMs?: number
    readonly maxSessions?: number
  } = {},
): Promise<{
  readonly handle: ServiceHandle
  readonly origin: string
  readonly backend: FakeMcpBackend
  readonly mcp: ReturnType<typeof createMcpHttpService>
}> {
  const backend = options.backend ?? createFakeBackend()
  const mcp = createMcpHttpService({
    enabled: options.enabled ?? true,
    createSession: backend.createSession,
    ...(options.pageCoordinator === undefined ? {} : { pageCoordinator: options.pageCoordinator }),
    ...(options.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: options.idleTimeoutMs }),
    ...(options.maxSessions === undefined ? {} : { maxSessions: options.maxSessions }),
  })
  const handle = await startHttpService({
    host: '127.0.0.1',
    port: 0,
    meta: { version: 'test', startedAt: '2026-12-16T06:00:00+08:00' },
    execute: async () => 0,
    mcp,
  })
  handles.push(handle)
  return { handle, origin: new URL(handle.url).origin, backend, mcp }
}

const INIT_BODY = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'deploydeck-smoke', version: '0.0.0' },
  },
}

function mcpHeaders(origin: string, sessionId?: string): Record<string, string> {
  return {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    Origin: origin,
    ...(sessionId === undefined ? {} : { 'mcp-session-id': sessionId }),
  }
}

async function parseMcpResponse(response: Response): Promise<unknown> {
  const text = await response.text()
  if (text.trim().length === 0) return null
  try {
    return JSON.parse(text)
  } catch {
    // SSE fallback
    const dataLine = text
      .split('\n')
      .find((line) => line.startsWith('data:'))
    if (dataLine !== undefined) {
      return JSON.parse(dataLine.slice(5).trim())
    }
    throw new Error(`无法解析 MCP 响应：${text.slice(0, 200)}`)
  }
}

async function initializeSession(handle: ServiceHandle, origin: string): Promise<string> {
  const response = await fetch(`${handle.url}/mcp`, {
    method: 'POST',
    headers: mcpHeaders(origin),
    body: JSON.stringify(INIT_BODY),
  })
  expect(response.status).toBe(200)
  const sessionId = response.headers.get('mcp-session-id')
  expect(typeof sessionId).toBe('string')
  const body = (await parseMcpResponse(response)) as Record<string, unknown>
  expect(body['jsonrpc']).toBe('2.0')
  expect(body['result']).toMatchObject({ serverInfo: { name: 'fake-playwright-mcp' } })
  const initialized = await fetch(`${handle.url}/mcp`, {
    method: 'POST',
    headers: mcpHeaders(origin, sessionId ?? undefined),
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
  })
  expect([200, 202, 204]).toContain(initialized.status)
  return sessionId ?? ''
}

describe('MCP Streamable HTTP 入口', () => {
  it('握手、工具列表、工具调用与 DELETE 会话清理', async () => {
    const { handle, origin, backend, mcp } = await startMcp()

    const statusBefore = await fetch(`${handle.url}/v1/mcp/status`)
    expect(statusBefore.status).toBe(200)
    expect(await statusBefore.json()).toMatchObject({
      enabled: true,
      transport: 'streamable-http',
      activeSessions: 0,
    })

    const sessionId = await initializeSession(handle, origin)
    expect(backend.sessions).toHaveLength(1)
    expect(mcp.status().activeSessions).toBe(1)

    const list = await fetch(`${handle.url}/mcp`, {
      method: 'POST',
      headers: mcpHeaders(origin, sessionId),
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    })
    expect(list.status).toBe(200)
    const listed = (await parseMcpResponse(list)) as {
      result?: { tools?: { name: string }[] }
    }
    expect(listed.result?.tools?.map((tool) => tool.name)).toContain('browser_snapshot')

    const call = await fetch(`${handle.url}/mcp`, {
      method: 'POST',
      headers: mcpHeaders(origin, sessionId),
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'browser_snapshot', arguments: {} },
      }),
    })
    expect(call.status).toBe(200)
    const called = (await parseMcpResponse(call)) as {
      result?: { content?: { text?: string }[] }
    }
    expect(called.result?.content?.[0]?.text).toBe('called browser_snapshot')
    expect(backend.sessions[0]?.calls).toEqual(['browser_snapshot'])

    const deleted = await fetch(`${handle.url}/mcp`, {
      method: 'DELETE',
      headers: { Origin: origin, 'mcp-session-id': sessionId },
    })
    expect([200, 204]).toContain(deleted.status)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(backend.sessions[0]?.closed).toBe(1)
    expect(mcp.status().activeSessions).toBe(0)
  })

  it('Origin / Content-Type / JSON / 会话校验与禁用状态', async () => {
    const { handle, origin } = await startMcp()

    const evilOrigin = await fetch(`${handle.url}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Origin: 'https://evil.example' },
      body: JSON.stringify(INIT_BODY),
    })
    expect(evilOrigin.status).toBe(403)
    expect(await evilOrigin.json()).toMatchObject({ error: { code: 'FORBIDDEN_ORIGIN' } })

    const evilGet = await fetch(`${handle.url}/mcp`, {
      headers: { Origin: 'https://evil.example', 'mcp-session-id': 'x' },
    })
    expect(evilGet.status).toBe(403)

    const badType = await fetch(`${handle.url}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain', Origin: origin },
      body: JSON.stringify(INIT_BODY),
    })
    expect(badType.status).toBe(415)
    expect(await badType.json()).toMatchObject({ error: { code: 'UNSUPPORTED_MEDIA_TYPE' } })

    const badJson = await fetch(`${handle.url}/mcp`, {
      method: 'POST',
      headers: mcpHeaders(origin),
      body: '{not-json',
    })
    expect(badJson.status).toBe(400)
    expect(await badJson.json()).toMatchObject({ error: { code: 'CONFIG_INVALID' } })

    const noSession = await fetch(`${handle.url}/mcp`, {
      method: 'POST',
      headers: mcpHeaders(origin),
      body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/list', params: {} }),
    })
    expect(noSession.status).toBe(400)
    expect(await noSession.json()).toMatchObject({ jsonrpc: '2.0', error: { code: -32000 } })

    const unknownSession = await fetch(`${handle.url}/mcp`, {
      method: 'POST',
      headers: mcpHeaders(origin, 'not-a-session'),
      body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/list', params: {} }),
    })
    expect(unknownSession.status).toBe(404)

    const disabled = await startMcp({ enabled: false })
    const disabledStatus = await fetch(`${disabled.handle.url}/v1/mcp/status`)
    expect(await disabledStatus.json()).toMatchObject({ enabled: false, activeSessions: 0 })
    const disabledPost = await fetch(`${disabled.handle.url}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Origin: disabled.origin },
      body: JSON.stringify(INIT_BODY),
    })
    expect(disabledPost.status).toBe(503)
    expect(await disabledPost.json()).toMatchObject({ error: { code: 'MCP_DISABLED' } })
  })

  it('工具调用接入页面协调器：页面被占用返回 409 CONSOLE_PAGE_BUSY，不转发调用', async () => {
    const coordinator = createPageCoordinator()
    const { handle, origin, backend } = await startMcp({ pageCoordinator: coordinator })
    const sessionId = await initializeSession(handle, origin)

    const held = coordinator.acquire('other-command', 60_000)
    try {
      const blocked = await fetch(`${handle.url}/mcp`, {
        method: 'POST',
        headers: mcpHeaders(origin, sessionId),
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: { name: 'browser_snapshot', arguments: {} },
        }),
      })
      expect(blocked.status).toBe(409)
      expect(await blocked.json()).toMatchObject({ error: { code: 'CONSOLE_PAGE_BUSY' } })
      expect(backend.sessions[0]?.calls).toEqual([])
    } finally {
      held.release()
    }

    const ok = await fetch(`${handle.url}/mcp`, {
      method: 'POST',
      headers: mcpHeaders(origin, sessionId),
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'browser_snapshot', arguments: {} },
      }),
    })
    expect(ok.status).toBe(200)
    expect(backend.sessions[0]?.calls).toEqual(['browser_snapshot'])
  })

  it('空闲超时、会话上限与服务关闭都会清理 MCP 会话', async () => {
    const coordinator = createPageCoordinator()
    const short = await startMcp({ pageCoordinator: coordinator, idleTimeoutMs: 30 })
    await initializeSession(short.handle, short.origin)
    expect(short.mcp.status().activeSessions).toBe(1)
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(short.mcp.status().activeSessions).toBe(0)
    expect(short.backend.sessions[0]?.closed).toBe(1)

    const limitedBackend = createFakeBackend()
    const limited = await startMcp({
      pageCoordinator: createPageCoordinator(),
      backend: limitedBackend,
      maxSessions: 1,
    })
    await initializeSession(limited.handle, limited.origin)
    const second = await fetch(`${limited.handle.url}/mcp`, {
      method: 'POST',
      headers: mcpHeaders(limited.origin),
      body: JSON.stringify(INIT_BODY),
    })
    expect(second.status).toBe(503)
    expect(await second.json()).toMatchObject({ error: { code: -32000 } })

    const closing = await startMcp({ pageCoordinator: createPageCoordinator() })
    await initializeSession(closing.handle, closing.origin)
    await handleClose(closing.handle)
    expect(closing.backend.sessions[0]?.closed).toBe(1)
    expect(closing.mcp.status().activeSessions).toBe(0)
  })
})

async function handleClose(handle: ServiceHandle): Promise<void> {
  const index = handles.indexOf(handle)
  if (index >= 0) {
    handles.splice(index, 1)
  }
  await handle.close()
}
