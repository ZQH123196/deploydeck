import { execFile } from 'node:child_process'
import { readProcessEnv } from '../config/paths.js'
import { ColabCliUnavailableError, ColabLoginRequiredError } from '../errors.js'

/**
 * 官方 google-colab-cli 适配层。
 *
 * 只调用 `colab usage`、`colab sessions`、`colab stop --session <endpoint>`，
 * 不调用任何非官方接口。进程执行器可注入：测试用桩，生产用 `execFile`。
 */

export interface ColabUsage {
  /** 当前 Compute Units 余额。 */
  readonly balanceCu: number
  /** 当前费率，CU/hr。 */
  readonly usageRatePerHr: number
  /** 后端活跃 assignment 数。 */
  readonly activeAssignments: number
}

export interface ColabSession {
  /** 本地会话名；服务端孤儿会话为 `?`。 */
  readonly name: string
  /** 会话 endpoint；`colab stop --session <endpoint>` 与 SSH 桥接都用它。 */
  readonly endpoint: string
  /** 后端实际分配的加速器，例如 A100 / L4 / T4 / CPU。 */
  readonly hardware: string
  /** 机器形态，例如 HIGH_RAM。 */
  readonly shape: string
  /** 运行时变体，例如 GPU / CPU / TPU。 */
  readonly variant: string
  /** 可选状态，例如 IDLE / BUSY (...). */
  readonly status: string | null
}

export interface ColabCommandRequest {
  readonly command: string
  readonly args: readonly string[]
  readonly env: Record<string, string>
  readonly timeoutMs: number
}

export interface ColabCommandResult {
  readonly exitCode: number | null
  readonly stdout: string
  readonly stderr: string
  readonly timedOut: boolean
  /** 启动进程失败时的系统错误码（例如 ENOENT）。 */
  readonly errorCode?: string
}

export type ColabProcessExecutor = (
  request: ColabCommandRequest,
) => Promise<ColabCommandResult>

export interface ColabCliOptions {
  readonly cliBin: string
  readonly proxyUrl: string
  readonly timeoutMs: number
  /** 测试注入命令执行器；缺省用 `execFile`。 */
  readonly execute?: ColabProcessExecutor
  /** 测试注入基础环境；缺省读取当前进程环境。 */
  readonly baseEnv?: NodeJS.ProcessEnv
}

export interface ColabCliPort {
  getUsage(): Promise<ColabUsage>
  listSessions(): Promise<readonly ColabSession[]>
  stopSession(endpoint: string): Promise<void>
}

const NO_PROXY_VALUE = 'localhost,127.0.0.1,::1'
const MAX_BUFFER_BYTES = 1024 * 1024

/** 构造官方 CLI 子进程环境：继承当前环境并强制注入本机代理与 no_proxy。 */
export function buildColabCliEnv(
  proxyUrl: string,
  baseEnv: NodeJS.ProcessEnv = readProcessEnv(),
): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value !== undefined) {
      env[key] = value
    }
  }
  env['http_proxy'] = proxyUrl
  env['https_proxy'] = proxyUrl
  env['HTTP_PROXY'] = proxyUrl
  env['HTTPS_PROXY'] = proxyUrl
  env['no_proxy'] = NO_PROXY_VALUE
  env['NO_PROXY'] = NO_PROXY_VALUE
  return env
}

function defaultExecutor(request: ColabCommandRequest): Promise<ColabCommandResult> {
  return new Promise<ColabCommandResult>((resolve) => {
    execFile(
      request.command,
      [...request.args],
      {
        env: request.env,
        timeout: request.timeoutMs,
        maxBuffer: MAX_BUFFER_BYTES,
        encoding: 'utf8',
      },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve({
            exitCode: 0,
            stdout: String(stdout ?? ''),
            stderr: String(stderr ?? ''),
            timedOut: false,
          })
          return
        }
        const candidate = error as Error & {
          readonly code?: unknown
          readonly killed?: boolean
          readonly signal?: string | null
        }
        const timedOut =
          candidate.killed === true ||
          candidate.code === 'ETIMEDOUT' ||
          candidate.signal === 'SIGTERM' ||
          candidate.signal === 'SIGKILL'
        const exitCode =
          typeof candidate.code === 'number' ? candidate.code : null
        const errorCode = typeof candidate.code === 'string' ? candidate.code : undefined
        resolve({
          exitCode: timedOut ? null : exitCode,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
          timedOut,
          ...(errorCode === undefined ? {} : { errorCode }),
        })
      },
    )
  })
}

function parseNumberField(text: string, pattern: RegExp, label: string): number {
  const match = pattern.exec(text)
  if (match === null) {
    throw new ColabCliUnavailableError(
      `官方 colab-cli 输出缺少${label}：${JSON.stringify(text)}`,
    )
  }
  const value = Number(match[1])
  if (!Number.isFinite(value) || value < 0) {
    throw new ColabCliUnavailableError(
      `官方 colab-cli 输出的${label}不是非负数字：${JSON.stringify(match[1])}`,
    )
  }
  return value
}

/** 解析 `colab usage` 输出。形状不符即抛错，不返回猜测值。 */
export function parseColabUsage(stdout: string): ColabUsage {
  const text = stdout.trim()
  if (text.length === 0) {
    throw new ColabCliUnavailableError('官方 colab-cli 的 usage 输出为空。')
  }
  return {
    balanceCu: parseNumberField(text, /Current balance:\s*([0-9]+(?:\.[0-9]+)?)\s+compute units/i, '余额'),
    usageRatePerHr: parseNumberField(text, /Usage rate:\s*([0-9]+(?:\.[0-9]+)?)\s*\/hr/i, '费率'),
    activeAssignments: Math.trunc(
      parseNumberField(text, /Active assignments:\s*(\d+)/i, '活跃分配数'),
    ),
  }
}

