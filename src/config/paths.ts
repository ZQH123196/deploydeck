import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { ConfigError } from '../errors.js'
import { CONSOLE_INSTANCE_LIST_URL } from '../console/selectors.js'
import { DEFAULT_TRACE_STORAGE_WARN_BYTES } from '../console/trace-storage.js'

const execFileAsync = promisify(execFile)

/**
 * 配置读取的唯一入口。
 *
 * 判据（AGENTS.md 代码规范）：配置读取只有一个入口，禁止在别处直接读环境变量。
 * 需要新增配置项时先在这里加一个 `resolve*` 函数，再由装配方注入给使用者。
 */

/** 控制面 CDP 端口的默认值。取自 spec 第 6.1 节。 */
const DEFAULT_CDP_PORT = 9222

/**
 * 进程环境变量快照。
 *
 * 装配方需要一份可复用的 env 时从这里取：`process.env` 的读取只允许发生在本文件内。
 */
export function readProcessEnv(): NodeJS.ProcessEnv {
  return process.env
}

/**
 * pm2 注入的真实入口路径。
 *
 * pm2 用 `ProcessContainerFork.js` 启动脚本，`process.argv[1]` 是容器而不是本模块。
 * 判断「本模块是不是被当脚本启动」时要认这个变量。
 */
export function readPm2ExecPath(env: NodeJS.ProcessEnv = process.env): string | null {
  const value = (env['pm_exec_path'] ?? '').trim()
  return value.length > 0 ? value : null
}

/** 配置目录。存放 profiles。 */
export function resolveConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env['DEPLOYDECK_CONFIG_DIR'] ?? ''
  return override.length > 0 ? override : join(homedir(), '.config', 'deploydeck')
}

/** 状态目录。存放计划、运行记录、账本、日志。 */
export function resolveStateDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env['DEPLOYDECK_STATE_DIR'] ?? ''
  return override.length > 0 ? override : join(homedir(), '.local', 'state', 'deploydeck')
}

export function resolveProfilesDir(configDir: string): string {
  return join(configDir, 'profiles')
}

/** 项目清单目录。存放 projects。人写，机器只读。 */
export function resolveProjectsDir(configDir: string): string {
  return join(configDir, 'projects')
}

/**
 * 控制台实例列表页地址。
 *
 * 容器实例与容器实例Pro 是两个列表页：URL 不同、第 0 列 DOM 不同，列结构与操作按钮一致。
 * 判据：缺省指向容器实例列表页；要操作容器实例Pro 时显式覆盖。
 */
export function resolveConsoleInstanceListUrl(env: NodeJS.ProcessEnv = process.env): string {
  const override = (env['DEPLOYDECK_CONSOLE_INSTANCE_LIST_URL'] ?? '').trim()
  if (override.length === 0) {
    return CONSOLE_INSTANCE_LIST_URL
  }
  let parsed: URL
  try {
    parsed = new URL(override)
  } catch {
    throw new ConfigError(`DEPLOYDECK_CONSOLE_INSTANCE_LIST_URL 不是合法 URL：${override}。`)
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new ConfigError(
      `DEPLOYDECK_CONSOLE_INSTANCE_LIST_URL 必须是 http 或 https 地址，当前协议：${parsed.protocol}。`,
    )
  }
  return override
}

/**
 * SSH 主机密钥指纹文件。落在状态目录，由 SSH 通道读写。
 *
 * 不放配置目录：配置目录由人写、机器只读。
 * 格式与手工删行的做法见 docs/state-layout.md 与 src/ssh/known-hosts.ts。
 */
export function resolveKnownHostsPath(stateDir: string): string {
  return join(stateDir, 'ssh-known-hosts.txt')
}

/**
 * 控制面 CDP 端口。
 *
 * 端口非法即抛错：端口被别的程序占住与端口配错，表现都是连不上，
 * 猜一个默认值只会让人查错方向。
 */
