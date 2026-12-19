import { join } from 'node:path'
import { z } from 'zod'
import type { ConsoleInstanceSnapshot } from '../domain/instance.js'
import {
  ConfigError,
  ConsoleParseError,
  HumanRequiredError,
  InstanceNotFoundError,
  ProCapacityUnavailableError,
  ProCreateFailedError,
  ProRegionMismatchError,
} from '../errors.js'
import { systemClock, type Clock } from '../util/clock.js'
import { pollUntil } from '../util/poll.js'
import {
  buildReadRenameInputValueScript,
  buildRenameBlurScript,
  parseRenameInputValue,
} from './clone.js'
import { jsString } from './dom.js'
import { resolvePrivateImageNameByUuid } from './images.js'
import { createInstanceListActions } from './instance-list.js'
import { buildVerifiedSelectorExpression } from './locate.js'
import { assertNoBlockingAlert } from './platform-alert.js'
import { createPowerActions } from './power.js'
import {
  buildLocateButtonScript,
  buildLocateRowScript,
  parseLocatedSelector,
} from './power.js'
import type {
  ConsoleActionContext,
  ConsoleRuntimeContext,
  ListInstancesOptions,
  PowerOnMode,
  PowerOnOutcome,
  ProGpuCandidate,
  ProInstanceCreateRequest,
  ProInstanceCreateResult,
  ProInstancePort,
} from './ports.js'
import {
  CONSOLE_PRO_CREATE_URL,
  INSTANCE_IDENTITY_CELL,
  PRO_CREATE_PAGE,
  resolveConsoleListUrlForInstance,
} from './selectors.js'

/** Pro 创建强制区域：西北B区对应控制台区域码 westDC3。 */
export const PRO_REGION_WEST_DC3 = 'westDC3'
export const PRO_REGION_WEST_DC3_LABEL = '西北B区'

/** Pro 系统盘基础容量（GB）；扩容输入框填写的是超出此基础容量的 GB 数。 */
export const PRO_SYSTEM_DISK_BASE_GB = 30
/** 创建页「扩容」输入框允许的最大扩容容量（GB）。 */
export const PRO_SYSTEM_DISK_MAX_EXPAND_GB = 500
/** Pro 系统盘最大总容量（GB）= 基础 30GB + 最大扩容 500GB。 */
export const PRO_SYSTEM_DISK_MAX_SIZE_GB = PRO_SYSTEM_DISK_BASE_GB + PRO_SYSTEM_DISK_MAX_EXPAND_GB

/** 归一并校验系统盘总容量：省略表示 30GB 基础容量；只接受 30–530 的整数。 */
export function normalizeProSystemDiskSize(input: number | undefined): number {
  if (input === undefined) return PRO_SYSTEM_DISK_BASE_GB
  if (
    !Number.isInteger(input) ||
    input < PRO_SYSTEM_DISK_BASE_GB ||
    input > PRO_SYSTEM_DISK_MAX_SIZE_GB
  ) {
    throw new ConfigError(
      `systemDiskSizeGb 必须是 ${String(PRO_SYSTEM_DISK_BASE_GB)}-${String(PRO_SYSTEM_DISK_MAX_SIZE_GB)} 的整数（总容量 GB，含 30GB 基础容量），当前值：${String(input)}。`,
    )
  }
  return input
}

/** 页内读取脚本标记（单测按标记分派假通道）。 */
export const PRO_CREATE_STATE_MARKER = '/* deploydeck-pro-read-create */'
export const PRO_DROPDOWN_OPTIONS_MARKER = '/* deploydeck-pro-dropdown-options */'
export const PRO_RENT_BUTTON_MARKER = '/* deploydeck-pro-rent-button */'
export const PRO_REGION_READ_MARKER = '/* deploydeck-pro-region-read */'
export const PRO_CREATE_NOTICES_MARKER = '/* deploydeck-pro-create-notices */'

/** 等创建页控件稳定的短轮询间隔。 */
const PRO_UI_POLL_MS = 300

/** 点击「创建并开机」后等平台跳到 Pro 列表页的上限。 */
const PRO_CREATE_NAVIGATION_TIMEOUT_MS = 15_000

/** 等新实例出现在 Pro 列表的上限。 */
const PRO_CREATE_APPEAR_TIMEOUT_MS = 180_000

const PRO_MODEL_REGION_REFRESH_GRACE_MS = 2_000

export function normalizeProRegion(input: string | undefined): string {
  if (input === undefined) return PRO_REGION_WEST_DC3
  const value = input.trim()
  if (value === PRO_REGION_WEST_DC3 || value === PRO_REGION_WEST_DC3_LABEL) {
    return PRO_REGION_WEST_DC3
  }
  throw new ConfigError(
    `容器实例Pro 创建强制${PRO_REGION_WEST_DC3_LABEL}（${PRO_REGION_WEST_DC3}），收到区域：${input}。` +
      '不会自动改选其他地区。',
  )
}

/** 把 machineCudaV（如 130）转换成创建页下拉选项文字（`13.0`）。 */
export function formatProCudaVersion(machineCudaV: number | undefined): string | undefined {
  if (machineCudaV === undefined) return undefined
  if (!Number.isInteger(machineCudaV) || machineCudaV < 100 || machineCudaV > 999) {
    throw new ConfigError(`machineCudaV 必须是 100-999 的整数，当前值：${String(machineCudaV)}。`)
  }
  const major = Math.floor(machineCudaV / 10)
  const minor = machineCudaV % 10
  return `${String(major)}.${String(minor)}`
}

const ProRadioOptionSchema = z.object({
  text: z.string(),
  value: z.string(),
  checked: z.boolean(),
  selector: z.string().nullable(),
})
export type ProRadioOption = z.infer<typeof ProRadioOptionSchema>

const ProGpuModelStateSchema = z.object({
  name: z.string().min(1),
  value: z.string(),
  idle: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  checked: z.boolean(),
  selector: z.string().nullable(),
})
export type ProGpuModelState = z.infer<typeof ProGpuModelStateSchema>

const ProSpecStateSchema = z.object({
  specName: z.string().min(1),
  vcpuRange: z.string(),
  memoryRange: z.string(),
  priceYuan: z.number().nonnegative().nullable(),
  originPriceYuan: z.number().nonnegative().nullable(),
  specId: z.string(),
  checked: z.boolean(),
  selector: z.string().nullable(),
})
export type ProSpecState = z.infer<typeof ProSpecStateSchema>

const ProCreateButtonSchema = z.object({
  text: z.string(),
  disabled: z.boolean(),
  selector: z.string().nullable(),
})

