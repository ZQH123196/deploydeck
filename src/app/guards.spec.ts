import { describe, expect, it } from 'vitest'
import { ConfigError } from '../errors.js'
import { createFixture } from '../test-support/fixture.js'
import { createPlan } from './plans.js'
import { getGuardsStatus } from './guards.js'
import { shouldEnterIdleBackoff } from './idle-guard.js'

describe('idle-guard：空闲退避判据', () => {
  it('三者都没有时退避', () => {
    expect(
      shouldEnterIdleBackoff({
        activePlanCount: 0,
        hasInProgressRun: false,
        hasRunningInstance: false,
      }),
    ).toBe(true)
  })

  it('有进行中的 run 时不退避', () => {
    expect(
      shouldEnterIdleBackoff({
        activePlanCount: 0,
        hasInProgressRun: true,
        hasRunningInstance: false,
      }),
    ).toBe(false)
  })

  it('有 active 计划时不退避', () => {
    expect(
      shouldEnterIdleBackoff({
        activePlanCount: 1,
        hasInProgressRun: false,
        hasRunningInstance: false,
      }),
    ).toBe(false)
  })

  it('有 running 实例时不退避', () => {
    expect(
      shouldEnterIdleBackoff({
        activePlanCount: 0,
        hasInProgressRun: false,
        hasRunningInstance: true,
      }),
    ).toBe(false)
  })
})

describe('guard 运行时：once 与服务共用实现', () => {
  it('runPlanGuardOnce 跑一轮并关闭过期且无实例的计划', async () => {
    const { runPlanGuardOnce } = await import('./plan-guard.js')
    const fixture = await createFixture()
    const created = await createPlan(fixture.deps, { profileId: 'asyncproxy-dev' })
    fixture.clock.advanceMinutes(120)

    const report = await runPlanGuardOnce(fixture.deps)
    expect(report.activePlanCount).toBe(1)
    expect(report.expiredPlanIds).toContain(created.plan.id)
    expect(report.closedPlanIds).toContain(created.plan.id)
    expect((await fixture.readPlan(created.plan.id)).state).toBe('closed')
  })

  it('runPlanGuardOnce 缺余额阈值时抛 ConfigError，不猜默认值', async () => {
    const { runPlanGuardOnce } = await import('./plan-guard.js')
    const fixture = await createFixture({ balanceConfigMissing: true })
    await expect(runPlanGuardOnce(fixture.deps)).rejects.toBeInstanceOf(ConfigError)
  })

  it('runIdleGuardOnce 只读巡检一轮并返回归属报告', async () => {
    const { runIdleGuardOnce } = await import('./idle-guard.js')
    const fixture = await createFixture()
    const round = await runIdleGuardOnce(fixture.deps)
    expect(round.hadRunningInstance).toBe(false)
    expect(round.report.instances.length).toBeGreaterThanOrEqual(0)
    expect(fixture.provider.calls).toContain('listInstances')
  })

  it('getGuardsStatus 只读报告配置错误，不打开浏览器也不改变状态', async () => {
    const fixture = await createFixture({ balanceConfigMissing: true })
    const status = await getGuardsStatus(fixture.deps, { planGuardEnabled: false })
    expect(status.planGuard.enabled).toBe(false)
    expect(status.planGuard.configValid).toBe(false)
    expect(status.planGuard.configError).toContain('DEPLOYDECK_BALANCE_WARN_BELOW_YUAN')
    expect(status.idleGuard.configValid).toBe(true)
    expect(status.planGuard.mutationEndpoints).toBe(true)
    expect(status.idleGuard.mutationEndpoints).toBe(true)
    expect(fixture.provider.calls).toEqual([])
  })

  it('idle-guard 常驻循环把租约 signal 传给每轮 provider，并在轮末关闭会话', async () => {
    const { runIdleGuardServiceLoop } = await import('./idle-guard.js')
    const fixture = await createFixture()
    const signals: Array<AbortSignal | undefined> = []
    let closed = 0
    const stopError = new Error('测试停止循环')
    const deps = {
      ...fixture.deps,
      clock: {
        ...fixture.clock,
        sleep: async (): Promise<void> => {
          throw stopError
        },
      },
      openProvider: async (options: {
        readonly logDir: string
        readonly abortSignal?: AbortSignal
      }) => {
        signals.push(options.abortSignal)
        return {
          provider: fixture.provider,
          close: async (): Promise<void> => {
            closed += 1
          },
        }
      },
    }
    const signal = new AbortController().signal

    await expect(
      runIdleGuardServiceLoop(deps, {
        withPageLease: async (action) => await action(signal),
      }),
    ).rejects.toBe(stopError)

    expect(signals).toEqual([signal])
    expect(closed).toBe(1)
  })

  it('plan-guard 常驻循环把租约 signal 传给每轮 provider，并在轮末关闭会话', async () => {
    const { runPlanGuardServiceLoop } = await import('./plan-guard.js')
    const fixture = await createFixture()
    const signals: Array<AbortSignal | undefined> = []
    let closed = 0
    const stopError = new Error('测试停止循环')
    const deps = {
      ...fixture.deps,
      clock: {
        ...fixture.clock,
        sleep: async (): Promise<void> => {
          throw stopError
        },
      },
      openProvider: async (options: {
        readonly logDir: string
        readonly abortSignal?: AbortSignal
      }) => {
        signals.push(options.abortSignal)
        return {
          provider: fixture.provider,
          close: async (): Promise<void> => {
            closed += 1
          },
        }
      },
    }
    const signal = new AbortController().signal

    await expect(
      runPlanGuardServiceLoop(deps, {
        intervalMinutes: 5,
        withPageLease: async (action) => await action(signal),
      }),
    ).rejects.toBe(stopError)

    expect(signals).toEqual([signal])
    expect(closed).toBe(1)
  })
})
