import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { connect as netConnect, type Socket } from 'node:net'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import type { ColabConfig } from '../config/paths.js'
import { ConfigError, InvalidInputError } from '../errors.js'
import {
  createColabFilesClient,
  createColabFifoLimiter,
  createOfficialColabFilesCredentialResolver,
  normalizeColabContentFilePath,
  resolveColabFilesCredentialsScriptPath,
  normalizeColabDirectFilesRoute,
  normalizeColabRemoteBaseDir,
  resolveColabDirectFilesRoutePath,
  type ColabFilesClient,
  type ColabFilesCredentialResolver,
  type ColabRuntimeProxyCredentials,
} from './files-proxy.js'


const tempDirs: string[] = []
const clients: ColabFilesClient[] = []
const httpServers: Array<{ close(): Promise<void> }> = []

afterEach(async () => {
  await Promise.all(clients.splice(0).map(async (client) => await client.close()))
  await Promise.all(httpServers.splice(0).map(async (server) => await server.close()))
})

afterAll(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true })
    }
  }
})

function configWith(proxyUrl: string): ColabConfig {
  return {
    cdpPort: 9358,
    chromeProfileDir: 'C:\\colab-profile',
    proxyUrl,
    cliBin: 'colab',
    colabUrl: 'https://colab.research.google.com/',
    stateDir: '/state/colab',
    tunnelStateDir: '/state/colab/tunnels',
    cliTimeoutMs: 10_000,
  }
}

async function makeTempDir(prefix: string): Promise<string> {
  const base = join(process.cwd(), '.tmp')
  await mkdir(base, { recursive: true })
  const dir = await mkdtemp(join(base, prefix))
  tempDirs.push(dir)
  return dir
}

async function generateSelfSignedCert(): Promise<{ readonly key: string; readonly cert: string }> {
  const dir = await makeTempDir('colab-files-cert-')
  const keyPath = join(dir, 'key.pem')
  const certPath = join(dir, 'cert.pem')
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-keyout',
      keyPath,
      '-out',
      certPath,
      '-days',
      '1',
      '-nodes',
      '-subj',
      '/CN=localhost',
      '-addext',
      'subjectAltName=DNS:localhost,IP:127.0.0.1',
    ],
    { stdio: 'ignore' },
  )
  return {
    key: await readFile(keyPath, 'utf8'),
    cert: await readFile(certPath, 'utf8'),
  }
}

interface ConnectProxyHarness {
  readonly port: number
  readonly targets: string[]
  close(): Promise<void>
}

