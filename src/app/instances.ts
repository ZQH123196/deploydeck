import { join } from 'node:path'
import type { CliDependencies, ShellSession } from '../cli/dependencies.js'
import type { ConsoleInstanceSnapshot } from '../domain/instance.js'
import type { Profile } from '../domain/profile.js'
import type { PowerOnMode } from '../console/ports.js'
import {
  AddressesUnavailableError,
  ConfigError,
  InstanceFormMismatchError,
  PowerOffFailedError,
  PowerOnFailedError,
  ProbeFailedError,
} from '../errors.js'
import { PROBE_COMMAND, PROBE_TIMEOUT_SECONDS } from '../engine/steps.js'
import type { Provider } from '../providers/provider.js'
import type { SshExecResult } from '../ssh/ports.js'
import type { Clock } from '../util/clock.js'
import { createAppStores } from './stores.js'
import { requireProfile } from './common.js'
import {
  DEFAULT_COMMAND_TERM,
  execNonInteractiveCommand,
  requireRunningInstance,
  SHELL_COMMAND_OUTPUT_FILE,
  SHELL_COMMAND_TIMEOUT_SECONDS,
  SHELL_EVIDENCE_DIRECTORY,
  loginShellCommand,
} from './command.js'

/* ------------------------------------------------------------------ */
/* Power                                                               */
/* ------------------------------------------------------------------ */

export const POWER_EVIDENCE_DIRECTORY = 'power'
export type PowerAction = 'on' | 'off'

export interface PowerCommandOptions {
  readonly instanceId: string
  readonly action: PowerAction
  readonly profileId: string | null
  readonly modeOverride: PowerOnMode | null
}

export interface PowerCommandResult {
  readonly instanceId: string
  readonly action: PowerAction
  readonly powerOnMode: PowerOnMode
  readonly status: ConsoleInstanceSnapshot['status']
  readonly statusRaw: string
}

export function resolvePowerOnModeOverride(options: {
  readonly gpu?: boolean
  readonly noGpu?: boolean
}): PowerOnMode | null {
  const wantsGpu = options.gpu === true
  const wantsNoGpu = options.noGpu === true
  if (wantsGpu && wantsNoGpu) {
    throw new ConfigError('--gpu 与 --no-gpu 不能同时给：开机形态只能有一个目标。')
  }
  if (wantsGpu) {
    return 'gpu'
  }
  if (wantsNoGpu) {
    return 'no-gpu'
  }
  return null
}

export function matchesTargetPowerOnMode(
  targetMode: PowerOnMode,
  observedNoGpuMode: boolean | null,
): boolean {
  if (observedNoGpuMode === null) {
    return false
  }
  return observedNoGpuMode === (targetMode === 'no-gpu')
}

async function resolveTargetMode(
  deps: CliDependencies,
  options: PowerCommandOptions,
): Promise<PowerOnMode> {
  if (options.modeOverride !== null) {
    return options.modeOverride
  }
  const profiles = await deps.loadProfiles()
  if (options.profileId !== null) {
    return requireProfile(profiles, options.profileId).powerOnMode
  }
  const stores = createAppStores(deps)
  const plans = await stores.planStore.listAll()
  const plan = plans.find((candidate) => candidate.instanceId === options.instanceId)
  if (plan === undefined) {
    throw new ConfigError(
      `状态目录里没有任何计划绑定实例 ${options.instanceId}，无法确定它的开机形态。` +
        '用 --profile 指定部署配置，或用 --gpu / --no-gpu 显式指定目标形态。',
    )
  }
  return requireProfile(profiles, plan.profileId).powerOnMode
}

