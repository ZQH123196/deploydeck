import { describe, expect, it } from 'vitest'
import { ConsoleAccessBlockedError } from '../errors.js'
import type { ConsoleInstanceSnapshot } from '../domain/instance.js'
import type { Project } from '../domain/project.js'
import type { Clock } from '../util/clock.js'
import type { Logger } from '../logging/logger.js'
import type { SshExecResult } from '../ssh/ports.js'
import {
  appMatchesProject,
  judgeInstance,
  newestLogAtMs,
  parsePm2Jlist,
  parseStatLogs,
  resolveProjectInstanceScopes,
  runIdleShutdownRound,
  type Pm2AppLogPaths,
} from './idle-shutdown.js'

const TTS_PROJECT: Project = {
  id: 'trans-remote-stack',
  idleShutdown: { apps: ['sglang-omni'], idleMinutes: 15 },
}

const FA_PROJECT: Project = {
  id: 'fa-alignserver',
  idleShutdown: { apps: ['alignServer'], idleMinutes: 30 },
}

function createSnapshot(overrides: Partial<ConsoleInstanceSnapshot> = {}): ConsoleInstanceSnapshot {
  return {
    instanceId: 'inst-1',
    name: 'tts-ws-20261209',
    status: 'running',
    statusRaw: '运行中',
    gpuSpec: 'RTX PRO 6000 * 1卡',
    systemDiskUsed: '6.4%',
    dataDiskUsed: '69.7%',
    dataDiskCopyInProgress: false,
    health: '正常',
    billingMode: '按量计费',
    autoReleaseAt: null,
    balanceWarning: null,
    timedShutdownAt: null,
    sshCommand: 'ssh -p 19665 root@example',
    noGpuMode: false,
    ...overrides,
  }
}

function createApp(name: string, dir = '/root/.pm2/logs'): Pm2AppLogPaths {
  return {
    name,
    status: 'online',
    outLogPath: `${dir}/${name}-out.log`,
    errLogPath: `${dir}/${name}-err.log`,
  }
}

function createFakeClock(nowMs: number): Clock {
  return {
    now: () => nowMs,
    sleep: async () => {},
  }
}

const SILENT_LOGGER: Logger = {
  info: () => {},
  warn: () => {},
  error: () => {},
}

describe('parsePm2Jlist', () => {
  it('取出应用名与两份日志路径', () => {
    const raw = JSON.stringify([
      {
        name: 'sglang-omni',
        pm2_env: {
          status: 'online',
          pm_out_log_path: '/root/.pm2/logs/sglang-omni-out.log',
          pm_err_log_path: '/root/.pm2/logs/sglang-omni-error.log',
        },
      },
    ])
    expect(parsePm2Jlist(raw)).toEqual([
      {
        name: 'sglang-omni',
        status: 'online',
        outLogPath: '/root/.pm2/logs/sglang-omni-out.log',
        errLogPath: '/root/.pm2/logs/sglang-omni-error.log',
      },
    ])
  })

  it('忽略 pm2 打在 JSON 前后的提示文字', () => {
    const raw = `[PM2] Spawning\n${JSON.stringify([
      { name: 'alignServer', pm2_env: { status: 'online', pm_out_log_path: '/a', pm_err_log_path: '/b' } },
    ])}\n`
    expect(parsePm2Jlist(raw)).toHaveLength(1)
  })

  it('输出里没有 JSON 就抛错，不能当成没有应用', () => {
    expect(() => parsePm2Jlist('pm2: command not found')).toThrow(/JSON/)
  })
})

describe('parseStatLogs', () => {
  it('按路径建索引，单位换成毫秒', () => {
    const parsed = parseStatLogs('/root/a.log 1000\n/root/b.log 2000\n')
    expect(parsed.get('/root/a.log')).toBe(1_000_000)
    expect(parsed.get('/root/b.log')).toBe(2_000_000)
  })

  it('读不到的文件不出现在结果里', () => {
    expect(parseStatLogs('').size).toBe(0)
  })
})

