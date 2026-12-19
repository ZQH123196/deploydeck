import { z } from 'zod'
import {
  normalizePrivateImageStatus,
  type PrivateImageSnapshot,
} from '../domain/image.js'
import {
  ConfigError,
  ConsoleParseError,
  HumanRequiredError,
  ImageNameExistsError,
  ImageNotFoundError,
  ImageSaveFailedError,
  ImageSaveTimeoutError,
  InstanceNotFoundError,
} from '../errors.js'
import { systemClock, type Clock } from '../util/clock.js'
import { pollUntil } from '../util/poll.js'
import { parseBeijingDateTimeText } from '../util/time.js'
import { buildVerifiedSelectorExpression } from './locate.js'
import { assertNoBlockingAlert } from './platform-alert.js'
import {
  buildLocateButtonScript,
  buildLocateRowScript,
  parseLocatedSelector,
} from './power.js'
import { createInstanceListActions } from './instance-list.js'
import type {
  ConsoleChannel,
  ConsoleRuntimeContext,
  ImagePort,
  SaveImageRequest,
} from './ports.js'
import {
  buildLocateVisibleMenuItemScript,
  parseVisibleMenuItemProbe,
} from './release.js'
import {
  CONSOLE_BUTTON_TAG,
  CONSOLE_PRIVATE_IMAGE_URL,
  DIALOG,
  DROPDOWN_ITEM_TEXT,
  INSTANCE_BUTTON_TEXT,
  INSTANCE_LIST,
  resolveConsoleListUrlForInstance,
} from './selectors.js'

/**
 * 私有镜像能力（纯控制台网页交互）。
 *
 * 镜像列表/详情/等待从「我的镜像」页面 `/console/image` 的表格 DOM 读取；
 * 保存镜像在实例列表行「更多」→「保存镜像」对话框里填写名称并点「确定」。
 * 本文件不调用 AutoDL 的任何 HTTP 接口，也不在页内用 localStorage token 发请求。
 */

/** 镜像名称最大长度（控制台规则：最多 32 个字符）。 */
export const IMAGE_NAME_MAX_LENGTH = 32

/** 等保存请求在镜像列表出现的最长时间。 */
export const IMAGE_SAVE_APPEAR_TIMEOUT_MS = 60_000

/** 轮询镜像列表的等待间隔。 */
const IMAGE_WAIT_POLL_INTERVAL_MS = 5_000

/** 页内读取/对话框等待的短轮询间隔。 */
const IMAGE_UI_POLL_MS = 300

/** 默认等待镜像完成的上限（10 分钟）。 */
export const DEFAULT_IMAGE_WAIT_TIMEOUT_MS = 10 * 60_000

/** 镜像页读取脚本标记（单测按此分派假通道）。 */
export const PRIVATE_IMAGE_PAGE_MARKER = '/* deploydeck-image-page */'

/** 保存镜像对话框读取脚本标记。 */
export const SAVE_IMAGE_DIALOG_MARKER = '/* deploydeck-save-image-dialog */'

export interface PrivateImagePageRawRow {
  readonly cellCount: number
  readonly imageUuid: string
  readonly name: string
  readonly sizeText: string
  readonly statusText: string
  readonly shareText: string
  readonly sourceText: string
  readonly regionText: string
  readonly baseImageText: string
  readonly createdAtText: string
}

export interface PrivateImagePageSnapshot {
  readonly ready: boolean
  readonly rows: readonly PrivateImagePageRawRow[]
  readonly nextSelector: string | null
}

const PrivateImagePageRawRowSchema = z.object({
  cellCount: z.number().int().positive(),
  imageUuid: z.string(),
  name: z.string(),
  sizeText: z.string(),
  statusText: z.string(),
  shareText: z.string(),
  sourceText: z.string(),
  regionText: z.string(),
  baseImageText: z.string(),
  createdAtText: z.string(),
})

const PrivateImagePageSchema = z.object({
  ready: z.boolean(),
  rows: z.array(PrivateImagePageRawRowSchema),
  nextSelector: z.string().nullable(),
})

