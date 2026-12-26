import { describe, expect, it, vi } from 'vitest'
import type { ColabConfig } from '../config/paths.js'
import {
  ColabAcquireConflictError,
  ColabLoginRequiredError,
  ColabTeardownEscalatedError,
} from '../errors.js'
import type { Clock } from '../util/clock.js'
import type { ColabCliPort, ColabSession, ColabUsage } from './cli.js'
import type { ConsoleChannel } from '../console/ports.js'
import { createColabWebDriver, type ColabPageProbe, type ColabWebDriver } from './page.js'
import {
  createColabRuntimeManager,
  type ColabAcquireJobView,
  type ColabRuntimeManager,
} from './runtime.js'

const config: ColabConfig = {
  cdpPort: 9358,
  chromeProfileDir: 'C:\\colab-profile',
  proxyUrl: 'http://127.0.0.1:10808',
  cliBin: 'colab',
  colabUrl: 'https://colab.research.google.com/',
  stateDir: '/state/colab',
  tunnelStateDir: '/state/colab/tunnels',
  cliTimeoutMs: 10_000,
}

const probe: ColabPageProbe = {
  url: 'https://colab.research.google.com/',
  title: 'Colab',
  readyState: 'complete',
  signInVisible: false,
  accountMarkerVisible: true,
  pageConnected: false,
  disconnectMenuItemPresent: true,
  disconnectDisabled: false,
  acceleratorOptions: [],
  highRamPresent: true,
  highRamChecked: false,
}

function session(hardware: string, endpoint: string): ColabSession {
  return {
    name: hardware,
    endpoint,
    hardware,
    shape: hardware === 'A100' ? 'HIGH_RAM' : 'STANDARD',
    variant: 'GPU',
    status: 'IDLE',
  }
}

interface FakeClock extends Clock {
  readonly sleepCalls: number[]
  readonly pending: Array<{ readonly ms: number; readonly resolve: () => void }>
}

function makeClock(mode: 'auto' | 'manual'): FakeClock {
  let now = Date.UTC(2026, 11, 24, 0, 0, 0)
  const sleepCalls: number[] = []
  const pending: Array<{ readonly ms: number; readonly resolve: () => void }> = []
  return {
    sleepCalls,
    pending,
    now: () => now,
    sleep: (milliseconds: number) => {
      sleepCalls.push(milliseconds)
      if (mode === 'auto') {
        now += milliseconds
        return Promise.resolve()
      }
      return new Promise<void>((resolve) => {
        pending.push({
          ms: milliseconds,
          resolve: () => {
            now += milliseconds
            resolve()
          },
        })
      })
    },
  }
}

interface CliState {
  sessions: ColabSession[]
  stopCalls: string[]
  stopShouldClear: boolean
  stopFailuresRemaining: number
  listCalls: number
  readonly cli: ColabCliPort
}

function makeCli(initialSessions: readonly ColabSession[] = []): CliState {
  const state: CliState = {
    sessions: [...initialSessions],
    stopCalls: [],
    stopShouldClear: true,
    stopFailuresRemaining: 0,
    listCalls: 0,
    cli: undefined as unknown as ColabCliPort,
  }
  const cli: ColabCliPort = {
    getUsage: async (): Promise<ColabUsage> => ({
      balanceCu: 984.65,
      usageRatePerHr: state.sessions.length > 0 ? 13.1 : 0,
      activeAssignments: state.sessions.length,
    }),
    listSessions: async () => {
      state.listCalls += 1
      return [...state.sessions]
    },
    stopSession: async (endpoint: string) => {
      state.stopCalls.push(endpoint)
      if (state.stopFailuresRemaining > 0) {
        state.stopFailuresRemaining -= 1
        throw new Error('模拟官方 colab stop 首次失败')
      }
      if (state.stopShouldClear) {
        state.sessions = state.sessions.filter((item) => item.endpoint !== endpoint)
      }
    },
  }
  ;(state as { cli: ColabCliPort }).cli = cli
  return state
}