async function startConnectProxy(): Promise<ConnectProxyHarness> {
  const targets: string[] = []
  const sockets = new Set<Socket>()
  const server = createHttpServer()
  server.on('connect', (request, clientSocket: Socket, head) => {
    targets.push(request.url ?? '')
    sockets.add(clientSocket)
    clientSocket.once('close', () => sockets.delete(clientSocket))
    const target = request.url ?? ''
    const splitIndex = target.lastIndexOf(':')
    const host = splitIndex >= 0 ? target.slice(0, splitIndex) : target
    const port = splitIndex >= 0 ? Number(target.slice(splitIndex + 1)) : 443
    const upstream = netConnect(port, host, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length > 0) upstream.write(head)
      upstream.pipe(clientSocket)
      clientSocket.pipe(upstream)
    })
    sockets.add(upstream)
    upstream.once('close', () => sockets.delete(upstream))
    upstream.once('error', () => clientSocket.destroy())
    clientSocket.once('error', () => upstream.destroy())
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address()
  if (typeof address !== 'object' || address === null) {
    throw new Error('代理未监听')
  }
  const port = address.port
  httpServers.push({
    close: async () => {
      for (const socket of sockets) socket.destroy()
      sockets.clear()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  })
  return { port, targets, close: async () => undefined }
}

interface UpstreamState {
  validToken: string
  rejectStatus: 404 | 401 | 403
  slowClosed: boolean
  slowCloseWaiters: Array<() => void>
  hangRequests: number
  hangWaiters: Array<() => void>
  requests: Array<{ readonly method: string; readonly path: string; readonly token: string | undefined }>
}

interface UpstreamHarness {
  readonly port: number
  readonly state: UpstreamState
  waitSlowClosed(): Promise<void>
  waitForHang(): Promise<void>
  close(): Promise<void>
}

const CONTENT = Buffer.from('0123456789abcdef')

async function startHttpsUpstream(cert: { key: string; cert: string }): Promise<UpstreamHarness> {
  const state: UpstreamState = {
    validToken: 'token-v1',
    rejectStatus: 404,
    slowClosed: false,
    slowCloseWaiters: [],
    hangRequests: 0,
    hangWaiters: [],
    requests: [],
  }
  const handler = (request: IncomingMessage, response: ServerResponse): void => {
    const method = request.method ?? 'GET'
    const path = request.url ?? '/'
    const token =
      typeof request.headers['x-colab-runtime-proxy-token'] === 'string'
        ? request.headers['x-colab-runtime-proxy-token']
        : undefined
    state.requests.push({ method, path, token })
    if (token !== state.validToken) {
      response.writeHead(state.rejectStatus, { 'content-length': '0' })
      response.end()
      return
    }
    if (path === '/files/content/bench/data.bin') {
      const etag = '"etag-v1"'
      const lastModified = 'Wed, 24 Dec 2026 08:00:00 GMT'
      const baseHeaders: Record<string, string> = {
        'content-type': 'application/octet-stream',
        'accept-ranges': 'bytes',
        etag,
        'last-modified': lastModified,
      }
      if (request.headers['if-none-match'] === etag) {
        response.writeHead(304, baseHeaders)
        response.end()
        return
      }
      const rangeHeader = request.headers['range']
      if (typeof rangeHeader === 'string') {
        const match = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader)
        if (match !== null) {
          const start = Number(match[1])
          const endRaw = match[2]
          const end = endRaw !== undefined && endRaw.length > 0 ? Number(endRaw) : CONTENT.length - 1
          if (start >= CONTENT.length || end < start) {
            response.writeHead(416, {
              ...baseHeaders,
              'content-range': `bytes */${String(CONTENT.length)}`,
              'content-length': '0',
            })
            response.end()
            return
          }
          const boundedEnd = Math.min(end, CONTENT.length - 1)
          const chunk = CONTENT.subarray(start, boundedEnd + 1)
          response.writeHead(206, {
            ...baseHeaders,
            'content-range': `bytes ${String(start)}-${String(boundedEnd)}/${String(CONTENT.length)}`,
            'content-length': String(chunk.length),
          })
          if (method === 'HEAD') {
            response.end()
          } else {
            response.end(chunk)
          }
          return
        }
      }
      response.writeHead(200, {
        ...baseHeaders,
        'content-length': String(CONTENT.length),
      })
      if (method === 'HEAD') {
        response.end()
      } else {
        response.end(CONTENT)
      }
      return
    }
    if (path === '/files/content/bench/hang.bin') {
      state.hangRequests += 1
      for (const resolve of state.hangWaiters.splice(0)) resolve()
      return
    }
    if (path === '/files/content/bench/slow.bin') {
      response.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': String(1024 * 1024),
      })
      if (method === 'HEAD') {
        response.end()
        return
      }
      let sent = 0
      const chunk = Buffer.alloc(64 * 1024, 0x61)
      const interval = setInterval(() => {
        if (sent >= 1024 * 1024) {
          clearInterval(interval)
          response.end()
          return
        }
        sent += chunk.length
        if (!response.write(chunk)) {
          // 继续按间隔写，测试只关心中止时关闭上游。
        }
      }, 5)
      response.once('close', () => {
        clearInterval(interval)
        if (!response.writableEnded) {
          state.slowClosed = true
          for (const resolve of state.slowCloseWaiters.splice(0)) resolve()
        }
      })
      return
    }
    response.writeHead(404, { 'content-length': '0' })
    response.end()
  }
  const server = createHttpsServer({ key: cert.key, cert: cert.cert }, handler)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address()
  if (typeof address !== 'object' || address === null) {
    throw new Error('上游未监听')
  }
  const close = async (): Promise<void> => {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
  httpServers.push({ close })
  return {
    port: address.port,
    state,
    waitSlowClosed: async () => {
      if (state.slowClosed) return
      await new Promise<void>((resolve) => state.slowCloseWaiters.push(resolve))
    },
    waitForHang: async () => {
      if (state.hangRequests > 0) return
      await new Promise<void>((resolve) => state.hangWaiters.push(resolve))
    },
    close,
  }
}

async function readUpstreamBody(response: Awaited<ReturnType<ColabFilesClient['openFile']>>): Promise<Buffer> {
  if (response.body === null) return Buffer.alloc(0)
  const chunks: Buffer[] = []
  for await (const chunk of response.body) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string))
  }
  return Buffer.concat(chunks)
}

interface EditableResolver extends ColabFilesCredentialResolver {
  readonly calls: string[]
  credentials: ColabRuntimeProxyCredentials
}

function makeResolver(initial: ColabRuntimeProxyCredentials): EditableResolver {
  const calls: string[] = []
  const resolver: EditableResolver = {
    calls,
    credentials: initial,
    resolve: async (session: string) => {
      calls.push(session)
      return { ...resolver.credentials }
    },
  }
  return resolver
}