/** 读「我的镜像」页可见表格。只做 DOM 取值，不做业务判断。 */
export function buildReadPrivateImagePageScript(): string {
  const tableSelector = INSTANCE_LIST.table
  const rowSelector = INSTANCE_LIST.row
  const cellSelector = INSTANCE_LIST.cell
  const emptyBlockSelector = INSTANCE_LIST.emptyBlock
  const loadingMaskSelector = INSTANCE_LIST.loadingMask
  const loadingBoxSelector = INSTANCE_LIST.loadingBox
  const tableBoxSelector = INSTANCE_LIST.tableBox
  return `${PRIVATE_IMAGE_PAGE_MARKER}
(() => {
  const clean = (text) => (text === null || text === undefined ? '' : text.replace(/\\s+/g, ' ').trim())
  const isVisible = (element) => {
    if (element === null || element === undefined) return false
    const style = window.getComputedStyle(element)
    if (style.display === 'none' || style.visibility === 'hidden') return false
    const rect = element.getBoundingClientRect()
    return rect.width > 0 && rect.height > 0
  }
${buildVerifiedSelectorExpression()}
  const table = [...document.querySelectorAll(${JSON.stringify(tableSelector)})].find(isVisible) ?? null
  if (table === null) return { ready: false, rows: [], nextSelector: null }
  const hasVisibleLoadingMask = [...document.querySelectorAll(${JSON.stringify(loadingMaskSelector)})].some(isVisible)
  const hasLoadingClass =
    table.classList.contains('is-loading') ||
    [...document.querySelectorAll(
      ${JSON.stringify(loadingBoxSelector)} + '.is-loading, ' +
      ${JSON.stringify(tableBoxSelector)} + '.is-loading, ' +
      ${JSON.stringify(tableSelector)} + '.is-loading'
    )].some(isVisible)
  if (hasVisibleLoadingMask || hasLoadingClass) {
    return { ready: false, rows: [], nextSelector: null }
  }
  const rowElements = [...table.querySelectorAll(${JSON.stringify(rowSelector)})].filter(isVisible)
  const emptyBlock = [...table.querySelectorAll(${JSON.stringify(emptyBlockSelector)})].find(isVisible) ?? null
  if (rowElements.length === 0 && emptyBlock === null) {
    return { ready: false, rows: [], nextSelector: null }
  }
  const rows = rowElements.map((row) => {
    const cells = [...row.querySelectorAll(${JSON.stringify(cellSelector)})].map((cell) => clean(cell.innerText))
    return {
      cellCount: cells.length,
      imageUuid: (cells[0] ?? '').trim(),
      name: (cells[1] ?? '').trim(),
      sizeText: (cells[2] ?? '').trim(),
      statusText: (cells[3] ?? '').trim(),
      shareText: (cells[4] ?? '').trim(),
      sourceText: (cells[5] ?? '').trim(),
      regionText: (cells[6] ?? '').trim(),
      baseImageText: (cells[7] ?? '').trim(),
      createdAtText: (cells[8] ?? '').trim(),
    }
  })
  const nextButton = [...document.querySelectorAll('.el-pagination button.btn-next')].find(
    (button) => isVisible(button) && !button.disabled && button.getAttribute('aria-disabled') !== 'true',
  )
  return {
    ready: true,
    rows,
    nextSelector: nextButton === undefined ? null : toVerifiedSelector(nextButton),
  }
})()`
}

export function parsePrivateImagePage(raw: unknown): PrivateImagePageSnapshot {
  const parsed = PrivateImagePageSchema.safeParse(raw)
  if (!parsed.success) {
    throw new ConsoleParseError(`私有镜像页面读取结构非法：${JSON.stringify(raw)}`)
  }
  for (const row of parsed.data.rows) {
    if (row.cellCount !== 10) {
      throw new ConsoleParseError(
        `私有镜像页面行结构非法：预期 10 列，实际 ${String(row.cellCount)} 列。`,
      )
    }
    if (row.imageUuid.length === 0 || row.name.length === 0) {
      throw new ConsoleParseError(
        `私有镜像页面行缺少 UUID 或名称：${JSON.stringify(row)}`,
      )
    }
  }
  return parsed.data
}

