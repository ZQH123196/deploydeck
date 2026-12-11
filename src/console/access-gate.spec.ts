import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { ConsoleAccessBlockedError, StateFileMissingError } from '../errors.js'
import type { Logger } from '../logging/logger.js'
import type { StateStore } from '../state/ports.js'
import type { Clock } from '../util/clock.js'
import { beijingIso } from '../util/time.js'
import type { ConsoleChannel } from './ports.js'
import {
  createConsoleAccessGate,
  DEFAULT_CONSOLE_ACCESS_LIMITS,
  type ConsoleAccessGate,
  type ConsoleAccessLimits,
} from './access-gate.js'
import { createGuardedConsoleChannel } from './guarded-channel.js'

/**
 * 控制台访问闸门的用例。
 *
 * 判据：闸门的所有等待与计数都必须由注入的时钟推进，测试不做真实等待。
 * 状态存储用内存假实现；读改写语义与真实存储一致：文件不存在按缺失处理。
 */

const START_MS = Date.parse('2026-12-11T08:00:00.000+08:00')
const TEN_MINUTES_MS = 10 * 60 * 1000
const HOURS_24_MS = 24 * 60 * 60 * 1000
const DOMAIN = 'www.autodl.com'
const PROFILE_KEY = 'profile-a'

class FakeClock implements Clock {
  private currentMs: number
  readonly sleeps: number[] = []

  constructor(startMs: number = START_MS) {
    this.currentMs = startMs
  }

  now(): number {
    return this.currentMs
  }

  async sleep(milliseconds: number): Promise<void> {
    this.sleeps.push(milliseconds)
    this.currentMs += milliseconds
  }

  /** 只推进时间，不记一次等待。用于验证许可过期这类自然流逝。 */
  advance(milliseconds: number): void {
    this.currentMs += milliseconds
  }
}

/**
 * 内存状态存储。
 *
 * 判据：`withLock` 直接执行回调，测试串行调用即可；
 * 缺失文件抛 `StateFileMissingError`，与真实存储一致。
 */
function createFakeStateStore(): StateStore {
  const root = '/fake-state'
  const jsonFiles = new Map<string, unknown>()
  const jsonLineFiles = new Map<string, unknown[]>()

  return {
    root,
    async resolve(relativePath: string): Promise<string> {
      return `${root}/${relativePath}`
    },
    async writeJson(relativePath: string, value: unknown): Promise<void> {
      jsonFiles.set(relativePath, structuredClone(value))
    },
    async readJson<Value>(relativePath: string, schema: z.ZodType<Value>): Promise<Value> {
      if (!jsonFiles.has(relativePath)) {
        throw new StateFileMissingError(relativePath, `${root}/${relativePath}`)
      }
      return schema.parse(jsonFiles.get(relativePath))
    },
    async appendJsonLine(relativePath: string, value: unknown): Promise<void> {
      const lines = jsonLineFiles.get(relativePath) ?? []
      lines.push(structuredClone(value))
      jsonLineFiles.set(relativePath, lines)
    },
    async readJsonLines<Value>(
      relativePath: string,
      schema: z.ZodType<Value>,
    ): Promise<readonly Value[]> {
      const lines = jsonLineFiles.get(relativePath)
      if (lines === undefined) {
        throw new StateFileMissingError(relativePath, `${root}/${relativePath}`)
      }
      return lines.map((line) => schema.parse(line))
    },
    async withLock<Result>(_name: string, action: () => Promise<Result>): Promise<Result> {
      return await action()
    },
  }
}

interface RecordedWarning {
  readonly event: string
  readonly fields: Record<string, unknown>
}

function createFakeLogger(): { readonly logger: Logger; readonly warnings: RecordedWarning[] } {
  const warnings: RecordedWarning[] = []
  const logger: Logger = {
    info: () => undefined,
    warn: (event, fields) => {
      warnings.push({ event, fields: fields ?? {} })
    },
    error: () => undefined,
  }
  return { logger, warnings }
}

