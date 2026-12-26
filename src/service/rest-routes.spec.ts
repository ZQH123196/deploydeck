import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ConsolePageBusyError,
  InstanceNotRunningError,
  LoginRequiredError,
  PlanInvalidError,
  ProbeFailedError,
} from '../errors.js'
import { HttpError } from './http-errors.js'
import type { RestApi } from './rest-api.js'
import { startHttpService, type ServiceHandle } from './server.js'

const handles: ServiceHandle[] = []

afterEach(async () => {
  await Promise.all(handles.splice(0).map(async (handle) => await handle.close()))
})

const samplePlan = {
  id: 'plan-1',
  profileId: 'dev',
  createdAt: '2026-12-16T05:00:00+08:00',
  expiresAt: '2026-12-16T06:00:00+08:00',
  budgetCapYuan: 10,
  spentYuan: 0,
  state: 'active' as const,
  instanceId: null,
}

const samplePlanView = {
  plan: samplePlan,
  remainingMinutes: 60,
  spentYuan: 0,
  remainingBudgetYuan: 10,
  state: 'active' as const,
  timedShutdownAt: '2026-12-16T05:55:00+08:00',
}

const sampleRunView = {
  id: 'run-1',
  runId: 'run-1',
  planId: 'plan-1',
  profileId: 'dev',
  state: 'running' as const,
  mode: 'reuse' as const,
  instanceId: null,
  commitSha: null,
  startedAt: '2026-12-16T05:00:00+08:00',
  finishedAt: null,
  logDir: '/state/runs/run-1/logs',
  instanceAcquiredAt: null,
  gpuSpec: null,
  unitPriceYuanPerHour: null,
  steps: [],
  cancelRequested: false,
  cancelRequestedAt: null,
  error: null,
  links: { self: '/v1/runs/run-1', cancel: '/v1/runs/run-1/cancel' },
}

const sampleCredentials = {
  instanceId: 'inst-1',
  host: 'region-1.autodl.com',
  port: 2222,
  user: 'root',
  password: 'sentinel-password-route-7f3a',
}

const sampleLoginJob = {
  loginId: 'login-1',
  state: 'pending' as const,
  startedAt: '2026-12-16T05:00:00+08:00',
  finishedAt: null,
  timeoutSeconds: 300,
  url: null,
  elapsedMs: null,
  error: null,
  links: { self: '/v1/login/login-1' },
}

const sampleImage = {
  imageUuid: 'image-new',
  name: 'deps-v1',
  status: 'finished',
  statusRaw: 'finished',
  sizeBytes: 1234,
  createdAt: '2026-12-18T01:00:00+08:00',
  sourceInstanceId: 'inst-1',
  sourceDataCenters: ['westDC3'],
  baseImage: 'PyTorch:2.12.1 / 3.12 / CUDA 13.0',
  progress: 100,
  error: null,
}

const sampleProCreate = {
  instanceId: 'pro-123',
  instanceName: 'deps-probe',
  regionSign: 'westDC3',
  regionName: '西北B区',
  gpuType: 'vGPU-32GB',
  gpuModelLabel: '4080(S)-32G',
  gpuSpecUuid: 'v-32g-p',
  gpuSpecId: 3,
  specName: '通用型',
  priceYuanPerHour: 1.68,
  normalPriceYuanPerHour: 1.77,
  systemDiskSizeGb: 30,
  dailyFeeYuan: 0.1,
  imageUuid: 'image-new',
  status: 'running',
  statusRaw: 'running',
  startMode: 'gpu',
  createdAt: null,
  consideredCandidates: [],
  recordPath: '/state/pro/records/pro-123/create.json',
}

const sampleTunnel = {
  tunnelId: 'tunnel-1',
  instanceId: 'inst-1',
  localPort: 16006,
  remotePort: 6006,
  listenHost: '127.0.0.1',
  remoteHost: '127.0.0.1',
  state: 'open' as const,
  openedAt: '2026-12-16T05:00:00+08:00',
  closedAt: null,
  closeReason: null,
  error: null,
  links: { self: '/v1/tunnels/tunnel-1', stop: '/v1/tunnels/tunnel-1/stop' },
}

const sampleGuards = {
  planGuard: {
    name: 'plan-guard' as const,
    enabled: false,
    defaultEnabled: false as const,
    intervalMinutes: 5,
    balanceWarnBelowYuan: 10,
    configValid: true,
    configError: null,
    mutationEndpoints: true as const,
  },
  idleGuard: {
    name: 'idle-guard' as const,
    enabled: true,
    defaultEnabled: true as const,
    intervalMinutes: 5,
    backoffMinutes: 60,
    projects: [{ projectId: 'proj', apps: ['app'], idleMinutes: 15 }],
    configValid: true,
    configError: null,
    mutationEndpoints: true as const,
  },
}