interface DriverPlan {
  readonly hardware?: string
  readonly endpoint?: string
  readonly selectedGpu?: string | null
  readonly ensureLoggedIn?: () => Promise<void>
  readonly waitConnected?: (input: {
    readonly listSessions: () => Promise<readonly ColabSession[]>
    readonly timeoutMs: number
    readonly pollIntervalMs: number
    readonly existingEndpoints?: readonly string[]
    readonly signal?: AbortSignal
  }) => Promise<ColabSession>
  readonly disconnect?: {
    readonly attempted: boolean
    readonly disconnected: boolean
    readonly reason: string | null
  }
  readonly createError?: Error
}

interface HarnessCalls {
  readonly selectInputs: Array<{
    readonly preferredGpus: readonly string[]
    readonly highRam: boolean
  }>
  openCount: number
  connectCount: number
  driverCreated: number
  driverClosed: number
  disconnectCount: number
  readonly tunnelStopAllReasons: string[]
  readonly probeCdpUrls: string[]
  readonly waitInputs: Array<{
    readonly existingEndpoints?: readonly string[]
    readonly signal?: AbortSignal
  }>
  readonly disconnectOutcomes: Array<{
    readonly attempted: boolean
    readonly disconnected: boolean
    readonly reason: string | null
  }>
}

interface Harness {
  readonly manager: ColabRuntimeManager
  readonly cliState: CliState
  readonly clock: FakeClock
  readonly calls: HarnessCalls
}

function makeHarness(options: {
  readonly plans: readonly DriverPlan[]
  readonly clockMode?: 'auto' | 'manual'
  readonly sessions?: readonly ColabSession[]
  readonly random?: () => number
  readonly stopShouldClear?: boolean
  readonly stopFailures?: number
  readonly teardownVerifyAttempts?: number
  readonly teardownVerifyIntervalMs?: number
  readonly jobId?: string
  readonly probeCdp?: (debugBaseUrl: string) => Promise<boolean>
  readonly closeWaitTimeoutMs?: number
}): Harness {
  const cliState = makeCli(options.sessions ?? [])
  if (options.stopShouldClear !== undefined) {
    cliState.stopShouldClear = options.stopShouldClear
  }
  if (options.stopFailures !== undefined) {
    cliState.stopFailuresRemaining = options.stopFailures
  }
  const clock = makeClock(options.clockMode ?? 'auto')
  const calls: HarnessCalls = {
    selectInputs: [],
    openCount: 0,
    connectCount: 0,
    driverCreated: 0,
    driverClosed: 0,
    disconnectCount: 0,
    tunnelStopAllReasons: [],
    probeCdpUrls: [],
    waitInputs: [],
    disconnectOutcomes: [],
  }
  let planIndex = 0
  const createDriver = vi.fn(async (): Promise<ColabWebDriver> => {
    const index = planIndex
    planIndex += 1
    const plan = options.plans[index]
    if (plan === undefined) {
      throw new Error(`测试驱动计划不足：缺少第 ${String(index + 1)} 个计划。`)
    }
    if (plan.createError !== undefined) {
      throw plan.createError
    }
    calls.driverCreated += 1
    const endpoint = plan.endpoint ?? 'https://x.tun/m/test-session'
    return {
      open: async () => {
        calls.openCount += 1
      },
      readProbe: async () => probe,
      ensureLoggedIn: async () => {
        if (plan.ensureLoggedIn !== undefined) {
          await plan.ensureLoggedIn()
        }
      },
      selectRuntime: async (input) => {
        calls.selectInputs.push(input)
        return { selectedGpu: plan.selectedGpu ?? plan.hardware ?? null }
      },
      connect: async () => {
        calls.connectCount += 1
        if (plan.hardware !== undefined) {
          cliState.sessions = [session(plan.hardware, endpoint)]
        }
      },
      waitConnected: async (input) => {
        calls.waitInputs.push({
          ...(input.existingEndpoints === undefined
            ? {}
            : { existingEndpoints: input.existingEndpoints }),
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        })
        if (plan.waitConnected !== undefined) {
          return await plan.waitConnected(input)
        }
        const sessions = await input.listSessions()
        const first = sessions[0]
        if (first === undefined) {
          throw new Error('等待连接时后端没有活跃会话。')
        }
        return first
      },
      disconnectAndDeleteRuntime: async () => {
        calls.disconnectCount += 1
        const outcome = plan.disconnect ?? {
          attempted: true,
          disconnected: true,
          reason: null,
        }
        calls.disconnectOutcomes.push(outcome)
        return outcome
      },
      close: async () => {
        calls.driverClosed += 1
      },
    }
  })
  const manager = createColabRuntimeManager({
    config,
    cli: cliState.cli,
    createDriver,
    tunnelManager: {
      stopAll: async (reason: string) => {
        calls.tunnelStopAllReasons.push(reason)
      },
    },
    clock,
    random: options.random ?? (() => 0),
    jobIdGenerator: () => options.jobId ?? 'colab-job-1',
    teardownVerifyAttempts: options.teardownVerifyAttempts ?? 10,
    teardownVerifyIntervalMs: options.teardownVerifyIntervalMs ?? 2_000,
    closeWaitTimeoutMs: options.closeWaitTimeoutMs ?? 50,
    probeCdp: async (debugBaseUrl: string) => {
      calls.probeCdpUrls.push(debugBaseUrl)
      return await (options.probeCdp ?? (async () => true))(debugBaseUrl)
    },
  })
  return { manager, cliState, clock, calls }
}