describe('appMatchesProject', () => {
  it('整名相等算命中', () => {
    expect(appMatchesProject('sglang-omni', ['sglang-omni'])).toBe(true)
  })

  it('以声明名加连字符开头算命中', () => {
    expect(appMatchesProject('alignServer-worker', ['alignServer'])).toBe(true)
  })

  it('别的应用不算命中', () => {
    expect(appMatchesProject('asyncProxyServer', ['sglang-omni', 'alignServer'])).toBe(false)
  })
})

describe('newestLogAtMs', () => {
  it('取两份日志里较新的一个', () => {
    const app = createApp('sglang-omni')
    const mtimes = new Map([
      ['/root/.pm2/logs/sglang-omni-out.log', 1_000],
      ['/root/.pm2/logs/sglang-omni-err.log', 5_000],
    ])
    expect(newestLogAtMs([app], mtimes)).toBe(5_000)
  })

  it('一份都读不到返回 null', () => {
    expect(newestLogAtMs([createApp('sglang-omni')], new Map())).toBeNull()
  })
})

describe('judgeInstance', () => {
  const now = 100 * 60_000

  it('无卡运行中的实例不归这里管', () => {
    const outcome = judgeInstance(
      createSnapshot({ noGpuMode: true }),
      [TTS_PROJECT],
      [createApp('sglang-omni')],
      new Map(),
      now,
    )
    expect(outcome.kind).toBe('skipped-not-gpu-running')
  })

  it('已关机的实例不归这里管', () => {
    const outcome = judgeInstance(
      createSnapshot({ status: 'stopped', noGpuMode: null }),
      [TTS_PROJECT],
      [],
      new Map(),
      now,
    )
    expect(outcome.kind).toBe('skipped-not-gpu-running')
  })

  it('实例上没有本项目应用就跳过', () => {
    const outcome = judgeInstance(
      createSnapshot(),
      [TTS_PROJECT],
      [createApp('asyncProxyServer')],
      new Map(),
      now,
    )
    expect(outcome).toEqual({ kind: 'skipped-no-project-app', pm2Apps: ['asyncProxyServer'] })
  })

  it('日志停满限制分钟数即判停机', () => {
    const app = createApp('sglang-omni')
    const mtimes = new Map([['/root/.pm2/logs/sglang-omni-out.log', now - 15 * 60_000]])
    const outcome = judgeInstance(createSnapshot(), [TTS_PROJECT], [app], mtimes, now)
    expect(outcome.kind).toBe('powered-off')
  })

  it('差一分钟没到限制就不停机', () => {
    const app = createApp('sglang-omni')
    const mtimes = new Map([['/root/.pm2/logs/sglang-omni-out.log', now - 14 * 60_000]])
    const outcome = judgeInstance(createSnapshot(), [TTS_PROJECT], [app], mtimes, now)
    expect(outcome.kind).toBe('kept')
  })

  it('读不到日志时间就不停机', () => {
    const outcome = judgeInstance(createSnapshot(), [TTS_PROJECT], [createApp('sglang-omni')], new Map(), now)
    expect(outcome.kind).toBe('kept')
    if (outcome.kind !== 'kept') throw new Error('unreachable')
    expect(outcome.verdicts[0]?.idleForMinutes).toBeNull()
  })

  it('两个项目各自的限制都超过才停机', () => {
    const apps = [createApp('sglang-omni'), createApp('alignServer')]
    // TTS 闲置 20 分钟（超过 15），FA 闲置 20 分钟（未超过 30）→ 保留。
    const mtimes = new Map([
      ['/root/.pm2/logs/sglang-omni-out.log', now - 20 * 60_000],
      ['/root/.pm2/logs/alignServer-out.log', now - 20 * 60_000],
    ])
    const outcome = judgeInstance(
      createSnapshot(),
      [TTS_PROJECT, FA_PROJECT],
      apps,
      mtimes,
      now,
    )
    expect(outcome.kind).toBe('kept')
    if (outcome.kind !== 'kept') throw new Error('unreachable')
    expect(outcome.verdicts.map((verdict) => verdict.projectId)).toEqual([
      'trans-remote-stack',
      'fa-alignserver',
    ])
    expect(outcome.verdicts.map((verdict) => verdict.exceeded)).toEqual([true, false])
  })
})