const ProCreateStateSchema = z.object({
  url: z.string(),
  billing: z.array(ProRadioOptionSchema),
  region: z.array(ProRadioOptionSchema),
  gpuModels: z.array(ProGpuModelStateSchema),
  specs: z.array(ProSpecStateSchema),
  cudaValue: z.string().nullable(),
  cudaSelector: z.string().nullable(),
  gpuCount: z.array(ProRadioOptionSchema),
  imageTabs: z.array(ProRadioOptionSchema),
  imageName: z.string(),
  imageSelectSelector: z.string().nullable(),
  configFeeYuan: z.number().nonnegative().nullable(),
  dailyFeeYuan: z.number().nonnegative().nullable(),
  balanceYuan: z.number().nonnegative().nullable(),
  hasBaseDisk30Gb: z.boolean(),
  diskExpandChecked: z.boolean(),
  diskExpandAmountGb: z.number().int().nonnegative().nullable(),
  diskExpandCheckboxSelector: z.string().nullable(),
  diskExpandInputSelector: z.string().nullable(),
  systemDiskSizeGb: z.number().int().positive(),
  createButton: ProCreateButtonSchema.nullable(),
  notices: z.array(z.string()),
})
export type ProCreateState = z.infer<typeof ProCreateStateSchema>

/** 读创建页 `/create/pro` 的表单、规格、价格与可点击选择器。只读 DOM，不发任何请求。 */
export function buildReadProCreateStateScript(): string {
  const cfg = {
    billingValues: ['payg', 'daily', 'weekly', 'monthly'],
    regionValues: ['beijingDC2', 'westDC3'],
    imageTabValues: ['basicImage', 'CodeWithGPU', 'customImage'],
    gpuModelRadio: PRO_CREATE_PAGE.gpuModelRadio,
    specRow: PRO_CREATE_PAGE.specRow,
    specCurrentPrice: PRO_CREATE_PAGE.specCurrentPrice,
    specOriginPrice: PRO_CREATE_PAGE.specOriginPrice,
    imageSelect: PRO_CREATE_PAGE.imageSelect,
    imageSelectInput: PRO_CREATE_PAGE.imageSelectInput,
    configFeeLabel: PRO_CREATE_PAGE.configFeeLabel,
    dailyFeeLabel: PRO_CREATE_PAGE.dailyFeeLabel,
    balanceLabel: PRO_CREATE_PAGE.balanceLabel,
    baseDiskText: PRO_CREATE_PAGE.baseDiskText,
    createButtonText: PRO_CREATE_PAGE.createButtonText,
    notices: PRO_CREATE_PAGE.notices,
  }
  return `${PRO_CREATE_STATE_MARKER}
(() => {
  const cfg = ${JSON.stringify(cfg)}
  const clean = (text) => (text === null || text === undefined ? '' : text.replace(/\\s+/g, ' ').trim())
  const isVisible = (element) => {
    if (element === null || element === undefined) return false
    const style = window.getComputedStyle(element)
    if (style.display === 'none' || style.visibility === 'hidden') return false
    const rect = element.getBoundingClientRect()
    return rect.width > 0 && rect.height > 0
  }
  const moneyNumber = (element) => {
    if (element === null || element === undefined) return null
    const match = /-?\\d+(?:\\.\\d+)?/.exec(clean(element.textContent))
    return match === null ? null : Number(match[0])
  }
  const priceOf = (element) => {
    if (element === null || element === undefined) return null
    const match = /-?\\d+(?:\\.\\d+)?/.exec(clean(element.textContent))
    return match === null ? null : Number(match[0])
  }
${buildVerifiedSelectorExpression()}
  const radioValue = (element) => {
    const input = element.querySelector('input')
    return input === null || typeof input.value !== 'string' ? '' : input.value
  }
  const radioChecked = (element) => {
    const input = element.querySelector('input')
    return (
      element.classList.contains('is-active') ||
      element.classList.contains('is-checked') ||
      (input !== null && input.checked === true) ||
      element.getAttribute('aria-checked') === 'true'
    )
  }
  const radioOption = (element) => ({
    text: clean(element.innerText),
    value: radioValue(element),
    checked: radioChecked(element),
    selector: toVerifiedSelector(element),
  })
  const radioButtons = [...document.querySelectorAll('.el-radio-button')].filter(isVisible)
  const billing = radioButtons
    .filter((element) => cfg.billingValues.includes(radioValue(element)))
    .map(radioOption)
  const region = radioButtons
    .filter((element) => cfg.regionValues.includes(radioValue(element)))
    .map(radioOption)
  const imageTabs = radioButtons
    .filter((element) => cfg.imageTabValues.includes(radioValue(element)))
    .map(radioOption)
  const gpuCount = radioButtons
    .filter((element) => /^[1-8]$/.test(radioValue(element)) && /^[1-8]$/.test(clean(element.innerText)))
    .map(radioOption)
  const gpuModels = [...document.querySelectorAll(cfg.gpuModelRadio)].filter(isVisible).map((element) => {
    const label = element.querySelector('.el-radio__label')
    const nameElement =
      label === null ? null : [...label.querySelectorAll('span')].find((span) => !span.classList.contains('num')) ?? null
    const numElement = label === null ? null : label.querySelector('.num')
    const name = clean(nameElement === null ? '' : nameElement.textContent)
    const numText = clean(numElement === null ? '' : numElement.textContent)
    const match = /\\((\\d+)\\s*\\/\\s*(\\d+)\\)/.exec(numText.length > 0 ? numText : clean(element.innerText))
    return {
      name,
      value: radioValue(element),
      idle: match === null ? -1 : Number(match[1]),
      total: match === null ? -1 : Number(match[2]),
      checked: radioChecked(element),
      selector: toVerifiedSelector(element),
    }
  })
  const specs = [...document.querySelectorAll(cfg.specRow)].filter(isVisible).map((row) => {
    const cols = [...row.querySelectorAll('.el-col')]
    const textAt = (index) => clean(cols[index] === undefined ? '' : cols[index].textContent)
    const radioLabel = row.querySelector('label.el-radio')
    const input = row.querySelector('input')
    return {
      specName: textAt(1),
      vcpuRange: textAt(2),
      memoryRange: textAt(3),
      priceYuan: priceOf(row.querySelector(cfg.specCurrentPrice)),
      originPriceYuan: priceOf(row.querySelector(cfg.specOriginPrice)),
      specId: input === null || typeof input.value !== 'string' ? '' : input.value,
      checked: radioLabel !== null && radioChecked(radioLabel),
      selector: radioLabel === null ? null : toVerifiedSelector(radioLabel),
    }
  })
  const cudaInput = [...document.querySelectorAll('.el-select input.el-input__inner')]
    .filter(isVisible)
    .find((input) => /^\\d+\\.\\d+$/.test(input.value || '')) ?? null
  const imageSelectInput =
    [...document.querySelectorAll(cfg.imageSelectInput)].find(isVisible) ??
    [...document.querySelectorAll(cfg.imageSelect + ' input.el-input__inner')].find(isVisible) ??
    null
  const payModes = [...document.querySelectorAll('.pay-mode')].filter(isVisible)
  const feeOf = (label) => {
    const mode = payModes.find((element) => clean(element.textContent).includes(label))
    if (mode === undefined) return null
    const container = mode.parentElement
    if (container === null) return null
    const num = container.querySelector('.num')
    return moneyNumber(num === null ? container : num)
  }
  const balanceContainer = [...document.querySelectorAll('.coupon')].find(
    (element) => isVisible(element) && clean(element.innerText).includes(cfg.balanceLabel),
  )
  const diskInfo = [...document.querySelectorAll('.disk-info')].find(isVisible) ?? null
  const diskCheckbox = diskInfo === null ? null : diskInfo.querySelector('label.el-checkbox')
  const diskCheckboxInput = diskCheckbox === null ? null : diskCheckbox.querySelector('input')
  const diskExpandChecked =
    diskCheckbox !== null &&
    (diskCheckbox.classList.contains('is-checked') ||
      (diskCheckboxInput !== null && diskCheckboxInput.checked === true))
  const diskExpandInput =
    diskExpandChecked && diskInfo !== null ? diskInfo.querySelector('input.el-input__inner') : null
  const diskExpandText = diskExpandInput === null ? '' : clean(diskExpandInput.value || '')
  const diskExpandMatch = /^\\d+$/.test(diskExpandText) ? Number(diskExpandText) : null
  const diskExpandAmountGb = diskExpandChecked ? diskExpandMatch : null
  const systemDiskSizeGb =
    diskExpandChecked && diskExpandMatch !== null
      ? ${PRO_SYSTEM_DISK_BASE_GB} + diskExpandMatch
      : ${PRO_SYSTEM_DISK_BASE_GB}
  const buttons = [...document.querySelectorAll('button')].filter(isVisible)
  const createButtonElement =
    buttons.find((button) => clean(button.innerText) === cfg.createButtonText) ?? null
  const notices = [...document.querySelectorAll(cfg.notices)]
    .filter(isVisible)
    .map((element) => clean(element.innerText))
    .filter((text) => text.length > 0)
  return {
    url: location.href,
    billing,
    region,
    gpuModels,
    specs,
    cudaValue: cudaInput === null ? null : cudaInput.value,
    cudaSelector: cudaInput === null ? null : toVerifiedSelector(cudaInput),
    gpuCount,
    imageTabs,
    imageName: imageSelectInput === null ? '' : imageSelectInput.value || '',
    imageSelectSelector: imageSelectInput === null ? null : toVerifiedSelector(imageSelectInput),
    configFeeYuan: feeOf(cfg.configFeeLabel),
    dailyFeeYuan: feeOf(cfg.dailyFeeLabel),
    balanceYuan:
      balanceContainer === undefined
        ? null
        : moneyNumber(
            [...balanceContainer.querySelectorAll('span')].find((span) => /\\d/.test(span.textContent || '')) ??
              balanceContainer,
          ),
    hasBaseDisk30Gb: (document.body.innerText || '').includes(cfg.baseDiskText),
    diskExpandChecked,
    diskExpandAmountGb,
    diskExpandCheckboxSelector: diskCheckbox === null ? null : toVerifiedSelector(diskCheckbox),
    diskExpandInputSelector: diskExpandInput === null ? null : toVerifiedSelector(diskExpandInput),
    systemDiskSizeGb,
    createButton:
      createButtonElement === null
        ? null
        : {
            text: clean(createButtonElement.innerText),
            disabled:
              createButtonElement.disabled === true ||
              createButtonElement.className.includes('is-disabled'),
            selector: toVerifiedSelector(createButtonElement),
          },
    notices,
  }
})()`
}