function parseSizeTextToBytes(text: string): number | null {
  const match = /^\s*([\d.]+)\s*(B|KB|MB|GB|TB)\s*$/i.exec(text)
  if (match === null) return null
  const value = Number(match[1])
  if (!Number.isFinite(value) || value < 0) return null
  const unit = (match[2] ?? '').toUpperCase()
  const multiplier =
    unit === 'TB'
      ? 1024 ** 4
      : unit === 'GB'
        ? 1024 ** 3
        : unit === 'MB'
          ? 1024 ** 2
          : unit === 'KB'
            ? 1024
            : 1
  return Math.round(value * multiplier)
}

function mapRegionLabelToDataCenter(label: string): string[] {
  const text = label.trim()
  if (text.length === 0) return []
  if (text === '西北B区') return ['westDC3']
  if (text === '北京B区') return ['beijingDC2']
  return [text]
}

export function privateImageRawRowToSnapshot(row: PrivateImagePageRawRow): PrivateImageSnapshot {
  let createdAt: string | null = null
  if (row.createdAtText.length > 0) {
    try {
      createdAt = parseBeijingDateTimeText(row.createdAtText)
    } catch {
      createdAt = null
    }
  }
  return {
    imageUuid: row.imageUuid,
    name: row.name,
    status: normalizePrivateImageStatus(row.statusText, null),
    statusRaw: row.statusText,
    sizeBytes: parseSizeTextToBytes(row.sizeText),
    createdAt,
    sourceInstanceId: null,
    sourceDataCenters: mapRegionLabelToDataCenter(row.regionText),
    baseImage: row.baseImageText.length > 0 ? row.baseImageText : null,
    progress: null,
    error: null,
  }
}

/** 读保存镜像对话框的可见状态。 */
export function buildReadSaveImageDialogScript(): string {
  return `${SAVE_IMAGE_DIALOG_MARKER}
(() => {
  const clean = (text) => (text === null || text === undefined ? '' : text.replace(/\\s+/g, ' ').trim())
  const isVisible = (element) => {
    if (element === null || element === undefined) return false
    const rect = element.getBoundingClientRect()
    return rect.width > 0 && rect.height > 0
  }
${buildVerifiedSelectorExpression()}
  const dialogs = [...document.querySelectorAll(${JSON.stringify(DIALOG.root)})].filter(isVisible)
  if (dialogs.length === 0) return { present: false }
  if (dialogs.length > 1) return { present: true, ambiguous: true, count: dialogs.length }
  const dialog = dialogs[0]
  const inputs = [...dialog.querySelectorAll('input.el-input__inner')].filter(isVisible)
  const input = inputs[0] ?? null
  const buttons = [...dialog.querySelectorAll(${JSON.stringify(CONSOLE_BUTTON_TAG)})].filter(isVisible)
  const confirm = buttons.find((button) => clean(button.innerText) === '确定') ?? null
  const errors = [
    ...dialog.querySelectorAll('.el-form-item__error'),
  ].filter(isVisible).map((element) => clean(element.innerText)).filter((text) => text.length > 0)
  const notices = [...document.querySelectorAll(${JSON.stringify('.el-message--error, .el-notification')})]
    .filter(isVisible)
    .map((element) => clean(element.innerText))
    .filter((text) => text.length > 0)
  const title = clean(dialog.querySelector('.el-dialog__title, .el-dialog__header')?.innerText ?? '')
  return {
    present: true,
    ambiguous: false,
    title,
    inputValue: input === null ? null : input.value,
    inputSelector: input === null ? null : toVerifiedSelector(input),
    confirmSelector: confirm === null ? null : toVerifiedSelector(confirm),
    errors: [...errors, ...notices],
  }
})()`
}

