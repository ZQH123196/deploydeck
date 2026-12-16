/**
 * 实例列表的结构化读取。
 *
 * 分两半：读在页面里取原始结构与原文，判是纯函数。
 * `readInstanceRows` 只取 DOM，不做业务判断；`parseInstanceList` 不碰浏览器，单测直接喂真实样本。
 *
 * 判据：控制台改版必须抛 ConsoleParseError。空列表是合法结果：表格加载完成、
 * 刷新完成、仍然没有数据行，表示账号下确实没有实例。
 * 「没有倒计时」与「倒计时解析失败」走两条路：前者得 null，后者抛错。
 */

import { ConsoleInstanceSnapshotSchema } from '../domain/instance.js'
import type { ConsoleInstanceSnapshot, InstanceStatus } from '../domain/instance.js'
import { ConfigError, ConsoleParseError, InstanceNotFoundError, isDeploydeckErrorWithCode } from '../errors.js'
import { systemClock, type Clock } from '../util/clock.js'
import { pollUntil } from '../util/poll.js'
import {
  addMinutesIso,
  BEIJING_TIME_ZONE,
  beijingIso,
  parseBeijingDateTimeText,
} from '../util/time.js'
import type { ConsoleActionContext, ConsoleChannel, InstanceListPort, ListInstancesOptions } from './ports.js'
import {
  CONSOLE_INSTANCE_LIST_URL,
  INSTANCE_BILLING_CELL,
  INSTANCE_CELL_TEXT_DIVS,
  INSTANCE_DISK_CELL,
  INSTANCE_IDENTITY_CELL,
  INSTANCE_LIST,
  INSTANCE_LIST_COLUMN,
  INSTANCE_RELEASE_CELL,
  INSTANCE_STATUS_CELL,
} from './selectors.js'

/**
 * 控制台表格的一行原文。
 *
 * 读取与判定之间的唯一中间层。字段全部来自 DOM 原文或结构位置，
 * 判定（状态归一、倒计时换算、告警拆分）一律不在这里做。
 */
export interface RawInstanceRow {
  /** 行在页面中的序号，0 基。报错时用它定位。 */
  readonly rowIndex: number
  /** 该行每格文本，按列序号。列数校验与报错原文用它。 */
  readonly cellTexts: readonly string[]
  /** 第 0 列按结构位置取出的实例 ID。 */
  readonly instanceId: string
  /** 第 0 列按结构位置取出的实例名。无名实例为空字符串。 */
  readonly instanceName: string
  /** 第 1 列的状态文本。状态词后面可能带空白或补充文字。 */
  readonly statusText: string
  /**
   * 状态格用的是创建进度块时的原文（形如 `克隆中 87.00%`），否则为 null。
   *
   * 创建过程中的实例没有 `.status`，只有一个进度块。进度块里的状态词会变
   * （实测见过「创建中」「克隆中」），按词表穷举必然漏，所以用「来自进度块」
   * 这个结构事实直接判为创建中。
   */
  readonly statusProgressText: string | null
  /** 第 2 列按结构位置取出的规格文本，不含「查看详情」按钮文字。 */
  readonly gpuSpecText: string
  /**
   * 第 1 列 `.gpuTips` 补充文字。已关机实例为空。
   *
   * 注意：它不承载形态标记。形态标记在 `modeMarkText`。
   */
  readonly gpuTipsText: string
  /**
   * 第 1 列形态标记文字（2026-11-26 真机实测）。
   *
   * 无卡模式实例写 `无卡模式`，有卡写 `GPU充足`，已关机为空。
   * 它是 `.status` 的兄弟节点，与 `.gpuTips` 是两个不同的元素。
   */
  readonly modeMarkText: string
  /** 第 3 列两条盘占用原文，形如「系统盘 37.98%」。 */
  readonly diskLines: readonly string[]
  /** 第 5 列 `.chargeType` 原文。余额不足时告警文字跟在付费方式后面。 */
  readonly billingText: string
  /** 第 5 列 `.dateWarn` 告警原文。无告警为空字符串。 */
  readonly billingWarning: string
  /**
   * 第 6 列 `.date` 内倒计时原文，不含按钮文字。
   *
   * 空字符串表示该格存在但没有倒计时（例如克隆锁定中）。
   * null 表示整格取不到，说明页面结构变了，判定阶段必须报错。
   */
  readonly releaseText: string | null
  /**
   * 第 6 列 `.timed-shutdown` 内平台定时关机时刻原文，形如 `2026-11-25 05:54:00`。
   *
   * 空字符串表示没设置定时关机。null 表示整格取不到（页面结构变了）。
   */
  readonly timedShutdownText: string | null
}

/** 实例列表判定的输入参数。 */
export interface ParseInstanceListOptions {
  /** 倒计时换算的基准时刻。判定是纯函数，禁止读本机时钟。 */
  readonly now: Date
  /**
   * 倒计时所属的时区基准。
   *
   * 控制台按北京时间显示倒计时。传别的时区说明调用方对时基的理解有误，直接拒绝。
   */
  readonly countdownTimeZoneBase: string
}

/** 表格列数。取最后一列序号加一，与列序号常量同源。 */
const EXPECTED_CELL_COUNT = INSTANCE_LIST_COLUMN.actions + 1

/**
 * 实例 ID 形状。
 *
 * 形如 `af9c49bd44-8ee624d7`。这个形状只用于暴露「结构位置读错」：
 * 位置一漂移就会把实例名当地址读出来，那时必须报错，不能拿错 ID 去开机。
 */
const INSTANCE_ID_PATTERN = /^[0-9a-z]+-[0-9a-z]+$/

/** 状态原文前缀到闭合枚举的映射。控制台可能在状态词后面追加空白或补充文字。 */
const STATUS_BY_TEXT_PREFIX: ReadonlyArray<readonly [textPrefix: string, status: InstanceStatus]> = [
  ['已关机', 'stopped'],
  ['开机中', 'starting'],
  ['运行中', 'running'],
  ['克隆锁定中', 'cloning'],
  ['重置中', 'resetting'],
]

/** 倒计时后缀。不含它说明该格显示的不是释放倒计时。 */
const RELEASE_COUNTDOWN_SUFFIX = '后释放'