export function parseProCreateState(raw: unknown): ProCreateState {
  const parsed = ProCreateStateSchema.safeParse(raw)
  if (!parsed.success) {
    throw new ConsoleParseError(`容器实例Pro 创建页读取结构非法：${JSON.stringify(raw)}`)
  }
  return parsed.data
}

/** 读当前可见下拉选项（CUDA 下拉或我的镜像下拉）。 */
export function buildReadProDropdownOptionsScript(kind: 'cuda' | 'image'): string {
  return `${PRO_DROPDOWN_OPTIONS_MARKER}
// kind: ${kind}
(() => {
  const kind = ${jsString(kind)}
  const clean = (text) => (text === null || text === undefined ? '' : text.replace(/\\s+/g, ' ').trim())
  const isVisible = (element) => {
    if (element === null || element === undefined) return false
    const style = window.getComputedStyle(element)
    if (style.display === 'none' || style.visibility === 'hidden') return false
    const rect = element.getBoundingClientRect()
    return rect.width > 0 && rect.height > 0
  }
${buildVerifiedSelectorExpression()}
  const dropdowns = [...document.querySelectorAll('.el-select-dropdown')].filter(isVisible)
  const roots = kind === 'image'
    ? dropdowns.filter((dropdown) => dropdown.classList.contains('my-image-select'))
    : dropdowns
  const rows = []
  for (const root of roots) {
    for (const item of [...root.querySelectorAll(${jsString(PRO_CREATE_PAGE.dropdownItem)})].filter(isVisible)) {
      const nameElement = item.querySelector(${jsString(PRO_CREATE_PAGE.imageItemName)})
      const hintElement = item.querySelector(${jsString(PRO_CREATE_PAGE.imageItemHint)})
      const rawText = clean(item.innerText)
      const name = nameElement === null ? rawText : clean(nameElement.textContent)
      const hint = hintElement === null ? '' : clean(hintElement.textContent)
      rows.push({
        text: rawText,
        name,
        hint,
        selector: toVerifiedSelector(item),
      })
    }
  }
  return rows
})()`
}

const ProDropdownOptionSchema = z.object({
  text: z.string(),
  name: z.string(),
  hint: z.string(),
  selector: z.string().nullable(),
})
export type ProDropdownOption = z.infer<typeof ProDropdownOptionSchema>
const ProDropdownOptionsSchema = z.array(ProDropdownOptionSchema)

export function parseProDropdownOptions(raw: unknown): readonly ProDropdownOption[] {
  const parsed = ProDropdownOptionsSchema.safeParse(raw)
  if (!parsed.success) {
    throw new ConsoleParseError(`容器实例Pro 下拉选项读取结构非法：${JSON.stringify(raw)}`)
  }
  return parsed.data
}

/** 在 Pro 列表页定位「租用新实例」按钮。 */
export function buildLocateRentButtonScript(): string {
  return `${PRO_RENT_BUTTON_MARKER}
(() => {
  const clean = (text) => (text || '').replace(/\\s+/g, ' ').trim()
  const isVisible = (element) => {
    const rect = element.getBoundingClientRect()
    return rect.width > 0 && rect.height > 0
  }
${buildVerifiedSelectorExpression()}
  const target = [...document.querySelectorAll('button')]
    .filter(isVisible)
    .find((button) => clean(button.innerText) === ${jsString(PRO_CREATE_PAGE.rentButtonText)})
  return target === undefined ? null : toVerifiedSelector(target)
})()`
}

/** 读取实例行地区文字。 */
export function buildReadProInstanceRegionScript(instanceId: string): string {
  return `${PRO_REGION_READ_MARKER}
(() => {
  const clean = (text) => (text || '').replace(/\\s+/g, ' ').trim()
  const row = [...document.querySelectorAll(${jsString('.el-table__row')})].find((candidate) => {
    const cells = candidate.querySelectorAll('td')
    const identity = cells[0]
    return identity !== undefined && clean(identity.innerText).includes(${jsString(instanceId)})
  })
  if (row === undefined) return null
  const regionElement = row.querySelector(${jsString(INSTANCE_IDENTITY_CELL.regionText)})
  return regionElement === null ? '' : clean(regionElement.innerText)
})()`
}

