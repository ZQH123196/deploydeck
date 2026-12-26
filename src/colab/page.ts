import type { ColabConfig } from '../config/paths.js'
import type { ConsoleSession } from '../console/channel-factory.js'
import type { ConsoleChannel } from '../console/ports.js'
import { buildChromeLaunchArgs, detectWsl } from '../console/chrome.js'
import { jsString } from '../console/dom.js'
import { DEEP_QUERY_HELPER_JS, buildHasElementScript } from '../console/page-scripts.js'
import { ColabLoginRequiredError, ConsoleParseError } from '../errors.js'
import { pollUntil } from '../util/poll.js'
import { systemClock, type Clock } from '../util/clock.js'
import type { ColabSession } from './cli.js'

/**
 * Google Colab 网页端驱动。
 *
 * 复用既有最小化 Chrome 与 Playwright CDP 通道：独立端口 9358、独立 profile、
 * 可选每浏览器代理与最小化启动。页面脚本只读 DOM 事实；判断在纯函数里。
 */

/** Colab 页面 DOM 事实。页面改版时在这里集中调整选择器。 */
export const COLAB_SELECTORS = {
  /** 可见登录入口：Google 账号登录链接或登录按钮文本。 */
  signInLink: 'a[href*="accounts.google.com/ServiceLogin"], a[href*="accounts.google.com/signin"]',
  /** 账号头像/菜单标记（已登录时存在）。 */
  accountMarker:
    '[aria-label*="Google 账号"], [aria-label*="Google Account"], a[href*="accounts.google.com/SignOutOptions"]',
  /** 运行时类型对话框里的加速器单选组（新旧页面结构）。 */
  acceleratorRadio:
    'input.mdc-radio__native-control[type=radio][name=accelerator], input[type=radio][name=accelerator]',
  /** 高内存开关（新版为 md-switch 内的 checkbox）。 */
  highRamCheckbox:
    'input.mdc-checkbox__native-control[name="highRam"], input[type="checkbox"][name="highRam"], ' +
    'input[type="checkbox"][role="switch"][aria-label*="RAM"], input[type="checkbox"][aria-label*="高 RAM"]',
  /** 运行时类型设置入口（旧版工具栏直接入口）。 */
  runtimeTypeTrigger:
    '[data-test-id="runtime-type-dialog-trigger"], button[aria-label*="运行时类型"], button[aria-label*="Runtime type"]',
  /** 运行时菜单里的「更改运行时类型」菜单项。 */
  changeRuntimeTypeMenuItem:
    '[command="change-runtime-type"], [data-action="change-runtime-type"], [data-test-id="change-runtime-type"]',
  /** 连接按钮（新版在 colab-connect-button 的 shadow root 内）。 */
  connectButton: '#connect, #connect-button',
  /** 运行时菜单按钮。 */
  runtimeMenuButton: '#runtime-menu-button, colab-execution-menu button',
  /** 断开并删除运行时菜单项。 */
  disconnectMenuItem:
    '[command="powerwash-current-vm"], [role="menuitem"][data-action="disconnect"], button[role="menuitem"][data-action="disconnect"]',
  /** 确认断开/删除对话框主按钮（含新版 md-filled-button）。 */
  confirmDisconnectButton:
    '.mdc-dialog--open button[data-action="confirm-disconnect"], .mdc-dialog--open button[data-mdc-dialog-action="ok"], md-filled-button[value="ok"]',
  /** 运行时类型对话框保存按钮。 */
  saveRuntimeTypeButton:
    'md-filled-button[value="ok"], .mdc-dialog--open button[data-action="confirm-runtime-type"], button[data-action="save-runtime-type"]',
  /** 新版首页的「新建笔记本」入口。 */
  newNotebookLink: 'a[href*="notebook#create=true"]',
} as const

export interface ColabAcceleratorOption {
  readonly value: string
  readonly label: string
  readonly checked: boolean
  readonly disabled: boolean
}

export interface ColabPageProbe {
  readonly url: string
  readonly title: string
  readonly readyState: string
  readonly signInVisible: boolean
  readonly accountMarkerVisible: boolean
  readonly pageConnected: boolean
  readonly disconnectMenuItemPresent: boolean
  readonly disconnectDisabled: boolean
  readonly acceleratorOptions: readonly ColabAcceleratorOption[]
  readonly highRamPresent: boolean
  readonly highRamChecked: boolean
}

