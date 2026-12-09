import { connect, type Socket } from 'node:net'
import { DAEMON_CONNECT_RETRY_INTERVAL_MS } from './constants.js'

/**
 * 服务 socket 的连接与等待。
 *
 * 只有一个实现：客户端连服务、`daemon status` 判在不在，
 * 两处都从这里取。各写一份的结果是两份不同的重试语义。
 */

/** 尝试连一次。连上返回 socket，连不上返回 null（不抛：没就绪是常态）。 */
export async function tryConnect(socketPath: string): Promise<Socket | null> {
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

/** 服务是否在监听。用于判断「在不在」。 */
export async function isSocketConnectable(socketPath: string): Promise<boolean> {
  const socket = await tryConnect(socketPath)
  if (socket === null) {
    return false
  }
  socket.destroy()
  return true
}

export interface WaitForSocketOptions {
  readonly timeoutMs: number
  readonly retryIntervalMs?: number
}

/** 等 socket 可用。超时返回 false：调用方决定错误语义。 */
export async function waitUntilSocketReady(
  socketPath: string,
  options: WaitForSocketOptions,
): Promise<boolean> {
  const retryIntervalMs = options.retryIntervalMs ?? DAEMON_CONNECT_RETRY_INTERVAL_MS
  const deadline = Date.now() + options.timeoutMs
  for (;;) {
    if (await isSocketConnectable(socketPath)) {
      return true
    }
    if (Date.now() >= deadline) {
      return false
    }
    await new Promise((resolve) => setTimeout(resolve, retryIntervalMs))
  }
}
