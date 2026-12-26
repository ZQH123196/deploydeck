import { request as httpRequest } from 'node:http'
import { PassThrough, Readable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ColabApi } from '../colab/service.js'
import { createColabService } from '../colab/service.js'
import type { ColabCliPort, ColabUsage } from '../colab/cli.js'
import type { ColabWebDriver, ColabPageProbe } from '../colab/page.js'
import type {
  ColabAcquireJobView,
  ColabRuntimeManager,
  ColabStopResult,
} from '../colab/runtime.js'
import type { ColabTunnelManager } from '../colab/tunnels.js'
import { createColabFilesClient, type ColabFilesClient } from '../colab/files-proxy.js'
import {
  ColabAcquireConflictError,
  ColabAcquireExhaustedError,
  ColabFilesProxyError,
  ColabSessionNotFoundError,
  ColabTeardownEscalatedError,
} from '../errors.js'
import { startHttpService, type ServiceHandle } from './server.js'

const handles: ServiceHandle[] = []

afterEach(async () => {
  await Promise.all(handles.splice(0).map(async (handle) => await handle.close()))
})

const usage: ColabUsage = { balanceCu: 1032.63, usageRatePerHr: 13.1, activeAssignments: 1 }

function makeCli(overrides: Partial<ColabCliPort> = {}): ColabCliPort {
  return {
    getUsage: vi.fn(async () => usage),
    listSessions: vi.fn(async () => []),
    stopSession: vi.fn(async () => undefined),
    ...overrides,
  }
}

function probe(overrides: Partial<ColabPageProbe> = {}): ColabPageProbe {
  return {
    url: 'https://colab.research.google.com/',
    title: 'Colab',
    readyState: 'complete',
    signInVisible: false,
    accountMarkerVisible: true,
    pageConnected: false,
    disconnectMenuItemPresent: false,
    disconnectDisabled: false,
    acceleratorOptions: [],
    highRamPresent: false,
    highRamChecked: false,
    ...overrides,
  }
}

function makeDriver(probeResult: ColabPageProbe) {
  const calls: string[] = []
  const driver: ColabWebDriver = {
    open: async () => {
      calls.push('open')
    },
    readProbe: async () => probeResult,
    ensureLoggedIn: async () => undefined,
    selectRuntime: async () => ({ selectedGpu: 'A100' }),
    connect: async () => undefined,
    waitConnected: async () => {
      throw new Error('本用例不连接')
    },
    disconnectAndDeleteRuntime: async () => ({
      attempted: true,
      disconnected: true,
      reason: null,
    }),
    close: async () => {
      calls.push('close')
    },
  }
  return { driver, calls }
}

describe('Colab 路由与只读查询', () => {
  it('GET /v1/colab/usage 走纯 CLI 只读，不调用页面驱动', async () => {
    const cli = makeCli()
    const createDriver = vi.fn(async () => makeDriver(probe()).driver)
    const colab = createColabService({
      config: {
        cdpPort: 9358,
        chromeProfileDir: 'C:\\colab-profile',
        proxyUrl: 'http://127.0.0.1:10808',
        cliBin: 'colab',
        colabUrl: 'https://colab.research.google.com/',
        stateDir: '/state/colab',
        tunnelStateDir: '/state/colab/tunnels',
        cliTimeoutMs: 10_000,
      },
      cli,
      createDriver,
    })
    const handle = await startHttpService({
      host: '127.0.0.1',
      port: 0,
      meta: { version: 'test', startedAt: '2026-12-24T08:00:00+08:00' },
      colab,
    })
    handles.push(handle)

    const response = await fetch(`${handle.url}/v1/colab/usage`)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual(usage)
    expect(cli.getUsage).toHaveBeenCalledOnce()
    expect(createDriver).not.toHaveBeenCalled()
  })

  it('GET /v1/colab/status 9358 不可达时不启动浏览器，返回干净登录命令', async () => {
    const cli = makeCli()
    const createDriver = vi.fn(async () => makeDriver(probe()).driver)
    const colab = createColabService({
      config: {
        cdpPort: 9358,
        chromeProfileDir: 'C:\\Users\\ZQH12\\AppData\\Local\\colab-web\\chrome-profile',
        proxyUrl: 'http://127.0.0.1:10808',
        cliBin: 'colab',
        colabUrl: 'https://colab.research.google.com/',
        stateDir: '/state/colab',
        tunnelStateDir: '/state/colab/tunnels',
        cliTimeoutMs: 10_000,
      },
      cli,
      createDriver,
      probeCdp: async () => false,
    })
    const handle = await startHttpService({
      host: '127.0.0.1',
      port: 0,
      meta: { version: 'test', startedAt: '2026-12-24T08:00:00+08:00' },
      colab,
    })
    handles.push(handle)

    const response = await fetch(`${handle.url}/v1/colab/status`)
    expect(response.status).toBe(200)
    const body = (await response.json()) as Record<string, unknown>
    expect(body).toMatchObject({
      cdpPort: 9358,
      cdpReachable: false,
      signedIn: false,
      loginRequired: true,
      proxyUrl: 'http://127.0.0.1:10808',
    })
    expect(String(body['loginCommand'])).toContain('--remote-debugging-port=9358')
    expect(String(body['loginCommand'])).toContain('--proxy-server=http://127.0.0.1:10808')
    expect(String(body['loginCommand'])).toContain(
      '--user-data-dir=C:\\Users\\ZQH12\\AppData\\Local\\colab-web\\chrome-profile',
    )
    expect(String(body['loginCommand'])).not.toContain('--headless=new')
    expect(String(body['loginCommand'])).not.toContain('--enable-automation')
    expect(createDriver).not.toHaveBeenCalled()
  })

  it('GET /v1/colab/status 已登录时关闭驱动且不返回登录命令', async () => {
    const { driver, calls } = makeDriver(probe())
    const colab = createColabService({
      config: {
        cdpPort: 9358,
        chromeProfileDir: 'C:\\colab-profile',
        proxyUrl: 'http://127.0.0.1:10808',
        cliBin: 'colab',
        colabUrl: 'https://colab.research.google.com/',
        stateDir: '/state/colab',
        tunnelStateDir: '/state/colab/tunnels',
        cliTimeoutMs: 10_000,
      },
      cli: makeCli(),
      createDriver: async () => driver,
      probeCdp: async () => true,
    })
    const handle = await startHttpService({
      host: '127.0.0.1',
      port: 0,
      meta: { version: 'test', startedAt: '2026-12-24T08:00:00+08:00' },
      colab,
    })
    handles.push(handle)
    const body = (await (await fetch(`${handle.url}/v1/colab/status`)).json()) as Record<string, unknown>
    expect(body).toMatchObject({ cdpReachable: true, signedIn: true, loginRequired: false, loginCommand: null })
    expect(calls).toEqual(['open', 'close'])
  })
})