/**
 * 运行中实例的释放说明。
 *
 * 实测（2026-11-25 真机）：实例运行中时该列写「关机15天后释放」，
 * 含义是「关机后开始计 15 天，到期释放」。它不是倒计时：运行中没有确定的释放时刻，
 * 所以换算结果为空。已关机实例才写「6天04小时31分后释放」这种倒计时。
 *
 * 两种形态都含「后释放」，所以必须显式区分，否则运行中实例会让整张列表解析失败。
 */
const SHUTDOWN_RELEASE_NOTE_PATTERN = /^关机\s*(\d+)\s*天后释放$/

/** 各时间单位的分钟数。北京时间无夏令时，一天固定 1440 分钟。 */
const MINUTES_PER_DAY = 24 * 60
const MINUTES_PER_HOUR = 60

/**
 * 倒计时的「月」按 30 天换算。
 *
 * 实测样本取自容器实例Pro 的已关机实例（2026-12-07）：「1月29天23小时后释放」。
 * 平台对 Pro 实例的释放规则是「连续关机 60 天」，1 月 + 29 天 23 小时 ≈ 59 天 23 小时，
 * 与 30 天/月吻合。这边界不是精确日历月，只是把平台的展示口径还原成天数。
 */
const DAYS_PER_COUNTDOWN_MONTH = 30

/**
 * 页内片段：从第 0 列取出「实例 ID、实例名」这两项文本。
 *
 * 两个列表页的第 0 列 div 数量不同，不能按序号取：
 * - 容器实例：`[.region, 空占位, 实例 ID, 实例名]`
 * - 容器实例Pro：`[.region-name, 实例 ID, 实例名]`
 *
 * 规则：去掉地区 div 与空 div 之后，第一个是实例 ID，第二个是实例名。
 * 无名实例的第二项不存在，由调用方读成空串。
 *
 * 选择器由调用方传入，不在片段里另写一份。
 */
export function buildIdentityTextsExpression(input: {
  readonly cellTextDivs: string
  readonly region: string
}): string {
  return `  const identityTextsOf = (cell) => {
    if (cell === null) return []
    return [...cell.querySelectorAll(${JSON.stringify(input.cellTextDivs)})]
      .filter((div) => div.matches(${JSON.stringify(input.region)}) === false)
      .map((div) => (div.innerText === null || div.innerText === undefined ? '' : div.innerText.replace(/\\s+/g, ' ').trim()))
      .filter((text) => text.length > 0)
  }`
}

/**
 * 构造页内求值脚本。
 *
 * 只做取值与定位，不做业务判断。选择器全部来自 selectors.ts。
 * 结果是 JSON 可序列化的数组，每个元素对应一行。
 */
function buildReadInstanceRowsScript(): string {
  const selectors = {
    table: INSTANCE_LIST.table,
    row: INSTANCE_LIST.row,
    cell: INSTANCE_LIST.cell,
    cellTextDivs: INSTANCE_CELL_TEXT_DIVS,
    statusText: INSTANCE_STATUS_CELL.statusText,
    progressText: INSTANCE_STATUS_CELL.progressText,
    gpuTips: INSTANCE_STATUS_CELL.gpuTips,
    modeIcon: INSTANCE_STATUS_CELL.modeIcon,
    billingText: INSTANCE_BILLING_CELL.billingText,
    billingWarning: INSTANCE_BILLING_CELL.warningText,
    releaseText: INSTANCE_RELEASE_CELL.releaseText,
    timedShutdown: INSTANCE_RELEASE_CELL.timedShutdown,
    region: INSTANCE_IDENTITY_CELL.regionText,
  }
  const columns = {
    identity: INSTANCE_LIST_COLUMN.identity,
    status: INSTANCE_LIST_COLUMN.status,
    gpuSpec: INSTANCE_LIST_COLUMN.gpuSpec,
    disk: INSTANCE_LIST_COLUMN.disk,
    billing: INSTANCE_LIST_COLUMN.billing,
    release: INSTANCE_LIST_COLUMN.release,
  }
  return `(() => {
  const selectors = ${JSON.stringify(selectors)}
  const columns = ${JSON.stringify(columns)}
  const clean = (text) => (text === null || text === undefined ? '' : text.replace(/\\s+/g, ' ').trim())
  const textOf = (element) => (element === null || element === undefined ? '' : clean(element.innerText))
  const isVisible = (element) => {
    if (element === null || element === undefined) return false
    const style = window.getComputedStyle(element)
    if (style.display === 'none' || style.visibility === 'hidden') return false
    const rect = element.getBoundingClientRect()
    return rect.width > 0 && rect.height > 0
  }
${buildIdentityTextsExpression({
  cellTextDivs: INSTANCE_CELL_TEXT_DIVS,
  region: INSTANCE_IDENTITY_CELL.regionText,
})}
  const statusOf = (cell) => {
    if (cell === null) return { text: '', progress: null }
    const plain = cell.querySelector(selectors.statusText)
    if (plain !== null) return { text: textOf(plain), progress: null }
    // 创建过程中的实例用进度块表示状态，没有 .status。
    const progress = cell.querySelector(selectors.progressText)
    return progress === null ? { text: '', progress: null } : { text: textOf(progress), progress: textOf(progress) }
  }
  // 页面上可能同时存在隐藏/其它用途的表格：只读当前可见的实例列表表格，避免误把别的表格行当实例。
  const table = [...document.querySelectorAll(selectors.table)].find((candidate) => isVisible(candidate)) ?? null
  const rows = table === null ? [] : [...table.querySelectorAll(selectors.row)].filter((row) => isVisible(row))
  return rows.map((row, rowIndex) => {
    const cells = [...row.querySelectorAll(selectors.cell)]
    const cellTexts = cells.map((cell) => clean(cell.innerText))
    const cellAt = (column) => (column < cells.length ? cells[column] : null)
    const textDivsOf = (column) => {
      const cell = cellAt(column)
      return cell === null ? [] : [...cell.querySelectorAll(selectors.cellTextDivs)]
    }
    const identityTexts = identityTextsOf(cellAt(columns.identity))
    const specDivs = textDivsOf(columns.gpuSpec)
    const diskDivs = textDivsOf(columns.disk)
    const statusCell = cellAt(columns.status)
    // 形态标记（无卡模式 / GPU充足）在 .status 的兄弟节点里，不在 .gpuTips 里。
    const modeMark = statusCell === null ? null : statusCell.querySelector(selectors.modeIcon)
    const billingCell = cellAt(columns.billing)
    const releaseCell = cellAt(columns.release)
    const releaseRoot = releaseCell === null ? null : releaseCell.querySelector(selectors.releaseText)
    return {
      rowIndex,
      cellTexts,
      instanceId: identityTexts[0] === undefined ? '' : identityTexts[0],
      instanceName: identityTexts[1] === undefined ? '' : identityTexts[1],
      statusText: statusOf(statusCell).text,
      statusProgressText: statusOf(statusCell).progress,
      gpuSpecText: textOf(specDivs[0]),
      diskLines: diskDivs.map((element) => clean(element.innerText)),
      billingText: textOf(billingCell === null ? null : billingCell.querySelector(selectors.billingText)),
      billingWarning: textOf(billingCell === null ? null : billingCell.querySelector(selectors.billingWarning)),
      gpuTipsText: textOf(statusCell === null ? null : statusCell.querySelector(selectors.gpuTips)),
    modeMarkText: textOf(modeMark === null ? null : modeMark.parentElement),
    releaseText: releaseRoot === null ? null : textOf(releaseRoot.querySelector('span')),
      // 只取时刻那个 span：容器里还嵌着「修改」「关闭」两个操作文字。
      timedShutdownText:
        releaseRoot === null
          ? null
          : textOf(releaseRoot.querySelector(selectors.timedShutdown + ' > span')),
    }
  })
})()`
}