const SaveImageDialogSchema = z.union([
  z.object({ present: z.literal(false) }),
  z.object({
    present: z.literal(true),
    ambiguous: z.boolean(),
    count: z.number().int().positive().optional(),
    title: z.string().optional(),
    inputValue: z.string().nullable().optional(),
    inputSelector: z.string().nullable().optional(),
    confirmSelector: z.string().nullable().optional(),
    errors: z.array(z.string()).optional(),
  }),
])

export interface SaveImageDialogSnapshot {
  readonly present: boolean
  readonly ambiguous: boolean
  readonly title: string
  readonly inputValue: string | null
  readonly inputSelector: string | null
  readonly confirmSelector: string | null
  readonly errors: readonly string[]
}

export function parseSaveImageDialog(raw: unknown): SaveImageDialogSnapshot {
  const parsed = SaveImageDialogSchema.safeParse(raw)
  if (!parsed.success) {
    throw new ConsoleParseError(`保存镜像对话框读取结构非法：${JSON.stringify(raw)}`)
  }
  if (!parsed.data.present) {
    return {
      present: false,
      ambiguous: false,
      title: '',
      inputValue: null,
      inputSelector: null,
      confirmSelector: null,
      errors: [],
    }
  }
  return {
    present: true,
    ambiguous: parsed.data.ambiguous === true,
    title: parsed.data.title ?? '',
    inputValue: parsed.data.inputValue ?? null,
    inputSelector: parsed.data.inputSelector ?? null,
    confirmSelector: parsed.data.confirmSelector ?? null,
    errors: parsed.data.errors ?? [],
  }
}

function validateImageName(name: string): string {
  const trimmed = name.trim()
  if (trimmed.length === 0) {
    throw new ConfigError('镜像名称不能为空。')
  }
  if ([...trimmed].length > IMAGE_NAME_MAX_LENGTH) {
    throw new ConfigError(`镜像名称最多 ${String(IMAGE_NAME_MAX_LENGTH)} 个字符。`)
  }
  return trimmed
}

function uiPollOptions(context: ConsoleRuntimeContext, clock: Clock, intervalMs = IMAGE_UI_POLL_MS) {
  return {
    now: () => clock.now(),
    sleep: (milliseconds: number) => clock.sleep(milliseconds),
    intervalMs: Math.min(context.pollIntervalMs, intervalMs),
    ...(context.abortSignal === undefined ? {} : { signal: context.abortSignal }),
  } as const
}

async function readPrivateImagePage(
  context: ConsoleRuntimeContext,
  clock: Clock,
): Promise<PrivateImagePageSnapshot> {
  const outcome = await pollUntil<PrivateImagePageSnapshot>({
    description: '等待「我的镜像」页面表格就绪',
    timeoutMs: context.timeoutMs,
    ...uiPollOptions(context, clock),
    probe: async () => {
      const page = parsePrivateImagePage(
        await context.channel.evaluate<unknown>(buildReadPrivateImagePageScript()),
      )
      return page.ready ? page : undefined
    },
  })
  if (outcome.status === 'timeout') {
    throw new ConsoleParseError(
      `「我的镜像」页面在 ${String(context.timeoutMs)}ms 内没有就绪。`,
    )
  }
  return outcome.value
}

let imageRefreshSequence = 0

function privateImagePageUrl(context: ConsoleRuntimeContext): string {
  const base =
    context.consoleUrl === undefined
      ? CONSOLE_PRIVATE_IMAGE_URL
      : (() => {
          try {
            return new URL('/console/image', context.consoleUrl).toString()
          } catch {
            return CONSOLE_PRIVATE_IMAGE_URL
          }
        })()
  // 每次读取都做一次整页导航（不同 query 保证不会被 URL 相同判据跳过），
  // 让页面自己重新拉取镜像表格；不直接调用任何 AutoDL 接口。
  imageRefreshSequence += 1
  return `${base}?__deploydeck_refresh=${String(imageRefreshSequence)}`
}