export function resolveCdpPort(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env['DEPLOYDECK_CDP_PORT'] ?? ''
  if (raw.length === 0) {
    return DEFAULT_CDP_PORT
  }
  if (!/^\d+$/.test(raw)) {
    throw new ConfigError(`DEPLOYDECK_CDP_PORT 必须是整数端口号，当前值：${raw}`)
  }
  const port = Number(raw)
  if (port < 1 || port > 65535) {
    throw new ConfigError(`DEPLOYDECK_CDP_PORT 超出 1-65535 范围，当前值：${raw}`)
  }
  return port
}

/**
 * 专用 Chrome 的 user-data-dir。
 *
 * 必须与日常浏览的 profile 分开：控制台登录态保存在这里，日常 profile 的扩展与设置不应干扰控制面。
 *
 * 默认落状态目录，不落配置目录：机器会往这个目录写文件（登录态、缓存、锁），
 * 而配置目录由人写、机器只读。见 docs/state-layout.md 第 6 节。
 *
 * 该函数只负责「部署方自己的状态目录在哪」。WSL 调 Windows Chrome 时，
 * 这个路径不能直接交给 Chrome：见 `resolveChromeProfileDirForChrome`。
 */
export function resolveChromeProfileDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env['DEPLOYDECK_CHROME_PROFILE_DIR'] ?? ''
  return override.length > 0 ? override : join(resolveStateDir(env), 'chrome-profile')
}

/**
 * 传给 Chrome 的 `--user-data-dir`。纯函数：外部给定的 Windows 根目录由调用方探测后传入。
 *
 * 跨 WSL 边界时必须落 Windows 本地磁盘，不能落 `\\wsl.localhost\...`。
 * 实测（2026-11-26）：Chrome 在 9p 上无法完成 LevelDB 的 LockFile 加锁，
 * Local Storage、Cookies 等库全部 0 字节，登录态写不进磁盘，且每次启动弹「个人资料错误」。
 * AutoDL 的登录态就是 Local Storage 里的 `token` 与 `user` 键，落不了盘等于每次都要重新登录。
 *
 * 判据：显式覆盖值原样使用；WSL 下拿到 Windows 根目录时落 Windows 本地目录；其余情况用状态目录。
 */
export function resolveChromeProfileDirForChrome(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  windowsRoot: string | undefined = readWindowsProfileRoot(env),
): string {
  const override = env['DEPLOYDECK_CHROME_PROFILE_DIR'] ?? ''
  if (override.length > 0) {
    return override
  }
  if (platform === 'linux' && windowsRoot !== undefined) {
    return `${windowsRoot}\\deploydeck\\${MAIN_CHROME_PROFILE_LEAF}`
  }
  return join(resolveStateDir(env), MAIN_CHROME_PROFILE_LEAF)
}

/**
 * 主 profile 的叶子目录名。
 *
 * 缺省取值由它派生；显式覆盖 `DEPLOYDECK_CHROME_PROFILE_DIR` 时不看它。
 */
const MAIN_CHROME_PROFILE_LEAF = 'chrome-profile'

/**
 * 真机测试进程的开关。
 *
 * 只认 `DEPLOYDECK_E2E=1`：该变量同时是 `e2e/support/gate.ts` 的授权开关。
 * 用它回答「这个进程是不是 e2e 测试进程」，不另写一份字面量。
 */
export function isE2eProcess(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env['DEPLOYDECK_E2E'] ?? '').trim() === '1'
}

/** 服务默认监听地址。只绑回环：端口即等于「能操作实例」的权限。 */
const DEFAULT_SERVICE_HOST = '127.0.0.1'

/** 服务默认监听端口。 */
const DEFAULT_SERVICE_PORT = 8787

/**
 * 常驻服务的监听地址。
 *
 * 只认 `DEPLOYDECK_SERVICE_HOST`。要给别的机器访问时显式改成 `0.0.0.0`，
 * 不做「自动判断该不该对外开放」这种猜测。
 */
export function resolveServiceHost(env: NodeJS.ProcessEnv = process.env): string {
  const override = (env['DEPLOYDECK_SERVICE_HOST'] ?? '').trim()
  return override.length > 0 ? override : DEFAULT_SERVICE_HOST
}