export type ColabLoginState = 'logged-in' | 'login-required'

/** 页内探测脚本：只读页面事实，不做业务判断。 */
export function buildColabProbeScript(): string {
  return `(() => {
  const normalize = (text) => (text ?? '').replace(/\\s+/g, ' ').trim()
  const isVisible = (element) => {
    if (element === null || element === undefined) return false
    const rect = element.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return false
    const style = getComputedStyle(element)
    return style.display !== 'none' && style.visibility !== 'hidden'
  }
  const all = []
  const seen = new Set()
  const visit = (root) => {
    for (const element of root.querySelectorAll('*')) {
      if (!seen.has(element)) {
        seen.add(element)
        all.push(element)
      }
      if (element.shadowRoot !== null && element.shadowRoot !== undefined) {
        visit(element.shadowRoot)
      }
    }
  }
  visit(document)
  const queryAll = (selector) => all.filter((element) => {
    try {
      return element.matches(selector)
    } catch {
      return false
    }
  })
  const collectText = (root) => {
    if (root === null || root === undefined) return ''
    let out = root.textContent ?? ''
    const walk = (node) => {
      for (const child of node.children ?? []) {
        if (child.shadowRoot !== null && child.shadowRoot !== undefined) {
          out += ' ' + (child.shadowRoot.textContent ?? '')
          walk(child.shadowRoot)
        }
        walk(child)
      }
    }
    walk(root)
    return out
  }
  const signInLinks = queryAll(${jsString(COLAB_SELECTORS.signInLink)})
  const signInButtons = all.filter((el) => {
    if (!['A', 'BUTTON'].includes(el.tagName) && el.getAttribute('role') !== 'button') return false
    if (!isVisible(el)) return false
    return /^(登录|Sign in|登录\\s*\\/\\s*注册)$/.test(normalize(el.innerText ?? el.textContent))
  })
  const signInVisible = signInLinks.some(isVisible) || signInButtons.length > 0
  const accountMarkerVisible = queryAll(${jsString(COLAB_SELECTORS.accountMarker)}).some(isVisible)
  const isDisabled = (element) =>
    element.getAttribute('aria-disabled') === 'true' ||
    element.classList.contains('goog-menuitem-disabled') ||
    element.hasAttribute('disabled') ||
    element.getAttribute('disabled') === 'true'
  const disconnectItems = queryAll(${jsString(COLAB_SELECTORS.disconnectMenuItem)})
  const visibleDisconnectItems = disconnectItems.filter(isVisible)
  const disconnectMenuItemPresent = visibleDisconnectItems.length > 0
  const disconnectDisabled =
    visibleDisconnectItems.length > 0 && visibleDisconnectItems.every(isDisabled)
  const anyDisconnectOperational =
    visibleDisconnectItems.length > 0 && !disconnectDisabled
  const connectTexts = []
  for (const host of queryAll(
    'colab-connect-button, #connect-button, colab-toolbar-button#connect, #connect',
  )) {
    connectTexts.push(collectText(host.shadowRoot ?? host))
    const tooltip = host.getAttribute('tooltiptext') ?? host.getAttribute('title') ?? ''
    if (tooltip.length > 0) {
      connectTexts.push(tooltip)
    }
  }
  const connectText = normalize(connectTexts.join(' '))
  const connectedByText = /(^|\\s)(已连接|Connected)(?=\\s|到|$)/m.test(
    connectText.replace(/\\bNot\\s+Connected\\b/gi, ''),
  )
  const connectOkay = all.some(
    (element) => element.id === 'connect-icon' && element.classList.contains('icon-okay'),
  )
  const pageConnected = connectedByText || connectOkay || anyDisconnectOperational
  const acceleratorOptions = queryAll(${jsString(COLAB_SELECTORS.acceleratorRadio)})
    .filter((el) => isVisible(el))
    .map((el) => {
      const formField = el.closest('mwc-formfield')
      const label = normalize(
        el.getAttribute('aria-label') ??
          formField?.getAttribute('label') ??
          el.closest('label')?.innerText ??
          el.textContent ??
          '',
      )
      return {
        value: typeof el.value === 'string' ? el.value : '',
        label,
        checked: el.checked === true,
        disabled: el.disabled === true,
      }
    })
    .filter((item) => item.label.length > 0 || item.value.length > 0)
  const highRam = queryAll(${jsString(COLAB_SELECTORS.highRamCheckbox)}).find((el) => isVisible(el))
  return {
    url: location.href,
    title: document.title,
    readyState: document.readyState,
    signInVisible,
    accountMarkerVisible,
    pageConnected,
    disconnectMenuItemPresent,
    disconnectDisabled,
    acceleratorOptions,
    highRamPresent: highRam !== undefined && highRam !== null,
    highRamChecked: highRam !== undefined && highRam !== null && highRam.checked === true,
  }
})()`
}