function assertFinalStatus(result: PowerCommandResult): void {
  if (result.action === 'off') {
    if (result.status !== 'stopped') {
      throw new PowerOffFailedError(
        result.instanceId,
        `动作返回后实例状态是「${result.statusRaw}」，不是已关机。`,
        result.statusRaw,
      )
    }
    return
  }
  if (result.status !== 'running') {
    throw new PowerOnFailedError(
      result.instanceId,
      result.powerOnMode,
      'timeout',
      `动作返回后实例状态是「${result.statusRaw}」，不是运行中。`,
      result.statusRaw,
    )
  }
}

async function readInstance(
  listInstances: Provider['listInstances'],
  instanceId: string,
): Promise<ConsoleInstanceSnapshot> {
  const snapshots = await listInstances({ refresh: true })
  const snapshot = snapshots.find((candidate) => candidate.instanceId === instanceId)
  if (snapshot === undefined) {
    throw new ConfigError(`控制台实例列表里找不到实例 ${instanceId}，无法执行开关机。`)
  }
  return snapshot
}

/** 开关机共享用例：只改电源状态，不建计划、不写账本、不销毁实例。 */
export async function powerInstance(
  deps: CliDependencies,
  options: PowerCommandOptions,
): Promise<PowerCommandResult> {
  if (options.instanceId.trim().length === 0) {
    throw new ConfigError('instanceId 不能为空。')
  }
  const targetMode = await resolveTargetMode(deps, options)
  const logDir = await deps.commandEvidenceDir(POWER_EVIDENCE_DIRECTORY, options.instanceId)
  return await deps.withProvider(logDir, async (provider) => {
    const before = await readInstance(provider.listInstances.bind(provider), options.instanceId)
    if (options.action === 'off') {
      await provider.powerOff(options.instanceId)
    } else {
      const outcome = await provider.powerOn(options.instanceId, targetMode)
      if (!outcome.ok) {
        throw new PowerOnFailedError(
          options.instanceId,
          targetMode,
          outcome.reason,
          outcome.detail,
          before.statusRaw,
        )
      }
    }
    const after = await readInstance(provider.listInstances.bind(provider), options.instanceId)
    const result: PowerCommandResult = {
      instanceId: options.instanceId,
      action: options.action,
      powerOnMode: targetMode,
      status: after.status,
      statusRaw: after.statusRaw,
    }
    assertFinalStatus(result)
    deps.logger.info('power.done', {
      instanceId: result.instanceId,
      action: result.action,
      powerOnMode: result.powerOnMode,
      status: result.status,
    })
    return result
  })
}

/* ------------------------------------------------------------------ */
/* Switch                                                              */
/* ------------------------------------------------------------------ */

export const SWITCH_EVIDENCE_DIRECTORY = 'switch'

export interface SwitchCommandOptions {
  readonly instanceId: string
  readonly targetMode: PowerOnMode
}

export interface SwitchCommandResult {
  readonly instanceId: string
  readonly targetMode: PowerOnMode
  readonly observedNoGpuMode: boolean | null
  readonly status: ConsoleInstanceSnapshot['status']
  readonly statusRaw: string
}

export interface SwitchPowerPorts {
  readonly powerOn: Provider['powerOn']
  readonly powerOff: Provider['powerOff']
  readonly listInstances: Provider['listInstances']
}

async function requireInstance(
  ports: Pick<SwitchPowerPorts, 'listInstances'>,
  instanceId: string,
): Promise<ConsoleInstanceSnapshot> {
  const snapshots = await ports.listInstances({ refresh: true })
  const snapshot = snapshots.find((candidate) => candidate.instanceId === instanceId)
  if (snapshot === undefined) {
    throw new ConfigError(
      `控制台实例列表里找不到实例 ${instanceId}。实例可能已被销毁，或被另一个命令换掉了。` +
        '本命令不创建实例，请人工确认后再操作。',
    )
  }
  return snapshot
}