/**
 * 常驻服务的监听端口。
 *
 * 只认 `DEPLOYDECK_SERVICE_PORT`。端口非法即抛错，不猜一个默认值。
 */
export function resolveServicePort(env: NodeJS.ProcessEnv = process.env): number {
  const raw = (env['DEPLOYDECK_SERVICE_PORT'] ?? '').trim()
  if (raw.length === 0) {
    return DEFAULT_SERVICE_PORT
  }
  if (!/^\d+$/.test(raw)) {
    throw new ConfigError(`DEPLOYDECK_SERVICE_PORT 必须是整数端口号，当前值：${raw}`)
  }
  const port = Number(raw)
  if (port < 1 || port > 65535) {
    throw new ConfigError(`DEPLOYDECK_SERVICE_PORT 超出 1-65535 范围，当前值：${raw}`)
  }
  return port
}

/**
 * 客户端访问服务用的地址。
 *
 * 服务绑 `0.0.0.0` 或 `::` 时，客户端连回环：那两种地址不是可连接的目标。
 */
export function resolveServiceUrl(env: NodeJS.ProcessEnv = process.env): string {
  const host = resolveServiceHost(env)
  const connectHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host
  const bracketed = connectHost.includes(':') ? `[${connectHost}]` : connectHost
  return `http://${bracketed}:${String(resolveServicePort(env))}`
}

/**
 * Web PTY 服务的会话限制。
 *
 * 限制可以在服务启动时用环境变量覆盖；非法值即启动失败，不猜默认值。
 */
export interface PtyServiceLimits {
  /** 同时在线的终端会话上限。 */
  readonly maxSessions: number
  /** 双向都没有输入/输出的空闲超时，毫秒。 */
  readonly idleTimeoutMs: number
  /** 单条会话从就绪起的最长存活时间，毫秒。 */
  readonly sessionTimeoutMs: number
}

/** Web PTY 默认限制。 */
export const DEFAULT_PTY_SERVICE_LIMITS: PtyServiceLimits = Object.freeze({
  maxSessions: 4,
  idleTimeoutMs: 10 * 60_000,
  sessionTimeoutMs: 2 * 60 * 60_000,
})

function resolvePositiveIntegerEnv(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
): number {
  const raw = (env[name] ?? '').trim()
  if (raw.length === 0) {
    return fallback
  }
  if (!/^\d+$/.test(raw)) {
    throw new ConfigError(`${name} 必须是正整数，当前值：${raw}`)
  }
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new ConfigError(`${name} 必须是正整数，当前值：${raw}`)
  }
  return value
}

/**
 * 读 Web PTY 的并发、空闲与最长会话限制。
 *
 * 判据：终端会话占用 SSH 连接与远端进程，服务必须能兜住泄漏和挂死；
 * 缺省给出一组保守值，部署方可显式覆盖。
 */
export function resolvePtyServiceLimits(env: NodeJS.ProcessEnv = process.env): PtyServiceLimits {
  return {
    maxSessions: resolvePositiveIntegerEnv(
      env,
      'DEPLOYDECK_PTY_MAX_SESSIONS',
      DEFAULT_PTY_SERVICE_LIMITS.maxSessions,
    ),
    idleTimeoutMs: resolvePositiveIntegerEnv(
      env,
      'DEPLOYDECK_PTY_IDLE_TIMEOUT_MS',
      DEFAULT_PTY_SERVICE_LIMITS.idleTimeoutMs,
    ),
    sessionTimeoutMs: resolvePositiveIntegerEnv(
      env,
      'DEPLOYDECK_PTY_SESSION_TIMEOUT_MS',
      DEFAULT_PTY_SERVICE_LIMITS.sessionTimeoutMs,
    ),
  }
}

/**
 * Web PTY 允许的浏览器 Origin 列表。
 *
 * 缺省不配置，由服务按实际监听地址生成回环 Origin（`127.0.0.1` / `localhost` / `[::1]`）。
 * 显式配置时每项必须是一个纯 Origin（协议 + 主机 + 端口，不带路径），避免宽泛匹配。
 */
