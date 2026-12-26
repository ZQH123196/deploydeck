import { describe, expect, it } from 'vitest'
import type { ColabConfig } from '../config/paths.js'
import type { ConsoleChannel } from '../console/ports.js'
import type { Clock } from '../util/clock.js'
import type { ColabCliPort, ColabSession, ColabUsage } from './cli.js'
import {
  buildColabLoginCommand,
  buildColabPageKindScript,
  buildColabProbeScript,
  chooseColabAccelerator,
  COLAB_SELECTORS,
  createColabWebDriver,
  decideColabConnection,
  decideColabLoginState,
  isGpuAllowed,
  normalizeGpuName,
  parseColabProbe,
  type ColabPageProbe,
} from './page.js'
import { ColabLoginRequiredError } from '../errors.js'
import { createColabRuntimeManager } from './runtime.js'

const config: ColabConfig = {
  cdpPort: 9358,
  chromeProfileDir: 'C:\\Users\\ZQH12\\AppData\\Local\\colab-web\\chrome-profile',
  proxyUrl: 'http://127.0.0.1:10808',
  cliBin: '/home/zqh/.local/bin/colab',
  colabUrl: 'https://colab.research.google.com/',
  stateDir: '/state/colab',
  tunnelStateDir: '/state/colab/tunnels',
  cliTimeoutMs: 10_000,
}

function makeProbe(overrides: Partial<ColabPageProbe> = {}): ColabPageProbe {
  return {
    url: 'https://colab.research.google.com/',
    title: 'Colab',
    readyState: 'complete',
    signInVisible: false,
    accountMarkerVisible: true,
    pageConnected: false,
    disconnectMenuItemPresent: true,
    disconnectDisabled: false,
    acceleratorOptions: [],
    highRamPresent: true,
    highRamChecked: false,
    ...overrides,
  }
}

function makeSession(hardware: string, endpoint: string): ColabSession {
  return {
    name: '?',
    endpoint,
    hardware,
    shape: 'STANDARD',
    variant: 'GPU',
    status: 'IDLE',
  }
}

interface FakeChannelHarness {
  readonly channel: ConsoleChannel
  readonly clicks: string[]
  readonly gotos: string[]
  readonly evaluateScripts: string[]
  readonly closed: () => number
}

function makeFakeChannel(
  probe: ColabPageProbe,
  options: { readonly onEvaluate?: () => ColabPageProbe } = {},
): FakeChannelHarness {
  let closed = 0
  const clicks: string[] = []
  const gotos: string[] = []
  const evaluateScripts: string[] = []
  const channel: ConsoleChannel = {
    goto: async (url) => {
      gotos.push(url)
    },
    currentUrl: async () => probe.url,
    evaluate: async <Result>(script: string) => {
      evaluateScripts.push(script)
      if (script.includes('colab-external-homepage')) {
        return 'notebook' as unknown as Result
      }
      const current = options.onEvaluate?.() ?? probe
      return current as unknown as Result
    },
    click: async (selector) => {
      clicks.push(selector)
    },
    type: async () => undefined,
    clickAndWaitForResponse: async () => false,
    countVisible: async () => 0,
    waitFor: async () => undefined,
    waitForGone: async () => undefined,
    screenshot: async () => undefined,
    close: async () => {
      closed += 1
    },
  }
  return {
    channel,
    clicks,
    gotos,
    evaluateScripts,
    closed: () => closed,
  }
}

function makeManualClock(): Clock & {
  readonly sleepCalls: number[]
  readonly resolveNext: () => void
  readonly pendingCount: () => number
} {
  let now = Date.UTC(2026, 11, 24, 0, 0, 0)
  const sleepCalls: number[] = []
  const resolvers: Array<() => void> = []
  return {
    sleepCalls,
    resolveNext: () => {
      const resolve = resolvers.shift()
      resolve?.()
    },
    pendingCount: () => resolvers.length,
    now: () => now,
    sleep: (milliseconds: number) => {
      sleepCalls.push(milliseconds)
      return new Promise<void>((resolve) => {
        resolvers.push(() => {
          now += milliseconds
          resolve()
        })
      })
    },
  }
}

