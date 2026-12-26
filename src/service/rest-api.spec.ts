import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createFixture, FakeProvider, makeInstance, INSTANCE_ID } from '../test-support/fixture.js'
import type { AppDependencies } from '../app/dependencies.js'
import type { TimedShutdownReceipt } from '../console/ports.js'
import { ConfigError, InstanceNotRunningError, PlanInvalidError, SshError } from '../errors.js'
import { createPageCoordinator } from './page-coordinator.js'
import { createRestApi, type RestRunView } from './rest-api.js'
import { HttpError } from './http-errors.js'
import type { ShellSession } from '../app/dependencies.js'
import type { ConsoleChannel } from '../console/ports.js'
import type { ConsoleSession } from '../console/channel-factory.js'
import type { ForwardedPort } from '../ssh/ssh-channel.js'

function deferred<T>(): {
  readonly promise: Promise<T>
  resolve(value: T): void
  reject(error: unknown): void
} {
  let resolve: (value: T) => void = () => undefined
  let reject: (error: unknown) => void = () => undefined
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

class BlockingProvider extends FakeProvider {
  readonly atTimedShutdown = deferred<void>()

  override async setTimedShutdown(): Promise<TimedShutdownReceipt> {
    this.atTimedShutdown.resolve()
    return await new Promise<TimedShutdownReceipt>(() => undefined)
  }
}

async function waitForRun(
  api: ReturnType<typeof createRestApi>,
  runId: string,
  predicate: (run: RestRunView) => boolean,
  timeoutMs = 4000,
): Promise<RestRunView> {
  const deadline = Date.now() + timeoutMs
  let last: RestRunView | undefined
  for (;;) {
    last = await api.getRun(runId)
    if (predicate(last)) return last
    if (Date.now() >= deadline) {
      throw new Error(`等待 run ${runId} 终态超时：${JSON.stringify(last)}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

describe('REST API：共享用例与资源', () => {
  it('profiles / plans / balance / status 走共享应用层并释放页面租约', async () => {
    const fixture = await createFixture()
    const coordinator = createPageCoordinator()
    const api = createRestApi({
      createDeps: () => fixture.deps,
      pageCoordinator: coordinator,
    })

    const profiles = await api.listProfiles()
    expect(profiles.profiles.some((profile) => profile.id === 'asyncproxy-dev')).toBe(true)

    const created = await api.createPlan({
      profileId: 'asyncproxy-dev',
      ttlMinutes: 30,
      budgetCapYuan: 5,
    })
    expect(created.plan.profileId).toBe('asyncproxy-dev')
    expect(created.plan.budgetCapYuan).toBe(5)
    expect(created.timedShutdownAt).not.toBe(created.plan.expiresAt)

    const active = await api.listPlans({ status: 'active', balance: false })
    expect(active.plans).toHaveLength(1)
    expect(active.balanceYuan).toBeNull()
    const withBalance = await api.listPlans({ status: 'all', balance: true })
    expect(withBalance.plans).toHaveLength(1)
    expect(withBalance.balanceYuan).toBe(100)

    const single = await api.getPlan(created.plan.id, { balance: true })
    expect(single.plan.id).toBe(created.plan.id)
    expect(single.balanceYuan).toBe(100)
    expect(await api.getBalance()).toEqual({ balanceYuan: 100 })

    const status = await api.getStatus()
    expect(status.plans).toHaveLength(1)
    expect(status.plans[0]?.planId).toBe(created.plan.id)
    expect(status.ledger.status).toBe('missing')
    expect(coordinator.current()).toBeNull()
  })

  it('页面被占用时 REST 控制台操作在退避耗尽后抛 ConsolePageBusyError，且不触发后端调用', async () => {
    const fixture = await createFixture()
    const coordinator = createPageCoordinator()
    const api = createRestApi({
      createDeps: () => fixture.deps,
      pageCoordinator: coordinator,
      pageBusyRetry: { sleep: async () => undefined },
    })
    const plan = await api.createPlan({ profileId: 'asyncproxy-dev' })
    const held = coordinator.acquire('其它命令', 60_000)

    try {
      const operations: Array<() => Promise<unknown>> = [
        async () => await api.listPlans({ status: 'active', balance: true }),
        async () => await api.getPlan(plan.plan.id, { balance: true }),
        async () => await api.getBalance(),
        async () => await api.getStatus(),
        async () =>
          await api.powerInstance(INSTANCE_ID, { action: 'on', mode: 'no-gpu' }),
        async () => await api.switchInstance(INSTANCE_ID, { targetMode: 'gpu' }),
        async () => await api.probeInstance(INSTANCE_ID),
        async () => await api.getAddresses(INSTANCE_ID),
        async () => await api.execInstance(INSTANCE_ID, { command: 'echo hi' }),
        async () => await api.teardownPlan(plan.plan.id),
        async () => await api.createRun({ planId: plan.plan.id }),
      ]
      for (const operation of operations) {
        await expect(operation()).rejects.toMatchObject({ code: 'CONSOLE_PAGE_BUSY' })
      }
      expect(fixture.provider.calls).toEqual([])
    } finally {
      held.release()
    }
    expect(coordinator.current()).toBeNull()
  })

  it('刚开机 exec/status 遇瞬时 idle-guard 占用时有限次退避重试成功，耗尽则 Fail Fast 且不杀守护', async () => {
    const fixture = await createFixture()
    fixture.provider.snapshots = [makeInstance({ status: 'running', statusRaw: '运行中' })]
    const coordinator = createPageCoordinator()
    const delays: number[] = []
    let held = coordinator.acquire('idle-guard', 60_000)

    const api = createRestApi({
      createDeps: () => fixture.deps,
      pageCoordinator: coordinator,
      pageBusyRetry: {
        sleep: async (ms) => {
          delays.push(ms)
          if (delays.length === 2) {
            held.release()
          }
        },
      },
    })

    const exec = await api.execInstance(INSTANCE_ID, { command: 'echo ok', timeoutSeconds: 30 })
    expect(exec.exitCode).toBe(0)
    expect(delays).toEqual([2_000, 3_000])
    expect(held.signal.aborted).toBe(false)
    expect(coordinator.current()).toBeNull()

    // 持续占用超过最大重试次数时 Fail Fast，不杀守护。
    const exhaustedDelays: number[] = []
    held = coordinator.acquire('idle-guard', 60_000)
    const strictApi = createRestApi({
      createDeps: () => fixture.deps,
      pageCoordinator: coordinator,
      pageBusyRetry: {
        sleep: async (ms) => {
          exhaustedDelays.push(ms)
        },
      },
    })
    try {
      await expect(strictApi.getStatus()).rejects.toMatchObject({
        code: 'CONSOLE_PAGE_BUSY',
        message: expect.stringMatching(/idle-guard.*已退避重试 3 次/),
      })
      expect(exhaustedDelays).toEqual([2_000, 3_000, 4_000])
      expect(held.signal.aborted).toBe(false)
    } finally {
      held.release()
    }
  })

  it('instances 动作与 exec/addresses 复用 provider/SSH 语义并释放租约', async () => {
    const fixture = await createFixture()
    const coordinator = createPageCoordinator()
    const api = createRestApi({
      createDeps: () => fixture.deps,
      pageCoordinator: coordinator,
    })

    const powered = await api.powerInstance(INSTANCE_ID, { action: 'on', mode: 'no-gpu' })
    expect(powered).toMatchObject({
      instanceId: INSTANCE_ID,
      action: 'on',
      powerOnMode: 'no-gpu',
      status: 'running',
    })
    expect(fixture.provider.calls).toContain('powerOn')

    const switched = await api.switchInstance(INSTANCE_ID, { targetMode: 'gpu' })
    expect(switched).toMatchObject({ targetMode: 'gpu', observedNoGpuMode: false, status: 'running' })

    const probe = await api.probeInstance(INSTANCE_ID)
    expect(probe).toMatchObject({ instanceId: INSTANCE_ID, reachable: true })

    const exec = await api.execInstance(INSTANCE_ID, { command: 'echo hi', timeoutSeconds: 30 })
    expect(exec).toMatchObject({
      instanceId: INSTANCE_ID,
      command: 'echo hi',
      timeoutSeconds: 30,
      exitCode: 0,
      timedOut: false,
      transportFailure: null,
    })
    expect(exec.logPath).toContain(`${INSTANCE_ID}/command.log`)
    await expect(access(exec.logPath)).resolves.toBeUndefined()

    const originalOpenShell = fixture.deps.openShell
    fixture.deps.openShell = async (options) => {
      const session = await originalOpenShell(options)
      return {
        ...session,
        exec: async () => ({
          exitCode: 0,
          stdoutTail:
            'AutoDLService6006URL=https://example.test:8443\n' +
            'AutoDLContainerUUID=uuid-1\n' +
            'AutoDLRegion=west-B\n',
          stderrTail: '',
          stdoutBytes: 0,
          stderrBytes: 0,
          durationMs: 1,
          timedOut: false,
        }),
      } satisfies ShellSession
    }
    try {
      const addresses = await api.getAddresses(INSTANCE_ID)
      expect(addresses).toMatchObject({
        instanceId: INSTANCE_ID,
        containerUuid: 'uuid-1',
        region: 'west-B',
        services: [{ port: 6006, url: 'https://example.test:8443' }],
      })
    } finally {
      fixture.deps.openShell = originalOpenShell
    }

    // 已关机实例 probe/exec 报 INSTANCE_NOT_RUNNING。
    fixture.provider.snapshots = [makeInstance({ status: 'stopped', statusRaw: '已关机' })]
    await expect(api.probeInstance(INSTANCE_ID)).rejects.toBeInstanceOf(InstanceNotRunningError)
    expect(coordinator.current()).toBeNull()
  })

  it('teardown 同步完成、写账本并关闭计划；重复 teardown 抛 PLAN_INVALID', async () => {
    const fixture = await createFixture()
    const coordinator = createPageCoordinator()
    const api = createRestApi({
      createDeps: () => fixture.deps,
      pageCoordinator: coordinator,
      runIdGenerator: () => 'run-rest-teardown',
    })
    const created = await api.createPlan({ profileId: 'asyncproxy-dev' })
    const started = await api.createRun({ planId: created.plan.id })
    expect(started.runId).toBe('run-rest-teardown')
    await waitForRun(api, started.runId, (run) => run.state === 'succeeded')

    // 默认 Fail Fast：没有本机证据目录与归档时拒绝直接释放。
    await expect(api.teardownPlan(created.plan.id)).rejects.toMatchObject({
      code: 'EVIDENCE_MISSING',
    })
    expect(fixture.provider.calls).not.toContain('destroy')

    const result = await api.teardownPlan(created.plan.id, { confirmReleaseWithoutArchive: true })
    expect(result.state).toBe('closed')
    expect(result.settledBeforeThisRun).toBe(false)
    expect(result.ledgerEntry).not.toBeNull()
    expect(fixture.provider.calls).toContain('destroy')
    expect(await fixture.readLedger()).toHaveLength(1)
    expect((await fixture.readPlan(created.plan.id)).state).toBe('closed')
    expect(coordinator.current()).toBeNull()

    await expect(api.teardownPlan(created.plan.id)).rejects.toMatchObject({
      code: 'PLAN_INVALID',
    })
  })

  it('teardown 前归档门禁：证据缺失时拦截且零销毁；归档齐备时放行', async () => {
    const fixture = await createFixture()
    const evidenceDir = join(fixture.stateDir, 'deploy-evidence')
    const coordinator = createPageCoordinator()
    const api = createRestApi({
      createDeps: () => fixture.deps,
      pageCoordinator: coordinator,
      runIdGenerator: () => 'run-rest-archive',
      deployDir: evidenceDir,
    })
    const created = await api.createPlan({ profileId: 'asyncproxy-dev' })
    const started = await api.createRun({ planId: created.plan.id })
    await waitForRun(api, started.runId, (run) => run.state === 'succeeded')

    // 只放 sglang 日志、缺采样 JSONL：显式列出归档路径仍被阻断，不能销毁实例。
    await mkdir(join(evidenceDir, 'logs'), { recursive: true })
    await writeFile(
      join(evidenceDir, 'logs', 'tts-sglang.log'),
      '2026-12-23 02:50:00,000 Decode batch, #running-req: 1 #queue-req: 0 token usage: 10\n',
      'utf8',
    )
    await expect(
      api.teardownPlan(created.plan.id, {
        archive: {
          sglangDecodeLogPaths: ['logs/tts-sglang.log'],
          samplerJsonlPaths: ['usage/tts.jsonl'],
        },
      }),
    ).rejects.toMatchObject({
      code: 'EVIDENCE_MISSING',
      message: expect.stringContaining('usage/tts.jsonl'),
    })
    expect(fixture.provider.calls).not.toContain('destroy')
    expect((await fixture.readPlan(created.plan.id)).state).toBe('active')
    expect(coordinator.current()).toBeNull()

    // 补上采样 JSONL 后，未显式给路径也由证据目录自动识别并放行。
    await mkdir(join(evidenceDir, 'usage'), { recursive: true })
    await writeFile(
      join(evidenceDir, 'usage', 'tts.jsonl'),
      `${JSON.stringify({ t: '2026-12-23T02:50:00+08:00', epoch: 1, role: 'tts', gpu_util: 55 })}\n`,
      'utf8',
    )
    const result = await api.teardownPlan(created.plan.id)
    expect(result.state).toBe('closed')
    expect(fixture.provider.calls).toContain('destroy')
    expect(coordinator.current()).toBeNull()
  })

  it('门禁端点复用共享逻辑并在非 200 时阻断；gateFetch 可注入假实现', async () => {
    const fixture = await createFixture()
    const requested: string[] = []
    const api = createRestApi({
      createDeps: () => fixture.deps,
      pageCoordinator: createPageCoordinator(),
      gateFetch: async (url) => {
        requested.push(url)
        if (url.endsWith('/health')) return { status: 503 }
        if (url.includes('fa.example.test')) return { status: 404 }
        return { status: 200 }
      },
    })
    await expect(
      api.checkLocalHealth({ baseUrl: 'http://127.0.0.1:3000' }),
    ).rejects.toMatchObject({ code: 'HEALTH_CHECK_FAILED' })
    await expect(
      api.checkPublicOpenApi({
        services: [
          { port: 6006, url: 'https://tts.example.test:8443' },
          { port: 6008, url: 'https://fa.example.test:8443' },
        ],
      }),
    ).rejects.toMatchObject({
      code: 'HEALTH_CHECK_FAILED',
      message: expect.stringContaining('FA'),
    })
    expect(requested).toEqual([
      'http://127.0.0.1:3000/health',
      'https://tts.example.test:8443/openapi.json',
      'https://fa.example.test:8443/openapi.json',
    ])
  })
})

describe('REST API：异步 run 生命周期与取消', () => {
  it('POST 异步启动，经 profileId+createPlan 创建计划；可轮询、列表过滤与重启后读取', async () => {
    const fixture = await createFixture()
    const coordinator = createPageCoordinator()
    const api = createRestApi({
      createDeps: () => fixture.deps,
      pageCoordinator: coordinator,
      runIdGenerator: () => 'run-rest-async',
    })

    const view = await api.createRun({ profileId: 'asyncproxy-dev', createPlan: true })
    expect(view).toMatchObject({
      id: 'run-rest-async',
      runId: 'run-rest-async',
      profileId: 'asyncproxy-dev',
      cancelRequested: false,
      error: null,
      links: {
        self: '/v1/runs/run-rest-async',
        cancel: '/v1/runs/run-rest-async/cancel',
      },
    })
    expect(view.createdPlanId).toBeDefined()

    const finished = await waitForRun(
      api,
      'run-rest-async',
      (run) => run.state === 'succeeded',
    )
    expect(finished.finishedAt).not.toBeNull()
    expect(finished.instanceId).toBe(INSTANCE_ID)
    expect(finished.steps.length).toBeGreaterThan(0)
    expect(await fixture.readRun('run-rest-async')).toMatchObject({ state: 'succeeded' })
    expect(coordinator.current()).toBeNull()

    const listed = await api.listRuns({
      planId: view.planId,
      profileId: 'asyncproxy-dev',
      state: 'succeeded',
      limit: 5,
    })
    expect(listed.runs.map((run) => run.runId)).toEqual(['run-rest-async'])

    // 新实例模拟服务重启后的读取：不依赖内存 job 也能读落盘记录。
    const restarted = createRestApi({
      createDeps: () => fixture.deps,
      pageCoordinator: createPageCoordinator(),
    })
    const historical = await restarted.getRun('run-rest-async')
    expect(historical.state).toBe('succeeded')
    expect(historical.runId).toBe('run-rest-async')
  })

  it('取消正在执行的 run：中止等待、停机收尾、写回错误与取消标记并释放租约', async () => {
    const fixture = await createFixture({
      providerFactory: (clock) => new BlockingProvider(clock, [makeInstance()]),
    })
    const blocking = fixture.provider as BlockingProvider
    const coordinator = createPageCoordinator()
    const api = createRestApi({
      createDeps: () => fixture.deps,
      pageCoordinator: coordinator,
      runIdGenerator: () => 'run-rest-cancel',
    })
    const plan = await api.createPlan({ profileId: 'asyncproxy-dev' })
    const started = await api.createRun({ planId: plan.plan.id })
    expect(started.runId).toBe('run-rest-cancel')

    await blocking.atTimedShutdown.promise
    const running = await api.getRun('run-rest-cancel')
    expect(['created', 'running']).toContain(running.state)

    const cancelRequested = await api.cancelRun('run-rest-cancel')
    expect(cancelRequested.cancelRequested).toBe(true)
    expect(cancelRequested.cancelRequestedAt).not.toBeNull()

    const terminal = await waitForRun(
      api,
      'run-rest-cancel',
      (run) => run.state !== 'created' && run.state !== 'running' && run.state !== 'queued',
    )
    expect(terminal.state).toBe('stray')
    expect(terminal.cancelRequested).toBe(true)
    expect(terminal.error?.code).toBe('COMMAND_ABORTED')
    expect(fixture.provider.calls).toContain('powerOff')
    expect(coordinator.current()).toBeNull()

    const record = await fixture.readRun('run-rest-cancel')
    expect(record.state).toBe('stray')
    expect(record.errorCode).toBe('COMMAND_ABORTED')
    expect(record.cancelRequestedAt).toBe(cancelRequested.cancelRequestedAt)
    expect((await fixture.readPlan(plan.plan.id)).state).toBe('stopped-pending-settlement')

    await expect(api.cancelRun('run-rest-cancel')).rejects.toMatchObject({
      status: 409,
      code: 'RUN_NOT_CANCELLABLE',
    })
    await expect(api.getRun('run-missing')).rejects.toBeInstanceOf(HttpError)
    await expect(api.getRun('run-missing')).rejects.toMatchObject({
      status: 404,
      code: 'RUN_NOT_FOUND',
    })
  })

  it('未授权 createPlan 且无生效计划时 POST runs 直接失败，不创建 run 记录', async () => {
    const fixture = await createFixture()
    const coordinator = createPageCoordinator()
    const api = createRestApi({
      createDeps: () => fixture.deps,
      pageCoordinator: coordinator,
    })

    await expect(api.createRun({ profileId: 'asyncproxy-dev' })).rejects.toBeInstanceOf(
      PlanInvalidError,
    )
    expect(coordinator.current()).toBeNull()
    expect(await api.listRuns({})).toEqual({ runs: [] })
  })

  it('取消后错误信息与取消标记落盘，历史 run 在无内存 job 时可读', async () => {
    const fixture = await createFixture({
      providerFactory: (clock) => new BlockingProvider(clock, [makeInstance()]),
    })
    const blocking = fixture.provider as BlockingProvider
    const api = createRestApi({
      createDeps: () => fixture.deps,
      pageCoordinator: createPageCoordinator(),
      runIdGenerator: () => 'run-rest-cancel-history',
    })
    const plan = await api.createPlan({ profileId: 'asyncproxy-dev' })
    await api.createRun({ planId: plan.plan.id })
    await blocking.atTimedShutdown.promise
    await api.cancelRun('run-rest-cancel-history')
    await waitForRun(api, 'run-rest-cancel-history', (run) => run.state === 'stray')

    const fresh = createRestApi({
      createDeps: () => fixture.deps,
      pageCoordinator: createPageCoordinator(),
    })
    const history = await fresh.getRun('run-rest-cancel-history')
    expect(history.error?.code).toBe('COMMAND_ABORTED')
    expect(history.cancelRequested).toBe(true)
    expect(history.cancelRequestedAt).not.toBeNull()
  })
})

describe('REST API：共享依赖工厂', () => {
  it('ServiceDeps 工厂共享 accessGate/consolePage，并固定 keepPage/dedicated/background', async () => {
    const { createServiceDepsFactory } = await import('./service-deps.js')
    const captured: unknown[] = []
    const fakeGate = {} as never
    const consolePage = { targetId: 'PAGE-1' }
    const onServicePageTarget = (): void => undefined
    const factory = createServiceDepsFactory({
      accessGate: fakeGate,
      consolePage,
      onServicePageTarget,
      createDependencies: (options) => {
        captured.push(options)
        return {} as AppDependencies
      },
    })
    const controller = new AbortController()
    factory(controller.signal)
    factory()
    factory(undefined, { backgroundLaunch: false })
    expect(captured[0]).toMatchObject({
      accessGate: fakeGate,
      consolePage,
      onServicePageTarget,
      keepPage: true,
      pageBinding: 'dedicated',
      backgroundLaunch: true,
      abortSignal: controller.signal,
    })
    expect(captured[1]).not.toHaveProperty('abortSignal')
    expect((captured[1] as { accessGate?: unknown }).accessGate).toBe(fakeGate)
    expect((captured[1] as { consolePage?: unknown }).consolePage).toBe(consolePage)
    expect((captured[2] as { backgroundLaunch?: unknown }).backgroundLaunch).toBe(false)
  })
})

describe('阶段 3 REST API：creds / login / tunnel / guards', () => {
  it('credentials 读取复用 openCredentials，日志与错误不含密码，租约释放', async () => {
    const fixture = await createFixture()
    const password = 'sentinel-cred-pass-9f2c'
    const logs: string[] = []
    const closed = { count: 0 }
    const deps: AppDependencies = {
      ...fixture.deps,
      logger: {
        info: (event, fields) => logs.push(JSON.stringify({ event, fields })),
        warn: (event, fields) => logs.push(JSON.stringify({ event, fields })),
        error: (event, fields) => logs.push(JSON.stringify({ event, fields })),
      },
      commandEvidenceDir: async (command, instanceId) =>
        `/state/${command}/${instanceId}`,
      openCredentials: async () => ({
        readCredentials: async () => ({
          host: 'region-cred.autodl.com',
          port: 2222,
          user: 'root',
          password,
        }),
        close: async () => {
          closed.count += 1
        },
      }),
    }
    const coordinator = createPageCoordinator()
    const api = createRestApi({ createDeps: () => deps, pageCoordinator: coordinator })

    const result = await api.readCredentials(INSTANCE_ID)
    expect(result).toEqual({
      instanceId: INSTANCE_ID,
      host: 'region-cred.autodl.com',
      port: 2222,
      user: 'root',
      password,
    })
    expect(closed.count).toBe(1)
    expect(logs.join('\n')).not.toContain(password)
    expect(logs.join('\n')).not.toContain('root')
    expect(logs.join('\n')).toContain('region-cred.autodl.com')
    expect(coordinator.current()).toBeNull()

    await expect(api.readCredentials('')).rejects.toBeInstanceOf(ConfigError)
  })

  function makeLoginApi(
    fixture: Awaited<ReturnType<typeof createFixture>>,
    mode: 'success' | 'timeout',
    id: string,
  ): { readonly api: ReturnType<typeof createRestApi>; readonly state: { closed: number } } {
    const state = { closed: 0 }
    const probe =
      mode === 'success'
        ? {
            url: 'https://www.autodl.com/console/instance/list',
            readyState: 'complete',
            loginEntryTexts: [],
          }
        : {
            url: 'https://www.autodl.com/login',
            readyState: 'complete',
            loginEntryTexts: ['登录'],
          }
    const channel = {
      goto: async () => undefined,
      currentUrl: async () => probe.url,
      evaluate: async <Result,>() => probe as Result,
      click: async () => undefined,
      type: async () => undefined,
      clickAndWaitForResponse: async () => true,
      countVisible: async () => 1,
      waitFor: async () => undefined,
      waitForGone: async () => undefined,
      screenshot: async () => undefined,
      close: async () => undefined,
    } satisfies ConsoleChannel
    const session = {
      channel,
      chrome: {} as never,
      pageTargetId: 'PAGE-LOGIN',
      mcp: undefined,
      isLoggedIn: async () => mode === 'success',
      ensureLoggedIn: async () => undefined,
      close: async () => {
        state.closed += 1
      },
    } as unknown as ConsoleSession
    const deps: AppDependencies = {
      ...fixture.deps,
      openConsoleSession: async () => session,
    }
    const api = createRestApi({
      createDeps: (_signal, overrides) => {
        expect(overrides?.backgroundLaunch).toBe(false)
        return deps
      },
      pageCoordinator: createPageCoordinator(),
      loginIdGenerator: () => id,
    })
    return { api, state }
  }

  it('login 后台执行并可查询状态：成功路径释放租约与关闭会话', async () => {
    const fixture = await createFixture()
    const { api, state } = makeLoginApi(fixture, 'success', 'login-ok')
    const started = await api.startLogin({ timeoutSeconds: 30 })
    expect(started.loginId).toBe('login-ok')
    expect(['pending', 'running', 'succeeded']).toContain(started.state)

    const deadline = Date.now() + 2000
    let job = await api.getLogin('login-ok')
    while (job.state === 'pending' || job.state === 'running') {
      if (Date.now() > deadline) throw new Error('login success timeout')
      await new Promise((resolve) => setTimeout(resolve, 10))
      job = await api.getLogin('login-ok')
    }
    expect(job.state).toBe('succeeded')
    expect(job.url).toContain('/console/instance/list')
    expect(job.error).toBeNull()
    expect(state.closed).toBe(1)
    expect((await api.listLogins()).logins.map((item) => item.loginId)).toContain('login-ok')
    expect(await api.getLogin('missing').catch((error: unknown) => error)).toMatchObject({
      status: 404,
      code: 'LOGIN_NOT_FOUND',
    })
  })

  it('login 超时落 timed_out + LOGIN_REQUIRED，且拒绝并发占用', async () => {
    const fixture = await createFixture()
    const { api, state } = makeLoginApi(fixture, 'timeout', 'login-timeout')
    await api.startLogin({ timeoutSeconds: 2 })
    const deadline = Date.now() + 2000
    let job = await api.getLogin('login-timeout')
    while (job.state === 'pending' || job.state === 'running') {
      if (Date.now() > deadline) throw new Error('login timeout wait')
      await new Promise((resolve) => setTimeout(resolve, 10))
      job = await api.getLogin('login-timeout')
    }
    expect(job.state).toBe('timed_out')
    expect(job.error?.code).toBe('LOGIN_REQUIRED')
    expect(state.closed).toBe(1)

    const coordinator = createPageCoordinator()
    const held = coordinator.acquire('other', 1000)
    const busyApi = createRestApi({
      createDeps: () => fixture.deps,
      pageCoordinator: coordinator,
      pageBusyRetry: { sleep: async () => undefined },
    })
    await expect(busyApi.startLogin({})).rejects.toMatchObject({ code: 'CONSOLE_PAGE_BUSY' })
    held.release()
  })

  function createTunnelHarness(fixture: Awaited<ReturnType<typeof createFixture>>) {
    const opens: Array<{
      instanceId: string
      localPort: number
      remotePort: number
      listenHost: string
      remoteHost: string
      logDir: string
      signal: AbortSignal
    }> = []
    const state = {
      closeCalls: 0,
      wait: deferred<void>(),
      rejectWait: null as ((error: unknown) => void) | null,
      failWith: null as Error | null,
    }
    const deps: AppDependencies = {
      ...fixture.deps,
      openForward: async (request) => {
        opens.push(request)
        if (state.failWith !== null) {
          throw state.failWith
        }
        const forwarding: ForwardedPort = {
          localPort: request.localPort,
          wait: async () => {
            if (state.failWith !== null) throw state.failWith
            await state.wait.promise
          },
          close: async () => {
            state.closeCalls += 1
            state.wait.resolve()
          },
        }
        return forwarding
      },
      commandEvidenceDir: async (command, instanceId) => `/state/${command}/${instanceId}`,
    }
    return { deps, opens, state }
  }

  it('tunnel 启停/列表/超时清理：只绑回环并复用 openForward，服务关闭清理', async () => {
    const fixture = await createFixture()
    const harness = createTunnelHarness(fixture)
    const coordinator = createPageCoordinator()
    const api = createRestApi({
      createDeps: () => harness.deps,
      pageCoordinator: coordinator,
      tunnelIdGenerator: () => 'tunnel-1',
      tunnelTimeoutMs: 40,
    })

    const started = await api.startTunnel({ instanceId: INSTANCE_ID, localPort: 16006, remotePort: 6006 })
    expect(started).toMatchObject({
      tunnelId: 'tunnel-1',
      state: 'open',
      listenHost: '127.0.0.1',
      remoteHost: '127.0.0.1',
    })
    expect(harness.opens[0]).toMatchObject({
      instanceId: INSTANCE_ID,
      localPort: 16006,
      remotePort: 6006,
      listenHost: '127.0.0.1',
      remoteHost: '127.0.0.1',
    })
    expect(coordinator.current()).toBeNull()
    expect((await api.listTunnels({ state: 'open' })).tunnels).toHaveLength(1)
    expect((await api.getTunnel('tunnel-1')).state).toBe('open')

    const stopped = await api.stopTunnel('tunnel-1')
    expect(stopped).toMatchObject({ state: 'closed', closeReason: 'requested' })
    expect(harness.opens[0]?.signal.aborted).toBe(true)
    expect(harness.state.closeCalls).toBe(1)
    expect((await api.stopTunnel('tunnel-1')).state).toBe('closed')
    expect(harness.state.closeCalls).toBe(1)
    await expect(api.getTunnel('missing')).rejects.toMatchObject({
      status: 404,
      code: 'TUNNEL_NOT_FOUND',
    })

    // 超时清理
    const timeoutHarness = createTunnelHarness(fixture)
    const timeoutApi = createRestApi({
      createDeps: () => timeoutHarness.deps,
      pageCoordinator: createPageCoordinator(),
      tunnelIdGenerator: () => 'tunnel-timeout',
      tunnelTimeoutMs: 30,
    })
    await timeoutApi.startTunnel({ instanceId: INSTANCE_ID, localPort: 16007, remotePort: 6007 })
    await new Promise((resolve) => setTimeout(resolve, 70))
    const timedOut = await timeoutApi.getTunnel('tunnel-timeout')
    expect(timedOut).toMatchObject({ state: 'closed', closeReason: 'timeout' })
    await timeoutApi.close()

    // 服务关闭清理 open 隧道
    const closeHarness = createTunnelHarness(fixture)
    const closeApi = createRestApi({
      createDeps: () => closeHarness.deps,
      pageCoordinator: createPageCoordinator(),
      tunnelIdGenerator: () => 'tunnel-close',
    })
    await closeApi.startTunnel({ instanceId: INSTANCE_ID, localPort: 16008, remotePort: 6008 })
    await closeApi.close()
    expect(await closeApi.getTunnel('tunnel-close')).toMatchObject({
      state: 'closed',
      closeReason: 'service_shutdown',
    })
    expect(closeHarness.state.closeCalls).toBe(1)
  })

  it('tunnel 异常断开标记 failed 并保留错误语义；端口/非法输入校验', async () => {
    const fixture = await createFixture()
    const harness = createTunnelHarness(fixture)
    const api = createRestApi({
      createDeps: () => harness.deps,
      pageCoordinator: createPageCoordinator(),
      tunnelIdGenerator: () => 'tunnel-fail',
    })
    await api.startTunnel({ instanceId: INSTANCE_ID, localPort: 16009, remotePort: 6009 })
    harness.state.wait.reject(new SshError('SSH_CONNECT_FAILED', '转发通道断开'))
    await new Promise((resolve) => setTimeout(resolve, 10))
    const failed = await api.getTunnel('tunnel-fail')
    expect(failed).toMatchObject({
      state: 'failed',
      closeReason: 'forward_failed',
      error: { code: 'SSH_CONNECT_FAILED', message: '转发通道断开' },
    })
    await api.close()

    const failHarness = createTunnelHarness(fixture)
    failHarness.state.failWith = new SshError('SSH_CONNECT_FAILED', '转发建连失败')
    const failApi = createRestApi({
      createDeps: () => failHarness.deps,
      pageCoordinator: createPageCoordinator(),
    })
    await expect(
      failApi.startTunnel({ instanceId: INSTANCE_ID, localPort: 16010, remotePort: 6010 }),
    ).rejects.toMatchObject({ code: 'SSH_CONNECT_FAILED' })

    await expect(
      failApi.startTunnel({ instanceId: INSTANCE_ID, localPort: 0, remotePort: 6006 }),
    ).rejects.toBeInstanceOf(ConfigError)
    await expect(
      failApi.startTunnel({ instanceId: '', localPort: 16006, remotePort: 6006 }),
    ).rejects.toBeInstanceOf(ConfigError)
  })

  it('guards 只读状态：默认关闭/项目配置校验/缺失阈值报告', async () => {
    const fixture = await createFixture()
    const api = createRestApi({
      createDeps: () => fixture.deps,
      pageCoordinator: createPageCoordinator(),
      planGuardEnabled: false,
    })
    const status = await api.getGuards()
    expect(status.planGuard).toMatchObject({
      enabled: false,
      defaultEnabled: false,
      balanceWarnBelowYuan: 10,
      configValid: true,
      mutationEndpoints: true,
    })
    expect(status.idleGuard).toMatchObject({
      enabled: true,
      defaultEnabled: true,
      configValid: true,
      mutationEndpoints: true,
    })
    expect(status.idleGuard.projects.length).toBeGreaterThan(0)

    const missingApi = createRestApi({
      createDeps: () => ({
        ...fixture.deps,
        readBalanceWarnBelowYuan: () => {
          throw new ConfigError('缺少余额告警阈值')
        },
      }),
      pageCoordinator: createPageCoordinator(),
      planGuardEnabled: true,
    })
    const missing = await missingApi.getGuards()
    expect(missing.planGuard).toMatchObject({
      enabled: true,
      balanceWarnBelowYuan: null,
      configValid: false,
    })
    expect(missing.planGuard.configError).toContain('缺少余额告警阈值')
  })

  it('guards 单轮巡检端点保留 --once 能力：获取租约并返回报告', async () => {
    const fixture = await createFixture()
    const coordinator = createPageCoordinator()
    const api = createRestApi({
      createDeps: () => fixture.deps,
      pageCoordinator: coordinator,
      planGuardEnabled: false,
      pageBusyRetry: { sleep: async () => undefined },
    })
    const planGuard = await api.runPlanGuard()
    expect(planGuard.report.activePlanCount).toBe(0)
    expect(coordinator.current()).toBeNull()

    const idleGuard = await api.runIdleGuard()
    expect(idleGuard.hadRunningInstance).toBe(false)
    expect(Array.isArray(idleGuard.report.instances)).toBe(true)
    expect(fixture.provider.calls).toContain('listInstances')
    expect(coordinator.current()).toBeNull()

    const held = coordinator.acquire('other', 60_000)
    try {
      await expect(api.runPlanGuard()).rejects.toMatchObject({ code: 'CONSOLE_PAGE_BUSY' })
      await expect(api.runIdleGuard()).rejects.toMatchObject({ code: 'CONSOLE_PAGE_BUSY' })
    } finally {
      held.release()
    }
  })

  it.each([
    { label: '裸 userinfo', ttsPublicOrigin: 'https://alice:secret-pass@tts.example.com' },
    {
      label: 'userinfo + 路径',
      ttsPublicOrigin: 'https://alice:secret-pass@tts.example.com/openapi.json',
    },
    {
      label: 'userinfo + 查询串',
      ttsPublicOrigin: 'https://alice:secret-pass@tts.example.com?x=1',
    },
    {
      label: 'userinfo + 片段',
      ttsPublicOrigin: 'https://alice:secret-pass@tts.example.com#frag',
    },
    {
      label: 'userinfo + 控制字符',
      ttsPublicOrigin: 'https://alice:secret-pass@tts.example.com\n',
    },
    {
      label: 'userinfo + 空白',
      ttsPublicOrigin: 'https://alice:secret-pass@tts.example.com x',
    },
    {
      label: 'userinfo + 反斜杠',
      ttsPublicOrigin: 'https://alice:secret-pass@tts.example.com\\path',
    },
    { label: 'userinfo + 缺少主机', ttsPublicOrigin: 'https://alice:secret-pass@' },
    {
      label: 'userinfo + 非法 scheme',
      ttsPublicOrigin: 'ftp://alice:secret-pass@tts.example.com',
    },
  ])(
    'dispatch-evidence 拒绝含 userinfo 的 ttsPublicOrigin（$label）且响应/日志不回显凭据',
    async ({ ttsPublicOrigin }) => {
      const fixture = await createFixture()
      const coordinator = createPageCoordinator()
      const logLines: string[] = []
      const logger = {
        info: (event: string, fields?: Record<string, unknown>) => {
          logLines.push(`${event} ${JSON.stringify(fields)}`)
        },
        warn: (event: string, fields?: Record<string, unknown>) => {
          logLines.push(`${event} ${JSON.stringify(fields)}`)
        },
        error: (event: string, fields?: Record<string, unknown>) => {
          logLines.push(`${event} ${JSON.stringify(fields)}`)
        },
      }
      const api = createRestApi({
        createDeps: () => ({ ...fixture.deps, logger }),
        pageCoordinator: coordinator,
      })
      const error = await api
        .checkDispatchEvidence({
          instanceId: INSTANCE_ID,
          samplerJsonlPaths: ['/root/autodl-tmp/deploy-usage/tts.jsonl'],
          sglangLogPaths: ['/root/.pm2/logs/sglang-omni-out.log'],
          faInstanceId: 'fa-inst-1',
          ttsPublicOrigin,
        })
        .catch((caught: unknown) => caught)
      expect(error).toMatchObject({ code: 'CONFIG_INVALID' })
      const message = (error as Error).message
      const serialized = `${message}\n${JSON.stringify(error)}\n${logLines.join('\n')}`
      expect(serialized).not.toContain('alice')
      expect(serialized).not.toContain('secret-pass')
      expect(coordinator.current()).toBeNull()
    },
  )
})
