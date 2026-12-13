import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { InstanceStatusProbe } from '../../console/instance-list.js'
import {
  AddressesUnavailableError,
  ConfigError,
  InstanceNotRunningError,
} from '../../errors.js'
import type { SshExecOptions, SshExecResult } from '../../ssh/ports.js'
import type { CliDependencies, ShellSession } from '../dependencies.js'
import type { OutputStream } from '../output.js'
import {
  ADDRESSES_EVIDENCE_DIRECTORY,
  ADDRESSES_LOG_FILE,
  ADDRESSES_READ_COMMAND,
  ADDRESSES_TIMEOUT_SECONDS,
  collectServiceAddresses,
  parseAddressVariables,
  runAddressesCommand,
} from './addresses.js'
import { loginShellCommand } from './shell.js'

/**
 * `addresses` 命令的行为用例。
 *
 * 判据：
 * - 只连运行中的实例。已关机即 `InstanceNotRunningError`（退出码 1），不开 SSH。
 * - 地址来自实例自身环境，读不到即 `AddressesUnavailableError`（退出码 1），不返回空列表。
 * - 只读：不建计划、不读单价、不改实例状态、不开 PTY，只碰证据目录。
 * - 通用变量 `AutoDLServiceURL` 只在没有带端口号变量时补 6006。
 * - 面板 token 之类的敏感变量不出现在输出里。
 *
 * 隔离：不连浏览器、不连 SSH、不出网。会话入口是假对象。
 */

const INSTANCE_ID = 'af9c49bd44-8ee624d7'
const STATE_DIR = '/state'
const SERVICE_6006_URL = 'https://u211364-3ifc8bh8-westb.seetacloud.com:8443'
const SERVICE_6008_URL = 'https://u211364-3ifc8bh8-westc.seetacloud.com:8443'

function createOutput(): { stream: OutputStream; text: () => string } {
  const parts: string[] = []
  return {
    stream: { write: (chunk: string) => parts.push(chunk) },
    text: () => parts.join(''),
  }
}

/** 正常的读命令输出：两个端口 + 容器 UUID + 区域。 */
function addressOutput(overrides: readonly string[] = []): string {
  return [
    'AutoDLContainerUUID=af9c49bd44-8ee624d7',
    'AutoDLRegion=west-B',
    `AutoDLService6006URL=${SERVICE_6006_URL}`,
    `AutoDLService6008URL=${SERVICE_6008_URL}`,
    ...overrides,
  ].join('\n')
}

interface FakeDeps {
  readonly deps: CliDependencies
  readonly opens: Array<{ readonly logDir: string; readonly term: string; readonly instanceId: string }>
  readonly execs: Array<{
    readonly instanceId: string
    readonly command: string
    readonly options: SshExecOptions
  }>
  readonly closes: { count: number }
  readonly otherChannels: string[]
  readonly stdout: ReturnType<typeof createOutput>
}

function createFakeDeps(input: {
  readonly status?: InstanceStatusProbe
  readonly stdoutTail?: string
  readonly execResult?: SshExecResult
  readonly execError?: Error
}): FakeDeps {
  const opens: FakeDeps['opens'] = []
  const execs: FakeDeps['execs'] = []
  const closes = { count: 0 }
  const otherChannels: string[] = []
  const stdout = createOutput()
  const stderr = createOutput()

  const execResult: SshExecResult = input.execResult ?? {
    exitCode: 0,
    stdoutTail: input.stdoutTail ?? addressOutput(),
    stderrTail: '',
    stdoutBytes: 0,
    stderrBytes: 0,
    durationMs: 1,
    timedOut: false,
  }

  const session: ShellSession = {
    shell: {
      openShell: async () => {
        otherChannels.push('pty')
        throw new Error('addresses 不应开 PTY')
      },
    },
    readInstanceStatus: async (instanceId: string): Promise<InstanceStatusProbe> =>
      input.status ?? { instanceId, status: 'running', statusRaw: '运行中' },
    exec: async (
      instanceId: string,
      command: string,
      options: SshExecOptions,
    ): Promise<SshExecResult> => {
      execs.push({ instanceId, command, options })
      if (input.execError !== undefined) {
        throw input.execError
      }
      return execResult
    },
    close: async () => {
      closes.count += 1
    },
  }

  const deps = {
    stateDir: STATE_DIR,
    clock: { now: () => Date.parse('2026-11-30T12:00:00+08:00'), sleep: async () => undefined },
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    stdout: stdout.stream,
    stderr: stderr.stream,
    openShell: async (options: {
      readonly logDir: string
      readonly term: string
      readonly instanceId: string
    }) => {
      opens.push(options)
      return session
    },
    commandEvidenceDir: async (command: string, instanceId: string) =>
      join(STATE_DIR, command, instanceId),
    withProvider: async () => {
      otherChannels.push('provider')
      throw new Error('addresses 不应打开 provider')
    },
    createStateStore: () => {
      otherChannels.push('state-store')
      throw new Error('addresses 不应打开状态存储')
    },
    loadProfiles: async () => {
      otherChannels.push('profiles')
      return []
    },
  } as unknown as CliDependencies

  return { deps, opens, execs, closes, otherChannels, stdout }
}

