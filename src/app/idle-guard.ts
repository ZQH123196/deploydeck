import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { loadProfiles } from '../config/loader.js'
import { loadProjects } from '../config/project-loader.js'
import { resolveProfilesDir, resolveProjectsDir } from '../config/paths.js'
import type { Project } from '../domain/project.js'
import { ConfigError, StateFileInvalidError, StateFileMissingError } from '../errors.js'
import {
  runIdleShutdownRound,
  resolveProjectInstanceScopes,
  type IdleShutdownRoundReport,
  type InstanceIdleOutcome,
  type ProjectInstanceOwner,
} from '../guard/idle-shutdown.js'
import type { Provider } from '../providers/provider.js'
import type { StateStore } from '../state/ports.js'
import { beijingIso, parseIso } from '../util/time.js'
import type { AppDependencies } from './dependencies.js'
import { DEFAULT_IDLE_GUARD_INTERVAL_MINUTES, IDLE_GUARD_BACKOFF_MINUTES } from './guards.js'
import { createAppStores } from './stores.js'

export const IDLE_GUARD_EVIDENCE_DIRECTORY = 'idle-guard'

/** 空闲退避的落点。它只记一个时刻，不进 run 目录。 */
export const IDLE_GUARD_NEXT_ACCESS_PATH = 'idle-guard/next-access.json'

const NEXT_ACCESS_SCHEMA = z.object({
  nextAt: z.string(),
})

/**
 * 是否进入空闲退避。
 *
 * 判据（ADR-0003 第 13 条）：没有 active 计划、没有进行中的 run、没有 running 实例，
 * 三者同时成立才退避。少判一项就会把正在干活的控制台访问推迟一小时。
 */
export function shouldEnterIdleBackoff(input: {
  readonly activePlanCount: number
  readonly hasInProgressRun: boolean
  readonly hasRunningInstance: boolean
}): boolean {
  return input.activePlanCount === 0 && !input.hasInProgressRun && !input.hasRunningInstance
}

async function readNextAccess(store: StateStore): Promise<number | null> {
  try {
    const value = await store.readJson(IDLE_GUARD_NEXT_ACCESS_PATH, NEXT_ACCESS_SCHEMA)
    try {
      return parseIso(value.nextAt).getTime()
    } catch (error: unknown) {
      throw new StateFileInvalidError(
        `空闲退避文件 ${IDLE_GUARD_NEXT_ACCESS_PATH} 的 nextAt 不是合法时间：${value.nextAt}。`,
        { cause: error },
      )
    }
  } catch (error: unknown) {
    if (error instanceof StateFileMissingError) {
      return null
    }
    throw error
  }
}

