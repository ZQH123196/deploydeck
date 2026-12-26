import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { PassThrough, Readable } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket, WebSocketServer } from 'ws'
import { ConfigError } from '../errors.js'
import { createHttpQueueProxy, type HttpQueueProxy } from './http-queue-proxy.js'
import type { ColabFileOpenInput, ColabFileUpstreamResponse } from './files-proxy.js'

const proxies: HttpQueueProxy[] = []
const upstreamServers: Server[] = []

afterEach(async () => {
  await Promise.all(proxies.splice(0).map(async (proxy) => await proxy.close()))
  await Promise.all(
    upstreamServers.splice(0).map(
      async (server) =>
        await new Promise<void>((resolve) => {
          server.close(() => resolve())
        }),
    ),
  )
})

interface UpstreamHarness {
  readonly server: Server
  readonly port: number
  readonly state: {
    inFlight: number
    peakInFlight: number
    completed: number
    readonly waiters: Array<{ readonly count: number; readonly resolve: () => void }>
  }
  waitForInFlight(count: number): Promise<void>
  releaseDownloads(): void
}

async function startUpstream(): Promise<UpstreamHarness> {
  let releaseGate: (() => void) | undefined
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve
  })
  const waiters: Array<{ readonly count: number; readonly resolve: () => void }> = []
  const state = {
    inFlight: 0,
    peakInFlight: 0,
    completed: 0,
    waiters,
  }
  const server = createServer((request, response) => {
    if (request.url === '/download') {
      state.inFlight += 1
      state.peakInFlight = Math.max(state.peakInFlight, state.inFlight)
      for (let index = waiters.length - 1; index >= 0; index -= 1) {
        const waiter = waiters[index]
        if (waiter !== undefined && state.inFlight >= waiter.count) {
          waiters.splice(index, 1)
          waiter.resolve()
        }
      }
      void gate.then(() => {
        state.inFlight -= 1
        state.completed += 1
        response.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': '5',
        })
        response.end('audio')
      })
      return
    }
    response.writeHead(404).end()
  })
  const wss = new WebSocketServer({ server })
  wss.on('connection', (socket) => {
    socket.on('message', (data, isBinary) => {
      socket.send(data, { binary: isBinary })
    })
  })
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve())
  })
  upstreamServers.push(server)
  const address = server.address()
  if (typeof address !== 'object' || address === null) {
    throw new Error('上游服务器没有监听端口')
  }
  return {
    server,
    port: address.port,
    state,
    waitForInFlight: (count: number) => {
      if (state.inFlight >= count) return Promise.resolve()
      return new Promise<void>((resolve) => {
        waiters.push({ count, resolve })
      })
    },
    releaseDownloads: () => {
      releaseGate?.()
    },
  }
}

async function waitForCondition(
  condition: () => boolean,
  label: string,
  timeoutMs = 2_000,
): Promise<void> {
  const startedAt = Date.now()
  for (;;) {
    if (condition()) return
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error(`等待条件超时：${label}`)
    }
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
}

async function startProxy(
  upstreamPort: number,
  overrides: { readonly maxHttpConcurrency?: number } = {},
): Promise<HttpQueueProxy> {
  const proxy = createHttpQueueProxy({
    listenPort: 0,
    upstreamHost: '127.0.0.1',
    upstreamPort,
    ...(overrides.maxHttpConcurrency === undefined
      ? {}
      : { maxHttpConcurrency: overrides.maxHttpConcurrency }),
  })
  proxies.push(proxy)
  await proxy.ready
  return proxy
}

function waitEcho(socket: WebSocket, message: string, timeoutMs = 2_000): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`WebSocket 等待回显超时：${message}`))
    }, timeoutMs)
    socket.once('message', (data) => {
      clearTimeout(timer)
      resolve(data.toString())
    })
    socket.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    socket.send(message)
  })
}

