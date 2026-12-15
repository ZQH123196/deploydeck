import { afterEach, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import type {
  InteractiveShellSession,
  OpenShellOptions,
  ShellSessionHandlers,
  ShellSessionOutcome,
  SshShellPort,
  TerminalSize,
} from '../ssh/ports.js'
import {
  startHttpService,
  type PtyServiceOptions,
  type ServiceHandle,
} from './server.js'
import type { PtyServerMessage } from './pty-protocol.js'

const handles: ServiceHandle[] = []

afterEach(async () => {
  await Promise.all(handles.splice(0).map(async (handle) => await handle.close()))
})

interface Deferred<T> {
  readonly promise: Promise<T>
  resolve(value: T): void
  reject(error: unknown): void
}

function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => undefined
  let reject: (error: unknown) => void = () => undefined
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function delay(milliseconds: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, milliseconds))
}

class FakeShell implements InteractiveShellSession {
  readonly writes: string[] = []
  readonly resizes: TerminalSize[] = []
  closeCalls = 0
  private readonly outcome = deferred<ShellSessionOutcome>()

  constructor(readonly handlers: ShellSessionHandlers) {}

  write(data: Buffer): void {
    this.writes.push(data.toString('utf8'))
  }

  resize(size: TerminalSize): void {
    this.resizes.push(size)
  }

  async wait(): Promise<ShellSessionOutcome> {
    return await this.outcome.promise
  }

  resolveExit(outcome: ShellSessionOutcome): void {
    this.outcome.resolve(outcome)
  }

  async close(): Promise<void> {
    this.closeCalls += 1
    this.outcome.resolve({ exitCode: null, transportFailure: '会话被本地主动关闭' })
  }
}

function immediateProvider(): {
  readonly provider: SshShellPort
  readonly shells: FakeShell[]
  calls(): number
} {
  const shells: FakeShell[] = []
  let callCount = 0
  const provider: SshShellPort = {
    async openShell(_instanceId, handlers) {
      callCount += 1
      const shell = new FakeShell(handlers)
      shells.push(shell)
      return shell
    },
  }
  return { provider, shells, calls: () => callCount }
}

class WsClient {
  readonly messages: PtyServerMessage[] = []
  private readonly waiters: {
    readonly predicate: (message: PtyServerMessage) => boolean
    readonly resolve: (message: PtyServerMessage) => void
  }[] = []
  closeCode: number | undefined
  readonly closed: Promise<void>

  constructor(readonly ws: WebSocket) {
    this.ws.on('message', (raw: WebSocket.RawData) => {
      const message = JSON.parse(raw.toString('utf8')) as PtyServerMessage
      this.messages.push(message)
      for (let index = this.waiters.length - 1; index >= 0; index -= 1) {
        const waiter = this.waiters[index]!
        if (waiter.predicate(message)) {
          this.waiters.splice(index, 1)
          waiter.resolve(message)
        }
      }
    })
    this.closed = new Promise((resolve) => {
      this.ws.once('close', (code: number) => {
        this.closeCode = code
        resolve()
      })
    })
  }

  send(message: unknown): void {
    this.ws.send(typeof message === 'string' ? message : JSON.stringify(message))
  }

  waitFor(
    predicate: (message: PtyServerMessage) => boolean,
    timeoutMs = 2_000,
  ): Promise<PtyServerMessage> {
    const existing = this.messages.find(predicate)
    if (existing !== undefined) {
      return Promise.resolve(existing)
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`等待 WebSocket 消息超时；已收到：${JSON.stringify(this.messages)}`))
      }, timeoutMs)
      this.waiters.push({
        predicate,
        resolve: (message) => {
          clearTimeout(timer)
          resolve(message)
        },
      })
    })
  }

  async waitForCount(
    predicate: (message: PtyServerMessage) => boolean,
    count: number,
    timeoutMs = 2_000,
  ): Promise<readonly PtyServerMessage[]> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const matched = this.messages.filter(predicate)
      if (matched.length >= count) {
        return matched
      }
      if (Date.now() >= deadline) {
        throw new Error(`等待 ${String(count)} 条消息超时；已收到：${JSON.stringify(this.messages)}`)
      }
      await delay(10)
    }
  }
}