describe('Colab A1 路径与分流校验', () => {
  it('规范路径仅接受 /content 下的普通文件路径', () => {
    expect(normalizeColabContentFilePath('/content/a/b.bin')).toBe('/content/a/b.bin')
    const invalid = [
      '',
      '/content',
      '/content/',
      '/content/../etc/passwd',
      '/content/a/./b',
      '/content/a//b',
      '/content/a\\b',
      '/content/a\u0000b',
      '/content/a\nb',
      '/content/%2e%2e/x',
      '/content/a%2fb',
      '/content/a%5cb',
      '/content/a%252eb',
      '/content/a?x=1',
      '/content/a#frag',
      '/other/file',
      'content/a',
      '/content/dir/',
    ]
    for (const path of invalid) {
      expect(() => normalizeColabContentFilePath(path), path).toThrow(InvalidInputError)
    }
  })

  it('remoteBaseDir 与 directFilesRoutes 校验边界', () => {
    expect(normalizeColabRemoteBaseDir('/content')).toBe('/content')
    expect(normalizeColabRemoteBaseDir('/content/artifacts/')).toBe('/content/artifacts')
    expect(() => normalizeColabRemoteBaseDir('/content/../x')).toThrow(InvalidInputError)
    expect(() => normalizeColabRemoteBaseDir('/other/x')).toThrow(InvalidInputError)
    expect(
      normalizeColabDirectFilesRoute({
        urlPrefix: '/download/',
        remoteBaseDir: '/content/artifacts',
      }),
    ).toEqual({
      urlPrefix: '/download/',
      remoteBaseDir: '/content/artifacts',
      maxConcurrency: 3,
    })
    expect(
      normalizeColabDirectFilesRoute({
        urlPrefix: '/d/',
        remoteBaseDir: '/content/artifacts',
        maxConcurrency: 16,
      }).maxConcurrency,
    ).toBe(16)
    const badRoutes = [
      { urlPrefix: 'download/', remoteBaseDir: '/content/artifacts' },
      { urlPrefix: '/down..load/', remoteBaseDir: '/content/artifacts' },
      { urlPrefix: '/download/?x=1', remoteBaseDir: '/content/artifacts' },
      { urlPrefix: '/download/%2e', remoteBaseDir: '/content/artifacts' },
      { urlPrefix: '/download/\u0000', remoteBaseDir: '/content/artifacts' },
      { urlPrefix: '/download/', remoteBaseDir: '/other/artifacts' },
      { urlPrefix: '/download/', remoteBaseDir: '/content/../artifacts' },
      { urlPrefix: '/download/', remoteBaseDir: '/content/artifacts', maxConcurrency: 0 },
      { urlPrefix: '/download/', remoteBaseDir: '/content/artifacts', maxConcurrency: 17 },
    ]
    for (const route of badRoutes) {
      expect(() => normalizeColabDirectFilesRoute(route), JSON.stringify(route)).toThrow(ConfigError)
    }
  })

  it('directFilesRoutes 只匹配 GET/HEAD 前缀并拒绝穿越与编码逃逸', () => {
    const route = normalizeColabDirectFilesRoute({
      urlPrefix: '/download/',
      remoteBaseDir: '/content/asyncProxyServer/artifacts',
    })
    expect(resolveColabDirectFilesRoutePath(route, 'GET', '/download/task_1.opus')).toBe(
      '/content/asyncProxyServer/artifacts/task_1.opus',
    )
    expect(resolveColabDirectFilesRoutePath(route, 'HEAD', '/download/task_1.opus?x=1')).toBe(
      '/content/asyncProxyServer/artifacts/task_1.opus',
    )
    expect(resolveColabDirectFilesRoutePath(route, 'POST', '/download/task_1.opus')).toBeNull()
    expect(resolveColabDirectFilesRoutePath(route, 'GET', '/health')).toBeNull()
    expect(resolveColabDirectFilesRoutePath(route, 'GET', '/download2/x')).toBeNull()
    const invalidUrls = [
      '/download/',
      '/download/..',
      '/download/../secret',
      '/download/%2e%2e/secret',
      '/download/%2E%2E%2Fsecret',
      '/download/a%2fb',
      '/download/a%5cb',
      '/download/a%252eb',
      '/download/a\\b',
      '/download/a\u0000b',
      '/download/a/./b',
      '/download/a//b',
      '/download/dir/',
    ]
    for (const url of invalidUrls) {
      expect(() => resolveColabDirectFilesRoutePath(route, 'GET', url), url).toThrow(
        InvalidInputError,
      )
    }
  })
})

