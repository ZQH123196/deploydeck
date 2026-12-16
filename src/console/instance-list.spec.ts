import { describe, expect, it } from 'vitest'
import type { InstanceStatus } from '../domain/instance.js'
import { ConfigError, ConsoleParseError, InstanceNotFoundError } from '../errors.js'
import type { Clock } from '../util/clock.js'
import type { ParseInstanceListOptions, RawInstanceRow } from './instance-list.js'
import {
  buildIdentityTextsExpression,
  buildReadInstanceListReadyScript,
  createInstanceListActions,
  detectNoGpuMode,
  INSTANCE_STATUS_MISS_REFRESH_ATTEMPTS,
  INSTANCE_STATUS_REFRESH_SETTLE_MS,
  parseInstanceList,
  readInstanceRows,
  readInstanceStatus,
} from './instance-list.js'
import type { ConsoleChannel } from './ports.js'
import { INSTANCE_LIST } from './selectors.js'

/** 固定基准时刻。倒计时换算由调用方给时刻，判定不读时钟。 */
const NOW = new Date('2026-11-25T01:00:00+08:00')
const OPTIONS: ParseInstanceListOptions = {
  now: NOW,
  countdownTimeZoneBase: 'Asia/Shanghai',
}

/**
 * 真实样本：2026-11-25 从控制台实读的 5 行实例，逐格原文与结构取值。
 * 原始探针记录：.tmp/deploydeck-probe/02-list-rows-full.json（临时文件，不进版本库）。
 * 倒计时原文保留抓取时的读数；判定基准固定为 NOW，因此期望时刻可手算。
 */
const REAL_ROWS: readonly RawInstanceRow[] = [
  {
    rowIndex: 0,
    cellTexts: [
      '西北B区 / 722机 af9c49bd44-8ee624d7 app+asr',
      '已关机',
      'vGPU-32GB * 1卡 查看详情',
      '系统盘 37.98% 数据盘 57.93%',
      '正常',
      '按量计费',
      '6天11小时57分后释放 设置定时关机',
      '',
      '',
      '开机更多',
    ],
    instanceId: 'af9c49bd44-8ee624d7',
    instanceName: 'app+asr',
    statusText: '已关机',
    statusProgressText: null,
    gpuSpecText: 'vGPU-32GB * 1卡',
    gpuTipsText: '',
    modeMarkText: '',
    diskLines: ['系统盘 37.98%', '数据盘 57.93%'],
    billingText: '按量计费',
    billingWarning: '',
    releaseText: '6天11小时57分后释放',
    timedShutdownText: '',
  },
  {
    rowIndex: 1,
    cellTexts: [
      '西北B区 / 071机 6a9f428e64-c7771049 app+asr',
      '已关机',
      'vGPU-32GB * 1卡 查看详情',
      '系统盘 35.81% 数据盘 55.97%',
      '正常',
      '按量计费',
      '5天05小时06分后释放 设置定时关机',
      '',
      '',
      '开机更多',
    ],
    instanceId: '6a9f428e64-c7771049',
    instanceName: 'app+asr',
    statusText: '已关机',
    statusProgressText: null,
    gpuSpecText: 'vGPU-32GB * 1卡',
    gpuTipsText: '',
    modeMarkText: '',
    diskLines: ['系统盘 35.81%', '数据盘 55.97%'],
    billingText: '按量计费',
    billingWarning: '',
    releaseText: '5天05小时06分后释放',
    timedShutdownText: '',
  },
  {
    rowIndex: 2,
    cellTexts: [
      '西北B区 / 900机 9235478639-ca87bec6 tts',
      '已关机 GPU充足',
      'RTX PRO 6000 * 1卡 查看详情',
      '系统盘 80.74% 数据盘 80.00%',
      '正常',
      '按量计费',
      '6天09小时41分后释放 设置定时关机',
      '',
      '',
      '开机更多',
    ],
    instanceId: '9235478639-ca87bec6',
    instanceName: 'tts',
    statusText: '已关机',
    statusProgressText: null,
    gpuSpecText: 'RTX PRO 6000 * 1卡',
    gpuTipsText: '',
    modeMarkText: '',
    diskLines: ['系统盘 80.74%', '数据盘 80.00%'],
    billingText: '按量计费',
    billingWarning: '',
    releaseText: '6天09小时41分后释放',
    timedShutdownText: '',
  },
  {
    rowIndex: 3,
    cellTexts: [
      '西北B区 / 255机 43474eae3d-4feb6a96 app+asr',
      '已关机',
      'vGPU-32GB * 1卡 查看详情',
      '系统盘 35.81% 数据盘 55.90%',
      '正常',
      '按量计费',
      '4天10小时46分后释放 设置定时关机',
      '',
      '',
      '开机更多',
    ],
    instanceId: '43474eae3d-4feb6a96',
    instanceName: 'app+asr',
    statusText: '已关机',
    statusProgressText: null,
    gpuSpecText: 'vGPU-32GB * 1卡',
    gpuTipsText: '',
    modeMarkText: '',
    diskLines: ['系统盘 35.81%', '数据盘 55.90%'],
    billingText: '按量计费',
    billingWarning: '',
    releaseText: '4天10小时46分后释放',
    timedShutdownText: '',
  },
  {
    rowIndex: 4,
    cellTexts: [
      '西北B区 / D79机 b1hcx779z3-6abbac9b 设置名称',
      '克隆锁定中',
      'vGPU-48GB * 1卡 查看详情',
      '系统盘 3.79% 数据盘 68.16%',
      '正常',
      '按量计费 余额不足24小时',
      '设置定时关机',
      '',
      '',
      '关机更多',
    ],
    instanceId: 'b1hcx779z3-6abbac9b',
    instanceName: '',
    statusText: '克隆锁定中',
    statusProgressText: null,
    gpuSpecText: 'vGPU-48GB * 1卡',
    gpuTipsText: '',
    modeMarkText: '',
    diskLines: ['系统盘 3.79%', '数据盘 68.16%'],
    billingText: '按量计费 余额不足24小时',
    billingWarning: '余额不足24小时',
    releaseText: '',
    timedShutdownText: '',
  },
]

function realRow(index: number): RawInstanceRow {
  const row = REAL_ROWS[index]
  if (row === undefined) {
    throw new Error(`真实样本缺少第 ${index} 行`)
  }
  return row
}