/** 切换序列本身：关机 → 按目标形态开机 → 复验形态，任一步失败即停并保留实例。 */
export async function switchInstanceForm(
  ports: SwitchPowerPorts,
  options: SwitchCommandOptions,
): Promise<void> {
  const before = await requireInstance(ports, options.instanceId)
  if (before.status === 'running' && matchesTargetPowerOnMode(options.targetMode, before.noGpuMode)) {
    return
  }
  await ports.powerOff(options.instanceId)
  const stopped = await requireInstance(ports, options.instanceId)
  if (stopped.status !== 'stopped') {
    throw new PowerOffFailedError(
      options.instanceId,
      `关机后状态是「${stopped.statusRaw}」，不是已关机，切换中止。`,
      stopped.statusRaw,
    )
  }
  const outcome = await ports.powerOn(options.instanceId, options.targetMode)
  if (!outcome.ok) {
    throw new PowerOnFailedError(
      options.instanceId,
      options.targetMode,
      outcome.reason,
      outcome.detail,
      stopped.statusRaw,
    )
  }
  const after = await requireInstance(ports, options.instanceId)
  if (!matchesTargetPowerOnMode(options.targetMode, after.noGpuMode)) {
    throw new InstanceFormMismatchError({
      instanceId: options.instanceId,
      targetMode: options.targetMode,
      observedNoGpuMode: after.noGpuMode,
      statusRaw: after.statusRaw,
    })
  }
}

export async function switchInstance(
  deps: CliDependencies,
  options: SwitchCommandOptions,
): Promise<SwitchCommandResult> {
  if (options.instanceId.trim().length === 0) {
    throw new ConfigError('instanceId 不能为空。')
  }
  const logDir = await deps.commandEvidenceDir(SWITCH_EVIDENCE_DIRECTORY, options.instanceId)
  return await deps.withProvider(logDir, async (provider) => {
    const ports: SwitchPowerPorts = {
      powerOn: provider.powerOn.bind(provider),
      powerOff: provider.powerOff.bind(provider),
      listInstances: provider.listInstances.bind(provider),
    }
    await switchInstanceForm(ports, options)
    const after = await requireInstance(ports, options.instanceId)
    const result: SwitchCommandResult = {
      instanceId: after.instanceId,
      targetMode: options.targetMode,
      observedNoGpuMode: after.noGpuMode,
      status: after.status,
      statusRaw: after.statusRaw,
    }
    deps.logger.info('switch.done', {
      instanceId: result.instanceId,
      targetMode: result.targetMode,
      observedNoGpuMode: result.observedNoGpuMode,
      status: result.status,
    })
    return result
  })
}

/* ------------------------------------------------------------------ */
/* Probe                                                               */
/* ------------------------------------------------------------------ */

export const PROBE_EVIDENCE_DIRECTORY = 'probe'
export const PROBE_LOG_FILE = 'probe.log'
const PROBE_TERM = 'xterm-256color'

export interface ProbeCommandOptions {
  readonly instanceId: string
}

export interface ProbeCommandResult {
  readonly instanceId: string
  readonly reachable: true
  readonly durationMs: number
}

export interface ProbeSession {
  readonly exec: ShellSession['exec']
  readonly readInstanceStatus: ShellSession['readInstanceStatus']
  readonly close: ShellSession['close']
}