describe('Colab 本地 HTTP 下载排队代理', () => {
  it('10 路并发 HTTP 下载峰值并发严格 <= 3 且全部成功并带 Connection: close', async () => {
    const upstream = await startUpstream()
    const proxy = await startProxy(upstream.port, { maxHttpConcurrency: 3 })
    const url = `http://127.0.0.1:${String(proxy.listenPort)}/download`

    const responsesPromise = Promise.all(
      Array.from({ length: 10 }, async () => await fetch(url)),
    )
    await upstream.waitForInFlight(3)
    await waitForCondition(
      () => proxy.stats().activeHttp === 3 && proxy.stats().queued === 7,
      '3 路 HTTP 已进入上游且另有 7 路排队',
    )
    expect(upstream.state.peakInFlight).toBe(3)
    expect(proxy.stats().totalHttp).toBe(10)

    upstream.releaseDownloads()
    const responses = await responsesPromise
    expect(responses).toHaveLength(10)
    for (const response of responses) {
      expect(response.status).toBe(200)
      expect(response.headers.get('connection')).toBe('close')
      expect(await response.text()).toBe('audio')
    }
    expect(upstream.state.completed).toBe(10)
    expect(upstream.state.peakInFlight).toBeLessThanOrEqual(3)
    expect(proxy.stats()).toMatchObject({
      activeWs: 0,
      activeHttp: 0,
      queued: 0,
      totalHttp: 10,
      totalDownload: 10,
    })
  })

  it('HTTP 队列满载时 WebSocket 升级连接不被阻塞且双向消息正常透传', async () => {
    const upstream = await startUpstream()
    const proxy = await startProxy(upstream.port, { maxHttpConcurrency: 3 })

    const downloads = Array.from({ length: 10 }, async () =>
      await fetch(`http://127.0.0.1:${String(proxy.listenPort)}/download`),
    )
    await upstream.waitForInFlight(3)
    await waitForCondition(
      () => proxy.stats().activeHttp === 3 && proxy.stats().queued === 7,
      'HTTP 队列满载',
    )

    const sockets = Array.from(
      { length: 3 },
      () => new WebSocket(`ws://127.0.0.1:${String(proxy.listenPort)}/ws`),
    )
    await Promise.all(
      sockets.map(
        async (socket) =>
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('WebSocket 建连超时')), 2_000)
            socket.once('open', () => {
              clearTimeout(timer)
              resolve()
            })
            socket.once('error', (error) => {
              clearTimeout(timer)
              reject(error)
            })
          }),
      ),
    )
    await waitForCondition(() => proxy.stats().activeWs === 3, '3 路 WebSocket 已建立')
    expect(proxy.stats().totalHttp).toBe(10)
    const echoes = await Promise.all(
      sockets.map(async (socket, index) => await waitEcho(socket, `ping-${String(index)}`)),
    )
    expect(echoes).toEqual(['ping-0', 'ping-1', 'ping-2'])
    // 上游 HTTP 仍被门控阻塞，证明 WebSocket 透传没有排在 HTTP 队列后面。
    expect(proxy.stats().activeHttp).toBe(3)
    expect(proxy.stats().queued).toBe(7)

    for (const socket of sockets) {
      socket.close()
    }
    await waitForCondition(() => proxy.stats().activeWs === 0, 'WebSocket 释放')
    upstream.releaseDownloads()
    const results = await Promise.all(downloads)
    expect(results.every((response) => response.status === 200)).toBe(true)
  })

  it('close() 释放监听端口且重复调用安全', async () => {
    const upstream = await startUpstream()
    const proxy = await startProxy(upstream.port)
    const port = proxy.listenPort
    await proxy.close()
    await proxy.close()

    const probe = createNetServer()
    await new Promise<void>((resolve, reject) => {
      probe.once('error', reject)
      probe.listen(port, '127.0.0.1', () => resolve())
    })
    await new Promise<void>((resolve) => {
      probe.close(() => resolve())
    })
  })

  it('校验绑定地址、上游回环与并发范围', () => {
    expect(() =>
      createHttpQueueProxy({
        listenHost: '0.0.0.0',
        listenPort: 0,
        upstreamHost: '127.0.0.1',
        upstreamPort: 6006,
      }),
    ).toThrow(ConfigError)
    expect(() =>
      createHttpQueueProxy({
        listenPort: 0,
        upstreamHost: '10.0.0.8',
        upstreamPort: 6006,
      }),
    ).toThrow(ConfigError)
    expect(() =>
      createHttpQueueProxy({
        listenPort: 0,
        upstreamHost: '127.0.0.1',
        upstreamPort: 6006,
        maxHttpConcurrency: 0,
      }),
    ).toThrow(ConfigError)
    expect(() =>
      createHttpQueueProxy({
        listenPort: 0,
        upstreamHost: '127.0.0.1',
        upstreamPort: 6006,
        maxHttpConcurrency: 17,
      }),
    ).toThrow(ConfigError)
  })
})