async function waitFor<T>(
  probe: () => Promise<T | undefined> | T | undefined,
  label: string,
): Promise<T> {
  for (let index = 0; index < 1_000; index += 1) {
    const value = await probe()
    if (value !== undefined) {
      return value
    }
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
  throw new Error(`等待状态超时：${label}`)
}

async function waitTerminal(
  manager: ColabRuntimeManager,
  jobId: string,
): Promise<ColabAcquireJobView> {
  return await waitFor(async () => {
    const view = await manager.getJob(jobId)
    if (
      view !== null &&
      (view.state === 'succeeded' ||
        view.state === 'failed' ||
        view.state === 'cancelled')
    ) {
      return view
    }
    return undefined
  }, '分卡任务终态')
}

describe('Colab 分卡状态机', () => {
  it('正常申请：透传 preferredGpus/highRam，对照白名单后成功并关闭驱动', async () => {
    const harness = makeHarness({ plans: [{ hardware: 'A100' }] })
    const started = await harness.manager.startAcquire({
      preferredGpus: ['A100', 'L4'],
      allowedGpus: ['A100'],
      highRam: true,
    })
    expect(started.links.self).toBe('/v1/colab/runtime/jobs/colab-job-1')
    expect(started.links.cancel).toBe('/v1/colab/runtime/jobs/colab-job-1/cancel')
    const final = await waitTerminal(harness.manager, started.jobId)
    expect(final).toMatchObject({
      state: 'succeeded',
      attempts: 1,
      selectedGpu: 'A100',
      assignedGpu: 'A100',
      session: 'https://x.tun/m/test-session',
      error: null,
    })
    expect(harness.calls.selectInputs).toEqual([
      { preferredGpus: ['A100', 'L4'], highRam: true },
    ])
    expect(harness.cliState.stopCalls).toEqual([])
    expect(harness.calls.tunnelStopAllReasons).toEqual([])
    expect(harness.calls.driverCreated).toBe(1)
    expect(harness.calls.driverClosed).toBe(1)
  })

  it('未登录快速失败：COLAB_LOGIN_REQUIRED，不重试也不等待', async () => {
    const harness = makeHarness({
      plans: [
        {
          ensureLoggedIn: async () => {
            throw new ColabLoginRequiredError('尚未登录 Google 账号。')
          },
        },
      ],
    })
    const started = await harness.manager.startAcquire({
      preferredGpus: ['A100'],
      allowedGpus: ['A100'],
    })
    const final = await waitTerminal(harness.manager, started.jobId)
    expect(final).toMatchObject({
      state: 'failed',
      attempts: 1,
      error: { code: 'COLAB_LOGIN_REQUIRED' },
    })
    expect(harness.calls.driverCreated).toBe(1)
    expect(harness.calls.driverClosed).toBe(1)
    expect(harness.clock.sleepCalls).toEqual([])
    expect(harness.calls.tunnelStopAllReasons).toEqual([])
  })

  it('静默降级到 L4：先停机归零再按随机区间等待，第二次拿到 A100', async () => {
    const harness = makeHarness({
      plans: [
        {
          hardware: 'L4',
          endpoint: 'https://x.tun/m/l4-session',
          disconnect: { attempted: true, disconnected: false, reason: 'menu_disabled' },
        },
        { hardware: 'A100', endpoint: 'https://x.tun/m/a100-session' },
      ],
      random: () => 0.5,
    })
    const started = await harness.manager.startAcquire({
      preferredGpus: ['A100'],
      allowedGpus: ['A100'],
      retryDelayRangeSec: [180, 300],
      maxAttempts: 3,
    })
    const final = await waitTerminal(harness.manager, started.jobId)
    expect(final).toMatchObject({
      state: 'succeeded',
      attempts: 2,
      assignedGpu: 'A100',
      session: 'https://x.tun/m/a100-session',
      nextRetryAt: null,
      error: null,
    })
    expect(harness.calls.tunnelStopAllReasons).toEqual(['runtime_stop'])
    expect(harness.cliState.stopCalls).toEqual(['https://x.tun/m/l4-session'])
    expect(harness.calls.disconnectOutcomes).toEqual([
      { attempted: true, disconnected: false, reason: 'menu_disabled' },
    ])
    expect(harness.clock.sleepCalls).toEqual([240_000])
    expect(harness.calls.driverCreated).toBe(2)
    expect(harness.calls.driverClosed).toBe(2)
  })

  it('单飞互斥：已有任务运行时第二次 acquire 返回 COLAB_ACQUIRE_CONFLICT', async () => {
    let releaseWait: ((value: ColabSession) => void) | undefined
    const harness = makeHarness({
      plans: [
        {
          hardware: 'A100',
          waitConnected: async () =>
            await new Promise<ColabSession>((resolve) => {
              releaseWait = resolve
            }),
        },
      ],
    })
    const first = await harness.manager.startAcquire({
      preferredGpus: ['A100'],
      allowedGpus: ['A100'],
    })
    await waitFor(() => (releaseWait === undefined ? undefined : true), '首次连接进入等待')
    await expect(
      harness.manager.startAcquire({
        preferredGpus: ['A100'],
        allowedGpus: ['A100'],
      }),
    ).rejects.toBeInstanceOf(ColabAcquireConflictError)
    await expect(
      harness.manager.startAcquire({
        preferredGpus: ['A100'],
        allowedGpus: ['A100'],
      }),
    ).rejects.toMatchObject({ code: 'COLAB_ACQUIRE_CONFLICT' })
    releaseWait?.(session('A100', 'https://x.tun/m/a100-session'))
    const final = await waitTerminal(harness.manager, first.jobId)
    expect(final.state).toBe('succeeded')
  })

  it('cancel 在随机等待期间立即终止循环，不再创建第二个驱动', async () => {
    const harness = makeHarness({
      plans: [
        {
          hardware: 'L4',
          endpoint: 'https://x.tun/m/l4-session',
          disconnect: { attempted: true, disconnected: false, reason: 'menu_disabled' },
        },
        { hardware: 'A100' },
      ],
      clockMode: 'manual',
      random: () => 0.5,
    })
    const started = await harness.manager.startAcquire({
      preferredGpus: ['A100'],
      allowedGpus: ['A100'],
      retryDelayRangeSec: [180, 300],
    })
    await waitFor(async () => {
      const view = await harness.manager.getJob(started.jobId)
      return view?.state === 'waiting' ? view : undefined
    }, '任务进入等待')
    expect(harness.clock.pending).toHaveLength(1)
    expect(harness.clock.pending[0]?.ms).toBe(240_000)

    const cancelled = await harness.manager.cancelJob(started.jobId)
    expect(cancelled).toMatchObject({ state: 'cancelled', attempts: 1 })
    await new Promise<void>((resolve) => setImmediate(resolve))
    const final = await harness.manager.getJob(started.jobId)
    expect(final).toMatchObject({
      state: 'cancelled',
      attempts: 1,
      nextRetryAt: null,
      error: { code: 'COMMAND_ABORTED' },
    })
    expect(harness.calls.driverCreated).toBe(1)
    expect(harness.calls.driverClosed).toBe(1)
    expect(harness.calls.connectCount).toBe(1)
  })

  it('停机兜底：网页菜单禁用时用官方 colab stop 清掉会话并确认 0.00/hr', async () => {
    const liveSession = session('L4', 'https://x.tun/m/l4-session')
    const harness = makeHarness({
      plans: [
        {
          disconnect: { attempted: true, disconnected: false, reason: 'menu_disabled' },
        },
      ],
      sessions: [liveSession],
    })
    const result = await harness.manager.stopRuntime()
    expect(result).toMatchObject({
      verified: true,
      sessions: [],
      usage: { usageRatePerHr: 0, activeAssignments: 0 },
      webDisconnect: {
        attempted: true,
        disconnected: false,
        reason: 'menu_disabled',
      },
      fallbackStoppedEndpoints: ['https://x.tun/m/l4-session'],
    })
    expect(result.verifiedAt).toBe('2026-12-24T08:00:00.000+08:00')
    expect(harness.calls.tunnelStopAllReasons).toEqual(['runtime_stop'])
    expect(harness.cliState.stopCalls).toEqual(['https://x.tun/m/l4-session'])
    expect(harness.calls.driverCreated).toBe(1)
    expect(harness.calls.driverClosed).toBe(1)
    expect(harness.clock.sleepCalls).toEqual([])
  })

  it('停机兜底后仍有活跃分配：抛 COLAB_TEARDOWN_ESCALATED，不当作普通失败', async () => {
    const liveSession = session('L4', 'https://x.tun/m/l4-session')
    const harness = makeHarness({
      plans: [
        {
          disconnect: { attempted: true, disconnected: false, reason: 'menu_disabled' },
        },
      ],
      sessions: [liveSession],
      stopShouldClear: false,
      teardownVerifyAttempts: 2,
      teardownVerifyIntervalMs: 10,
    })
    const error: unknown = await harness.manager.stopRuntime().then(
      () => undefined,
      (caught: unknown) => caught,
    )
    expect(error).toBeInstanceOf(ColabTeardownEscalatedError)
    expect(error).toMatchObject({ code: 'COLAB_TEARDOWN_ESCALATED' })
    expect(String((error as Error).message)).toContain('https://x.tun/m/l4-session')
    expect(harness.cliState.stopCalls).toEqual([
      'https://x.tun/m/l4-session',
      'https://x.tun/m/l4-session',
      'https://x.tun/m/l4-session',
    ])
    expect(harness.clock.sleepCalls).toEqual([10])
    expect(harness.calls.driverClosed).toBe(1)
  })
  it('停机前先探测 9358：离线时不创建驱动，直接用官方 colab stop 兜底', async () => {
    const liveSession = session('L4', 'https://x.tun/m/offline-session')
    const harness = makeHarness({
      plans: [],
      sessions: [liveSession],
      probeCdp: async () => false,
    })
    const result = await harness.manager.stopRuntime()
    expect(result).toMatchObject({
      verified: true,
      webDisconnect: {
        attempted: false,
        disconnected: false,
        reason: 'cdp_unreachable',
      },
      fallbackStoppedEndpoints: ['https://x.tun/m/offline-session'],
      usage: { usageRatePerHr: 0, activeAssignments: 0 },
    })
    expect(harness.calls.probeCdpUrls).toEqual(['http://127.0.0.1:9358'])
    expect(harness.calls.driverCreated).toBe(0)
    expect(harness.cliState.stopCalls).toEqual(['https://x.tun/m/offline-session'])
  })

  it('验证轮询中首次 colab stop 失败后会重试并归零', async () => {
    const liveSession = session('L4', 'https://x.tun/m/retry-session')
    const harness = makeHarness({
      plans: [
        {
          disconnect: { attempted: true, disconnected: false, reason: 'menu_disabled' },
        },
      ],
      sessions: [liveSession],
      stopFailures: 1,
      teardownVerifyAttempts: 3,
      teardownVerifyIntervalMs: 10,
    })
    const result = await harness.manager.stopRuntime()
    expect(result).toMatchObject({
      verified: true,
      fallbackStoppedEndpoints: ['https://x.tun/m/retry-session'],
      usage: { usageRatePerHr: 0, activeAssignments: 0 },
    })
    expect(harness.cliState.stopCalls).toEqual([
      'https://x.tun/m/retry-session',
      'https://x.tun/m/retry-session',
    ])
    expect(harness.clock.sleepCalls).toEqual([10])
  })

  it('获取前已有活跃会话时快照 baseline 并传给 waitConnected', async () => {
    const oldSession = session('L4', 'https://x.tun/m/old-session')
    const harness = makeHarness({
      plans: [
        {
          waitConnected: async (input) => {
            expect(input.existingEndpoints).toEqual([oldSession.endpoint])
            return session('A100', 'https://x.tun/m/new-session')
          },
        },
      ],
      sessions: [oldSession],
    })
    const started = await harness.manager.startAcquire({
      preferredGpus: ['A100'],
      allowedGpus: ['A100'],
    })
    const final = await waitTerminal(harness.manager, started.jobId)
    expect(final).toMatchObject({
      state: 'succeeded',
      session: 'https://x.tun/m/new-session',
    })
    expect(harness.calls.waitInputs[0]?.existingEndpoints).toEqual([oldSession.endpoint])
    expect(harness.calls.waitInputs[0]?.signal).toBeDefined()
  })

  it('未分类系统错误只暴露 UNEXPECTED，不把 ECONNREFUSED 当作错误码返回', async () => {
    const harness = makeHarness({
      plans: [
        {
          waitConnected: async () => {
            throw Object.assign(new Error('connect failed with ECONNREFUSED'), {
              code: 'ECONNREFUSED',
            })
          },
        },
      ],
    })
    const started = await harness.manager.startAcquire({
      preferredGpus: ['A100'],
      allowedGpus: ['A100'],
    })
    const final = await waitTerminal(harness.manager, started.jobId)
    expect(final).toMatchObject({
      state: 'failed',
      error: { code: 'UNEXPECTED' },
    })
    expect(harness.calls.driverClosed).toBe(1)
  })

  it('连接等待中取消：立即停止后续 sessions 轮询并关闭驱动', async () => {
    const cliState = makeCli([])
    const clock = makeClock('manual')
    const pageProbe: ColabPageProbe = {
      ...probe,
      pageConnected: false,
      acceleratorOptions: [
        { value: 'A100', label: 'A100', checked: true, disabled: false },
      ],
      highRamPresent: true,
      highRamChecked: true,
    }
    let closedCount = 0
    const channel: ConsoleChannel = {
      goto: async () => undefined,
      currentUrl: async () => pageProbe.url,
      evaluate: async <Result>(script: string) =>
        (script.includes('colab-external-homepage') ? 'notebook' : pageProbe) as unknown as Result,
      click: async () => undefined,
      type: async () => undefined,
      clickAndWaitForResponse: async () => false,
      countVisible: async () => 0,
      waitFor: async () => undefined,
      waitForGone: async () => undefined,
      screenshot: async () => undefined,
      close: async () => {
        closedCount += 1
      },
    }
    const driver = createColabWebDriver({ channel, config, clock })
    const manager = createColabRuntimeManager({
      config,
      cli: cliState.cli,
      createDriver: async () => driver,
      clock,
      connectPollIntervalMs: 1_000,
      connectTimeoutMs: 60_000,
      probeCdp: async () => true,
    })
    const started = await manager.startAcquire({
      preferredGpus: ['A100'],
      allowedGpus: ['A100'],
    })
    await waitFor(
      () =>
        clock.pending.length > 0 && cliState.listCalls >= 2
          ? true
          : undefined,
      '进入等待连接轮询',
    )
    const callsBeforeCancel = cliState.listCalls
    const cancelled = await manager.cancelJob(started.jobId)
    expect(cancelled).toMatchObject({ state: 'cancelled' })
    expect(closedCount).toBe(1)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(cliState.listCalls).toBe(callsBeforeCancel)
    const final = await waitFor(async () => {
      const view = await manager.getJob(started.jobId)
      return view?.error !== null && view?.error !== undefined ? view : undefined
    }, '取消收口')
    expect(final).toMatchObject({
      state: 'cancelled',
      error: { code: 'COMMAND_ABORTED' },
    })
    expect(closedCount).toBe(1)
  })

  it('close 中止活跃任务、强制关闭驱动并等待收敛', async () => {
    const cliState = makeCli([])
    const clock = makeClock('manual')
    const pageProbe: ColabPageProbe = {
      ...probe,
      pageConnected: false,
      acceleratorOptions: [
        { value: 'A100', label: 'A100', checked: true, disabled: false },
      ],
      highRamPresent: true,
      highRamChecked: true,
    }
    let closedCount = 0
    const channel: ConsoleChannel = {
      goto: async () => undefined,
      currentUrl: async () => pageProbe.url,
      evaluate: async <Result>(script: string) =>
        (script.includes('colab-external-homepage') ? 'notebook' : pageProbe) as unknown as Result,
      click: async () => undefined,
      type: async () => undefined,
      clickAndWaitForResponse: async () => false,
      countVisible: async () => 0,
      waitFor: async () => undefined,
      waitForGone: async () => undefined,
      screenshot: async () => undefined,
      close: async () => {
        closedCount += 1
      },
    }
    const driver = createColabWebDriver({ channel, config, clock })
    const manager = createColabRuntimeManager({
      config,
      cli: cliState.cli,
      createDriver: async () => driver,
      clock,
      connectPollIntervalMs: 1_000,
      connectTimeoutMs: 60_000,
      probeCdp: async () => true,
      closeWaitTimeoutMs: 200,
    })
    const started = await manager.startAcquire({
      preferredGpus: ['A100'],
      allowedGpus: ['A100'],
    })
    await waitFor(
      () =>
        clock.pending.length > 0 && cliState.listCalls >= 2
          ? true
          : undefined,
      '进入等待连接轮询',
    )
    const callsBeforeClose = cliState.listCalls
    await manager.close()
    expect(closedCount).toBe(1)
    expect(cliState.listCalls).toBe(callsBeforeClose)
    expect(await manager.getJob(started.jobId)).toMatchObject({
      state: 'cancelled',
      error: { code: 'COMMAND_ABORTED' },
    })
  })

})