async function probeWithSession(input: {
  readonly session: ProbeSession
  readonly instanceId: string
  readonly logDir: string
  readonly clock: Clock
}): Promise<number> {
  const startedAtMillis = input.clock.now()
  let result: SshExecResult
  try {
    result = await input.session.exec(input.instanceId, PROBE_COMMAND, {
      timeoutSeconds: PROBE_TIMEOUT_SECONDS,
      logPath: join(input.logDir, PROBE_LOG_FILE),
    })
  } catch (error: unknown) {
    throw new ProbeFailedError(
      `探测失败：连不上实例 ${input.instanceId}，或 SSH 会话没有建立。` +
        `证据目录：${input.logDir}。`,
      { cause: error },
    )
  }
  const durationMs = Math.max(0, input.clock.now() - startedAtMillis)
  if (result.timedOut) {
    throw new ProbeFailedError(
      `探测超时：${PROBE_COMMAND} 在 ${String(PROBE_TIMEOUT_SECONDS)} 秒内没有返回，判定实例不可达。` +
        `实例 ${input.instanceId} 的 SSH 可能不通，也可能 shell 不能执行命令。` +
        `证据目录：${input.logDir}。`,
    )
  }
  if (result.exitCode === null) {
    throw new ProbeFailedError(
      `探测没有拿到退出码：会话在 ${PROBE_COMMAND} 返回前断开。` +
        `实例 ${input.instanceId} 是否可达未知。证据目录：${input.logDir}。`,
    )
  }
  if (result.exitCode !== 0) {
    throw new ProbeFailedError(
      `探测命令 ${PROBE_COMMAND} 退出码 ${String(result.exitCode)}，期望 0。` +
        `实例 ${input.instanceId} 的 shell 不能正常执行命令。证据目录：${input.logDir}。`,
    )
  }
  return durationMs
}

export async function probeInstance(
  deps: CliDependencies,
  options: ProbeCommandOptions,
): Promise<ProbeCommandResult> {
  if (options.instanceId.trim().length === 0) {
    throw new ProbeFailedError('instanceId 不能为空。')
  }
  const logDir = await deps.commandEvidenceDir(PROBE_EVIDENCE_DIRECTORY, options.instanceId)
  const session = await deps.openShell({
    logDir,
    term: PROBE_TERM,
    instanceId: options.instanceId,
  })
  let durationMs: number
  try {
    const status = await session.readInstanceStatus(options.instanceId)
    requireRunningInstance(status)
    durationMs = await probeWithSession({
      session,
      instanceId: options.instanceId,
      logDir,
      clock: deps.clock,
    })
  } finally {
    await session.close()
  }
  const payload: ProbeCommandResult = {
    instanceId: options.instanceId,
    reachable: true,
    durationMs,
  }
  deps.logger.info('probe.done', {
    instanceId: options.instanceId,
    command: PROBE_COMMAND,
    timeoutSeconds: PROBE_TIMEOUT_SECONDS,
    durationMs,
    logDir,
  })
  return payload
}

/* ------------------------------------------------------------------ */
/* Addresses                                                           */
/* ------------------------------------------------------------------ */

export const ADDRESSES_EVIDENCE_DIRECTORY = 'addresses'
export const ADDRESSES_LOG_FILE = 'addresses.log'
export const ADDRESSES_TIMEOUT_SECONDS = 30
export const ADDRESSES_TERM = 'xterm-256color'
export const ADDRESSES_READ_COMMAND =
  "{ printenv; tr '\\0' '\\n' < /proc/1/environ 2>/dev/null; } | grep -E '^AutoDL[A-Za-z0-9_]*(URL|UUID|Region)=' | sort -u"
export const ADDRESS_VARIABLE_PATTERN = /^AutoDL[A-Za-z0-9_]*(URL|UUID|Region)$/
const NUMBERED_SERVICE_URL_PATTERN = /^AutoDLService(\d+)URL$/
const GENERIC_SERVICE_URL_VARIABLE = 'AutoDLServiceURL'
const GENERIC_SERVICE_URL_PORT = 6006

export interface AddressesCommandOptions {
  readonly instanceId: string
}

export interface ServiceAddress {
  readonly port: number
  readonly url: string
  readonly variable: string
}

export interface AddressesCommandResult {
  readonly instanceId: string
  readonly services: readonly ServiceAddress[]
  readonly containerUuid: string | null
  readonly region: string | null
}

export interface AddressesSession {
  readonly exec: ShellSession['exec']
  readonly readInstanceStatus: ShellSession['readInstanceStatus']
  readonly close: ShellSession['close']
}