describe('Colab 错误码 HTTP 映射', () => {
  it('统一错误体保留 Colab 错误码并按类别映射状态', async () => {
    const colab: ColabApi = {
      getUsage: async () => {
        const { ColabCliUnavailableError } = await import('../errors.js')
        throw new ColabCliUnavailableError('找不到 colab')
      },
      getStatus: async () => {
        const { ColabLoginRequiredError } = await import('../errors.js')
        throw new ColabLoginRequiredError('未登录')
      },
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
      close: async () => undefined,
    }
    const handle = await startHttpService({
      host: '127.0.0.1',
      port: 0,
      meta: { version: 'test', startedAt: '2026-12-24T08:00:00+08:00' },
      colab,
    })
    handles.push(handle)
    const unavailable = await fetch(`${handle.url}/v1/colab/usage`)
    expect(unavailable.status).toBe(503)
    expect(await unavailable.json()).toMatchObject({ error: { code: 'COLAB_CLI_UNAVAILABLE' } })
    const login = await fetch(`${handle.url}/v1/colab/status`)
    expect(login.status).toBe(503)
    expect(await login.json()).toMatchObject({ error: { code: 'COLAB_LOGIN_REQUIRED' } })
  })
})


describe('Colab 探活与隧道路由', () => {
  const sampleTunnel = {
    tunnelId: 'colab-tunnel-1',
    session: 'https://x.tun/m/abc',
    state: 'open' as const,
    openedAt: '2026-12-24T08:00:00+08:00',
    closedAt: null,
    closeReason: null,
    error: null,
    forwards: [
      {
        remotePort: 6006,
        localPort: 26006,
        queueHttp: true,
        internalPort: 41001,
        stats: {
          activeWs: 0,
          activeHttp: 0,
          queued: 0,
          totalHttp: 0,
          totalDownload: 0,
          directFilesActive: 0,
          directFilesQueued: 0,
          directFilesTotal: 0,
          directFilesBytes: 0,
          directFilesErrors: 0,
        },
        directFilesRoutes: [],
      },
    ],
    controlSocketPath: '/state/colab/tunnels/colab-tunnel-1.sock',
    links: {
      self: '/v1/colab/tunnels/colab-tunnel-1',
      stop: '/v1/colab/tunnels/colab-tunnel-1/stop',
    },
  }

  function makeService() {
    const probeCalls: unknown[] = []
    const startCalls: unknown[] = []
    const stopCalls: string[] = []
    const tunnelManager = {
      probe: async (input: { readonly session?: string }) => {
        probeCalls.push(input)
        return {
          session: input.session ?? 'auto',
          reachable: true as const,
          gpuModel: 'NVIDIA A100-SXM4-80GB',
          vramMiB: 81920,
          contentFreeBytes: 123456,
          durationMs: 12,
        }
      },
      startTunnel: async (input: unknown) => {
        startCalls.push(input)
        return sampleTunnel
      },
      listTunnels: () => [sampleTunnel],
      stopTunnel: async (tunnelId: string) => {
        stopCalls.push(tunnelId)
        if (tunnelId === 'missing') return null
        return { ...sampleTunnel, state: 'closed' as const, closeReason: 'requested' }
      },
      stopAll: async () => undefined,
      close: async () => undefined,
    }
    const colab = createColabService({
      config: {
        cdpPort: 9358,
        chromeProfileDir: 'C:\\colab-profile',
        proxyUrl: 'http://127.0.0.1:10808',
        cliBin: 'colab',
        colabUrl: 'https://colab.research.google.com/',
        stateDir: '/state/colab',
        tunnelStateDir: '/state/colab/tunnels',
        cliTimeoutMs: 10_000,
      },
      cli: makeCli(),
      tunnelManager,
    })
    return { colab, probeCalls, startCalls, stopCalls, tunnelManager }
  }

  it('probe / tunnels / list / stop 路由字段校验与响应码', async () => {
    const { colab, probeCalls, startCalls, stopCalls, tunnelManager } = makeService()
    const handle = await startHttpService({
      host: '127.0.0.1',
      port: 0,
      meta: { version: 'test', startedAt: '2026-12-24T08:00:00+08:00' },
      colab,
    })
    handles.push(handle)

    const probe = await fetch(`${handle.url}/v1/colab/probe`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session: 'https://x.tun/m/abc' }),
    })
    expect(probe.status).toBe(200)
    expect(await probe.json()).toMatchObject({
      session: 'https://x.tun/m/abc',
      reachable: true,
      gpuModel: 'NVIDIA A100-SXM4-80GB',
      vramMiB: 81920,
      contentFreeBytes: 123456,
    })
    expect(probeCalls).toEqual([{ session: 'https://x.tun/m/abc' }])

    const created = await fetch(`${handle.url}/v1/colab/tunnels`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        session: 'https://x.tun/m/abc',
        forwards: [
          { remotePort: 6006, localPort: 26006, queueHttp: true },
          { remotePort: 6008, localPort: 26008 },
        ],
        maxHttpConcurrency: 3,
      }),
    })
    expect(created.status).toBe(201)
    expect(created.headers.get('location')).toBe('/v1/colab/tunnels/colab-tunnel-1')
    expect(await created.json()).toMatchObject({ tunnelId: 'colab-tunnel-1', state: 'open' })
    expect(startCalls).toEqual([
      {
        session: 'https://x.tun/m/abc',
        forwards: [
          { remotePort: 6006, localPort: 26006, queueHttp: true },
          { remotePort: 6008, localPort: 26008 },
        ],
        maxHttpConcurrency: 3,
      },
    ])

    const list = await fetch(`${handle.url}/v1/colab/tunnels`)
    expect(list.status).toBe(200)
    expect(await list.json()).toMatchObject({ tunnels: [{ tunnelId: 'colab-tunnel-1' }] })

    const stopped = await fetch(`${handle.url}/v1/colab/tunnels/colab-tunnel-1/stop`, {
      method: 'POST',
    })
    expect(stopped.status).toBe(200)
    expect(await stopped.json()).toMatchObject({ state: 'closed', closeReason: 'requested' })
    expect(stopCalls).toEqual(['colab-tunnel-1'])

    const missing = await fetch(`${handle.url}/v1/colab/tunnels/missing/stop`, { method: 'POST' })
    expect(missing.status).toBe(404)
    expect(await missing.json()).toMatchObject({ error: { code: 'COLAB_TUNNEL_NOT_FOUND' } })

    const badBody = await fetch(`${handle.url}/v1/colab/tunnels`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session: 's', forwards: [], extra: 1 }),
    })
    expect(badBody.status).toBe(400)
    expect(await badBody.json()).toMatchObject({ error: { code: 'CONFIG_INVALID' } })

    const badContentType = await fetch(`${handle.url}/v1/colab/tunnels`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: '{}',
    })
    expect(badContentType.status).toBe(415)

    // 服务关闭经 Colab close 钩子清理隧道管理器。
    const closeSpy = vi.spyOn(tunnelManager, 'close')
    await handle.close()
    handles.pop()
    expect(closeSpy).toHaveBeenCalledOnce()
  })
})


