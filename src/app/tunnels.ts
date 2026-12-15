import type { CliDependencies } from '../cli/dependencies.js'
import { ConfigError } from '../errors.js'
import type { ForwardedPort } from '../ssh/ssh-channel.js'

export const TUNNEL_EVIDENCE_DIRECTORY = 'tunnel'
export const TUNNEL_LISTEN_HOST = '127.0.0.1'
export const TUNNEL_REMOTE_HOST = '127.0.0.1'

export interface TunnelPorts {
  readonly localPort: number
  readonly remotePort: number
}

/** 解析一个端口号：纯十进制 1-65535，不纠正不猜。 */
export function parsePort(raw: string, optionName: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new ConfigError(`${optionName} 必须是十进制整数端口号，当前值：${JSON.stringify(raw)}。`)
  }
  const port = Number(raw)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ConfigError(`${optionName} 必须在 1–65535 之间，当前值：${JSON.stringify(raw)}。`)
  }
  return port
}

export function parseTunnelPorts(spec: string): TunnelPorts {
  const parts = spec.split(':')
  if (parts.length !== 2) {
    throw new ConfigError(`端口转发参数必须是 <本地端口>:<远端端口>，当前值：${JSON.stringify(spec)}。`)
  }
  return {
    localPort: parsePort(parts[0] ?? '', '本地端口'),
    remotePort: parsePort(parts[1] ?? '', '远端端口'),
  }
}

export function assertTunnelPort(port: number, optionName: string): number {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ConfigError(`${optionName} 必须在 1–65535 之间，当前值：${String(port)}。`)
  }
  return port
}

export interface OpenTunnelInput {
  readonly instanceId: string
  readonly localPort: number
  readonly remotePort: number
  readonly signal: AbortSignal
}

/**
 * 打开服务端管理的本地端口转发（共享用例）。
 *
 * 本地监听与远端目标恒为回环地址，只从合法实例取凭据，经既有 openForward/known-hosts 校验。
 */
export async function openTunnelForward(
  deps: CliDependencies,
  input: OpenTunnelInput,
): Promise<ForwardedPort> {
  if (input.instanceId.trim().length === 0) {
    throw new ConfigError('instanceId 不能为空。')
  }
  const localPort = assertTunnelPort(input.localPort, 'localPort')
  const remotePort = assertTunnelPort(input.remotePort, 'remotePort')
  const logDir = await deps.commandEvidenceDir(
    TUNNEL_EVIDENCE_DIRECTORY,
    input.instanceId,
  )
  const forwarding = await deps.openForward({
    instanceId: input.instanceId,
    localPort,
    remotePort,
    listenHost: TUNNEL_LISTEN_HOST,
    remoteHost: TUNNEL_REMOTE_HOST,
    logDir,
    signal: input.signal,
  })
  deps.logger.info('tunnel.open', {
    instanceId: input.instanceId,
    localPort,
    remotePort,
  })
  return forwarding
}
