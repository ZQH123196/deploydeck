import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { loadProfiles } from '../../config/loader.js'
import { loadProjects } from '../../config/project-loader.js'
import { resolveProfilesDir, resolveProjectsDir } from '../../config/paths.js'
import type { Project } from '../../domain/project.js'
import { ConfigError } from '../../errors.js'
import {
  runIdleShutdownRound,
  type IdleShutdownRoundReport,
  type InstanceIdleOutcome,
  type InstanceProjectScope,
} from '../../guard/idle-shutdown.js'
import { createCommandStores, emitProgress, emitResult, type CommandContext } from './shared.js'

/**
 * `idle-guard`：有卡机闲置停机。
 *
 * 判据：
 * - **只看归属明确的实例**。归属链：生效计划绑定实例 → 计划的部署配置 → 配置的
 *   项目 → 项目的 `idleShutdown`。链上任何一环缺失，这台实例就不归这里管：
 *   不连 SSH、不读 pm2、不停机。要防的就是误伤别人的机器。
 * - 只处理有卡运行中的实例。无卡机单价可忽略，不归这里管。
 * - 「在不在干活」只看 pm2 日志的更新时间。管哪些应用、闲置几分钟，由项目写。
 * - 证明不了就不动：读不到 pm2、读不到日志时间、实例上没有本项目应用，
 *   一律不停机，只记报告。
 * - 常驻模式没有最终结果，进度走 stderr；`--json` 只与 `--once` 一起用。
 * - 单台实例失败不影响整轮；整轮失败不退出进程（下一轮继续），与 `guard` 一致。
 */

export const IDLE_GUARD_EVIDENCE_DIRECTORY = 'idle-guard'

/** 默认巡检间隔，分钟。与 `guard` 同节奏。 */
export const DEFAULT_IDLE_GUARD_INTERVAL_MINUTES = 5

export interface IdleGuardCommandOptions {
  /** 只巡一轮就退出。 */
  readonly once: boolean
  /** 巡检间隔，分钟。 */
  readonly intervalMinutes: number
}

export async function runIdleGuardCommand(
  context: CommandContext,
  options: IdleGuardCommandOptions,
): Promise<void> {
  if (context.json && !options.once) {
    throw new ConfigError(
      'idle-guard --json 只能与 --once 一起用：常驻守护没有最终结果，stdout 不能输出 JSON。',
    )
  }
  const projectsDir = resolveProjectsDir(context.deps.configDir)
  const projects = await loadProjects(projectsDir)
  const watchedProjects = projects.filter((project) => project.idleShutdown !== undefined)
  if (watchedProjects.length === 0) {
    throw new ConfigError(
      `没有任何项目声明 idleShutdown（目录：${projectsDir}）。` +
        '闲置停机按项目生效，先给要管的应用写上 apps 与 idleMinutes。',
    )
  }

  const logDir = await context.deps.commandEvidenceDir(IDLE_GUARD_EVIDENCE_DIRECTORY, 'rounds')
  let round = 0
  for (;;) {
    round += 1
    const scopes = await resolveScopes(context, watchedProjects)
    const report = scopes.length === 0 ? emptyReport(context) : await runOneRound(context, scopes, logDir)
    if (options.once) {
      emitResult(context, report, formatRoundLines(report))
      return
    }
    emitProgress(context, formatRoundLines(report).join('\n'))
    context.deps.logger.info('idle-guard.round', {
      round,
      scopedInstanceCount: scopes.length,
      poweredOffInstanceIds: report.poweredOffInstanceIds,
    })
    await delay(options.intervalMinutes * 60_000)
  }
}

/**
 * 算本轮的归属表：生效计划 → 部署配置 → 项目。
 *
 * 只看生效计划。已关闭、已过期、停机待结算的计划绑的实例不归这里管：
 * 那些实例要么已经不在，要么正等销毁，不该由闲置判据再插手。
 * 链上缺环只跳过这台实例，不报错：配置可能正在改，不该让整轮停摆。
 */