/** 造一行结构合法的原文，只改本用例关心的字段。 */
function makeRow(overrides: Partial<RawInstanceRow>): RawInstanceRow {
  return {
    rowIndex: 0,
    cellTexts: ['', '', '', '', '', '', '', '', '', ''],
    instanceId: 'af9c49bd44-8ee624d7',
    instanceName: 'app+asr',
    statusText: '已关机',
    statusProgressText: null,
    gpuSpecText: 'vGPU-32GB * 1卡',
    gpuTipsText: '',
    modeMarkText: '',
    diskLines: ['系统盘 37.98%', '数据盘 57.93%'],
    billingText: '按量计费',
    billingWarning: '',
    releaseText: '6天11小时57分后释放',
    timedShutdownText: '',
    ...overrides,
  }
}

describe('真实样本解析', () => {
  it('5 台实例逐字段与人工读数一致', () => {
    const snapshots = parseInstanceList(REAL_ROWS, OPTIONS)

    expect(snapshots).toEqual([
      {
        instanceId: 'af9c49bd44-8ee624d7',
        name: 'app+asr',
        status: 'stopped',
        statusRaw: '已关机',
        gpuSpec: 'vGPU-32GB * 1卡',
        systemDiskUsed: '37.98%',
        dataDiskUsed: '57.93%',
        dataDiskCopyInProgress: false,
        health: '正常',
        billingMode: '按量计费',
        autoReleaseAt: '2026-12-01T12:57:00.000+08:00',
        balanceWarning: null,
        timedShutdownAt: null,
        sshCommand: null,
        noGpuMode: null,
      },
      {
        instanceId: '6a9f428e64-c7771049',
        name: 'app+asr',
        status: 'stopped',
        statusRaw: '已关机',
        gpuSpec: 'vGPU-32GB * 1卡',
        systemDiskUsed: '35.81%',
        dataDiskUsed: '55.97%',
        dataDiskCopyInProgress: false,
        health: '正常',
        billingMode: '按量计费',
        autoReleaseAt: '2026-11-30T06:06:00.000+08:00',
        balanceWarning: null,
        timedShutdownAt: null,
        sshCommand: null,
        noGpuMode: null,
      },
      {
        instanceId: '9235478639-ca87bec6',
        name: 'tts',
        status: 'stopped',
        statusRaw: '已关机',
        gpuSpec: 'RTX PRO 6000 * 1卡',
        systemDiskUsed: '80.74%',
        dataDiskUsed: '80.00%',
        dataDiskCopyInProgress: false,
        health: '正常',
        billingMode: '按量计费',
        autoReleaseAt: '2026-12-01T10:41:00.000+08:00',
        balanceWarning: null,
        timedShutdownAt: null,
        sshCommand: null,
        noGpuMode: null,
      },
      {
        instanceId: '43474eae3d-4feb6a96',
        name: 'app+asr',
        status: 'stopped',
        statusRaw: '已关机',
        gpuSpec: 'vGPU-32GB * 1卡',
        systemDiskUsed: '35.81%',
        dataDiskUsed: '55.90%',
        dataDiskCopyInProgress: false,
        health: '正常',
        billingMode: '按量计费',
        autoReleaseAt: '2026-11-29T11:46:00.000+08:00',
        balanceWarning: null,
        timedShutdownAt: null,
        sshCommand: null,
        noGpuMode: null,
      },
      {
        instanceId: 'b1hcx779z3-6abbac9b',
        name: '',
        status: 'cloning',
        statusRaw: '克隆锁定中',
        gpuSpec: 'vGPU-48GB * 1卡',
        systemDiskUsed: '3.79%',
        dataDiskUsed: '68.16%',
        dataDiskCopyInProgress: false,
        health: '正常',
        billingMode: '按量计费',
        autoReleaseAt: null,
        balanceWarning: '余额不足24小时',
        timedShutdownAt: null,
        sshCommand: null,
        noGpuMode: null,
      },
    ])
  })

  it('无名实例（「设置名称」按钮）解析出空名字', () => {
    const snapshots = parseInstanceList([realRow(4)], OPTIONS)

    expect(snapshots[0]?.name).toBe('')
  })
})

describe('状态归一', () => {
  it('创建进度块里的状态一律判为 cloning，不按词表穷举', () => {
    // 实测见过的两个词：创建中 0.00%、克隆中 87.00%。后续可能再变。
    for (const text of ['创建中 0.00%', '克隆中 87.00%']) {
      const snapshots = parseInstanceList(
        [makeRow({ statusText: text, statusProgressText: text })],
        OPTIONS,
      )

      expect(snapshots[0]?.status).toBe('cloning')
      expect(snapshots[0]?.statusRaw).toBe(text)
    }
  })

  const knownStatuses: ReadonlyArray<readonly [statusText: string, expected: InstanceStatus]> = [
    ['已关机', 'stopped'],
    ['开机中', 'starting'],
    ['运行中', 'running'],
    ['克隆锁定中', 'cloning'],
    ['重置中', 'resetting'],
  ]

  it.each(knownStatuses)('「%s」归一成 %s', (statusText, expected) => {
    const snapshots = parseInstanceList([makeRow({ statusText })], OPTIONS)

    expect(snapshots[0]?.status).toBe(expected)
    expect(snapshots[0]?.statusRaw).toBe(statusText)
  })

  it('状态词后面带补充文字时按前缀匹配，原文写进 statusRaw', () => {
    const snapshots = parseInstanceList([makeRow({ statusText: '已关机 GPU充足' })], OPTIONS)

    expect(snapshots[0]?.status).toBe('stopped')
    expect(snapshots[0]?.statusRaw).toBe('已关机 GPU充足')
  })

  it('未知状态落到 unknown，原文写进 statusRaw', () => {
    const snapshots = parseInstanceList([makeRow({ statusText: '维护中' })], OPTIONS)

    expect(snapshots[0]?.status).toBe('unknown')
    expect(snapshots[0]?.statusRaw).toBe('维护中')
  })
})