interface FakeApi {
  listProfiles: ReturnType<typeof vi.fn>
  listPlans: ReturnType<typeof vi.fn>
  createPlan: ReturnType<typeof vi.fn>
  getPlan: ReturnType<typeof vi.fn>
  getBalance: ReturnType<typeof vi.fn>
  getStatus: ReturnType<typeof vi.fn>
  createRun: ReturnType<typeof vi.fn>
  listRuns: ReturnType<typeof vi.fn>
  getRun: ReturnType<typeof vi.fn>
  cancelRun: ReturnType<typeof vi.fn>
  powerInstance: ReturnType<typeof vi.fn>
  switchInstance: ReturnType<typeof vi.fn>
  probeInstance: ReturnType<typeof vi.fn>
  getAddresses: ReturnType<typeof vi.fn>
  execInstance: ReturnType<typeof vi.fn>
  teardownPlan: ReturnType<typeof vi.fn>
  checkLocalHealth: ReturnType<typeof vi.fn>
  checkPublicOpenApi: ReturnType<typeof vi.fn>
  checkDispatchEvidence: ReturnType<typeof vi.fn>
  readCredentials: ReturnType<typeof vi.fn>
  startLogin: ReturnType<typeof vi.fn>
  getLogin: ReturnType<typeof vi.fn>
  listLogins: ReturnType<typeof vi.fn>
  startTunnel: ReturnType<typeof vi.fn>
  listTunnels: ReturnType<typeof vi.fn>
  getTunnel: ReturnType<typeof vi.fn>
  stopTunnel: ReturnType<typeof vi.fn>
  getGuards: ReturnType<typeof vi.fn>
  runPlanGuard: ReturnType<typeof vi.fn>
  runIdleGuard: ReturnType<typeof vi.fn>
  listImages: ReturnType<typeof vi.fn>
  getImage: ReturnType<typeof vi.fn>
  saveImage: ReturnType<typeof vi.fn>
  waitForImage: ReturnType<typeof vi.fn>
  createProInstance: ReturnType<typeof vi.fn>
  close: ReturnType<typeof vi.fn>
}

function makeApi(): FakeApi {
  return {
    listProfiles: vi.fn(async () => ({ profiles: [] })),
    listPlans: vi.fn(async () => ({ plans: [], balanceYuan: null })),
    createPlan: vi.fn(async () => ({
      plan: samplePlan,
      timedShutdownAt: '2026-12-16T05:55:00+08:00',
      onDeployFailure: 'keep-container',
    })),
    getPlan: vi.fn(async () => ({ ...samplePlanView, balanceYuan: null })),
    getBalance: vi.fn(async () => ({ balanceYuan: 100 })),
    getStatus: vi.fn(async () => ({
      plans: [],
      ledger: { status: 'missing', entryCount: 0, recentEntries: [] },
    })),
    createRun: vi.fn(async () => sampleRunView),
    listRuns: vi.fn(async () => ({ runs: [sampleRunView] })),
    getRun: vi.fn(async () => sampleRunView),
    cancelRun: vi.fn(async () => ({
      ...sampleRunView,
      cancelRequested: true,
      cancelRequestedAt: '2026-12-16T05:01:00+08:00',
    })),
    powerInstance: vi.fn(async () => ({
      instanceId: 'inst-1',
      action: 'on',
      powerOnMode: 'no-gpu',
      status: 'running',
      statusRaw: '运行中',
    })),
    switchInstance: vi.fn(async () => ({
      instanceId: 'inst-1',
      targetMode: 'gpu',
      observedNoGpuMode: false,
      status: 'running',
      statusRaw: '运行中',
    })),
    probeInstance: vi.fn(async () => ({ instanceId: 'inst-1', reachable: true, durationMs: 5 })),
    getAddresses: vi.fn(async () => ({
      instanceId: 'inst-1',
      services: [{ port: 6006, url: 'https://x.example:8443', variable: 'AutoDLService6006URL' }],
      containerUuid: null,
      region: null,
    })),
    execInstance: vi.fn(async () => ({
      instanceId: 'inst-1',
      command: 'echo hi',
      timeoutSeconds: 600,
      exitCode: 0,
      timedOut: false,
      stdoutTail: 'hi\n',
      stderrTail: '',
      stdoutBytes: 3,
      stderrBytes: 0,
      durationMs: 5,
      logPath: '/state/shell/inst-1/command.log',
      transportFailure: null,
    })),
    teardownPlan: vi.fn(async () => ({
      planId: 'plan-1',
      instanceId: 'inst-1',
      state: 'closed',
      ledgerEntry: null,
      accountedStoppedAt: null,
      settledBeforeThisRun: false,
      spentYuan: 0,
      budgetCapYuan: 10,
      budgetExhausted: false,
    })),
    checkLocalHealth: vi.fn(async () => ({
      ok: true,
      baseUrl: 'http://127.0.0.1:3000/',
      healthUrl: 'http://127.0.0.1:3000/health',
      healthStatus: 200,
      preset: null,
      presetUrl: null,
      presetStatus: null,
    })),
    checkPublicOpenApi: vi.fn(async () => ({
      ok: true,
      ttsPort: 6006,
      faPort: 6008,
      checks: [],
    })),
    checkDispatchEvidence: vi.fn(async () => ({
      ok: true,
      instanceId: 'inst-1',
      checks: [],
    })),
    readCredentials: vi.fn(async () => sampleCredentials),
    startLogin: vi.fn(async () => sampleLoginJob),
    getLogin: vi.fn(async () => sampleLoginJob),
    listLogins: vi.fn(async () => ({ logins: [sampleLoginJob] })),
    startTunnel: vi.fn(async () => sampleTunnel),
    listTunnels: vi.fn(async () => ({ tunnels: [sampleTunnel] })),
    getTunnel: vi.fn(async () => sampleTunnel),
    stopTunnel: vi.fn(async () => ({
      ...sampleTunnel,
      state: 'closed',
      closedAt: '2026-12-16T05:01:00+08:00',
      closeReason: 'requested',
    })),
    getGuards: vi.fn(async () => sampleGuards),
    runPlanGuard: vi.fn(async () => ({
      report: {
        startedAt: '2026-12-16T05:00:00+08:00',
        activePlanCount: 0,
        expiredPlanIds: [],
        overBudgetPlanIds: [],
        closedPlanIds: [],
        stoppedPendingSettlementPlanIds: [],
        escalatedPlanIds: [],
        balanceYuan: 100,
        balanceWarning: false,
        degraded: false,
      },
    })),
    runIdleGuard: vi.fn(async () => ({
      report: {
        startedAt: '2026-12-16T05:00:00+08:00',
        instances: [],
        poweredOffInstanceIds: [],
      },
      hadRunningInstance: false,
    })),
    listImages: vi.fn(async () => ({ images: [sampleImage] })),
    getImage: vi.fn(async () => ({ image: sampleImage })),
    saveImage: vi.fn(async () => ({ image: sampleImage, recordPath: '/state/image/inst-1/save-image-new.json' })),
    waitForImage: vi.fn(async () => ({ image: sampleImage })),
    createProInstance: vi.fn(async () => sampleProCreate),
    close: vi.fn(async () => undefined),
  }
}

