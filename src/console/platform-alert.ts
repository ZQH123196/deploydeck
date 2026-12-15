import { PlatformMaintenanceError, HumanRequiredError, ConsoleParseError } from '../errors.js'
import { jsString } from './dom.js'
import type { ConsoleChannel } from './ports.js'
import { MESSAGE_BOX } from './selectors.js'

/**
 * 控制台阻断弹窗识别。
 *
 * 判据（2026-12-16 真机）：AutoDL 克隆功能维护时，点击「克隆实例新」不会打开克隆对话框，
 * 而是弹出 `.el-message-box`：「服务器下架维护 / 抱歉，服务器正在检修维护，请稍后重试」。
 * 旧实现只轮询目标对话框，盲等 120 秒后报通用 CONSOLE_PARSE_FAILED，掩盖了平台维护根因。
 *
 * 这里统一识别可见的阻断弹窗：
 * - 任意 `.el-message-box`（维护文案 -> PLATFORM_MAINTENANCE；其他文案 -> HUMAN_REQUIRED）；
 * - `.el-message` / `.el-notification` 中命中维护文案的提示（正常成功/警告 toast 不拦）。
 */

export const PLATFORM_MAINTENANCE_PHRASES: readonly string[] = [
    '服务器下架维护',
    '服务器正在检修维护',
    '检修维护',
    '请稍后重试',
]

export type BlockingAlertKind = 'message-box' | 'message' | 'notification'

export interface VisibleBlockingAlert {
    readonly kind: BlockingAlertKind
    readonly title: string
    readonly text: string
}

/** 读取当前可见的阻断弹窗/维护提示。只读，不改页面。 */
export function buildVisibleBlockingAlertScript(): string {
    return `(() => {
  const clean = (text) => (text || '').replace(/\\s+/g, ' ').trim()
  const isVisible = (element) => {
    const rect = element.getBoundingClientRect()
    return rect.width > 0 && rect.height > 0
  }
  const alerts = []
  for (const box of [...document.querySelectorAll(${jsString(MESSAGE_BOX.root)})].filter(isVisible)) {
    const title = box.querySelector(${jsString(MESSAGE_BOX.title)})
    alerts.push({
      kind: 'message-box',
      title: title === null ? '' : clean(title.innerText),
      text: clean(box.innerText),
    })
  }
  const notices = [...document.querySelectorAll('.el-message, .el-notification')].filter(isVisible)
  for (const notice of notices) {
    const kind = notice.classList.contains('el-notification') ? 'notification' : 'message'
    const title = notice.querySelector('.el-notification__title, .el-message__content')
    alerts.push({
      kind,
      title: title === null ? '' : clean(title.innerText),
      text: clean(notice.innerText),
    })
  }
  return { pageTitle: (document.title || '').trim(), alerts }
})()`
}

function readString(value: unknown, description: string): string {
    if (typeof value !== 'string') {
        throw new ConsoleParseError(`${description} 不是字符串：${JSON.stringify(value)}`)
    }
    return value
}

export interface VisibleBlockingAlertSnapshot {
    readonly pageTitle: string
    readonly alerts: readonly VisibleBlockingAlert[]
}

export function parseVisibleBlockingAlerts(raw: unknown): VisibleBlockingAlertSnapshot {
    if (typeof raw !== 'object' || raw === null) {
        throw new ConsoleParseError(`阻断弹窗读数不是对象：${JSON.stringify(raw)}`)
    }
    const record = raw as Record<string, unknown>
    const pageTitle = record['pageTitle'] === undefined ? '' : readString(record['pageTitle'], '页面标题')
    if (!Array.isArray(record['alerts'])) {
        throw new ConsoleParseError(`阻断弹窗读数的 alerts 不是数组：${JSON.stringify(raw)}`)
    }
    const alerts = record['alerts'].map((item, index): VisibleBlockingAlert => {
        if (typeof item !== 'object' || item === null) {
            throw new ConsoleParseError(`阻断弹窗第 ${index} 项不是对象：${JSON.stringify(item)}`)
        }
        const entry = item as Record<string, unknown>
        const kind = entry['kind']
        if (kind !== 'message-box' && kind !== 'message' && kind !== 'notification') {
            throw new ConsoleParseError(`阻断弹窗第 ${index} 项 kind 非法：${JSON.stringify(kind)}`)
        }
        return {
            kind,
            title: readString(entry['title'], `阻断弹窗第 ${index} 项 title`),
            text: readString(entry['text'], `阻断弹窗第 ${index} 项 text`),
        }
    })
    return { pageTitle, alerts }
}

export function isPlatformMaintenanceText(text: string): boolean {
    return PLATFORM_MAINTENANCE_PHRASES.some((phrase) => text.includes(phrase))
}

/**
 * 读取页面上的阻断弹窗。页面求值失败不在这里吞掉；调用方按自己的容错边界处理。
 */
export async function readVisibleBlockingAlerts(
    channel: ConsoleChannel,
): Promise<VisibleBlockingAlertSnapshot> {
    return parseVisibleBlockingAlerts(
        await channel.evaluate<unknown>(buildVisibleBlockingAlertScript()),
    )
}

export function blockingAlertError(alert: VisibleBlockingAlert): Error {
    const detail = alert.text.length > 0 ? alert.text : alert.title
    if (isPlatformMaintenanceText(detail)) {
        return new PlatformMaintenanceError(detail)
    }
    if (alert.kind === 'message-box') {
        return new HumanRequiredError(
            `控制台弹出了未识别的弹窗：${detail.length > 0 ? `「${detail}」` : '（无文字）'}。` +
                'deploydeck 不会替你点击，请人工处理后在控制台确认，再重试。',
        )
    }
    // 非维护文案的普通 toast 不阻断流程。
    return new Error('NOT_BLOCKING')
}

/**
 * 遇到阻断弹窗立即抛错：维护文案 -> PLATFORM_MAINTENANCE，其他可见 message-box -> HUMAN_REQUIRED。
 * 正常 toast 不拦。没有弹窗时直接返回。
 */
export async function assertNoBlockingAlert(
    channel: ConsoleChannel,
    actionText: string,
): Promise<void> {
    let snapshot: VisibleBlockingAlertSnapshot
    try {
        snapshot = await readVisibleBlockingAlerts(channel)
    } catch (error: unknown) {
        // 读弹窗只是加速识别，不能在旧页面夹具或求值失败时破坏原有流程。
        if (error instanceof PlatformMaintenanceError) {
            throw error
        }
        return
    }
    for (const alert of snapshot.alerts) {
        const error = blockingAlertError(alert)
        if (error.message === 'NOT_BLOCKING') {
            continue
        }
        if (error instanceof PlatformMaintenanceError) {
            error.message = `${error.message}（动作：${actionText}）`
        } else if (error instanceof HumanRequiredError) {
            error.message = `动作「${actionText}」时${error.message}`
        }
        throw error
    }
}
