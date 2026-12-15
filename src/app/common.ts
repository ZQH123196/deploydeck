import type { Profile } from '../domain/profile.js'
import { ConfigError } from '../errors.js'

/** 按 id 取部署配置。找不到即抛错并列出可用 id，不猜。 */
export function requireProfile(profiles: readonly Profile[], profileId: string): Profile {
  const profile = profiles.find((candidate) => candidate.id === profileId)
  if (profile !== undefined) {
    return profile
  }
  const available = profiles.map((candidate) => candidate.id).join('、')
  throw new ConfigError(
    `部署配置不存在：${profileId}。` +
      (available.length > 0 ? `现有配置：${available}。` : '配置目录里没有任何部署配置。'),
  )
}
