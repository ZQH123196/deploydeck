import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server, type Socket } from 'node:net'
import { dirname } from 'node:path'
import { decodeClientFrames, encodeFrame, type ClientFrame, type ExecRequestFrame } from './protocol.js'
import { isSocketConnectable } from './socket.js'
import { DaemonUnavailableError } from '../errors.js'

/**
 * deploydeck 常驻服务。
 *
 * 判据（ADR-0048）：
 * - 一个进程长期持有状态目录与控制台会话，CLI 只是客户端。
 * - 命令**串行**执行。同一时刻只跑一条：浏览器只有一个页面，并发就是互相踩。
 * - 输出与退出码逐帧转发给发起命令的客户端，客户端按原样打印。
 *
 * 本模块只负责进程形态与串行调度，不实现任何命令语义：
 * 命令仍由 `execute` 执行，注入什么就执行什么。
 */

export interface DaemonExecuteInput {
  readonly argv: readonly string[]
  readonly cwd: string
  /** 写一段输出。串行执行期内只有当前命令在写。 */
  readonly write: (stream: 'stdout' | 'stderr', text: string) => void
}

/** 执行一条命令，返回退出码。 */
export type DaemonExecutor = (input: DaemonExecuteInput) => Promise<number>

export interface StartDaemonOptions {
  /** Unix socket 路径。 */
  readonly socketPath: string
  /** 进程号文件路径。 */
  readonly pidPath: string
  readonly execute: DaemonExecutor
}

export interface DaemonHandle {
  /** 实际监听的 socket 路径。 */
  readonly socketPath: string
  close(): Promise<void>
}

export async function startDaemon(options: StartDaemonOptions): Promise<DaemonHandle> {
  await mkdir(dirname(options.socketPath), { recursive: true })
  // 先问一句：已经有服务在监听就拒绝起第二份（ADR-0048 决策 4）。
  if (await isSocketConnectable(options.socketPath)) {
    throw new DaemonUnavailableError(
      `已有 deploydeck 服务在监听 ${options.socketPath}。同时只能运行一个服务。`,
    )
  }
  // 连不上说明它是上次异常退出留下的文件：删掉再绑。
  await rm(options.socketPath, { force: true })

  const server = createServer()
  const sockets = new Set<Socket>()
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    attachConnection(socket, options, enqueue)
  })

  // 串行队列：上一条命令结束前，下一条不开始。
  let tail: Promise<unknown> = Promise.resolve()
  function enqueue(task: () => Promise<void>): Promise<void> {
    const run = tail.then(task, task)
    tail = run.catch(() => undefined)
    return run
  }

  await listen(server, options.socketPath)
  await writeFile(options.pidPath, `${process.pid}\n`, 'utf8')
  // socket 只有本用户可连：它等价于「能操作你的实例」的权限。
  await chmod(options.socketPath, 0o600)

  return {
    socketPath: options.socketPath,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      for (const socket of sockets) {
        socket.destroy()
      }
      await rm(options.socketPath, { force: true })
      await rm(options.pidPath, { force: true })
    },
  }
}

function attachConnection(
  socket: Socket,
  options: StartDaemonOptions,
  enqueue: (task: () => Promise<void>) => Promise<void>,
): void {
  let buffer = ''
  socket.setEncoding('utf8')
  socket.on('data', (chunk: string) => {
    buffer += chunk
    let decoded
    try {
      decoded = decodeClientFrames(buffer)
    } catch (error: unknown) {
      // 坏帧是客户端 bug：回一条退出码，不静默丢请求。
      const text = error instanceof Error ? error.message : String(error)
      socket.write(encodeFrame({ type: 'stream', id: 'unknown', stream: 'stderr', text: `[DAEMON_BAD_FRAME] ${text}\n` }))
      socket.end()
      return
    }
    buffer = decoded.rest
    for (const frame of decoded.frames) {
      void enqueue(async () => {
        await runFrame(frame, socket, options)
      })
    }
  })
}

async function runFrame(frame: ClientFrame, socket: Socket, options: StartDaemonOptions): Promise<void> {
  const request: ExecRequestFrame = frame
  const write = (stream: 'stdout' | 'stderr', text: string): void => {
    if (text === '' || socket.destroyed) {
      return
    }
    socket.write(encodeFrame({ type: 'stream', id: request.id, stream, text }))
  }
  let code: number
  try {
    code = await options.execute({ argv: request.argv, cwd: request.cwd, write })
  } catch (error: unknown) {
    const text = error instanceof Error ? error.stack ?? error.message : String(error)
    write('stderr', `[DAEMON_EXEC_FAILED] ${text}\n`)
    code = 1
  }
  if (!socket.destroyed) {
    socket.write(encodeFrame({ type: 'exit', id: request.id, code }))
    socket.end()
  }
}

async function listen(server: Server, socketPath: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(socketPath, () => {
      server.off('error', reject)
      resolve()
    })
  })
}

/** 读 pid 文件。读不到返回 null：调用方按「服务没起」处理。 */
export async function readDaemonPid(pidPath: string): Promise<number | null> {
  try {
    const text = await readFile(pidPath, 'utf8')
    const pid = Number.parseInt(text.trim(), 10)
    return Number.isInteger(pid) && pid > 0 ? pid : null
  } catch {
    return null
  }
}
