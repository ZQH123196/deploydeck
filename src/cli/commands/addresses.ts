import { join } from 'node:path'
import type { InstanceStatusProbe } from '../../console/instance-list.js'
import { AddressesUnavailableError, ConfigError, InstanceNotRunningError } from '../../errors.js'
import type { SshExecResult } from '../../ssh/ports.js'
import type { ShellSession } from '../dependencies.js'
import { emitResult, type CommandContext } from './shared.js'
import { loginShellCommand } from './shell.js'

/**
 * `addresses`：读一台运行中实例的平台入口地址。
 *
 * 用途：AutoDL 每次克隆都给出新的公网域名，调用方（本项目是 trans_app 的部署预设）
 * 必须按当次实例取地址，不能把上一次的域名写死。
 *
 * 判据：
 * - 只读。不建计划、不读单价、不改实例状态、不写账本、不开 PTY。
 * - 只连运行中的实例。已关机即抛 `InstanceNotRunningError`（退出码 1），
 *   与 `shell` / `probe` 同一条判据：实例没开不是地址问题。
 * - 地址来自实例自身环境，不来自控制台页面：平台把 `AutoDLService<端口>URL` 注入容器环境，
 *   该值与本机能否打开控制台无关。
 * - 读不到任何地址即抛 `AddressesUnavailableError`（退出码 1），
 *   不返回空列表：空列表会让「读失败」与「该实例没有映射端口」同形。
 * - 证据目录是 `<stateDir>/addresses/<instanceId>/`，与 `probe` / `power` 一致。
 */

/** 证据目录名。不带 run 的命令一律 `<stateDir>/<命令名>/<instanceId>`。 */
export const ADDRESSES_EVIDENCE_DIRECTORY = 'addresses'

/** 完整输出的落盘文件名。 */
export const ADDRESSES_LOG_FILE = 'addresses.log'

/**
 * 读地址的超时，秒。
 *
 * 判据：这是一条读环境变量的命令，必须在几秒内返回。超时说明实例的 shell 有问题，
 * 不是地址读得慢。
 */
export const ADDRESSES_TIMEOUT_SECONDS = 30

/** 数据面通道的终端类型。`exec` 不分配 PTY，只为满足会话入口的入参。 */
export const ADDRESSES_TERM = 'xterm-256color'

/**
 * 在实例上执行的读命令。
 *
 * 判据：读两处来源再合并。`printenv` 覆盖交互 shell 里的环境；
 * `/proc/1/environ` 覆盖容器启动时注入的环境。平台注入的变量可能只出现在其中一处。
 * `sort -u` 去重；grep 只留地址类变量，不把面板 token 之类的敏感值带回来。
 */
export const ADDRESSES_READ_COMMAND =
  "{ printenv; tr '\\0' '\\n' < /proc/1/environ 2>/dev/null; } | grep -E '^AutoDL[A-Za-z0-9_]*(URL|UUID|Region)=' | sort -u"

/** 地址类环境变量的名字形状。 */
export const ADDRESS_VARIABLE_PATTERN = /^AutoDL[A-Za-z0-9_]*(URL|UUID|Region)$/

/** 只有这几种名字参与地址解析。其它变量值可能为空，一律跳过。 */
const NUMBERED_SERVICE_URL_PATTERN = /^AutoDLService(\d+)URL$/

/**
 * 不带端口号的通用地址变量。
 *
 * 判据：平台把自定义服务 1 的地址同时写成 `AutoDLService6006URL` 与 `AutoDLServiceURL`。
 * 两者都在时以带端口号的为准；只有通用变量时按 6006 记，与平台映射一致。
 */
const GENERIC_SERVICE_URL_VARIABLE = 'AutoDLServiceURL'
const GENERIC_SERVICE_URL_PORT = 6006

export interface AddressesCommandOptions {
  /** 目标实例 ID。 */
  readonly instanceId: string
}

/** 一条入口地址。端口取自变量名，不猜。 */
export interface ServiceAddress {
  /** 平台映射到公网的容器端口。 */
  readonly port: number
  /** 形如 `https://<域名>:8443`。 */
  readonly url: string
  /** 出处变量名。出问题时人靠它回到实例上核对。 */
  readonly variable: string
}