describe('释放倒计时', () => {
  it('带天、小时、分时换算成基准时刻加时长', () => {
    const snapshots = parseInstanceList([makeRow({ releaseText: '6天11小时57分后释放' })], OPTIONS)

    expect(snapshots[0]?.autoReleaseAt).toBe('2026-12-01T12:57:00.000+08:00')
  })

  it('只带小时、分时同样换算', () => {
    const snapshots = parseInstanceList([makeRow({ releaseText: '11小时57分后释放' })], OPTIONS)

    expect(snapshots[0]?.autoReleaseAt).toBe('2026-11-25T12:57:00.000+08:00')
  })

  it('带月时按月换算成 30 天', () => {
    // 实测原文来自容器实例Pro 的已关机实例（2026-12-07）：平台对 Pro 的释放规则是连续关机 60 天。
    // 1 月 + 29 天 21 小时 = 59 天 21 小时，与 30 天/月吻合。
    const snapshots = parseInstanceList([makeRow({ releaseText: '1月29天21小时后释放' })], OPTIONS)

    expect(snapshots[0]?.autoReleaseAt).toBe('2027-01-23T22:00:00.000+08:00')
  })

  it('没有倒计时时为空', () => {
    const snapshots = parseInstanceList([makeRow({ releaseText: '' })], OPTIONS)

    expect(snapshots[0]?.autoReleaseAt).toBeNull()
  })

  it('运行中实例的「关机N天后释放」不是倒计时，换算为空', () => {
    // 实测原文：实例运行中时该列写「关机15天后释放」，含义是关机后才开始计 15 天。
    const snapshots = parseInstanceList([makeRow({ releaseText: '关机15天后释放' })], OPTIONS)

    expect(snapshots[0]?.autoReleaseAt).toBeNull()
  })

  it('倒计时文本非法时抛错，错误信息含原始文本', () => {
    expect(() => parseInstanceList([makeRow({ releaseText: '稍后释放' })], OPTIONS)).toThrow(
      ConsoleParseError,
    )
    expect(() => parseInstanceList([makeRow({ releaseText: '稍后释放' })], OPTIONS)).toThrow(
      /稍后释放/,
    )
  })

  it('设置过定时关机时从列表读回时刻', () => {
    // 实测原文：格子里 .date 是主干说明，.timed-shutdown 是已设的关机时刻。
    const snapshots = parseInstanceList(
      [makeRow({ releaseText: '关机15天后释放', timedShutdownText: '2026-11-25 05:54:00 修改关闭' })],
      OPTIONS,
    )

    expect(snapshots[0]?.timedShutdownAt).toBe('2026-11-25T05:54:00.000+08:00')
  })

  it('定时关机时刻原文非法时抛错', () => {
    expect(() =>
      parseInstanceList([makeRow({ timedShutdownText: '稍后' })], OPTIONS),
    ).toThrow(/定时关机时刻无法解析/)
  })

  it('整格取不到（结构变化）时抛错，不与「没有倒计时」混为一谈', () => {
    expect(() => parseInstanceList([makeRow({ releaseText: null })], OPTIONS)).toThrow(
      /取不到释放时间单元格/,
    )
  })
})

describe('页面结构变化', () => {
  it('列数不足 10 列时抛错，错误信息含该行原始文本', () => {
    const row = makeRow({ cellTexts: ['西北B区 / 722机 af9c49bd44-8ee624d7 app+asr'] })

    expect(() => parseInstanceList([row], OPTIONS)).toThrow(ConsoleParseError)
    expect(() => parseInstanceList([row], OPTIONS)).toThrow(/西北B区/)
  })

  it('空列表是合法结果', () => {
    expect(parseInstanceList([], OPTIONS)).toEqual([])
  })

  it('实例 ID 结构位置读错时抛错，不让名字冒充地址', () => {
    expect(() => parseInstanceList([makeRow({ instanceId: 'app+asr' })], OPTIONS)).toThrow(
      /实例 ID 形状不符/,
    )
  })
})

describe('读取参数校验', () => {
  it('倒计时时区基准不是北京时间时拒绝', () => {
    expect(() =>
      parseInstanceList([makeRow({})], { now: NOW, countdownTimeZoneBase: 'UTC' }),
    ).toThrow(ConfigError)
  })
})

describe('readInstanceRows', () => {
  it('返回页面求值结果', async () => {
    const channel = makeChannel(REAL_ROWS)

    await expect(readInstanceRows(channel)).resolves.toEqual(REAL_ROWS)
  })

  it('页面求值结果不是数组时抛错', async () => {
    const channel = makeChannel({ rows: [] })

    await expect(readInstanceRows(channel)).rejects.toThrow(ConsoleParseError)
  })
})