interface FakeChannelFixture {
  readonly channel: ConsoleChannel
  readonly calls: string[]
  /** 模拟页面自己跳转，供后续 `currentUrl` 比对。 */
  navigate(url: string): void
}

function createFakeChannel(initialUrl: string): FakeChannelFixture {
  let currentUrl = initialUrl
  const calls: string[] = []
  const channel: ConsoleChannel = {
    async goto(url: string): Promise<void> {
      calls.push(`goto:${url}`)
      currentUrl = url
    },
    async currentUrl(): Promise<string> {
      return currentUrl
    },
    async evaluate<Result>(_script: string): Promise<Result> {
      throw new Error('本用例不调用 evaluate。')
    },
    async click(selector: string): Promise<void> {
      calls.push(`click:${selector}`)
    },
    async clickAndWaitForResponse(selector: string): Promise<boolean> {
      calls.push(`click:${selector}`)
      return false
    },
    async countVisible(): Promise<number> {
      return 1
    },
    async type(selector: string, text: string): Promise<void> {
      calls.push(`type:${selector}:${text}`)
    },
    async waitFor(selector: string, _timeoutMs: number): Promise<void> {
      calls.push(`waitFor:${selector}`)
    },
    async waitForGone(selector: string, _timeoutMs: number): Promise<void> {
      calls.push(`waitForGone:${selector}`)
    },
    async screenshot(filePath: string): Promise<void> {
      calls.push(`screenshot:${filePath}`)
    },
    async close(): Promise<void> {
      calls.push('close')
    },
  }
  return {
    channel,
    calls,
    navigate: (url) => {
      currentUrl = url
    },
  }
}

interface GateFixture {
  readonly gate: ConsoleAccessGate
  readonly clock: FakeClock
  readonly stateStore: StateStore
  readonly warnings: RecordedWarning[]
}

function createGateFixture(options?: {
  readonly domain?: string
  readonly profileKey?: string
  readonly limits?: Partial<ConsoleAccessLimits>
}): GateFixture {
  const clock = new FakeClock()
  const stateStore = createFakeStateStore()
  const { logger, warnings } = createFakeLogger()
  const gate = createConsoleAccessGate({
    stateStore,
    domain: options?.domain ?? DOMAIN,
    profileKey: options?.profileKey ?? PROFILE_KEY,
    clock,
    logger,
    limits: { ...DEFAULT_CONSOLE_ACCESS_LIMITS, ...options?.limits },
  })
  return { gate, clock, stateStore, warnings }
}

describe('控制台访问闸门：10 分钟窗口', () => {
  it('第 101 次访问等待窗口滑动，不失败', async () => {
    // Arrange
    const { gate, clock } = createGateFixture()
    for (let index = 0; index < 100; index += 1) {
      await gate.acquire('click', '重复点击')
    }
    expect(clock.sleeps).toEqual([])

    // Act
    await gate.acquire('click', '第 101 次点击')

    // Assert
    expect(clock.sleeps).toEqual([TEN_MINUTES_MS])
    const status = await gate.status()
    expect(status.tenMinuteCount).toBe(1)
    expect(status.dayCount).toBe(101)
  })
})

describe('控制台访问闸门：整页刷新间隔', () => {
  it('两次导航之间等待 3000ms，点击不受间隔限制', async () => {
    // Arrange
    const { gate, clock } = createGateFixture()
    await gate.acquire('navigation', '第一次导航')

    // Act
    await gate.acquire('click', '导航后立即点击')
    await gate.acquire('navigation', '第二次导航')

    // Assert
    expect(clock.sleeps).toEqual([3_000])
    expect(clock.now()).toBe(START_MS + 3_000)
    expect((await gate.status()).dayCount).toBe(3)
  })
})

