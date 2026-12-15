import { z } from 'zod'
import { ConfigError, ConsoleAccessBlockedError, StateFileMissingError } from '../errors.js'
import { createStderrLogger, type Logger } from '../logging/logger.js'
import type { StateStore } from '../state/ports.js'
import type { Clock } from '../util/clock.js'
import { assertPositiveInteger } from '../util/validate.js'
import { beijingIso, parseIso } from '../util/time.js'

/**
 * 控制台访问闸门。
 *
 * 判据：AutoDL 控制台对访问频率有平台侧限制，超限会被拒绝服务。
 * 闸门把每次整页刷新、点击、输入记成一次「控制台访问」，按 `domain + profileKey`
 * 独立计数，先等待再放行，不把限流翻译成失败。
 *
 * 三层限制：
 * 1. 10 分钟滑动窗口内最多 `perTenMinutes` 次。超限时等窗口滑动后重试。
 * 2. 两次整页刷新之间至少 `minNavigationGapMs`。点击与输入不受这条限制。
 * 3. 24 小时滑动窗口基础额度 `per24Hours`。超过后使用操作上限冗余额度，
 *    硬停线是有效额度的 `1 + overflowRatio` 倍。硬停抛 `ConsoleAccessBlockedError`。
 *
 * 许可池：`permit()` 每次追加一条 24 小时后过期的额度，有效额度随之提高。
 * 事件只追加，不改写；24 小时前的访问与已过期许可在读取时淘汰。
 *
 * 所有读改写都在 `StateStore.withLock('console-access', ...)` 内完成，
 * REST、Web PTY 与守护进程共用同一份计数。等待一律走注入的 `Clock.sleep`。
 */

/** 事件落点。相对状态目录。 */
const CONSOLE_ACCESS_EVENTS_PATH = 'access/events.jsonl'

/** 全部控制台访问共用一把锁。计数键不是锁名，避免键里的字符污染锁文件路径。 */
const CONSOLE_ACCESS_LOCK_NAME = 'console-access'

const TEN_MINUTES_MS = 10 * 60 * 1000
const HOURS_24_MS = 24 * 60 * 60 * 1000

export interface ConsoleAccessLimits {
  /** 10 分钟滑动窗口内的最多次数。 */
  readonly perTenMinutes: number
  /** 两次整页刷新之间的最小间隔，毫秒。点击与输入不受它限制。 */
  readonly minNavigationGapMs: number
  /** 24 小时滑动窗口的基础额度。 */
  readonly per24Hours: number
  /**
   * 基础额度之外允许使用的比例。
   *
   * 硬停线 = floor((per24Hours + 未过期许可) * (1 + overflowRatio))。
   */
  readonly overflowRatio: number
  /** 一次 `permit()` 默认追加的额度。 */
  readonly permitCount: number
  /** 许可的有效时长，毫秒。从追加时刻起算。 */
  readonly permitTtlMs: number
  /** 24 小时额度使用比例的告警阈值，按升序排列。 */
  readonly warningRatios: readonly number[]
}

/** 默认限制。数值见工单要求。 */
export const DEFAULT_CONSOLE_ACCESS_LIMITS: ConsoleAccessLimits = Object.freeze({
  perTenMinutes: 100,
  minNavigationGapMs: 3_000,
  per24Hours: 1_000,
  overflowRatio: 0.5,
  permitCount: 1_000,
  permitTtlMs: HOURS_24_MS,
  warningRatios: Object.freeze([0.8, 1.0, 1.2, 1.4]),
})

export type ConsoleAccessKind = 'navigation' | 'click' | 'input'

export interface ConsoleAccessGateOptions {
  /** 状态存储。事件与锁都经它。 */
  readonly stateStore: StateStore
  /** 控制台域名。计数键的一半。 */
  readonly domain: string
  /** 部署配置键。计数键的另一半。 */
  readonly profileKey: string
  /** 时间与等待。测试注入假时钟。 */
  readonly clock: Clock
  /** 告警出口。不传时落 stderr。 */
  readonly logger?: Logger
  /** 限额。必须显式给出，缺省不允许。 */
  readonly limits: ConsoleAccessLimits
}