export function resolveServiceAllowedOrigins(
  env: NodeJS.ProcessEnv = process.env,
): readonly string[] | undefined {
  const raw = (env['DEPLOYDECK_SERVICE_ALLOWED_ORIGINS'] ?? '').trim()
  if (raw.length === 0) {
    return undefined
  }
  const origins = raw
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
  if (origins.length === 0) {
    throw new ConfigError(
      'DEPLOYDECK_SERVICE_ALLOWED_ORIGINS 不能为空列表；请填逗号分隔的 http(s) Origin。',
    )
  }
  for (const origin of origins) {
    let parsed: URL
    try {
      parsed = new URL(origin)
    } catch {
      throw new ConfigError(`DEPLOYDECK_SERVICE_ALLOWED_ORIGINS 含非法 Origin：${origin}。`)
    }
    if (
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
      parsed.origin !== origin
    ) {
      throw new ConfigError(
        `DEPLOYDECK_SERVICE_ALLOWED_ORIGINS 的每一项必须是 http(s) Origin（不带路径或结尾斜杠），当前值：${origin}。`,
      )
    }
  }
  return origins
}

/**
 * 真机测试 profile 副本的 Windows 落点。
 *
 * 判据：副本必须落 Windows 本地磁盘。Chrome 在 `\\wsl.localhost\\...` 上无法给 LevelDB 加锁，
 * 登录态写不进磁盘（见 `assertLaunchableProfileDir`），副本放 WSL 文件系统就等于每次都要重新登录。
 *
 * 跑完即删，所以放 Windows 临时目录：`%LOCALAPPDATA%\Temp\deploydeck-e2e\<运行标识>`。
 * 找不到 Windows 临时目录时返回 undefined，由调用方决定拒绝运行。
 */
export function resolveWindowsTempChromeProfileDir(
  windowsRoot: string | undefined,
  runStamp: string,
): string | undefined {
  if (windowsRoot === undefined || windowsRoot.trim().length === 0) {
    return undefined
  }
  return `${windowsRoot}\\Temp\\deploydeck-e2e\\${runStamp}\\chrome-profile`
}

/**
 * 内嵌 Playwright MCP 的开关。默认 false。
 *
 * 打开后进程会加载 MCP 的全部工具定义，agent 经它自行操作同一个 Chrome。
 * 它给 agent 一条灵活的路，同时多一份内存与依赖体积，所以默认不打开。
 */
export function resolveMcpEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env['DEPLOYDECK_MCP'] ?? '').trim()
  if (raw.length === 0) {
    return false
  }
  if (raw !== '1' && raw !== '0') {
    throw new ConfigError(`DEPLOYDECK_MCP 只接受 1 或 0，当前值：${raw}`)
  }
  return raw === '1'
}

/**
 * 控制台动作 Playwright trace 录制的开关。默认开启。
 *
 * 默认录制方便关键时刻查验与复现；显式 `DEPLOYDECK_TRACE=0` 可关闭（单测或特殊排查时用）。
 * 与 `DEPLOYDECK_MCP` 一样只接受 1 或 0，非法值启动/装配即失败，不猜。
 */
export function resolveConsoleTraceEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env['DEPLOYDECK_TRACE'] ?? '').trim()
  if (raw.length === 0) {
    return true
  }
  if (raw !== '1' && raw !== '0') {
    throw new ConfigError(`DEPLOYDECK_TRACE 只接受 1 或 0，当前值：${raw}`)
  }
  return raw === '1'
}

/**
 * 部署目录路径。给出时，Playwright trace 归档到 `<部署目录>/traces/`（`index.jsonl` + `raw/*.zip`）。
 *
 * 缺省不设置：trace 保持状态目录证据目录下的兜底布局。
 * 只读取路径，不检查目录存在与否（由录制器按需创建 traces/）。
 */
export function resolveTraceDeployDir(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = (env['DEPLOYDECK_DEPLOY_DIR'] ?? '').trim()
  return raw.length > 0 ? raw : undefined
}