describe('Colab 页面探测与纯函数判定', () => {
  it('parseColabProbe 接受完整形状并拒绝缺失字段', () => {
    const raw = makeProbe()
    expect(parseColabProbe(raw)).toEqual(raw)
    expect(() => parseColabProbe({ ...raw, highRamPresent: 'yes' })).toThrow()
    expect(() => parseColabProbe({ ...raw, acceleratorOptions: 'bad' })).toThrow()
  })

  it('decideColabLoginState 只在明确未登录时判 login-required', () => {
    expect(
      decideColabLoginState(makeProbe({ url: 'https://accounts.google.com/signin' })),
    ).toBe('login-required')
    expect(decideColabLoginState(makeProbe({ signInVisible: true }))).toBe('login-required')
    expect(
      decideColabLoginState(makeProbe({ accountMarkerVisible: false, pageConnected: false })),
    ).toBe('login-required')
    expect(decideColabLoginState(makeProbe({ accountMarkerVisible: true }))).toBe('logged-in')
    expect(decideColabLoginState(makeProbe({ accountMarkerVisible: false, pageConnected: true }))).toBe(
      'logged-in',
    )
  })

  it('GPU 名称归一、白名单匹配与优先顺序选择', () => {
    expect(normalizeGpuName(' none ')).toBe('CPU')
    expect(normalizeGpuName('')).toBe('CPU')
    expect(normalizeGpuName('a100')).toBe('A100')
    expect(normalizeGpuName('GPU,A100')).toBe('A100')
    expect(normalizeGpuName('A100 GPU')).toBe('A100')
    expect(normalizeGpuName('TPU,V6E1')).toBe('V6E1')
    expect(normalizeGpuName('v6e-1 TPU')).toBe('V6E1')
    expect(isGpuAllowed('A100', ['a100'])).toBe(true)
    expect(isGpuAllowed('GPU,A100', ['A100'])).toBe(true)
    expect(isGpuAllowed('v6e-1 TPU', ['V6E1'])).toBe(true)
    expect(isGpuAllowed('L4', ['A100'])).toBe(false)
    expect(isGpuAllowed('NONE', ['CPU'])).toBe(true)
    expect(isGpuAllowed('', ['CPU'])).toBe(true)
    const options = [
      { value: 'L4', label: 'L4', checked: false, disabled: false },
      { value: 'A100', label: 'A100 High-RAM', checked: false, disabled: false },
    ]
    expect(chooseColabAccelerator(options, ['a100', 'l4'])?.value).toBe('A100')
    expect(chooseColabAccelerator(options, ['T4'])).toBeUndefined()
    const withDisabled = [
      { value: 'A100', label: 'A100', checked: false, disabled: true },
      { value: 'L4', label: 'L4', checked: false, disabled: false },
    ]
    expect(chooseColabAccelerator(withDisabled, ['A100', 'L4'])?.value).toBe('L4')
  })

  it('decideColabConnection 四种组合只接受页面已连接且出现本次新会话', () => {
    const newSession = makeSession('A100', 'https://x.tun/m/new')
    const connected = makeProbe({ pageConnected: true })
    const disconnected = makeProbe({ pageConnected: false })
    expect(decideColabConnection(connected, [newSession])).toEqual({
      state: 'connected',
      session: newSession,
    })
    expect(decideColabConnection(connected, [])).toEqual({ state: 'waiting' })
    expect(decideColabConnection(disconnected, [newSession])).toEqual({ state: 'waiting' })
    expect(decideColabConnection(disconnected, [])).toEqual({ state: 'waiting' })
    // 获取前已有的旧会话不能直接判成功。
    expect(
      decideColabConnection(connected, [newSession], [newSession.endpoint]),
    ).toEqual({ state: 'waiting' })
  })

  it('2026-12 新版页面脚本锚点：深穿透 shadow DOM、连接 tooltip 与菜单保存按钮', () => {
    const probeScript = buildColabProbeScript()
    expect(probeScript).toContain('shadowRoot')
    expect(probeScript).toContain('collectText')
    expect(probeScript).toContain('tooltiptext')
    expect(probeScript).toContain('icon-okay')
    expect(probeScript).toContain('mwc-formfield')
    expect(probeScript).toContain('已连接')
    expect(probeScript).toContain('Connected')
    const pageKindScript = buildColabPageKindScript()
    expect(pageKindScript).toContain('__deepQuery')
    expect(pageKindScript).toContain('colab-external-homepage')
    expect(pageKindScript).toContain('notebook')
    expect(COLAB_SELECTORS.runtimeMenuButton).toContain('#runtime-menu-button')
    expect(COLAB_SELECTORS.changeRuntimeTypeMenuItem).toContain('change-runtime-type')
    expect(COLAB_SELECTORS.saveRuntimeTypeButton).toContain('md-filled-button[value="ok"]')
    expect(COLAB_SELECTORS.connectButton).toContain('#connect')
    expect(COLAB_SELECTORS.highRamCheckbox).toContain('role="switch"')
    expect(COLAB_SELECTORS.newNotebookLink).toContain('notebook#create=true')
  })

  it('登录命令按环境生成：WSL 用 PowerShell，非 WSL 用本机 shell 命令', () => {
    const wsl = buildColabLoginCommand(config, { wsl: true })
    expect(wsl).toContain('powershell.exe')
    expect(wsl).toContain('--remote-debugging-port=9358')
    expect(wsl).toContain('--proxy-server=http://127.0.0.1:10808')
    const linux = buildColabLoginCommand(config, {
      wsl: false,
      platform: 'linux',
      chromeExecutable: '/usr/bin/google-chrome',
    })
    expect(linux).toContain("'/usr/bin/google-chrome'")
    expect(linux).not.toContain('powershell.exe')
    expect(linux).toContain('--remote-debugging-port=9358')
    expect(linux).toContain('--remote-debugging-address=127.0.0.1')
  })
})