export interface ConsoleAccessStatus {
  readonly domain: string
  readonly profileKey: string
  /** 当前 10 分钟窗口内已记录的访问次数。 */
  readonly tenMinuteCount: number
  readonly tenMinuteLimit: number
  /** 当前 24 小时窗口内已记录的访问次数。 */
  readonly dayCount: number
  /** 24 小时有效额度：基础额度加未过期许可。 */
  readonly dayLimit: number
  /** 硬停线。达到即不再发起任何控制台动作。 */
  readonly hardStopAt: number
  /** 距硬停线还剩多少次。已硬停时为 0。 */
  readonly remaining: number
  /** 未过期许可的额度总和。 */
  readonly grants: number
  /** 10 分钟窗口最早可再用的时刻；没有触顶时为 null。 */
  readonly nextTenMinuteAt: string | null
  /** 下一次可访问的时刻；当前没有限制时为 null。 */
  readonly nextAllowedAt: string | null
  /** 已跨越的告警阈值标签，例如 `80%`。 */
  readonly warnings: readonly string[]
}

export interface ConsoleAccessGate {
  /**
   * 申请一次访问。
   *
   * 10 分钟窗口或导航间隔不满足时等待后重试；硬停时抛 `ConsoleAccessBlockedError`。
   * 等待本身不消耗额度，只有真正记录事件才计数。
   */
  acquire(kind: ConsoleAccessKind, reason: string): Promise<void>
  /** 读当前计数与限制。 */
  status(): Promise<ConsoleAccessStatus>
  /** 追加一次固定许可额度并返回新状态。额度见 `permitCount`。 */
  permit(): Promise<ConsoleAccessStatus>
}

const ConsoleAccessKindSchema = z.enum(['navigation', 'click', 'input'])

/**
 * 一行事件。
 *
 * 访问事件记 `kind`、`reason` 与 `result`；许可事件记 `count` 与 `expiresAt`。
 * `at` 与 `expiresAt` 都是北京时间 ISO 串，与仓库其他状态文件口径一致。
 */
const ConsoleAccessEventSchema = z.discriminatedUnion('type', [
  z.object({
    at: z.string().min(1),
    type: z.literal('access'),
    domain: z.string().min(1),
    profile: z.string().min(1),
    kind: ConsoleAccessKindSchema,
    reason: z.string().min(1),
    // 旧事件没有这一项。读取时按 allowed 处理，但不改写旧行。
    result: z.enum(['allowed', 'blocked']).optional(),
  }),
  z.object({
    at: z.string().min(1),
    type: z.literal('grant'),
    domain: z.string().min(1),
    profile: z.string().min(1),
    reason: z.string().min(1),
    count: z.number().int().positive(),
    expiresAt: z.string().min(1),
  }),
])

type ConsoleAccessEvent = z.infer<typeof ConsoleAccessEventSchema>

interface AccessRecord {
  readonly atMs: number
  readonly kind: ConsoleAccessKind
}

interface KeyHistory {
  /** 本 profile 在 24 小时窗口内的访问，按发生时刻升序。 */
  readonly accesses: readonly AccessRecord[]
  /** 同域名下所有 profile 在 24 小时窗口内的访问。10 分钟限制与导航间隔用它。 */
  readonly domainAccesses: readonly AccessRecord[]
  /** 未过期许可的额度总和。 */
  readonly grants: number
}

interface AccessSnapshot {
  readonly tenMinuteCount: number
  readonly dayCount: number
  readonly grants: number
  readonly dayLimit: number
  readonly hardStopAt: number
  readonly nextTenMinuteAtMs: number | null
  readonly nextAllowedAtMs: number | null
}