/**
 * Playwright trace 磁盘占用告警阈值，字节。默认 1 GiB。
 *
 * 超过阈值只提示（日志 + `/v1/health` 的 `traceStorageWarning`），不自动删除。
 */
export function resolveTraceStorageWarnBytes(env: NodeJS.ProcessEnv = process.env): number {
  const raw = (env['DEPLOYDECK_TRACE_STORAGE_WARN_BYTES'] ?? '').trim()
  if (raw.length === 0) {
    return DEFAULT_TRACE_STORAGE_WARN_BYTES
  }
  if (!/^\d+$/.test(raw)) {
    throw new ConfigError(
      `DEPLOYDECK_TRACE_STORAGE_WARN_BYTES 必须是正整数（字节），当前值：${raw}`,
    )
  }
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new ConfigError(
      `DEPLOYDECK_TRACE_STORAGE_WARN_BYTES 必须是正整数（字节），当前值：${raw}`,
    )
  }
  return value
}

/**
 * 计划守护开关。默认 false。
 *
 * 判据：它会销毁过期或超预算的实例，首次真机启用必须先调用单轮 guard 接口观察。
 * 服务启动时只装配一次；开关值非法即启动失败，不猜默认值。
 */
export function resolvePlanGuardEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env['DEPLOYDECK_PLAN_GUARD_ENABLED'] ?? '').trim()
  if (raw.length === 0) {
    return false
  }
  if (raw !== '1' && raw !== '0') {
    throw new ConfigError(`DEPLOYDECK_PLAN_GUARD_ENABLED 只接受 1 或 0，当前值：${raw}`)
  }
  return raw === '1'
}

/**
 * 从 WSL 向 Windows 询问 profile 根目录，取值是 `%LOCALAPPDATA%`。
 *
 * WSL 默认不把 Windows 环境变量注入 Linux 进程，`process.env.LOCALAPPDATA` 恒为空。
 * 只能主动问一次 `cmd.exe`。问不到返回 undefined，由调用方回退状态目录。
 *
 * 不落 `%TEMP%`：临时目录会被系统清理，登录态随之丢失。
 */
export async function probeWindowsProfileRoot(
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
  const override = (env['DEPLOYDECK_WINDOWS_PROFILE_ROOT'] ?? '').trim()
  if (override.length > 0) {
    return override
  }
  try {
    const { stdout } = await execFileAsync('cmd.exe', ['/c', 'echo %LOCALAPPDATA%'], {
      timeout: 5_000,
    })
    const value = stdout.replace(/\r/g, '').trim()
    return value.length > 0 && value.includes('\\') ? value : undefined
  } catch {
    // 探测失败是「拿不到 Windows 目录」这一事实，不是异常：由调用方回退到状态目录。
    return undefined
  }
}

/** 读 Windows 侧 profile 根目录。优先显式覆盖，其次进程环境里的 `%LOCALAPPDATA%`。 */
function readWindowsProfileRoot(env: NodeJS.ProcessEnv): string | undefined {
  const override = (env['DEPLOYDECK_WINDOWS_PROFILE_ROOT'] ?? '').trim()
  if (override.length > 0) {
    return override
  }
  const localAppData = (env['LOCALAPPDATA'] ?? '').trim()
  if (localAppData.length > 0) {
    return localAppData
  }
  return undefined
}

/**
 * 专用 Chrome 可执行文件的覆盖值。
 *
 * 空串表示没有覆盖，由 `src/console/chrome.ts` 按平台候选表查找。
 * 这里只取值，不校验文件存在：存在性检查需要文件系统，属 chrome.ts 的职责。
 */
export function resolveChromeExecutableOverride(env: NodeJS.ProcessEnv = process.env): string {
  return env['DEPLOYDECK_CHROME_EXECUTABLE'] ?? ''
}

/**
 * WSL 分发名。WSL 会注入该变量，缺失时为空串。
 *
 * WSL 判定还需要看内核版本串，那部分留在 `src/console/chrome.ts`：
 * 它不是配置，是运行环境事实。
 */
