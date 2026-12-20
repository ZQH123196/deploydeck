/**
 * 宿主机系统剪贴板隔离。
 *
 * 控制台网页部分「复制」按钮先建 textarea 再调用 `document.execCommand('copy')`；
 * 其他页面可能调用 `navigator.clipboard.writeText`。这些动作默认会读写宿主机系统剪贴板，
 * 污染用户当前复制的内容，也把凭据明文留在系统剪贴板里。
 *
 * 本机制只在页面内存里记录要复制的文本：
 * 1. 覆盖 `document.execCommand('copy' | 'cut')`，记录当前输入框的值并返回成功，不调用原函数。
 * 2. 覆盖 `navigator.clipboard.writeText` 与读接口，只读写页面内存，不接触宿主机剪贴板。
 *
 * 脚本幂等：每个文档只安装一次；`readCopiedValueScript` 读一次后立即清空。
 */

export const CLIPBOARD_ISOLATION_MARKER = '/* deploydeck-clipboard-isolation */'

export function buildClipboardIsolationScript(): string {
  return `${CLIPBOARD_ISOLATION_MARKER}
(() => {
  if (window.__deploydeckClipboardIsolationInstalled === true) return true
  window.__deploydeckCopied = null
  const recordCopied = (value) => {
    window.__deploydeckCopied = typeof value === 'string' ? value : String(value ?? '')
  }
  const originalExecCommand = document.execCommand
  document.execCommand = function (...args) {
    const command = typeof args[0] === 'string' ? args[0].toLowerCase() : ''
    if (command === 'copy' || command === 'cut') {
      const active = document.activeElement
      if (active !== null && (active.tagName === 'TEXTAREA' || active.tagName === 'INPUT')) {
        recordCopied(active.value)
      }
      return true
    }
    if (command === 'paste') {
      return false
    }
    return originalExecCommand.apply(this, args)
  }
  const clipboard = navigator.clipboard
  if (clipboard !== undefined && clipboard !== null) {
    Object.defineProperty(clipboard, 'writeText', {
      configurable: true,
      value: async (text) => {
        recordCopied(text)
      },
    })
    Object.defineProperty(clipboard, 'readText', {
      configurable: true,
      value: async () =>
        typeof window.__deploydeckCopied === 'string' ? window.__deploydeckCopied : '',
    })
    Object.defineProperty(clipboard, 'write', {
      configurable: true,
      value: async () => undefined,
    })
    Object.defineProperty(clipboard, 'read', {
      configurable: true,
      value: async () => [],
    })
  }
  window.__deploydeckClipboardIsolationInstalled = true
  return true
})()`
}

/** 读一次页面内存里记录的复制值并立即清空。没有值时返回 null。 */
export function buildReadCopiedValueScript(): string {
  return `(() => {
  const value = window.__deploydeckCopied
  window.__deploydeckCopied = null
  return typeof value === 'string' ? value : null
})()`
}
