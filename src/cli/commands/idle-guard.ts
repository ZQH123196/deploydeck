import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { loadProfiles } from '../../config/loader.js'
import { loadProjects } from '../../config/project-loader.js'
import { resolveProfilesDir, resolveProjectsDir } from '../../config/paths.js'
import type { Project } from '../../domain/project.js'
import { ConfigError } from '../../errors.js'
import {
  runIdleShutdownRound,
  resolveProjectInstanceScopes,
  type IdleShutdownRoundReport,
  type InstanceIdleOutcome,
  type ProjectInstanceOwner,
} from '../../guard/idle-shutdown.js'
import { emitProgress, emitResult, type CommandContext } from './shared.js'

/**
 * `idle-guard`：有卡机闲置停机。
 *
 * 判据：
 * - **只看归属明确的实例**。归属链：控制台实例名 → 部署配置的 `instanceNamePattern`
 *   → 配置的项目 → 项目的 `idleShutdown`。链上任何一环缺失，这台实例就不归这里管：
 *   不连 SSH、不读 pm2、不停机。要防的就是误伤别人的机器。
 * - 不靠计划推算归属。计划会过期、会关闭，实例还能继续开着；漏掉就是白烧钱。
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

  const loadedProfiles = await loadProfiles(resolveProfilesDir(context.deps.configDir))
  for (const issue of loadedProfiles.issues) {
    context.deps.logger.warn('idle-guard.profile-invalid', {
      file: issue.file,
      problems: issue.problems,
    })
  }

  const logDir = await context.deps.commandEvidenceDir(IDLE_GUARD_EVIDENCE_DIRECTORY, 'rounds')
  let round = 0
  for (;;) {
    round += 1
    const report = await runOneRound(context, watchedProjects, loadedProfiles.profiles, logDir)
    if (options.once) {
      emitResult(context, report, formatRoundLines(report))
      return
    }
    emitProgress(context, formatRoundLines(report).join('\n'))
    context.deps.logger.info('idle-guard.round', {
      round,
      scopedInstanceCount: report.instances.length,
      poweredOffInstanceIds: report.poweredOffInstanceIds,
    })
    await delay(options.intervalMinutes * 60_000)
  }
}

async function runOneRound(
  context: CommandContext,
  watchedProjects: readonly Project[],
  profiles: readonly ProjectInstanceOwner[],
  logDir: string,
): Promise<IdleShutdownRoundReport> {
  return await context.deps.withProvider(logDir, async (provider) => {
    // 归属要看实例名，所以先列一次实例。本轮判定复用同一份快照。
    const instances = await provider.listInstances()
    const scopes = resolveProjectInstanceScopes(instances, profiles, watchedProjects)
    return await runIdleShutdownRound(
      {
        listInstances: async () => instances,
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
      `巡检 ${report.startedAt}：没有归属实例（没有实例名匹配声明 idleShutdown 的部署配置），本轮没有动作`,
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