/** 在页面里读出每一行的原文与结构位置。取不到页面时由调用方抛错。 */
export async function readInstanceRows(channel: ConsoleChannel): Promise<RawInstanceRow[]> {
  const rows = await channel.evaluate<readonly RawInstanceRow[]>(buildReadInstanceRowsScript())
  if (!Array.isArray(rows)) {
    throw new ConsoleParseError('实例列表页求值结果不是数组：求值脚本与页面结构不兼容。')
  }
  return [...rows]
}

/** 把控制台实例列表原文判定成快照数组。页面结构不符即抛 ConsoleParseError。 */
export function parseInstanceList(
  rows: readonly RawInstanceRow[],
  options: ParseInstanceListOptions,
): ConsoleInstanceSnapshot[] {
  assertOptions(options)
  return rows.map((row) => parseInstanceRow(row, options))
}

function assertOptions(options: ParseInstanceListOptions): void {
  if (Number.isNaN(options.now.getTime())) {
    throw new ConfigError(`倒计时换算的基准时刻非法：${String(options.now)}`)
  }
  if (options.countdownTimeZoneBase !== BEIJING_TIME_ZONE) {
    throw new ConfigError(
      `倒计时时区基准必须是 ${BEIJING_TIME_ZONE}（控制台按北京时间显示倒计时），收到：${options.countdownTimeZoneBase}`,
    )
  }
}

function parseInstanceRow(
  row: RawInstanceRow,
  options: ParseInstanceListOptions,
): ConsoleInstanceSnapshot {
  const rowDescription = describeRawRow(row)
  if (row.cellTexts.length !== EXPECTED_CELL_COUNT) {
    throw new ConsoleParseError(
      `实例列表第 ${row.rowIndex} 行列数不符：预期 ${EXPECTED_CELL_COUNT} 列，实际 ${row.cellTexts.length} 列。${rowDescription}`,
    )
  }

  const instanceId = row.instanceId.trim()
  if (instanceId === '') {
    throw new ConsoleParseError(`实例列表第 ${row.rowIndex} 行取不到实例 ID。${rowDescription}`)
  }
  if (!INSTANCE_ID_PATTERN.test(instanceId)) {
    throw new ConsoleParseError(
      `实例列表第 ${row.rowIndex} 行的实例 ID 形状不符：「${instanceId}」。${rowDescription}`,
    )
  }

  const statusText = row.statusText.trim()
  if (statusText === '') {
    throw new ConsoleParseError(`实例列表第 ${row.rowIndex} 行取不到状态原文。${rowDescription}`)
  }
  // 创建进度块不是状态词表，它表示「实例正在被创建」。实测词会变（创建中、克隆中），
  // 所以按结构判，不按词判。
  const status: InstanceStatus = row.statusProgressText === null ? normalizeStatusText(statusText) : 'cloning'

  const gpuSpec = row.gpuSpecText.trim()
  if (gpuSpec === '') {
    throw new ConsoleParseError(`实例列表第 ${row.rowIndex} 行取不到规格。${rowDescription}`)
  }

  const disks = parseDiskLines(row, rowDescription)
  const billing = parseBilling(row, rowDescription)

  return assertSnapshotContract(
    {
      instanceId,
      name: row.instanceName.trim(),
      status,
      statusRaw: statusText,
      gpuSpec,
      systemDiskUsed: disks.systemDiskUsed,
      dataDiskUsed: disks.dataDiskUsed,
      dataDiskCopyInProgress: disks.dataDiskCopyInProgress,
      health: cellText(row, INSTANCE_LIST_COLUMN.health).trim(),
      billingMode: billing.billingMode,
      autoReleaseAt: parseReleaseCountdown(row.releaseText, options.now, row.rowIndex),
      balanceWarning: billing.balanceWarning,
      timedShutdownAt: parseTimedShutdownAt(row.timedShutdownText, row.rowIndex),
      sshCommand: emptyToNull(cellText(row, INSTANCE_LIST_COLUMN.sshLogin).trim()),
      noGpuMode: detectNoGpuMode(`${row.gpuTipsText} ${row.modeMarkText}`, status),
    },
    row,
  )
}

function assertSnapshotContract(
  snapshot: ConsoleInstanceSnapshot,
  row: RawInstanceRow,
): ConsoleInstanceSnapshot {
  try {
    return ConsoleInstanceSnapshotSchema.parse(snapshot)
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error)
    throw new ConsoleParseError(
      `实例列表第 ${row.rowIndex} 行解析结果不符合快照契约：${message}。${describeRawRow(row)}`,
    )
  }
}