describe('控制台访问闸门：包装通道', () => {
  it('同 URL 的 goto 不计数，不同 URL 的 goto 计一次导航', async () => {
    // Arrange
    const { gate } = createGateFixture()
    const fake = createFakeChannel('https://www.autodl.com/console/instance/list')
    const guarded = createGuardedConsoleChannel(fake.channel, gate)

    // Act
    await guarded.goto('https://www.autodl.com/console/instance/list')
    const sameUrlStatus = await gate.status()
    await guarded.goto('https://www.autodl.com/console/instance/list?page=1')

    // Assert
    expect(sameUrlStatus.dayCount).toBe(0)
    expect((await gate.status()).dayCount).toBe(1)
  })
})

describe('控制台访问闸门：24 小时硬停', () => {
  it('达到 150% 硬停线后抛 ConsoleAccessBlockedError', async () => {
    // Arrange
    const { gate, clock } = createGateFixture({ limits: { per24Hours: 2 } })
    await gate.acquire('click', '第 1 次')
    await gate.acquire('click', '第 2 次')
    await gate.acquire('click', '第 3 次')

    // Act
    const error = await gate.acquire('click', '第 4 次').catch((caught: unknown) => caught)

    // Assert
    expect(error).toBeInstanceOf(ConsoleAccessBlockedError)
    const blocked = error as ConsoleAccessBlockedError
    expect(blocked.code).toBe('CONSOLE_ACCESS_BLOCKED')
    expect(blocked.retryAt).toBe(beijingIso(new Date(START_MS + HOURS_24_MS)))
    const status = await gate.status()
    expect(status.dayCount).toBe(3)
    expect(status.hardStopAt).toBe(3)
    expect(status.remaining).toBe(0)
    expect(status.nextAllowedAt).toBe(beijingIso(new Date(START_MS + HOURS_24_MS)))
    expect(clock.sleeps).toEqual([])
  })
})

describe('控制台访问闸门：许可额度', () => {
  it('permit 提高额度，许可过期后失效', async () => {
    // Arrange
    const { gate, clock } = createGateFixture({
      limits: { per24Hours: 2, permitCount: 2, permitTtlMs: 1_000 },
    })
    await gate.acquire('click', '第 1 次')
    await gate.acquire('click', '第 2 次')
    await gate.acquire('click', '第 3 次')
    await expect(gate.acquire('click', '硬停')).rejects.toBeInstanceOf(ConsoleAccessBlockedError)

    // Act
    const permitted = await gate.permit()
    await gate.acquire('click', '许可后继续')
    clock.advance(1_001)
    const expired = await gate.status()

    // Assert
    expect(permitted.grants).toBe(2)
    expect(permitted.dayLimit).toBe(4)
    expect(permitted.hardStopAt).toBe(6)
    expect(permitted.remaining).toBe(3)
    expect(expired.grants).toBe(0)
    expect(expired.dayLimit).toBe(2)
    expect(expired.hardStopAt).toBe(3)
    expect(expired.dayCount).toBe(4)
    await expect(gate.acquire('click', '许可过期后')).rejects.toBeInstanceOf(ConsoleAccessBlockedError)
  })
})

describe('控制台访问闸门：计数键隔离', () => {
  it('10 分钟窗口按 domain 共享，24 小时额度按 domain 加 profile 分开', async () => {
    // Arrange
    const stateStore = createFakeStateStore()
    const clock = new FakeClock()
    const gateA = createConsoleAccessGate({
      stateStore,
      domain: 'www.autodl.com',
      profileKey: 'profile-a',
      clock,
      limits: DEFAULT_CONSOLE_ACCESS_LIMITS,
    })
    const otherProfile = createConsoleAccessGate({
      stateStore,
      domain: 'www.autodl.com',
      profileKey: 'profile-b',
      clock,
      limits: DEFAULT_CONSOLE_ACCESS_LIMITS,
    })
    const otherDomain = createConsoleAccessGate({
      stateStore,
      domain: 'www.example.com',
      profileKey: 'profile-a',
      clock,
      limits: DEFAULT_CONSOLE_ACCESS_LIMITS,
    })

    // Act
    await gateA.acquire('click', '只记在 A 上')

    // Assert
    expect((await gateA.status()).dayCount).toBe(1)
    expect((await otherProfile.status()).dayCount).toBe(0)
    expect((await otherProfile.status()).tenMinuteCount).toBe(1)
    expect((await otherDomain.status()).dayCount).toBe(0)
    expect((await otherDomain.status()).tenMinuteCount).toBe(0)
  })
})

