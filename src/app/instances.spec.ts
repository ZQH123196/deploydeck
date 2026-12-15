import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { InstanceStatusProbe } from '../console/instance-list.js'
import type { Provider } from '../providers/provider.js'
import type { SshExecOptions, SshExecResult } from '../ssh/ports.js'
import {
  AddressesUnavailableError,
  ConfigError,
  InstanceFormMismatchError,
  InstanceNotRunningError,
  PowerOffFailedError,
  PowerOnFailedError,
  ProbeFailedError,
} from '../errors.js'
import { PROBE_COMMAND, PROBE_TIMEOUT_SECONDS } from '../engine/steps.js'
import { createFixture, INSTANCE_ID, makeInstance, type AppFixture } from '../test-support/fixture.js'
import {
  ADDRESSES_LOG_FILE,
  addressesForInstance,
  collectServiceAddresses,
  parseAddressVariables,
  powerInstance,
  probeInstance,
  switchInstanceForm,
} from './instances.js'
import { assertTunnelPort } from './tunnels.js'

function execResult(overrides: Partial<SshExecResult> = {}): SshExecResult {
  return {
    exitCode: 0,
    stdoutTail: '',
    stderrTail: '',
    stdoutBytes: 0,
    stderrBytes: 0,
    durationMs: 1,
    timedOut: false,
    ...overrides,
  }
}

async function scriptedPowerFixture(input: {
  readonly snapshots: readonly {
    readonly status: 'running' | 'stopped'
    readonly statusRaw: string
    readonly noGpuMode?: boolean | null
  }[]
  readonly powerOnOutcome?: Awaited<ReturnType<Provider['powerOn']>>
}): Promise<{ fixture: AppFixture; calls: string[] }> {
  const fixture = await createFixture()
  const calls: string[] = []
  let index = 0
  fixture.provider.listInstances = async () => {
    calls.push('listInstances')
    const snap = input.snapshots[Math.min(index, input.snapshots.length - 1)] ?? input.snapshots[0]
    index += 1
    return [
      makeInstance({
        status: snap?.status ?? 'stopped',
        statusRaw: snap?.statusRaw ?? '已关机',
        noGpuMode: snap?.noGpuMode ?? null,
      }),
    ]
  }
  fixture.provider.powerOn = async (_instanceId, mode) => {
    calls.push(`powerOn:${mode}`)
    return input.powerOnOutcome ?? { ok: true, instanceId: INSTANCE_ID }
  }
  fixture.provider.powerOff = async () => {
    calls.push('powerOff')
  }
  return { fixture, calls }
}