/**
 * 状态原文归一成闭合枚举。前缀匹配，因为状态词后面可能跟补充文字。
 *
 * 列表解析与 `readInstanceStatus` 共用这一处：状态词的识别规则只允许有一份。
 */
export function normalizeStatusText(statusText: string): InstanceStatus {
  const trimmed = statusText.trim()
  const matched = STATUS_BY_TEXT_PREFIX.find(([textPrefix]) => trimmed.startsWith(textPrefix))
  return matched === undefined ? 'unknown' : matched[1]
}

/**
 * 释放倒计时换算成绝对时刻。
 *
 * 空字符串表示没有倒计时，得 null。文本含「后释放」却读不出时长时抛错，
 * 不允许静默留空：那会把「页面改版」伪装成「实例没有释放时间」。
 */
function parseReleaseCountdown(
  releaseText: string | null,
  now: Date,
  rowIndex: number,
): string | null {
  if (releaseText === null) {
    throw new ConsoleParseError(
      `实例列表第 ${rowIndex} 行取不到释放时间单元格：页面结构变了。`,
    )
  }
  const trimmed = releaseText.trim()
  if (trimmed === '') {
    return null
  }
  // 运行中实例写「关机N天后释放」：没有确定的释放时刻，不是倒计时。
  if (SHUTDOWN_RELEASE_NOTE_PATTERN.test(trimmed)) {
    return null
  }
  if (!trimmed.includes(RELEASE_COUNTDOWN_SUFFIX)) {
    return null
  }
  const durationText = trimmed.slice(0, trimmed.lastIndexOf(RELEASE_COUNTDOWN_SUFFIX)).trim()
  const match = /^(?:(\d+)\s*月)?(?:(\d+)\s*天)?(?:(\d+)\s*小时)?(?:(\d+)\s*分)?$/.exec(durationText)
  const months = match === null ? undefined : match[1]
  const days = match === null ? undefined : match[2]
  const hours = match === null ? undefined : match[3]
  const minutes = match === null ? undefined : match[4]
  if (months === undefined && days === undefined && hours === undefined && minutes === undefined) {
    throw new ConsoleParseError(`无法解析释放倒计时：「${releaseText}」。`)
  }
  const totalMinutes =
    Number(months ?? 0) * DAYS_PER_COUNTDOWN_MONTH * MINUTES_PER_DAY +
    Number(days ?? 0) * MINUTES_PER_DAY +
    Number(hours ?? 0) * MINUTES_PER_HOUR +
    Number(minutes ?? 0)
  return addMinutesIso(beijingIso(now), totalMinutes)
}

/**
 * 平台定时关机时刻。
 *
 * 实测（2026-11-25 真机）：设置过定时关机后，第 6 列会多出 `.timed-shutdown`，
 * 文字形如「2026-11-25 05:54:00」。没设置时该元素不存在，读成空字符串。
 *
 * 空字符串 → null。取不到整格（null）→ 抛错，不当成「没设置」。
 */
function parseTimedShutdownAt(text: string | null, rowIndex: number): string | null {
  if (text === null) {
    throw new ConsoleParseError(
      `实例列表第 ${rowIndex} 行取不到释放时间单元格：页面结构变了。`,
    )
  }
  const trimmed = text.trim()
  if (trimmed === '') {
    return null
  }
  // 只认开头那段时间：控制台可能把它和操作文字放在同一格。
  const match = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}(?::\d{2})?)/.exec(trimmed)
  if (match === null) {
    throw new ConsoleParseError(
      `实例列表第 ${rowIndex} 行的定时关机时刻无法解析：「${text}」。`,
    )
  }
  return parseBeijingDateTimeText(match[1] ?? '')
}

function parseDiskLines(
  row: RawInstanceRow,
  rowDescription: string,
): {
  readonly systemDiskUsed: string
  readonly dataDiskUsed: string
  readonly dataDiskCopyInProgress: boolean
} {
  let systemDiskUsed = ''
  let dataDiskUsed = ''
  let dataDiskCopyInProgress = false
  for (const line of row.diskLines) {
    const trimmed = line.trim()
    if (trimmed === '') {
      continue
    }
    if (trimmed.startsWith(INSTANCE_DISK_CELL.systemDiskPrefix)) {
      const usage = splitDiskUsage(trimmed.slice(INSTANCE_DISK_CELL.systemDiskPrefix.length))
      systemDiskUsed = usage.usage
      // 两份盘都在拷。任一份还在拷，都不算克隆完成（GLOSSARY「克隆完成」）。
      dataDiskCopyInProgress ||= usage.copyMarker
    } else if (trimmed.startsWith(INSTANCE_DISK_CELL.dataDiskPrefix)) {
      const rest = trimmed.slice(INSTANCE_DISK_CELL.dataDiskPrefix.length).trim()
      // 拷贝进行中的字眼挂在占用百分比后面。它不改变占用值，只表示这份盘还没拷完。
      const usage = splitDiskUsage(rest)
      dataDiskUsed = usage.usage
      dataDiskCopyInProgress ||= usage.copyMarker
    } else if (DISK_COPY_MARKER_PATTERN.test(trimmed)) {
      // 标记也可能自成一个 div。两种形状都算「仍在拷贝」，不当未知文本抛错。
      dataDiskCopyInProgress = true
    } else {
      throw new ConsoleParseError(
        `实例列表第 ${row.rowIndex} 行磁盘单元格出现未知文本「${trimmed}」。${rowDescription}`,
      )
    }
  }
  if (systemDiskUsed === '') {
    throw new ConsoleParseError(`实例列表第 ${row.rowIndex} 行取不到系统盘占用。${rowDescription}`)
  }
  return { systemDiskUsed, dataDiskUsed, dataDiskCopyInProgress }
}

/**
 * 磁盘拷贝进行中的字眼。
 *
 * 实测只见过「正在拷贝数据盘」，但平台的进行中措辞会变（创建中、克隆中都是先例），
 * 所以按关键词判，不按整句判。
 */
const DISK_COPY_MARKER_PATTERN = /拷贝|克隆/