async function start(
  api: FakeApi,
): Promise<{ readonly handle: ServiceHandle; readonly origin: string }> {
  const handle = await startHttpService({
    host: '127.0.0.1',
    port: 0,
    meta: { version: 'test', startedAt: '2026-12-16T05:00:00+08:00' },
    api: api as unknown as RestApi,
  })
  handles.push(handle)
  return { handle, origin: new URL(handle.url).origin }
}

async function jsonRequest(
  url: string,
  options: { readonly method?: string; readonly body?: unknown; readonly headers?: Record<string, string> } = {},
): Promise<Response> {
  return await fetch(url, {
    method: options.method ?? 'GET',
    ...(options.body === undefined
      ? {}
      : {
          headers: { 'content-type': 'application/json', ...(options.headers ?? {}) },
          body: JSON.stringify(options.body),
        }),
    ...(options.body === undefined && options.headers !== undefined ? { headers: options.headers } : {}),
  })
}

describe('REST：资源端点成功路径', () => {
  it('profiles / plans / balance / status 路由正确映射参数与响应', async () => {
    const api = makeApi()
    const { handle } = await start(api)

    const profiles = await jsonRequest(`${handle.url}/v1/profiles`)
    expect(profiles.status).toBe(200)
    expect(await profiles.json()).toEqual({ profiles: [] })

    const created = await jsonRequest(`${handle.url}/v1/plans`, {
      method: 'POST',
      body: { profileId: 'dev', ttlMinutes: 30, budgetYuan: 5 },
    })
    expect(created.status).toBe(201)
    expect(api.createPlan).toHaveBeenCalledWith({
      profileId: 'dev',
      ttlMinutes: 30,
      budgetCapYuan: 5,
    })

    const list = await jsonRequest(`${handle.url}/v1/plans?status=all&balance=true`)
    expect(list.status).toBe(200)
    expect(api.listPlans).toHaveBeenCalledWith({ status: 'all', balance: true })

    const single = await jsonRequest(`${handle.url}/v1/plans/plan-1?balance=true`)
    expect(single.status).toBe(200)
    expect(api.getPlan).toHaveBeenCalledWith('plan-1', { balance: true })

    const balance = await jsonRequest(`${handle.url}/v1/account/balance`)
    expect(balance.status).toBe(200)
    expect(await balance.json()).toEqual({ balanceYuan: 100 })

    const status = await jsonRequest(`${handle.url}/v1/status`)
    expect(status.status).toBe(200)
    expect(await status.json()).toMatchObject({ ledger: { status: 'missing' } })
  })

  it('runs 路由：202 创建、列表过滤、单份查询、取消', async () => {
    const api = makeApi()
    const { handle } = await start(api)

    const created = await jsonRequest(`${handle.url}/v1/runs`, {
      method: 'POST',
      body: { planId: 'plan-1' },
    })
    expect(created.status).toBe(202)
    expect(created.headers.get('location')).toBe('/v1/runs/run-1')
    expect(await created.json()).toMatchObject({ id: 'run-1', runId: 'run-1', planId: 'plan-1' })
    expect(api.createRun).toHaveBeenCalledWith({ planId: 'plan-1' })

    const list = await jsonRequest(`${handle.url}/v1/runs?planId=plan-1&state=running&limit=10`)
    expect(list.status).toBe(200)
    expect(api.listRuns).toHaveBeenCalledWith({ planId: 'plan-1', state: 'running', limit: 10 })

    const single = await jsonRequest(`${handle.url}/v1/runs/run-1`)
    expect(single.status).toBe(200)
    expect(api.getRun).toHaveBeenCalledWith('run-1')

    const cancel = await jsonRequest(`${handle.url}/v1/runs/run-1/cancel`, { method: 'POST' })
    expect(cancel.status).toBe(202)
    expect(api.cancelRun).toHaveBeenCalledWith('run-1')
    expect(await cancel.json()).toMatchObject({ cancelRequested: true })
  })

  it('instances 动作与 teardown 路由正确传参', async () => {
    const api = makeApi()
    const { handle } = await start(api)

    const power = await jsonRequest(`${handle.url}/v1/instances/inst-1/power`, {
      method: 'POST',
      body: { action: 'on', mode: 'no-gpu', profileId: 'dev' },
    })
    expect(power.status).toBe(200)
    expect(api.powerInstance).toHaveBeenCalledWith('inst-1', {
      action: 'on',
      mode: 'no-gpu',
      profileId: 'dev',
    })

    const switchMode = await jsonRequest(`${handle.url}/v1/instances/inst-1/switch`, {
      method: 'POST',
      body: { mode: 'gpu' },
    })
    expect(switchMode.status).toBe(200)
    expect(api.switchInstance).toHaveBeenCalledWith('inst-1', { targetMode: 'gpu' })

    const switchAlias = await jsonRequest(`${handle.url}/v1/instances/inst-1/switch`, {
      method: 'POST',
      body: { targetMode: 'no-gpu' },
    })
    expect(switchAlias.status).toBe(200)
    expect(api.switchInstance).toHaveBeenLastCalledWith('inst-1', { targetMode: 'no-gpu' })

    const probe = await jsonRequest(`${handle.url}/v1/instances/inst-1/probe`, { method: 'POST' })
    expect(probe.status).toBe(200)
    expect(api.probeInstance).toHaveBeenCalledWith('inst-1')

    const addresses = await jsonRequest(`${handle.url}/v1/instances/inst-1/addresses`)
    expect(addresses.status).toBe(200)
    expect(api.getAddresses).toHaveBeenCalledWith('inst-1')

    const exec = await jsonRequest(`${handle.url}/v1/instances/inst-1/exec`, {
      method: 'POST',
      body: { command: 'echo hi', timeoutSeconds: 12 },
    })
    expect(exec.status).toBe(200)
    expect(api.execInstance).toHaveBeenCalledWith('inst-1', {
      command: 'echo hi',
      timeoutSeconds: 12,
    })

    const teardown = await jsonRequest(`${handle.url}/v1/plans/plan-1/teardown`, { method: 'POST' })
    expect(teardown.status).toBe(200)
    expect(api.teardownPlan).toHaveBeenCalledWith('plan-1')

    const teardownConfirm = await jsonRequest(`${handle.url}/v1/plans/plan-1/teardown`, {
      method: 'POST',
      body: {
        confirmReleaseWithoutArchive: true,
        archive: {
          sglangDecodeLogPaths: ['logs/sglang.log'],
          samplerJsonlPaths: ['usage/tts.jsonl'],
        },
      },
    })
    expect(teardownConfirm.status).toBe(200)
    expect(api.teardownPlan).toHaveBeenLastCalledWith('plan-1', {
      confirmReleaseWithoutArchive: true,
      archive: {
        sglangDecodeLogPaths: ['logs/sglang.log'],
        samplerJsonlPaths: ['usage/tts.jsonl'],
      },
    })

    const health = await jsonRequest(`${handle.url}/v1/gates/local-health`, {
      method: 'POST',
      body: { baseUrl: 'http://127.0.0.1:3000', preset: 'round-1' },
    })
    expect(health.status).toBe(200)
    expect(api.checkLocalHealth).toHaveBeenCalledWith({
      baseUrl: 'http://127.0.0.1:3000',
      preset: 'round-1',
    })

    const openapi = await jsonRequest(`${handle.url}/v1/gates/public-openapi`, {
      method: 'POST',
      body: {
        services: [
          { port: 6006, url: 'https://tts.example.test:8443', variable: 'AutoDLService6006URL' },
          { port: 6008, url: 'https://fa.example.test:8443', variable: 'AutoDLService6008URL' },
        ],
      },
    })
    expect(openapi.status).toBe(200)
    expect(api.checkPublicOpenApi).toHaveBeenCalledWith({
      services: [
        { port: 6006, url: 'https://tts.example.test:8443' },
        { port: 6008, url: 'https://fa.example.test:8443' },
      ],
    })

    const dispatch = await jsonRequest(`${handle.url}/v1/gates/dispatch-evidence`, {
      method: 'POST',
      body: {
        instanceId: 'inst-1',
        samplerJsonlPaths: ['/root/autodl-tmp/deploy-usage/tts.jsonl'],
        sglangLogPaths: ['/root/.pm2/logs/sglang-omni-out.log'],
      },
    })
    expect(dispatch.status).toBe(200)
    expect(api.checkDispatchEvidence).toHaveBeenCalledWith({
      instanceId: 'inst-1',
      samplerJsonlPaths: ['/root/autodl-tmp/deploy-usage/tts.jsonl'],
      sglangLogPaths: ['/root/.pm2/logs/sglang-omni-out.log'],
    })
  })

  it('dispatch-evidence 路由透传 FA 字段，并拒绝不完整或非法的 FA 参数', async () => {
    const api = makeApi()
    const { handle } = await start(api)

    const withFa = await jsonRequest(`${handle.url}/v1/gates/dispatch-evidence`, {
      method: 'POST',
      body: {
        instanceId: 'inst-1',
        samplerJsonlPaths: ['/root/autodl-tmp/deploy-usage/tts.jsonl'],
        sglangLogPaths: ['/root/.pm2/logs/sglang-omni-out.log'],
        faInstanceId: 'fa-inst-1',
        ttsPublicOrigin: 'HTTPS://TTS.Example.COM:443/',
        faAlignEnvPath: '/root/custom/alignServer/.env',
        requireAllowPrivateIps: true,
      },
    })
    expect(withFa.status).toBe(200)
    expect(api.checkDispatchEvidence).toHaveBeenCalledWith({
      instanceId: 'inst-1',
      samplerJsonlPaths: ['/root/autodl-tmp/deploy-usage/tts.jsonl'],
      sglangLogPaths: ['/root/.pm2/logs/sglang-omni-out.log'],
      faInstanceId: 'fa-inst-1',
      ttsPublicOrigin: 'HTTPS://TTS.Example.COM:443/',
      faAlignEnvPath: '/root/custom/alignServer/.env',
      requireAllowPrivateIps: true,
    })

    api.checkDispatchEvidence.mockClear()
    for (const body of [
      {
        instanceId: 'inst-1',
        samplerJsonlPaths: ['/root/autodl-tmp/deploy-usage/tts.jsonl'],
        sglangLogPaths: ['/root/.pm2/logs/sglang-omni-out.log'],
        requireAllowPrivateIps: true,
      },
      {
        instanceId: 'inst-1',
        samplerJsonlPaths: ['/root/autodl-tmp/deploy-usage/tts.jsonl'],
        sglangLogPaths: ['/root/.pm2/logs/sglang-omni-out.log'],
        faInstanceId: 'fa-inst-1',
      },
      {
        instanceId: 'inst-1',
        samplerJsonlPaths: ['/root/autodl-tmp/deploy-usage/tts.jsonl'],
        sglangLogPaths: ['/root/.pm2/logs/sglang-omni-out.log'],
        faInstanceId: 'fa-inst-1',
        ttsPublicOrigin: 'https://tts.example.com',
        requireAllowPrivateIps: 'true',
      },
    ]) {
      const bad = await jsonRequest(`${handle.url}/v1/gates/dispatch-evidence`, {
        method: 'POST',
        body,
      })
      expect(bad.status).toBe(400)
      expect(await bad.json()).toMatchObject({ error: { code: 'CONFIG_INVALID' } })
    }
    expect(api.checkDispatchEvidence).not.toHaveBeenCalled()
  })

  it('images 与 pro/instances 路由正确传参与返回', async () => {
    const api = makeApi()
    const { handle } = await start(api)

    const listed = await jsonRequest(`${handle.url}/v1/images`)
    expect(listed.status).toBe(200)
    expect(await listed.json()).toEqual({ images: [sampleImage] })
    expect(api.listImages).toHaveBeenCalled()

    const one = await jsonRequest(`${handle.url}/v1/images/image-new`)
    expect(one.status).toBe(200)
    expect(api.getImage).toHaveBeenCalledWith('image-new')

    const saved = await jsonRequest(`${handle.url}/v1/images`, {
      method: 'POST',
      body: { instanceId: 'inst-1', name: 'deps-v1', wait: true, timeoutSeconds: 30 },
    })
    expect(saved.status).toBe(201)
    expect(api.saveImage).toHaveBeenCalledWith({
      instanceId: 'inst-1',
      name: 'deps-v1',
      wait: true,
      timeoutSeconds: 30,
    })

    const waited = await jsonRequest(`${handle.url}/v1/images/image-new/wait`, {
      method: 'POST',
      body: { timeoutSeconds: 20 },
    })
    expect(waited.status).toBe(200)
    expect(api.waitForImage).toHaveBeenCalledWith('image-new', { timeoutSeconds: 20 })

    const created = await jsonRequest(`${handle.url}/v1/pro/instances`, {
      method: 'POST',
      body: {
        imageUuid: 'image-new',
        instanceName: 'deps-probe',
        region: 'westDC3',
        systemDiskSizeGb: 100,
      },
    })
    expect(created.status).toBe(201)
    expect(api.createProInstance).toHaveBeenCalledWith({
      imageUuid: 'image-new',
      instanceName: 'deps-probe',
      region: 'westDC3',
      systemDiskSizeGb: 100,
    })
  })
})

