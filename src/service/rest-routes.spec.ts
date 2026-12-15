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
import { startHttpService, type ExecExecutor, type ServiceHandle } from './server.js'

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
    close: vi.fn(async () => undefined),
  }
}

async function start(
  api: FakeApi,
  execute: ExecExecutor = async () => 0,
): Promise<{ readonly handle: ServiceHandle; readonly origin: string }> {
  const handle = await startHttpService({
    host: '127.0.0.1',
    port: 0,
    meta: { version: 'test', startedAt: '2026-12-16T05:00:00+08:00' },
    execute,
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

    api.getPlan.mockRejectedValueOnce(new PlanInvalidError('计划不存在：plan-x。请先执行 plan create。'))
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
    let executed = 0
    const { handle, origin } = await start(api, async () => {
      executed += 1
      return 0
    })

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

    // 旧 /v1/exec 也受跨源写保护。
    const evilExec = await fetch(`${handle.url}/v1/exec`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Origin: 'https://evil.example' },
      body: JSON.stringify({ argv: ['status'], cwd: '/tmp' }),
    })
    expect(evilExec.status).toBe(403)
    expect(executed).toBe(0)

    const read = await fetch(`${handle.url}/v1/plans`, {
      headers: { Origin: 'https://evil.example' },
    })
    expect(read.status).toBe(200)
  })
})