describe('createInstanceListActions', () => {
  it('先等数据行再读，用注入时钟作倒计时基准', async () => {
    const visited: string[] = []
    const channel = makeChannel(REAL_ROWS, (url) => visited.push(url))
    const actions = createInstanceListActions({
      channel,
      logDir: '.tmp/unused',
      timeoutMs: 1000,
      pollIntervalMs: 100,
      clock: {
        now: () => NOW.getTime(),
        sleep: async (): Promise<void> => undefined,
      },
    })

    const snapshots = await actions.listInstances()

    expect(visited).toEqual(['https://www.autodl.com/console/instance/list'])
    expect(snapshots.map((snapshot) => snapshot.instanceId)).toEqual(
      REAL_ROWS.map((row) => row.instanceId),
    )
    expect(snapshots[0]?.autoReleaseAt).toBe('2026-12-01T12:57:00.000+08:00')
  })

  it('要求刷新时先点刷新按钮，等一个刷新窗口再读', async () => {
    const clicked: string[] = []
    const slept: number[] = []
    const channel = makeChannel(REAL_ROWS, undefined, (selector) => clicked.push(selector))
    const actions = createInstanceListActions({
      channel,
      logDir: '.tmp/unused',
      timeoutMs: 1000,
      pollIntervalMs: 100,
      clock: {
        now: () => NOW.getTime(),
        sleep: async (milliseconds: number): Promise<void> => {
          slept.push(milliseconds)
        },
      },
    })

    await actions.listInstances({ refresh: true })

    expect(clicked).toEqual(['.refresh-btn'])
    // 就绪判据要求连续两次观测一致，所以刷新前后各多一次轮询间隔。
    expect(slept).toEqual([200, 1000, 200])
  })

  it('不要求刷新时不碰页面，直接读', async () => {
    const clicked: string[] = []
    const channel = makeChannel(REAL_ROWS, undefined, (selector) => clicked.push(selector))
    const actions = createInstanceListActions({
      channel,
      logDir: '.tmp/unused',
      timeoutMs: 1000,
      pollIntervalMs: 100,
      clock: {
        now: () => NOW.getTime(),
        sleep: async (): Promise<void> => undefined,
      },
    })

    await actions.listInstances()

    expect(clicked).toEqual([])
  })

  it('加载中的空表不算空列表：等到加载结束再读行', async () => {
    const slept: number[] = []
    let now = NOW.getTime()
    let readyCalls = 0
    const readyStates = [
      { ready: false, reason: 'loading', rowCount: 0 },
      { ready: false, reason: 'loading', rowCount: 0 },
      { ready: true, reason: 'rows', rowCount: REAL_ROWS.length },
    ]
    const channel: ConsoleChannel = {
      ...makeChannel(REAL_ROWS),
      evaluate: async <Result,>(script: string): Promise<Result> => {
        if (script === buildReadInstanceListReadyScript()) {
          const state = readyStates[Math.min(readyCalls, readyStates.length - 1)]
          readyCalls += 1
          return state as Result
        }
        return REAL_ROWS as Result
      },
    }
    const actions = createInstanceListActions({
      channel,
      logDir: '.tmp/unused',
      timeoutMs: 1000,
      pollIntervalMs: 100,
      clock: {
        now: () => now,
        sleep: async (milliseconds: number): Promise<void> => {
          slept.push(milliseconds)
          now += milliseconds
        },
      },
    })

    const snapshots = await actions.listInstances()

    expect(readyCalls).toBe(4)
    expect(slept).toEqual([200, 200, 200])
    expect(snapshots).toHaveLength(REAL_ROWS.length)
  })

  it('加载完成但没有数据行时返回合法空列表', async () => {
    const channel: ConsoleChannel = {
      ...makeChannel([]),
      evaluate: async <Result,>(script: string): Promise<Result> =>
        (script === buildReadInstanceListReadyScript()
          ? { ready: true, reason: 'empty', rowCount: 0 }
          : []) as Result,
    }
    const actions = createInstanceListActions({
      channel,
      logDir: '.tmp/unused',
      timeoutMs: 1000,
      pollIntervalMs: 100,
      clock: {
        now: () => NOW.getTime(),
        sleep: async (): Promise<void> => undefined,
      },
    })

    await expect(actions.listInstances()).resolves.toEqual([])
  })

  it('列表始终未就绪时在超时后报 ConsoleParseError，不返回空列表', async () => {
    let now = NOW.getTime()
    const channel: ConsoleChannel = {
      ...makeChannel(REAL_ROWS),
      evaluate: async <Result,>(script: string): Promise<Result> =>
        (script === buildReadInstanceListReadyScript()
          ? { ready: false, reason: 'loading', rowCount: 0 }
          : REAL_ROWS) as Result,
    }
    const actions = createInstanceListActions({
      channel,
      logDir: '.tmp/unused',
      timeoutMs: 500,
      pollIntervalMs: 100,
      clock: {
        now: () => now,
        sleep: async (milliseconds: number): Promise<void> => {
          now += milliseconds
        },
      },
    })

    await expect(actions.listInstances()).rejects.toBeInstanceOf(ConsoleParseError)
  })

  it('要求刷新后先观测到 loading 再到 rows，确认稳定后才读行', async () => {
    const slept: number[] = []
    let now = NOW.getTime()
    let refreshed = false
    let postRefreshReadyCalls = 0
    const evaluated: string[] = []
    const channel: ConsoleChannel = {
      ...makeChannel(REAL_ROWS),
      clickAndWaitForResponse: async (selector: string): Promise<boolean> => {
        evaluated.push(`click:${selector}`)
        refreshed = true
        return false
      },
      evaluate: async <Result,>(script: string): Promise<Result> => {
        if (script === buildReadInstanceListReadyScript()) {
          evaluated.push('ready')
          if (!refreshed) {
            return { ready: true, reason: 'rows', rowCount: REAL_ROWS.length } as Result
          }
          postRefreshReadyCalls += 1
          if (postRefreshReadyCalls <= 2) {
            return { ready: false, reason: 'loading', rowCount: 0 } as Result
          }
          return { ready: true, reason: 'rows', rowCount: REAL_ROWS.length } as Result
        }
        evaluated.push('rows')
        return REAL_ROWS as Result
      },
    }
    const actions = createInstanceListActions({
      channel,
      logDir: '.tmp/unused',
      timeoutMs: 5000,
      pollIntervalMs: 100,
      clock: {
        now: () => now,
        sleep: async (milliseconds: number): Promise<void> => {
          slept.push(milliseconds)
          now += milliseconds
        },
      },
    })

    const snapshots = await actions.listInstances({ refresh: true })

    expect(snapshots).toHaveLength(REAL_ROWS.length)
    expect(evaluated).toEqual([
      'ready',
      'ready',
      'click:.refresh-btn',
      'ready',
      'ready',
      'ready',
      'ready',
      'rows',
    ])
    expect(slept).toEqual([200, 1000, 200, 200, 200])
  })

  it('就绪轮询遇到瞬时求值异常继续重试，不误报失败', async () => {
    const slept: number[] = []
    let now = NOW.getTime()
    let readyCalls = 0
    const channel: ConsoleChannel = {
      ...makeChannel(REAL_ROWS),
      evaluate: async <Result,>(script: string): Promise<Result> => {
        if (script === buildReadInstanceListReadyScript()) {
          readyCalls += 1
          if (readyCalls === 1) {
            throw new Error('Execution context was destroyed, most likely because of a navigation')
          }
          return { ready: true, reason: 'rows', rowCount: REAL_ROWS.length } as Result
        }
        return REAL_ROWS as Result
      },
    }
    const actions = createInstanceListActions({
      channel,
      logDir: '.tmp/unused',
      timeoutMs: 5000,
      pollIntervalMs: 100,
      clock: {
        now: () => now,
        sleep: async (milliseconds: number): Promise<void> => {
          slept.push(milliseconds)
          now += milliseconds
        },
      },
    })

    await expect(actions.listInstances()).resolves.toHaveLength(REAL_ROWS.length)
    expect(readyCalls).toBe(3)
    expect(slept).toEqual([200, 200])
  })

  it('就绪结果 rowCount 非法（负数/小数）直接报 ConsoleParseError', async () => {
    for (const invalid of [
      { ready: true, reason: 'rows', rowCount: -1 },
      { ready: true, reason: 'rows', rowCount: 1.5 },
    ]) {
      const channel: ConsoleChannel = {
        ...makeChannel(REAL_ROWS),
        evaluate: async <Result,>(script: string): Promise<Result> =>
          (script === buildReadInstanceListReadyScript() ? invalid : REAL_ROWS) as Result,
      }
      const actions = createInstanceListActions({
        channel,
        logDir: '.tmp/unused',
        timeoutMs: 1000,
        pollIntervalMs: 100,
        clock: {
          now: () => NOW.getTime(),
          sleep: async (): Promise<void> => undefined,
        },
      })

      await expect(actions.listInstances()).rejects.toThrow(/形状不符/)
    }
  })

  it('等待阶段共享同一份超时预算，不按阶段重复计算', async () => {
    let now = NOW.getTime()
    const channel: ConsoleChannel = {
      ...makeChannel(REAL_ROWS),
      waitFor: async (): Promise<void> => {
        now += 600
      },
      evaluate: async <Result,>(script: string): Promise<Result> =>
        (script === buildReadInstanceListReadyScript()
          ? { ready: false, reason: 'loading', rowCount: 0 }
          : REAL_ROWS) as Result,
    }
    const actions = createInstanceListActions({
      channel,
      logDir: '.tmp/unused',
      timeoutMs: 1000,
      pollIntervalMs: 100,
      clock: {
        now: () => now,
        sleep: async (milliseconds: number): Promise<void> => {
          now += milliseconds
        },
      },
    })

    await expect(actions.listInstances()).rejects.toBeInstanceOf(ConsoleParseError)
    expect(now).toBeLessThanOrEqual(NOW.getTime() + 1000)
  })
})

