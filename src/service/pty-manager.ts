import { randomUUID } from 'node:crypto'
import { StringDecoder } from 'node:string_decoder'
import { DEFAULT_PTY_SERVICE_LIMITS, type PtyServiceLimits } from '../config/paths.js'
import { ConfigError, DeploydeckError, ShellFailedError } from '../errors.js'
import type { Logger } from '../logging/logger.js'
import type {
  InteractiveShellSession,
  ShellSessionHandlers,
  ShellSessionOutcome,
  SshShellPort,
  TerminalSize,
} from '../ssh/ports.js'
import { assertPositiveInteger } from '../util/validate.js'
import {
  DEFAULT_PTY_SIZE,
  MAX_PTY_COLUMNS,
  MAX_PTY_ROWS,
  MIN_PTY_COLUMNS,
  MIN_PTY_ROWS,
  PTY_TERM,
  PtyClientMessageSchema,
  rawSocketDataToString,
  type PtyClientMessage,
  type PtyErrorMessage,
  type PtyServerMessage,
} from './pty-protocol.js'

/**
 * 服务端 Web PTY 会话管理。
 *
 * 一条 WebSocket 对应一条远端 PTY：
 * - 挂上 socket 监听后立即排队客户端消息，PTY 就绪后按到达顺序回放。
 * - 会话登记在注册表中；socket 关闭、错误、远端退出、超限与服务关闭都清理远端会话。
 * - 并发数、空闲超时与最长存活时间可配置；到限主动关闭并发送显式 error 帧。
 * - 远端退出码只由 `shell.wait()` 的终态产生，socket 关闭不会覆盖它。
 *
 * 凭据不进入本模块：provider 只返回已建立的交互式会话。
 */

/** ws 的 OPEN 状态值。 */
const WS_OPEN = 1

export interface PtySocket {
  readonly readyState: number
  send(data: string): void
  close(code?: number, reason?: string): void
  on(event: 'message', listener: (data: unknown) => void): unknown
  on(event: 'close', listener: (...args: unknown[]) => void): unknown
  on(event: 'error', listener: (error: Error) => void): unknown
}

export interface PtyManagerOptions {
  readonly provider: SshShellPort
  readonly limits?: Partial<PtyServiceLimits>
  readonly logger?: Logger
}

export interface PtyManager {
  /** 挂载一条新的 WebSocket 会话。同步挂上监听，异步建立远端 PTY。 */
  attach(socket: PtySocket, instanceId: string): void
  /** 当前会话数（含正在建立中的）。 */
  activeCount(): number
  /** 关闭全部会话并拒绝新会话。服务关闭时调用。 */
  closeAll(reason?: string): Promise<void>
}

interface PtySession {
  readonly id: string
  readonly instanceId: string
  readonly socket: PtySocket
  readonly decoder: StringDecoder
  shell: InteractiveShellSession | null
  ready: boolean
  closed: boolean
  exitSent: boolean
  outcome: ShellSessionOutcome | null
  cols: number
  rows: number
  pending: PtyClientMessage[]
  earlyData: string[]
  idleTimer: NodeJS.Timeout | undefined
  sessionTimer: NodeJS.Timeout | undefined
}

function resolveLimits(partial: Partial<PtyServiceLimits> | undefined): PtyServiceLimits {
  const limits: PtyServiceLimits = {
    maxSessions: partial?.maxSessions ?? DEFAULT_PTY_SERVICE_LIMITS.maxSessions,
    idleTimeoutMs: partial?.idleTimeoutMs ?? DEFAULT_PTY_SERVICE_LIMITS.idleTimeoutMs,
    sessionTimeoutMs: partial?.sessionTimeoutMs ?? DEFAULT_PTY_SERVICE_LIMITS.sessionTimeoutMs,
  }
  assertPositiveInteger(limits.maxSessions, 'maxSessions')
  assertPositiveInteger(limits.idleTimeoutMs, 'idleTimeoutMs')
  assertPositiveInteger(limits.sessionTimeoutMs, 'sessionTimeoutMs')
  return limits
}

function errorMessageOf(error: unknown): PtyErrorMessage {
  if (error instanceof DeploydeckError) {
    return {
      type: 'error',
      code: error.code,
      message: error.message,
      exitCode: error.exitCode,
    }
  }
  return {
    type: 'error',
    code: 'UNEXPECTED',
    message: error instanceof Error ? error.message : String(error),
    exitCode: 1,
  }
}

function errorCodeOf(error: unknown): string {
  if (error instanceof DeploydeckError) {
    return error.code
  }
  if (typeof error === 'object' && error !== null) {
    const code = (error as { code?: unknown }).code
    if (typeof code === 'string') {
      return code
    }
  }
  return 'UNEXPECTED'
}