/** 一次告警的字段。形状与工单给的一致。 */
type AccessWarning = Readonly<{
  domain: string
  profileKey: string
  dayCount: number
  dayLimit: number
  ratio: number
  overflow: boolean
}>

type AcquireOutcome =
  | { readonly action: 'sleep'; readonly milliseconds: number }
  | {
      readonly action: 'blocked'
      readonly dayCount: number
      readonly hardStopAt: number
      readonly retryAtMs: number | null
    }
  | { readonly action: 'recorded'; readonly warnings: readonly AccessWarning[] }

/** 创建控制台访问闸门。计数键由 `domain + profileKey` 决定。 */
export function createConsoleAccessGate(options: ConsoleAccessGateOptions): ConsoleAccessGate {
  const stateStore = options.stateStore
  const domain = requireNonEmpty(options.domain, '控制台域名')
  const profileKey = requireNonEmpty(options.profileKey, '部署配置键')
  const clock = options.clock
  const logger = options.logger ?? createStderrLogger()
  const limits = validateLimits(options.limits)

  /**
   * 本进程内已告警过的阈值。
   *
   * 判据：告警只用于提醒，不参与限流判定，所以按进程记住即可。
   * `permit()` 后清空：有效额度变了，同一比例要按新额度重新判断。
   */
  const warnedThresholds = new Set<number>()

  async function readEventLines(): Promise<readonly ConsoleAccessEvent[]> {
    try {
      return await stateStore.readJsonLines(CONSOLE_ACCESS_EVENTS_PATH, ConsoleAccessEventSchema)
    } catch (error: unknown) {
      // 首次访问时文件不存在是合法状态，不是错误。事件文件只追加，不预建空文件。
      if (error instanceof StateFileMissingError) {
        return []
      }
      throw error
    }
  }

  /**
   * 读事件，并淘汰 24 小时前的访问与已过期许可。
   *
   * 判据：10 分钟限制与导航间隔按域名算，24 小时额度与许可按域名加 profile 算。
   * 因此同一份事件要按两个范围各收一份。
   */
  async function readKeyHistory(nowMs: number): Promise<KeyHistory> {
    const lines = await readEventLines()
    const accesses: AccessRecord[] = []
    const domainAccesses: AccessRecord[] = []
    let grants = 0
    for (const line of lines) {
      if (line.domain !== domain) {
        continue
      }
      if (line.type === 'access') {
        // 被拒绝的访问不消耗额度，也不参与窗口计数。缺少 result 的是旧事件，按放行读取。
        if (line.result === 'blocked') {
          continue
        }
        const atMs = parseIso(line.at).getTime()
        if (atMs <= nowMs - HOURS_24_MS) {
          continue
        }
        const record: AccessRecord = { atMs, kind: line.kind }
        domainAccesses.push(record)
        if (line.profile === profileKey) {
          accesses.push(record)
        }
      } else {
        if (line.profile !== profileKey) {
          continue
        }
        const expiresAtMs = parseIso(line.expiresAt).getTime()
        if (expiresAtMs <= nowMs) {
          continue
        }
        grants += line.count
      }
    }
    // 事件按追加顺序读回，但时钟可能回拨，窗口计算前必须按时刻排序。
    accesses.sort((left, right) => left.atMs - right.atMs)
    domainAccesses.sort((left, right) => left.atMs - right.atMs)
    return { accesses, domainAccesses, grants }
  }

  function buildSnapshot(history: KeyHistory, nowMs: number): AccessSnapshot {
    const tenMinuteAccesses = history.domainAccesses.filter(
      (access) => access.atMs > nowMs - TEN_MINUTES_MS,
    )
    const dayCount = history.accesses.length
    const dayLimit = limits.per24Hours + history.grants
    const hardStopAt = Math.floor(dayLimit * (1 + limits.overflowRatio))
    const nextTenMinuteAtMs = windowFreeAt(tenMinuteAccesses, limits.perTenMinutes, TEN_MINUTES_MS)
    const hardStopReliefAtMs =
      dayCount >= hardStopAt ? windowFreeAt(history.accesses, hardStopAt, HOURS_24_MS) : null
    return {
      tenMinuteCount: tenMinuteAccesses.length,
      dayCount,
      grants: history.grants,
      dayLimit,
      hardStopAt,
      nextTenMinuteAtMs,
      nextAllowedAtMs: latestOf(nextTenMinuteAtMs, hardStopReliefAtMs),
    }
  }

  function toStatus(snapshot: AccessSnapshot): ConsoleAccessStatus {
    return {
      domain,
      profileKey,
      tenMinuteCount: snapshot.tenMinuteCount,
      tenMinuteLimit: limits.perTenMinutes,
      dayCount: snapshot.dayCount,
      dayLimit: snapshot.dayLimit,
      hardStopAt: snapshot.hardStopAt,
      remaining: Math.max(0, snapshot.hardStopAt - snapshot.dayCount),
      grants: snapshot.grants,
      nextTenMinuteAt: snapshot.nextTenMinuteAtMs === null ? null : toIso(snapshot.nextTenMinuteAtMs),
      nextAllowedAt: snapshot.nextAllowedAtMs === null ? null : toIso(snapshot.nextAllowedAtMs),
      warnings: crossedWarningLabels(snapshot),
    }
  }

  function crossedWarningLabels(snapshot: AccessSnapshot): readonly string[] {
    const ratio = snapshot.dayCount / snapshot.dayLimit
    return limits.warningRatios
      .filter((threshold) => ratio >= threshold)
      .map((threshold) => `${String(Math.round(threshold * 100))}%`)
  }

  /**
   * 让已告警集合跟随当前比例。
   *
   * 判据：24 小时窗口会滑走旧访问。比例回落到阈值以下后，同一阈值必须能再次告警。
   * 只在比例仍高于阈值时保留记录，否则集合就是一份永不失效的进程内事实。
   */
  function reconcileWarnedThresholds(dayCount: number, dayLimit: number): void {
    const ratio = dayCount / dayLimit
    for (const threshold of limits.warningRatios) {
      if (ratio < threshold) {
        warnedThresholds.delete(threshold)
      }
    }
  }

  /** 记录本次访问，并返回需要发出的告警。只在锁内调用。 */
  function collectWarnings(dayCount: number, dayLimit: number): readonly AccessWarning[] {
    const ratio = dayCount / dayLimit
    const warnings: AccessWarning[] = []
    for (const threshold of limits.warningRatios) {
      if (ratio >= threshold && !warnedThresholds.has(threshold)) {
        warnedThresholds.add(threshold)
        warnings.push({ domain, profileKey, dayCount, dayLimit, ratio, overflow: ratio > 1 })
      }
    }
    return warnings
  }

  async function acquire(kind: ConsoleAccessKind, reason: string): Promise<void> {
    assertAccessKind(kind)
    const validatedReason = requireNonEmpty(reason, '访问原因')
    for (;;) {
      const outcome = await stateStore.withLock(CONSOLE_ACCESS_LOCK_NAME, async (): Promise<AcquireOutcome> => {
        const nowMs = clock.now()
        const history = await readKeyHistory(nowMs)
        const snapshot = buildSnapshot(history, nowMs)
        if (snapshot.tenMinuteCount >= limits.perTenMinutes) {
          if (snapshot.nextTenMinuteAtMs === null) {
            throw new Error('10 分钟窗口已满，但算不出窗口放开时刻。这是内部错误。')
          }
          return { action: 'sleep', milliseconds: requirePositiveWait(snapshot.nextTenMinuteAtMs, nowMs) }
        }
        if (kind === 'navigation') {
          const lastNavigation = lastNavigationAt(history.domainAccesses)
          if (lastNavigation !== null) {
            const elapsedMs = nowMs - lastNavigation
            if (elapsedMs < limits.minNavigationGapMs) {
              return { action: 'sleep', milliseconds: limits.minNavigationGapMs - elapsedMs }
            }
          }
        }
        if (snapshot.dayCount >= snapshot.hardStopAt) {
          const blockedEvent: ConsoleAccessEvent = {
            at: toIso(nowMs),
            type: 'access',
            domain,
            profile: profileKey,
            kind,
            reason: validatedReason,
            result: 'blocked',
          }
          await stateStore.appendJsonLine(
            CONSOLE_ACCESS_EVENTS_PATH,
            ConsoleAccessEventSchema.parse(blockedEvent),
          )
          return {
            action: 'blocked',
            dayCount: snapshot.dayCount,
            hardStopAt: snapshot.hardStopAt,
            retryAtMs: windowFreeAt(history.accesses, snapshot.hardStopAt, HOURS_24_MS),
          }
        }
        const accessEvent: ConsoleAccessEvent = {
          at: toIso(nowMs),
          type: 'access',
          domain,
          profile: profileKey,
          kind,
          reason: validatedReason,
          result: 'allowed',
        }
        await stateStore.appendJsonLine(
          CONSOLE_ACCESS_EVENTS_PATH,
          ConsoleAccessEventSchema.parse(accessEvent),
        )
        reconcileWarnedThresholds(snapshot.dayCount + 1, snapshot.dayLimit)
        return {
          action: 'recorded',
          warnings: collectWarnings(snapshot.dayCount + 1, snapshot.dayLimit),
        }
      })
      if (outcome.action === 'sleep') {
        await clock.sleep(outcome.milliseconds)
        continue
      }
      if (outcome.action === 'blocked') {
        throw buildBlockedError(outcome)
      }
      for (const warning of outcome.warnings) {
        logger.warn('console.access.warning', warning)
      }
      return
    }
  }

  function buildBlockedError(outcome: Extract<AcquireOutcome, { readonly action: 'blocked' }>): ConsoleAccessBlockedError {
    const retryAt = outcome.retryAtMs === null ? null : toIso(outcome.retryAtMs)
    const message =
      `控制台访问已硬停：${domain} / ${profileKey} 在 24 小时内已访问 ${String(outcome.dayCount)} 次，` +
      `硬停线是 ${String(outcome.hardStopAt)} 次。` +
      (retryAt === null
        ? '需要人显式许可后继续。'
        : `最早 ${retryAt} 恢复；也可以申请许可额度后继续。`)
    return new ConsoleAccessBlockedError(message, { retryAt })
  }

  async function status(): Promise<ConsoleAccessStatus> {
    return await stateStore.withLock(CONSOLE_ACCESS_LOCK_NAME, async () => {
      const nowMs = clock.now()
      const history = await readKeyHistory(nowMs)
      const snapshot = buildSnapshot(history, nowMs)
      reconcileWarnedThresholds(snapshot.dayCount, snapshot.dayLimit)
      return toStatus(snapshot)
    })
  }

  async function permit(): Promise<ConsoleAccessStatus> {
    const grantCount = limits.permitCount
    const snapshot = await stateStore.withLock(CONSOLE_ACCESS_LOCK_NAME, async () => {
      const nowMs = clock.now()
      const history = await readKeyHistory(nowMs)
      const grantEvent: ConsoleAccessEvent = {
        at: toIso(nowMs),
        type: 'grant',
        domain,
        profile: profileKey,
        reason: 'permit',
        count: grantCount,
        expiresAt: toIso(nowMs + limits.permitTtlMs),
      }
      await stateStore.appendJsonLine(
        CONSOLE_ACCESS_EVENTS_PATH,
        ConsoleAccessEventSchema.parse(grantEvent),
      )
      const updatedHistory: KeyHistory = {
        accesses: history.accesses,
        domainAccesses: history.domainAccesses,
        grants: history.grants + grantCount,
      }
      return buildSnapshot(updatedHistory, nowMs)
    })
    warnedThresholds.clear()
    return toStatus(snapshot)
  }

  return { acquire, status, permit }
}