/** 读页面可见提示/错误文本（创建提交失败时用）。 */
export function buildReadProNoticesScript(): string {
  return `${PRO_CREATE_NOTICES_MARKER}
(() => {
  const clean = (text) => (text || '').replace(/\\s+/g, ' ').trim()
  const isVisible = (element) => {
    const rect = element.getBoundingClientRect()
    return rect.width > 0 && rect.height > 0
  }
  return [...document.querySelectorAll(${jsString(PRO_CREATE_PAGE.notices)})]
    .filter(isVisible)
    .map((element) => clean(element.innerText))
    .filter((text) => text.length > 0)
})()`
}

function parseNoticeList(raw: unknown): readonly string[] {
  if (!Array.isArray(raw) || raw.some((item) => typeof item !== 'string')) {
    throw new ConsoleParseError(`容器实例Pro 提示文本读取结构非法：${JSON.stringify(raw)}`)
  }
  return raw as string[]
}

function findErrorNotice(notices: readonly string[]): string | undefined {
  return notices.find((text) =>
    PRO_CREATE_PAGE.errorNoticeMarkers.some((marker) => text.includes(marker)),
  )
}

export function chooseCheapestProCandidate(
  candidates: readonly ProGpuCandidate[],
): {
  readonly chosen: ProGpuCandidate
  readonly considered: readonly ProGpuCandidate[]
} {
  if (candidates.length === 0) {
    throw new ProCapacityUnavailableError(
      `容器实例Pro 在${PRO_REGION_WEST_DC3_LABEL}（${PRO_REGION_WEST_DC3}）当前没有可用 GPU 型号/规格。` +
        '未创建实例，不降级到其他地区或规格。',
    )
  }
  const sorted = [...candidates].sort(
    (a, b) =>
      a.priceYuanPerHour - b.priceYuanPerHour ||
      a.gpuModelLabel.localeCompare(b.gpuModelLabel) ||
      a.specName.localeCompare(b.specName),
  )
  return { chosen: sorted[0]!, considered: sorted }
}

/** 按调用方给出的型号顺序选择第一个有库存的候选；未给顺序时退回选最便宜。 */
export function chooseProGpuCandidate(
  candidates: readonly ProGpuCandidate[],
  preferredGpuModels?: readonly string[],
): {
  readonly chosen: ProGpuCandidate
  readonly considered: readonly ProGpuCandidate[]
} {
  const preference = (preferredGpuModels ?? []).map((name) => name.trim()).filter((name) => name.length > 0)
  if (preference.length === 0) return chooseCheapestProCandidate(candidates)
  if (candidates.length === 0) {
    throw new ProCapacityUnavailableError(
      `容器实例Pro 在${PRO_REGION_WEST_DC3_LABEL}（${PRO_REGION_WEST_DC3}）当前没有可用的指定 GPU 型号：` +
        `${preference.join('、')}。未创建实例，不降级到其他地区或规格。`,
    )
  }
  for (const name of preference) {
    const found = candidates.find((candidate) => candidate.gpuModelLabel === name)
    if (found !== undefined) return { chosen: found, considered: candidates }
  }
  throw new ProCapacityUnavailableError(
    `容器实例Pro 在${PRO_REGION_WEST_DC3_LABEL}（${PRO_REGION_WEST_DC3}）指定 GPU 型号均无可用库存：` +
      `${preference.join('、')}。未创建实例，不降级到其他地区或规格。`,
  )
}

function pickCheapestSpec(specs: readonly ProSpecState[]): ProSpecState | undefined {
  return [...specs]
    .filter((spec) => spec.priceYuan !== null)
    .sort((a, b) => (a.priceYuan ?? Infinity) - (b.priceYuan ?? Infinity))[0]
}

export interface ProActions {
  readonly port: ProInstancePort
  listInstances(options?: ListInstancesOptions): Promise<readonly ConsoleInstanceSnapshot[]>
  powerOn(instanceId: string, mode: PowerOnMode): Promise<PowerOnOutcome>
  powerOff(instanceId: string): Promise<void>
}

/**
 * 容器实例Pro 的网页自动化动作：创建页点击/表单/确认 + Pro 列表页开关机与状态读取。
 * 全部通过控制台网页 DOM 交互完成，不调用 AutoDL HTTP/内部接口。
 */