const READY_FOR_TEST = { ready: true, reason: 'rows', rowCount: 2 } as const

function makeChannel(
  evaluated: unknown,
  onGoto?: (url: string) => void,
  onClick?: (selector: string) => void,
): ConsoleChannel {
  const unsupported = async (): Promise<never> => {
    throw new Error('本用例不应走到这里')
  }
  return {
    goto: async (url: string): Promise<void> => {
      onGoto?.(url)
    },
    currentUrl: async () => 'https://www.autodl.com/console/instance/list',
    evaluate: async <Result,>(script: string): Promise<Result> =>
      (script === buildReadInstanceListReadyScript() ? READY_FOR_TEST : evaluated) as Result,
    click: async (selector: string): Promise<void> => {
      onClick?.(selector)
    },
    clickAndWaitForResponse: async (selector: string): Promise<boolean> => {
      onClick?.(selector)
      return false
    },
    countVisible: async (): Promise<number> => 1,
    type: unsupported,
    waitFor: async (): Promise<void> => undefined,
    waitForGone: async (): Promise<void> => undefined,
    screenshot: unsupported,
    close: async (): Promise<void> => undefined,
  }
}

describe('detectNoGpuMode：无卡模式判定', () => {
  it('标记为「无卡模式」时是无卡实例', () => {
    expect(detectNoGpuMode('无卡模式', 'running')).toBe(true)
  })

  it('标记为「GPU充足」时是有卡实例', () => {
    expect(detectNoGpuMode('GPU充足', 'stopped')).toBe(false)
  })

  it('运行中没有标记时是有卡实例：控制台只在无卡运行实例上打标记', () => {
    expect(detectNoGpuMode('', 'running')).toBe(false)
  })

  it('已关机且没有标记时返回 null，不猜', () => {
    expect(detectNoGpuMode('', 'stopped')).toBeNull()
  })

  it('认不出的标记返回 null，不猜', () => {
    expect(detectNoGpuMode('其他标记', 'stopped')).toBeNull()
  })

  it('标记文字里的空白不影响判定', () => {
    expect(detectNoGpuMode('GPU 充足', 'stopped')).toBe(false)
    expect(detectNoGpuMode('无卡 模式', 'running')).toBe(true)
  })
})

