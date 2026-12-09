import { createRequire } from 'node:module'
import { createRealCliDependencies } from '../cli/dependencies.js'
import { executeCommand } from '../cli/main.js'
import { resolveServiceHost, resolveServicePort } from '../config/paths.js'
import { DeploydeckError } from '../errors.js'
import { beijingNowIso } from '../util/time.js'
import { startHttpService } from './server.js'

/**
 * 常驻服务进程入口。
 *
 * 判据：
 * - 一个进程长期存活，持有状态目录与控制台会话；命令由它执行，客户端不直接碰浏览器。
 * - 每条命令用本次请求自己的输出出口构造依赖，输出逐帧回给发起方。
 * - 命令的退出码原样回传；服务自身异常不吞，写一条错误再给退出码 1。
 *
 * 进程生命周期归 pm2（`ecosystem.config.cjs`）。服务不自拉起。
 */

const require = createRequire(import.meta.url)
const pkg = require('../../package.json') as { version: string }

/** 把终端写入接到命令输出上。服务没有真实终端，`shell` 的终端输出也要回给客户端。 */
function createOutputWriter(writeText: (text: string) => void): NodeJS.WriteStream {
  const writer = {
    write: (chunk: string | Uint8Array): boolean => {
      writeText(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
      return true
    },
  }
  return writer as unknown as NodeJS.WriteStream
}

const host = resolveServiceHost()
const port = resolveServicePort()
const startedAt = beijingNowIso()

const handle = await startHttpService({
  host,
  port,
  meta: { version: pkg.version, startedAt },
  execute: async ({ argv, write }) => {
    const deps = createRealCliDependencies({
      stdout: { write: (text: string) => write('stdout', text) },
      stderr: { write: (text: string) => write('stderr', text) },
      terminalStreams: {
        stdin: process.stdin,
        stdout: createOutputWriter((text) => write('stdout', text)),
      },
      // 服务内并行：每条命令独占一个控制台标签页。
      pageBinding: 'dedicated',
    })
    return await executeCommand(argv, deps)
  },
}).catch((error: unknown) => {
  if (error instanceof DeploydeckError) {
    console.error(`[${error.code}] ${error.message}`)
    process.exit(error.exitCode)
  }
  throw error
})

console.log(`deploydeck 服务监听 ${handle.url}，pid ${String(process.pid)}`)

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