export function createProActions(context: ConsoleActionContext): ProActions {
  const channel = context.channel
  const clock: Clock = context.clock ?? systemClock
  const proListUrl = resolveConsoleListUrlForInstance(context.consoleUrl, 'pro-0')
  const listActionContext: ConsoleActionContext = { ...context, consoleUrl: proListUrl }
  const proInstances = createInstanceListActions(listActionContext)
  const proRuntimeContext: ConsoleRuntimeContext = {
    ...listActionContext,
    instances: proInstances,
  }
  const power = createPowerActions(proRuntimeContext)

  const uiPollOptions = (intervalMs = PRO_UI_POLL_MS) =>
    ({
      now: () => clock.now(),
      sleep: (milliseconds: number) => clock.sleep(milliseconds),
      intervalMs: Math.min(context.pollIntervalMs, intervalMs),
      ...(context.abortSignal === undefined ? {} : { signal: context.abortSignal }),
    }) as const

  const screenshot = async (name: string): Promise<void> => {
    await channel.screenshot(join(context.logDir, name))
  }

  const readCreateState = async (): Promise<ProCreateState> =>
    parseProCreateState(await channel.evaluate<unknown>(buildReadProCreateStateScript()))

  const waitForCreateState = async (
    description: string,
    predicate: (state: ProCreateState) => boolean,
  ): Promise<ProCreateState> => {
    const outcome = await pollUntil<ProCreateState>({
      description,
      timeoutMs: context.timeoutMs,
      ...uiPollOptions(),
      probe: async () => {
        await assertNoBlockingAlert(channel, description)
        const state = await readCreateState()
        return predicate(state) ? state : undefined
      },
    })
    if (outcome.status === 'timeout') {
      throw new ConsoleParseError(
        `${description} 超时（${String(context.timeoutMs)}ms），页面可能已改版或操作未生效。`,
      )
    }
    return outcome.value
  }

  const waitForStableCreateState = async (
    description: string,
    predicate: (state: ProCreateState) => boolean,
    signature: (state: ProCreateState) => string,
  ): Promise<ProCreateState> => {
    let previous = ''
    const outcome = await pollUntil<ProCreateState>({
      description,
      timeoutMs: context.timeoutMs,
      ...uiPollOptions(),
      probe: async () => {
        await assertNoBlockingAlert(channel, description)
        const state = await readCreateState()
        if (!predicate(state)) {
          previous = ''
          return undefined
        }
        const current = signature(state)
        if (previous.length > 0 && previous === current) return state
        previous = current
        return undefined
      },
    })
    if (outcome.status === 'timeout') {
      throw new ConsoleParseError(`${description} 超时（${String(context.timeoutMs)}ms）。`)
    }
    return outcome.value
  }

  const readDropdownOptions = async (
    kind: 'cuda' | 'image',
  ): Promise<readonly ProDropdownOption[]> =>
    parseProDropdownOptions(
      await channel.evaluate<unknown>(buildReadProDropdownOptionsScript(kind)),
    )

  const waitForDropdownOptions = async (
    kind: 'cuda' | 'image',
    description: string,
    timeoutMs = context.timeoutMs,
  ): Promise<readonly ProDropdownOption[]> => {
    const outcome = await pollUntil<readonly ProDropdownOption[]>({
      description,
      timeoutMs,
      ...uiPollOptions(),
      probe: async () => {
        const options = await readDropdownOptions(kind)
        return options.length > 0 ? options : undefined
      },
    })
    if (outcome.status === 'timeout') {
      throw new ConsoleParseError(`${description} 超时（${String(timeoutMs)}ms）：下拉选项为空。`)
    }
    return outcome.value
  }

  const requireSelector = (selector: string | null, label: string): string => {
    if (selector === null || selector.length === 0) {
      throw new ConsoleParseError(`创建页控件「${label}」没有可回验的点击选择器，页面结构可能已变。`)
    }
    return selector
  }

  const modelsSignature = (models: readonly ProGpuModelState[]): string =>
    JSON.stringify(models.map((model) => ({ value: model.value, name: model.name, idle: model.idle, total: model.total })))

  const specsSignature = (state: ProCreateState): string =>
    JSON.stringify({
      models: state.gpuModels.map((model) => ({ name: model.name, checked: model.checked })),
      specs: state.specs.map((spec) => ({
        name: spec.specName,
        price: spec.priceYuan,
        origin: spec.originPriceYuan,
        checked: spec.checked,
      })),
      fee: state.configFeeYuan,
    })

  const selectRegion = async (initial: ProCreateState, regionCode: string): Promise<ProCreateState> => {
    const target = initial.region.find(
      (option) => option.value === regionCode || option.text === PRO_REGION_WEST_DC3_LABEL,
    )
    if (target === undefined) {
      throw new ConsoleParseError(
        `创建页没有「${PRO_REGION_WEST_DC3_LABEL}」地区选项；实际选项：` +
          `${initial.region.map((option) => option.text).join('、') || '无'}。`,
      )
    }
    if (!target.checked) {
      const baseline = modelsSignature(initial.gpuModels)
      const startedAt = clock.now()
      await channel.click(requireSelector(target.selector, `${PRO_REGION_WEST_DC3_LABEL}地区`))
      let previous = ''
      const outcome = await pollUntil<ProCreateState>({
        description: `等待地区切换为「${PRO_REGION_WEST_DC3_LABEL}」且型号列表刷新`,
        timeoutMs: context.timeoutMs,
        ...uiPollOptions(),
        probe: async () => {
          await assertNoBlockingAlert(channel, '选择地区')
          const state = await readCreateState()
          const selected = state.region.find((option) => option.value === regionCode)
          if (selected?.checked !== true || state.gpuModels.length === 0) {
            previous = ''
            return undefined
          }
          const signature = modelsSignature(state.gpuModels)
          if (signature === baseline && clock.now() - startedAt < PRO_MODEL_REGION_REFRESH_GRACE_MS) {
            return undefined
          }
          if (previous !== signature) {
            previous = signature
            return undefined
          }
          return state
        },
      })
      if (outcome.status === 'timeout') {
        throw new ConsoleParseError(
          `选择「${PRO_REGION_WEST_DC3_LABEL}」后 ${String(context.timeoutMs)}ms 内型号列表没有刷新完成。`,
        )
      }
      return outcome.value
    }
    return await waitForStableCreateState(
      `确认地区为「${PRO_REGION_WEST_DC3_LABEL}」`,
      (state) => state.region.find((option) => option.value === regionCode)?.checked === true,
      (state) => modelsSignature(state.gpuModels),
    )
  }

  const ensureRadioChecked = async (
    state: ProCreateState,
    description: string,
    find: (state: ProCreateState) => ProRadioOption | undefined,
    expectedText: string,
  ): Promise<ProCreateState> => {
    const target = find(state)
    if (target === undefined) {
      throw new ConsoleParseError(`创建页没有「${expectedText}」选项。`)
    }
    if (target.checked) return state
    await channel.click(requireSelector(target.selector, expectedText))
    return await waitForCreateState(`等待「${expectedText}」被选中`, (current) => {
      const option = find(current)
      return option?.checked === true
    })
  }

  const createProInstance = async (
    request: ProInstanceCreateRequest,
  ): Promise<ProInstanceCreateResult> => {
    const regionCode = normalizeProRegion(request.region)
    const requestedDiskSizeGb = normalizeProSystemDiskSize(request.systemDiskSizeGb)
    const requestedExpandGb = requestedDiskSizeGb - PRO_SYSTEM_DISK_BASE_GB
    const cudaTarget = formatProCudaVersion(request.machineCudaV)
    const imageUuid = request.imageUuid?.trim() ?? ''
    const imageNameInput = request.imageName?.trim() ?? ''
    if (imageUuid.length === 0 && imageNameInput.length === 0) {
      throw new ConfigError('imageUuid 与 imageName 至少提供一个。')
    }
    const imageName =
      imageNameInput.length > 0
        ? imageNameInput
        : await resolvePrivateImageNameByUuid(proRuntimeContext, imageUuid)

    await channel.goto(proListUrl)
    await assertNoBlockingAlert(channel, '打开容器实例Pro 列表页')
    // 先刷新列表快照，再定位并点击「租用新实例」，避免刷新重渲染后使用过期选择器。
    const before = await proInstances.listInstances({ refresh: true })
    const beforeIds = new Set(before.map((instance) => instance.instanceId))
    await screenshot('pro-web-01-list-before-create.png')
    const rentOutcome = await pollUntil<string>({
      description: '定位 Pro 列表页「租用新实例」按钮',
      timeoutMs: context.timeoutMs,
      ...uiPollOptions(),
      probe: async () => {
        const raw = await channel.evaluate<unknown>(buildLocateRentButtonScript())
        return parseLocatedSelector(raw)
      },
    })
    if (rentOutcome.status === 'timeout') {
      throw new ConsoleParseError('容器实例Pro 列表页找不到「租用新实例」按钮，页面可能未登录或改版。')
    }
    await channel.click(rentOutcome.value)
    const navOutcome = await pollUntil<true>({
      description: '等待进入容器实例Pro 创建页',
      timeoutMs: context.timeoutMs,
      ...uiPollOptions(),
      probe: async () => {
        await assertNoBlockingAlert(channel, '进入创建页')
        const url = await channel.currentUrl()
        return url.includes('/create/pro') ? true : undefined
      },
    })
    if (navOutcome.status === 'timeout') {
      throw new ConsoleParseError(
        `点击「${PRO_CREATE_PAGE.rentButtonText}」后 ${String(context.timeoutMs)}ms 内没有进入 ${CONSOLE_PRO_CREATE_URL}。`,
      )
    }

    let state = await waitForCreateState(
      '等待容器实例Pro 创建页表单就绪',
      (current) =>
        current.region.length > 0 &&
        current.gpuModels.length > 0 &&
        current.createButton !== null,
    )
    state = await ensureRadioChecked(
      state,
      '计费方式按量计费',
      (current) =>
        current.billing.find(
          (option) => option.value === 'payg' || option.text === PRO_CREATE_PAGE.billingPaygText,
        ),
      PRO_CREATE_PAGE.billingPaygText,
    )
    state = await selectRegion(state, regionCode)
    const selectedRegion = state.region.find((option) => option.value === regionCode)
    if (selectedRegion?.checked !== true) {
      throw new ProRegionMismatchError(
        `创建页没有成功选中${PRO_REGION_WEST_DC3_LABEL}（${regionCode}），已停止创建，未提交。`,
      )
    }
    await screenshot('pro-web-02-region-selected.png')

    const availableModels = state.gpuModels.filter((model) => model.idle > 0)
    if (availableModels.length === 0) {
      throw new ProCapacityUnavailableError(
        `容器实例Pro 在${PRO_REGION_WEST_DC3_LABEL}当前没有可用 GPU 型号：` +
          `${state.gpuModels.map((model) => `${model.name}(${String(model.idle)}/${String(model.total)})`).join('、')}。` +
          '未创建实例，不降级到其他地区或规格。',
      )
    }
    const preference = (request.preferredGpuModels ?? [])
      .map((name) => name.trim())
      .filter((name) => name.length > 0)
    let modelsToEvaluate: readonly ProGpuModelState[] = availableModels
    if (preference.length > 0) {
      const matched: ProGpuModelState[] = []
      for (const name of preference) {
        const model = state.gpuModels.find((candidate) => candidate.name === name)
        if (model !== undefined && model.idle > 0) matched.push(model)
      }
      if (matched.length === 0) {
        throw new ProCapacityUnavailableError(
          `容器实例Pro 在${PRO_REGION_WEST_DC3_LABEL}（${PRO_REGION_WEST_DC3}）指定 GPU 型号均无可用库存：` +
            `${preference.join('、')}；页面库存：` +
            `${state.gpuModels.map((model) => `${model.name}(${String(model.idle)}/${String(model.total)})`).join('、')}。` +
            '未创建实例，不降级到其他地区或规格。',
        )
      }
      modelsToEvaluate = matched
    }

    const candidates: ProGpuCandidate[] = []
    for (const model of modelsToEvaluate) {
      const selectedModel = state.gpuModels.find((candidate) => candidate.name === model.name)
      if (selectedModel?.checked !== true) {
        await channel.click(requireSelector(model.selector, `GPU型号「${model.name}」`))
      }
      state = await waitForStableCreateState(
        `等待 GPU 型号「${model.name}」的规格与价格刷新`,
        (current) =>
          current.gpuModels.some((item) => item.name === model.name && item.checked) &&
          current.specs.length > 0 &&
          current.configFeeYuan !== null,
        specsSignature,
      )
      const spec = pickCheapestSpec(state.specs)
      if (spec === undefined || spec.priceYuan === null) {
        throw new ConsoleParseError(
          `GPU 型号「${model.name}」在创建页上没有可读的价格。`,
        )
      }
      const candidate: ProGpuCandidate = {
        gpuType: model.value,
        gpuModelLabel: model.name,
        specName: spec.specName,
        vcpuRange: spec.vcpuRange,
        memoryRange: spec.memoryRange,
        idle: model.idle,
        total: model.total,
        priceYuanPerHour: spec.priceYuan,
        normalPriceYuanPerHour: spec.originPriceYuan,
      }
      candidates.push(candidate)
    }
    const selection = chooseProGpuCandidate(candidates, preference)
    const chosen = selection.chosen
    const chosenModel = state.gpuModels.find((model) => model.name === chosen.gpuModelLabel)
    if (chosenModel === undefined) {
      throw new ConsoleParseError(`创建页上找不到已选最便宜型号「${chosen.gpuModelLabel}」。`)
    }
    if (!chosenModel.checked) {
      await channel.click(requireSelector(chosenModel.selector, `GPU型号「${chosen.gpuModelLabel}」`))
    }
    state = await waitForStableCreateState(
      `确认选择最便宜型号「${chosen.gpuModelLabel}」`,
      (current) =>
        current.gpuModels.some((item) => item.name === chosen.gpuModelLabel && item.checked) &&
        current.specs.length > 0 &&
        current.configFeeYuan !== null,
      specsSignature,
    )
    const chosenSpec = state.specs.find(
      (spec) => spec.specName === chosen.specName && spec.priceYuan === chosen.priceYuanPerHour,
    )
    if (chosenSpec === undefined) {
      throw new ConsoleParseError(
        `创建页上找不到最便宜规格「${chosen.specName}」（￥${String(chosen.priceYuanPerHour)}/时）。`,
      )
    }
    if (!chosenSpec.checked) {
      await channel.click(requireSelector(chosenSpec.selector, `规格「${chosen.specName}」`))
    }
    state = await waitForStableCreateState(
      `确认最便宜规格「${chosen.specName}」`,
      (current) =>
        current.specs.some(
          (spec) =>
            spec.specName === chosen.specName &&
            spec.priceYuan === chosen.priceYuanPerHour &&
            spec.checked,
        ) &&
        current.gpuModels.some((model) => model.name === chosen.gpuModelLabel && model.checked),
      specsSignature,
    )

    state = await ensureRadioChecked(
      state,
      'GPU数量选择 1',
      (current) =>
        current.gpuCount.find((option) => option.value === '1' || option.text === '1'),
      '1',
    )
    if (!state.hasBaseDisk30Gb) {
      throw new HumanRequiredError('创建页系统盘未显示「基础容量 30 GB」，已停止创建，请人工核对页面。')
    }
    if (requestedExpandGb > 0) {
      if (!state.diskExpandChecked || state.diskExpandAmountGb !== requestedExpandGb) {
        if (!state.diskExpandChecked) {
          const checkboxSelector = requireSelector(state.diskExpandCheckboxSelector, '系统盘扩容复选框')
          await channel.click(checkboxSelector)
          state = await waitForCreateState(
            '等待系统盘扩容容量输入框出现',
            (current) => current.diskExpandChecked && current.diskExpandInputSelector !== null,
          )
        }
        const expandInputSelector = requireSelector(
          state.diskExpandInputSelector,
          '系统盘扩容容量输入框',
        )
        await channel.type(expandInputSelector, String(requestedExpandGb))
        await channel.evaluate<boolean>(
          "(() => { const element = document.activeElement; if (element !== null && typeof element.blur === 'function') { element.blur(); } return true })()",
        )
        state = await waitForCreateState(
          `等待系统盘扩容容量回读为 ${String(requestedExpandGb)} GB`,
          (current) =>
            current.diskExpandChecked && current.diskExpandAmountGb === requestedExpandGb,
        )
      }
    } else if (state.diskExpandChecked) {
      throw new ConsoleParseError(
        '创建页系统盘意外处于扩容状态，请求为 30 GB 基础容量，已停止提交。',
      )
    }
    await screenshot('pro-web-03-cheapest-gpu.png')

    if (cudaTarget !== undefined && state.cudaValue !== cudaTarget) {
      const cudaSelector = requireSelector(state.cudaSelector, 'GPU驱动 CUDA 版本')
      await channel.click(cudaSelector)
      const options = await waitForDropdownOptions('cuda', `等待 CUDA 版本下拉选项`)
      const cudaOption = options.find((option) => option.text.trim() === cudaTarget)
      if (cudaOption === undefined) {
        throw new HumanRequiredError(
          `创建页 GPU驱动下拉没有 CUDA 大于等于「${cudaTarget}」；可选：` +
            `${options.map((option) => option.text).join('、')}。`,
        )
      }
      await channel.click(requireSelector(cudaOption.selector, `CUDA 版本「${cudaTarget}」`))
      state = await waitForCreateState(
        `等待 CUDA 版本切换为「${cudaTarget}」`,
        (current) => current.cudaValue === cudaTarget,
      )
    }
    await screenshot('pro-web-04-cuda-selected.png')

    const customTab = state.imageTabs.find((tab) => tab.value === PRO_CREATE_PAGE.imageCustomTabValue)
    if (customTab === undefined) {
      throw new ConsoleParseError('创建页镜像区域没有「我的镜像」选项。')
    }
    if (!customTab.checked) {
      await channel.click(requireSelector(customTab.selector, '我的镜像'))
      state = await waitForCreateState(
        '等待切换到「我的镜像」',
        (current) =>
          current.imageTabs.find((tab) => tab.value === PRO_CREATE_PAGE.imageCustomTabValue)?.checked ===
            true && current.imageSelectSelector !== null,
      )
    }
    const imageSelectSelector = requireSelector(state.imageSelectSelector, '私有镜像下拉')
    await channel.click(imageSelectSelector)
    let imageOptions: readonly ProDropdownOption[]
    try {
      imageOptions = await waitForDropdownOptions('image', '等待「我的镜像」下拉选项', 8_000)
    } catch {
      // 首个点击可能只关闭了上一个弹层或落在失焦上：再点一次 .el-select 外层触发器。
      await channel.click(PRO_CREATE_PAGE.imageSelect)
      imageOptions = await waitForDropdownOptions('image', '等待「我的镜像」下拉选项', 20_000)
    }
    if (!imageOptions.some((option) => option.name.trim() === imageName)) {
      throw new HumanRequiredError(
        `「我的镜像」下拉里没有镜像「${imageName}」；页面可选：` +
          `${imageOptions.map((option) => option.name).join('、') || '无'}。请确认镜像已保存完成。`,
      )
    }
    const imageOption = imageOptions.find((option) => option.name.trim() === imageName)!
    await channel.click(requireSelector(imageOption.selector, `私有镜像「${imageName}」`))
    state = await waitForCreateState(
      `等待选中私有镜像「${imageName}」`,
      (current) =>
        current.imageName === imageName &&
        current.imageTabs.find((tab) => tab.value === PRO_CREATE_PAGE.imageCustomTabValue)?.checked ===
          true,
    )
    await screenshot('pro-web-05-private-image.png')

    if (state.gpuModels.find((model) => model.name === chosen.gpuModelLabel)?.checked !== true) {
      throw new ConsoleParseError(`提交前复核失败：最便宜型号「${chosen.gpuModelLabel}」未保持选中。`)
    }
    const selectedRegionOption = state.region.find((option) => option.value === regionCode)
    if (
      selectedRegionOption?.checked !== true ||
      !selectedRegionOption.text.includes(PRO_REGION_WEST_DC3_LABEL)
    ) {
      throw new ProRegionMismatchError('提交前复核失败：创建页地区不是西北B区，未提交创建。')
    }
    if (state.imageName !== imageName) {
      throw new ConsoleParseError(`提交前复核失败：镜像名称为「${state.imageName}」，不是「${imageName}」。`)
    }
    if (
      state.diskExpandChecked !== (requestedExpandGb > 0) ||
      (requestedExpandGb > 0 && state.diskExpandAmountGb !== requestedExpandGb) ||
      state.systemDiskSizeGb !== requestedDiskSizeGb
    ) {
      throw new ConsoleParseError(
        `提交前复核失败：系统盘为 ${String(state.systemDiskSizeGb)} GB（扩容勾选=${String(state.diskExpandChecked)}，扩容容量=${String(state.diskExpandAmountGb)} GB），` +
          `期望 ${String(requestedDiskSizeGb)} GB。`,
      )
    }
    const createButton = state.createButton
    if (createButton === null) {
      throw new ConsoleParseError('创建页找不到「创建并开机」按钮。')
    }
    if (createButton.disabled) {
      throw new HumanRequiredError('「创建并开机」按钮不可用，请人工核对创建页配置。')
    }
    await screenshot('pro-web-06-form-before-create.png')
    await channel.click(requireSelector(createButton.selector, '创建并开机'))
    await screenshot('pro-web-07-after-create-click.png')

    const navigated = await pollUntil<true>({
      description: '等待提交后回到容器实例Pro 列表页',
      timeoutMs: PRO_CREATE_NAVIGATION_TIMEOUT_MS,
      ...uiPollOptions(),
      probe: async () => {
        await assertNoBlockingAlert(channel, '提交创建后等待列表页')
        const notices = parseNoticeList(await channel.evaluate<unknown>(buildReadProNoticesScript()))
        const error = findErrorNotice(notices)
        if (error !== undefined) {
          throw new ProCreateFailedError(`点击「${PRO_CREATE_PAGE.createButtonText}」后控制台提示：${error}。`)
        }
        const url = await channel.currentUrl()
        return url.includes('/console/instance/pro/list') ? true : undefined
      },
    })
    if (navigated.status === 'timeout') {
      const notices = parseNoticeList(await channel.evaluate<unknown>(buildReadProNoticesScript()))
      const error = findErrorNotice(notices)
      if (error !== undefined) {
        throw new ProCreateFailedError(`点击「${PRO_CREATE_PAGE.createButtonText}」后控制台提示：${error}。`)
      }
      await channel.goto(proListUrl)
    }

    const appeared = await pollUntil<ConsoleInstanceSnapshot>({
      description: `等待新建的容器实例Pro 出现在列表`,
      timeoutMs: PRO_CREATE_APPEAR_TIMEOUT_MS,
      now: () => clock.now(),
      sleep: (milliseconds: number) => clock.sleep(milliseconds),
      intervalMs: Math.min(context.pollIntervalMs, 5_000),
      ...(context.abortSignal === undefined ? {} : { signal: context.abortSignal }),
      probe: async () => {
        await assertNoBlockingAlert(channel, '等待新建 Pro 实例出现在列表')
        const snapshots = await proInstances.listInstances({ refresh: true })
        const created = snapshots.filter((snapshot) => !beforeIds.has(snapshot.instanceId))
        if (created.length === 1) return created[0]
        if (created.length > 1) {
          throw new HumanRequiredError(
            `提交创建后列表出现多台新实例（${created.map((item) => item.instanceId).join('、')}），` +
              '无法确定本次创建的是哪一台，已停止自动操作，请人工核对。',
          )
        }
        const notices = parseNoticeList(await channel.evaluate<unknown>(buildReadProNoticesScript()))
        const error = findErrorNotice(notices)
        if (error !== undefined) {
          throw new ProCreateFailedError(`创建后控制台提示失败：${error}。`)
        }
        return undefined
      },
    })
    if (appeared.status === 'timeout') {
      throw new ProCreateFailedError(
        `点击「${PRO_CREATE_PAGE.createButtonText}」后 ${String(PRO_CREATE_APPEAR_TIMEOUT_MS)}ms 内` +
          '列表里没有出现新实例。请到控制台核对，避免重复创建。',
      )
    }
    const created = appeared.value
    await screenshot('pro-web-08-created-in-list.png')

    const regionRaw = await channel.evaluate<unknown>(buildReadProInstanceRegionScript(created.instanceId))
    if (typeof regionRaw !== 'string') {
      throw new ConsoleParseError(`读取新实例 ${created.instanceId} 的地区失败：${JSON.stringify(regionRaw)}`)
    }
    if (!regionRaw.includes(PRO_REGION_WEST_DC3_LABEL)) {
      throw new ProRegionMismatchError(
        `实例 ${created.instanceId} 创建后页面地区是「${regionRaw || '未显示'}」，` +
          `不是要求的${PRO_REGION_WEST_DC3_LABEL}。实例已创建，未销毁，请人工核对。`,
      )
    }

    let finalSnapshot = created
    const requestedName = (request.instanceName ?? '').trim()
    if (requestedName.length > 0 && created.name !== requestedName) {
      await renameProInstance(channel, proInstances, clock, context, created.instanceId, requestedName)
      const refreshed = await proInstances.listInstances({ refresh: true })
      const found = refreshed.find((snapshot) => snapshot.instanceId === created.instanceId)
      if (found === undefined) {
        throw new InstanceNotFoundError(created.instanceId)
      }
      finalSnapshot = found
      await screenshot('pro-web-06-renamed.png')
    }

    const startMode =
      finalSnapshot.noGpuMode === true
        ? 'non_gpu'
        : finalSnapshot.noGpuMode === false
          ? 'gpu'
          : null
    return {
      instanceId: finalSnapshot.instanceId,
      instanceName: finalSnapshot.name,
      regionSign: regionCode,
      regionName: regionRaw,
      gpuType: chosen.gpuType,
      gpuModelLabel: chosen.gpuModelLabel,
      specName: chosen.specName,
      vcpuRange: chosen.vcpuRange,
      memoryRange: chosen.memoryRange,
      priceYuanPerHour: chosen.priceYuanPerHour,
      normalPriceYuanPerHour: chosen.normalPriceYuanPerHour,
      systemDiskSizeGb: requestedDiskSizeGb,
      dailyFeeYuan: state.dailyFeeYuan,
      imageName,
      imageUuid: imageUuid.length > 0 ? imageUuid : null,
      cudaVersion: state.cudaValue,
      status: finalSnapshot.status,
      statusRaw: finalSnapshot.statusRaw,
      noGpuMode: finalSnapshot.noGpuMode,
      startMode,
      createdAt: null,
      consideredCandidates: selection.considered,
    }
  }

  return {
    port: { createProInstance },
    listInstances: async (options) => await proInstances.listInstances(options),
    powerOn: async (instanceId, mode) => await power.powerOn(instanceId, mode),
    powerOff: async (instanceId) => await power.powerOff(instanceId),
  }
}