async function listAllImagesFromPage(
  context: ConsoleRuntimeContext,
  clock: Clock,
): Promise<readonly PrivateImageSnapshot[]> {
  await context.channel.goto(privateImagePageUrl(context))
  const snapshots: PrivateImageSnapshot[] = []
  const seen = new Set<string>()
  let previousSignature = ''
  for (let page = 0; page < 100; page += 1) {
    const pageData = await readPrivateImagePage(context, clock)
    for (const row of pageData.rows) {
      if (seen.has(row.imageUuid)) continue
      seen.add(row.imageUuid)
      snapshots.push(privateImageRawRowToSnapshot(row))
    }
    if (pageData.nextSelector === null) break
    previousSignature = pageData.rows.map((row) => row.imageUuid).join('|')
    await context.channel.click(pageData.nextSelector)
    const changed = await pollUntil<true>({
      description: '等待「我的镜像」翻页完成',
      timeoutMs: context.timeoutMs,
      ...uiPollOptions(context, clock),
      probe: async () => {
        const next = parsePrivateImagePage(
          await context.channel.evaluate<unknown>(buildReadPrivateImagePageScript()),
        )
        if (!next.ready) return undefined
        const signature = next.rows.map((row) => row.imageUuid).join('|')
        return signature !== previousSignature ? true : undefined
      },
    })
    if (changed.status === 'timeout') {
      throw new ConsoleParseError('「我的镜像」点击下一页后表格在超时内没有更新。')
    }
  }
  return snapshots
}

/** 供 Pro 创建等动作按 UUID 查镜像名称：只读 `/console/image` 页面 DOM，不调任何接口。 */
export async function resolvePrivateImageNameByUuid(
  context: ConsoleRuntimeContext,
  imageUuid: string,
): Promise<string> {
  const clock = context.clock ?? systemClock
  const images = await listAllImagesFromPage(context, clock)
  const found = images.find((image) => image.imageUuid === imageUuid)
  if (found === undefined) {
    throw new ImageNotFoundError(imageUuid)
  }
  return found.name
}

function locateRowButtonHelpers(context: ConsoleRuntimeContext, clock: Clock) {
  const pollOptions = uiPollOptions(context, clock)
  const locateRow = async (instanceId: string): Promise<string> => {
    const outcome = await pollUntil<string>({
      description: `定位实例 ${instanceId} 所在的列表行`,
      timeoutMs: context.timeoutMs,
      ...pollOptions,
      probe: async () => {
        const raw = await context.channel.evaluate<unknown>(buildLocateRowScript(instanceId))
        return parseLocatedSelector(raw)
      },
    })
    if (outcome.status === 'timeout') {
      throw new ConsoleParseError(`控制台实例列表里找不到实例 ${instanceId} 所在的列表行。`)
    }
    return outcome.value
  }
  const locateButton = async (scopeSelector: string, buttonText: string): Promise<string> => {
    const outcome = await pollUntil<string>({
      description: `定位行内按钮「${buttonText}」`,
      timeoutMs: context.timeoutMs,
      ...pollOptions,
      probe: async () => {
        const raw = await context.channel.evaluate<unknown>(
          buildLocateButtonScript(scopeSelector, buttonText),
        )
        return parseLocatedSelector(raw)
      },
    })
    if (outcome.status === 'timeout') {
      throw new ConsoleParseError(
        `实例行 ${scopeSelector} 内找不到文字为「${buttonText}」的按钮。`,
      )
    }
    return outcome.value
  }
  return { locateRow, locateButton, pollOptions }
}

function readSaveImageDialog(
  context: ConsoleRuntimeContext,
): Promise<SaveImageDialogSnapshot> {
  return context.channel
    .evaluate<unknown>(buildReadSaveImageDialogScript())
    .then((raw) => parseSaveImageDialog(raw))
}