describe('Colab FIFO 并发限制器', () => {
  it('严格 FIFO、拒绝非法范围并支持排队取消', async () => {
    expect(() => createColabFifoLimiter(0)).toThrow(ConfigError)
    expect(() => createColabFifoLimiter(17)).toThrow(ConfigError)
    const limiter = createColabFifoLimiter(2)
    const order: number[] = []
    const first = await limiter.acquire()
    const second = await limiter.acquire()
    expect(limiter.stats()).toEqual({ active: 2, queued: 0 })
    const thirdPromise = limiter.acquire().then((release) => {
      order.push(3)
      return release
    })
    const fourthController = new AbortController()
    const fourthPromise = limiter.acquire(fourthController.signal).then((release) => {
      order.push(4)
      return release
    })
    const fifthPromise = limiter.acquire().then((release) => {
      order.push(5)
      return release
    })
    expect(limiter.stats()).toEqual({ active: 2, queued: 3 })
    fourthController.abort()
    await expect(fourthPromise).rejects.toMatchObject({ name: 'AbortError' })
    expect(limiter.stats()).toEqual({ active: 2, queued: 2 })
    second()
    const thirdRelease = await thirdPromise
    expect(order).toEqual([3])
    expect(limiter.stats()).toEqual({ active: 2, queued: 1 })
    first()
    const fifthRelease = await fifthPromise
    expect(order).toEqual([3, 5])
    thirdRelease()
    fifthRelease()
    expect(limiter.stats()).toEqual({ active: 0, queued: 0 })
    limiter.close()
    await expect(limiter.acquire()).rejects.toMatchObject({ name: 'AbortError' })
  })
})

