import { describe, expect, it } from 'vitest'
import { shouldEnterIdleBackoff } from './idle-guard.js'

/**
 * 空闲退避判据。
 *
 * 判据（ADR-0003 第 13 条）：active 计划、进行中的 run、running 实例，
 * 三者都没有才退避。任一项存在都必须保持 5 分钟一轮。
 */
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
