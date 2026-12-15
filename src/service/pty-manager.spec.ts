import { afterEach, describe, expect, it } from 'vitest'
import { InstanceNotRunningError } from '../errors.js'
import type { Logger } from '../logging/logger.js'
import type {
  InteractiveShellSession,
  OpenShellOptions,
  ShellSessionHandlers,
  ShellSessionOutcome,
  SshShellPort,
  TerminalSize,
} from '../ssh/ports.js'
import { createPtyManager, type PtySocket } from './pty-manager.js'
import {
  MAX_PTY_INPUT_BYTES,
  PtyClientMessageSchema,
  type PtyServerMessage,
} from './pty-protocol.js'

const handles: PtyManagerHandle[] = []

interface PtyManagerHandle {
  close(): Promise<void>
}

afterEach(async () => {
  await Promise.all(handles.splice(0).map(async (handle) => await handle.close()))
})

function deferred<T>(): {
  readonly promise: Promise<T>
  resolve(value: T): void
  reject(error: unknown): void
} {
  let resolve: (value: T) => void = () => undefined
  let reject: (error: unknown) => void = () => undefined
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function flush(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await new Promise((resolve) => setTimeout(resolve, 0))
}

class FakeSocket implements PtySocket {
  readyState = 1
  readonly sent: PtyServerMessage[] = []
  readonly closeCalls: { code: number | undefined; reason: string | undefined }[] = []
  private readonly listeners = new Map<string, ((...args: any[]) => void)[]>()

  send(data: string): void {
    this.sent.push(JSON.parse(data) as PtyServerMessage)
  }

  close(code?: number, reason?: string): void {
    this.closeCalls.push({ code, reason })
    this.readyState = 3
  }

  on(event: 'message', listener: (data: unknown) => void): this
  on(event: 'close', listener: (...args: unknown[]) => void): this
  on(event: 'error', listener: (error: Error) => void): this
  on(event: string, listener: (...args: any[]) => void): this {
    const list = this.listeners.get(event) ?? []
    list.push(listener)
    this.listeners.set(event, list)
    return this
  }

  emitMessage(raw: unknown): void {
    for (const listener of this.listeners.get('message') ?? []) {
      listener(raw)
    }
  }

  emitClose(): void {
    this.readyState = 3
    for (const listener of this.listeners.get('close') ?? []) {
      listener(1000, Buffer.from(''))
    }
  }

  emitError(error: Error): void {
    for (const listener of this.listeners.get('error') ?? []) {
      listener(error)
    }
  }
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

function immediateProvider(instanceId = 'inst-1'): {
  readonly provider: SshShellPort
  readonly calls: { instanceId: string; options: OpenShellOptions }[]
  readonly shells: FakeShell[]
} {
  const calls: { instanceId: string; options: OpenShellOptions }[] = []
  const shells: FakeShell[] = []
  const provider: SshShellPort = {
    async openShell(id, handlers, options) {
      calls.push({ instanceId: id, options })
      const shell = new FakeShell(handlers)
      shells.push(shell)
      return shell
    },
  }
  void instanceId
  return { provider, calls, shells }
}

function makeManager(
  provider: SshShellPort,
  limits?: { maxSessions?: number; idleTimeoutMs?: number; sessionTimeoutMs?: number },
  logger?: Logger,
) {
  const manager = createPtyManager({
    provider,
    ...(limits === undefined ? {} : { limits }),
    ...(logger === undefined ? {} : { logger }),
  })
  const handle: PtyManagerHandle = {
    close: async () => await manager.closeAll('test_cleanup'),
  }
  handles.push(handle)
  return manager
}

describe('Web PTY 协议与 zod 校验', () => {
  it('接受合法的 input 与 resize', () => {
    expect(PtyClientMessageSchema.safeParse({ type: 'input', data: 'ls\r' }).success).toBe(true)
    expect(PtyClientMessageSchema.safeParse({ type: 'resize', cols: 120, rows: 40 }).success).toBe(
      true,
    )
  })

  it('拒绝未知消息、额外字段、空 input 与超限 input', () => {
    expect(PtyClientMessageSchema.safeParse({ type: 'nope' }).success).toBe(false)
    expect(PtyClientMessageSchema.safeParse({ type: 'input', data: 'x', extra: 1 }).success).toBe(
      false,
    )
    expect(PtyClientMessageSchema.safeParse({ type: 'input', data: '' }).success).toBe(false)
    expect(
      PtyClientMessageSchema.safeParse({
        type: 'input',
        data: 'a'.repeat(MAX_PTY_INPUT_BYTES + 1),
      }).success,
    ).toBe(false)
    // 多字节字符按 UTF-8 字节数判限。
    expect(
      PtyClientMessageSchema.safeParse({
        type: 'input',
        data: '中'.repeat(Math.floor(MAX_PTY_INPUT_BYTES / 3) + 1),
      }).success,
    ).toBe(false)
  })

  it('resize 校验行列上下限与整数约束', () => {
    expect(PtyClientMessageSchema.safeParse({ type: 'resize', cols: 0, rows: 24 }).success).toBe(
      false,
    )
    expect(PtyClientMessageSchema.safeParse({ type: 'resize', cols: 501, rows: 24 }).success).toBe(
      false,
    )
    expect(PtyClientMessageSchema.safeParse({ type: 'resize', cols: 80, rows: 0 }).success).toBe(
      false,
    )
    expect(PtyClientMessageSchema.safeParse({ type: 'resize', cols: 80, rows: 301 }).success).toBe(
      false,
    )
    expect(PtyClientMessageSchema.safeParse({ type: 'resize', cols: 80.5, rows: 24 }).success).toBe(
      false,
    )
  })
})

describe('Web PTY 会话管理', () => {
  it('ready 之前到达的 input 与 resize 会排队，PTY 就绪后按到达顺序回放', async () => {
    const gate = deferred<FakeShell>()
    const calls: { instanceId: string; options: OpenShellOptions }[] = []
    let handlers: ShellSessionHandlers | undefined
    const provider: SshShellPort = {
      async openShell(instanceId, sessionHandlers, options) {
        calls.push({ instanceId, options })
        handlers = sessionHandlers
        return await gate.promise
      },
    }
    const manager = makeManager(provider)
    const socket = new FakeSocket()
    manager.attach(socket, 'inst-1')
    socket.emitMessage(JSON.stringify({ type: 'input', data: 'echo queued\r' }))
    socket.emitMessage(JSON.stringify({ type: 'resize', cols: 140, rows: 45 }))
    socket.emitMessage(JSON.stringify({ type: 'input', data: 'after-resize' }))

    expect(calls[0]?.options.size).toEqual({ columns: 80, rows: 24 })
    expect(calls[0]?.options.term).toBe('xterm-256color')
    expect(socket.sent).toEqual([])

    const shell = new FakeShell(handlers!)
    gate.resolve(shell)
    await flush()

    expect(socket.sent[0]).toMatchObject({ type: 'ready', cols: 140, rows: 45 })
    expect(shell.writes).toEqual(['echo queued\r', 'after-resize'])
    expect(shell.resizes[shell.resizes.length - 1]).toEqual({ columns: 140, rows: 45 })
    expect(manager.activeCount()).toBe(1)
  })

  it('非法 JSON、未知消息与非法尺寸返回显式 CONFIG_INVALID 错误且不写远端', async () => {
    const { provider, shells } = immediateProvider()
    const manager = makeManager(provider)
    const socket = new FakeSocket()
    manager.attach(socket, 'inst-1')
    await flush()
    const shell = shells[0]!

    socket.emitMessage('{not json')
    socket.emitMessage(JSON.stringify({ type: 'input', data: 'x', extra: true }))
    socket.emitMessage(JSON.stringify({ type: 'resize', cols: 999, rows: 24 }))
    socket.emitMessage(JSON.stringify({ type: 'input', data: 'ok' }))
    await flush()

    const errors = socket.sent.filter((message) => message.type === 'error')
    expect(errors.length).toBe(3)
    for (const error of errors) {
      expect(error).toMatchObject({ type: 'error', code: 'CONFIG_INVALID', exitCode: 2 })
    }
    expect(shell.writes).toEqual(['ok'])
  })

  it('建连失败保留 DeploydeckError 的错误码与退出码', async () => {
    const provider: SshShellPort = {
      async openShell() {
        throw new InstanceNotRunningError('inst-1', '已关机')
      },
    }
    const manager = makeManager(provider)
    const socket = new FakeSocket()
    manager.attach(socket, 'inst-1')
    await flush()

    expect(socket.sent).toEqual([
      {
        type: 'error',
        code: 'INSTANCE_NOT_RUNNING',
        message: expect.stringContaining('已关机'),
        exitCode: 1,
      },
    ])
    expect(manager.activeCount()).toBe(0)
    expect(socket.closeCalls.length).toBe(1)
  })

  it('远端退出码只发送一次，socket 关闭不会覆盖它', async () => {
    const { provider, shells } = immediateProvider()
    const manager = makeManager(provider)
    const socket = new FakeSocket()
    manager.attach(socket, 'inst-1')
    await flush()
    const shell = shells[0]!

    shell.handlers.onData(Buffer.from('hello '))
    shell.handlers.onData(Buffer.from('world\n'))
    shell.resolveExit({ exitCode: 7, transportFailure: null })
    await flush()

    expect(socket.sent.filter((message) => message.type === 'exit')).toEqual([
      { type: 'exit', code: 7, transportFailure: null },
    ])
    expect(socket.sent.filter((message) => message.type === 'data')).toEqual([
      { type: 'data', data: 'hello ' },
      { type: 'data', data: 'world\n' },
    ])
    expect(socket.sent[0]).toMatchObject({ type: 'ready' })
    expect(manager.activeCount()).toBe(0)

    // 迟到的 socket close 不产生第二个 exit 帧。
    socket.emitClose()
    await flush()
    expect(socket.sent.filter((message) => message.type === 'exit').length).toBe(1)
  })

  it('客户端断开或 socket 错误会关闭远端 shell 并清出注册表', async () => {
    const { provider, shells } = immediateProvider()
    const manager = makeManager(provider)
    const socket = new FakeSocket()
    manager.attach(socket, 'inst-1')
    await flush()
    const shell = shells[0]!

    socket.emitClose()
    await flush()

    expect(shell.closeCalls).toBe(1)
    expect(manager.activeCount()).toBe(0)
    expect(socket.sent.filter((message) => message.type === 'exit')).toEqual([])
    // 断开后才到的远端终态不会再发消息。
    shell.resolveExit({ exitCode: 0, transportFailure: null })
    await flush()
    expect(socket.sent.filter((message) => message.type === 'exit')).toEqual([])

    const socket2 = new FakeSocket()
    manager.attach(socket2, 'inst-1')
    await flush()
    socket2.emitError(new Error('socket broken'))
    await flush()
    expect(shells[1]?.closeCalls).toBe(1)
    expect(manager.activeCount()).toBe(0)
  })

  it('服务关闭清理全部会话，并拒绝新的会话', async () => {
    const { provider, calls, shells } = immediateProvider()
    const manager = createPtyManager({ provider })
    const socket1 = new FakeSocket()
    const socket2 = new FakeSocket()
    manager.attach(socket1, 'inst-1')
    manager.attach(socket2, 'inst-2')
    await flush()
    expect(manager.activeCount()).toBe(2)

    await manager.closeAll('service_shutdown')

    expect(manager.activeCount()).toBe(0)
    expect(shells.map((shell) => shell.closeCalls)).toEqual([1, 1])
    expect(socket1.closeCalls.length).toBe(1)
    expect(socket2.closeCalls.length).toBe(1)

    const socket3 = new FakeSocket()
    manager.attach(socket3, 'inst-3')
    expect(calls.length).toBe(2)
    expect(socket3.sent[0]).toMatchObject({ type: 'error', code: 'SHELL_FAILED', exitCode: 2 })
    expect(socket3.closeCalls.length).toBe(1)
  })

  it('并发上限：超过 maxSessions 时拒绝新会话，已有会话保留', async () => {
    const { provider, calls, shells } = immediateProvider()
    const manager = makeManager(provider, { maxSessions: 1 })
    const first = new FakeSocket()
    manager.attach(first, 'inst-1')
    await flush()

    const second = new FakeSocket()
    manager.attach(second, 'inst-2')
    expect(calls.length).toBe(1)
    expect(second.sent[0]).toMatchObject({ type: 'error', code: 'SHELL_FAILED', exitCode: 2 })
    const rejectError = second.sent[0]
    expect(rejectError !== undefined && rejectError.type === 'error' ? rejectError.message : '').toContain(
      '上限 1',
    )
    expect(manager.activeCount()).toBe(1)
    expect(shells[0]?.closeCalls).toBe(0)

    shells[0]?.resolveExit({ exitCode: 0, transportFailure: null })
    await flush()
    expect(manager.activeCount()).toBe(0)
  })

  it('空闲超时关闭会话并发送 SHELL_FAILED', async () => {
    const { provider, shells } = immediateProvider()
    const manager = makeManager(provider, { idleTimeoutMs: 25, sessionTimeoutMs: 5_000 })
    const socket = new FakeSocket()
    manager.attach(socket, 'inst-1')
    await new Promise((resolve) => setTimeout(resolve, 60))

    expect(socket.sent.some((message) => message.type === 'error')).toBe(true)
    expect(
      socket.sent.find((message) => message.type === 'error'),
    ).toMatchObject({ code: 'SHELL_FAILED', exitCode: 2 })
    expect(shells[0]?.closeCalls).toBe(1)
    expect(manager.activeCount()).toBe(0)
  })

  it('最长存活超时关闭会话；活跃输出会重置空闲计时但不会续命最长存活', async () => {
    const { provider, shells } = immediateProvider()
    const manager = makeManager(provider, { idleTimeoutMs: 35, sessionTimeoutMs: 70 })
    const socket = new FakeSocket()
    manager.attach(socket, 'inst-1')
    await flush()
    const shell = shells[0]!

    const keepAlive = setInterval(() => {
      shell.handlers.onData(Buffer.from('.'))
    }, 15)
    await new Promise((resolve) => setTimeout(resolve, 110))
    clearInterval(keepAlive)

    const error = socket.sent.find((message) => message.type === 'error')
    expect(error).toMatchObject({ type: 'error', code: 'SHELL_FAILED', exitCode: 2 })
    expect(error !== undefined && error.type === 'error' ? error.message : '').toContain(
      '最长存活时间',
    )
    expect(shell.closeCalls).toBe(1)
    expect(manager.activeCount()).toBe(0)
  })

  it('日志不记录用户输入内容', async () => {
    const lines: string[] = []
    const logger: Logger = {
      info: (event, fields) => {
        lines.push(JSON.stringify({ event, fields }))
      },
      warn: (event, fields) => {
        lines.push(JSON.stringify({ event, fields }))
      },
      error: (event, fields) => {
        lines.push(JSON.stringify({ event, fields }))
      },
    }
    const { provider } = immediateProvider()
    const manager = makeManager(provider, undefined, logger)
    const socket = new FakeSocket()
    manager.attach(socket, 'inst-1')
    await flush()
    const sentinel = 'sentinel-secret-input-9031'
    socket.emitMessage(JSON.stringify({ type: 'input', data: sentinel }))
    socket.emitClose()
    await flush()

    expect(lines.length).toBeGreaterThan(0)
    expect(lines.join('\n')).not.toContain(sentinel)
  })
})
