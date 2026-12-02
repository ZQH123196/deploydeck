import { connect, type Socket } from 'node:net'
import { DaemonUnavailableError } from '../errors.js'
import { DAEMON_CONNECT_TIMEOUT_MS } from './constants.js'
import { decodeServerFrames, encodeFrame } from './protocol.js'
import { waitUntilSocketReady } from './socket.js'

/**
 * 常驻服务客户端（ADR-0048）。
 *
 * 判据：
 * - CLI 不自己执行命令，把 argv 交给服务，边收边打印，退出码透传。
 * - 服务不在就拉起；拉不起来抛 `DaemonUnavailableError`（退出码 2），
 *   不退化成本地执行 —— 本地执行会重新出现两个进程抢同一个浏览器页面。
 * - 退出码没收到就断线，一律按失败处理，不当成 0。
 */

export interface OutputSink {
  write(text: string): void
}

export interface RunViaDaemonOptions {
  readonly socketPath: string
  readonly argv: readonly string[]
  readonly cwd: string
  readonly stdout: OutputSink
  readonly stderr: OutputSink
  /** 服务没起时拉起它。由调用方注入，测试不真起进程。 */
  readonly startDaemon: () => Promise<void>
  /** 请求 id。缺省用随机值；测试可固定。 */
  readonly requestId?: string
  readonly connectTimeoutMs?: number
}

export async function runViaDaemon(options: RunViaDaemonOptions): Promise<number> {
  const requestId = options.requestId ?? `req-${Date.now()}-${Math.random().toString(36).slice(2)}`
  const socket = await connectToDaemon(options)
  return await exchange(socket, options, requestId)
}

async function connectToDaemon(options: RunViaDaemonOptions): Promise<Socket> {
  const timeoutMs = options.connectTimeoutMs ?? DAEMON_CONNECT_TIMEOUT_MS
  // 先试着连；连不上才拉起，拉起后再等一次。
  const first = await waitUntilSocketReady(options.socketPath, { timeoutMs: 0 })
  if (!first) {
    await options.startDaemon()
    const started = await waitUntilSocketReady(options.socketPath, { timeoutMs })
    if (!started) {
      throw new DaemonUnavailableError(`服务在 ${String(timeoutMs)}ms 内没有就绪：${options.socketPath}`)
    }
  }
  return await openSocket(options.socketPath)
}

async function openSocket(socketPath: string): Promise<Socket> {
  return await new Promise<Socket>((resolve, reject) => {
    const socket = connect(socketPath)
    socket.once('error', (error) => {
      reject(new DaemonUnavailableError(`连不上服务：${socketPath}`, { cause: error }))
    })
    socket.once('connect', () => resolve(socket))
  })
}

async function exchange(
  socket: Socket,
  options: RunViaDaemonOptions,
  requestId: string,
): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    let buffer = ''
    let finished = false
    socket.setEncoding('utf8')
    socket.on('data', (chunk: string) => {
      buffer += chunk
      let decoded
      try {
        decoded = decodeServerFrames(buffer)
      } catch (error: unknown) {
        finished = true
        socket.destroy()
        reject(new DaemonUnavailableError('服务返回的帧无法解析。', { cause: error }))
        return
      }
      buffer = decoded.rest
      for (const frame of decoded.frames) {
        if (frame.type === 'stream') {
          const sink = frame.stream === 'stdout' ? options.stdout : options.stderr
          sink.write(frame.text)
          continue
        }
        finished = true
        socket.end()
        resolve(frame.code)
      }
    })
    socket.on('error', (error) => {
      if (finished) {
        return
      }
      finished = true
      reject(new DaemonUnavailableError('与服务通信失败。', { cause: error }))
    })
    socket.on('close', () => {
      if (finished) {
        return
      }
      // 服务在给出退出码前断了：不能当成 0。
      finished = true
      reject(new DaemonUnavailableError('服务在返回退出码之前断开了连接。'))
    })
    socket.write(encodeFrame({ type: 'exec', id: requestId, argv: options.argv, cwd: options.cwd }))
  })
}
