import { createRequire } from 'node:module'
import { createRealCliDependencies } from '../cli/dependencies.js'
import { executeCommand } from '../cli/main.js'
import {
  resolveCdpPort,
  resolveMcpEnabled,
  resolvePtyServiceLimits,
  resolveServiceAllowedOrigins,
  resolveServiceHost,
  resolveServicePort,
} from '../config/paths.js'
import { DeploydeckError } from '../errors.js'
import type { InteractiveShellSession, OpenShellOptions, ShellSessionHandlers, SshShellPort } from '../ssh/ports.js'
import { beijingNowIso } from '../util/time.js'
import { startDaemonLoops, type DaemonHandle } from './daemons.js'
import { createPageCoordinator, formatRunningFor } from './page-coordinator.js'
import { createRestApi } from './rest-api.js'
import { HttpError } from './http-errors.js'
import { createMcpHttpService } from './mcp-http.js'
import { createServiceDepsFactory } from './service-deps.js'
import { readConsolePages } from './page-inventory.js'
import { startHttpService } from './server.js'

/**
 * 常驻服务进程入口。
 *
 * 判据：
 * - 一个进程长期存活，持有状态目录、控制台会话与守护循环；调用方不直接碰浏览器。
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
const ptyLimits = resolvePtyServiceLimits()
const ptyAllowedOrigins = resolveServiceAllowedOrigins()
const startedAt = beijingNowIso()

/**
 * 命令与执行的超时（ADR-0004 第 5 条、ADR-0005 第 4 条）。
 *
 * 命令是秒级动作，5 分钟只用于兜住卡死的页面动作。
 * 执行要等克隆，克隆完成的上限是 30 分钟，所以它单列 35 分钟。
 */
const COMMAND_TIMEOUT_MS = 5 * 60_000
const EXECUTION_TIMEOUT_MS = 35 * 60_000

/** 哪些命令属于执行层。只有它们用执行超时。 */
const EXECUTION_COMMANDS: ReadonlySet<string> = new Set(['run-deploy'])

/** 取命令名：跳过前置开关，取第一个不以 `-` 开头的参数。 */
function commandNameOf(argv: readonly string[]): string {
  const name = argv.find((argument) => !argument.startsWith('-'))
  return name ?? 'deploydeck'
}

function timeoutFor(argv: readonly string[]): number {
  return EXECUTION_COMMANDS.has(commandNameOf(argv))
    ? EXECUTION_TIMEOUT_MS
    : COMMAND_TIMEOUT_MS
}

const daemonDeps = createRealCliDependencies({
  pageBinding: 'dedicated',
  backgroundLaunch: true,
})
// 服务只有一个闸门：守护、命令与额度端点共用它，告警去重与等待状态才不会分裂。
const accessGate = await daemonDeps.accessGate()

/**
 * 服务持有的控制台页面。
 *
 * 判据（ADR-0005 第 1 条）：页面归服务所有。第一次命令创建，之后复用，服务退出时关闭。
 * `targetId` 是唯一的页面身份；页面被人关掉时下一次会话会重建并覆盖它。
 */
const consolePage: { targetId: string | null } = { targetId: null }

const pageCoordinator = createPageCoordinator()
const serviceDepsFactory = createServiceDepsFactory({ accessGate, consolePage })
const restApi = createRestApi({
  createDeps: serviceDepsFactory,
  pageCoordinator,
})
const mcpService = createMcpHttpService({
  enabled: resolveMcpEnabled(),
  createSession: async (signal) => {
    const deps = serviceDepsFactory(signal)
    const session = await deps.openConsoleSession()
    try {
      if (session.mcp === undefined) {
        throw new HttpError(
          503,
          'MCP_DISABLED',
          'MCP 未启用。设置 DEPLOYDECK_MCP=1 后重启服务。',
        )
      }
      await session.ensureLoggedIn()
      return {
        server: session.mcp.server,
        close: async () => {
          await session.close()
        },
      }
    } catch (error: unknown) {
      await session.close().catch(() => undefined)
      throw error
    }
  },
  pageCoordinator,
  commandTimeoutMs: COMMAND_TIMEOUT_MS,
  logger: daemonDeps.logger,
})

/**
 * 服务端 Web PTY 的远端连接入口。
 *
 * 凭据与实例状态只在服务进程内经既有控制台上下文与 `readSshCredentials` 读取，
 * 不启动 `deploydeck creds` 子进程；known-hosts 使用与 CLI 相同的状态目录文件。
 * 控制台页面只在读状态与凭据时短暂占用，读完立即还页，SSH 会话本身不依赖页面。
 * 密码只留在内存闭包里，不写日志、不进错误、不出现在页面。
 */