export function resolveWslDistroName(env: NodeJS.ProcessEnv = process.env): string {
  return env['WSL_DISTRO_NAME'] ?? ''
}

/**
 * 守护进程的余额告警阈值，单位元。
 *
 * 不设默认值：工程里没有任何来源规定「余额低于多少该告警」。猜一个数会让告警线
 * 看起来像经过论证的结论。没有配置时直接抛 `ConfigError`，由人显式给出。
 * 只有 plan-guard 守护需要它，其他动作不读。
 */
export function resolveBalanceWarnBelowYuan(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env['DEPLOYDECK_BALANCE_WARN_BELOW_YUAN'] ?? ''
  if (raw.trim().length === 0) {
    throw new ConfigError(
      '缺少余额告警阈值：请配置环境变量 DEPLOYDECK_BALANCE_WARN_BELOW_YUAN（单位：元，非负数字）。' +
        '守护进程需要它判断何时告警，不猜默认值。',
    )
  }
  const value = Number(raw)
  if (!Number.isFinite(value) || value < 0) {
    throw new ConfigError(
      `DEPLOYDECK_BALANCE_WARN_BELOW_YUAN 必须是非负数字（单位：元），当前值：${raw}`,
    )
  }
  return value
}

/* ------------------------------------------------------------------ */
/* Colab 独立配置（Item 139）                                            */
/* ------------------------------------------------------------------ */

/** Colab 子系统配置。与 AutoDL 的控制台与 Chrome 完全隔离。 */
export interface ColabConfig {
  /** Colab 专用 Chrome CDP 端口。默认 9358。 */
  readonly cdpPort: number
  /** Colab 专用 Chrome 的 user-data-dir。WSL 下默认落 Windows 本地磁盘。 */
  readonly chromeProfileDir: string
  /** 本机代理地址。默认 `http://127.0.0.1:10808`。 */
  readonly proxyUrl: string
  /** 官方 google-colab-cli 可执行路径。 */
  readonly cliBin: string
  /** Colab 网页端地址。 */
  readonly colabUrl: string
  /** Colab 受管状态目录，位于 deploydeck 状态根下。 */
  readonly stateDir: string
  /** Colab SSH 隧道控制 socket 与受管证据目录。 */
  readonly tunnelStateDir: string
  /** 单次 colab-cli 命令超时，毫秒。 */
  readonly cliTimeoutMs: number
}

/** 默认 Colab CDP 端口。与 AutoDL 的 9222 分开。 */
export const DEFAULT_COLAB_CDP_PORT = 9358

/** 默认本机代理地址。 */
export const DEFAULT_COLAB_PROXY_URL = 'http://127.0.0.1:10808'

/** 默认 Colab 网页地址。 */
export const DEFAULT_COLAB_URL = 'https://colab.research.google.com/'

/**
 * WSL 下 Colab 专用 Chrome profile 的默认 Windows 目录。
 *
 * 判据：与 AutoDL 的 `deploydeck` profile 完全分开，且必须落 Windows 本地磁盘，
 * 不能落 `\\wsl.localhost\...`（Chrome 无法在 9p 上给 LevelDB 加锁）。
 */
const DEFAULT_COLAB_WINDOWS_PROFILE_DIR =
  'C:\\Users\\ZQH12\\AppData\\Local\\colab-web\\chrome-profile'

/** WSL 调 Windows 时默认的官方 colab 可执行路径。存在才用，否则退回 PATH 中的 `colab`。 */
const DEFAULT_COLAB_CLI_BIN = '/home/zqh/.local/bin/colab'

function isWslEnvironment(env: NodeJS.ProcessEnv): boolean {
  if (process.platform !== 'linux') {
    return false
  }
  if ((env['WSL_DISTRO_NAME'] ?? '').trim().length > 0) {
    return true
  }
  try {
    return readFileSync('/proc/sys/kernel/osrelease', 'utf8')
      .toLowerCase()
      .includes('microsoft')
  } catch {
    return false
  }
}