describe('REST：校验失败与统一错误体', () => {
  it('请求体/查询参数非法返回 400 CONFIG_INVALID + details，不调用后端', async () => {
    const api = makeApi()
    const { handle } = await start(api)

    const badJson = await fetch(`${handle.url}/v1/plans`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{not json',
    })
    expect(badJson.status).toBe(400)
    expect(await badJson.json()).toMatchObject({ error: { code: 'CONFIG_INVALID' } })

    const missing = await jsonRequest(`${handle.url}/v1/plans`, {
      method: 'POST',
      body: { ttlMinutes: 10 },
    })
    expect(missing.status).toBe(400)
    const missingBody = (await missing.json()) as { error: { code: string; details: { issues: unknown[] } } }
    expect(missingBody.error.code).toBe('CONFIG_INVALID')
    expect(missingBody.error.details.issues.length).toBeGreaterThan(0)

    const extra = await jsonRequest(`${handle.url}/v1/plans`, {
      method: 'POST',
      body: { profileId: 'dev', count: 1 },
    })
    expect(extra.status).toBe(400)

    const badTtl = await jsonRequest(`${handle.url}/v1/plans`, {
      method: 'POST',
      body: { profileId: 'dev', ttlMinutes: 0 },
    })
    expect(badTtl.status).toBe(400)

    const badContentType = await fetch(`${handle.url}/v1/plans`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: JSON.stringify({ profileId: 'dev' }),
    })
    expect(badContentType.status).toBe(415)
    expect(await badContentType.json()).toMatchObject({
      error: { code: 'UNSUPPORTED_MEDIA_TYPE' },
    })

    for (const path of [
      '/v1/plans?status=bogus',
      '/v1/plans/plan-1?balance=maybe',
      '/v1/runs?limit=0',
      '/v1/runs?state=bogus',
    ]) {
      const response = await fetch(`${handle.url}${path}`)
      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({ error: { code: 'CONFIG_INVALID' } })
    }

    for (const body of [
      { planId: 'plan-1', profileId: 'dev' },
      {},
      { planId: 'plan-1', createPlan: true },
    ]) {
      const response = await jsonRequest(`${handle.url}/v1/runs`, { method: 'POST', body })
      expect(response.status).toBe(400)
    }

    for (const body of [{}, { mode: 'gpu', targetMode: 'no-gpu' }]) {
      const response = await jsonRequest(`${handle.url}/v1/instances/inst-1/switch`, {
        method: 'POST',
        body,
      })
      expect(response.status).toBe(400)
    }

    for (const body of [{ command: '' }, { command: 'x', timeoutSeconds: 601 }]) {
      const response = await jsonRequest(`${handle.url}/v1/instances/inst-1/exec`, {
        method: 'POST',
        body,
      })
      expect(response.status).toBe(400)
    }

    const extraCancel = await jsonRequest(`${handle.url}/v1/runs/run-1/cancel`, {
      method: 'POST',
      body: { force: true },
    })
    expect(extraCancel.status).toBe(400)

    for (const request of [
      { url: '/v1/images', body: { instanceId: 'inst-1' } },
      { url: '/v1/images', body: { instanceId: 'inst-1', name: 'x', timeoutSeconds: 0 } },
      { url: '/v1/images', body: { instanceId: 'inst-1', name: 'x', extra: true } },
      { url: '/v1/pro/instances', body: { imageUuid: '' } },
      { url: '/v1/pro/instances', body: { imageUuid: 'image-new', unknown: true } },
    ]) {
      const response = await jsonRequest(`${handle.url}${request.url}`, {
        method: 'POST',
        body: request.body,
      })
      expect(response.status).toBe(400)
    }

    expect(api.createPlan).not.toHaveBeenCalled()
    expect(api.createRun).not.toHaveBeenCalled()
    expect(api.powerInstance).not.toHaveBeenCalled()
    expect(api.cancelRun).not.toHaveBeenCalled()
  })

  it('DeploydeckError 保留原 code 并映射到对应 HTTP 状态', async () => {
    const api = makeApi()
    const { handle } = await start(api)

    api.getStatus.mockRejectedValueOnce(new ConsolePageBusyError('run-deploy', '2 秒'))
    let response = await fetch(`${handle.url}/v1/status`)
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({
      error: { code: 'CONSOLE_PAGE_BUSY' },
    })

    api.getStatus.mockRejectedValueOnce(new PlanInvalidError('计划 plan-1 已于昨天过期。'))
    response = await fetch(`${handle.url}/v1/status`)
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ error: { code: 'PLAN_INVALID' } })

    api.getPlan.mockRejectedValueOnce(new PlanInvalidError('计划不存在：plan-x。请先通过 POST /v1/plans 创建计划。'))
    response = await fetch(`${handle.url}/v1/plans/plan-x`)
    expect(response.status).toBe(404)
    expect(await response.json()).toMatchObject({
      error: { code: 'PLAN_INVALID', message: expect.stringContaining('计划不存在') },
    })

    api.getRun.mockRejectedValueOnce(new HttpError(404, 'RUN_NOT_FOUND', '执行记录不存在。'))
    response = await fetch(`${handle.url}/v1/runs/nope`)
    expect(response.status).toBe(404)
    expect(await response.json()).toMatchObject({ error: { code: 'RUN_NOT_FOUND' } })

    api.cancelRun.mockRejectedValueOnce(new HttpError(409, 'RUN_NOT_CANCELLABLE', '已结束。'))
    response = await jsonRequest(`${handle.url}/v1/runs/run-1/cancel`, { method: 'POST' })
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ error: { code: 'RUN_NOT_CANCELLABLE' } })

    api.powerInstance.mockRejectedValueOnce(new InstanceNotRunningError('inst-1', '已关机'))
    response = await jsonRequest(`${handle.url}/v1/instances/inst-1/power`, {
      method: 'POST',
      body: { action: 'on', mode: 'no-gpu' },
    })
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({
      error: { code: 'INSTANCE_NOT_RUNNING' },
    })

    api.getStatus.mockRejectedValueOnce(new LoginRequiredError())
    response = await fetch(`${handle.url}/v1/status`)
    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({ error: { code: 'LOGIN_REQUIRED' } })

    api.probeInstance.mockRejectedValueOnce(new ProbeFailedError('探测失败'))
    response = await jsonRequest(`${handle.url}/v1/instances/inst-1/probe`, { method: 'POST' })
    expect(response.status).toBe(502)
    expect(await response.json()).toMatchObject({ error: { code: 'PROBE_FAILED' } })

    api.getStatus.mockRejectedValueOnce(new Error('boom'))
    response = await fetch(`${handle.url}/v1/status`)
    expect(response.status).toBe(500)
    expect(await response.json()).toMatchObject({ error: { code: 'UNEXPECTED', message: 'boom' } })
  })

  it('跨源写请求被 Origin 白名单拒绝，同源与无 Origin 的本机调用放行', async () => {
    const api = makeApi()
    const { handle, origin } = await start(api)

    const evil = await jsonRequest(`${handle.url}/v1/plans`, {
      method: 'POST',
      body: { profileId: 'dev' },
      headers: { Origin: 'https://evil.example' },
    })
    expect(evil.status).toBe(403)
    expect(await evil.json()).toMatchObject({ error: { code: 'FORBIDDEN_ORIGIN' } })
    expect(api.createPlan).not.toHaveBeenCalled()

    const sameOrigin = await jsonRequest(`${handle.url}/v1/plans`, {
      method: 'POST',
      body: { profileId: 'dev' },
      headers: { Origin: origin },
    })
    expect(sameOrigin.status).toBe(201)

    const read = await fetch(`${handle.url}/v1/plans`, {
      headers: { Origin: 'https://evil.example' },
    })
    expect(read.status).toBe(200)
  })
})