function validateLimits(limits: ConsoleAccessLimits): ConsoleAccessLimits {
  assertPositiveInteger(limits.perTenMinutes, 'ConsoleAccessLimits.perTenMinutes')
  assertNonNegativeInteger(limits.minNavigationGapMs, 'ConsoleAccessLimits.minNavigationGapMs')
  assertPositiveInteger(limits.per24Hours, 'ConsoleAccessLimits.per24Hours')
  assertNonNegativeFinite(limits.overflowRatio, 'ConsoleAccessLimits.overflowRatio')
  assertPositiveInteger(limits.permitCount, 'ConsoleAccessLimits.permitCount')
  assertPositiveInteger(limits.permitTtlMs, 'ConsoleAccessLimits.permitTtlMs')
  assertWarningRatios(limits.warningRatios)
  return limits
}

function assertWarningRatios(ratios: readonly number[]): void {
  let previous: number | null = null
  for (const ratio of ratios) {
    assertPositiveFinite(ratio, 'ConsoleAccessLimits.warningRatios')
    if (previous !== null && ratio <= previous) {
      throw new RangeError(`告警阈值必须按升序排列且不能重复，当前值：${String(ratio)}。`)
    }
    previous = ratio
  }
}

function assertNonNegativeInteger(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new ConfigError(`${label} 必须是非负整数，当前值：${String(value)}。`)
  }
}