/** `addresses --json` 的输出形状。 */
export interface AddressesCommandResult {
  readonly instanceId: string
  /** 按端口升序。至少一条，否则本命令抛错。 */
  readonly services: readonly ServiceAddress[]
  /** 容器 UUID。实例上读不到时为 null。 */
  readonly containerUuid: string | null
  /** 平台区域标识。实例上读不到时为 null。 */
  readonly region: string | null
}

/** `addresses` 用到的数据面出口。命令只依赖这一小片，不依赖整条终端通道。 */
export interface AddressesSession {
  readonly exec: ShellSession['exec']
  readonly readInstanceStatus: ShellSession['readInstanceStatus']
  readonly close: ShellSession['close']
}

/**
 * 从 `KEY=VALUE` 行里收集地址类变量。
 *
 * 判据：只收名字与值都合法的行。值必须是非空字符串；
 * 空值代表平台没有给该端口配映射，属于「没有地址」，不是「地址为空」。
 * 纯函数，不读环境、不发请求。
 */
export function parseAddressVariables(raw: string): Map<string, string> {
  const variables = new Map<string, string>()
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (trimmed.length === 0) {
      continue
    }
    const separatorAt = trimmed.indexOf('=')
    if (separatorAt <= 0) {
      continue
    }
    const name = trimmed.slice(0, separatorAt)
    const value = trimmed.slice(separatorAt + 1).trim()
    if (!ADDRESS_VARIABLE_PATTERN.test(name) || value.length === 0) {
      continue
    }
    variables.set(name, value)
  }
  return variables
}

/**
 * 把变量表收成入口地址清单，按端口升序。
 *
 * 判据：
 * - 带端口号的变量优先。通用变量只在没有对应端口号的变量时补 6006。
 * - 地址必须是 http 或 https 的合法 URL。平台给的值不是 URL 就当场报错，
 *   不把坏值交给下游去拼请求。
 * - 没有任何地址即抛 `AddressesUnavailableError`，不返回空数组。
 */
export function collectServiceAddresses(variables: ReadonlyMap<string, string>): ServiceAddress[] {
  const numbered = new Map<number, ServiceAddress>()
  let generic: ServiceAddress | null = null
  for (const [variable, value] of variables) {
    const numberedMatch = NUMBERED_SERVICE_URL_PATTERN.exec(variable)
    if (numberedMatch !== null) {
      const port = Number(numberedMatch[1])
      numbered.set(port, { port, url: requireHttpUrl(variable, value), variable })
      continue
    }
    if (variable === GENERIC_SERVICE_URL_VARIABLE) {
      generic = {
        port: GENERIC_SERVICE_URL_PORT,
        url: requireHttpUrl(variable, value),
        variable,
      }
    }
  }
  if (generic !== null && !numbered.has(generic.port)) {
    numbered.set(generic.port, generic)
  }
  const services = [...numbered.values()].sort((left, right) => left.port - right.port)
  if (services.length === 0) {
    throw new AddressesUnavailableError(
      '实例的环境里没有任何 AutoDL 服务地址变量（AutoDLService<端口>URL 或 AutoDLServiceURL）。' +
        '可能原因：实例还没起完，或它不是 AutoDL 实例。' +
        '本命令的产物就是地址，没有地址时不返回空列表。',
    )
  }
  return services
}

/** 值是合法 http(s) URL 才返回它。非法值当场抛错，不猜、不补协议。 */
function requireHttpUrl(variable: string, value: string): string {
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch (error: unknown) {
    throw new AddressesUnavailableError(
      `环境变量 ${variable} 的值不是合法 URL：${value}。地址由平台给出，本命令不改写它。`,
      { cause: error },
    )
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new AddressesUnavailableError(
      `环境变量 ${variable} 的值不是 http 或 https 地址：${value}。`,
    )
  }
  return value
}

/**
 * `addresses` 命令实现。
 *
 * 会话入口复用 `deps.openShell`：与 `shell -- <命令>` 是同一条控制台会话、
 * 同一套凭据与主机密钥校验。
 */