function readBoolean(record: Record<string, unknown>, key: string): boolean {
  const value = record[key]
  if (typeof value !== 'boolean') {
    throw new ConsoleParseError(`Colab 页面探测结果缺少布尔字段 ${key}：${JSON.stringify(record)}`)
  }
  return value
}

function readString(record: Record<string, unknown>, key: string): string {
  const value = record[key]
  if (typeof value !== 'string') {
    throw new ConsoleParseError(`Colab 页面探测结果缺少字符串字段 ${key}：${JSON.stringify(record)}`)
  }
  return value
}

/** 校验页内探测结果。形状不符即抛错，不按空值处理。 */
export function parseColabProbe(raw: unknown): ColabPageProbe {
  if (typeof raw !== 'object' || raw === null) {
    throw new ConsoleParseError(`Colab 页面探测结果不是对象：${JSON.stringify(raw)}`)
  }
  const record = raw as Record<string, unknown>
  const rawOptions = record['acceleratorOptions']
  if (!Array.isArray(rawOptions)) {
    throw new ConsoleParseError('Colab 页面探测结果缺少 acceleratorOptions 数组。')
  }
  const acceleratorOptions: ColabAcceleratorOption[] = rawOptions.map((entry) => {
    if (typeof entry !== 'object' || entry === null) {
      throw new ConsoleParseError('Colab 加速器选项不是对象。')
    }
    const option = entry as Record<string, unknown>
    return {
      value: readString(option, 'value'),
      label: readString(option, 'label'),
      checked: readBoolean(option, 'checked'),
      disabled: readBoolean(option, 'disabled'),
    }
  })
  return {
    url: readString(record, 'url'),
    title: readString(record, 'title'),
    readyState: readString(record, 'readyState'),
    signInVisible: readBoolean(record, 'signInVisible'),
    accountMarkerVisible: readBoolean(record, 'accountMarkerVisible'),
    pageConnected: readBoolean(record, 'pageConnected'),
    disconnectMenuItemPresent: readBoolean(record, 'disconnectMenuItemPresent'),
    disconnectDisabled: readBoolean(record, 'disconnectDisabled'),
    acceleratorOptions,
    highRamPresent: readBoolean(record, 'highRamPresent'),
    highRamChecked: readBoolean(record, 'highRamChecked'),
  }
}

/** 判断 Google 登录态。Google 账号页或出现登录入口即未登录。 */
export function decideColabLoginState(probe: ColabPageProbe): ColabLoginState {
  if (probe.url.includes('accounts.google.com')) {
    return 'login-required'
  }
  if (probe.signInVisible) {
    return 'login-required'
  }
  // 没看到登录入口但也没有账号标记时仍视为未登录：无法证明已登录不能按已登录处理。
  if (!probe.accountMarkerVisible && !probe.pageConnected) {
    return 'login-required'
  }
  return 'logged-in'
}

/** 纯函数判断一次获取的结果：页面已连接且出现本次新增的权威后端会话才算完成。 */
export type ColabConnectionDecision =
  | { readonly state: 'waiting' }
  | { readonly state: 'connected'; readonly session: ColabSession }

export function decideColabConnection(
  probe: ColabPageProbe,
  sessions: readonly ColabSession[],
  existingEndpoints: readonly string[] = [],
): ColabConnectionDecision {
  if (!probe.pageConnected) {
    return { state: 'waiting' }
  }
  const existing = new Set(existingEndpoints)
  const session = sessions.find((item) => !existing.has(item.endpoint))
  if (session === undefined) {
    return { state: 'waiting' }
  }
  return { state: 'connected', session }
}

/**
 * 归一 GPU 名称：大小写不敏感、去空白、CPU 映射 NONE。
 *
 * 新版 Colab 页面把加速器写成 `GPU,A100` / `TPU,V6E1`，无值表示 CPU，
 * 显示标签写作 `A100 GPU` / `v6e-1 TPU`；统一折叠为 A100 / V6E1 / CPU。
 */