describe('app/instances：power', () => {
  it('off 只关机并核实终态，不销毁、不读单价、不写账本', async () => {
    const { fixture, calls } = await scriptedPowerFixture({
      snapshots: [
        { status: 'running', statusRaw: '运行中' },
        { status: 'stopped', statusRaw: '已关机' },
      ],
    })
    const result = await powerInstance(fixture.deps, {
      instanceId: INSTANCE_ID,
      action: 'off',
      profileId: 'asyncproxy-dev',
      modeOverride: null,
    })
    expect(result).toEqual({
      instanceId: INSTANCE_ID,
      action: 'off',
      powerOnMode: 'no-gpu',
      status: 'stopped',
      statusRaw: '已关机',
    })
    expect(calls).toEqual(['listInstances', 'powerOff', 'listInstances'])
    expect(fixture.provider.calls).not.toContain('destroy')
    expect(fixture.provider.calls).not.toContain('readPriceQuote')
    expect(await fixture.readLedger()).toEqual([])
  })

  it('关机后终态不是 stopped 抛 PowerOffFailedError（不是开机失败）', async () => {
    const { fixture } = await scriptedPowerFixture({
      snapshots: [
        { status: 'running', statusRaw: '运行中' },
        { status: 'running', statusRaw: '运行中' },
      ],
    })
    const error = await powerInstance(fixture.deps, {
      instanceId: INSTANCE_ID,
      action: 'off',
      profileId: 'asyncproxy-dev',
      modeOverride: null,
    }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(PowerOffFailedError)
    expect((error as Error).message).toContain('关机失败')
    expect((error as Error).message).not.toContain('开机失败')
  })

  it('on 按部署配置形态开机；显式 modeOverride 覆盖配置', async () => {
    const first = await scriptedPowerFixture({
      snapshots: [
        { status: 'stopped', statusRaw: '已关机', noGpuMode: null },
        { status: 'running', statusRaw: '运行中', noGpuMode: true },
      ],
    })
    const result = await powerInstance(first.fixture.deps, {
      instanceId: INSTANCE_ID,
      action: 'on',
      profileId: 'asyncproxy-dev',
      modeOverride: null,
    })
    expect(result.powerOnMode).toBe('no-gpu')
    expect(first.calls).toContain('powerOn:no-gpu')

    const second = await scriptedPowerFixture({
      snapshots: [
        { status: 'stopped', statusRaw: '已关机', noGpuMode: null },
        { status: 'running', statusRaw: '运行中', noGpuMode: false },
      ],
    })
    const overridden = await powerInstance(second.fixture.deps, {
      instanceId: INSTANCE_ID,
      action: 'on',
      profileId: 'asyncproxy-dev',
      modeOverride: 'gpu',
    })
    expect(overridden.powerOnMode).toBe('gpu')
    expect(second.calls).toContain('powerOn:gpu')
  })

  it('无法确定目标形态时抛 ConfigError 且不碰 provider', async () => {
    const { fixture, calls } = await scriptedPowerFixture({
      snapshots: [{ status: 'stopped', statusRaw: '已关机' }],
    })
    await expect(
      powerInstance(fixture.deps, {
        instanceId: INSTANCE_ID,
        action: 'on',
        profileId: null,
        modeOverride: null,
      }),
    ).rejects.toBeInstanceOf(ConfigError)
    expect(calls).toEqual([])
  })

  it('开机失败抛 PowerOnFailedError，不降级到另一形态', async () => {
    const { fixture, calls } = await scriptedPowerFixture({
      snapshots: [{ status: 'stopped', statusRaw: '已关机', noGpuMode: null }],
      powerOnOutcome: { ok: false, reason: 'no-gpu', detail: '当前无空闲 GPU' },
    })
    const error = await powerInstance(fixture.deps, {
      instanceId: INSTANCE_ID,
      action: 'on',
      profileId: 'asyncproxy-dev',
      modeOverride: 'gpu',
    }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(PowerOnFailedError)
    expect((error as Error).message).toContain('当前无空闲 GPU')
    expect(calls.filter((call) => call.startsWith('powerOn'))).toEqual(['powerOn:gpu'])
    expect(calls).not.toContain('powerOff')
  })
})

describe('app/instances：switchInstanceForm', () => {
  function ports(input: {
    readonly snapshots?: { readonly status: 'running' | 'stopped'; readonly noGpuMode: boolean | null }[]
    readonly powerOnOutcome?: Awaited<ReturnType<Provider['powerOn']>>
    readonly failPowerOff?: Error
  }): {
    readonly calls: string[]
    readonly port: Parameters<typeof switchInstanceForm>[0]
  } {
    const calls: string[] = []
    let index = 0
    const snapshots = input.snapshots ?? [
      { status: 'running', noGpuMode: false },
      { status: 'stopped', noGpuMode: null },
      { status: 'running', noGpuMode: true },
    ]
    return {
      calls,
      port: {
        listInstances: async () => {
          calls.push('listInstances')
          const snap = snapshots[Math.min(index, snapshots.length - 1)] ?? snapshots[0]
          index += 1
          return snap === undefined
            ? []
            : [makeInstance({ status: snap.status, statusRaw: snap.status === 'running' ? '运行中' : '已关机', noGpuMode: snap.noGpuMode })]
        },
        powerOff: async () => {
          calls.push('powerOff')
          if (input.failPowerOff !== undefined) throw input.failPowerOff
        },
        powerOn: async (_instanceId, mode) => {
          calls.push(`powerOn:${mode}`)
          return input.powerOnOutcome ?? { ok: true, instanceId: INSTANCE_ID }
        },
      },
    }
  }

  it('按 关机 → 目标形态开机 → 复验 顺序执行', async () => {
    const { port, calls } = ports({})
    await switchInstanceForm(port, { instanceId: INSTANCE_ID, targetMode: 'no-gpu' })
    expect(calls).toEqual(['listInstances', 'powerOff', 'listInstances', 'powerOn:no-gpu', 'listInstances'])
  })

  it('已经是目标形态时不关机', async () => {
    const { port, calls } = ports({
      snapshots: [{ status: 'running', noGpuMode: true }],
    })
    await switchInstanceForm(port, { instanceId: INSTANCE_ID, targetMode: 'no-gpu' })
    expect(calls).toEqual(['listInstances'])
  })

  it('复验形态不一致抛 InstanceFormMismatchError 并保留实例', async () => {
    const { port } = ports({
      snapshots: [
        { status: 'running', noGpuMode: false },
        { status: 'stopped', noGpuMode: null },
        { status: 'running', noGpuMode: false },
      ],
    })
    const error = await switchInstanceForm(port, {
      instanceId: INSTANCE_ID,
      targetMode: 'no-gpu',
    }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(InstanceFormMismatchError)
    expect((error as Error).message).toContain('未销毁')
  })

  it('关机后仍运行或实例消失都中止，不继续开机', async () => {
    const stillRunning = ports({
      snapshots: [
        { status: 'running', noGpuMode: false },
        { status: 'running', noGpuMode: false },
      ],
    })
    const first = await switchInstanceForm(stillRunning.port, {
      instanceId: INSTANCE_ID,
      targetMode: 'no-gpu',
    }).catch((caught: unknown) => caught)
    expect(first).toBeInstanceOf(PowerOffFailedError)
    expect(stillRunning.calls.some((call) => call.startsWith('powerOn'))).toBe(false)

    let vanishedCalls = 0
    const vanishedPort: Parameters<typeof switchInstanceForm>[0] = {
      listInstances: async () => {
        vanishedCalls += 1
        return []
      },
      powerOff: async () => {
        throw new Error('不应关机')
      },
      powerOn: async () => {
        throw new Error('不应开机')
      },
    }
    await expect(
      switchInstanceForm(vanishedPort, { instanceId: INSTANCE_ID, targetMode: 'no-gpu' }),
    ).rejects.toThrow(/找不到实例/)
    expect(vanishedCalls).toBe(1)
  })

  it('开机失败即停且不重试别的形态', async () => {
    const { port, calls } = ports({
      snapshots: [
        { status: 'stopped', noGpuMode: null },
        { status: 'stopped', noGpuMode: null },
      ],
      powerOnOutcome: { ok: false, reason: 'no-gpu', detail: '当前无空闲 GPU' },
    })
    const error = await switchInstanceForm(port, {
      instanceId: INSTANCE_ID,
      targetMode: 'gpu',
    }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(PowerOnFailedError)
    expect(calls.filter((call) => call.startsWith('powerOn'))).toEqual(['powerOn:gpu'])
  })
})

describe('app/instances：probe 与 addresses', () => {
  async function makeFake(input: {
    readonly status?: InstanceStatusProbe
    readonly execResult?: SshExecResult
    readonly execError?: Error
  }): Promise<{
    readonly fixture: AppFixture
    readonly opens: Array<{ logDir: string; term: string; instanceId: string }>
    readonly execs: Array<{ command: string; options: SshExecOptions }>
    readonly closes: { count: number }
  }> {
    const opens: Array<{ logDir: string; term: string; instanceId: string }> = []
    const execs: Array<{ command: string; options: SshExecOptions }> = []
    const closes = { count: 0 }
    const fixture = await createFixture()
    fixture.deps.openShell = async (options) => {
      opens.push(options)
      return {
        shell: {
          openShell: async () => {
            throw new Error('本用例不应开 PTY')
          },
        },
        readInstanceStatus: async (instanceId) =>
          input.status ?? { instanceId, status: 'running', statusRaw: '运行中' },
        exec: async (_instanceId, command, execOptions) => {
          execs.push({ command, options: execOptions })
          if (input.execError !== undefined) throw input.execError
          return input.execResult ?? execResult()
        },
        close: async () => {
          closes.count += 1
        },
      }
    }
    return { fixture, opens, execs, closes }
  }

  it('probe 执行固定命令 30 秒超时并关闭会话，证据目录为 probe/<id>', async () => {
    const fake = await makeFake({})
    const result = await probeInstance(fake.fixture.deps, { instanceId: INSTANCE_ID })
    expect(result.reachable).toBe(true)
    expect(fake.execs).toHaveLength(1)
    expect(fake.execs[0]?.command).toBe(PROBE_COMMAND)
    expect(fake.execs[0]?.options.timeoutSeconds).toBe(PROBE_TIMEOUT_SECONDS)
    expect(fake.opens[0]?.logDir).toContain(`/probe/${INSTANCE_ID}`)
    expect(fake.closes.count).toBe(1)
  })

  it('probe 实例关机不执行命令；失败/超时/非 0/无退出码都抛 ProbeFailedError', async () => {
    const stopped = await makeFake({
      status: { instanceId: INSTANCE_ID, status: 'stopped', statusRaw: '已关机' },
    })
    await expect(
      probeInstance(stopped.fixture.deps, { instanceId: INSTANCE_ID }),
    ).rejects.toBeInstanceOf(InstanceNotRunningError)
    expect(stopped.execs).toEqual([])
    expect(stopped.closes.count).toBe(1)

    const connect = await makeFake({ execError: new Error('connect ECONNREFUSED') })
    const connectError = await probeInstance(connect.fixture.deps, {
      instanceId: INSTANCE_ID,
    }).catch((caught: unknown) => caught)
    expect(connectError).toBeInstanceOf(ProbeFailedError)
    expect(((connectError as Error).cause as Error).message).toContain('ECONNREFUSED')

    for (const [result, pattern] of [
      [execResult({ timedOut: true, exitCode: null }), /超时/],
      [execResult({ exitCode: 127 }), /127/],
      [execResult({ exitCode: null }), /没有拿到退出码/],
    ] as const) {
      const h = await makeFake({ execResult: result })
      const error = await probeInstance(h.fixture.deps, { instanceId: INSTANCE_ID }).catch(
        (caught: unknown) => caught,
      )
      expect(error).toBeInstanceOf(ProbeFailedError)
      expect((error as Error).message).toMatch(pattern)
    }

    const empty = await makeFake({})
    await expect(
      probeInstance(empty.fixture.deps, { instanceId: '  ' }),
    ).rejects.toBeInstanceOf(ProbeFailedError)
    expect(empty.opens).toEqual([])
  })

  const URL_6006 = 'https://u211364-3ifc8bh8-westb.seetacloud.com:8443'
  const URL_6008 = 'https://u211364-3ifc8bh8-westc.seetacloud.com:8443'

  function addressOutput(extra: readonly string[] = []): string {
    return [
      'AutoDLContainerUUID=af9c49bd44-8ee624d7',
      'AutoDLRegion=west-B',
      `AutoDLService6006URL=${URL_6006}`,
      `AutoDLService6008URL=${URL_6008}`,
      ...extra,
    ].join('\n')
  }

  it('addresses 读固定命令并解析端口升序；面板 token 与空值不进结果', async () => {
    const fake = await makeFake({
      execResult: execResult({
        stdoutTail: addressOutput([
          'AutodlAutoPanelToken=secret-token-value',
          'AutoDLService6010URL=',
        ]),
      }),
    })
    const result = await addressesForInstance(fake.fixture.deps, { instanceId: INSTANCE_ID })
    expect(result.services.map((service) => service.port)).toEqual([6006, 6008])
    expect(result.containerUuid).toBe('af9c49bd44-8ee624d7')
    expect(result.region).toBe('west-B')
    expect(JSON.stringify(result)).not.toContain('secret-token-value')
    expect(fake.execs[0]?.command).toContain(ADDRESSES_LOG_FILE.slice(0, 0) + 'AutoDL')
    expect(fake.execs[0]?.options.logPath).toContain(`/addresses/${INSTANCE_ID}/${ADDRESSES_LOG_FILE}`)
    expect(fake.closes.count).toBe(1)
  })

  it('addresses 变量取舍：通用变量按 6006，带端口号优先于通用', () => {
    expect(
      collectServiceAddresses(parseAddressVariables(`AutoDLServiceURL=${URL_6006}`)),
    ).toEqual([{ port: 6006, url: URL_6006, variable: 'AutoDLServiceURL' }])
    expect(
      collectServiceAddresses(
        parseAddressVariables(
          [`AutoDLServiceURL=${URL_6006}`, `AutoDLService6006URL=${URL_6008}`].join('\n'),
        ),
      ),
    ).toEqual([{ port: 6006, url: URL_6008, variable: 'AutoDLService6006URL' }])
  })

  it('addresses 失败路径：关机、无地址、连接失败、超时、非 0、非法 URL、空 id', async () => {
    const stopped = await makeFake({
      status: { instanceId: INSTANCE_ID, status: 'stopped', statusRaw: '已关机' },
    })
    await expect(
      addressesForInstance(stopped.fixture.deps, { instanceId: INSTANCE_ID }),
    ).rejects.toBeInstanceOf(InstanceNotRunningError)
    expect(stopped.execs).toEqual([])

    const noAddress = await makeFake({
      execResult: execResult({ stdoutTail: 'AutoDLContainerUUID=x\nAutoDLRegion=west-B\n' }),
    })
    await expect(
      addressesForInstance(noAddress.fixture.deps, { instanceId: INSTANCE_ID }),
    ).rejects.toBeInstanceOf(AddressesUnavailableError)

    const cause = new Error('connect ECONNREFUSED')
    const connect = await makeFake({ execError: cause })
    const connectError = await addressesForInstance(connect.fixture.deps, {
      instanceId: INSTANCE_ID,
    }).catch((caught: unknown) => caught)
    expect(connectError).toBeInstanceOf(AddressesUnavailableError)
    expect((connectError as Error).cause).toBe(cause)

    for (const [result, pattern] of [
      [execResult({ timedOut: true, exitCode: null }), /超时/],
      [execResult({ exitCode: 2 }), /退出码 2/],
    ] as const) {
      const h = await makeFake({ execResult: result })
      const error = await addressesForInstance(h.fixture.deps, { instanceId: INSTANCE_ID }).catch(
        (caught: unknown) => caught,
      )
      expect(error).toBeInstanceOf(AddressesUnavailableError)
      expect((error as Error).message).toMatch(pattern)
    }

    const invalid = await makeFake({
      execResult: execResult({ stdoutTail: 'AutoDLService6006URL=u211364-3ifc8bh8-westb.seetacloud.com:8443' }),
    })
    await expect(
      addressesForInstance(invalid.fixture.deps, { instanceId: INSTANCE_ID }),
    ).rejects.toBeInstanceOf(AddressesUnavailableError)

    const empty = await makeFake({})
    await expect(
      addressesForInstance(empty.fixture.deps, { instanceId: '  ' }),
    ).rejects.toBeInstanceOf(ConfigError)
    expect(empty.opens).toEqual([])
  })

  it('tunnel 端口断言只接受 1-65535 整数', () => {
    expect(assertTunnelPort(6006, 'port')).toBe(6006)
    expect(() => assertTunnelPort(0, 'port')).toThrow(ConfigError)
    expect(() => assertTunnelPort(65536, 'port')).toThrow(ConfigError)
    expect(() => assertTunnelPort(1.5, 'port')).toThrow(ConfigError)
  })
})