describe('官方 Colab 凭据解析脚本', () => {
  it('按 endpoint 取最新 assignment 的 url/token，缺失 endpoint 返回 COLAB_SESSION_NOT_FOUND 且不自动建机', async () => {
    const dir = await makeTempDir('colab-files-cli-')
    const logPath = join(dir, 'log.jsonl')
    const write = async (relative: string, content: string): Promise<void> => {
      const path = join(dir, relative)
      await mkdir(join(path, '..'), { recursive: true })
      await writeFile(path, content, 'utf8')
    }
    await write('colab_cli/__init__.py', '')
    await write(
      'colab_cli/common.py',
      `import json, os

class Info:
    def __init__(self, token, url, expires):
        self.token = token
        self.url = url
        self._expires = expires
    def expires_at(self):
        return self._expires

class Assignment:
    def __init__(self, endpoint, token, url, expires):
        self.endpoint = endpoint
        self.runtime_proxy_info = Info(token, url, expires)

class Client:
    def list_assignments(self):
        with open(os.environ["FAKE_COLAB_LOG"], "a", encoding="utf-8") as handle:
            handle.write(json.dumps({
                "event": "list_assignments",
                "http_proxy": os.environ.get("http_proxy"),
                "https_proxy": os.environ.get("https_proxy"),
                "HTTP_PROXY": os.environ.get("HTTP_PROXY"),
                "HTTPS_PROXY": os.environ.get("HTTPS_PROXY"),
                "no_proxy": os.environ.get("no_proxy"),
                "NO_PROXY": os.environ.get("NO_PROXY"),
            }) + "\\n")
        return [
            Assignment("https://x.tun/m/old", "old-token", "https://old.tun/m/ws", None),
            Assignment("https://x.tun/m/abc", "stale-token", "https://stale.tun/m/ws", None),
            Assignment("https://x.tun/m/abc", "latest-token", "https://latest.tun/m/ws", "2030-02-03T04:05:06+00:00"),
        ]

class State:
    client = Client()

state = State()
`,
    )
    const fakeCli = join(dir, 'fake-colab')
    await writeFile(fakeCli, '#!/usr/bin/env python3\n', 'utf8')
    await chmod(fakeCli, 0o755)
    const customProxy = 'http://127.0.0.1:18080'
    const resolver = createOfficialColabFilesCredentialResolver({
      cliBin: fakeCli,
      proxyUrl: customProxy,
      timeoutMs: 5_000,
      baseEnv: {
        PATH: process.env['PATH'] ?? '',
        PYTHONPATH: dir,
        FAKE_COLAB_LOG: logPath,
      },
    })
    const credentials = await resolver.resolve('https://x.tun/m/abc')
    expect(credentials).toEqual({
      url: 'https://latest.tun/m/ws',
      token: 'latest-token',
      expiresAt: '2030-02-03T04:05:06+00:00',
    })
    await expect(resolver.resolve('https://x.tun/m/missing')).rejects.toMatchObject({
      code: 'COLAB_SESSION_NOT_FOUND',
    })
    const lines = (await readFile(logPath, 'utf8'))
      .trim()
      .split('\n')
      .map(
        (line) =>
          JSON.parse(line) as {
            readonly event: string
            readonly http_proxy?: string
            readonly https_proxy?: string
            readonly HTTP_PROXY?: string
            readonly HTTPS_PROXY?: string
            readonly no_proxy?: string
            readonly NO_PROXY?: string
          },
      )
    expect(lines.map((entry) => entry.event)).toEqual(['list_assignments', 'list_assignments'])
    expect(lines[0]).toMatchObject({
      http_proxy: customProxy,
      https_proxy: customProxy,
      HTTP_PROXY: customProxy,
      HTTPS_PROXY: customProxy,
      no_proxy: 'localhost,127.0.0.1,::1',
      NO_PROXY: 'localhost,127.0.0.1,::1',
    })
    expect(JSON.stringify(lines)).not.toContain('AUTO_CREATE')
  })

  it('解析超时先 SIGTERM，宽限期后升级 SIGKILL', async () => {
    const signals: string[] = []
    const fakeChild = new EventEmitter() as ChildProcess
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    Object.assign(fakeChild, {
      stdout,
      stderr,
      exitCode: null,
      signalCode: null,
      killed: false,
      kill: (signal: string) => {
        signals.push(signal)
        return true
      },
    })
    const resolver = createOfficialColabFilesCredentialResolver({
      cliBin: '/opt/colab',
      timeoutMs: 15,
      killGraceMs: 15,
      spawnProcess: (() => fakeChild) as unknown as typeof spawn,
    })
    await expect(resolver.resolve('https://x.tun/m/abc')).rejects.toMatchObject({
      code: 'COLAB_FILES_PROXY_ERROR',
    })
    await new Promise<void>((resolve) => setTimeout(resolve, 60))
    expect(signals).toEqual(['SIGTERM', 'SIGKILL'])
  })

  it('脚本收到 SIGTERM 会转发给忽略 SIGTERM 的子进程，宽限后 SIGKILL 并以非零码退出', async () => {
    const dir = await makeTempDir('colab-files-sig-')
    const signalLogPath = join(dir, 'signals.jsonl')
    const pidFilePath = join(dir, 'child.pid')
    const wrapperPath = join(dir, 'hanging-python')
    await writeFile(
      wrapperPath,
      `#!/usr/bin/env python3
import json
import os
import signal
import time

def on_term(signum, frame):
    with open(os.environ['FAKE_SIGNAL_LOG'], 'a', encoding='utf-8') as handle:
        handle.write(json.dumps({'signal': 'SIGTERM'}) + '\\n')

signal.signal(signal.SIGTERM, on_term)
with open(os.environ['FAKE_PID_FILE'], 'w', encoding='utf-8') as handle:
    handle.write(str(os.getpid()))
while True:
    time.sleep(0.05)
`,
      'utf8',
    )
    await chmod(wrapperPath, 0o755)
    const fakeCli = join(dir, 'fake-colab')
    await writeFile(fakeCli, `#!${wrapperPath}\n`, 'utf8')
    await chmod(fakeCli, 0o755)
    const scriptPath = resolveColabFilesCredentialsScriptPath()
    const scriptChild = spawn(
      process.execPath,
      [
        scriptPath,
        '--session',
        'https://x.tun/m/slow',
        '--cli',
        fakeCli,
        '--proxy',
        'http://127.0.0.1:10808',
      ],
      {
        env: {
          PATH: process.env['PATH'] ?? '',
          FAKE_SIGNAL_LOG: signalLogPath,
          FAKE_PID_FILE: pidFilePath,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    )
    try {
      let childPid = 0
      const startedAt = Date.now()
      while (childPid === 0) {
        if (Date.now() - startedAt > 3_000) {
          throw new Error('等待假 Python 子进程启动超时')
        }
        try {
          const raw = (await readFile(pidFilePath, 'utf8')).trim()
          if (/^\d+$/.test(raw)) {
            childPid = Number(raw)
            break
          }
        } catch {
          // 文件尚未写出，继续轮询。
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 10))
      }
      expect(childPid).toBeGreaterThan(0)
      scriptChild.kill('SIGTERM')
      const exit = await new Promise<{ readonly code: number | null; readonly signal: string | null }>(
        (resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('等待脚本退出超时')), 5_000)
          scriptChild.once('close', (code, signal) => {
            clearTimeout(timer)
            resolve({ code, signal })
          })
        },
      )
      expect(exit.signal).toBeNull()
      expect(exit.code).toBe(1)
      const signalEntries = (await readFile(signalLogPath, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { readonly signal: string })
      expect(signalEntries.map((entry) => entry.signal)).toEqual(['SIGTERM'])
      const goneAt = Date.now()
      let stillAlive = true
      while (stillAlive) {
        try {
          process.kill(childPid, 0)
        } catch {
          stillAlive = false
          break
        }
        if (Date.now() - goneAt > 2_000) {
          throw new Error('假 Python 子进程未被 SIGKILL 清理')
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 10))
      }
    } finally {
      if (scriptChild.exitCode === null && scriptChild.signalCode === null) {
        scriptChild.kill('SIGKILL')
      }
    }
  })
})