/**
 * 拆分占用值与其后的进行中字眼。
 *
 * 占用值是不带空格的单个词（`57.66%`、`0 GB` 里的 `0` 与 `GB` 分开时取首词即可），
 * 进行中字眼一定跟在它后面。按词切比按关键词切可靠：`正在拷贝数据盘` 的关键词位置
 * 在「正在」之后，按关键词切会把「正在」留在占用值里。
 */
function splitDiskUsage(value: string): { readonly usage: string; readonly copyMarker: boolean } {
  const parts = value.split(/\s+/).filter((part) => part !== '')
  const usage = parts[0] ?? ''
  const copyMarker = DISK_COPY_MARKER_PATTERN.test(parts.slice(1).join(' '))
  return { usage, copyMarker }
}

function parseBilling(
  row: RawInstanceRow,
  rowDescription: string,
): { readonly billingMode: string; readonly balanceWarning: string | null } {
  const billingText = row.billingText.trim()
  const warning = row.billingWarning.trim()
  if (billingText === '') {
    throw new ConsoleParseError(`实例列表第 ${row.rowIndex} 行取不到付费方式。${rowDescription}`)
  }
  if (warning === '') {
    return { billingMode: billingText, balanceWarning: null }
  }
  if (!billingText.includes(warning)) {
    throw new ConsoleParseError(
      `实例列表第 ${row.rowIndex} 行付费方式原文不含告警文字「${warning}」。${rowDescription}`,
    )
  }
  const billingMode = billingText.slice(0, billingText.lastIndexOf(warning)).trim()
  if (billingMode === '') {
    throw new ConsoleParseError(
      `实例列表第 ${row.rowIndex} 行付费方式原文只剩余额告警。${rowDescription}`,
    )
  }
  return { billingMode, balanceWarning: warning }
}

/** 列序号越界不可达：列数已在前面校验。这里只是满足 noUncheckedIndexedAccess。 */
function cellText(row: RawInstanceRow, column: number): string {
  return row.cellTexts[column] ?? ''
}

function emptyToNull(text: string): string | null {
  return text === '' ? null : text
}

function describeRawRow(row: RawInstanceRow): string {
  const cells = row.cellTexts.map((text) => `「${text}」`).join(' | ')
  return `该行原文：${cells}`
}

/** 实例列表加载完成判据的页内脚本。 */
export interface InstanceListReadyState {
  readonly ready: boolean
  readonly reason: 'rows' | 'empty' | 'loading' | 'no-table' | 'no-content'
  readonly rowCount: number
}

/**
 * 页内读取列表是否加载完成。
 *
 * 判据来自控制台实现（2026-12-17 真机核对）：
 * - `.loading-box` 上的 v-loading 会在加载时插入 `.el-loading-mask` 并加 `.is-loading`；
 * - 数据加载完毕后遮罩消失，有数据时出现 `.el-table__row`，空列表出现 `.el-table__empty-block`；
 * - 刚导航完成的页面表格壳先出现，数据行要等 `/api/v1/instance` 返回后才渲染。
 * 读之前必须等到「非加载中且已有行或空态块」，否则会把加载中读成空列表。
 */
export function buildReadInstanceListReadyScript(): string {
  const selectors = {
    loadingBox: INSTANCE_LIST.loadingBox,
    tableBox: INSTANCE_LIST.tableBox,
    loadingMask: INSTANCE_LIST.loadingMask,
    table: INSTANCE_LIST.table,
    row: INSTANCE_LIST.row,
    emptyBlock: INSTANCE_LIST.emptyBlock,
  }
  return `(() => {
  const selectors = ${JSON.stringify(selectors)}
  const isVisible = (element) => {
    if (element === null || element === undefined) return false
    const style = window.getComputedStyle(element)
    if (style.display === 'none' || style.visibility === 'hidden') return false
    const rect = element.getBoundingClientRect()
    return rect.width > 0 && rect.height > 0
  }
  const table = [...document.querySelectorAll(selectors.table)].find((candidate) => isVisible(candidate)) ?? null
  if (table === null) return { ready: false, reason: 'no-table', rowCount: 0 }
  const loadingBox = table.closest(selectors.loadingBox)
  const tableBox = table.closest(selectors.tableBox)
  // 不假设加载遮罩一定挂在 .loading-box > .el-loading-mask：
  // Pro 等列表形态的容器结构可能不同，按页面上可见的遮罩与加载类统一判。
  const hasVisibleLoadingMask = [...document.querySelectorAll(selectors.loadingMask)].some((mask) => isVisible(mask))
  const hasLoadingClass =
    table.classList.contains('is-loading') ||
    (loadingBox !== null && loadingBox.classList.contains('is-loading')) ||
    (tableBox !== null && tableBox.classList.contains('is-loading')) ||
    [...document.querySelectorAll(
      selectors.loadingBox + '.is-loading, ' + selectors.tableBox + '.is-loading, ' + selectors.table + '.is-loading',
    )].some((box) => isVisible(box))
  if (hasVisibleLoadingMask || hasLoadingClass) {
    return { ready: false, reason: 'loading', rowCount: 0 }
  }
  const rowCount = [...table.querySelectorAll(selectors.row)].filter((row) => isVisible(row)).length
  if (rowCount > 0) return { ready: true, reason: 'rows', rowCount }
  const emptyBlock = [...table.querySelectorAll(selectors.emptyBlock)].find((element) => isVisible(element)) ?? null
  if (emptyBlock !== null) return { ready: true, reason: 'empty', rowCount: 0 }
  return { ready: false, reason: 'no-content', rowCount: 0 }
})()`
}

function parseInstanceListReadyState(raw: unknown): InstanceListReadyState {
  if (typeof raw !== 'object' || raw === null) {
    throw new ConsoleParseError('实例列表就绪求值结果不是对象：页面脚本与结构不兼容。')
  }
  const record = raw as Record<string, unknown>
  const ready = record['ready']
  const reason = record['reason']
  const rowCount = record['rowCount']
  if (
    typeof ready !== 'boolean' ||
    (reason !== 'rows' && reason !== 'empty' && reason !== 'loading' && reason !== 'no-table' && reason !== 'no-content') ||
    typeof rowCount !== 'number' ||
    !Number.isInteger(rowCount) ||
    rowCount < 0 ||
    (reason === 'rows' && (!ready || rowCount === 0)) ||
    (reason === 'empty' && (!ready || rowCount !== 0)) ||
    (reason !== 'rows' && reason !== 'empty' && (ready || rowCount !== 0))
  ) {
    throw new ConsoleParseError(`实例列表就绪求值结果形状不符：${JSON.stringify(raw)}`)
  }
  return { ready, reason, rowCount }
}