function resolveColabPort(env: NodeJS.ProcessEnv): number {
  const raw = (env['DEPLOYDECK_COLAB_CDP_PORT'] ?? '').trim()
  if (raw.length === 0) {
    return DEFAULT_COLAB_CDP_PORT
  }
  if (!/^\d+$/.test(raw)) {
    throw new ConfigError(`DEPLOYDECK_COLAB_CDP_PORT 必须是整数端口号，当前值：${raw}`)
  }
  const port = Number(raw)
  if (port < 1 || port > 65535) {
    throw new ConfigError(`DEPLOYDECK_COLAB_CDP_PORT 超出 1-65535 范围，当前值：${raw}`)
  }
  return port
}

function resolveColabProxyUrl(env: NodeJS.ProcessEnv): string {
  const raw = (env['DEPLOYDECK_COLAB_PROXY_URL'] ?? '').trim()
  const value = raw.length > 0 ? raw : DEFAULT_COLAB_PROXY_URL
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    throw new ConfigError(`DEPLOYDECK_COLAB_PROXY_URL 不是合法 URL：${value}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ConfigError(
      `DEPLOYDECK_COLAB_PROXY_URL 必须是 http 或 https 地址，当前值：${value}`,
    )
  }
  return value
}

function resolveColabUrl(env: NodeJS.ProcessEnv): string {
  const raw = (env['DEPLOYDECK_COLAB_URL'] ?? '').trim()
  const value = raw.length > 0 ? raw : DEFAULT_COLAB_URL
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    throw new ConfigError(`DEPLOYDECK_COLAB_URL 不是合法 URL：${value}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ConfigError(
      `DEPLOYDECK_COLAB_URL 必须是 http 或 https 地址，当前值：${value}`,
    )
  }
  return value
}

function resolveColabCliBin(env: NodeJS.ProcessEnv): string {
  const raw = (env['DEPLOYDECK_COLAB_CLI_BIN'] ?? '').trim()
  if (raw.length > 0) {
    return raw
  }
  try {
    if (existsSync(DEFAULT_COLAB_CLI_BIN)) {
      return DEFAULT_COLAB_CLI_BIN
    }
  } catch {
    // 探测失败时退回 PATH 查找。
  }
  return 'colab'
}

function resolveColabCliTimeoutMs(env: NodeJS.ProcessEnv): number {
  const raw = (env['DEPLOYDECK_COLAB_CLI_TIMEOUT_MS'] ?? '').trim()
  if (raw.length === 0) {
    return 60_000
  }
  if (!/^\d+$/.test(raw)) {
    throw new ConfigError(`DEPLOYDECK_COLAB_CLI_TIMEOUT_MS 必须是正整数，当前值：${raw}`)
  }
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new ConfigError(`DEPLOYDECK_COLAB_CLI_TIMEOUT_MS 必须是正整数，当前值：${raw}`)
  }
  return value
}

/**
 * 解析 Colab 子系统配置。
 *
 * 判据：所有 Colab 环境变量只在这里读取；非法值启动期抛 `ConfigError`，不悄悄回退。
 * Colab 状态一律落 deploydeck 状态根下的 `colab/`，不写系统临时目录。
 */
export function resolveColabConfig(env: NodeJS.ProcessEnv = process.env): ColabConfig {
  const stateDir = join(resolveStateDir(env), 'colab')
  const chromeProfileOverride = (env['DEPLOYDECK_COLAB_CHROME_PROFILE'] ?? '').trim()
  const chromeProfileDir =
    chromeProfileOverride.length > 0
      ? chromeProfileOverride
      : isWslEnvironment(env)
        ? DEFAULT_COLAB_WINDOWS_PROFILE_DIR
        : join(stateDir, 'chrome-profile')
  return {
    cdpPort: resolveColabPort(env),
    chromeProfileDir,
    proxyUrl: resolveColabProxyUrl(env),
    cliBin: resolveColabCliBin(env),
    colabUrl: resolveColabUrl(env),
    stateDir,
    tunnelStateDir: join(stateDir, 'tunnels'),
    cliTimeoutMs: resolveColabCliTimeoutMs(env),
  }
}