function createExecFake(
  responses: ReadonlyMap<string, string>,
): (instanceId: string, command: string, options: { logPath: string }) => Promise<SshExecResult> {
  return async (_instanceId, command, options) => {
    for (const [prefix, content] of responses) {
      if (!command.includes(prefix)) continue
      written.set(options.logPath, content)
      return {
        exitCode: 0,
        stdoutTail: '',
        stderrTail: '',
        stdoutBytes: content.length,
        stderrBytes: 0,
        durationMs: 1,
        timedOut: false,
      }
    }
    throw new Error(`没有为命令准备输出：${command}`)
  }
}

const written = new Map<string, string>()

describe('runIdleShutdownRound', () => {
  const now = 100 * 60_000

  function baseDeps(instances: readonly ConsoleInstanceSnapshot[]): {
    poweredOff: string[]
    deps: { -readonly [K in keyof Parameters<typeof runIdleShutdownRound>[0]]: Parameters<typeof runIdleShutdownRound>[0][K] }
  } {
    written.clear()
    const poweredOff: string[] = []
    const jlist = JSON.stringify([
      {
        name: 'sglang-omni',
        pm2_env: {
          status: 'online',
          pm_out_log_path: '/root/.pm2/logs/sglang-omni-out.log',
          pm_err_log_path: '/root/.pm2/logs/sglang-omni-error.log',
        },
      },
    ])
    const stat = `/root/.pm2/logs/sglang-omni-out.log ${String(Math.floor((now - 16 * 60_000) / 1000))}\n`
    return {
      poweredOff,
      deps: {
        listInstances: async () => instances,
        exec: createExecFake(
          new Map([
            ['pm2 jlist', jlist],
            ["stat -c '%n %Y'", stat],
          ]),
        ),
        readTextFile: async (path) => written.get(path) ?? '',
        powerOff: async (instanceId) => {
          poweredOff.push(instanceId)
        },
        commandLogPath: (instanceId, fileName) => `/evidence/${instanceId}/${fileName}`,
        clock: createFakeClock(now),
        logger: SILENT_LOGGER,
      },
    }
  }

  it('日志停够的实例会被停机', async () => {
    const { deps, poweredOff } = baseDeps([createSnapshot()])
    const report = await runIdleShutdownRound(deps, [{ instanceId: 'inst-1', projects: [TTS_PROJECT] }])
    expect(poweredOff).toEqual(['inst-1'])
    expect(report.poweredOffInstanceIds).toEqual(['inst-1'])
  })

  it('停机遇到硬停时上抛，不记成单台失败', async () => {
    // Arrange
    const { deps } = baseDeps([createSnapshot()])
    deps.powerOff = async () => {
      throw new ConsoleAccessBlockedError('控制台访问已硬停。', { retryAt: null })
    }

    // Act & Assert
    await expect(
      runIdleShutdownRound(deps, [{ instanceId: 'inst-1', projects: [TTS_PROJECT] }]),
    ).rejects.toBeInstanceOf(ConsoleAccessBlockedError)
  })

  it('日志很新的实例不动', async () => {
    const { deps, poweredOff } = baseDeps([createSnapshot()])
    deps.exec = createExecFake(
      new Map([
        [
          'pm2 jlist',
          JSON.stringify([
            {
              name: 'sglang-omni',
              pm2_env: {
                status: 'online',
                pm_out_log_path: '/root/.pm2/logs/sglang-omni-out.log',
                pm_err_log_path: '/root/.pm2/logs/sglang-omni-error.log',
              },
            },
          ]),
        ],
        ["stat -c '%n %Y'", `/root/.pm2/logs/sglang-omni-out.log ${String(Math.floor((now - 60_000) / 1000))}\n`],
      ]),
    )
    const report = await runIdleShutdownRound(deps, [{ instanceId: 'inst-1', projects: [TTS_PROJECT] }])
    expect(poweredOff).toEqual([])
    expect(report.instances[0]?.outcome.kind).toBe('kept')
  })

  it('读不到 pm2 列表就不停机，只记报告', async () => {
    const { deps, poweredOff } = baseDeps([createSnapshot()])
    deps.exec = async () => {
      throw new Error('SSH 连不上')
    }
    const report = await runIdleShutdownRound(deps, [{ instanceId: 'inst-1', projects: [TTS_PROJECT] }])
    expect(poweredOff).toEqual([])
    expect(report.instances[0]?.outcome.kind).toBe('skipped-unreadable')
  })

  it('不在归属表里的实例连 SSH 都不开', async () => {
    const { deps } = baseDeps([createSnapshot({ instanceId: 'other-machine' })])
    let execCalls = 0
    const originalExec = deps.exec
    deps.exec = async (...args) => {
      execCalls += 1
      return await originalExec(...args)
    }
    const report = await runIdleShutdownRound(deps, [
      { instanceId: 'inst-1', projects: [TTS_PROJECT] },
    ])
    expect(execCalls).toBe(0)
    expect(report.instances).toEqual([])
    expect(report.poweredOffInstanceIds).toEqual([])
  })

  it('无卡运行中的实例不碰', async () => {
    const { deps, poweredOff } = baseDeps([createSnapshot({ noGpuMode: true })])
    const report = await runIdleShutdownRound(deps, [{ instanceId: 'inst-1', projects: [TTS_PROJECT] }])
    expect(poweredOff).toEqual([])
    expect(report.instances[0]?.outcome.kind).toBe('skipped-not-gpu-running')
  })
})