describe('Colab 页面驱动与 aria-disabled 兜底', () => {
  it('页面探测返回 aria-disabled=true 时驱动输出 menu_disabled 且不点击断开项', async () => {
    const probe = makeProbe({ disconnectDisabled: true })
    const fake = makeFakeChannel(probe)
    const driver = createColabWebDriver({
      channel: fake.channel,
      config,
      clock: makeManualClock(),
    })
    const outcome = await driver.disconnectAndDeleteRuntime()
    expect(outcome).toEqual({
      attempted: true,
      disconnected: false,
      reason: 'menu_disabled',
    })
    expect(fake.clicks).toEqual([])
  })

  it('waitConnected 等待页面状态与本次新增 assignment，忽略获取前旧会话', async () => {
    const clock = makeManualClock()
    let listCalls = 0
    const oldSession = makeSession('L4', 'https://x.tun/m/old')
    const newSession = makeSession('A100', 'https://x.tun/m/new')
    const fake = makeFakeChannel(makeProbe({ pageConnected: true }))
    const driver = createColabWebDriver({ channel: fake.channel, config, clock })
    const pending = driver.waitConnected({
      listSessions: async () => {
        listCalls += 1
        return listCalls === 1 ? [oldSession] : [oldSession, newSession]
      },
      timeoutMs: 10_000,
      pollIntervalMs: 50,
      existingEndpoints: [oldSession.endpoint],
    })
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(listCalls).toBe(1)
    expect(clock.pendingCount()).toBe(1)
    clock.resolveNext()
    await expect(pending).resolves.toEqual(newSession)
    expect(listCalls).toBe(2)
  })

  it('页面层 menu_disabled 经真实驱动触发官方 colab stop 兜底并确认归零', async () => {
    const liveSession = makeSession('L4', 'https://x.tun/m/live')
    const cliState = {
      sessions: [liveSession],
      stopCalls: [] as string[],
      cli: undefined as unknown as ColabCliPort,
    }
    const cli: ColabCliPort = {
      getUsage: async (): Promise<ColabUsage> => ({
        balanceCu: 984.65,
        usageRatePerHr: cliState.sessions.length > 0 ? 13.1 : 0,
        activeAssignments: cliState.sessions.length,
      }),
      listSessions: async () => [...cliState.sessions],
      stopSession: async (endpoint: string) => {
        cliState.stopCalls.push(endpoint)
        cliState.sessions = cliState.sessions.filter((item) => item.endpoint !== endpoint)
      },
    }
    cliState.cli = cli
    const fake = makeFakeChannel(
      makeProbe({ pageConnected: true, disconnectDisabled: true }),
    )
    const driver = createColabWebDriver({
      channel: fake.channel,
      config,
      clock: makeManualClock(),
    })
    const manager = createColabRuntimeManager({
      config,
      cli,
      createDriver: async () => driver,
      probeCdp: async () => true,
      clock: makeManualClock(),
    })
    const result = await manager.stopRuntime()
    expect(result).toMatchObject({
      verified: true,
      webDisconnect: {
        attempted: true,
        disconnected: false,
        reason: 'menu_disabled',
      },
      fallbackStoppedEndpoints: [liveSession.endpoint],
      usage: { usageRatePerHr: 0, activeAssignments: 0 },
    })
    expect(cliState.stopCalls).toEqual([liveSession.endpoint])
    expect(fake.closed()).toBe(1)
  })
})