export async function resolveScopes(
  context: CommandContext,
  watchedProjects: readonly Project[],
): Promise<readonly InstanceProjectScope[]> {
  const projectById = new Map(watchedProjects.map((project) => [project.id, project]))
  const loadedProfiles = await loadProfiles(resolveProfilesDir(context.deps.configDir))
  for (const issue of loadedProfiles.issues) {
    context.deps.logger.warn('idle-guard.profile-invalid', {
      file: issue.file,
      problems: issue.problems,
    })
  }
  const profileById = new Map(loadedProfiles.profiles.map((profile) => [profile.id, profile]))

  const stores = createCommandStores(context)
  // 只算仍有授权的计划：过期计划绑的实例不该由闲置判据再管。
  const plans = await stores.planStore.listActive(new Date(context.deps.clock.now()))

  const byInstance = new Map<string, Set<Project>>()
  for (const plan of plans) {
    if (plan.instanceId === null) continue
    const profile = profileById.get(plan.profileId)
    if (profile === undefined) continue
    const project = projectById.get(profile.project)
    if (project === undefined) continue
    const existing = byInstance.get(plan.instanceId)
    if (existing === undefined) {
      byInstance.set(plan.instanceId, new Set([project]))
    } else {
      existing.add(project)
    }
  }

  return [...byInstance.entries()].map(([instanceId, projects]) => ({
    instanceId,
    projects: [...projects],
  }))
}

async function runOneRound(
  context: CommandContext,
  scopes: readonly InstanceProjectScope[],
  logDir: string,
): Promise<IdleShutdownRoundReport> {
  return await context.deps.withProvider(logDir, async (provider) => {
    return await runIdleShutdownRound(
      {
        listInstances: async () => await provider.listInstances(),
        exec: async (instanceId, command, execOptions) => {
          await mkdir(join(logDir, instanceId), { recursive: true })
          return await provider.exec(instanceId, command, execOptions)
        },
        readTextFile: async (path) => await readFile(path, 'utf8'),
        powerOff: async (instanceId) => {
          await provider.powerOff(instanceId)
        },
        commandLogPath: (instanceId, fileName) => join(logDir, instanceId, fileName),
        clock: context.deps.clock,
        logger: context.deps.logger,
      },
      scopes,
    )
  })
}

function emptyReport(context: CommandContext): IdleShutdownRoundReport {
  return {
    startedAt: new Date(context.deps.clock.now()).toISOString(),
    instances: [],
    poweredOffInstanceIds: [],
  }
}

function describeOutcome(outcome: InstanceIdleOutcome): string {
  switch (outcome.kind) {
    case 'skipped-not-gpu-running':
      return `跳过：不是有卡运行中（${outcome.status}${outcome.noGpuMode === true ? '，无卡模式' : ''}）`
    case 'skipped-no-project-app':
      return `跳过：pm2 里没有本项目应用（${outcome.pm2Apps.join(', ') || '空'}）`
    case 'skipped-unreadable':
      return `跳过：读不到事实（${outcome.reason}）`
    case 'kept':
      return `保留：${outcome.verdicts
        .map(
          (verdict) =>
            `${verdict.projectId} 闲置 ${String(verdict.idleForMinutes ?? -1)}/${String(verdict.idleMinutes)} 分钟`,
        )
        .join('；')}`
    case 'powered-off':
      return `已关机：${outcome.verdicts
        .map(
          (verdict) =>
            `${verdict.projectId} 闲置 ${String(verdict.idleForMinutes ?? -1)} 分钟（上限 ${String(verdict.idleMinutes)}）`,
        )
        .join('；')}`
    case 'power-off-failed':
      return `关机失败：${outcome.reason}`
  }
}

function formatRoundLines(report: IdleShutdownRoundReport): readonly string[] {
  if (report.instances.length === 0) {
    return [
      `巡检 ${report.startedAt}：没有归属实例（生效计划绑定的实例都不带 idleShutdown 项目），本轮没有动作`,
    ]
  }
  const lines = [`巡检 ${report.startedAt}：${String(report.instances.length)} 台归属实例`]
  for (const instance of report.instances) {
    lines.push(`  ${instance.instanceId}（${instance.name || '无名'}）${describeOutcome(instance.outcome)}`)
  }
  lines.push(
    report.poweredOffInstanceIds.length === 0
      ? '  本轮没有关机'
      : `  本轮关机：${report.poweredOffInstanceIds.join(', ')}`,
  )
  return lines
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
