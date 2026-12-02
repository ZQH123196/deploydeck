import { createRealCliDependencies } from './dependencies.js'
import { executeCommand } from './main.js'
import { startDaemon } from '../daemon/server.js'
import { daemonPidPath, daemonSocketPath } from '../daemon/paths.js'

/**
 * 常驻服务进程入口。
 *
 * 判据（ADR-0048）：
 * - 一个进程长期存活，持有状态目录；命令由它**串行**执行，客户端不直接碰浏览器。
 * - 每条命令用本次请求自己的输出出口构造依赖，输出逐帧转发给发起方。
 * - 命令的退出码原样回传；服务自身异常不吞，写一条 `DAEMON_EXEC_FAILED` 再给退出码 1。
 */

const bootstrap = createRealCliDependencies({ pageBinding: 'dedicated' })
const socketPath = daemonSocketPath(bootstrap.stateDir)
const pidPath = daemonPidPath(bootstrap.stateDir)

const handle = await startDaemon({
  socketPath,
  pidPath,
  execute: async ({ argv, cwd, write }) => {
    const requestDeps = createRealCliDependencies({
      stdout: { write: (text: string) => write('stdout', text) },
      stderr: { write: (text: string) => write('stderr', text) },
      // 服务没有真实终端：`shell` 的终端输出也要变成帧，否则只写进服务的标准输出。
      terminalStreams: {
        stdin: process.stdin,
        stdout: createFrameWriter((text) => write('stdout', text)),
      },
      // 服务内并行：每条命令独占一个控制台标签页。
      pageBinding: 'dedicated',
    })
    const previousCwd = process.cwd()
    try {
      process.chdir(cwd)
      return await executeCommand(argv, requestDeps)
    } finally {
      process.chdir(previousCwd)
    }
  },
})

/**
 * 把终端写入接成帧。
 *
 * `shell` 只用到 `write`。其余 `WriteStream` 成员（`resize` 事件等）只在交互形态用，
 * 而交互形态在服务里本来就走不通（服务没有 TTY），所以不伪造它们。
 */
function createFrameWriter(writeText: (text: string) => void): NodeJS.WriteStream {
  const writer = {
    write: (chunk: string | Uint8Array): boolean => {
      writeText(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
      return true
    },
  }
  return writer as unknown as NodeJS.WriteStream
}

let closing = false
async function shutdown(): Promise<void> {
  if (closing) {
    return
  }
  closing = true
  await handle.close()
  process.exit(0)
}

process.on('SIGTERM', () => {
  void shutdown()
})
process.on('SIGINT', () => {
  void shutdown()
})