export function normalizeGpuName(name: string): string {
  let value = name.trim().toUpperCase()
  if (value.length === 0 || value === 'NONE') {
    return 'CPU'
  }
  value = value.replace(/\s+(GPU|TPU)$/i, '').trim()
  if (value.startsWith('GPU,') || value.startsWith('TPU,')) {
    value = value.slice(4)
  }
  value = value.replace(/[\s_-]+/g, '')
  return value.length === 0 ? 'CPU' : value
}

/** 严格执行 allowedGpus 白名单匹配。 */
export function isGpuAllowed(actual: string, allowedGpus: readonly string[]): boolean {
  const normalized = normalizeGpuName(actual)
  return allowedGpus.some((allowed) => normalizeGpuName(allowed) === normalized)
}

/** 按 preferredGpus 顺序找到页面可选中的第一个加速器 value。 */
export function chooseColabAccelerator(
  options: readonly ColabAcceleratorOption[],
  preferredGpus: readonly string[],
): ColabAcceleratorOption | undefined {
  for (const preferred of preferredGpus) {
    const wanted = normalizeGpuName(preferred)
    const match = options.find(
      (option) =>
        !option.disabled &&
        (normalizeGpuName(option.value) === wanted || normalizeGpuName(option.label) === wanted),
    )
    if (match !== undefined) {
      return match
    }
  }
  return undefined
}

function cssAttributeValue(value: string): string {
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
}

function posixShellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

/** 构造按当前环境生成的一次性登录命令（不自动弹窗）。 */
export function buildColabLoginCommand(
  config: ColabConfig,
  options: {
    readonly wsl?: boolean
    readonly platform?: NodeJS.Platform
    readonly chromeExecutable?: string
  } = {},
): string {
  const platform = options.platform ?? process.platform
  const wsl = options.wsl ?? detectWsl()
  const args = buildChromeLaunchArgs({
    profileDir: config.chromeProfileDir,
    port: config.cdpPort,
    targetUrl: config.colabUrl,
    wsl,
    proxyServer: config.proxyUrl,
  })
  if (wsl) {
    const chromePath =
      options.chromeExecutable ?? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
    const argList = args.map((arg) => `'${arg.replaceAll("'", "''")}'`).join(',')
    return (
      `powershell.exe -NoProfile -Command "Start-Process -FilePath '${chromePath}' ` +
      `-ArgumentList @(${argList}) -WindowStyle Minimized"`
    )
  }
  if (platform === 'win32') {
    const chromePath = options.chromeExecutable ?? 'chrome.exe'
    const argList = args.map((arg) => `'${arg.replaceAll("'", "''")}'`).join(',')
    return (
      `powershell.exe -NoProfile -Command "Start-Process -FilePath '${chromePath}' ` +
      `-ArgumentList @(${argList}) -WindowStyle Minimized"`
    )
  }
  const chromePath = options.chromeExecutable ?? 'google-chrome'
  return `${posixShellQuote(chromePath)} ${args.map(posixShellQuote).join(' ')}`
}

export interface ColabWebDriver {
  open(): Promise<void>
  readProbe(): Promise<ColabPageProbe>
  ensureLoggedIn(): Promise<void>
  selectRuntime(input: {
    readonly preferredGpus: readonly string[]
    readonly highRam: boolean
  }): Promise<{ readonly selectedGpu: string | null }>
  connect(): Promise<void>
  waitConnected(input: {
    readonly listSessions: () => Promise<readonly ColabSession[]>
    readonly timeoutMs: number
    readonly pollIntervalMs: number
    readonly existingEndpoints?: readonly string[]
    readonly signal?: AbortSignal
  }): Promise<ColabSession>
  disconnectAndDeleteRuntime(): Promise<{
    readonly attempted: boolean
    readonly disconnected: boolean
    readonly reason: string | null
  }>
  close(): Promise<void>
}