export function createPtyManager(options: PtyManagerOptions): PtyManager {
  const limits = resolveLimits(options.limits)
  const logger = options.logger
  const sessions = new Map<string, PtySession>()
  let closing = false

  const send = (session: PtySession, message: PtyServerMessage): void => {
    if (session.socket.readyState !== WS_OPEN) {
      return
    }
    try {
      session.socket.send(JSON.stringify(message))
    } catch {
      // socket 发送失败由 close/error 事件负责清理，这里不把错误抛进调用栈。
    }
  }

  const sendError = (session: PtySession, error: unknown): void => {
    send(session, errorMessageOf(error))
  }

  const clearTimers = (session: PtySession): void => {
    if (session.idleTimer !== undefined) {
      clearTimeout(session.idleTimer)
      session.idleTimer = undefined
    }
    if (session.sessionTimer !== undefined) {
      clearTimeout(session.sessionTimer)
      session.sessionTimer = undefined
    }
  }

  const touch = (session: PtySession): void => {
    if (session.closed) {
      return
    }
    if (session.idleTimer !== undefined) {
      clearTimeout(session.idleTimer)
    }
    session.idleTimer = setTimeout(() => {
      void terminateByLimit(
        session,
        `终端会话超过 ${String(limits.idleTimeoutMs)} 毫秒无输入输出，已关闭。`,
      )
    }, limits.idleTimeoutMs)
    session.idleTimer.unref()
  }

  const cleanup = async (session: PtySession, reason: string, closeCode = 1000): Promise<void> => {
    if (session.closed) {
      return
    }
    session.closed = true
    sessions.delete(session.id)
    clearTimers(session)
    const shell = session.shell
    session.shell = null
    session.pending = []
    session.earlyData = []
    if (shell !== null) {
      try {
        await shell.close()
      } catch {
        // 清理阶段关闭失败不覆盖原始退出原因。
      }
    }
    if (session.socket.readyState === WS_OPEN) {
      try {
        session.socket.close(closeCode, reason.slice(0, 123))
      } catch {
        // socket 已断开时忽略。
      }
    }
    logger?.info('pty.session.closed', {
      sessionId: session.id,
      instanceId: session.instanceId,
      reason,
      active: sessions.size,
    })
  }

  const terminateByLimit = async (session: PtySession, message: string): Promise<void> => {
    if (session.closed) {
      return
    }
    sendError(session, new ShellFailedError(message))
    await cleanup(session, 'limit')
  }

  const applyMessage = (session: PtySession, message: PtyClientMessage): void => {
    const shell = session.shell
    if (shell === null) {
      session.pending.push(message)
      return
    }
    try {
      if (message.type === 'input') {
        shell.write(Buffer.from(message.data, 'utf8'))
      } else {
        shell.resize({ columns: message.cols, rows: message.rows })
      }
    } catch (error: unknown) {
      sendError(session, new ShellFailedError(
        `终端会话操作失败（${errorCodeOf(error)}）：${error instanceof Error ? error.message : String(error)}`,
      ))
      void cleanup(session, 'shell_error')
    }
  }

  const handleClientMessage = (session: PtySession, raw: unknown): void => {
    if (session.closed) {
      return
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(rawSocketDataToString(raw))
    } catch {
      sendError(session, new ConfigError('WebSocket 消息不是合法 JSON。'))
      return
    }
    const result = PtyClientMessageSchema.safeParse(parsed)
    if (!result.success) {
      const detail = result.error.issues[0]?.message ?? '消息格式不符合协议。'
      sendError(session, new ConfigError(`WebSocket 消息非法：${detail}`))
      return
    }
    const message = result.data
    if (message.type === 'resize') {
      session.cols = message.cols
      session.rows = message.rows
    }
    touch(session)
    applyMessage(session, message)
  }

  const handleRemoteData = (session: PtySession, chunk: Buffer): void => {
    if (session.closed) {
      return
    }
    touch(session)
    const text = session.decoder.write(chunk)
    if (text.length === 0) {
      return
    }
    if (!session.ready) {
      session.earlyData.push(text)
      return
    }
    send(session, { type: 'data', data: text })
  }

  const observeExit = async (session: PtySession, shell: InteractiveShellSession): Promise<void> => {
    try {
      const outcome = await shell.wait()
      if (session.closed) {
        return
      }
      const tail = session.decoder.end()
      if (tail.length > 0) {
        send(session, { type: 'data', data: tail })
      }
      session.outcome = outcome
      session.exitSent = true
      send(session, {
        type: 'exit',
        code: outcome.exitCode,
        transportFailure: outcome.transportFailure,
      })
      await cleanup(session, 'remote_exit')
    } catch (error: unknown) {
      if (session.closed) {
        return
      }
      sendError(session, error)
      await cleanup(session, 'wait_error')
    }
  }

  const openSession = async (session: PtySession): Promise<void> => {
    const handlers: ShellSessionHandlers = {
      onData: (chunk: Buffer) => {
        handleRemoteData(session, chunk)
      },
    }
    let shell: InteractiveShellSession
    try {
      shell = await options.provider.openShell(
        session.instanceId,
        handlers,
        { size: { columns: session.cols, rows: session.rows }, term: PTY_TERM },
      )
    } catch (error: unknown) {
      if (session.closed) {
        return
      }
      logger?.warn('pty.session.open_failed', {
        sessionId: session.id,
        instanceId: session.instanceId,
        code: errorCodeOf(error),
      })
      sendError(session, error)
      await cleanup(session, 'open_failed', 1011)
      return
    }
    if (session.closed) {
      try {
        await shell.close()
      } catch {
        // 会话已关闭，忽略关闭失败。
      }
      return
    }

    session.shell = shell
    // 用队列里最新的 resize 同步给远端，保证 ready 给出的尺寸是最新值。
    try {
      shell.resize({ columns: session.cols, rows: session.rows })
    } catch {
      // 初始尺寸已由 openShell 传入；这里失败留给后续消息或退出逻辑处理。
    }
    session.ready = true
    session.sessionTimer = setTimeout(() => {
      void terminateByLimit(
        session,
        `终端会话超过最长存活时间 ${String(limits.sessionTimeoutMs)} 毫秒，已关闭。`,
      )
    }, limits.sessionTimeoutMs)
    session.sessionTimer.unref()

    send(session, {
      type: 'ready',
      sessionId: session.id,
      cols: session.cols,
      rows: session.rows,
    })
    const early = session.earlyData.splice(0)
    for (const data of early) {
      send(session, { type: 'data', data })
    }
    const pending = session.pending.splice(0)
    for (const message of pending) {
      applyMessage(session, message)
    }
    void observeExit(session, shell)
  }

  const rejectAttachment = (socket: PtySocket, error: unknown, closeCode = 1013): void => {
    // 仍然挂上空监听，避免 ws 的 error 事件打挂进程。
    socket.on('error', () => undefined)
    socket.on('close', () => undefined)
    socket.on('message', () => undefined)
    if (socket.readyState === WS_OPEN) {
      try {
        socket.send(JSON.stringify(errorMessageOf(error)))
      } catch {
        // 忽略发送失败。
      }
      try {
        socket.close(closeCode, 'pty rejected')
      } catch {
        // 忽略关闭失败。
      }
    }
  }

  return {
    attach(socket: PtySocket, instanceId: string): void {
      if (closing) {
        rejectAttachment(socket, new ShellFailedError('服务正在关闭，不接受新的终端会话。'))
        return
      }
      if (sessions.size >= limits.maxSessions) {
        rejectAttachment(
          socket,
          new ShellFailedError(
            `终端会话数已达上限 ${String(limits.maxSessions)}，请关闭已有会话后重试。`,
          ),
        )
        return
      }

      const size: TerminalSize = DEFAULT_PTY_SIZE
      const session: PtySession = {
        id: randomUUID(),
        instanceId,
        socket,
        decoder: new StringDecoder('utf8'),
        shell: null,
        ready: false,
        closed: false,
        exitSent: false,
        outcome: null,
        cols: size.columns,
        rows: size.rows,
        pending: [],
        earlyData: [],
        idleTimer: undefined,
        sessionTimer: undefined,
      }
      sessions.set(session.id, session)
      logger?.info('pty.session.opened', {
        sessionId: session.id,
        instanceId,
        active: sessions.size,
      })

      // 监听必须在触发异步建连前同步挂上，否则握手期间到达的 input/resize 会丢。
      socket.on('message', (raw: unknown) => {
        handleClientMessage(session, raw)
      })
      socket.on('close', () => {
        void cleanup(session, 'socket_close')
      })
      socket.on('error', () => {
        void cleanup(session, 'socket_error')
      })

      touch(session)
      void openSession(session)
    },

    activeCount(): number {
      return sessions.size
    },

    async closeAll(reason = 'service_shutdown'): Promise<void> {
      closing = true
      const openSessions = [...sessions.values()]
      await Promise.all(openSessions.map(async (session) => await cleanup(session, reason)))
    },
  }
}

/** 供测试/调用方校验尺寸范围。 */
export function assertPtyTerminalSize(size: TerminalSize): void {
  if (
    !Number.isInteger(size.columns) ||
    size.columns < MIN_PTY_COLUMNS ||
    size.columns > MAX_PTY_COLUMNS ||
    !Number.isInteger(size.rows) ||
    size.rows < MIN_PTY_ROWS ||
    size.rows > MAX_PTY_ROWS
  ) {
    throw new ConfigError(
      `终端尺寸非法：${String(size.columns)}x${String(size.rows)}，` +
        `允许范围 columns ${String(MIN_PTY_COLUMNS)}-${String(MAX_PTY_COLUMNS)}，` +
        `rows ${String(MIN_PTY_ROWS)}-${String(MAX_PTY_ROWS)}。`,
    )
  }
}