describe('addresses：读地址', () => {
  it('执行固定读命令，超时 30 秒，关闭会话一次', async () => {
    // Arrange
    const fake = createFakeDeps({})

    // Act
    await runAddressesCommand({ deps: fake.deps, json: true }, { instanceId: INSTANCE_ID })

    // Assert：命令是引擎常量包进交互 shell 的那一条，不是配置文本。
    expect(fake.execs).toHaveLength(1)
    expect(fake.execs[0]?.instanceId).toBe(INSTANCE_ID)
    expect(fake.execs[0]?.command).toBe(loginShellCommand(ADDRESSES_READ_COMMAND))
    expect(fake.execs[0]?.options.timeoutSeconds).toBe(ADDRESSES_TIMEOUT_SECONDS)
    expect(fake.closes.count).toBe(1)
    expect(fake.otherChannels).toEqual([])
  })

  it('--json 输出 instanceId、services、containerUuid 与 region，端口升序', async () => {
    // Arrange：故意把 6008 写在 6006 前面，判据是排序来自端口而不是输出顺序。
    const fake = createFakeDeps({
      stdoutTail: [
        'AutoDLService6008URL=' + SERVICE_6008_URL,
        'AutoDLRegion=west-B',
        'AutoDLService6006URL=' + SERVICE_6006_URL,
        'AutoDLContainerUUID=af9c49bd44-8ee624d7',
      ].join('\n'),
    })

    // Act
    await runAddressesCommand({ deps: fake.deps, json: true }, { instanceId: INSTANCE_ID })

    // Assert
    const lines = fake.stdout.text().split('\n').filter((line) => line.length > 0)
    expect(lines).toHaveLength(1)
    const payload = JSON.parse(lines[0] ?? '') as {
      instanceId: string
      services: Array<{ port: number; url: string; variable: string }>
      containerUuid: string | null
      region: string | null
    }
    expect(Object.keys(payload).sort()).toEqual([
      'containerUuid',
      'instanceId',
      'region',
      'services',
    ])
    expect(payload.instanceId).toBe(INSTANCE_ID)
    expect(payload.services.map((service) => service.port)).toEqual([6006, 6008])
    expect(payload.services[0]).toEqual({
      port: 6006,
      url: SERVICE_6006_URL,
      variable: 'AutoDLService6006URL',
    })
    expect(payload.containerUuid).toBe('af9c49bd44-8ee624d7')
    expect(payload.region).toBe('west-B')
  })

  it('证据目录是 <stateDir>/addresses/<instanceId>', async () => {
    // Arrange
    const fake = createFakeDeps({})

    // Act
    await runAddressesCommand({ deps: fake.deps, json: true }, { instanceId: INSTANCE_ID })

    // Assert
    expect(fake.opens).toEqual([
      {
        logDir: join(STATE_DIR, ADDRESSES_EVIDENCE_DIRECTORY, INSTANCE_ID),
        term: 'xterm-256color',
        instanceId: INSTANCE_ID,
      },
    ])
    expect(fake.execs[0]?.options.logPath).toBe(
      join(STATE_DIR, ADDRESSES_EVIDENCE_DIRECTORY, INSTANCE_ID, ADDRESSES_LOG_FILE),
    )
  })

  it('人读模式逐端口写一行，不写 JSON', async () => {
    // Arrange
    const fake = createFakeDeps({})

    // Act
    await runAddressesCommand({ deps: fake.deps, json: false }, { instanceId: INSTANCE_ID })

    // Assert
    expect(fake.stdout.text()).toContain(`6006  ${SERVICE_6006_URL}`)
    expect(fake.stdout.text()).toContain(`6008  ${SERVICE_6008_URL}`)
    expect(fake.stdout.text()).not.toContain('{')
  })
})

describe('addresses：变量取舍', () => {
  it('只有通用变量时按 6006 记', () => {
    // Arrange
    const variables = parseAddressVariables(`AutoDLServiceURL=${SERVICE_6006_URL}`)

    // Act
    const services = collectServiceAddresses(variables)

    // Assert
    expect(services).toEqual([
      { port: 6006, url: SERVICE_6006_URL, variable: 'AutoDLServiceURL' },
    ])
  })

  it('通用变量与带端口号变量并存时，以带端口号的为准', () => {
    // Arrange：两者指向不同域名，判据是选中哪一条。
    const variables = parseAddressVariables(
      [`AutoDLServiceURL=${SERVICE_6006_URL}`, `AutoDLService6006URL=${SERVICE_6008_URL}`].join('\n'),
    )

    // Act
    const services = collectServiceAddresses(variables)

    // Assert
    expect(services).toEqual([
      { port: 6006, url: SERVICE_6008_URL, variable: 'AutoDLService6006URL' },
    ])
  })

  it('面板 token 与空值变量不进结果', async () => {
    // Arrange
    const fake = createFakeDeps({
      stdoutTail: addressOutput([
        'AutodlAutoPanelToken=secret-token-value',
        'AutoDLService6010URL=',
        'AutoDLContainerMonitorSetting=',
      ]),
    })

    // Act
    await runAddressesCommand({ deps: fake.deps, json: true }, { instanceId: INSTANCE_ID })

    // Assert：判据是敏感值不出现在输出里，空值端口视为未映射。
    expect(fake.stdout.text()).not.toContain('secret-token-value')
    const payload = JSON.parse(fake.stdout.text().trim()) as {
      services: Array<{ port: number }>
    }
    expect(payload.services.map((service) => service.port)).toEqual([6006, 6008])
  })
})

