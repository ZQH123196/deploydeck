import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ColabApi } from '../colab/service.js'
import type { RestApi } from './rest-api.js'
import { startHttpService, type ServiceHandle } from './server.js'

const handles: ServiceHandle[] = []

afterEach(async () => {
  await Promise.all(handles.splice(0).map(async (handle) => await handle.close()))
})

function fakeColabApi(): ColabApi & { readonly close: ReturnType<typeof vi.fn> } {
  return {
    getUsage: async () => ({ balanceCu: 984.65, usageRatePerHr: 0, activeAssignments: 0 }),
    getStatus: async () => ({
      cdpPort: 9358,
      cdpReachable: false,
      signedIn: false,
      loginRequired: true,
      colabUrl: 'https://colab.research.google.com/',
      proxyUrl: 'http://127.0.0.1:10808',
      chromeProfileDir: 'C:\\colab-profile',
      loginCommand: 'chrome.exe --remote-debugging-port=9358',
    }),
    probe: async () => {
      throw new Error('本用例不探活')
    },
    startTunnel: async () => {
      throw new Error('本用例不建隧道')
    },
    listTunnels: async () => ({ tunnels: [] }),
    stopTunnel: async () => {
      throw new Error('本用例不停隧道')
    },
    startAcquire: async () => {
      throw new Error('本用例不分卡')
    },
    getAcquire: async () => {
      throw new Error('本用例不查询分卡')
    },
    cancelAcquire: async () => {
      throw new Error('本用例不取消分卡')
    },
    stopRuntime: async () => {
      throw new Error('本用例不停机')
    },
    openFile: async () => {
      throw new Error('本用例不下载文件')
    },
    close: vi.fn(async () => undefined),
  }
}

describe('服务装配：AutoDL 与 Colab 子系统共存', () => {
  it('同时注册 /v1/health、AutoDL 路由与 /v1/colab/*，关闭时清理 Colab', async () => {
    const closeCalls: string[] = []
    const fakeApi = {
      listProfiles: async () => ({ profiles: [] }),
      close: vi.fn(async () => {
        closeCalls.push('api')
      }),
    } as unknown as RestApi
    const colab = fakeColabApi()
    colab.close.mockImplementation(async () => {
      closeCalls.push('colab')
    })
    const handle = await startHttpService({
      host: '127.0.0.1',
      port: 0,
      meta: { version: 'test', startedAt: '2026-12-24T08:00:00+08:00' },
      api: fakeApi,
      colab,
    })
    handles.push(handle)

    const health = await fetch(`${handle.url}/v1/health`)
    expect(health.status).toBe(200)
    expect(await health.json()).toMatchObject({ status: 'ok', version: 'test' })

    const profiles = await fetch(`${handle.url}/v1/profiles`)
    expect(profiles.status).toBe(200)
    expect(await profiles.json()).toEqual({ profiles: [] })

    const usage = await fetch(`${handle.url}/v1/colab/usage`)
    expect(usage.status).toBe(200)
    expect(await usage.json()).toEqual({
      balanceCu: 984.65,
      usageRatePerHr: 0,
      activeAssignments: 0,
    })

    const status = await fetch(`${handle.url}/v1/colab/status`)
    expect(status.status).toBe(200)
    expect(await status.json()).toMatchObject({ cdpReachable: false, loginRequired: true })

    await handle.close()
    handles.pop()
    expect(closeCalls).toEqual(['api', 'colab'])
  })
})