async function writeNextAccess(store: StateStore, atMs: number): Promise<void> {
  await store.writeJson(IDLE_GUARD_NEXT_ACCESS_PATH, {
    nextAt: beijingIso(new Date(atMs)),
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

async function runOneRound(
  deps: AppDependencies,
  provider: Provider,
  watchedProjects: readonly Project[],
  profiles: readonly ProjectInstanceOwner[],
  logDir: string,
): Promise<{ readonly report: IdleShutdownRoundReport; readonly hadRunningInstance: boolean }> {
  // 归属要看实例名，所以先列一次实例。本轮判定复用同一份快照。
  const instances = await provider.listInstances({ refresh: true })
  const scopes = resolveProjectInstanceScopes(instances, profiles, watchedProjects)
  const report = await runIdleShutdownRound(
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
      clock: deps.clock,
      logger: deps.logger,
    },
    scopes,
  )
  return {
    report,
    hadRunningInstance: instances.some((instance) => instance.status === 'running'),
  }
}

export interface IdleGuardRunOptions {
  readonly intervalMinutes?: number
  readonly onRound?: (
    report: IdleShutdownRoundReport,
    roundNumber: number,
    hadRunningInstance: boolean,
  ) => void
  /** 服务守护传入：每轮在共享控制台页面的租约内执行。 */
  readonly withPageLease?: <Result>(action: () => Promise<Result>) => Promise<Result>
}

async function prepareIdleGuard(deps: AppDependencies): Promise<{
  readonly projects: readonly Project[]
  readonly profiles: readonly ProjectInstanceOwner[]
  readonly logDir: string
}> {
  const projectsDir = resolveProjectsDir(deps.configDir)
  const projects = await loadProjects(projectsDir)
  const watchedProjects = projects.filter((project) => project.idleShutdown !== undefined)
  if (watchedProjects.length === 0) {
    throw new ConfigError(
      `没有任何项目声明 idleShutdown（目录：${projectsDir}）。` +
        '闲置停机按项目生效，先给要管的应用写上 apps 与 idleMinutes。',
    )
  }
  const loadedProfiles = await loadProfiles(resolveProfilesDir(deps.configDir))
  for (const issue of loadedProfiles.issues) {
    deps.logger.warn('idle-guard.profile-invalid', {
      file: issue.file,
      problems: issue.problems,
    })
  }
  const logDir = await deps.commandEvidenceDir(IDLE_GUARD_EVIDENCE_DIRECTORY, 'rounds')
  return {
    projects: watchedProjects,
    profiles: loadedProfiles.profiles,
    logDir,
  }
}

/** 跑一轮 idle-guard 巡检并返回报告（服务/测试共用，不进入常驻循环）。 */
export async function runIdleGuardOnce(deps: AppDependencies): Promise<{
  readonly report: IdleShutdownRoundReport
  readonly hadRunningInstance: boolean
}> {
  const prepared = await prepareIdleGuard(deps)
  return await deps.withProvider(
    prepared.logDir,
    async (provider) =>
      runOneRound(deps, provider, prepared.projects, prepared.profiles, prepared.logDir),
    { traceLabel: 'idle-guard' },
  )
}

/** 常驻循环：由服务进程内的守护装配调用。 */
export async function runIdleGuardServiceLoop(
  deps: AppDependencies,
  options: IdleGuardRunOptions = {},
): Promise<void> {
  const prepared = await prepareIdleGuard(deps)
  const intervalMinutes = options.intervalMinutes ?? DEFAULT_IDLE_GUARD_INTERVAL_MINUTES
  if (!Number.isInteger(intervalMinutes) || intervalMinutes <= 0) {
    throw new Error(`intervalMinutes 必须是正整数，当前值：${String(intervalMinutes)}`)
  }
  const stores = createAppStores(deps)
  let round = 0
  let session: { readonly provider: Provider; close(): Promise<void> } | undefined
  const provider = async (): Promise<Provider> => {
    session ??= await deps.openProvider({ logDir: prepared.logDir })
    return session.provider
  }

  try {
    for (;;) {
      const activePlans = await stores.planStore.listActive(new Date(deps.clock.now()))
      const hasInProgressRun = (await stores.runs.listAll()).some((run) => run.state === 'running')
      if (activePlans.length === 0 && !hasInProgressRun) {
        const nextAt = await readNextAccess(stores.stateStore)
        const now = deps.clock.now()
        if (nextAt !== null && nextAt > now) {
          await deps.clock.sleep(Math.min(intervalMinutes * 60_000, nextAt - now))
          continue
        }
      }

      round += 1
      const withPageLease =
        options.withPageLease ??
        (<Result>(action: () => Promise<Result>): Promise<Result> => action())
      const { report, hadRunningInstance } = await withPageLease(
        async () =>
          await runOneRound(
            deps,
            await provider(),
            prepared.projects,
            prepared.profiles,
            prepared.logDir,
          ),
      )
      options.onRound?.(report, round, hadRunningInstance)
      deps.logger.info('idle-guard.round', {
        round,
        scopedInstanceCount: report.instances.length,
        poweredOffInstanceIds: report.poweredOffInstanceIds,
        hadRunningInstance,
      })

      const idle = shouldEnterIdleBackoff({
        activePlanCount: activePlans.length,
        hasInProgressRun,
        hasRunningInstance: hadRunningInstance,
      })
      const delayMinutes = idle ? IDLE_GUARD_BACKOFF_MINUTES : intervalMinutes
      await writeNextAccess(stores.stateStore, deps.clock.now() + delayMinutes * 60_000)
      await deps.clock.sleep(intervalMinutes * 60_000)
    }
  } finally {
    await session?.close()
  }
}

export { formatRoundLines }
