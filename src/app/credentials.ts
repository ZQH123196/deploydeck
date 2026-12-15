import type { AppDependencies } from '../app/dependencies.js'
import { ConfigError } from '../errors.js'
import type { SshCredentials } from '../ssh/ports.js'

export const CREDS_EVIDENCE_DIRECTORY = 'creds'

/**
 * 读取实例 SSH 凭据（共享用例）。
 *
 * 只经既有 `openCredentials` -> `readSshCredentials` 路径取明文；密码只在返回值里，
 * 日志只记 instanceId/host/port，绝不写 password/username；调用方负责不落盘、不进页面。
 */
export async function readInstanceCredentials(
  deps: AppDependencies,
  options: { readonly instanceId: string },
): Promise<SshCredentials> {
  if (options.instanceId.trim().length === 0) {
    throw new ConfigError('instanceId 不能为空。')
  }
  const logDir = await deps.commandEvidenceDir(CREDS_EVIDENCE_DIRECTORY, options.instanceId)
  const port = await deps.openCredentials({ logDir })
  try {
    const credentials = await port.readCredentials(options.instanceId)
    deps.logger.info('creds.read', {
      instanceId: options.instanceId,
      host: credentials.host,
      port: credentials.port,
    })
    return credentials
  } finally {
    await port.close()
  }
}