function assertNonNegativeFinite(value: number, label: string): void {
  if (!Number.isFinite(value) || value < 0) {
    throw new ConfigError(`${label} 必须是非负有限数，当前值：${String(value)}。`)
  }
}

function assertPositiveFinite(value: number, label: string): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new ConfigError(`${label} 必须是正有限数，当前值：${String(value)}。`)
  }
}

function assertAccessKind(kind: ConsoleAccessKind): void {
  if (kind !== 'navigation' && kind !== 'click' && kind !== 'input') {
    throw new RangeError(`未知的控制台访问类型：${String(kind)}。`)
  }
}

function requireNonEmpty(value: string, label: string): string {
  if (value.trim().length === 0) {
    throw new ConfigError(`${label} 不能为空。`)
  }
  return value
}

function toIso(epochMs: number): string {
  return beijingIso(new Date(epochMs))
}

/**
 * 窗口内最早可以再用的时刻。
 *
 * `accesses` 按时刻升序，`limit` 是窗口允许的最大条数。
 * 需要 `count - limit + 1` 条最早的记录滑出窗口，所以取第 `count - limit` 条。
 * 未触顶时返回 null。
 */
function windowFreeAt(
  accesses: readonly { readonly atMs: number }[],
  limit: number,
  windowMs: number,
): number | null {
  if (accesses.length < limit) {
    return null
  }
  const index = accesses.length - limit
  const oldestToExpire = accesses[index]
  if (oldestToExpire === undefined) {
    throw new Error(`窗口计算越界：index=${String(index)}，长度=${String(accesses.length)}。`)
  }
  return oldestToExpire.atMs + windowMs
}

function latestOf(left: number | null, right: number | null): number | null {
  if (left === null) {
    return right
  }
  if (right === null) {
    return left
  }
  return Math.max(left, right)
}

function lastNavigationAt(accesses: readonly AccessRecord[]): number | null {
  for (let index = accesses.length - 1; index >= 0; index -= 1) {
    const access = accesses[index]
    if (access !== undefined && access.kind === 'navigation') {
      return access.atMs
    }
  }
  return null
}

function requirePositiveWait(untilMs: number, nowMs: number): number {
  const waitMs = untilMs - nowMs
  if (!Number.isFinite(waitMs) || waitMs <= 0) {
    throw new Error(`等待时长必须是正有限数，当前值：${String(waitMs)}。这是内部错误。`)
  }
  return waitMs
}