async function renameProInstance(
  channel: ConsoleActionContext['channel'],
  proInstances: ReturnType<typeof createInstanceListActions>,
  clock: Clock,
  context: ConsoleActionContext,
  instanceId: string,
  name: string,
): Promise<void> {
  const pollOptions = {
    now: () => clock.now(),
    sleep: (milliseconds: number) => clock.sleep(milliseconds),
    intervalMs: Math.min(context.pollIntervalMs, PRO_UI_POLL_MS),
    ...(context.abortSignal === undefined ? {} : { signal: context.abortSignal }),
  } as const
  const rowOutcome = await pollUntil<string>({
    description: `定位新实例 ${instanceId} 的列表行`,
    timeoutMs: context.timeoutMs,
    ...pollOptions,
    probe: async () =>
      parseLocatedSelector(await channel.evaluate<unknown>(buildLocateRowScript(instanceId))),
  })
  if (rowOutcome.status === 'timeout') {
    throw new ConsoleParseError(`实例 ${instanceId} 出现在列表后无法定位其行，无法设置名称。`)
  }
  const rowSelector = rowOutcome.value
  const buttonRaw = await channel.evaluate<unknown>(
    buildLocateButtonScript(rowSelector, INSTANCE_IDENTITY_CELL.renameButtonText),
  )
  const renameButton = parseLocatedSelector(buttonRaw)
  if (renameButton === undefined) {
    throw new ConsoleParseError(`实例 ${instanceId} 行内找不到「${INSTANCE_IDENTITY_CELL.renameButtonText}」按钮。`)
  }
  await channel.click(renameButton)
  const inputSelector = `${rowSelector} ${INSTANCE_IDENTITY_CELL.renameInput}`
  const inputOutcome = await pollUntil<true>({
    description: '等待实例改名输入框出现',
    timeoutMs: context.timeoutMs,
    ...pollOptions,
    probe: async () => {
      const value = parseRenameInputValue(
        await channel.evaluate<unknown>(buildReadRenameInputValueScript(inputSelector)),
      )
      return value === undefined ? undefined : true
    },
  })
  if (inputOutcome.status === 'timeout') {
    throw new ConsoleParseError(`点「设置名称」后 ${String(context.timeoutMs)}ms 内没有出现改名输入框。`)
  }
  await channel.type(inputSelector, name)
  const written = parseRenameInputValue(
    await channel.evaluate<unknown>(buildReadRenameInputValueScript(inputSelector)),
  )
  if (written !== name) {
    throw new ConsoleParseError(
      `改名输入框读回「${String(written)}」，与目标名称「${name}」不一致；未提交改名，请人工核对。`,
    )
  }
  const blurred = await channel.evaluate<unknown>(buildRenameBlurScript(inputSelector))
  if (blurred !== true) {
    throw new ConsoleParseError(`实例 ${instanceId} 改名输入框失焦失败，改名可能没有提交。`)
  }
  const renamed = await pollUntil<true>({
    description: `等待实例 ${instanceId} 名称变为「${name}」`,
    timeoutMs: context.timeoutMs,
    ...pollOptions,
    probe: async () => {
      const snapshots = await proInstances.listInstances({ refresh: true })
      return snapshots.find((snapshot) => snapshot.instanceId === instanceId)?.name === name
        ? true
        : undefined
    },
  })
  if (renamed.status === 'timeout') {
    throw new ConsoleParseError(`实例 ${instanceId} 名称在超时内没有变成「${name}」。`)
  }
}
