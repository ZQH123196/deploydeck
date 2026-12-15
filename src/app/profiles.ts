import type { CliDependencies } from '../cli/dependencies.js'
import type { Profile } from '../domain/profile.js'

/** 列出部署配置。只读配置目录，不碰状态目录、不连控制台。 */
export async function listProfiles(deps: CliDependencies): Promise<{
  readonly profiles: readonly Profile[]
}> {
  const profiles = await deps.loadProfiles()
  return { profiles }
}
