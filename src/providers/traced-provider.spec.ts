import { describe, expect, it } from 'vitest'
import type { Provider } from './provider.js'
import { withTracedProvider } from './traced-provider.js'
import type { ConsoleTracer } from '../console/trace.js'

function fakeProvider(): { provider: Provider; calls: string[] } {
  const calls: string[] = []
  const provider: Provider = {
    id: 'fake',
    capabilities: {
      create: true,
      powerCycle: true,
      noGpuMode: false,
      timedShutdown: true,
      accessInfo: true,
      imageSnapshot: false,
      clone: true,
      proCreate: false,
    },
    listInstances: async () => {
      calls.push('listInstances')
      return []
    },
    powerOn: async (instanceId, mode) => {
      calls.push(`powerOn:${instanceId}:${mode}`)
      return { ok: true, instanceId }
    },
    powerOff: async (instanceId) => {
      calls.push(`powerOff:${instanceId}`)
    },
    readCloneQuota: async (instanceId) => {
      calls.push(`readCloneQuota:${instanceId}`)
      return 3
    },
    clone: async (request) => {
      calls.push(`clone:${request.sourceInstanceId}`)
      return { instanceId: 'new', sourceInstanceId: request.sourceInstanceId }
    },
    readPriceQuote: async (instanceId, ttlMinutes) => {
      calls.push(`readPriceQuote:${instanceId}:${String(ttlMinutes)}`)
      throw new Error('not used')
    },
    setTimedShutdown: async (instanceId, shutdownAt) => {
      calls.push(`setTimedShutdown:${instanceId}:${shutdownAt}`)
      return { serverTime: '2026-01-01T00:00:00+08:00', shutdownAt }
    },
    clearTimedShutdown: async (instanceId) => {
      calls.push(`clearTimedShutdown:${instanceId}`)
    },
    readBalance: async () => {
      calls.push('readBalance')
      return 12.5
    },
    destroy: async (instanceId) => {
      calls.push(`destroy:${instanceId}`)
      return { state: 'gone' }
    },
    waitUntilReady: async (instanceId, timeoutMs) => {
      calls.push(`waitUntilReady:${instanceId}:${String(timeoutMs)}`)
    },
    listImages: async () => {
      calls.push('listImages')
      return []
    },
    getImage: async (imageUuid) => {
      calls.push(`getImage:${imageUuid}`)
      throw new Error('not used')
    },
    saveImage: async (request) => {
      calls.push(`saveImage:${request.instanceId}`)
      throw new Error('not used')
    },
    waitForImage: async (imageUuid) => {
      calls.push(`waitForImage:${imageUuid}`)
      throw new Error('not used')
    },
    createProInstance: async (request) => {
      calls.push(`createProInstance:${request.imageUuid}`)
      throw new Error('not used')
    },
    exec: async (instanceId, command, options) => {
      calls.push(`exec:${instanceId}:${command}:${String(options.timeoutSeconds)}`)
      return {
        exitCode: 0,
        stdoutTail: '',
        stderrTail: '',
        stdoutBytes: 0,
        stderrBytes: 0,
        durationMs: 1,
        timedOut: false,
      }
    },
  }
  return { provider, calls }
}

function recordingTracer(): { tracer: ConsoleTracer; scopes: string[] } {
  const scopes: string[] = []
  const tracer: ConsoleTracer = {
    enabled: true,
    active: false,
    begin: async () => undefined,
    finish: async () => undefined,
    run: async <Result>(label: string, work: () => Promise<Result>): Promise<Result> => {
      scopes.push(label)
      return await work()
    },
    group: async <Result>(_name: string, work: () => Promise<Result>): Promise<Result> => await work(),
  }
  return { tracer, scopes }
}

describe('withTracedProvider：每次 provider 调用都有可命名的 trace 范围', () => {
  it('关闭录制时返回原 provider', () => {
    const { provider } = fakeProvider()
    const tracer: ConsoleTracer = {
      enabled: false,
      active: false,
      begin: async () => undefined,
      finish: async () => undefined,
      run: async (_label, work) => await work(),
      group: async (_name, work) => await work(),
    }
    expect(withTracedProvider(provider, tracer)).toBe(provider)
  })

  it('每个 provider 方法在对应的 trace 范围内转发，参数与结果不变', async () => {
    const { provider, calls } = fakeProvider()
    const { tracer, scopes } = recordingTracer()
    const traced = withTracedProvider(provider, tracer)

    expect(await traced.listInstances()).toEqual([])
    await traced.powerOn('inst-1', 'no-gpu')
    await traced.powerOff('inst-1')
    expect(await traced.readCloneQuota('inst-1')).toBe(3)
    expect(await traced.clone({ sourceInstanceId: 'inst-1' } as never)).toEqual({
      instanceId: 'new',
      sourceInstanceId: 'inst-1',
    })
    await expect(traced.readPriceQuote('inst-1', 30)).rejects.toThrow('not used')
    expect(
      await traced.setTimedShutdown('inst-1', '2026-01-01T02:00:00+08:00'),
    ).toEqual({
      serverTime: '2026-01-01T00:00:00+08:00',
      shutdownAt: '2026-01-01T02:00:00+08:00',
    })
    await traced.clearTimedShutdown('inst-1')
    expect(await traced.readBalance()).toBe(12.5)
    expect(await traced.destroy('inst-1')).toEqual({ state: 'gone' })
    await traced.waitUntilReady('inst-1', 5000)
    expect(await traced.exec('inst-1', 'true', { logPath: '/tmp/a', timeoutSeconds: 10 })).toMatchObject({
      exitCode: 0,
    })

    expect(scopes).toEqual([
      'provider.listInstances',
      'provider.powerOn',
      'provider.powerOff',
      'provider.readCloneQuota',
      'provider.clone',
      'provider.readPriceQuote',
      'provider.setTimedShutdown',
      'provider.clearTimedShutdown',
      'provider.readBalance',
      'provider.destroy',
      'provider.waitUntilReady',
      'provider.exec',
    ])
    expect(calls).toContain('exec:inst-1:true:10')
  })
})
