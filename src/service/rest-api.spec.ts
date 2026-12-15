import { access, readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'
import { createFixture, FakeProvider, makeInstance, INSTANCE_ID } from '../cli/spec-harness.js'
import type { CliDependencies } from '../cli/dependencies.js'
import type { TimedShutdownReceipt } from '../console/ports.js'
import { InstanceNotRunningError, PlanInvalidError } from '../errors.js'
import { createPageCoordinator } from './page-coordinator.js'
import { createRestApi, type RestRunView } from './rest-api.js'
import { HttpError } from './http-errors.js'
import type { ShellSession } from '../cli/dependencies.js'

function deferred<T>(): { readonly promise: Promise<T>; resolve(value: T): void } {
  let resolve: (value: T) => void = () => undefined
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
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

  it('页面被占用时 REST 控制台操作抛 ConsolePageBusyError，且不触发后端调用', async () => {
    const fixture = await createFixture()
    const coordinator = createPageCoordinator()
    const api = createRestApi({
      createDeps: () => fixture.deps,
      pageCoordinator: coordinator,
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

    const result = await api.teardownPlan(created.plan.id)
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
    const factory = createServiceDepsFactory({
      accessGate: fakeGate,
      consolePage,
      createDependencies: (options) => {
        captured.push(options)
        return {} as CliDependencies
      },
    })
    const controller = new AbortController()
    factory(controller.signal)
    factory()
    expect(captured[0]).toMatchObject({
      accessGate: fakeGate,
      consolePage,
      keepPage: true,
      pageBinding: 'dedicated',
      backgroundLaunch: true,
      commandOrigin: 'service',
      abortSignal: controller.signal,
    })
    expect(captured[1]).not.toHaveProperty('abortSignal')
    expect((captured[1] as { accessGate?: unknown }).accessGate).toBe(fakeGate)
    expect((captured[1] as { consolePage?: unknown }).consolePage).toBe(consolePage)
  })
})
