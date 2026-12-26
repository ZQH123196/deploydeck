import { createRequire } from 'node:module'
import {
  createRealAppDependencies,
  STATE_LOCK_RETRY_INTERVAL_MS,
  STATE_LOCK_TIMEOUT_MS,
} from '../app/dependencies.js'
import {
  resolveCdpPort,
  resolveConfigDir,
  resolveMcpEnabled,
  resolvePtyServiceLimits,
  resolveServiceAllowedOrigins,
  resolveServiceHost,
  resolveServicePort,
  resolveStateDir,
  resolveTraceDeployDir,
  resolveTraceStorageWarnBytes,
} from '../config/paths.js'
import { createHttpDiscovery } from '../console/page-discovery.js'
import {
  buildTraceStorageWarning,
  checkAndWarnTraceStorage,
  inspectTraceStorage,
} from '../console/trace-storage.js'
import { DeploydeckError } from '../errors.js'
import { createStderrLogger } from '../logging/logger.js'
import type { InteractiveShellSession, OpenShellOptions, ShellSessionHandlers, SshShellPort } from '../ssh/ports.js'
import { beijingNowIso } from '../util/time.js'
import { startDaemonLoops, type DaemonHandle } from './daemons.js'
import { acquirePageLeaseWithRetry, createPageCoordinator } from './page-coordinator.js'
import { recoverServicePagesOnStartup } from './page-cleanup.js'
import { createRealColabService } from '../colab/service.js'
import { createRestApi } from './rest-api.js'
import { HttpError } from './http-errors.js'
import { createMcpHttpService } from './mcp-http.js'
import { createServiceDepsFactory } from './service-deps.js'
import { readConsolePages } from './page-inventory.js'
import { createServicePageStore } from './service-page-store.js'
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
const stateDir = resolveStateDir()
const traceDeployDir = resolveTraceDeployDir()
const traceStorageWarnBytes = resolveTraceStorageWarnBytes()
const serviceLogger = createStderrLogger()
const debugBaseUrl = `http://127.0.0.1:${String(resolveCdpPort())}`

/** 命令/页面动作超时，毫秒（ADR-0004 第 5 条、ADR-0005 第 4 条）。 */
const COMMAND_TIMEOUT_MS = 5 * 60_000

/**
 * 服务持有的控制台页面。
 *
 * 判据（ADR-0005 第 1 条，2026-12-20 修订）：页面归服务所有。第一次动作创建或认领，
 * 之后复用，服务退出时关闭。页面 id 落 `<状态目录>/console/service-page.json`：
 * 服务重启、崩溃或热重载后仍能找到并复用它；id 失效时优先认领专用 Chrome 内已有的
 * AutoDL 控制台标签页，只有地址不同才导航，避免每次重建留下孤儿标签页。
 * 守护与 REST 动作共用这一页，各自按页面租约串行使用。
 */
const servicePageStore = createServicePageStore({
  stateDir,
  configDir: resolveConfigDir(),
  lockTimeoutMs: STATE_LOCK_TIMEOUT_MS,
  lockRetryIntervalMs: STATE_LOCK_RETRY_INTERVAL_MS,
})
const persistedServicePageId = await servicePageStore.load()
const consolePage: { targetId: string | null } = { targetId: persistedServicePageId }
let lastPersistedServicePageId: string | null = persistedServicePageId

function rememberServicePageTarget(targetId: string): void {
  consolePage.targetId = targetId
  if (targetId === lastPersistedServicePageId) {
    return
  }
  const previous = lastPersistedServicePageId
  lastPersistedServicePageId = targetId
  void servicePageStore.save(targetId).catch((error: unknown) => {
    // 写失败时允许下一次动作重试持久化同一 id。
    if (lastPersistedServicePageId === targetId) {
      lastPersistedServicePageId = previous
    }
    serviceLogger.warn('console.service_page.persist_failed', {
      servicePageId: targetId,
      error: error instanceof Error ? error.message : String(error),
    })
  })
}