/** 就绪轮询间隔，毫秒。比状态轮询短：导航结束后的加载通常不到 1 秒。 */
const INSTANCE_LIST_READY_POLL_INTERVAL_MS = 200

async function waitForInstanceListReady(
  channel: ConsoleChannel,
  clock: Clock,
  timeoutMs: number,
  signal?: AbortSignal,
  pollIntervalMs = INSTANCE_LIST_READY_POLL_INTERVAL_MS,
): Promise<void> {
  let lastState = '尚未读取'
  let previousReady: InstanceListReadyState | null = null
  const outcome = await pollUntil<InstanceListReadyState>({
    description: '等待实例列表数据就绪',
    timeoutMs,
    intervalMs: pollIntervalMs,
    now: () => clock.now(),
    sleep: (milliseconds) => clock.sleep(milliseconds),
    ...(signal === undefined ? {} : { signal }),
    probe: async () => {
      let raw: unknown
      try {
        raw = await channel.evaluate<unknown>(buildReadInstanceListReadyScript())
      } catch (error: unknown) {
        // 租约中止与访问硬停必须原样上抛；重渲染期间瞬时的求值错误继续轮询。
        if (isDeploydeckErrorWithCode(error, 'COMMAND_ABORTED', 'CONSOLE_ACCESS_BLOCKED')) {
          throw error
        }
        previousReady = null
        lastState = `求值异常：${error instanceof Error ? error.message : String(error)}`
        return undefined
      }
      // 脚本返回形状不符是页面脚本与页面结构不兼容，立即报错，不当作瞬态异常重试。
      const state = parseInstanceListReadyState(raw)
      if (!state.ready) {
        previousReady = null
        lastState = `${state.reason}（rows=${String(state.rowCount)}）`
        return undefined
      }
      lastState = `${state.reason}（rows=${String(state.rowCount)}）`
      // 就绪要连续两次观测一致：空态块可能在数据回来前先渲染出来，避免再次把加载中当空列表。
      if (
        previousReady !== null &&
        previousReady.reason === state.reason &&
        previousReady.rowCount === state.rowCount
      ) {
        return state
      }
      previousReady = state
      return undefined
    },
  })
  if (outcome.status === 'timeout') {
    throw new ConsoleParseError(
      `实例列表在 ${String(timeoutMs)}ms 内未就绪（最后状态：${lastState}）。`,
    )
  }
}

/**
 * 实例列表动作。
 *
 * 读之前先等数据行出现：表格由前端脚本渲染，导航结束不代表数据行已进 DOM。
 * 基准时刻从上下文时钟取：真实运行走系统时钟，测试注入假时钟。
 * 截图不从上下文取：本动作不改页面状态，前后截图内容相同，没有诊断价值。
 */
/**
 * 点列表页工具栏的刷新按钮再等一会儿。
 *
 * 判据：控制台实例列表不自动刷新（实测空闲 45 秒 0 个请求）。等状态变化的轮询
 * 如果不点它，会一直读到同一份旧数据，把「状态没变」误判成超时。
 *
 * 判据：刷新是异步请求，页面没有可等的完成信号，只能在点击后等一个固定窗口。
 * 轮询本身会重复下一次读，因此单次读到的旧数据不会改变最终结论。
 */
const REFRESH_SETTLE_MS = 1_000

/** 等刷新请求的上限。超过就退回固定等待窗口，不把整轮拖死。 */
const REFRESH_RESPONSE_TIMEOUT_MS = 10_000

/** 响应到了之后留给前端重渲染的时间，毫秒。 */
const REFRESH_RENDER_SETTLE_MS = 200

/**
 * 页内直查读不到实例时，最多点几次刷新重读（缺口 3.2）。
 *
 * 判据：`switch` 返回后页面 URL 已经是实例列表，`shell` 的 `goto` 变成空操作，
 * 页内直查读到的是切换前渲染的旧 DOM。旧 DOM 里没有目标行，但实例实际还在。
 * 所以 `found: false` 不得立刻判「实例不存在」：先点刷新再读，读不到才重读下一次。
 *
 * 取值：3 次。总等待上限 = 3 × `INSTANCE_STATUS_REFRESH_SETTLE_MS`。
 * 上限是有意压低的：实例真的不存在时必须尽快报错，不能让人对着空转等。
 */
export const INSTANCE_STATUS_MISS_REFRESH_ATTEMPTS = 3

/**
 * 每次刷新后等页面重渲染的窗口，毫秒。
 *
 * 与列表轮询的 `REFRESH_SETTLE_MS` 分开：轮询每轮都会再来一次，单次窗口短不影响结论；
 * 本路径只有固定次数，窗口必须覆盖一次实例列表请求的网络往返。
 */
export const INSTANCE_STATUS_REFRESH_SETTLE_MS = 1_000

/**
 * 点刷新按钮并等一个固定窗口。
 *
 * 刷新是异步请求，页面没有可等的完成信号。列表轮询与状态直查共用这一处实现，
 * 不各自写一份「点击 + 等待」。
 */
async function refreshInstanceList(
  channel: ConsoleChannel,
  clock: Clock,
  settleMs: number,
  responseTimeoutMs = REFRESH_RESPONSE_TIMEOUT_MS,
): Promise<void> {
  const count = await channel.countVisible(INSTANCE_LIST.refreshButton)
  if (count !== 1) {
    throw new ConsoleParseError(
      `刷新按钮必须恰好一个，实际匹配 ${String(count)} 个：${INSTANCE_LIST.refreshButton}。` +
        '页面可能改版，或页面还没有加载到实例列表。',
    )
  }
  const waited = await channel.clickAndWaitForResponse(
    INSTANCE_LIST.refreshButton,
    '/api/v1/instance',
    responseTimeoutMs,
  )
  if (waited) {
    await clock.sleep(REFRESH_RENDER_SETTLE_MS)
  } else {
    await clock.sleep(settleMs)
  }
}