const ptyProvider: SshShellPort = {
  async openShell(
    instanceId: string,
    handlers: ShellSessionHandlers,
    shellOptions: OpenShellOptions,
  ): Promise<InteractiveShellSession> {
    const lease = pageCoordinator.acquire('shell', COMMAND_TIMEOUT_MS)
    try {
      const deps = createRealCliDependencies({
        accessGate,
        commandOrigin: 'service',
        stdout: { write: () => undefined },
        stderr: { write: () => undefined },
        terminalStreams: {
          stdin: process.stdin,
          stdout: createOutputWriter(() => undefined),
        },
        pageBinding: 'dedicated',
        keepPage: true,
        consolePage,
        abortSignal: lease.signal,
        backgroundLaunch: true,
      })
      const session = await deps.openShell({
        logDir: daemonDeps.stateDir,
        term: shellOptions.term,
        instanceId,
      })
      // 状态与凭据已读完并还页；SSH 建连与交互不再占控制台页面。
      lease.release()
      try {
        return await session.shell.openShell(instanceId, handlers, shellOptions)
      } finally {
        await session.close()
      }
    } finally {
      lease.release()
    }
  },
}

const handle = await startHttpService({
  host,
  port,
  meta: { version: pkg.version, startedAt },
  access: {
    status: async () => await accessGate.status(),
    permit: async () => await accessGate.permit(),
  },
  pages: {
    list: async () =>
      await readConsolePages({
        debugBaseUrl: `http://127.0.0.1:${String(resolveCdpPort())}`,
        servicePageId: consolePage.targetId,
      }),
  },
  kill: {
    kill: () => pageCoordinator.kill(),
  },
  pty: {
    provider: ptyProvider,
    limits: ptyLimits,
    logger: daemonDeps.logger,
    ...(ptyAllowedOrigins === undefined ? {} : { allowedOrigins: ptyAllowedOrigins }),
  },
  api: restApi,
  mcp: mcpService,
  execute: async ({ argv, cwd, write }) => {
    const name = commandNameOf(argv)
    let lease: ReturnType<typeof pageCoordinator.acquire>
    try {
      lease = pageCoordinator.acquire(name, timeoutFor(argv))
    } catch (error: unknown) {
      if (error instanceof DeploydeckError) {
        write('stderr', `[${error.code}] ${error.message}\n`)
        return error.exitCode
      }
      throw error
    }

    let code: number
    try {
      const deps = createRealCliDependencies({
        accessGate,
        commandOrigin: 'service',
        // 超时与被 kill 在执行收尾之后才判定，结论交给命令记录写进结束行。
        commandOutcome: () => {
          const reason = lease.abortReason()
          if (reason === null) {
            return null
          }
          return {
            outcome: reason === 'killed' ? 'aborted' : 'timeout',
            detail: `${name} 已运行超过 ${formatRunningFor(timeoutFor(argv))}。`,
          }
        },
        stdout: { write: (text: string) => write('stdout', text) },
        stderr: { write: (text: string) => write('stderr', text) },
        terminalStreams: {
          stdin: process.stdin,
          stdout: createOutputWriter((text) => write('stdout', text)),
        },
        // 页面由服务持有：binding 只在首次建页时生效，之后按 targetId 复用。
        pageBinding: 'dedicated',
        keepPage: true,
        consolePage,
        abortSignal: lease.signal,
        // 服务内命令一律不抢前台。只有 login 需要人看见窗口。
        backgroundLaunch: name !== 'login',
      })
      code = await executeCommand(argv, deps, { cwd })
    } finally {
      lease.release()
    }

    // 超时或 kill 落在两步之间时，命令可能已经正常收尾。此时结论仍是被中止。
    const reason = lease.abortReason()
    if (reason !== null && code === 0) {
      const detail = `${name} 已运行超过 ${formatRunningFor(timeoutFor(argv))}。`
      write(
        'stderr',
        reason === 'killed'
          ? `[COMMAND_ABORTED] 命令已被 kill 中止：${detail}\n`
          : `[COMMAND_ABORTED] 命令超过时限被中止：${detail}\n`,
      )
      return 1
    }
    return code
  },
}).catch((error: unknown) => {
  if (error instanceof DeploydeckError) {
    console.error(`[${error.code}] ${error.message}`)
    process.exit(error.exitCode)
  }
  throw error
})

const daemons: DaemonHandle = await startDaemonLoops({
  deps: daemonDeps,
  logger: daemonDeps.logger,
})

console.log(`deploydeck 服务监听 ${handle.url}，pid ${String(process.pid)}`)

let closing = false
async function shutdown(): Promise<void> {
  if (closing) {
    return
  }
  closing = true
  daemons.stop()
  await handle.close()
  // 页面归服务所有：退出时关掉它，不给下一次运行留一个孤儿标签页。
  if (consolePage.targetId !== null) {
    const debugBaseUrl = `http://127.0.0.1:${String(resolveCdpPort())}`
    await fetch(`${debugBaseUrl}/json/close/${encodeURIComponent(consolePage.targetId)}`).catch(
      () => undefined,
    )
  }
  process.exit(0)
}

process.on('SIGTERM', () => {
  void shutdown()
})
process.on('SIGINT', () => {
  void shutdown()
})