export function parseAddressVariables(raw: string): Map<string, string> {
  const variables = new Map<string, string>()
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (trimmed.length === 0) continue
    const separatorAt = trimmed.indexOf('=')
    if (separatorAt <= 0) continue
    const name = trimmed.slice(0, separatorAt)
    const value = trimmed.slice(separatorAt + 1).trim()
    if (!ADDRESS_VARIABLE_PATTERN.test(name) || value.length === 0) continue
    variables.set(name, value)
  }
  return variables
}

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

export async function addressesForInstance(
  deps: CliDependencies,
  options: AddressesCommandOptions,
): Promise<AddressesCommandResult> {
  if (options.instanceId.trim().length === 0) {
    throw new ConfigError('instanceId 不能为空。')
  }
  const logDir = await deps.commandEvidenceDir(
    ADDRESSES_EVIDENCE_DIRECTORY,
    options.instanceId,
  )
  const session = await deps.openShell({
    logDir,
    term: ADDRESSES_TERM,
    instanceId: options.instanceId,
  })
  try {
    const status = await session.readInstanceStatus(options.instanceId)
    requireRunningInstance(status)
    const result = await readAddresses({
      session,
      instanceId: options.instanceId,
      logDir,
    })
    deps.logger.info('addresses.read', {
      instanceId: options.instanceId,
      ports: result.services.map((service) => service.port),
      logDir,
    })
    return result
  } finally {
    await session.close()
  }
}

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

/* ------------------------------------------------------------------ */
/* Non-interactive instance exec                                      */
/* ------------------------------------------------------------------ */

export interface ExecInstanceOptions {
  readonly instanceId: string
  readonly command: string
  readonly timeoutSeconds?: number
}

export interface ExecInstanceResult {
  readonly instanceId: string
  readonly command: string
  readonly timeoutSeconds: number
  readonly exitCode: number | null
  readonly timedOut: boolean
  readonly stdoutTail: string
  readonly stderrTail: string
  readonly stdoutBytes: number
  readonly stderrBytes: number
  readonly durationMs: number
  readonly logPath: string
  readonly transportFailure: string | null
}

/**
 * REST 非交互命令执行用例：与 `shell -- <command>` 共用数据面、凭据与 known-hosts。
 * 远程退出码/超时原样返回结构化结果，不把非 0 包成 HTTP 错误。
 */
export async function execInstance(
  deps: CliDependencies,
  options: ExecInstanceOptions,
): Promise<ExecInstanceResult> {
  if (options.instanceId.trim().length === 0) {
    throw new ConfigError('instanceId 不能为空。')
  }
  if (options.command.trim().length === 0) {
    throw new ConfigError('command 不能为空。')
  }
  const timeoutSeconds = options.timeoutSeconds ?? SHELL_COMMAND_TIMEOUT_SECONDS
  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds <= 0 || timeoutSeconds > SHELL_COMMAND_TIMEOUT_SECONDS) {
    throw new ConfigError(
      `timeoutSeconds 必须是 1-${String(SHELL_COMMAND_TIMEOUT_SECONDS)} 的整数，当前值：${String(timeoutSeconds)}。`,
    )
  }
  const logPath = join(
    deps.stateDir,
    SHELL_EVIDENCE_DIRECTORY,
    options.instanceId,
    SHELL_COMMAND_OUTPUT_FILE,
  )
  const { result } = await execNonInteractiveCommand(deps, {
    instanceId: options.instanceId,
    command: options.command,
    timeoutSeconds,
    logPath,
    term: DEFAULT_COMMAND_TERM,
  })
  return {
    instanceId: options.instanceId,
    command: options.command,
    timeoutSeconds,
    exitCode: result.exitCode,
    timedOut: result.timedOut,
    stdoutTail: result.stdoutTail,
    stderrTail: result.stderrTail,
    stdoutBytes: result.stdoutBytes,
    stderrBytes: result.stderrBytes,
    durationMs: result.durationMs,
    logPath,
    transportFailure: result.exitCode === null && !result.timedOut ? '会话在命令返回前断开' : null,
  }
}

export type { Profile }
