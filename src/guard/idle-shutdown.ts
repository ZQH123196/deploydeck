import type { ConsoleInstanceSnapshot } from '../domain/instance.js'
import { isDeploydeckErrorWithCode } from '../errors.js'
import type { Project } from '../domain/project.js'
import type { SshExecResult } from '../ssh/ports.js'
import type { Clock } from '../util/clock.js'
import type { Logger } from '../logging/logger.js'

/**
 * 有卡机闲置停机。
 *
 * 判据：
 * - 只处理**有卡运行中**的实例。无卡机单价可忽略，不归这里管。
 * - 「在不在干活」只看 pm2 的日志更新时间。pm2 还在写日志说明应用还在跑；
 *   日志停了 15 分钟（每个项目各写各的分钟数）就停机。
 * - 项目决定管哪些应用：清单的 `idleShutdown.apps` 是 pm2 应用名，
 *   `idleShutdown.idleMinutes` 是限制。TTS 与 FA 是两套限制。
 * - 一台机命中多个项目时，**每个项目都超过自己的限制**才停机。任何一项还在
 *   写日志就不动它：宁可少关一次，不能把正在干活的人关掉。
 * - 证明不了就不断言：读不到 pm2 列表、读不到日志时间、实例上没有本项目
 *   应用，一律不停机，只记一条报告。
 */

/** pm2 `jlist` 里一条应用我们要用的部分。 */
export interface Pm2AppLogPaths {
  readonly name: string
  /** 应用状态原文，例如 `online`。报告里带上它便于排查。 */
  readonly status: string
  readonly outLogPath: string | null
  readonly errLogPath: string | null
}

/** 一个项目在这台机上的判定结果。 */
export interface ProjectIdleVerdict {
  readonly projectId: string
  readonly idleMinutes: number
  /** 命中的 pm2 应用名。 */
  readonly apps: readonly string[]
  /** 命中的应用最近一条日志距今多少分钟。读不到为 null。 */
  readonly idleForMinutes: number | null
  /** 本项目是否已超过闲置上限。 */
  readonly exceeded: boolean
}

/** 一台实例这一轮的结论。 */
export type InstanceIdleOutcome =
  | { readonly kind: 'skipped-not-gpu-running'; readonly status: string; readonly noGpuMode: boolean | null }
  | { readonly kind: 'skipped-no-project-app'; readonly pm2Apps: readonly string[] }
  | { readonly kind: 'skipped-unreadable'; readonly reason: string }
  | {
      readonly kind: 'kept'
      readonly verdicts: readonly ProjectIdleVerdict[]
    }
  | {
      readonly kind: 'powered-off'
      readonly verdicts: readonly ProjectIdleVerdict[]
    }
  | { readonly kind: 'power-off-failed'; readonly verdicts: readonly ProjectIdleVerdict[]; readonly reason: string }

export interface InstanceIdleReport {
  readonly instanceId: string
  readonly name: string
  readonly outcome: InstanceIdleOutcome
}

export interface IdleShutdownRoundReport {
  readonly startedAt: string
  readonly instances: readonly InstanceIdleReport[]
  readonly poweredOffInstanceIds: readonly string[]
}

/** pm2 列表命令。pm2 装在 nvm 下，非交互 SSH 的 PATH 里没有它，先补上。 */
export function buildPm2JlistCommand(): string {
  return [
    'NODE_BIN=$(ls -d /root/.nvm/versions/node/*/bin 2>/dev/null | tail -1)',
    'PATH="${NODE_BIN:+$NODE_BIN:}$PATH" pm2 jlist 2>/dev/null',
  ].join('; ')
}

/** 取若干文件的修改时刻。输出形如 `<路径> <epoch秒>`，每行一项。 */
export function buildStatLogsCommand(paths: readonly string[]): string {
  return `stat -c '%n %Y' ${paths.map(shellQuote).join(' ')} 2>/dev/null`
}