export interface ColabWebDriverOptions {
  readonly channel: ConsoleChannel
  readonly config: ColabConfig
  readonly clock?: Clock
  readonly requestTimeoutMs?: number
  readonly pollIntervalMs?: number
  readonly loginCommand?: string
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000
const DEFAULT_POLL_INTERVAL_MS = 2_000
const DIALOG_POLL_INTERVAL_MS = 200

/** 页内判断当前 Colab 页面处于哪种形态：notebook / homepage / signin / loading。 */
export function buildColabPageKindScript(): string {
  return `(() => {
${DEEP_QUERY_HELPER_JS}
  if (
    __deepQuery(${jsString(COLAB_SELECTORS.runtimeMenuButton)}) !== null ||
    __deepQuery("#top-toolbar, colab-connect-button") !== null
  ) {
    return 'notebook'
  }
  if (
    location.hostname.includes('accounts.google.com') ||
    __deepQuery(${jsString(COLAB_SELECTORS.signInLink)}) !== null
  ) {
    return 'signin'
  }
  if (
    __deepQuery("colab-external-homepage") !== null ||
    __deepQuery(${jsString(COLAB_SELECTORS.newNotebookLink)}) !== null
  ) {
    return 'homepage'
  }
  return 'loading'
})()`
}

/** 用既有 ConsoleChannel 构造 Colab 页面驱动。 */
export function createColabWebDriver(options: ColabWebDriverOptions): ColabWebDriver {
  const channel = options.channel
  const clock = options.clock ?? systemClock
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
  const loginCommand = options.loginCommand ?? buildColabLoginCommand(options.config)

  const readProbe = async (): Promise<ColabPageProbe> =>
    parseColabProbe(await channel.evaluate<unknown>(buildColabProbeScript()))

  const hasDeepElement = async (selector: string): Promise<boolean> => {
    const present = await channel.evaluate<unknown>(buildHasElementScript(selector))
    return present === true
  }

  const waitForProbe = async (
    predicate: (probe: ColabPageProbe) => boolean,
    description: string,
    timeoutMs = requestTimeoutMs,
  ): Promise<ColabPageProbe> => {
    const deadline = clock.now() + timeoutMs
    for (;;) {
      const probe = await readProbe()
      if (predicate(probe)) {
        return probe
      }
      if (clock.now() >= deadline) {
        throw new ConsoleParseError(`${description}超时（${String(timeoutMs)}ms）。`)
      }
      await clock.sleep(DIALOG_POLL_INTERVAL_MS)
    }
  }

  const classifyPage = async (): Promise<string> => {
    const kind = await channel.evaluate<unknown>(buildColabPageKindScript())
    if (typeof kind !== 'string') {
      throw new ConsoleParseError(
        `Colab 页面类型探测返回非法结构：${JSON.stringify(kind)}。`,
      )
    }
    return kind
  }

  const waitPageKind = async (
    accepted: readonly string[],
    description: string,
  ): Promise<string> => {
    const deadline = clock.now() + requestTimeoutMs
    for (;;) {
      const kind = await classifyPage()
      if (accepted.includes(kind)) {
        return kind
      }
      if (clock.now() >= deadline) {
        throw new ConsoleParseError(
          `${description}超时（${String(requestTimeoutMs)}ms），当前页面状态：${kind}。`,
        )
      }
      await clock.sleep(DIALOG_POLL_INTERVAL_MS)
    }
  }

  const waitForOptionalVisible = async (
    selector: string,
    timeoutMs: number,
  ): Promise<boolean> => {
    const deadline = clock.now() + timeoutMs
    for (;;) {
      const visible = await channel.countVisible(selector)
      if (visible > 0) {
        return true
      }
      if (clock.now() >= deadline) {
        return false
      }
      await clock.sleep(DIALOG_POLL_INTERVAL_MS)
    }
  }

  const waitForNoVisible = async (selector: string, timeoutMs: number): Promise<void> => {
    const deadline = clock.now() + timeoutMs
    for (;;) {
      const visible = await channel.countVisible(selector)
      if (visible === 0) {
        return
      }
      if (clock.now() >= deadline) {
        throw new ConsoleParseError(
          `等待元素消失超时（${String(timeoutMs)}ms）：${selector}`,
        )
      }
      await clock.sleep(DIALOG_POLL_INTERVAL_MS)
    }
  }

  const openRuntimeDialog = async (): Promise<ColabPageProbe> => {
    const initial = await readProbe()
    if (initial.acceleratorOptions.length > 0) {
      return initial
    }
    if (await hasDeepElement(COLAB_SELECTORS.runtimeMenuButton)) {
      await channel.click(COLAB_SELECTORS.runtimeMenuButton)
      if (await hasDeepElement(COLAB_SELECTORS.changeRuntimeTypeMenuItem)) {
        await channel.click(COLAB_SELECTORS.changeRuntimeTypeMenuItem)
      } else if (await hasDeepElement(COLAB_SELECTORS.runtimeTypeTrigger)) {
        await channel.click(COLAB_SELECTORS.runtimeTypeTrigger)
      } else {
        throw new ConsoleParseError(
          `找不到「更改运行时类型」入口：${COLAB_SELECTORS.changeRuntimeTypeMenuItem}`,
        )
      }
    } else if (await hasDeepElement(COLAB_SELECTORS.runtimeTypeTrigger)) {
      await channel.click(COLAB_SELECTORS.runtimeTypeTrigger)
    } else {
      throw new ConsoleParseError(
        `找不到运行时类型设置入口：${COLAB_SELECTORS.runtimeTypeTrigger}`,
      )
    }
    return await waitForProbe(
      (probe) => probe.acceleratorOptions.length > 0,
      '等待运行时类型对话框选项出现',
    )
  }

  return {
    open: async () => {
      const targetUrl = options.config.colabUrl
      const currentUrl = await channel.currentUrl().catch(() => '')
      let sameOrigin = false
      try {
        sameOrigin = currentUrl.length > 0 && new URL(currentUrl).origin === new URL(targetUrl).origin
      } catch {
        sameOrigin = false
      }
      if (!sameOrigin) {
        await channel.goto(targetUrl)
      }
      const kind = await waitPageKind(
        ['notebook', 'homepage', 'signin'],
        '等待 Colab 页面加载',
      )
      if (kind === 'homepage') {
        await channel.click(COLAB_SELECTORS.newNotebookLink)
        await waitPageKind(['notebook', 'signin'], '打开新笔记本')
      }
    },

    readProbe,

    ensureLoggedIn: async () => {
      const deadline = clock.now() + requestTimeoutMs
      let lastProbe: ColabPageProbe | undefined
      for (;;) {
        let probe: ColabPageProbe | undefined
        try {
          probe = await readProbe()
        } catch (error: unknown) {
          if (!(error instanceof ConsoleParseError)) {
            throw error
          }
          probe = undefined
        }
        if (probe !== undefined) {
          lastProbe = probe
          if (decideColabLoginState(probe) === 'logged-in') {
            return
          }
          if (probe.url.includes('accounts.google.com') || probe.signInVisible) {
            break
          }
        }
        if (clock.now() >= deadline) {
          break
        }
        await clock.sleep(DIALOG_POLL_INTERVAL_MS)
      }
      throw new ColabLoginRequiredError(
        'Google Colab 网页端未登录。请先在专用 Chrome（页面地址 ' +
          `${options.config.colabUrl}，CDP 端口 ${String(options.config.cdpPort)}）完成 Google 登录后重试。` +
          `一次性登录命令：${loginCommand}` +
          (lastProbe === undefined ? '' : `（当前页面：${lastProbe.url}）`),
      )
    },

    selectRuntime: async (input) => {
      const probe = await openRuntimeDialog()
      const chosen = chooseColabAccelerator(probe.acceleratorOptions, input.preferredGpus)
      if (chosen === undefined) {
        const offered = probe.acceleratorOptions
          .map((option) => option.label || option.value)
          .join('、')
        throw new ConsoleParseError(
          `Colab 运行时对话框里找不到请求的加速器（${input.preferredGpus.join('、')}）。页面可选：${offered || '无'}。`,
        )
      }
      if (!chosen.checked) {
        const selector =
          `input[type="radio"][name="accelerator"][value=${cssAttributeValue(chosen.value)}]`
        await channel.click(selector)
        await channel.waitFor(`${selector}:checked`, requestTimeoutMs)
      }
      const current = await readProbe()
      const highRamCheckedSelector =
        'input[type="checkbox"][role="switch"][aria-label*="RAM"]:checked, ' +
        'input[type="checkbox"][aria-label*="高 RAM"]:checked, ' +
        'input[type="checkbox"][name="highRam"]:checked, ' +
        'input.mdc-checkbox__native-control[name="highRam"]:checked'
      const highRamUncheckedSelector =
        'input[type="checkbox"][role="switch"][aria-label*="RAM"]:not(:checked), ' +
        'input[type="checkbox"][aria-label*="高 RAM"]:not(:checked), ' +
        'input[type="checkbox"][name="highRam"]:not(:checked), ' +
        'input.mdc-checkbox__native-control[name="highRam"]:not(:checked)'
      if (input.highRam) {
        if (!current.highRamPresent) {
          throw new ConsoleParseError('Colab 运行时对话框里找不到高内存开关。')
        }
        if (!current.highRamChecked) {
          await channel.click(COLAB_SELECTORS.highRamCheckbox)
          await channel.waitFor(highRamCheckedSelector, requestTimeoutMs)
        }
      } else if (current.highRamPresent && current.highRamChecked) {
        await channel.click(COLAB_SELECTORS.highRamCheckbox)
        await channel.waitFor(highRamUncheckedSelector, requestTimeoutMs)
      }
      await channel.click(COLAB_SELECTORS.saveRuntimeTypeButton)
      await waitForNoVisible(COLAB_SELECTORS.saveRuntimeTypeButton, requestTimeoutMs)
      return { selectedGpu: normalizeGpuName(chosen.value) }
    },

    connect: async () => {
      await channel.click(COLAB_SELECTORS.connectButton)
    },

    waitConnected: async (input) => {
      const outcome = await pollUntil<ColabSession>({
        description: '等待 Colab 后端形成活跃 assignment',
        timeoutMs: input.timeoutMs,
        intervalMs: input.pollIntervalMs,
        now: () => clock.now(),
        sleep: (milliseconds) => clock.sleep(milliseconds),
        ...(input.signal === undefined ? {} : { signal: input.signal }),
        probe: async () => {
          let probe: ColabPageProbe | undefined
          try {
            probe = await readProbe()
          } catch (error: unknown) {
            if (error instanceof ConsoleParseError) {
              probe = undefined
            } else {
              throw error
            }
          }
          input.signal?.throwIfAborted()
          const sessions = await input.listSessions()
          input.signal?.throwIfAborted()
          if (probe === undefined) {
            return undefined
          }
          const decision = decideColabConnection(
            probe,
            sessions,
            input.existingEndpoints ?? [],
          )
          if (decision.state === 'connected') {
            return decision.session
          }
          return undefined
        },
      })
      if (outcome.status === 'timeout') {
        throw new ConsoleParseError(
          `等待 Colab 连接完成超时（${String(input.timeoutMs)}ms）。请检查页面状态与官方 colab-cli 的 sessions 输出。`,
        )
      }
      return outcome.value
    },

    disconnectAndDeleteRuntime: async () => {
      let probe = await readProbe()
      if (!probe.disconnectMenuItemPresent) {
        try {
          if (!(await hasDeepElement(COLAB_SELECTORS.runtimeMenuButton))) {
            return { attempted: true, disconnected: false, reason: 'menu_unavailable' }
          }
          await channel.click(COLAB_SELECTORS.runtimeMenuButton)
          probe = await waitForProbe(
            (current) => current.disconnectMenuItemPresent,
            '打开运行时菜单',
          )
        } catch {
          return { attempted: true, disconnected: false, reason: 'menu_unavailable' }
        }
      }
      if (probe.disconnectDisabled) {
        return { attempted: true, disconnected: false, reason: 'menu_disabled' }
      }
      try {
        await channel.click(COLAB_SELECTORS.disconnectMenuItem)
        const confirmVisible = await waitForOptionalVisible(
          COLAB_SELECTORS.confirmDisconnectButton,
          1_200,
        )
        if (!confirmVisible) {
          return { attempted: true, disconnected: false, reason: 'confirm_unavailable' }
        }
        await channel.click(COLAB_SELECTORS.confirmDisconnectButton)
        return { attempted: true, disconnected: true, reason: null }
      } catch (error: unknown) {
        return {
          attempted: true,
          disconnected: false,
          reason: error instanceof Error ? error.message : String(error),
        }
      }
    },

    close: async () => {
      await channel.close()
    },
  }
}

/** 从 ConsoleSession 包装出 Colab 页面驱动。 */
export function createColabWebDriverFromSession(
  session: ConsoleSession,
  config: ColabConfig,
  clock?: Clock,
): ColabWebDriver {
  const driver = createColabWebDriver({
    channel: session.channel,
    config,
    ...(clock === undefined ? {} : { clock }),
  })
  return {
    ...driver,
    close: async () => {
      await session.close()
    },
  }
}