const SESSION_LINE_PATTERN =
  /^\[([^\]]+)\]\s+(\S+)\s+\|\s+Hardware:\s*([^|]+?)\s+\|\s+Shape:\s*([^|]+?)\s+\|\s+Variant:\s*([^|]+?)(?:\s+\|\s+Status:\s*(.*))?$/

/** 解析 `colab sessions` 输出。无活跃会话返回空数组。 */
export function parseColabSessions(stdout: string): readonly ColabSession[] {
  const text = stdout.trim()
  if (text.length === 0) {
    throw new ColabCliUnavailableError('官方 colab-cli 的 sessions 输出为空。')
  }
  if (/No active sessions/i.test(text)) {
    return []
  }
  const sessions: ColabSession[] = []
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim()
    if (line.length === 0) {
      continue
    }
    const match = SESSION_LINE_PATTERN.exec(line)
    if (match === null) {
      // 官方 CLI 会在 stdout 混入提示行（例如 `[colab] Pruned ... stale local session(s).`）。
      if (line.startsWith('[colab] ')) {
        continue
      }
      throw new ColabCliUnavailableError(
        `无法解析官方 colab-cli 的会话行：${JSON.stringify(line)}`,
      )
    }
    const name = match[1] ?? ''
    const endpoint = match[2] ?? ''
    const hardware = (match[3] ?? '').trim()
    const shape = (match[4] ?? '').trim()
    const variant = (match[5] ?? '').trim()
    const status = match[6] === undefined ? null : match[6].trim()
    if (endpoint.length === 0 || hardware.length === 0) {
      throw new ColabCliUnavailableError(
        `官方 colab-cli 的会话行缺少 endpoint 或硬件：${JSON.stringify(line)}`,
      )
    }
    sessions.push({ name, endpoint, hardware, shape, variant, status })
  }
  return sessions
}

const LOGIN_FAILURE_PATTERN =
  /(401|403|unauthori[sz]ed|unauthenticated|not authenticated|authentication|invalid_grant|oauth|login required|请先登录|未登录)/i

function isLoginFailure(result: ColabCommandResult): boolean {
  const combined = `${result.stderr}\n${result.stdout}`
  return LOGIN_FAILURE_PATTERN.test(combined)
}

function describeFailure(operation: string, result: ColabCommandResult): string {
  const details = result.stderr.trim() || result.stdout.trim()
  return `官方 colab-cli ${operation} 失败（退出码 ${String(result.exitCode)}）` +
    `${details.length > 0 ? `：${details}` : '。'}`
}

export function createColabCli(options: ColabCliOptions): ColabCliPort {
  if (options.cliBin.trim().length === 0) {
    throw new ColabCliUnavailableError('Colab CLI 可执行路径不能为空。')
  }
  if (!Number.isInteger(options.timeoutMs) || options.timeoutMs <= 0) {
    throw new ColabCliUnavailableError(
      `Colab CLI 超时必须是正整数，当前值：${String(options.timeoutMs)}。`,
    )
  }
  const execute = options.execute ?? defaultExecutor
  const baseEnv = options.baseEnv ?? readProcessEnv()

  async function run(args: readonly string[], operation: string): Promise<ColabCommandResult> {
    let result: ColabCommandResult
    try {
      result = await execute({
        command: options.cliBin,
        args,
        env: buildColabCliEnv(options.proxyUrl, baseEnv),
        timeoutMs: options.timeoutMs,
      })
    } catch (error: unknown) {
      throw new ColabCliUnavailableError(
        `无法启动官方 colab-cli（${operation}）：${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      )
    }
    if (result.errorCode === 'ENOENT') {
      throw new ColabCliUnavailableError(
        `找不到官方 colab-cli 可执行文件：${options.cliBin}。请安装 google-colab-cli 或设置 DEPLOYDECK_COLAB_CLI_BIN。`,
      )
    }
    if (result.errorCode !== undefined && result.exitCode === null && !result.timedOut) {
      throw new ColabCliUnavailableError(
        `无法启动官方 colab-cli（${operation}）：${result.errorCode}`,
      )
    }
    if (result.timedOut) {
      throw new ColabCliUnavailableError(
        `官方 colab-cli ${operation} 在 ${String(options.timeoutMs)}ms 内未返回，已终止。`,
      )
    }
    if (result.exitCode !== 0) {
      if (isLoginFailure(result)) {
        throw new ColabLoginRequiredError(
          `官方 colab-cli ${operation} 提示未登录 Google 账号：${result.stderr.trim() || result.stdout.trim()}`,
        )
      }
      // stop 的目标已被其他路径释放时视为幂等成功：会话确实不在了。
      if (args[0] === 'stop' && /not found/i.test(`${result.stderr}\n${result.stdout}`)) {
        return result
      }
      throw new ColabCliUnavailableError(describeFailure(operation, result))
    }
    return result
  }

  return {
    async getUsage(): Promise<ColabUsage> {
      const result = await run(['usage'], 'usage')
      return parseColabUsage(result.stdout)
    },

    async listSessions(): Promise<readonly ColabSession[]> {
      const result = await run(['sessions'], 'sessions')
      return parseColabSessions(result.stdout)
    },

    async stopSession(endpoint: string): Promise<void> {
      if (endpoint.trim().length === 0) {
        throw new ColabCliUnavailableError('stopSession 需要非空 endpoint。')
      }
      await run(['stop', '--session', endpoint], 'stop')
    },
  }
}