describe('readInstanceStatus：只读状态', () => {
  const INSTANCE_ID = 'af9c49bd44-8ee624d7'
  /** 页内直查读不到目标行（旧 DOM 或实例真的不在，两者结果相同）。 */
  const NOT_FOUND = { found: false, statusText: '', progressText: '' }
  const RUNNING = { found: true, statusText: '运行中', progressText: '' }

  /**
   * 假页面：按顺序回答每次页内求值，记录刷新按钮点击。
   *
   * 缺口 3.2 的判据是「旧 DOM 读不到时刷新重读」。顺序作答的假页面能精确构造
   * 「第一次读不到、刷新后读到」，不需要真实浏览器与控制台。
   */
  function makeSequencedChannel(answers: readonly unknown[]): {
    readonly channel: ConsoleChannel
    readonly clicked: string[]
    readonly waited: string[]
    readonly evaluateCount: () => number
  } {
    let index = 0
    const clicked: string[] = []
    const waited: string[] = []
    const unsupported = async (): Promise<never> => {
      throw new Error('本用例不应走到这里')
    }
    return {
      clicked,
      waited,
      evaluateCount: () => index,
      channel: {
        goto: async (): Promise<void> => undefined,
        currentUrl: async (): Promise<string> => 'https://www.autodl.com/console/instance/list',
        evaluate: async <Result,>(script: string): Promise<Result> => {
          if (script === buildReadInstanceListReadyScript()) {
            return { ready: true, reason: 'rows', rowCount: 1 } as Result
          }
          const answer = answers[Math.min(index, answers.length - 1)]
          index += 1
          if (answer instanceof Error) {
            throw answer
          }
          return answer as Result
        },
        click: async (selector: string): Promise<void> => {
          clicked.push(selector)
        },
        clickAndWaitForResponse: async (selector: string): Promise<boolean> => {
          clicked.push(selector)
          return false
        },
        countVisible: async (): Promise<number> => 1,
        type: unsupported,
        waitFor: async (selector: string): Promise<void> => {
          waited.push(selector)
        },
        waitForGone: async (): Promise<void> => undefined,
        screenshot: unsupported,
        close: async (): Promise<void> => undefined,
      },
    }
  }

  /** 假时钟：只记录等待，不做真实等待。 */
  function makeRecordingClock(): { readonly clock: Clock; readonly slept: number[] } {
    const slept: number[] = []
    return {
      slept,
      clock: {
        now: () => 0,
        sleep: async (milliseconds: number): Promise<void> => {
          slept.push(milliseconds)
        },
      },
    }
  }

  it('页面停在旧 DOM 时刷新重读，读到实例就返回，不误报实例不存在', async () => {
    // Arrange：第一次读到旧 DOM，点刷新后读到运行中。
    const page = makeSequencedChannel([NOT_FOUND, RUNNING])
    const { clock } = makeRecordingClock()

    // Act
    const probe = await readInstanceStatus({ channel: page.channel, clock }, INSTANCE_ID)

    // Assert
    expect(probe).toEqual({ instanceId: INSTANCE_ID, status: 'running', statusRaw: '运行中' })
    expect(page.clicked).toEqual(['.refresh-btn'])
  })

  it('重读次数有上限：一直读不到才抛 InstanceNotFoundError，不无限重试', async () => {
    // Arrange：页面每次都答「没有目标行」，实例真的不在。
    const page = makeSequencedChannel([NOT_FOUND])
    const { clock, slept } = makeRecordingClock()

    // Act & Assert：读满上限才报错，等待总量就是显式上限。
    await expect(
      readInstanceStatus({ channel: page.channel, clock }, INSTANCE_ID),
    ).rejects.toBeInstanceOf(InstanceNotFoundError)
    expect(page.evaluateCount()).toBe(INSTANCE_STATUS_MISS_REFRESH_ATTEMPTS + 1)
    expect(slept).toEqual(
      Array.from({ length: INSTANCE_STATUS_MISS_REFRESH_ATTEMPTS }, () => {
        return INSTANCE_STATUS_REFRESH_SETTLE_MS
      }),
    )
  })

  it('页内求值本身出错时立即抛出，不把真错误当成「实例不存在」', async () => {
    // Arrange：页面求值抛 ConsoleParseError（页面结构变了）。
    const failure = new ConsoleParseError('页面求值抛错（测试注入）')
    const page = makeSequencedChannel([failure])
    const { clock, slept } = makeRecordingClock()

    // Act & Assert：原样抛出，不刷新、不等待、不包装成 InstanceNotFoundError。
    await expect(readInstanceStatus({ channel: page.channel, clock }, INSTANCE_ID)).rejects.toBe(
      failure,
    )
    expect(page.clicked).toEqual([])
    expect(slept).toEqual([])
  })

  it('状态格为空时抛 ConsoleParseError，不把空状态当运行中', async () => {
    const page = makeSequencedChannel([{ found: true, statusText: '', progressText: '' }])

    await expect(
      readInstanceStatus({ channel: page.channel }, INSTANCE_ID),
    ).rejects.toBeInstanceOf(ConsoleParseError)
  })

  it('读运行中实例得到 running 与原文', async () => {
    const page = makeSequencedChannel([RUNNING])

    await expect(readInstanceStatus({ channel: page.channel }, INSTANCE_ID)).resolves.toEqual({
      instanceId: INSTANCE_ID,
      status: 'running',
      statusRaw: '运行中',
    })
  })

  it('提供 timeoutMs 时先等表格与刷新按钮渲染，再读状态，避免导航后的加载中间态误判', async () => {
    const page = makeSequencedChannel([RUNNING])

    const probe = await readInstanceStatus(
      { channel: page.channel, timeoutMs: 12_000 },
      INSTANCE_ID,
    )

    expect(probe).toEqual({ instanceId: INSTANCE_ID, status: 'running', statusRaw: '运行中' })
    expect(page.waited).toEqual([INSTANCE_LIST.table, INSTANCE_LIST.refreshButton])
  })

  it('列表加载中等到 rows 稳定后再直查状态，不把加载中间态误报为实例不存在', async () => {
    const slept: number[] = []
    let now = 0
    let readyCalls = 0
    const readyStates = [
      { ready: false, reason: 'loading', rowCount: 0 },
      { ready: false, reason: 'loading', rowCount: 0 },
      { ready: true, reason: 'rows', rowCount: 1 },
    ]
    const waited: string[] = []
    const channel: ConsoleChannel = {
      goto: async (): Promise<void> => undefined,
      currentUrl: async (): Promise<string> => 'https://www.autodl.com/console/instance/list',
      evaluate: async <Result,>(script: string): Promise<Result> => {
        if (script === buildReadInstanceListReadyScript()) {
          const state = readyStates[Math.min(readyCalls, readyStates.length - 1)]
          readyCalls += 1
          return state as Result
        }
        return RUNNING as Result
      },
      click: async (selector: string): Promise<void> => {
        throw new Error(`加载完成后不应点刷新：${selector}`)
      },
      clickAndWaitForResponse: async (): Promise<boolean> => false,
      countVisible: async (): Promise<number> => 1,
      type: async (): Promise<never> => {
        throw new Error('不应输入')
      },
      waitFor: async (selector: string): Promise<void> => {
        waited.push(selector)
      },
      waitForGone: async (): Promise<void> => undefined,
      screenshot: async (): Promise<never> => {
        throw new Error('不应截图')
      },
      close: async (): Promise<void> => undefined,
    }

    const probe = await readInstanceStatus(
      {
        channel,
        timeoutMs: 12_000,
        clock: {
          now: () => now,
          sleep: async (milliseconds: number): Promise<void> => {
            slept.push(milliseconds)
            now += milliseconds
          },
        },
      },
      INSTANCE_ID,
    )

    expect(probe).toEqual({ instanceId: INSTANCE_ID, status: 'running', statusRaw: '运行中' })
    expect(waited).toEqual([INSTANCE_LIST.table, INSTANCE_LIST.refreshButton])
    expect(readyCalls).toBe(4)
    expect(slept).toEqual([200, 200, 200])
  })

  it('列表就绪等待收到租约中止信号时立即抛出中止错误，不拖到轮询间隔', async () => {
    const controller = new AbortController()
    let sleepStarted!: () => void
    const started = new Promise<void>((resolve) => {
      sleepStarted = resolve
    })
    const channel: ConsoleChannel = {
      goto: async (): Promise<void> => undefined,
      currentUrl: async (): Promise<string> => 'https://www.autodl.com/console/instance/list',
      evaluate: async <Result,>(): Promise<Result> =>
        ({ ready: false, reason: 'loading', rowCount: 0 }) as Result,
      click: async (): Promise<void> => undefined,
      clickAndWaitForResponse: async (): Promise<boolean> => false,
      countVisible: async (): Promise<number> => 1,
      type: async (): Promise<never> => {
        throw new Error('不应输入')
      },
      waitFor: async (): Promise<void> => undefined,
      waitForGone: async (): Promise<void> => undefined,
      screenshot: async (): Promise<never> => {
        throw new Error('不应截图')
      },
      close: async (): Promise<void> => undefined,
    }
    const pending = readInstanceStatus(
      {
        channel,
        timeoutMs: 12_000,
        abortSignal: controller.signal,
        clock: {
          now: () => 0,
          sleep: async (): Promise<void> => {
            sleepStarted()
            await new Promise<void>(() => undefined)
          },
        },
      },
      INSTANCE_ID,
    )

    await started
    controller.abort(new Error('租约中止'))
    await expect(pending).rejects.toThrow('租约中止')
  })
})

