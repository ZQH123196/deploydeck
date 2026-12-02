import { connect, type Socket } from 'node:net'
import { encodeFrame } from './protocol.js'

/**
 * 常驻服务客户端。
 *
 * 判据（ADR-0048）：
 * - CLI 不再自己执行命令，而是把 argv 交给服务，边收边打印，退出码透传。
 * - 服务不在就拉起来再发。拉起失败才报错，不静默退化成本地执行
 *   —— 本地执行会重新出现两个进程抢同一个浏览器页面的老问题。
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
  /** 连上服务的总等待上限，毫秒。 */
  readonly connectTimeoutMs?: number
  /** 请求 id。缺省用随机值；测试可固定。 */
  readonly requestId?: string
}

const DEFAULT_CONNECT_TIMEOUT_MS = 20_000
const CONNECT_RETRY_INTERVAL_MS = 100

export async function runViaDaemon(options: RunViaDaemonOptions): Promise<number> {
  const requestId = options.requestId ?? `req-${Date.now()}-${Math.random().toString(36).slice(2)}`
  let socket: Socket
  try {
    socket = await connectWhenReady(options.socketPath, options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS)
  } catch {
    await options.startDaemon()
    socket = await connectWhenReady(options.socketPath, options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS)
  }

  return await new Promise<number>((resolve, reject) => {
    let buffer = ''
    let finished = false
    socket.setEncoding('utf8')
    socket.on('data', (chunk: string) => {
      buffer += chunk
      const parts = buffer.split('\n')
      buffer = parts.pop() ?? ''
      for (const part of parts) {
        if (part.trim() === '') {
          continue
        }
        const frame = parseServerFrame(part)
        if (frame === null) {
          continue
        }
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
      reject(error)
    })
    socket.on('close', () => {
      if (finished) {
        return
      }
      // 服务在给出退出码前断了：不能当成 0。
      reject(new Error('deploydeck 服务在返回退出码之前断开了连接。'))
    })
    socket.write(encodeFrame({ type: 'exec', id: requestId, argv: options.argv, cwd: options.cwd }))
  })
}

async function connectWhenReady(socketPath: string, timeoutMs: number): Promise<Socket> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const socket = await tryConnect(socketPath)
    if (socket !== null) {
      return socket
    }
    if (Date.now() >= deadline) {
      throw new Error(`连不上 deploydeck 服务：${socketPath}`)
    }
    await new Promise((resolve) => setTimeout(resolve, CONNECT_RETRY_INTERVAL_MS))
  }
}

async function tryConnect(socketPath: string): Promise<Socket | null> {
  return await new Promise<Socket | null>((resolve) => {
    const socket = connect(socketPath)
    const onError = (): void => {
      socket.destroy()
      resolve(null)
    }
    socket.once('error', onError)
    socket.once('connect', () => {
      socket.off('error', onError)
      resolve(socket)
    })
  })
}

interface ServerStreamFrame {
  readonly type: 'stream'
  readonly id: string
  readonly stream: 'stdout' | 'stderr'
  readonly text: string
}

interface ServerExitFrame {
  readonly type: 'exit'
  readonly id: string
  readonly code: number
}

function parseServerFrame(text: string): ServerStreamFrame | ServerExitFrame | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null) {
    return null
  }
  const record = parsed as Record<string, unknown>
  if (record['type'] === 'exit' && typeof record['code'] === 'number') {
    return { type: 'exit', id: String(record['id']), code: record['code'] }
  }
  if (record['type'] === 'stream' && (record['stream'] === 'stdout' || record['stream'] === 'stderr')) {
    return {
      type: 'stream',
      id: String(record['id']),
      stream: record['stream'],
      text: typeof record['text'] === 'string' ? record['text'] : '',
    }
  }
  return null
}