describe('Colab 分卡与停机路由', () => {
  const job: ColabAcquireJobView = {
    jobId: 'job-abc',
    state: 'pending',
    startedAt: '2026-12-24T08:00:00.000+08:00',
    finishedAt: null,
    preferredGpus: ['A100'],
    allowedGpus: ['A100'],
    highRam: true,
    maxAttempts: 6,
    attempts: 0,
    retryDelayRangeSec: [180, 300],
    nextRetryAt: null,
    selectedGpu: null,
    assignedGpu: null,
    session: null,
    cancelRequestedAt: null,
    error: null,
    links: {
      self: '/v1/colab/runtime/jobs/job-abc',
      cancel: '/v1/colab/runtime/jobs/job-abc/cancel',
    },
  }
  const stopped: ColabStopResult = {
    verified: true,
    sessions: [],
    usage: { balanceCu: 984.65, usageRatePerHr: 0, activeAssignments: 0 },
    webDisconnect: { attempted: true, disconnected: true, reason: null },
    fallbackStoppedEndpoints: [],
    verifiedAt: '2026-12-24T08:05:00.000+08:00',
  }

  function makeService() {
    const startCalls: unknown[] = []
    const stopCalls: number[] = []
    const runtimeManager: ColabRuntimeManager & {
      startAcquire: ReturnType<typeof vi.fn>
      getJob: ReturnType<typeof vi.fn>
      cancelJob: ReturnType<typeof vi.fn>
      stopRuntime: ReturnType<typeof vi.fn>
      close: ReturnType<typeof vi.fn>
    } = {
      startAcquire: vi.fn(async (input: unknown) => {
        startCalls.push(input)
        return job
      }),
      getJob: vi.fn(async (jobId: string) => (jobId === job.jobId ? job : null)),
      cancelJob: vi.fn(async (jobId: string) =>
        jobId === job.jobId ? { ...job, state: 'cancelled' as const } : null,
      ),
      stopRuntime: vi.fn(async () => {
        stopCalls.push(1)
        return stopped
      }),
      close: vi.fn(async () => undefined),
    }
    const tunnelManager: ColabTunnelManager = {
      probe: async () => {
        throw new Error('本用例不探活')
      },
      startTunnel: async () => {
        throw new Error('本用例不建隧道')
      },
      listTunnels: () => [],
      stopTunnel: async () => null,
      stopAll: async () => undefined,
      close: vi.fn(async () => undefined),
    }
    const colab = createColabService({
      config: {
        cdpPort: 9358,
        chromeProfileDir: 'C:\\colab-profile',
        proxyUrl: 'http://127.0.0.1:10808',
        cliBin: 'colab',
        colabUrl: 'https://colab.research.google.com/',
        stateDir: '/state/colab',
        tunnelStateDir: '/state/colab/tunnels',
        cliTimeoutMs: 10_000,
      },
      cli: makeCli(),
      tunnelManager,
      runtimeManager,
    })
    return { colab, runtimeManager, tunnelManager, startCalls, stopCalls }
  }

  it('acquire/get/cancel/stop 路由状态码、Location 与参数校验', async () => {
    const { colab, runtimeManager, startCalls, stopCalls } = makeService()
    const handle = await startHttpService({
      host: '127.0.0.1',
      port: 0,
      meta: { version: 'test', startedAt: '2026-12-24T08:00:00+08:00' },
      colab,
    })
    handles.push(handle)

    const acquireBody = {
      preferredGpus: ['A100', 'L4'],
      allowedGpus: ['A100'],
      highRam: true,
      maxAttempts: 3,
      retryDelayRangeSec: [180, 300],
    }
    const acquired = await fetch(`${handle.url}/v1/colab/runtime/acquire`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(acquireBody),
    })
    expect(acquired.status).toBe(202)
    expect(acquired.headers.get('location')).toBe(job.links.self)
    expect(await acquired.json()).toMatchObject({ jobId: 'job-abc', state: 'pending' })
    expect(startCalls).toEqual([
      {
        preferredGpus: ['A100', 'L4'],
        allowedGpus: ['A100'],
        highRam: true,
        maxAttempts: 3,
        retryDelayRangeSec: [180, 300],
      },
    ])

    const fetched = await fetch(`${handle.url}/v1/colab/runtime/jobs/job-abc`)
    expect(fetched.status).toBe(200)
    expect(await fetched.json()).toMatchObject({ jobId: 'job-abc' })
    expect(runtimeManager.getJob).toHaveBeenCalledWith('job-abc')

    const missingJob = await fetch(`${handle.url}/v1/colab/runtime/jobs/missing`)
    expect(missingJob.status).toBe(404)
    expect(await missingJob.json()).toMatchObject({
      error: { code: 'COLAB_ACQUIRE_NOT_FOUND' },
    })

    const cancelled = await fetch(
      `${handle.url}/v1/colab/runtime/jobs/job-abc/cancel`,
      { method: 'POST' },
    )
    expect(cancelled.status).toBe(202)
    expect(await cancelled.json()).toMatchObject({ state: 'cancelled' })
    const missingCancel = await fetch(
      `${handle.url}/v1/colab/runtime/jobs/missing/cancel`,
      { method: 'POST' },
    )
    expect(missingCancel.status).toBe(404)
    expect(await missingCancel.json()).toMatchObject({
      error: { code: 'COLAB_ACQUIRE_NOT_FOUND' },
    })

    const stoppedResponse = await fetch(`${handle.url}/v1/colab/runtime/stop`, {
      method: 'POST',
    })
    expect(stoppedResponse.status).toBe(200)
    expect(await stoppedResponse.json()).toMatchObject({
      verified: true,
      usage: { usageRatePerHr: 0, activeAssignments: 0 },
    })
    expect(stopCalls).toEqual([1])

    const badRequests: unknown[] = [
      { preferredGpus: [], allowedGpus: ['A100'] },
      { preferredGpus: ['A100'], allowedGpus: [] },
      { preferredGpus: ['A100'], allowedGpus: ['A100'], maxAttempts: 13 },
      { preferredGpus: ['A100'], allowedGpus: ['A100'], retryDelayRangeSec: [300, 180] },
      { preferredGpus: ['A100'], allowedGpus: ['A100'], highRam: 'yes' },
      { preferredGpus: ['A100'], allowedGpus: ['A100'], extra: true },
    ]
    for (const body of badRequests) {
      const response = await fetch(`${handle.url}/v1/colab/runtime/acquire`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({ error: { code: 'CONFIG_INVALID' } })
    }

    const badContentType = await fetch(`${handle.url}/v1/colab/runtime/acquire`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: '{}',
    })
    expect(badContentType.status).toBe(415)

    runtimeManager.startAcquire.mockRejectedValueOnce(new ColabAcquireConflictError('job-abc'))
    const conflict = await fetch(`${handle.url}/v1/colab/runtime/acquire`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ preferredGpus: ['A100'], allowedGpus: ['A100'] }),
    })
    expect(conflict.status).toBe(409)
    expect(await conflict.json()).toMatchObject({
      error: { code: 'COLAB_ACQUIRE_CONFLICT' },
    })

    runtimeManager.startAcquire.mockRejectedValueOnce(
      new ColabAcquireExhaustedError(6, 'L4'),
    )
    const exhausted = await fetch(`${handle.url}/v1/colab/runtime/acquire`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ preferredGpus: ['A100'], allowedGpus: ['A100'] }),
    })
    expect(exhausted.status).toBe(409)
    expect(await exhausted.json()).toMatchObject({
      error: { code: 'COLAB_ACQUIRE_EXHAUSTED' },
    })

    runtimeManager.stopRuntime.mockRejectedValueOnce(
      new ColabTeardownEscalatedError('停机后仍需人工核对'),
    )
    const escalated = await fetch(`${handle.url}/v1/colab/runtime/stop`, {
      method: 'POST',
    })
    expect(escalated.status).toBe(409)
    expect(await escalated.json()).toMatchObject({
      error: { code: 'COLAB_TEARDOWN_ESCALATED' },
    })

    const closeOrder: string[] = []
    const tunnelClose = vi.fn(async () => {
      closeOrder.push('tunnel')
    })
    const serviceWithOrder = makeService()
    serviceWithOrder.tunnelManager.close = tunnelClose
    serviceWithOrder.runtimeManager.close.mockImplementation(async () => {
      closeOrder.push('runtime')
    })
    await serviceWithOrder.colab.close()
    expect(closeOrder).toEqual(['runtime', 'tunnel'])
  })

  it('服务关闭钩子会关闭运行时任务与隧道管理器', async () => {
    const { colab, runtimeManager, tunnelManager } = makeService()
    const handle = await startHttpService({
      host: '127.0.0.1',
      port: 0,
      meta: { version: 'test', startedAt: '2026-12-24T08:00:00+08:00' },
      colab,
    })
    handles.push(handle)
    await handle.close()
    handles.pop()
    expect(runtimeManager.close).toHaveBeenCalledOnce()
    expect(tunnelManager.close).toHaveBeenCalledOnce()
    const tunnelCloseSpy = tunnelManager.close as unknown as ReturnType<typeof vi.fn>
    expect(runtimeManager.close.mock.invocationCallOrder[0]).toBeLessThan(
      tunnelCloseSpy.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    )
  })
})