interface TunnelUpstreamHarness {
  readonly server: Server
  readonly port: number
  readonly requests: Array<{ readonly method: string; readonly url: string }>
}

async function startTunnelSplitUpstream(): Promise<TunnelUpstreamHarness> {
  const requests: Array<{ readonly method: string; readonly url: string }> = []
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const method = request.method ?? 'GET'
    const url = request.url ?? '/'
    requests.push({ method, url })
    if (method === 'POST') {
      response.writeHead(201, { 'content-type': 'text/plain', 'content-length': '9' })
      response.end('submitted')
      return
    }
    if (method === 'DELETE') {
      response.writeHead(200, { 'content-type': 'text/plain', 'content-length': '7' })
      response.end('deleted')
      return
    }
    if (url.startsWith('/health')) {
      response.writeHead(200, { 'content-type': 'text/plain', 'content-length': '2' })
      response.end('ok')
      return
    }
    response.writeHead(200, { 'content-type': 'text/plain', 'content-length': '6' })
    response.end('tunnel')
  })
  const wss = new WebSocketServer({ server })
  wss.on('connection', (socket) => {
    socket.on('message', (data, isBinary) => {
      socket.send(data, { binary: isBinary })
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  upstreamServers.push(server)
  const address = server.address()
  if (typeof address !== 'object' || address === null) {
    throw new Error('分流上游没有监听端口')
  }
  return { server, port: address.port, requests }
}

function textResponse(
  statusCode: number,
  text: string,
  headers: Record<string, string> = {},
  method: 'GET' | 'HEAD' = 'GET',
): ColabFileUpstreamResponse {
  const payload = Buffer.from(text)
  let destroyed = false
  const stream = method === 'HEAD' ? null : Readable.from([payload])
  return {
    statusCode,
    headers: {
      'content-type': 'application/octet-stream',
      'content-length': String(payload.length),
      ...headers,
    },
    body: stream,
    destroy: () => {
      destroyed = true
      stream?.destroy()
    },
  }
}

describe('Colab A1 directFilesRoutes 透明分流', () => {
  it('命中前缀的 GET/HEAD 走 A1，POST/DELETE/非匹配 GET/WebSocket 仍走隧道，统计准确且非法路径不回落到隧道', async () => {
    const upstream = await startTunnelSplitUpstream()
    const openCalls: ColabFileOpenInput[] = []
    const proxy = createHttpQueueProxy({
      listenPort: 0,
      upstreamHost: '127.0.0.1',
      upstreamPort: upstream.port,
      maxHttpConcurrency: 3,
      directFiles: {
        session: 'session-direct',
        routes: [
          {
            urlPrefix: '/download/',
            remoteBaseDir: '/content/asyncProxyServer/artifacts',
            maxConcurrency: 2,
          },
        ],
        openFile: async (input) => {
          openCalls.push(input)
          if (input.remotePath.endsWith('/missing.opus')) {
            return textResponse(404, '')
          }
          const range = input.headers?.range
          if (range !== undefined) {
            return textResponse(
              206,
              `A1-range:${input.remotePath}`,
              { 'content-range': 'bytes 0-3/10', 'accept-ranges': 'bytes' },
              input.method,
            )
          }
          return textResponse(200, `A1:${input.remotePath}:${input.method}`, {
            'accept-ranges': 'bytes',
            etag: '"a1-etag"',
          }, input.method)
        },
      },
    })
    proxies.push(proxy)
    await proxy.ready
    const base = `http://127.0.0.1:${String(proxy.listenPort)}`

    const hit = await fetch(`${base}/download/task_1.opus`)
    expect(hit.status).toBe(200)
    expect(await hit.text()).toBe('A1:/content/asyncProxyServer/artifacts/task_1.opus:GET')
    expect(hit.headers.get('accept-ranges')).toBe('bytes')
    expect(hit.headers.get('etag')).toBe('"a1-etag"')
    expect(openCalls[0]).toMatchObject({
      session: 'session-direct',
      remotePath: '/content/asyncProxyServer/artifacts/task_1.opus',
      method: 'GET',
    })

    const ranged = await fetch(`${base}/download/task_1.opus`, {
      headers: { range: 'bytes=0-3', 'if-range': '"a1-etag"', 'if-none-match': '"x"' },
    })
    expect(ranged.status).toBe(206)
    expect(ranged.headers.get('content-range')).toBe('bytes 0-3/10')
    expect(await ranged.text()).toBe('A1-range:/content/asyncProxyServer/artifacts/task_1.opus')
    expect(openCalls[1]?.headers).toEqual({
      range: 'bytes=0-3',
      ifRange: '"a1-etag"',
      ifNoneMatch: '"x"',
    })

    const head = await fetch(`${base}/download/task_2.opus`, { method: 'HEAD' })
    expect(head.status).toBe(200)
    expect(await head.text()).toBe('')
    expect(openCalls[2]).toMatchObject({
      method: 'HEAD',
      remotePath: '/content/asyncProxyServer/artifacts/task_2.opus',
    })

    const missing = await fetch(`${base}/download/missing.opus`)
    expect(missing.status).toBe(404)
    expect(await missing.text()).toBe('')

    const invalid = await new Promise<{ readonly status: number; readonly body: string }>(
      (resolve, reject) => {
        const request = httpRequest(
          {
            host: '127.0.0.1',
            port: proxy.listenPort,
            method: 'GET',
            path: '/download/%2e%2e/secret.opus',
          },
          (response) => {
            let body = ''
            response.on('data', (chunk: Buffer) => {
              body += chunk.toString('utf8')
            })
            response.on('end', () => resolve({ status: response.statusCode ?? 0, body }))
          },
        )
        request.on('error', reject)
        request.end()
      },
    )
    expect(invalid.status).toBe(400)
    expect(JSON.parse(invalid.body)).toMatchObject({ error: { code: 'INVALID_INPUT' } })
    const doubleEncoded = await fetch(`${base}/download/%252e%252e/secret.opus`)
    expect(doubleEncoded.status).toBe(400)
    expect(openCalls).toHaveLength(4)

    const post = await fetch(`${base}/download/task_1.opus`, { method: 'POST' })
    expect(post.status).toBe(201)
    expect(await post.text()).toBe('submitted')
    const del = await fetch(`${base}/download/task_1.opus`, { method: 'DELETE' })
    expect(del.status).toBe(200)
    expect(await del.text()).toBe('deleted')
    const health = await fetch(`${base}/health`)
    expect(health.status).toBe(200)
    expect(await health.text()).toBe('ok')
    const other = await fetch(`${base}/download2/task.opus`)
    expect(other.status).toBe(200)
    expect(await other.text()).toBe('tunnel')
    expect(upstream.requests).toEqual([
      { method: 'POST', url: '/download/task_1.opus' },
      { method: 'DELETE', url: '/download/task_1.opus' },
      { method: 'GET', url: '/health' },
      { method: 'GET', url: '/download2/task.opus' },
    ])
    expect(openCalls).toHaveLength(4)

    const ws = new WebSocket(`ws://127.0.0.1:${String(proxy.listenPort)}/download/ws`)
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('WebSocket 建连超时')), 2_000)
      ws.once('open', () => {
        clearTimeout(timer)
        resolve()
      })
      ws.once('error', (error) => {
        clearTimeout(timer)
        reject(error)
      })
    })
    expect(await waitEcho(ws, 'still-tunneled')).toBe('still-tunneled')
    ws.close()
    await waitForCondition(() => proxy.stats().activeWs === 0, 'WebSocket 释放')
    expect(upstream.requests.some((item) => item.method === 'GET' && item.url === '/download/ws')).toBe(
      false,
    )

    const stats = proxy.stats()
    expect(stats).toMatchObject({
      totalHttp: 4,
      directFilesActive: 0,
      directFilesQueued: 0,
      directFilesTotal: 6,
      directFilesBytes:
        Buffer.byteLength('A1:/content/asyncProxyServer/artifacts/task_1.opus:GET') +
        Buffer.byteLength('A1-range:/content/asyncProxyServer/artifacts/task_1.opus'),
      directFilesErrors: 3,
    })
  })

  it('并发上限排队、排队/执行中中止与 close 回收活动请求', async () => {
    const upstream = await startTunnelSplitUpstream()
    interface Gate {
      readonly path: string
      readonly stream: PassThrough
      destroyed: boolean
    }
    const gates: Gate[] = []
    const openFiles: string[] = []
    const proxy = createHttpQueueProxy({
      listenPort: 0,
      upstreamHost: '127.0.0.1',
      upstreamPort: upstream.port,
      directFiles: {
        session: 'session-direct',
        routes: [
          {
            urlPrefix: '/download/',
            remoteBaseDir: '/content/artifacts',
            maxConcurrency: 1,
          },
        ],
        openFile: async (input) => {
          openFiles.push(input.remotePath)
          const stream = new PassThrough()
          const gate: Gate = { path: input.remotePath, stream, destroyed: false }
          gates.push(gate)
          stream.once('close', () => {
            if (!stream.readableEnded) gate.destroyed = true
          })
          return {
            statusCode: 200,
            headers: { 'content-type': 'application/octet-stream' },
            body: stream,
            destroy: () => {
              gate.destroyed = true
              stream.destroy()
            },
          }
        },
      },
    })
    proxies.push(proxy)
    await proxy.ready
    const base = `http://127.0.0.1:${String(proxy.listenPort)}`

    const firstPromise = fetch(`${base}/download/first.opus`).then(async (response) => ({
      status: response.status,
      text: await response.text(),
    }))
    await waitForCondition(() => proxy.stats().directFilesActive === 1, '首个 A1 请求进入执行')
    expect(proxy.stats()).toMatchObject({
      directFilesActive: 1,
      directFilesQueued: 0,
      directFilesTotal: 1,
    })

    const queuedController = new AbortController()
    const queuedPromise = fetch(`${base}/download/queued.opus`, {
      signal: queuedController.signal,
    })
    await waitForCondition(() => proxy.stats().directFilesQueued === 1, '第二个请求进入排队')
    expect(openFiles).toEqual(['/content/artifacts/first.opus'])
    expect(proxy.stats().directFilesTotal).toBe(2)
    queuedController.abort()
    await expect(queuedPromise).rejects.toThrow()
    await waitForCondition(
      () => proxy.stats().directFilesQueued === 0 && proxy.stats().directFilesErrors === 1,
      '排队请求中止后清理队列',
    )
    expect(openFiles).toEqual(['/content/artifacts/first.opus'])

    gates[0]?.stream.end('first-body')
    const first = await firstPromise
    expect(first).toEqual({ status: 200, text: 'first-body' })
    await waitForCondition(() => proxy.stats().directFilesActive === 0, '首个请求释放并发')
    expect(proxy.stats().directFilesBytes).toBe(Buffer.byteLength('first-body'))

    const activeController = new AbortController()
    const activePromise = fetch(`${base}/download/aborted.opus`, {
      signal: activeController.signal,
    })
    await waitForCondition(() => proxy.stats().directFilesActive === 1, '第三个请求进入执行')
    activeController.abort()
    await expect(activePromise).rejects.toThrow()
    await waitForCondition(
      () => proxy.stats().directFilesActive === 0 && gates[1]?.destroyed === true,
      '执行中请求中止后销毁上游流并释放并发',
    )

    const closingPromise = fetch(`${base}/download/closing.opus`).then(async (response) => ({
      status: response.status,
      text: await response.text(),
    }))
    await waitForCondition(() => proxy.stats().directFilesActive === 1, '第四个请求进入执行')
    await proxy.close()
    await expect(closingPromise).rejects.toThrow()
    await waitForCondition(
      () => gates[2]?.destroyed === true && proxy.stats().directFilesActive === 0,
      'close 中止执行中请求',
    )
  })

  it('directFiles 配置非法时启动期抛 ConfigError', () => {
    expect(() =>
      createHttpQueueProxy({
        listenPort: 0,
        upstreamHost: '127.0.0.1',
        upstreamPort: 6006,
        directFiles: {
          session: '',
          routes: [{ urlPrefix: '/download/', remoteBaseDir: '/content/artifacts' }],
          openFile: async () => textResponse(200, ''),
        },
      }),
    ).toThrow(ConfigError)
    expect(() =>
      createHttpQueueProxy({
        listenPort: 0,
        upstreamHost: '127.0.0.1',
        upstreamPort: 6006,
        directFiles: {
          session: 's',
          routes: [],
          openFile: async () => textResponse(200, ''),
        },
      }),
    ).toThrow(ConfigError)
    expect(() =>
      createHttpQueueProxy({
        listenPort: 0,
        upstreamHost: '127.0.0.1',
        upstreamPort: 6006,
        directFiles: {
          session: 's',
          routes: [{ urlPrefix: '/download/', remoteBaseDir: '/etc' }],
          openFile: async () => textResponse(200, ''),
        },
      }),
    ).toThrow(ConfigError)
  })
})