describe('控制台访问闸门：告警', () => {
  it('80% 阈值只告警一次', async () => {
    // Arrange
    const { gate, warnings } = createGateFixture({ limits: { per24Hours: 10 } })
    for (let index = 0; index < 8; index += 1) {
      await gate.acquire('click', `第 ${String(index + 1)} 次`)
    }
    const firstWarnings = warnings.filter(
      (warning) => warning.event === 'console.access.warning' && warning.fields['ratio'] === 0.8,
    )

    // Act
    await gate.acquire('click', '第 9 次')

    // Assert
    expect(firstWarnings).toEqual([
      {
        event: 'console.access.warning',
        fields: {
          domain: DOMAIN,
          profileKey: PROFILE_KEY,
          dayCount: 8,
          dayLimit: 10,
          ratio: 0.8,
          overflow: false,
        },
      },
    ])
    expect(
      warnings.filter(
        (warning) => warning.event === 'console.access.warning' && warning.fields['ratio'] === 0.8,
      ),
    ).toHaveLength(1)
    expect((await gate.status()).warnings).toEqual(['80%'])
  })
})

describe('控制台访问闸门：访问结果', () => {
  it('放行与拒绝都写 result，拒绝事件不消耗额度', async () => {
    // Arrange
    const { gate, stateStore } = createGateFixture({
      limits: { per24Hours: 1, overflowRatio: 0 },
    })
    await gate.acquire('click', '第 1 次')

    // Act
    await expect(gate.acquire('click', '第 2 次')).rejects.toBeInstanceOf(ConsoleAccessBlockedError)

    // Assert
    const events = await stateStore.readJsonLines(
      'access/events.jsonl',
      z.object({
        type: z.literal('access'),
        result: z.enum(['allowed', 'blocked']),
      }),
    )
    expect(events.map((event) => event.result)).toEqual(['allowed', 'blocked'])
    expect((await gate.status()).dayCount).toBe(1)
  })
})

describe('控制台访问闸门：告警重臂', () => {
  it('24 小时窗口滑走后，同一阈值能再次告警', async () => {
    // Arrange
    const { gate, clock, warnings } = createGateFixture({ limits: { per24Hours: 10 } })
    for (let index = 0; index < 8; index += 1) {
      await gate.acquire('click', `第一轮 ${String(index + 1)} 次`)
    }
    expect(warnings.filter((warning) => warning.fields['ratio'] === 0.8)).toHaveLength(1)

    // Act：窗口滑走全部旧访问，比例回落后再次升到 80%。
    clock.advance(HOURS_24_MS + 1)
    expect((await gate.status()).warnings).toEqual([])
    for (let index = 0; index < 8; index += 1) {
      await gate.acquire('click', `第二轮 ${String(index + 1)} 次`)
    }

    // Assert
    expect(warnings.filter((warning) => warning.fields['ratio'] === 0.8)).toHaveLength(2)
  })
})

describe('控制台访问闸门：通道动作计数', () => {
  it('点击记 click，输入记 input', async () => {
    // Arrange
    const { gate, stateStore } = createGateFixture()
    const fake = createFakeChannel('https://www.autodl.com/console/instance/list')
    const guarded = createGuardedConsoleChannel(fake.channel, gate)

    // Act
    await guarded.click('.refresh-btn')
    await guarded.type('input[name=name]', 'demo')

    // Assert
    const events = await stateStore.readJsonLines(
      'access/events.jsonl',
      z.object({ type: z.literal('access'), kind: z.enum(['navigation', 'click', 'input']) }),
    )
    expect(events.map((event) => event.kind)).toEqual(['click', 'input'])
  })
})
