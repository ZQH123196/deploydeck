import { createRequire } from 'node:module'
import { createRealAppDependencies } from '../app/dependencies.js'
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
import { createPageCoordinator } from './page-coordinator.js'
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
 * - 每条 REST 请求/异步 run/登录/隧道使用自己的依赖与中止信号，共享访问闸门与服务页面。
 * - 服务自身异常不吞，启动失败按错误码报告。
 *
 * 进程生命周期归 pm2（`ecosystem.config.cjs`）。服务不自拉起。
 */

const require = createRequire(import.meta.url)
const pkg = require('../../package.json') as { version: string }

const host = resolveServiceHost()
const port = resolveServicePort()
const ptyLimits = resolvePtyServiceLimits()
const ptyAllowedOrigins = resolveServiceAllowedOrigins()
const startedAt = beijingNowIso()

/** 命令/页面动作超时，毫秒（ADR-0004 第 5 条、ADR-0005 第 4 条）。 */
const COMMAND_TIMEOUT_MS = 5 * 60_000

/**
 * 服务持有的控制台页面。
 *
 * 判据（ADR-0005 第 1 条）：页面归服务所有。第一次动作创建，之后复用，服务退出时关闭。
 * `targetId` 是唯一的页面身份；页面被人关掉时下一次会话会重建并覆盖它。
 * 守护与 REST 动作共用这一页，各自按页面租约串行使用。
 */
const consolePage: { targetId: string | null } = { targetId: null }
const pageCoordinator = createPageCoordinator()

const daemonDeps = createRealAppDependencies({
  pageBinding: 'dedicated',
  backgroundLaunch: true,
  keepPage: true,
  consolePage,
})
// 服务只有一个闸门：守护、REST 动作与额度端点共用它，告警去重与等待状态才不会分裂。
const accessGate = await daemonDeps.accessGate()
const serviceDepsFactory = createServiceDepsFactory({ accessGate, consolePage })
const restApi = createRestApi({
  createDeps: serviceDepsFactory,
  pageCoordinator,
})
const mcpService = createMcpHttpService({
  enabled: resolveMcpEnabled(),
  createSession: async (signal) => {
    const deps = serviceDepsFactory(signal)
    const session = await deps.openConsoleSession({ traceLabel: 'mcp' })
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
 * 不启动外部进程；known-hosts 使用状态目录内的同一份文件。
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
      const deps = createRealAppDependencies({
        accessGate,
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
  pageCoordinator,
})

console.log(`deploydeck 服务监听 ${handle.url}，pid ${String(process.pid)}`)

let closing = false
async function shutdown(): Promise<void> {
  if (closing) {
    return
  }
  closing = true
  await daemons.stop()
  await handle.close()
  // 页面归服务所有：退出时关掉它，不给下一次运行留一个孤儿标签页。
  if (consolePage.targetId !== null) {
    const debugBaseUrl = `http://127.0.0.1:${String(resolveCdpPort())}`
    await fetch(`${debugBaseUrl}/json/close/${encodeURIComponent(consolePage.targetId)}`, {
      signal: AbortSignal.timeout(5_000),
    }).catch(() => undefined)
  }
  process.exit(0)
}

process.on('SIGTERM', () => {
  void shutdown()
})
process.on('SIGINT', () => {
  void shutdown()
})