describe('Colab /v1/colab/files 与 directFilesRoutes 路由契约', () => {
  function makeService(filesClient: ColabFilesClient) {
    const tunnelManager: ColabTunnelManager = {
      probe: async () => {
        throw new Error('本用例不探活')
      },
      startTunnel: async () => {
        throw new Error('本用例不建隧道')
      },
      listTunnels: () => [],
      stopTunnel: async () => null,
      stopAll: async () => undefined,
      close: async () => undefined,
    }
    const colab = createColabService({
      config: {
        cdpPort: 9358,
        chromeProfileDir: 'C:\\colab-profile',
        proxyUrl: 'http://127.0.0.1:10808',
        cliBin: 'colab',
        colabUrl: 'https://colab.research.google.com/',
        stateDir: '/state/colab',
        tunnelStateDir: '/state/colab/tunnels',
        cliTimeoutMs: 10_000,
      },
      cli: makeCli(),
      tunnelManager,
      filesClient,
    })
    return { colab, tunnelManager }
  }

  it('GET/HEAD 流式返回标准头，透传 Range/条件头并把 404 映射为 COLAB_FILE_NOT_FOUND', async () => {
    const openCalls: unknown[] = []
    const filesClient: ColabFilesClient = {
      openFile: async (input) => {
        openCalls.push(input)
        if (input.remotePath === '/content/bench/missing.bin') {
          return {
            statusCode: 404,
            headers: {},
            body: null,
            destroy: () => undefined,
          }
        }
        if (input.headers?.range === 'bytes=999-') {
          return {
            statusCode: 416,
            headers: { 'content-range': 'bytes */16', 'content-length': '0' },
            body: null,
            destroy: () => undefined,
          }
        }
        if (input.method === 'HEAD') {
          return {
            statusCode: 200,
            headers: {
              'content-type': 'audio/ogg',
              'content-length': '16',
              'accept-ranges': 'bytes',
              etag: '"etag-v1"',
            },
            body: null,
            destroy: () => undefined,
          }
        }
        if (input.headers?.range === 'bytes=4-9') {
          return {
            statusCode: 206,
            headers: {
              'content-type': 'audio/ogg',
              'content-length': '6',
              'content-range': 'bytes 4-9/16',
              'accept-ranges': 'bytes',
              etag: '"etag-v1"',
              'last-modified': 'Wed, 24 Dec 2026 08:00:00 GMT',
            },
            body: Readable.from([Buffer.from('456789')]),
            destroy: () => undefined,
          }
        }
        return {
          statusCode: 200,
          headers: {
            'content-type': 'audio/ogg',
            'content-length': '16',
            'accept-ranges': 'bytes',
            etag: '"etag-v1"',
            'last-modified': 'Wed, 24 Dec 2026 08:00:00 GMT',
          },
          body: Readable.from([Buffer.from('0123456789abcdef')]),
          destroy: () => undefined,
        }
      },
      close: async () => undefined,
    }
    const { colab } = makeService(filesClient)
    const handle = await startHttpService({
      host: '127.0.0.1',
      port: 0,
      meta: { version: 'test', startedAt: '2026-12-24T08:00:00+08:00' },
      colab,
    })
    handles.push(handle)
    const url = `${handle.url}/v1/colab/files?session=ep-1&path=%2Fcontent%2Fbench%2Fdata.bin`

    const full = await fetch(url)
    expect(full.status).toBe(200)
    expect(full.headers.get('content-type')).toBe('audio/ogg')
    expect(full.headers.get('content-length')).toBe('16')
    expect(full.headers.get('accept-ranges')).toBe('bytes')
    expect(full.headers.get('etag')).toBe('"etag-v1"')
    expect(full.headers.get('last-modified')).toBe('Wed, 24 Dec 2026 08:00:00 GMT')
    expect(await full.text()).toBe('0123456789abcdef')

    const ranged = await fetch(url, { headers: { range: 'bytes=4-9' } })
    expect(ranged.status).toBe(206)
    expect(ranged.headers.get('content-range')).toBe('bytes 4-9/16')
    expect(await ranged.text()).toBe('456789')

    const outOfRange = await fetch(url, { headers: { range: 'bytes=999-' } })
    expect(outOfRange.status).toBe(416)
    expect(outOfRange.headers.get('content-range')).toBe('bytes */16')

    const head = await fetch(url, { method: 'HEAD' })
    expect(head.status).toBe(200)
    expect(head.headers.get('content-length')).toBe('16')
    expect(await head.text()).toBe('')

    const missing = await fetch(
      `${handle.url}/v1/colab/files?session=ep-1&path=%2Fcontent%2Fbench%2Fmissing.bin`,
    )
    expect(missing.status).toBe(404)
    expect(await missing.json()).toMatchObject({ error: { code: 'COLAB_FILE_NOT_FOUND' } })

    expect(openCalls).toHaveLength(5)
    expect(openCalls[0]).toMatchObject({
      session: 'ep-1',
      remotePath: '/content/bench/data.bin',
      method: 'GET',
    })
    expect(openCalls[1]).toMatchObject({
      method: 'GET',
      headers: { range: 'bytes=4-9' },
    })
    expect(openCalls[3]).toMatchObject({ method: 'HEAD' })
  })

  it('非法参数、路径穿越、会话不存在与代理失败统一映射为稳定错误码', async () => {
    const filesClient: ColabFilesClient = {
      openFile: async (input) => {
        if (input.session === 'missing-session') {
          throw new ColabSessionNotFoundError(input.session)
        }
        if (input.session === 'proxy-fail') {
          throw new ColabFilesProxyError('官方 Colab runtime proxy 请求失败。')
        }
        throw new Error('本用例不应到达')
      },
      close: async () => undefined,
    }
    const { colab } = makeService(filesClient)
    const handle = await startHttpService({
      host: '127.0.0.1',
      port: 0,
      meta: { version: 'test', startedAt: '2026-12-24T08:00:00+08:00' },
      colab,
    })
    handles.push(handle)

    const badQueries: string[] = [
      '',
      '?session=ep-1',
      '?path=%2Fcontent%2Fa.bin',
      '?session=&path=%2Fcontent%2Fa.bin',
      '?session=ep-1&path=%2Fcontent%2Fa.bin&extra=1',
    ]
    for (const query of badQueries) {
      const response = await fetch(`${handle.url}/v1/colab/files${query}`)
      expect(response.status, query).toBe(400)
      expect(await response.json(), query).toMatchObject({ error: { code: 'INVALID_INPUT' } })
    }

    const traversalPaths = [
      '/content/../etc/passwd',
      '/content/a/./b',
      '/content/a\\b',
      '/content/%2e%2e/x',
      '/content/a%2fb',
      '/other/a.bin',
      '/content/dir/',
    ]
    for (const path of traversalPaths) {
      const query = new URLSearchParams({ session: 'ep-1', path }).toString()
      const response = await fetch(`${handle.url}/v1/colab/files?${query}`)
      expect(response.status, path).toBe(400)
      expect(await response.json(), path).toMatchObject({ error: { code: 'INVALID_INPUT' } })
    }

    const missingSession = await fetch(
      `${handle.url}/v1/colab/files?session=missing-session&path=%2Fcontent%2Fa.bin`,
    )
    expect(missingSession.status).toBe(404)
    expect(await missingSession.json()).toMatchObject({
      error: { code: 'COLAB_SESSION_NOT_FOUND' },
    })

    const proxyFailure = await fetch(
      `${handle.url}/v1/colab/files?session=proxy-fail&path=%2Fcontent%2Fa.bin`,
    )
    expect(proxyFailure.status).toBe(502)
    expect(await proxyFailure.json()).toMatchObject({ error: { code: 'COLAB_FILES_PROXY_ERROR' } })
  })

  it('客户端提前断开时中止下载流并释放并发槽位', async () => {
    const streams: PassThrough[] = []
    const filesClient: ColabFilesClient = {
      openFile: async () => {
        const stream = new PassThrough()
        streams.push(stream)
        return {
          statusCode: 200,
          headers: { 'content-type': 'audio/ogg' },
          body: stream,
          destroy: () => stream.destroy(),
        }
      },
      close: async () => undefined,
    }
    const { colab } = makeService(filesClient)
    const handle = await startHttpService({
      host: '127.0.0.1',
      port: 0,
      meta: { version: 'test', startedAt: '2026-12-24T08:00:00+08:00' },
      colab,
    })
    handles.push(handle)
    const address = new URL(handle.url)
    const clientRequest = httpRequest({
      host: address.hostname,
      port: Number(address.port),
      path: '/v1/colab/files?session=ep-1&path=%2Fcontent%2Fslow.opus',
      method: 'GET',
    })
    clientRequest.on('error', () => undefined)
    const responsePromise = new Promise<import('node:http').IncomingMessage>((resolve) => {
      clientRequest.on('response', (response) => {
        response.on('error', () => undefined)
        resolve(response)
      })
    })
    clientRequest.end()
    const startedAt = Date.now()
    while (streams[0] === undefined) {
      if (Date.now() - startedAt > 2_000) throw new Error('等待下载流打开超时')
      await new Promise<void>((resolve) => setTimeout(resolve, 5))
    }
    streams[0].write('first-chunk')
    const response = await responsePromise
    expect(response.statusCode).toBe(200)
    await new Promise<void>((resolve) => {
      if (response.readableLength > 0) {
        resolve()
        return
      }
      response.once('data', () => resolve())
    })
    clientRequest.destroy()
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('等待流销毁超时')), 2_000)
      const check = (): void => {
        if (streams[0]?.destroyed === true) {
          clearTimeout(timer)
          resolve()
          return
        }
        setTimeout(check, 5)
      }
      check()
    })
  })

  it('POST /v1/colab/tunnels 原样透传 directFilesRoutes 声明', async () => {
    const startCalls: unknown[] = []
    const sampleTunnel = {
      tunnelId: 'colab-tunnel-direct',
      session: 'ep-1',
      state: 'open' as const,
      openedAt: '2026-12-24T08:00:00+08:00',
      closedAt: null,
      closeReason: null,
      error: null,
      forwards: [
        {
          remotePort: 6006,
          localPort: 26006,
          queueHttp: true,
          internalPort: 41001,
          stats: {
            activeWs: 0,
            activeHttp: 0,
            queued: 0,
            totalHttp: 0,
            totalDownload: 0,
            directFilesActive: 0,
            directFilesQueued: 0,
            directFilesTotal: 0,
            directFilesBytes: 0,
            directFilesErrors: 0,
          },
          directFilesRoutes: [
            {
              urlPrefix: '/download/',
              remoteBaseDir: '/content/asyncProxyServer/artifacts',
              maxConcurrency: 3,
            },
          ],
        },
      ],
      controlSocketPath: '/state/colab/tunnels/colab-tunnel-direct.sock',
      links: {
        self: '/v1/colab/tunnels/colab-tunnel-direct',
        stop: '/v1/colab/tunnels/colab-tunnel-direct/stop',
      },
    }
    const tunnelManager: ColabTunnelManager = {
      probe: async () => {
        throw new Error('本用例不探活')
      },
      startTunnel: async (input) => {
        startCalls.push(input)
        return sampleTunnel
      },
      listTunnels: () => [sampleTunnel],
      stopTunnel: async () => sampleTunnel,
      stopAll: async () => undefined,
      close: async () => undefined,
    }
    const colab = createColabService({
      config: {
        cdpPort: 9358,
        chromeProfileDir: 'C:\\colab-profile',
        proxyUrl: 'http://127.0.0.1:10808',
        cliBin: 'colab',
        colabUrl: 'https://colab.research.google.com/',
        stateDir: '/state/colab',
        tunnelStateDir: '/state/colab/tunnels',
        cliTimeoutMs: 10_000,
      },
      cli: makeCli(),
      tunnelManager,
      filesClient: {
        openFile: async () => {
          throw new Error('本用例不下载')
        },
        close: async () => undefined,
      },
    })
    const handle = await startHttpService({
      host: '127.0.0.1',
      port: 0,
      meta: { version: 'test', startedAt: '2026-12-24T08:00:00+08:00' },
      colab,
    })
    handles.push(handle)
    const created = await fetch(`${handle.url}/v1/colab/tunnels`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        session: 'ep-1',
        forwards: [
          {
            remotePort: 6006,
            localPort: 26006,
            queueHttp: true,
            directFilesRoutes: [
              {
                urlPrefix: '/download/',
                remoteBaseDir: '/content/asyncProxyServer/artifacts',
                maxConcurrency: 3,
              },
            ],
          },
        ],
        maxHttpConcurrency: 3,
      }),
    })
    expect(created.status).toBe(201)
    expect(startCalls).toEqual([
      {
        session: 'ep-1',
        forwards: [
          {
            remotePort: 6006,
            localPort: 26006,
            queueHttp: true,
            directFilesRoutes: [
              {
                urlPrefix: '/download/',
                remoteBaseDir: '/content/asyncProxyServer/artifacts',
                maxConcurrency: 3,
              },
            ],
          },
        ],
        maxHttpConcurrency: 3,
      },
    ])

    const bad = await fetch(`${handle.url}/v1/colab/tunnels`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        session: 'ep-1',
        forwards: [
          {
            remotePort: 6006,
            localPort: 26006,
            directFilesRoutes: [
              {
                urlPrefix: 'download/',
                remoteBaseDir: '/content/artifacts',
              },
            ],
          },
        ],
      }),
    })
    expect(bad.status).toBe(400)
    expect(await bad.json()).toMatchObject({ error: { code: 'CONFIG_INVALID' } })
    expect(startCalls).toHaveLength(1)
    const badSchema = await fetch(`${handle.url}/v1/colab/tunnels`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        session: 'ep-1',
        forwards: [
          {
            remotePort: 6006,
            localPort: 26006,
            directFilesRoutes: [{ urlPrefix: '/download/', maxConcurrency: 17 }],
          },
        ],
      }),
    })
    expect(badSchema.status).toBe(400)
    expect(await badSchema.json()).toMatchObject({ error: { code: 'CONFIG_INVALID' } })
  })

  it('服务关闭时中止等待凭据/响应头的 REST 文件请求并有界退出', async () => {
    let resolverStarted: (() => void) | undefined
    const started = new Promise<void>((resolve) => {
      resolverStarted = resolve
    })
    let resolverAborted = false
    const filesClient = createColabFilesClient({
      config: {
        cdpPort: 9358,
        chromeProfileDir: 'C:\\colab-profile',
        proxyUrl: 'http://127.0.0.1:10808',
        cliBin: 'colab',
        colabUrl: 'https://colab.research.google.com/',
        stateDir: '/state/colab',
        tunnelStateDir: '/state/colab/tunnels',
        cliTimeoutMs: 10_000,
      },
      credentialResolver: {
        resolve: async (_session, options) => {
          resolverStarted?.()
          return await new Promise((_resolve, reject) => {
            const abort = (): void => {
              resolverAborted = true
              const error = new Error('aborted')
              error.name = 'AbortError'
              reject(error)
            }
            if (options?.signal?.aborted === true) {
              abort()
              return
            }
            options?.signal?.addEventListener('abort', abort, { once: true })
          })
        },
      },
      connectTimeoutMs: 10_000,
    })
    const { colab } = makeService(filesClient)
    const handle = await startHttpService({
      host: '127.0.0.1',
      port: 0,
      meta: { version: 'test', startedAt: '2026-12-24T08:00:00+08:00' },
      colab,
    })
    handles.push(handle)
    const pending = fetch(
      `${handle.url}/v1/colab/files?session=ep-1&path=%2Fcontent%2Fa.bin`,
    ).then(
      () => undefined,
      (error: unknown) => error,
    )
    await started
    const closeStartedAt = Date.now()
    await handle.close()
    handles.pop()
    expect(Date.now() - closeStartedAt).toBeLessThan(1_000)
    expect(resolverAborted).toBe(true)
    const outcome = await pending
    expect(outcome).toBeInstanceOf(Error)
  })
})