describe('2026-12 新版 Colab 页面驱动适配', () => {
  it('open 复用同源页面并在首页点击新建笔记本', async () => {
    const clicks: string[] = []
    const gotos: string[] = []
    let created = false
    const channel: ConsoleChannel = {
      goto: async (url) => {
        gotos.push(url)
      },
      currentUrl: async () => 'https://colab.research.google.com/',
      evaluate: async <Result>(script: string) => {
        if (script.includes('colab-external-homepage')) {
          return (created ? 'notebook' : 'homepage') as unknown as Result
        }
        if (script.includes('const normalize = (text)')) {
          return makeProbe() as unknown as Result
        }
        return true as unknown as Result
      },
      click: async (selector) => {
        clicks.push(selector)
        if (selector === COLAB_SELECTORS.newNotebookLink) {
          created = true
        }
      },
      type: async () => undefined,
      clickAndWaitForResponse: async () => false,
      countVisible: async () => 0,
      waitFor: async () => undefined,
      waitForGone: async () => undefined,
      screenshot: async () => undefined,
      close: async () => undefined,
    }
    const driver = createColabWebDriver({
      channel,
      config,
      clock: makeManualClock(),
    })
    await driver.open()
    expect(gotos).toEqual([])
    expect(clicks).toEqual([COLAB_SELECTORS.newNotebookLink])
  })

  it('selectRuntime 走新版运行时菜单、等待选中、切换 RAM 并保存关闭对话框', async () => {
    const clicks: string[] = []
    const waits: string[] = []
    let dialogOpen = false
    let saveCount = 0
    const channel: ConsoleChannel = {
      goto: async () => undefined,
      currentUrl: async () => 'https://colab.research.google.com/drive/x',
      evaluate: async <Result>(script: string) => {
        if (script.includes('const normalize = (text)')) {
          const probe = makeProbe({
            acceleratorOptions: dialogOpen
              ? [{ value: 'GPU,A100', label: 'A100 GPU', checked: false, disabled: false }]
              : [],
            highRamPresent: true,
            highRamChecked: false,
          })
          return probe as unknown as Result
        }
        if (script.includes('runtime-menu-button')) return true as unknown as Result
        if (script.includes('change-runtime-type')) return true as unknown as Result
        return false as unknown as Result
      },
      click: async (selector) => {
        clicks.push(selector)
        if (selector === COLAB_SELECTORS.changeRuntimeTypeMenuItem) {
          dialogOpen = true
        }
      },
      type: async () => undefined,
      clickAndWaitForResponse: async () => false,
      countVisible: async (selector) => {
        if (selector === COLAB_SELECTORS.saveRuntimeTypeButton) {
          saveCount += 1
        }
        return 0
      },
      waitFor: async (selector) => {
        waits.push(selector)
      },
      waitForGone: async () => undefined,
      screenshot: async () => undefined,
      close: async () => undefined,
    }
    const driver = createColabWebDriver({
      channel,
      config,
      clock: makeManualClock(),
    })
    const result = await driver.selectRuntime({ preferredGpus: ['A100'], highRam: true })
    expect(result).toEqual({ selectedGpu: 'A100' })
    expect(clicks.slice(0, 2)).toEqual([
      COLAB_SELECTORS.runtimeMenuButton,
      COLAB_SELECTORS.changeRuntimeTypeMenuItem,
    ])
    expect(clicks[2]).toContain('input[type="radio"][name="accelerator"]')
    expect(waits[0]).toContain('input[type="radio"][name="accelerator"]')
    expect(waits[0]).toContain(':checked')
    expect(clicks).toContain(COLAB_SELECTORS.highRamCheckbox)
    expect(waits[1]).toContain('input[type="checkbox"]')
    expect(waits[1]).toContain('aria-label*="RAM"')
    expect(waits[1]).toContain('name="highRam"')
    expect(waits[1]).toContain(':checked')
    expect(clicks[clicks.length - 1]).toBe(COLAB_SELECTORS.saveRuntimeTypeButton)
    expect(saveCount).toBe(1)
  })

  it('ensureLoggedIn 对加载中的无效探测重试，对明确登录页立即失败', async () => {
    const sleepCalls: number[] = []
    let now = 0
    const clock: Clock = {
      now: () => now,
      sleep: async (milliseconds) => {
        sleepCalls.push(milliseconds)
        now += milliseconds
      },
    }
    let probes = 0
    const loadingChannel: ConsoleChannel = {
      goto: async () => undefined,
      currentUrl: async () => 'https://colab.research.google.com/',
      evaluate: async <Result>(script: string) => {
        if (script.includes('const normalize = (text)')) {
          probes += 1
          if (probes === 1) return {} as unknown as Result
          if (probes === 2) {
            return makeProbe({
              signInVisible: false,
              accountMarkerVisible: false,
              pageConnected: false,
            }) as unknown as Result
          }
          return makeProbe({ accountMarkerVisible: true }) as unknown as Result
        }
        return 'notebook' as unknown as Result
      },
      click: async () => undefined,
      type: async () => undefined,
      clickAndWaitForResponse: async () => false,
      countVisible: async () => 0,
      waitFor: async () => undefined,
      waitForGone: async () => undefined,
      screenshot: async () => undefined,
      close: async () => undefined,
    }
    const retryDriver = createColabWebDriver({ channel: loadingChannel, config, clock })
    await expect(retryDriver.ensureLoggedIn()).resolves.toBeUndefined()
    expect(probes).toBe(3)
    expect(sleepCalls).toEqual([200, 200])

    const signInChannel: ConsoleChannel = {
      ...loadingChannel,
      evaluate: async <Result>() =>
        makeProbe({ signInVisible: true, accountMarkerVisible: false }) as unknown as Result,
    }
    const signInDriver = createColabWebDriver({ channel: signInChannel, config, clock })
    await expect(signInDriver.ensureLoggedIn()).rejects.toBeInstanceOf(ColabLoginRequiredError)
  })
})