describe('parseInstanceList：无卡模式快照', () => {
  /**
   * 2026-11-26 真机样本：无卡模式开机的实例。
   *
   * 判据（实测）：状态词是「开机中」，`.gpuTips` 是「无卡模式」。
   * 状态词与有卡开机完全相同，所以形态只能从标记读。
   */
  const NOGPU_ROW: RawInstanceRow = {
    rowIndex: 0,
    cellTexts: [
      '西北B区 / 722机 af9c49bd44-8ee624d7 app+asr',
      '开机中 无卡模式',
      'vGPU-32GB * 1卡 查看详情',
      '系统盘 37.98% 数据盘 57.93%',
      '正常 CPU 0% 内存 1%',
      '按量计费',
      '关机15天后释放 设置定时关机',
      '登录指令 ssh****** 密码 *********',
      'JupyterLab',
      '关机更多',
    ],
    instanceId: 'af9c49bd44-8ee624d7',
    instanceName: 'app+asr',
    statusText: '开机中',
    statusProgressText: null,
    gpuSpecText: 'vGPU-32GB * 1卡',
    gpuTipsText: '无卡模式',
    modeMarkText: '',
    diskLines: ['系统盘 37.98%', '数据盘 57.93%'],
    billingText: '按量计费',
    billingWarning: '',
    releaseText: '关机15天后释放',
    timedShutdownText: '',
  }

  it('无卡实例的 noGpuMode 是 true，状态词仍是「开机中」', () => {
    const [snapshot] = parseInstanceList([NOGPU_ROW], OPTIONS)

    expect(snapshot?.noGpuMode).toBe(true)
    expect(snapshot?.status).toBe('starting')
  })

  it('有卡运行实例的 noGpuMode 是 false', () => {
    // 真机事实：有卡运行实例的状态格没有标记。它正占着 GPU，控制台不再提示空闲。
    const [snapshot] = parseInstanceList(
      [{ ...NOGPU_ROW, statusText: '运行中', gpuTipsText: '' }],
      OPTIONS,
    )

    expect(snapshot?.noGpuMode).toBe(false)
    expect(snapshot?.status).toBe('running')
  })

  it('已关机实例没有标记时 noGpuMode 是 null，不猜', () => {
    const [snapshot] = parseInstanceList([NOGPU_ROW], OPTIONS)

    // 同一条行换成已关机：标记消失，形态未知。
    const stopped = parseInstanceList([{ ...NOGPU_ROW, statusText: '已关机', gpuTipsText: '' }], OPTIONS)
    expect(stopped[0]?.noGpuMode).toBeNull()
    expect(snapshot).toBeDefined()
  })
})

describe('数据盘拷贝状态', () => {
  const buildRow = (diskLines: readonly string[]): RawInstanceRow => ({
    ...REAL_ROWS[0]!,
    diskLines,
  })

  it('数据盘占用后面挂着进行中字眼时判为仍在拷贝，占用值仍照原文取出', () => {
    const [snapshot] = parseInstanceList(
      [buildRow(['系统盘 37.98%', '数据盘 57.66% 正在拷贝数据盘'])],
      OPTIONS,
    )

    expect(snapshot?.dataDiskCopyInProgress).toBe(true)
    expect(snapshot?.dataDiskUsed).toBe('57.66%')
  })

  it('进行中字眼自成一个 div 时同样判为仍在拷贝，不当未知文本抛错', () => {
    const [snapshot] = parseInstanceList(
      [buildRow(['系统盘 37.98%', '数据盘 57.66%', '正在拷贝数据盘'])],
      OPTIONS,
    )

    expect(snapshot?.dataDiskCopyInProgress).toBe(true)
    expect(snapshot?.dataDiskUsed).toBe('57.66%')
  })

  it('系统盘行挂着进行中字眼时同样判为仍在拷贝', () => {
    const [snapshot] = parseInstanceList(
      [buildRow(['系统盘 37.98% 正在拷贝系统盘', '数据盘 57.66%'])],
      OPTIONS,
    )

    expect(snapshot?.dataDiskCopyInProgress).toBe(true)
    expect(snapshot?.systemDiskUsed).toBe('37.98%')
  })

  it('两份盘都挂着字眼时不会被后一行覆盖成 false', () => {
    const [snapshot] = parseInstanceList(
      [buildRow(['系统盘 37.98% 正在拷贝', '数据盘 57.66%'])],
      OPTIONS,
    )

    expect(snapshot?.dataDiskCopyInProgress).toBe(true)
  })

  it('没有进行中字眼时为 false', () => {
    const [snapshot] = parseInstanceList([buildRow(['系统盘 37.98%', '数据盘 57.66%'])], OPTIONS)

    expect(snapshot?.dataDiskCopyInProgress).toBe(false)
  })
})