export function createInstanceListActions(context: ConsoleActionContext): InstanceListPort {
  const clock = context.clock ?? systemClock
  const remainingBudgetMs = (
    deadlineMs: number,
    clock: Clock,
    totalTimeoutMs: number,
    phase: string,
  ): number => {
    const remaining = deadlineMs - clock.now()
    if (remaining <= 0) {
      throw new ConsoleParseError(
        `实例列表操作在 ${String(totalTimeoutMs)}ms 内未完成（等待阶段：${phase}）。`,
      )
    }
    return remaining
  }
  return {
    async listInstances(options?: ListInstancesOptions): Promise<readonly ConsoleInstanceSnapshot[]> {
      const deadlineMs = clock.now() + context.timeoutMs
      await context.channel.goto(context.consoleUrl ?? CONSOLE_INSTANCE_LIST_URL)
      // 等表格壳，再等加载遮罩消失且数据行或空态块已渲染。
      await context.channel.waitFor(
        INSTANCE_LIST.table,
        remainingBudgetMs(deadlineMs, clock, context.timeoutMs, '等待表格'),
      )
      await waitForInstanceListReady(
        context.channel,
        clock,
        remainingBudgetMs(deadlineMs, clock, context.timeoutMs, '等待数据就绪'),
        context.abortSignal,
      )
      if (options?.refresh === true) {
        await refreshInstanceList(
          context.channel,
          clock,
          REFRESH_SETTLE_MS,
          Math.min(
            REFRESH_RESPONSE_TIMEOUT_MS,
            remainingBudgetMs(deadlineMs, clock, context.timeoutMs, '等待刷新响应'),
          ),
        )
        await waitForInstanceListReady(
          context.channel,
          clock,
          remainingBudgetMs(deadlineMs, clock, context.timeoutMs, '刷新后等待数据就绪'),
          context.abortSignal,
        )
      }
      const rows = await readInstanceRows(context.channel)
      return parseInstanceList(rows, {
        now: new Date(clock.now()),
        countdownTimeZoneBase: BEIJING_TIME_ZONE,
      })
    },
  }
}

/**
 * 只看一个实例的状态，不解析整行。
 *
 * 判据：`shell` 连接前只要「实例在不在、是不是运行中」这一个事实。
 * 走完整行解析会连带要求磁盘、计费、释放倒计时等字段全部合法：
 * 那些字段与「能不能连 SSH」无关，它们解析失败不该挡住一条终端会话。
 *
 * 与完整解析共用状态列的取值路径（`.status` 与进度块），所以状态归一规则只有一份。
 */
export interface InstanceStatusProbe {
  readonly instanceId: string
  readonly status: InstanceStatus
  /** 控制台原文状态。归一结果与人读不一致时，它是唯一线索。 */
  readonly statusRaw: string
}

/** 页内读取脚本：按实例 ID 定位行，只取状态格的原文。 */
function buildReadInstanceStatusScript(instanceId: string): string {
  const selectors = {
    table: INSTANCE_LIST.table,
    row: INSTANCE_LIST.row,
    cell: INSTANCE_LIST.cell,
    cellTextDivs: INSTANCE_CELL_TEXT_DIVS,
    statusText: INSTANCE_STATUS_CELL.statusText,
    progressText: INSTANCE_STATUS_CELL.progressText,
  }
  const columns = {
    identity: INSTANCE_LIST_COLUMN.identity,
    status: INSTANCE_LIST_COLUMN.status,
  }
  return `(() => {
  const selectors = ${JSON.stringify(selectors)}
  const columns = ${JSON.stringify(columns)}
  const clean = (text) => (text === null || text === undefined ? '' : text.replace(/\\s+/g, ' ').trim())
  const textOf = (element) => (element === null || element === undefined ? '' : clean(element.innerText))
  const isVisible = (element) => {
    if (element === null || element === undefined) return false
    const style = window.getComputedStyle(element)
    if (style.display === 'none' || style.visibility === 'hidden') return false
    const rect = element.getBoundingClientRect()
    return rect.width > 0 && rect.height > 0
  }
${buildIdentityTextsExpression({
  cellTextDivs: INSTANCE_CELL_TEXT_DIVS,
  region: INSTANCE_IDENTITY_CELL.regionText,
})}
  const targetInstanceId = ${JSON.stringify(instanceId)}
  const table = [...document.querySelectorAll(selectors.table)].find((candidate) => isVisible(candidate)) ?? null
  const rows = table === null ? [] : [...table.querySelectorAll(selectors.row)].filter((row) => isVisible(row))
  for (const row of rows) {
    const cells = [...row.querySelectorAll(selectors.cell)]
    const rowInstanceId = identityTextsOf(cells.length > columns.identity ? cells[columns.identity] : null)[0]
    if (rowInstanceId !== targetInstanceId) continue
    const statusCell = columns.status < cells.length ? cells[columns.status] : null
    if (statusCell === null) return { found: true, statusText: '', progressText: '' }
    const plain = statusCell.querySelector(selectors.statusText)
    if (plain !== null) return { found: true, statusText: textOf(plain), progressText: '' }
    // 创建过程中的实例没有 .status，只有进度块。
    const progress = statusCell.querySelector(selectors.progressText)
    return { found: true, statusText: '', progressText: progress === null ? '' : textOf(progress) }
  }
  return { found: false, statusText: '', progressText: '' }
})()`
}

/**
 * 读实例状态用到的上下文。
 *
 * 只需要页面通道、等刷新窗口用的时钟与可选的页面就绪等待上限。读状态不写日志、不截图，
 * 所以不要整个 `ConsoleActionContext`。
 */
export type InstanceStatusProbeContext = Pick<ConsoleActionContext, 'channel' | 'clock'> & {
  /** 提供时先等实例列表表格与刷新按钮渲染出来，避免刚导航完的 SPA 页面被误判为改版。 */
  readonly timeoutMs?: number
  /** 调用方的中止信号；等待就绪的轮询会随租约中止及时退出。 */
  readonly abortSignal?: AbortSignal
}