export async function runAddressesCommand(
  context: CommandContext,
  options: AddressesCommandOptions,
): Promise<void> {
  if (options.instanceId.trim().length === 0) {
    throw new ConfigError('instanceId 不能为空。')
  }
  const logDir = await context.deps.commandEvidenceDir(
    ADDRESSES_EVIDENCE_DIRECTORY,
    options.instanceId,
  )
  const session = await context.deps.openShell({
    logDir,
    term: ADDRESSES_TERM,
    instanceId: options.instanceId,
  })
  let result: AddressesCommandResult
  try {
    const status = await session.readInstanceStatus(options.instanceId)
    requireRunningInstance(status)
    result = await readAddresses({
      session,
      instanceId: options.instanceId,
      logDir,
    })
  } finally {
    await session.close()
  }

  context.deps.logger.info('addresses.read', {
    instanceId: options.instanceId,
    ports: result.services.map((service) => service.port),
    logDir,
  })
  emitResult(context, result, formatHumanReadable(result))
}

/**
 * 执行一次读命令并收成结果。
 *
 * 判据：退出码 0 且输出里有地址才算成功。超时、没有退出码、非 0 一律
 * `AddressesUnavailableError`，原始错误经 `cause` 保留。
 */
async function readAddresses(input: {
  readonly session: AddressesSession
  readonly instanceId: string
  readonly logDir: string
}): Promise<AddressesCommandResult> {
  let execResult: SshExecResult
  try {
    execResult = await input.session.exec(input.instanceId, loginShellCommand(ADDRESSES_READ_COMMAND), {
      timeoutSeconds: ADDRESSES_TIMEOUT_SECONDS,
      logPath: join(input.logDir, ADDRESSES_LOG_FILE),
    })
  } catch (error: unknown) {
    throw new AddressesUnavailableError(
      `读地址失败：连不上实例 ${input.instanceId}，或 SSH 会话没有建立。` +
        `证据目录：${input.logDir}。`,
      { cause: error },
    )
  }
  if (execResult.timedOut) {
    throw new AddressesUnavailableError(
      `读地址超时：命令在 ${String(ADDRESSES_TIMEOUT_SECONDS)} 秒内没有返回。` +
        `实例 ${input.instanceId} 的 shell 可能有问题。证据目录：${input.logDir}。`,
    )
  }
  if (execResult.exitCode === null) {
    throw new AddressesUnavailableError(
      `读地址没有拿到退出码：会话在命令返回前断开。` +
        `实例 ${input.instanceId} 的地址未知。证据目录：${input.logDir}。`,
    )
  }
  if (execResult.exitCode !== 0) {
    throw new AddressesUnavailableError(
      `读地址命令退出码 ${String(execResult.exitCode)}，期望 0。` +
        `实例 ${input.instanceId} 的 shell 不能正常执行命令。证据目录：${input.logDir}。`,
    )
  }
  const variables = parseAddressVariables(execResult.stdoutTail)
  return {
    instanceId: input.instanceId,
    services: collectServiceAddresses(variables),
    containerUuid: variables.get('AutoDLContainerUUID') ?? null,
    region: variables.get('AutoDLRegion') ?? null,
  }
}

/**
 * 实例状态判据：只连运行中的实例。
 *
 * 判据与 `shell` / `probe` 相同：已关机即抛 `InstanceNotRunningError`（退出码 1），
 * 不表现成 SSH 连接失败。
 */
function requireRunningInstance(status: InstanceStatusProbe): void {
  if (status.status !== 'running') {
    throw new InstanceNotRunningError(status.instanceId, status.statusRaw)
  }
}

/** 人读输出：一行一台端口。JSON 模式不走这里。 */
export function formatHumanReadable(result: AddressesCommandResult): readonly string[] {
  const lines = [`实例 ${result.instanceId} 的入口地址：`]
  for (const service of result.services) {
    lines.push(`${String(service.port)}  ${service.url}`)
  }
  if (result.region !== null) {
    lines.push(`区域：${result.region}`)
  }
  if (result.containerUuid !== null) {
    lines.push(`容器：${result.containerUuid}`)
  }
  return lines
}