const pageCoordinator = createPageCoordinator()
const daemonDeps = createRealAppDependencies({
  pageBinding: 'dedicated',
  backgroundLaunch: true,
  keepPage: true,
  consolePage,
  onServicePageTarget: rememberServicePageTarget,
  logger: serviceLogger,
})
// 服务只有一个闸门：守护、REST 动作与额度端点共用它，告警去重与等待状态才不会分裂。
const accessGate = await daemonDeps.accessGate()
const serviceDepsFactory = createServiceDepsFactory({
  accessGate,
  consolePage,
  onServicePageTarget: rememberServicePageTarget,
})
const pageBusyRetry = {
  onRetry: (info: {
    readonly attempt: number
    readonly maxRetries: number
    readonly delayMs: number
    readonly occupant: string
    readonly runningFor: string
  }) => {
    serviceLogger.warn('console.page_busy.retry', info)
  },
}
const colabService = createRealColabService(serviceLogger)
const restApi = createRestApi({
  createDeps: serviceDepsFactory,
  pageCoordinator,
  pageBusyRetry,
  ...(traceDeployDir === undefined ? {} : { deployDir: traceDeployDir }),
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
    const lease = await acquirePageLeaseWithRetry(
      pageCoordinator,
      'shell',
      COMMAND_TIMEOUT_MS,
      pageBusyRetry,
    )
    try {
      const deps = createRealAppDependencies({
        accessGate,
        pageBinding: 'dedicated',
        keepPage: true,
        consolePage,
        onServicePageTarget: rememberServicePageTarget,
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

/**
 * 认领已有控制台页并回收重复页。
 *
 * 在页面协调器租约内执行：有动作占用页面时返回 409 `CONSOLE_PAGE_BUSY`，不会关掉正在用的页。
 * 只在专用 Chrome 内、只匹配控制台域名、只关不是当前 `servicePageId` 的标签页。
 */
async function recoverServicePages(dryRun: boolean) {
  const lease = await acquirePageLeaseWithRetry(
    pageCoordinator,
    'pages-cleanup',
    COMMAND_TIMEOUT_MS,
    pageBusyRetry,
  )
  try {
    const result = await recoverServicePagesOnStartup({
      consoleUrl: daemonDeps.consoleUrl,
      persistedPageId: consolePage.targetId,
      discovery: createHttpDiscovery(debugBaseUrl),
      dryRun,
    })
    if (!dryRun) {
      if (result.adopted && result.servicePageId !== null) {
        rememberServicePageTarget(result.servicePageId)
      } else if (result.chromeRunning && result.servicePageId === null) {
        consolePage.targetId = null
      }
    }
    return result
  } finally {
    lease.release()
  }
}

// 启动期：检查 trace 磁盘占用（超阈值打 warning，只提示不删除）。
try {
  await checkAndWarnTraceStorage({
    stateDir,
    ...(traceDeployDir === undefined ? {} : { deployDir: traceDeployDir }),
    thresholdBytes: traceStorageWarnBytes,
    logger: serviceLogger,
  })
} catch (error: unknown) {
  serviceLogger.warn('console.trace.storage_check_failed', {
    error: error instanceof Error ? error.message : String(error),
  })
}

// 启动期：认领专用 Chrome 内已有的控制台标签页并回收多余重复页。
// Chrome 未运行时是空操作，不启动浏览器。
try {
  const recovered = await recoverServicePages(false)
  if (recovered.adopted && recovered.servicePageId !== null) {
    serviceLogger.info('console.service_page.adopted', {
      servicePageId: recovered.servicePageId,
    })
  }
  if (
    recovered.cleanup.closed.length > 0 ||
    recovered.cleanup.failed.length > 0 ||
    recovered.cleanup.duplicates.length > 0
  ) {
    serviceLogger.info('console.pages.cleanup', {
      phase: 'startup',
      servicePageId: recovered.servicePageId,
      totalPages: recovered.cleanup.totalPages,
      duplicates: recovered.cleanup.duplicates.length,
      closed: recovered.cleanup.closed.length,
      failed: recovered.cleanup.failed.length,
    })
  }
} catch (error: unknown) {
  serviceLogger.warn('console.pages.startup_recovery_failed', {
    error: error instanceof Error ? error.message : String(error),
  })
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
        debugBaseUrl,
        servicePageId: consolePage.targetId,
      }),
    cleanup: async (options) => (await recoverServicePages(options.dryRun)).cleanup,
  },
  traceStorage: async () => {
    try {
      const inspection = await inspectTraceStorage({
        stateDir,
        ...(traceDeployDir === undefined ? {} : { deployDir: traceDeployDir }),
        thresholdBytes: traceStorageWarnBytes,
      })
      return buildTraceStorageWarning(inspection)
    } catch (error: unknown) {
      serviceLogger.warn('console.trace.storage_check_failed', {
        error: error instanceof Error ? error.message : String(error),
      })
      return null
    }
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
  colab: colabService,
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
  // 持久化记录保留到下一次启动；下次启动认领不到这页时会按新的标签页清单重新认领。
  if (consolePage.targetId !== null) {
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