/**
 * 页内直查一次。目标行在页面里返回探针，页面里没有目标行返回 `undefined`。
 *
 * 形状不符即抛 `ConsoleParseError`：那是页面结构变了，不能当成「实例不存在」。
 */
async function readInstanceStatusOnce(
  channel: ConsoleChannel,
  instanceId: string,
): Promise<InstanceStatusProbe | undefined> {
  const raw = await channel.evaluate<unknown>(buildReadInstanceStatusScript(instanceId))
  if (typeof raw !== 'object' || raw === null) {
    throw new ConsoleParseError('读取实例状态失败：页内求值没有返回对象。')
  }
  const record = raw as Record<string, unknown>
  if (record['found'] !== true) {
    return undefined
  }
  const statusText = record['statusText']
  const progressText = record['progressText']
  if (typeof statusText !== 'string' || typeof progressText !== 'string') {
    throw new ConsoleParseError('读取实例状态失败：状态字段不是字符串。')
  }
  const statusRaw = statusText.length > 0 ? statusText : progressText
  if (statusRaw.length === 0) {
    throw new ConsoleParseError(
      `实例 ${instanceId} 的状态格是空的：页面结构可能已变，不能把空状态当成运行中。`,
    )
  }
  return { instanceId, status: normalizeStatusText(statusRaw), statusRaw }
}

/**
 * 读一个实例的状态。
 *
 * 判据（缺口 3.2）：控制台实例列表不自动刷新，页面可能停在上一份数据上。
 * `switch` 之后紧接着 `shell` 时，页面 URL 已是实例列表，`goto` 变成空操作，
 * 页内直查读到的是切换前渲染的旧 DOM。旧 DOM 里没有目标行，实例实际还在。
 *
 * 处理：读不到目标行时先点刷新按钮再读，最多重读
 * `INSTANCE_STATUS_MISS_REFRESH_ATTEMPTS` 次。全部重读都读不到才抛
 * `InstanceNotFoundError`。重读耗尽前不报错，也不猜「大概已开机」。
 *
 * 不吞真错误：页内求值抛错、返回形状不符、状态格为空一律立即抛 `ConsoleParseError`，
 * 不进入重读。
 */
export async function readInstanceStatus(
  context: InstanceStatusProbeContext,
  instanceId: string,
): Promise<InstanceStatusProbe> {
  const clock = context.clock ?? systemClock
  const deadlineMs = context.timeoutMs === undefined ? null : clock.now() + context.timeoutMs
  const remaining = (phase: string): number => {
    if (deadlineMs === null) {
      return INSTANCE_STATUS_REFRESH_SETTLE_MS
    }
    const left = deadlineMs - clock.now()
    if (left <= 0) {
      throw new ConsoleParseError(
        `读取实例状态在 ${String(context.timeoutMs)}ms 内未完成（等待阶段：${phase}）。`,
      )
    }
    return left
  }
  if (context.timeoutMs !== undefined) {
    // 刚导航到列表页时 SPA 还在渲染，表格与刷新按钮尚未挂载；
    // 先等它们出现与列表数据就绪，再直查行状态，避免把加载中间态误报成页面改版。
    await context.channel.waitFor(INSTANCE_LIST.table, remaining('等待表格'))
    await context.channel.waitFor(INSTANCE_LIST.refreshButton, remaining('等待刷新按钮'))
    await waitForInstanceListReady(
      context.channel,
      clock,
      remaining('等待列表就绪'),
      context.abortSignal,
    )
  }
  for (let attempt = 0; ; attempt += 1) {
    const probe = await readInstanceStatusOnce(context.channel, instanceId)
    if (probe !== undefined) {
      return probe
    }
    if (attempt >= INSTANCE_STATUS_MISS_REFRESH_ATTEMPTS) {
      throw new InstanceNotFoundError(instanceId)
    }
    await refreshInstanceList(
      context.channel,
      clock,
      INSTANCE_STATUS_REFRESH_SETTLE_MS,
      deadlineMs === null
        ? REFRESH_RESPONSE_TIMEOUT_MS
        : Math.min(REFRESH_RESPONSE_TIMEOUT_MS, remaining('等待刷新响应')),
    )
    if (deadlineMs !== null) {
      await waitForInstanceListReady(
        context.channel,
        clock,
        remaining('刷新后等待列表就绪'),
        context.abortSignal,
      )
    }
  }
}

/**
 * 无卡模式的标记文字。
 *
 * 实测（2026-11-26 真机）：无卡模式实例的状态格 `.gpuTips` 写 `无卡模式`。
 * 有卡运行实例该元素为空；有卡已关机实例写 `GPU充足`。
 */
export const NO_GPU_TIP_TEXT = '无卡模式'

/** 已关机且主机有空闲 GPU 的标记文字。 */
export const GPU_AVAILABLE_TIP_TEXT = 'GPU充足'

/**
 * 判定实例本次开机的形态：`true` 无卡，`false` 有卡，`null` 读不到。
 *
 * 实测标记文字（2026-11-26、2026-12-03 真机）：
 *
 * | 形态 | 状态 | 状态格标记 |
 * |---|---|---|
 * | 无卡 | 运行中 / 开机中 | `无卡模式` |
 * | 有卡 | 运行中 | 无标记（它正占着 GPU，控制台不再提示空闲） |
 * | 有卡 | 已关机 | `GPU充足`（主机还有空闲卡）或空 |
 *
 * 判据：
 * 1. 先读标记文字，不读状态词。无卡开机中的状态词也是 `开机中`，与有卡完全相同。
 * 2. 运行中没有 `无卡模式` 标记时有卡。控制台只在无卡运行实例上打这个标记；
 *    不这样判，切换形态开机后永远读不到形态，会把成功的切换判成不一致。
 * 3. 其余情况返回 `null`：已关机且没有 `GPU充足` 时，看不出那台主机的卡被谁占着，不猜。
 */
export function detectNoGpuMode(gpuTipsText: string, status: InstanceStatus): boolean | null {
  const tips = gpuTipsText.replace(/\s+/g, '')
  if (tips.includes(NO_GPU_TIP_TEXT)) {
    return true
  }
  if (tips.includes(GPU_AVAILABLE_TIP_TEXT)) {
    return false
  }
  if (status === 'running') {
    return false
  }
  return null
}