function openWs(url: string, origin?: string): Promise<WsClient> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, {
      ...(origin === undefined ? {} : { headers: { Origin: origin } }),
    })
    const client = new WsClient(ws)
    ws.once('open', () => resolve(client))
    ws.once('error', (error) => reject(error))
  })
}

function wsRejectStatus(
  url: string,
  headers: Record<string, string> = {},
): Promise<{ readonly statusCode: number | undefined; readonly body: string }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers })
    let rejected = false
    ws.once('unexpected-response', (_request, response) => {
      rejected = true
      const chunks: Buffer[] = []
      response.on('data', (chunk: Buffer) => chunks.push(chunk))
      response.on('end', () => {
        resolve({
          statusCode: response.statusCode,
          body: Buffer.concat(chunks).toString('utf8'),
        })
      })
    })
    ws.once('open', () => {
      ws.close()
      reject(new Error('预期 WebSocket 升级被拒绝，但连接成功'))
    })
    ws.once('error', (error) => {
      if (!rejected) {
        reject(error)
      }
    })
  })
}

async function startPtyService(
  provider: SshShellPort,
  extra: Partial<PtyServiceOptions> = {},
): Promise<ServiceHandle> {
  const handle = await startHttpService({
    host: '127.0.0.1',
    port: 0,
    meta: { version: 'test', startedAt: '2026-12-16T05:00:00+08:00' },
    execute: async () => 0,
    pty: { provider, ...extra },
  })
  handles.push(handle)
  return handle
}

function ptyUrl(handle: ServiceHandle, instanceId = 'inst-1'): string {
  const base = handle.url.replace(/^http:/, 'ws:')
  return `${base}/v1/instances/${instanceId}/pty`
}

function handleOrigin(handle: ServiceHandle): string {
  return new URL(handle.url).origin
}