/** 单引号包裹，路径里的单引号按 POSIX 规则转义。 */
export function shellQuote(text: string): string {
  return `'${text.replaceAll("'", `'\\''`)}'`
}

/**
 * 解析 `pm2 jlist` 的输出。
 *
 * 形状不符即抛错：那是环境坏了（pm2 没装、输出被截断），不能当成「没有应用」，
 * 否则会把一台正在干活的机器判成空闲。
 */
export function parsePm2Jlist(raw: string): readonly Pm2AppLogPaths[] {
  const parsed = findJsonArray(raw)
  return parsed.map((entry) => {
    if (typeof entry !== 'object' || entry === null) {
      throw new Error('pm2 jlist 的元素不是对象')
    }
    const record = entry as Record<string, unknown>
    const env = (record['pm2_env'] ?? {}) as Record<string, unknown>
    const name = typeof record['name'] === 'string' ? record['name'] : ''
    if (name === '') throw new Error('pm2 jlist 里有应用没有 name')
    return {
      name,
      status: typeof env['status'] === 'string' ? env['status'] : 'unknown',
      outLogPath: typeof env['pm_out_log_path'] === 'string' ? env['pm_out_log_path'] : null,
      errLogPath: typeof env['pm_err_log_path'] === 'string' ? env['pm_err_log_path'] : null,
    }
  })
}

/**
 * 在输出里找出第一个能解析成数组的片段。
 *
 * pm2 可能在 JSON 前后打提示行，`[PM2] ...` 这种文字里也有方括号，
 * 所以不能取第一个 `[` 就切；逐个候选起止试着解析，第一个能解析成数组的赢。
 */
function findJsonArray(raw: string): readonly unknown[] {
  let start = raw.indexOf('[')
  while (start >= 0) {
    const end = raw.lastIndexOf(']')
    if (end > start) {
      try {
        const candidate: unknown = JSON.parse(raw.slice(start, end + 1))
        if (Array.isArray(candidate)) return candidate
      } catch {
        // 这个起点切出来不是完整 JSON，换下一个 `[`。
      }
    }
    start = raw.indexOf('[', start + 1)
  }
  throw new Error('pm2 jlist 输出里没有 JSON 数组')
}

/**
 * 解析 `stat -c '%n %Y'` 的输出。
 *
 * 读不到的文件不出现在输出里，所以这里返回的映射可能缺项。
 */
export function parseStatLogs(raw: string): ReadonlyMap<string, number> {
  const result = new Map<string, number>()
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    const lastSpace = trimmed.lastIndexOf(' ')
    if (lastSpace <= 0) continue
    const path = trimmed.slice(0, lastSpace)
    const seconds = Number.parseInt(trimmed.slice(lastSpace + 1), 10)
    if (!Number.isFinite(seconds)) continue
    result.set(path, seconds * 1000)
  }
  return result
}

/** 项目声明的应用名与 pm2 应用名是否算同一个：整名相等或以声明名开头。 */
export function appMatchesProject(appName: string, declaredNames: readonly string[]): boolean {
  return declaredNames.some((declared) => appName === declared || appName.startsWith(`${declared}-`))
}

/** 项目在这台机的应用。没有命中返回空数组。 */
export function matchProjectApps(
  apps: readonly Pm2AppLogPaths[],
  project: Project,
): readonly Pm2AppLogPaths[] {
  const declared = project.idleShutdown?.apps
  if (declared === undefined || declared.length === 0) return []
  return apps.filter((app) => appMatchesProject(app.name, declared))
}

/** 取一组应用里最新一条日志的时刻。一个都读不到返回 null。 */
export function newestLogAtMs(
  apps: readonly Pm2AppLogPaths[],
  mtimes: ReadonlyMap<string, number>,
): number | null {
  let newest: number | null = null
  for (const app of apps) {
    for (const path of [app.outLogPath, app.errLogPath]) {
      if (path === null) continue
      const at = mtimes.get(path)
      if (at === undefined) continue
      if (newest === null || at > newest) newest = at
    }
  }
  return newest
}

/**
 * 一轮判定：给出每个项目的闲置读数，以及这台机该不该停。
 *
 * 停机条件：至少命中一个项目，且命中项目全部超过各自的限制。
 * 命中项目里有任何一个没有超过限制 —— 或者读不出时间 —— 都不停。
 */
export function judgeInstance(
  instance: ConsoleInstanceSnapshot,
  projects: readonly Project[],
  apps: readonly Pm2AppLogPaths[],
  mtimes: ReadonlyMap<string, number>,
  nowMs: number,
): InstanceIdleOutcome {
  if (instance.status !== 'running' || instance.noGpuMode !== false) {
    return { kind: 'skipped-not-gpu-running', status: instance.status, noGpuMode: instance.noGpuMode }
  }

  const verdicts: ProjectIdleVerdict[] = []
  for (const project of projects) {
    const declared = project.idleShutdown
    if (declared === undefined) continue
    const matched = matchProjectApps(apps, project)
    if (matched.length === 0) continue
    const newestAt = newestLogAtMs(matched, mtimes)
    const idleForMinutes =
      newestAt === null ? null : Math.floor((nowMs - newestAt) / 60_000)
    verdicts.push({
      projectId: project.id,
      idleMinutes: declared.idleMinutes,
      apps: matched.map((app) => app.name),
      idleForMinutes,
      exceeded: idleForMinutes !== null && idleForMinutes >= declared.idleMinutes,
    })
  }

  if (verdicts.length === 0) {
    return { kind: 'skipped-no-project-app', pm2Apps: apps.map((app) => app.name) }
  }
  if (verdicts.every((verdict) => verdict.exceeded)) {
    return { kind: 'powered-off', verdicts }
  }
  return { kind: 'kept', verdicts }
}

/** 停机之外的兜底：读不出事实时既不停机也不假装正常。 */
export function unreadableOutcome(reason: string): InstanceIdleOutcome {
  return { kind: 'skipped-unreadable', reason }
}

export interface IdleShutdownDependencies {
  readonly listInstances: () => Promise<readonly ConsoleInstanceSnapshot[]>
  readonly exec: (instanceId: string, command: string, options: {
    readonly timeoutSeconds: number
    readonly logPath: string
  }) => Promise<SshExecResult>
  readonly readTextFile: (path: string) => Promise<string>
  readonly powerOff: (instanceId: string) => Promise<void>
  readonly commandLogPath: (instanceId: string, fileName: string) => string
  readonly clock: Clock
  readonly logger: Logger
}

/**
 * 一台实例归属哪些项目。
 *
 * 归属由部署配置决定：控制台实例名等于某个部署配置的 `instanceNamePattern`，
 * 该配置又指向声明了 `idleShutdown` 的项目，这台实例才归这里管。
 * 名字对不上的实例一律不碰：不连 SSH、不读 pm2、不停机。
 */
export interface InstanceProjectScope {
  readonly instanceId: string
  readonly projects: readonly Project[]
}

/** 归属判定只需要部署配置的这两项。用最小形状，测试不必造完整 Profile。 */
export interface ProjectInstanceOwner {
  /** 部署配置指向的项目 id。 */
  readonly project: string
  /** 实例命名，也是控制台里的实例名。 */
  readonly instanceNamePattern: string
}

/**
 * 按实例名算归属表：实例名等于部署配置的 `instanceNamePattern` 即命中。
 *
 * 判据：
 * - 只看声明了 `idleShutdown` 的项目；其余项目的实例不进表。
 * - 实例名为空的（克隆中）不匹配。不拿 ID 猜名字。
 * - 多个配置同一个名字时合并项目，按各自限制分别判。
 * - 不用计划推算归属：计划会过期、会关闭，实例还能继续开机运行。
 */
export function resolveProjectInstanceScopes(
  instances: readonly ConsoleInstanceSnapshot[],
  profiles: readonly ProjectInstanceOwner[],
  projects: readonly Project[],
): readonly InstanceProjectScope[] {
  const watchedById = new Map(
    projects
      .filter((project) => project.idleShutdown !== undefined)
      .map((project) => [project.id, project] as const),
  )
  const projectsByInstanceName = new Map<string, Set<Project>>()
  for (const profile of profiles) {
    const project = watchedById.get(profile.project)
    if (project === undefined) continue
    const existing = projectsByInstanceName.get(profile.instanceNamePattern)
    if (existing === undefined) {
      projectsByInstanceName.set(profile.instanceNamePattern, new Set([project]))
    } else {
      existing.add(project)
    }
  }

  const scopes: InstanceProjectScope[] = []
  for (const instance of instances) {
    if (instance.name === '') continue
    const projectsForInstance = projectsByInstanceName.get(instance.name)
    if (projectsForInstance === undefined) continue
    scopes.push({ instanceId: instance.instanceId, projects: [...projectsForInstance] })
  }
  return scopes
}

/**
 * 跑一轮：只看归属明确的实例，找出有卡运行中、且本项目 pm2 日志停了足够久的，
 * 逐个停机。
 *
 * 范围判据（要防的就是「误伤无关实例」）：
 * - 只碰 `scopes` 里列出的实例。不在里面的实例连 SSH 都不开，更不会判它。
 * - 归属表由调用方按实例名算出来，本函数不认识部署配置，也不自己去列实例猜。
 * - 单台实例的任何失败只影响它自己：记一条报告继续下一台，不中断整轮。
 */
export async function runIdleShutdownRound(
  deps: IdleShutdownDependencies,
  scopes: readonly InstanceProjectScope[],
): Promise<IdleShutdownRoundReport> {
  const startedAtMs = deps.clock.now()
  const scopeByInstance = new Map(scopes.map((scope) => [scope.instanceId, scope.projects]))
  const instances = await deps.listInstances()
  const reports: InstanceIdleReport[] = []
  const poweredOffInstanceIds: string[] = []

  for (const instance of instances) {
    const projects = scopeByInstance.get(instance.instanceId)
    if (projects === undefined) {
      // 不属于任何生效计划的实例一律不碰：不连 SSH、不判日志、不停机。
      continue
    }
    const watchedProjects = projects.filter((project) => project.idleShutdown !== undefined)
    if (instance.status !== 'running' || instance.noGpuMode !== false) {
      reports.push({
        instanceId: instance.instanceId,
        name: instance.name,
        outcome: judgeInstance(instance, watchedProjects, [], new Map(), startedAtMs),
      })
      continue
    }

    let apps: readonly Pm2AppLogPaths[]
    try {
      const jlistLog = deps.commandLogPath(instance.instanceId, 'pm2-jlist.log')
      const jlist = await deps.exec(instance.instanceId, buildPm2JlistCommand(), {
        timeoutSeconds: 30,
        logPath: jlistLog,
      })
      if (jlist.timedOut) throw new Error('pm2 jlist 超时')
      if (jlist.exitCode !== 0) throw new Error(`pm2 jlist 退出码 ${String(jlist.exitCode)}`)
      apps = parsePm2Jlist(await deps.readTextFile(jlistLog))
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      deps.logger.warn('idle.shutdown.unreadable', { instanceId: instance.instanceId, reason })
      reports.push({
        instanceId: instance.instanceId,
        name: instance.name,
        outcome: unreadableOutcome(reason),
      })
      continue
    }

    const logPaths = apps.flatMap((app) => [app.outLogPath, app.errLogPath]).filter(
      (path): path is string => path !== null,
    )
    let mtimes: ReadonlyMap<string, number> = new Map()
    if (logPaths.length > 0) {
      try {
        const statLog = deps.commandLogPath(instance.instanceId, 'pm2-log-times.log')
        const stat = await deps.exec(instance.instanceId, buildStatLogsCommand(logPaths), {
          timeoutSeconds: 30,
          logPath: statLog,
        })
        if (stat.timedOut) throw new Error('读日志时间超时')
        mtimes = parseStatLogs(await deps.readTextFile(statLog))
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        deps.logger.warn('idle.shutdown.unreadable', { instanceId: instance.instanceId, reason })
        reports.push({
          instanceId: instance.instanceId,
          name: instance.name,
          outcome: unreadableOutcome(reason),
        })
        continue
      }
    }

    const outcome = judgeInstance(instance, watchedProjects, apps, mtimes, startedAtMs)
    if (outcome.kind !== 'powered-off') {
      reports.push({ instanceId: instance.instanceId, name: instance.name, outcome })
      continue
    }

    try {
      await deps.powerOff(instance.instanceId)
      poweredOffInstanceIds.push(instance.instanceId)
      deps.logger.info('idle.shutdown.power-off', {
        instanceId: instance.instanceId,
        verdicts: outcome.verdicts,
      })
      reports.push({ instanceId: instance.instanceId, name: instance.name, outcome })
    } catch (error) {
      // 硬停不是单台实例的失败：必须上抛，让守护按 retryAt 退避。
      if (isDeploydeckErrorWithCode(error, 'CONSOLE_ACCESS_BLOCKED')) {
        throw error
      }
      const reason = error instanceof Error ? error.message : String(error)
      deps.logger.warn('idle.shutdown.power-off-failed', { instanceId: instance.instanceId, reason })
      reports.push({
        instanceId: instance.instanceId,
        name: instance.name,
        outcome: { kind: 'power-off-failed', verdicts: outcome.verdicts, reason },
      })
    }
  }

  return {
    startedAt: new Date(startedAtMs).toISOString(),
    instances: reports,
    poweredOffInstanceIds,
  }
}