export function createImageActions(context: ConsoleRuntimeContext): ImagePort {
  const channel = context.channel
  const clock: Clock = context.clock ?? systemClock

  const listAll = async (): Promise<readonly PrivateImageSnapshot[]> =>
    await listAllImagesFromPage(context, clock)

  const getOne = async (imageUuid: string): Promise<PrivateImageSnapshot> => {
    const images = await listAll()
    const found = images.find((image) => image.imageUuid === imageUuid)
    if (found === undefined) {
      throw new ImageNotFoundError(imageUuid)
    }
    return found
  }

  const save = async (request: SaveImageRequest): Promise<PrivateImageSnapshot> => {
    const imageName = validateImageName(request.imageName)
    if (request.instanceId.trim().length === 0) {
      throw new ConfigError('instanceId 不能为空。')
    }
    const existing = await listAll()
    if (existing.some((image) => image.name === imageName)) {
      throw new ImageNameExistsError(imageName)
    }

    const listUrl = resolveConsoleListUrlForInstance(context.consoleUrl, request.instanceId)
    const instanceList = createInstanceListActions({
      ...context,
      consoleUrl: listUrl,
    })
    await channel.goto(listUrl)
    await assertNoBlockingAlert(channel, '保存镜像前检查页面弹窗')
    const instance = (
      await instanceList.listInstances({ refresh: true, instanceId: request.instanceId })
    ).find((candidate) => candidate.instanceId === request.instanceId)
    if (instance === undefined) {
      throw new InstanceNotFoundError(request.instanceId)
    }
    if (instance.status !== 'stopped') {
      throw new HumanRequiredError(
        `实例 ${request.instanceId} 当前状态为「${instance.statusRaw}」，保存镜像前必须先关机` +
          '（控制台要求关机状态下保存，保存期间不要开机）。',
      )
    }

    const { locateRow, locateButton, pollOptions } = locateRowButtonHelpers(context, clock)
    const rowSelector = await locateRow(request.instanceId)
    const moreSelector = await locateButton(rowSelector, INSTANCE_BUTTON_TEXT.more)
    await channel.click(moreSelector)
    const menuOutcome = await pollUntil<{ selector: string }>({
      description: `等待「${INSTANCE_BUTTON_TEXT.more}」菜单出现「${DROPDOWN_ITEM_TEXT.saveImage}」`,
      timeoutMs: context.timeoutMs,
      ...pollOptions,
      probe: async () => {
        const probe = parseVisibleMenuItemProbe(
          await channel.evaluate<unknown>(
            buildLocateVisibleMenuItemScript({
              rowSelector,
              itemText: DROPDOWN_ITEM_TEXT.saveImage,
            }),
          ),
        )
        return probe.kind === 'located' ? { selector: probe.selector } : undefined
      },
    })
    if (menuOutcome.status === 'timeout') {
      throw new ConsoleParseError(
        `「${INSTANCE_BUTTON_TEXT.more}」菜单里没有出现「${DROPDOWN_ITEM_TEXT.saveImage}」菜单项。`,
      )
    }
    await channel.click(menuOutcome.value.selector)

    const dialogOutcome = await pollUntil<SaveImageDialogSnapshot>({
      description: '等待保存镜像对话框出现',
      timeoutMs: context.timeoutMs,
      ...pollOptions,
      probe: async () => {
        const dialog = await readSaveImageDialog(context)
        if (dialog.ambiguous) {
          throw new ConsoleParseError('页面上同时出现多个可见对话框，无法判定保存镜像对话框。')
        }
        if (!dialog.present) return undefined
        if (dialog.inputSelector === null || dialog.confirmSelector === null) return undefined
        return dialog
      },
    })
    if (dialogOutcome.status === 'timeout') {
      throw new ConsoleParseError(
        `点「${DROPDOWN_ITEM_TEXT.saveImage}」后 ${String(context.timeoutMs)}ms 内没有出现保存镜像对话框。`,
      )
    }
    const dialog = dialogOutcome.value
    if (dialog.inputSelector === null || dialog.confirmSelector === null) {
      throw new ConsoleParseError('保存镜像对话框缺少名称输入框或「确定」按钮。')
    }
    await channel.type(dialog.inputSelector, imageName)
    const typed = await readSaveImageDialog(context)
    if (typed.inputValue !== imageName) {
      throw new ConsoleParseError(
        `保存镜像对话框的名称输入框读回「${String(typed.inputValue)}」，与目标「${imageName}」不一致。`,
      )
    }
    await channel.click(dialog.confirmSelector)

    const submitted = await pollUntil<true>({
      description: '等待保存镜像对话框提交结果',
      timeoutMs: context.timeoutMs,
      ...pollOptions,
      probe: async () => {
        const current = await readSaveImageDialog(context)
        if (!current.present) return true
        const error = current.errors.find((text) => text.length > 0)
        if (error !== undefined) {
          if (/已存在|存在|重复/.test(error)) {
            throw new ImageNameExistsError(imageName)
          }
          throw new HumanRequiredError(
            `保存镜像对话框提交失败：${error}。请在控制台核对后重试。`,
          )
        }
        return undefined
      },
    })
    if (submitted.status === 'timeout') {
      throw new ConsoleParseError(
        `点保存镜像「确定」后 ${String(context.timeoutMs)}ms 内对话框未关闭且没有报错。`,
      )
    }

    const appearTimeoutMs = Math.min(IMAGE_SAVE_APPEAR_TIMEOUT_MS, context.timeoutMs)
    const appeared = await pollUntil<PrivateImageSnapshot>({
      description: `镜像「${imageName}」出现在「我的镜像」页面`,
      timeoutMs: appearTimeoutMs,
      now: () => clock.now(),
      sleep: (milliseconds: number) => clock.sleep(milliseconds),
      intervalMs: Math.min(IMAGE_WAIT_POLL_INTERVAL_MS, context.pollIntervalMs),
      ...(context.abortSignal === undefined ? {} : { signal: context.abortSignal }),
      probe: async () => {
        const images = await listAll()
        return images.find((image) => image.name === imageName)
      },
    })
    if (appeared.status === 'timeout') {
      throw new ConsoleParseError(
        `保存镜像对话框已提交，但在「我的镜像」页面 ${String(appearTimeoutMs)}ms 内找不到名称「${imageName}」。` +
          '请到控制台「我的镜像」核对保存结果。',
      )
    }
    return appeared.value
  }

  const wait = async (
    imageUuid: string,
    options?: { readonly timeoutMs?: number },
  ): Promise<PrivateImageSnapshot> => {
    const timeoutMs = options?.timeoutMs ?? DEFAULT_IMAGE_WAIT_TIMEOUT_MS
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
      throw new ConfigError(`timeoutMs 必须是正整数，当前值：${String(timeoutMs)}`)
    }
    await getOne(imageUuid)
    let last: PrivateImageSnapshot | undefined
    const outcome = await pollUntil<PrivateImageSnapshot>({
      description: `镜像 ${imageUuid} 状态变为 finished`,
      timeoutMs,
      intervalMs: Math.min(IMAGE_WAIT_POLL_INTERVAL_MS, context.pollIntervalMs),
      now: () => clock.now(),
      sleep: (milliseconds: number) => clock.sleep(milliseconds),
      ...(context.abortSignal === undefined ? {} : { signal: context.abortSignal }),
      probe: async () => {
        const images = await listAll()
        last = images.find((image) => image.imageUuid === imageUuid)
        if (last === undefined) return undefined
        if (last.status === 'finished') return last
        if (last.status === 'failed') {
          throw new ImageSaveFailedError(
            `镜像 ${imageUuid}（${last.name}）保存失败：${last.error ?? last.statusRaw}。`,
          )
        }
        return undefined
      },
    })
    if (outcome.status === 'timeout') {
      throw new ImageSaveTimeoutError(
        `镜像 ${imageUuid} 在 ${String(timeoutMs)}ms 内未完成保存` +
          `（最后状态：${last === undefined ? '列表中找不到' : last.statusRaw}）。` +
          '保存可能仍在平台进行，请稍后查询 GET /v1/images。',
      )
    }
    return outcome.value
  }

  return {
    listImages: async () => await listAll(),
    getImage: async (imageUuid) => await getOne(imageUuid),
    saveImage: async (request) => await save(request),
    waitForImage: async (imageUuid, options) =>
      await wait(
        imageUuid,
        options === undefined
          ? undefined
          : options.timeoutMs === undefined
            ? undefined
            : { timeoutMs: options.timeoutMs },
      ),
  }
}