describe('Web PTY WebSocket 入口', () => {
  it('Origin 不在白名单（含缺失）时在升级前拒绝，且不建立远端会话', async () => {
    const { provider, calls } = immediateProvider()
    const handle = await startPtyService(provider, { allowedOrigins: ['http://allowed.test'] })
    const url = ptyUrl(handle)

    const missing = await wsRejectStatus(url)
    expect(missing.statusCode).toBe(403)
    expect(JSON.parse(missing.body)).toMatchObject({
      error: { code: 'FORBIDDEN_ORIGIN' },
    })

    const wrong = await wsRejectStatus(url, { Origin: handleOrigin(handle) })
    expect(wrong.statusCode).toBe(403)

    const allowed = await openWs(url, 'http://allowed.test')
    await allowed.waitFor((message) => message.type === 'ready')
    expect(calls()).toBe(1)
    allowed.ws.close(1000, 'done')
    await allowed.closed
  })

  it('缺省按实际监听端口生成回环 Origin 白名单', async () => {
    const { provider, calls } = immediateProvider()
    const handle = await startPtyService(provider)
    const url = ptyUrl(handle)

    const wrong = await wsRejectStatus(url, { Origin: 'http://evil.example' })
    expect(wrong.statusCode).toBe(403)
    expect(calls()).toBe(0)

    const client = await openWs(url, handleOrigin(handle))
    await client.waitFor((message) => message.type === 'ready')
    expect(calls()).toBe(1)
    client.ws.close(1000, 'done')
    await client.closed
  })

  it('ready 前排队 input/resize；ready/data/exit 帧按协议到达，退出码不被 socket 关闭覆盖', async () => {
    const gate = deferred<FakeShell>()
    const opened: { instanceId: string; options: OpenShellOptions; handlers: ShellSessionHandlers }[] =
      []
    let shell: FakeShell | undefined
    const provider: SshShellPort = {
      async openShell(instanceId, handlers, options) {
        opened.push({ instanceId, options, handlers })
        shell = new FakeShell(handlers)
        shell = await gate.promise
        return shell
      },
    }
    const handle = await startPtyService(provider)
    const client = await openWs(ptyUrl(handle, 'inst-1'), handleOrigin(handle))
    client.send({ type: 'resize', cols: 132, rows: 43 })
    client.send({ type: 'input', data: 'echo queued\r' })
    await delay(30)
    expect(opened.length).toBe(1)
    expect(client.messages.some((message) => message.type === 'ready')).toBe(false)

    gate.resolve(shell!)
    const ready = await client.waitFor((message) => message.type === 'ready')
    expect(ready).toMatchObject({ type: 'ready', cols: 132, rows: 43 })
    await delay(10)
    expect(shell?.writes).toEqual(['echo queued\r'])

    shell?.handlers.onData(Buffer.from('queued output\n'))
    const data = await client.waitFor((message) => message.type === 'data')
    expect(data).toMatchObject({ type: 'data', data: 'queued output\n' })

    shell?.resolveExit({ exitCode: 9, transportFailure: null })
    const exit = await client.waitFor((message) => message.type === 'exit')
    expect(exit).toEqual({ type: 'exit', code: 9, transportFailure: null })
    await client.closed
    await delay(20)
    expect(client.messages.filter((message) => message.type === 'exit').length).toBe(1)
  })

  it('非法消息返回 CONFIG_INVALID，会话保持可用', async () => {
    const { provider, shells } = immediateProvider()
    const handle = await startPtyService(provider)
    const client = await openWs(ptyUrl(handle), handleOrigin(handle))
    await client.waitFor((message) => message.type === 'ready')

    client.send('{bad json')
    client.send({ type: 'resize', cols: 0, rows: 24 })
    client.send({ type: 'input', data: 'x', extra: 1 })
    client.send({ type: 'input', data: 'still works' })

    const errors = await client.waitForCount((message) => message.type === 'error', 3)
    for (const error of errors) {
      expect(error).toMatchObject({ type: 'error', code: 'CONFIG_INVALID', exitCode: 2 })
    }
    await delay(10)
    expect(shells[0]?.writes).toEqual(['still works'])

    client.ws.close(1000, 'done')
    await client.closed
  })

  it('服务关闭时清理活跃终端会话与 WebSocket', async () => {
    const { provider, shells } = immediateProvider()
    const handle = await startPtyService(provider)
    const first = await openWs(ptyUrl(handle, 'inst-1'), handleOrigin(handle))
    const second = await openWs(ptyUrl(handle, 'inst-2'), handleOrigin(handle))
    await first.waitFor((message) => message.type === 'ready')
    await second.waitFor((message) => message.type === 'ready')
    expect(shells.length).toBe(2)

    await handle.close()
    const index = handles.indexOf(handle)
    if (index >= 0) {
      handles.splice(index, 1)
    }

    await Promise.race([
      Promise.all([first.closed, second.closed]),
      delay(2_000).then(() => {
        throw new Error('服务关闭后 WebSocket 未及时断开')
      }),
    ])
    expect(shells.map((shell) => shell.closeCalls)).toEqual([1, 1])
  })
})

describe('Web 终端页面与静态资源', () => {
  it('终端页面与 xterm/FitAddon 资源均返回 200', async () => {
    const { provider } = immediateProvider()
    const handle = await startPtyService(provider)

    const page = await fetch(`${handle.url}/terminal?instance=inst-1`)
    expect(page.status).toBe(200)
    expect(page.headers.get('content-type')).toContain('text/html')
    const html = await page.text()
    expect(html).toContain('/vendor/xterm/lib/xterm.js')
    expect(html).toContain('/vendor/xterm/css/xterm.css')
    expect(html).toContain('/vendor/addon-fit/lib/addon-fit.js')
    expect(html).toContain('/v1/instances/')
    expect(html).toContain('FitAddon.FitAddon')
    expect(html).toContain('getExitCode')

    const staticHtml = await fetch(`${handle.url}/ui/terminal/terminal.html`)
    expect(staticHtml.status).toBe(200)
    expect(await staticHtml.text()).toContain('deploydeck Web Terminal')

    const xtermJs = await fetch(`${handle.url}/vendor/xterm/lib/xterm.js`)
    expect(xtermJs.status).toBe(200)
    expect((await xtermJs.text()).length).toBeGreaterThan(1_000)

    const xtermCss = await fetch(`${handle.url}/vendor/xterm/css/xterm.css`)
    expect(xtermCss.status).toBe(200)
    expect(await xtermCss.text()).toContain('.xterm')

    const fitJs = await fetch(`${handle.url}/vendor/addon-fit/lib/addon-fit.js`)
    expect(fitJs.status).toBe(200)
    expect(await fitJs.text()).toContain('FitAddon')
  })
})