describe('buildIdentityTextsExpression：第 0 列的身份字段', () => {
  interface FakeDiv {
    readonly text: string
    readonly classes: readonly string[]
  }

  // 片段是页内脚本，这里用最小假 DOM 执行它：只实现片段用到的那两个方法。
  const runSnippet = (cell: unknown): readonly string[] => {
    const snippet = buildIdentityTextsExpression({
      cellTextDivs: '.cell > div > div',
      region: '.region, .region-name',
    })
    const evaluate = new Function('cell', `${snippet}\nreturn identityTextsOf(cell)`) as (
      input: unknown,
    ) => readonly string[]
    return evaluate(cell)
  }

  const cellOf = (divs: readonly FakeDiv[]) => ({
    querySelectorAll: () =>
      divs.map((div) => ({
        innerText: div.text,
        matches: (selector: string) => div.classes.some((name) => selector.includes(`.${name}`)),
      })),
  })

  it('容器实例布局：地区、空占位、ID、名称', () => {
    const cell = cellOf([
      { text: '西北B区 / E82机', classes: ['region'] },
      { text: '', classes: [] },
      { text: '5maemnq54w-e9c0608f', classes: [] },
      { text: 'fa-alignserver-v3', classes: [] },
    ])

    expect(runSnippet(cell)).toEqual(['5maemnq54w-e9c0608f', 'fa-alignserver-v3'])
  })

  it('容器实例Pro 布局：地区、ID、名称为空', () => {
    // 实测（2026-12-07）：Pro 的第 0 列少一个空占位 div，按序号取会整体错一格。
    const cell = cellOf([
      { text: '北京B区', classes: ['region-name'] },
      { text: 'pro-79669fe33fa8', classes: [] },
      { text: '', classes: [] },
    ])

    expect(runSnippet(cell)).toEqual(['pro-79669fe33fa8'])
  })

  it('取不到单元格时返回空数组', () => {
    expect(runSnippet(null)).toEqual([])
  })

  it('文本里的连续空白折叠成一个空格', () => {
    const cell = cellOf([{ text: '  ab   cd  ', classes: [] }])

    expect(runSnippet(cell)).toEqual(['ab cd'])
  })
})

class FakeElement {
  readonly children: FakeElement[] = []
  parentElement: FakeElement | null = null
  hidden: boolean
  readonly classNames: Set<string>

  constructor(classes: readonly string[] = [], hidden = false) {
    this.classNames = new Set(classes)
    this.hidden = hidden
  }

  append(child: FakeElement): FakeElement {
    child.parentElement = this
    this.children.push(child)
    return child
  }

  get classList(): { contains(name: string): boolean } {
    return { contains: (name: string) => this.classNames.has(name) }
  }

  getBoundingClientRect(): { width: number; height: number } {
    return this.hidden ? { width: 0, height: 0 } : { width: 100, height: 20 }
  }

  computedStyle(): { display: string; visibility: string } {
    return { display: this.hidden ? 'none' : 'block', visibility: 'visible' }
  }

  matches(selector: string): boolean {
    return selector.split(',').some((part) =>
      part
        .trim()
        .split('.')
        .filter((token) => token.length > 0)
        .every((token) => this.classNames.has(token)),
    )
  }

  closest(selector: string): FakeElement | null {
    let current: FakeElement | null = this
    while (current !== null) {
      if (current.matches(selector)) return current
      current = current.parentElement
    }
    return null
  }

  querySelectorAll(selector: string): FakeElement[] {
    return collectDescendants(this, selector)
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null
  }
}

function collectDescendants(root: FakeElement, selector: string): FakeElement[] {
  const found: FakeElement[] = []
  for (const child of root.children) {
    if (child.matches(selector)) found.push(child)
    found.push(...collectDescendants(child, selector))
  }
  return found
}

class FakeDocument {
  readonly root = new FakeElement()
  querySelectorAll(selector: string): FakeElement[] {
    return collectDescendants(this.root, selector)
  }
}

function runReadyScript(documentObject: FakeDocument): {
  readonly ready: boolean
  readonly reason: string
  readonly rowCount: number
} {
  const run = new Function(
    'document',
    'window',
    `return ${buildReadInstanceListReadyScript()}`,
  ) as (
    document: FakeDocument,
    window: { getComputedStyle: (element: FakeElement) => { display: string; visibility: string } },
  ) => { ready: boolean; reason: string; rowCount: number }
  return run(documentObject, {
    getComputedStyle: (element: FakeElement) => element.computedStyle(),
  })
}

describe('buildReadInstanceListReadyScript：DOM 结构判定', () => {
  it('多张表格时只按可见实例表判断行数，忽略隐藏表格', () => {
    const documentObject = new FakeDocument()
    const hiddenTable = documentObject.root.append(new FakeElement(['el-table'], true))
    hiddenTable.append(new FakeElement(['el-table__row']))
    hiddenTable.append(new FakeElement(['el-table__row']))
    const visibleTable = documentObject.root.append(new FakeElement(['el-table']))
    visibleTable.append(new FakeElement(['el-table__row']))

    expect(runReadyScript(documentObject)).toEqual({ ready: true, reason: 'rows', rowCount: 1 })
  })

  it('加载遮罩不在 .loading-box 下时，只要页面有可见遮罩也判 loading', () => {
    const documentObject = new FakeDocument()
    const table = documentObject.root.append(new FakeElement(['el-table']))
    table.append(new FakeElement(['el-table__row']))
    documentObject.root.append(new FakeElement(['el-loading-mask']))

    expect(runReadyScript(documentObject)).toEqual({ ready: false, reason: 'loading', rowCount: 0 })
  })

  it('没有 .loading-box 时 .table-box.is-loading 也判 loading', () => {
    const documentObject = new FakeDocument()
    const tableBox = documentObject.root.append(new FakeElement(['table-box', 'is-loading']))
    const table = tableBox.append(new FakeElement(['el-table']))
    table.append(new FakeElement(['el-table__row']))

    expect(runReadyScript(documentObject)).toEqual({ ready: false, reason: 'loading', rowCount: 0 })
  })

  it('隐藏的加载遮罩不阻塞就绪', () => {
    const documentObject = new FakeDocument()
    const table = documentObject.root.append(new FakeElement(['el-table']))
    table.append(new FakeElement(['el-table__row']))
    documentObject.root.append(new FakeElement(['el-loading-mask'], true))

    expect(runReadyScript(documentObject)).toEqual({ ready: true, reason: 'rows', rowCount: 1 })
  })

  it('无数据行且可见空态块为 empty；无表格为 no-table；无空态为 no-content', () => {
    const emptyDoc = new FakeDocument()
    emptyDoc.root
      .append(new FakeElement(['el-table']))
      .append(new FakeElement(['el-table__empty-block']))
    expect(runReadyScript(emptyDoc)).toEqual({ ready: true, reason: 'empty', rowCount: 0 })

    expect(runReadyScript(new FakeDocument())).toEqual({
      ready: false,
      reason: 'no-table',
      rowCount: 0,
    })

    const noContentDoc = new FakeDocument()
    noContentDoc.root.append(new FakeElement(['el-table']))
    expect(runReadyScript(noContentDoc)).toEqual({
      ready: false,
      reason: 'no-content',
      rowCount: 0,
    })
  })
})