describe('addresses：失败路径', () => {
  it('实例已关机即抛 InstanceNotRunningError（退出码 1），不执行命令', async () => {
    // Arrange
    const fake = createFakeDeps({
      status: { instanceId: INSTANCE_ID, status: 'stopped', statusRaw: '已关机' },
    })

    // Act
    const error = await runAddressesCommand({ deps: fake.deps, json: false }, {
      instanceId: INSTANCE_ID,
    }).catch((caught: unknown) => caught)

    // Assert：判据是「已关机不表现成地址读取失败」。
    expect(error).toBeInstanceOf(InstanceNotRunningError)
    expect((error as InstanceNotRunningError).code).toBe('INSTANCE_NOT_RUNNING')
    expect(fake.execs).toEqual([])
    expect(fake.closes.count).toBe(1)
  })

  it('环境里没有地址变量即抛 AddressesUnavailableError（退出码 1），不输出空列表', async () => {
    // Arrange：只有 UUID 与区域，没有 URL。
    const fake = createFakeDeps({
      stdoutTail: ['AutoDLContainerUUID=af9c49bd44-8ee624d7', 'AutoDLRegion=west-B'].join('\n'),
    })

    // Act
    const error = await runAddressesCommand({ deps: fake.deps, json: true }, {
      instanceId: INSTANCE_ID,
    }).catch((caught: unknown) => caught)

    // Assert
    expect(error).toBeInstanceOf(AddressesUnavailableError)
    expect((error as AddressesUnavailableError).code).toBe('ADDRESSES_UNAVAILABLE')
    expect((error as AddressesUnavailableError).exitCode).toBe(1)
    expect(fake.stdout.text()).toBe('')
  })

  it('连接失败抛 AddressesUnavailableError，原始错误进 cause', async () => {
    // Arrange
    const cause = new Error('connect ECONNREFUSED')
    const fake = createFakeDeps({ execError: cause })

    // Act
    const error = await runAddressesCommand({ deps: fake.deps, json: false }, {
      instanceId: INSTANCE_ID,
    }).catch((caught: unknown) => caught)

    // Assert
    expect(error).toBeInstanceOf(AddressesUnavailableError)
    expect((error as Error).cause).toBe(cause)
  })

  it('命令超时抛 AddressesUnavailableError', async () => {
    // Arrange
    const fake = createFakeDeps({
      execResult: {
        exitCode: null,
        stdoutTail: '',
        stderrTail: '',
        stdoutBytes: 0,
        stderrBytes: 0,
        durationMs: ADDRESSES_TIMEOUT_SECONDS * 1000,
        timedOut: true,
      },
    })

    // Act
    const error = await runAddressesCommand({ deps: fake.deps, json: false }, {
      instanceId: INSTANCE_ID,
    }).catch((caught: unknown) => caught)

    // Assert
    expect(error).toBeInstanceOf(AddressesUnavailableError)
    expect((error as Error).message).toContain('超时')
  })

  it('退出码非 0 抛 AddressesUnavailableError', async () => {
    // Arrange
    const fake = createFakeDeps({
      execResult: {
        exitCode: 2,
        stdoutTail: '',
        stderrTail: '',
        stdoutBytes: 0,
        stderrBytes: 0,
        durationMs: 1,
        timedOut: false,
      },
    })

    // Act
    const error = await runAddressesCommand({ deps: fake.deps, json: false }, {
      instanceId: INSTANCE_ID,
    }).catch((caught: unknown) => caught)

    // Assert
    expect(error).toBeInstanceOf(AddressesUnavailableError)
    expect((error as Error).message).toContain('退出码 2')
  })

  it('地址不是合法 URL 即抛 AddressesUnavailableError，不改写值', async () => {
    // Arrange
    const fake = createFakeDeps({
      stdoutTail: 'AutoDLService6006URL=u211364-3ifc8bh8-westb.seetacloud.com:8443',
    })

    // Act
    const error = await runAddressesCommand({ deps: fake.deps, json: false }, {
      instanceId: INSTANCE_ID,
    }).catch((caught: unknown) => caught)

    // Assert
    expect(error).toBeInstanceOf(AddressesUnavailableError)
    expect((error as Error).message).toContain('AutoDLService6006URL')
  })

  it('instanceId 为空抛 ConfigError，不碰状态目录与浏览器', async () => {
    // Arrange
    const fake = createFakeDeps({})

    // Act
    const error = await runAddressesCommand({ deps: fake.deps, json: false }, {
      instanceId: '  ',
    }).catch((caught: unknown) => caught)

    // Assert
    expect(error).toBeInstanceOf(ConfigError)
    expect(fake.opens).toEqual([])
  })
})