describe('Colab A1 原生 /files/ 流式客户端', () => {
  it('经本机 CONNECT 代理原生 HTTPS 流式 200、Range 206、越界 416、304 与 HEAD', async () => {
    const cert = await generateSelfSignedCert()
    const proxy = await startConnectProxy()
    const upstream = await startHttpsUpstream(cert)
    const resolver = makeResolver({
      url: `https://localhost:${String(upstream.port)}`,
      token: 'token-v1',
    })
    const client = createColabFilesClient({
      config: configWith(`http://127.0.0.1:${String(proxy.port)}`),
      credentialResolver: resolver,
      tlsOptions: { ca: cert.cert },
      connectTimeoutMs: 3_000,
    })
    clients.push(client)

    const full = await client.openFile({
      session: 'session-1',
      remotePath: '/content/bench/data.bin',
      method: 'GET',
    })
    expect(full.statusCode).toBe(200)
    expect(full.headers).toMatchObject({
      'content-type': 'application/octet-stream',
      'content-length': '16',
      'accept-ranges': 'bytes',
      etag: '"etag-v1"',
    })
    expect((await readUpstreamBody(full)).toString()).toBe('0123456789abcdef')
    expect(proxy.targets).toContain(`localhost:${String(upstream.port)}`)
    expect(upstream.state.requests[0]).toMatchObject({
      method: 'GET',
      path: '/files/content/bench/data.bin',
      token: 'token-v1',
    })

    const ranged = await client.openFile({
      session: 'session-1',
      remotePath: '/content/bench/data.bin',
      method: 'GET',
      headers: { range: 'bytes=4-9' },
    })
    expect(ranged.statusCode).toBe(206)
    expect(ranged.headers['content-range']).toBe('bytes 4-9/16')
    expect((await readUpstreamBody(ranged)).toString()).toBe('456789')

    const outOfRange = await client.openFile({
      session: 'session-1',
      remotePath: '/content/bench/data.bin',
      method: 'GET',
      headers: { range: 'bytes=999-' },
    })
    expect(outOfRange.statusCode).toBe(416)
    expect(outOfRange.headers['content-range']).toBe('bytes */16')
    await readUpstreamBody(outOfRange)

    const notModified = await client.openFile({
      session: 'session-1',
      remotePath: '/content/bench/data.bin',
      method: 'GET',
      headers: { ifNoneMatch: '"etag-v1"' },
    })
    expect(notModified.statusCode).toBe(304)
    expect(notModified.body).toBeNull()

    const head = await client.openFile({
      session: 'session-1',
      remotePath: '/content/bench/data.bin',
      method: 'HEAD',
    })
    expect(head.statusCode).toBe(200)
    expect(head.headers['content-length']).toBe('16')
    expect(head.body).toBeNull()

    // 多次 HEAD/304 后内部活动响应句柄不得滞留。
    for (let index = 0; index < 5; index += 1) {
      const loopHead = await client.openFile({
        session: 'session-1',
        remotePath: '/content/bench/data.bin',
        method: 'HEAD',
      })
      expect(loopHead.statusCode).toBe(200)
      expect(loopHead.body).toBeNull()
      const loopNotModified = await client.openFile({
        session: 'session-1',
        remotePath: '/content/bench/data.bin',
        method: 'GET',
        headers: { ifNoneMatch: '"etag-v1"' },
      })
      expect(loopNotModified.statusCode).toBe(304)
      expect(loopNotModified.body).toBeNull()
    }
    expect(typeof client.activeResponseCount).toBe('function')
    expect(client.activeResponseCount?.()).toBe(0)
  })

  it('401/403 与缓存态首次 404 自动刷新凭据重试一次，且不无限循环', async () => {
    const cert = await generateSelfSignedCert()
    const proxy = await startConnectProxy()
    const upstream = await startHttpsUpstream(cert)

    for (const status of [401, 403] as const) {
      // 第一次解析给出失效 token，刷新后给出有效 token。
      let calls = 0
      const dynamicResolver: ColabFilesCredentialResolver = {
        resolve: async () => {
          calls += 1
          return {
            url: `https://localhost:${String(upstream.port)}`,
            token: calls === 1 ? 'stale-token' : 'token-v1',
          }
        },
      }
      upstream.state.validToken = 'token-v1'
      upstream.state.rejectStatus = status
      const client = createColabFilesClient({
        config: configWith(`http://127.0.0.1:${String(proxy.port)}`),
        credentialResolver: dynamicResolver,
        tlsOptions: { ca: cert.cert },
        connectTimeoutMs: 3_000,
      })
      clients.push(client)
      const response = await client.openFile({
        session: `session-${String(status)}`,
        remotePath: '/content/bench/data.bin',
        method: 'GET',
      })
      expect(response.statusCode).toBe(200)
      expect((await readUpstreamBody(response)).toString()).toBe('0123456789abcdef')
      expect(calls).toBe(2)
      await client.close()
    }

    // 缓存态首次 404：官方无/失效凭据访问 /files 返回 404，应刷新后重试一次。
    upstream.state.validToken = 'token-v1'
    upstream.state.rejectStatus = 404
    let cachedCalls = 0
    let activeToken = 'token-v1'
    const resolveCurrent = async (): Promise<ColabRuntimeProxyCredentials> => {
      cachedCalls += 1
      return { url: `https://localhost:${String(upstream.port)}`, token: activeToken }
    }
    const cachedClient = createColabFilesClient({
      config: configWith(`http://127.0.0.1:${String(proxy.port)}`),
      credentialResolver: { resolve: resolveCurrent },
      tlsOptions: { ca: cert.cert },
      connectTimeoutMs: 3_000,
    })
    clients.push(cachedClient)
    const prime = await cachedClient.openFile({
      session: 'session-cached',
      remotePath: '/content/bench/data.bin',
      method: 'GET',
    })
    expect(prime.statusCode).toBe(200)
    await readUpstreamBody(prime)
    expect(cachedCalls).toBe(1)
    upstream.state.validToken = 'token-v2'
    activeToken = 'token-v2'
    const refreshed = await cachedClient.openFile({
      session: 'session-cached',
      remotePath: '/content/bench/data.bin',
      method: 'GET',
    })
    expect(refreshed.statusCode).toBe(200)
    expect((await readUpstreamBody(refreshed)).toString()).toBe('0123456789abcdef')
    expect(cachedCalls).toBe(2)

    // 新解析凭据直接 404 时不刷新、直接透传（由 REST 层映射文件不存在）。
    upstream.state.validToken = 'token-v1'
    upstream.state.rejectStatus = 404
    let freshCalls = 0
    const missingClient = createColabFilesClient({
      config: configWith(`http://127.0.0.1:${String(proxy.port)}`),
      credentialResolver: {
        resolve: async () => {
          freshCalls += 1
          return { url: `https://localhost:${String(upstream.port)}`, token: 'token-v1' }
        },
      },
      tlsOptions: { ca: cert.cert },
      connectTimeoutMs: 3_000,
    })
    clients.push(missingClient)
    const missing = await missingClient.openFile({
      session: 'session-missing',
      remotePath: '/content/bench/missing.bin',
      method: 'GET',
    })
    expect(missing.statusCode).toBe(404)
    await readUpstreamBody(missing)
    expect(freshCalls).toBe(1)

    // 持续 401/403 严格最多重试一次：解析恰好 2 次后抛 COLAB_FILES_PROXY_ERROR。
    for (const status of [401, 403] as const) {
      upstream.state.rejectStatus = status
      let loopCalls = 0
      const loopLoggerMessages: string[] = []
      const loopClient = createColabFilesClient({
        config: configWith(`http://127.0.0.1:${String(proxy.port)}`),
        credentialResolver: {
          resolve: async () => {
            loopCalls += 1
            return { url: `https://localhost:${String(upstream.port)}`, token: 'always-bad' }
          },
        },
        tlsOptions: { ca: cert.cert },
        connectTimeoutMs: 3_000,
        logger: {
          info: (event, fields) => loopLoggerMessages.push(JSON.stringify({ event, fields })),
          warn: (event, fields) => loopLoggerMessages.push(JSON.stringify({ event, fields })),
          error: (event, fields) => loopLoggerMessages.push(JSON.stringify({ event, fields })),
        },
      })
      clients.push(loopClient)
      await expect(
        loopClient.openFile({
          session: `session-loop-${String(status)}`,
          remotePath: '/content/bench/data.bin',
          method: 'GET',
        }),
      ).rejects.toMatchObject({ code: 'COLAB_FILES_PROXY_ERROR' })
      expect(loopCalls).toBe(2)
      expect(loopLoggerMessages.join('\n')).not.toContain('always-bad')
    }
  })

  it('客户端中止会销毁上游流并清理活动句柄', async () => {
    const cert = await generateSelfSignedCert()
    const proxy = await startConnectProxy()
    const upstream = await startHttpsUpstream(cert)
    const client = createColabFilesClient({
      config: configWith(`http://127.0.0.1:${String(proxy.port)}`),
      credentialResolver: {
        resolve: async () => ({
          url: `https://localhost:${String(upstream.port)}`,
          token: 'token-v1',
        }),
      },
      tlsOptions: { ca: cert.cert },
      connectTimeoutMs: 3_000,
    })
    clients.push(client)
    const controller = new AbortController()
    const opened = await client.openFile({
      session: 'session-slow',
      remotePath: '/content/bench/slow.bin',
      method: 'GET',
      signal: controller.signal,
    })
    expect(opened.statusCode).toBe(200)
    const body = opened.body
    expect(body).not.toBeNull()
    let sawChunk = false
    if (body !== null) {
      body.once('data', () => {
        sawChunk = true
        controller.abort()
      })
      await new Promise<void>((resolve) => {
        body.once('close', () => resolve())
        body.once('error', () => resolve())
        body.resume()
      })
    }
    expect(sawChunk).toBe(true)
    await upstream.waitSlowClosed()

    const preAborted = new AbortController()
    preAborted.abort()
    await expect(
      client.openFile({
        session: 'session-slow',
        remotePath: '/content/bench/data.bin',
        method: 'GET',
        signal: preAborted.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('close() 会中止等待上游响应头的请求并清理连接', async () => {
    const cert = await generateSelfSignedCert()
    const proxy = await startConnectProxy()
    const upstream = await startHttpsUpstream(cert)
    const client = createColabFilesClient({
      config: configWith(`http://127.0.0.1:${String(proxy.port)}`),
      credentialResolver: {
        resolve: async () => ({
          url: `https://localhost:${String(upstream.port)}`,
          token: 'token-v1',
        }),
      },
      tlsOptions: { ca: cert.cert },
      connectTimeoutMs: 10_000,
    })
    clients.push(client)
    const pending = client.openFile({
      session: 'session-hang',
      remotePath: '/content/bench/hang.bin',
      method: 'GET',
    })
    await upstream.waitForHang()
    const startedAt = Date.now()
    await client.close()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(Date.now() - startedAt).toBeLessThan(1_000)
  })

  it('失败错误与日志不泄漏官方 proxy token 或系统错误码', async () => {
    const cert = await generateSelfSignedCert()
    const proxy = await startConnectProxy()
    const upstream = await startHttpsUpstream(cert)
    const logs: string[] = []
    const logger = {
      info: (event: string, fields?: Record<string, unknown>) =>
        logs.push(JSON.stringify({ event, fields })),
      warn: (event: string, fields?: Record<string, unknown>) =>
        logs.push(JSON.stringify({ event, fields })),
      error: (event: string, fields?: Record<string, unknown>) =>
        logs.push(JSON.stringify({ event, fields })),
    }
    const secretToken = 'super-secret-proxy-token-123'
    const client = createColabFilesClient({
      config: configWith(`http://127.0.0.1:${String(proxy.port)}`),
      credentialResolver: {
        resolve: async () => ({
          url: `https://localhost:${String(upstream.port)}`,
          token: secretToken,
        }),
      },
      tlsOptions: { ca: cert.cert },
      connectTimeoutMs: 3_000,
      logger,
    })
    clients.push(client)
    upstream.state.validToken = 'different-token'
    upstream.state.rejectStatus = 401
    let caught: unknown
    try {
      await client.openFile({
        session: 'session-secret',
        remotePath: '/content/bench/data.bin',
        method: 'GET',
      })
    } catch (error: unknown) {
      caught = error
    }
    expect(caught).toBeInstanceOf(Error)
    const errorText = `${(caught as Error).message}\n${(caught as Error).stack ?? ''}`
    expect(errorText).not.toContain(secretToken)
    expect(errorText).not.toContain('ECONNREFUSED')
    expect(errorText).not.toContain('ENOTFOUND')
    expect(logs.join('\n')).not.toContain(secretToken)

    // 代理不可达也只暴露稳定错误码，不泄漏系统错误码或 token。
    const offline = createColabFilesClient({
      config: configWith('http://127.0.0.1:1'),
      credentialResolver: {
        resolve: async () => ({
          url: `https://localhost:${String(upstream.port)}`,
          token: secretToken,
        }),
      },
      tlsOptions: { ca: cert.cert },
      connectTimeoutMs: 2_000,
    })
    clients.push(offline)
    let offlineError: unknown
    try {
      await offline.openFile({
        session: 'session-offline',
        remotePath: '/content/bench/data.bin',
        method: 'GET',
      })
    } catch (error: unknown) {
      offlineError = error
    }
    expect(offlineError).toMatchObject({ code: 'COLAB_FILES_PROXY_ERROR' })
    const offlineText = `${(offlineError as Error).message}`
    expect(offlineText).not.toContain(secretToken)
    expect(offlineText).not.toContain('ECONNREFUSED')
  })
})