describe('阶段 3 REST：creds / login / tunnel / guards', () => {
  it('credentials 仅 POST+confirm+JSON 显式读取，响应禁止缓存', async () => {
    const api = makeApi()
    const { handle } = await start(api)

    const ok = await jsonRequest(`${handle.url}/v1/instances/inst-1/credentials`, {
      method: 'POST',
      body: { confirm: true },
    })
    expect(ok.status).toBe(200)
    expect(ok.headers.get('cache-control')).toContain('no-store')
    expect(ok.headers.get('pragma')).toBe('no-cache')
    expect(ok.headers.get('expires')).toBe('0')
    expect(ok.headers.get('x-content-type-options')).toBe('nosniff')
    expect(await ok.json()).toEqual(sampleCredentials)
    expect(api.readCredentials).toHaveBeenCalledWith('inst-1')

    for (const body of [{}, { confirm: false }, { confirm: true, extra: 1 }]) {
      const response = await jsonRequest(`${handle.url}/v1/instances/inst-1/credentials`, {
        method: 'POST',
        body,
      })
      expect(response.status).toBe(400)
    }
    const query = await jsonRequest(`${handle.url}/v1/instances/inst-1/credentials?leak=1`, {
      method: 'POST',
      body: { confirm: true },
    })
    expect(query.status).toBe(400)
    const wrongContent = await fetch(`${handle.url}/v1/instances/inst-1/credentials`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: JSON.stringify({ confirm: true }),
    })
    expect(wrongContent.status).toBe(415)
    const evilOrigin = await jsonRequest(`${handle.url}/v1/instances/inst-1/credentials`, {
      method: 'POST',
      body: { confirm: true },
      headers: { Origin: 'https://evil.example' },
    })
    expect(evilOrigin.status).toBe(403)
    expect(api.readCredentials).toHaveBeenCalledTimes(1)
  })

  it('login / tunnels / guards 路由与校验', async () => {
    const api = makeApi()
    const { handle } = await start(api)

    const login = await jsonRequest(`${handle.url}/v1/login`, { method: 'POST' })
    expect(login.status).toBe(202)
    expect(login.headers.get('location')).toBe('/v1/login/login-1')
    expect(api.startLogin).toHaveBeenCalledWith({})

    const loginWithTimeout = await jsonRequest(`${handle.url}/v1/login`, {
      method: 'POST',
      body: { timeoutSeconds: 60 },
    })
    expect(loginWithTimeout.status).toBe(202)
    expect(api.startLogin).toHaveBeenLastCalledWith({ timeoutSeconds: 60 })

    for (const body of [{ timeoutSeconds: 0 }, { timeoutSeconds: 3601 }, { password: 'x' }]) {
      const response = await jsonRequest(`${handle.url}/v1/login`, { method: 'POST', body })
      expect(response.status).toBe(400)
    }
    const listLogins = await jsonRequest(`${handle.url}/v1/login`)
    expect(listLogins.status).toBe(200)
    expect(await listLogins.json()).toMatchObject({ logins: [{ loginId: 'login-1' }] })
    const getLogin = await jsonRequest(`${handle.url}/v1/login/login-1`)
    expect(getLogin.status).toBe(200)
    expect(api.getLogin).toHaveBeenCalledWith('login-1')

    const tunnel = await jsonRequest(`${handle.url}/v1/tunnels`, {
      method: 'POST',
      body: { instanceId: 'inst-1', localPort: 16006, remotePort: 6006 },
    })
    expect(tunnel.status).toBe(201)
    expect(tunnel.headers.get('location')).toBe('/v1/tunnels/tunnel-1')
    expect(api.startTunnel).toHaveBeenCalledWith({
      instanceId: 'inst-1',
      localPort: 16006,
      remotePort: 6006,
    })
    for (const body of [
      { instanceId: 'inst-1', localPort: 0, remotePort: 6006 },
      { instanceId: 'inst-1', localPort: 16006, remotePort: 70000 },
      {
        instanceId: 'inst-1',
        localPort: 16006,
        remotePort: 6006,
        remoteHost: 'evil.example',
      },
    ]) {
      const response = await jsonRequest(`${handle.url}/v1/tunnels`, { method: 'POST', body })
      expect(response.status).toBe(400)
    }
    const listTunnels = await jsonRequest(`${handle.url}/v1/tunnels?state=open`)
    expect(listTunnels.status).toBe(200)
    expect(api.listTunnels).toHaveBeenCalledWith({ state: 'open' })
    expect((await jsonRequest(`${handle.url}/v1/tunnels/tunnel-1`)).status).toBe(200)
    const stop = await jsonRequest(`${handle.url}/v1/tunnels/tunnel-1/stop`, { method: 'POST' })
    expect(stop.status).toBe(200)
    expect(api.stopTunnel).toHaveBeenCalledWith('tunnel-1')

    const guards = await jsonRequest(`${handle.url}/v1/guards`)
    expect(guards.status).toBe(200)
    expect(await guards.json()).toMatchObject({
      planGuard: { enabled: false, mutationEndpoints: true },
      idleGuard: { enabled: true, mutationEndpoints: true },
    })

    const planRun = await jsonRequest(`${handle.url}/v1/guards/plan-guard/run`, {
      method: 'POST',
    })
    expect(planRun.status).toBe(200)
    expect(await planRun.json()).toMatchObject({ report: { activePlanCount: 0 } })
    expect(api.runPlanGuard).toHaveBeenCalledTimes(1)
    const idleRun = await jsonRequest(`${handle.url}/v1/guards/idle-guard/run`, {
      method: 'POST',
    })
    expect(idleRun.status).toBe(200)
    expect(await idleRun.json()).toMatchObject({ hadRunningInstance: false })
    expect(api.runIdleGuard).toHaveBeenCalledTimes(1)
    const badRunBody = await jsonRequest(`${handle.url}/v1/guards/plan-guard/run`, {
      method: 'POST',
      body: { force: true },
    })
    expect(badRunBody.status).toBe(400)
  })

  it('阶段3错误映射：未知资源与凭证/隧道错误保留 code', async () => {
    const api = makeApi()
    const { handle } = await start(api)

    api.readCredentials.mockRejectedValueOnce(new ProbeFailedError('读取失败', {}))
    let response = await jsonRequest(`${handle.url}/v1/instances/inst-1/credentials`, {
      method: 'POST',
      body: { confirm: true },
    })
    expect(response.status).toBe(502)
    expect(await response.json()).toMatchObject({ error: { code: 'PROBE_FAILED' } })

    api.getLogin.mockRejectedValueOnce(new HttpError(404, 'LOGIN_NOT_FOUND', '不存在'))
    response = await fetch(`${handle.url}/v1/login/nope`)
    expect(response.status).toBe(404)
    expect(await response.json()).toMatchObject({ error: { code: 'LOGIN_NOT_FOUND' } })

    api.getTunnel.mockRejectedValueOnce(new HttpError(404, 'TUNNEL_NOT_FOUND', '不存在'))
    response = await fetch(`${handle.url}/v1/tunnels/nope`)
    expect(response.status).toBe(404)
    expect(await response.json()).toMatchObject({ error: { code: 'TUNNEL_NOT_FOUND' } })
  })
})