describe('resolveProjectInstanceScopes', () => {
  const TTS_PROFILE = { project: TTS_PROJECT.id, instanceNamePattern: 'tts-ws-20261209' }
  const FA_PROFILE = { project: FA_PROJECT.id, instanceNamePattern: 'fa-alignserver-v3' }

  it('实例名等于部署配置的实例名即归属', () => {
    const scopes = resolveProjectInstanceScopes(
      [createSnapshot({ instanceId: 'inst-1', name: 'tts-ws-20261209' })],
      [TTS_PROFILE, FA_PROFILE],
      [TTS_PROJECT, FA_PROJECT],
    )
    expect(scopes).toHaveLength(1)
    expect(scopes[0]?.projects.map((project) => project.id)).toEqual([TTS_PROJECT.id])
  })

  it('实例名为空时不归属', () => {
    const scopes = resolveProjectInstanceScopes(
      [createSnapshot({ instanceId: 'inst-1', name: '' })],
      [TTS_PROFILE],
      [TTS_PROJECT],
    )
    expect(scopes).toEqual([])
  })

  it('项目没声明 idleShutdown 时不归属', () => {
    const plainProject: Project = { id: 'plain-project' }
    const scopes = resolveProjectInstanceScopes(
      [createSnapshot({ instanceId: 'inst-1', name: 'plain-machine' })],
      [{ project: 'plain-project', instanceNamePattern: 'plain-machine' }],
      [plainProject],
    )
    expect(scopes).toEqual([])
  })

  it('两个配置同名时合并项目', () => {
    const scopes = resolveProjectInstanceScopes(
      [createSnapshot({ instanceId: 'inst-1', name: 'shared-machine' })],
      [
        { project: TTS_PROJECT.id, instanceNamePattern: 'shared-machine' },
        { project: FA_PROJECT.id, instanceNamePattern: 'shared-machine' },
      ],
      [TTS_PROJECT, FA_PROJECT],
    )
    expect(scopes).toHaveLength(1)
    expect(scopes[0]?.projects.map((project) => project.id).sort()).toEqual([
      FA_PROJECT.id,
      TTS_PROJECT.id,
    ])
  })

  it('名字不匹配的实例不归属', () => {
    const scopes = resolveProjectInstanceScopes(
      [createSnapshot({ instanceId: 'inst-1', name: 'someone-else' })],
      [TTS_PROFILE],
      [TTS_PROJECT],
    )
    expect(scopes).toEqual([])
  })
})
