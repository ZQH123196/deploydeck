/**
 * CDP 的 HTTP 发现端点。
 *
 * 只做三件事：列页面、建页面、关页面，外加取浏览器级连接地址。
 * 这些是浏览器提供的 HTTP 接口，与通道实现无关：换掉驱动层之后仍然要用它
 * 回答「浏览器里有哪些页面」。测试用假实现，不连真实浏览器。
 */

import { BrowserChannelError } from '../errors.js'
import type { CdpPageTarget } from './page-scripts.js'

export type { CdpPageTarget }

/** CDP 发现端点里的页面标签。 */
export interface CdpDiscovery {
  listPages(): Promise<readonly CdpPageTarget[]>
  createPage(url: string): Promise<CdpPageTarget>
  /** 关掉一个标签页。标签页不存在视为已关闭。 */
  closePage(id: string): Promise<void>
  /** 浏览器级 CDP 连接地址。连浏览器用它，不用页面级地址。 */
  browserWebSocketUrl(): Promise<string>
}

function parsePageTarget(raw: unknown): CdpPageTarget | undefined {
  if (typeof raw !== 'object' || raw === null) {
    return undefined
  }
  const record = raw as Record<string, unknown>
  const id = record['id']
  const url = record['url']
  const webSocketDebuggerUrl = record['webSocketDebuggerUrl']
  if (typeof id !== 'string' || typeof url !== 'string' || typeof webSocketDebuggerUrl !== 'string') {
    return undefined
  }
  return { id, url, webSocketDebuggerUrl }
}

function isPageEntry(raw: unknown): boolean {
  if (typeof raw !== 'object' || raw === null) {
    return false
  }
  const record = raw as Record<string, unknown>
  return record['type'] === 'page'
}

/** 读浏览器级 CDP 地址。开页、关页要用它。 */
async function browserWebSocketUrlOf(debugBaseUrl: string): Promise<string> {
  const response = await fetch(`${debugBaseUrl}/json/version`, {
    signal: AbortSignal.timeout(CDP_HTTP_TIMEOUT_MS),
  })
  if (!response.ok) {
    throw new BrowserChannelError(`读取 CDP 浏览器地址失败：HTTP ${String(response.status)}`)
  }
  const url = readStringField(await response.json(), 'webSocketDebuggerUrl')
  if (url === undefined) {
    throw new BrowserChannelError('CDP 浏览器地址缺失 webSocketDebuggerUrl')
  }
  return url
}

/**
 * 在浏览器级 CDP 端点上发一条命令。
 *
 * 只用于开页、关页：这两件事不落在页面里，页面对象管不到。连接用完即关。
 */
async function sendBrowserCommand(
  webSocketDebuggerUrl: string,
  method: string,
  params: Record<string, unknown>,
  timeoutMs = 15_000,
): Promise<Record<string, unknown>> {
  const socket = new WebSocket(webSocketDebuggerUrl)
  try {
    return await new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new BrowserChannelError(`浏览器命令超时：${method}`))
      }, timeoutMs)
      socket.addEventListener('open', () => {
        socket.send(JSON.stringify({ id: 1, method, params }))
      })
      socket.addEventListener('message', (event) => {
        const text = typeof event.data === 'string' ? event.data : String(event.data)
        const frame = JSON.parse(text) as Record<string, unknown>
        if (typeof frame['id'] !== 'number') {
          return
        }
        clearTimeout(timer)
        const error = frame['error']
        if (error !== undefined) {
          reject(new BrowserChannelError(`浏览器命令失败：${method}（${JSON.stringify(error)}）`))
          return
        }
        const result = frame['result']
        resolve(typeof result === 'object' && result !== null ? (result as Record<string, unknown>) : {})
      })
      socket.addEventListener('error', () => {
        clearTimeout(timer)
        reject(new BrowserChannelError(`浏览器命令连接失败：${method}`))
      })
    })
  } finally {
    socket.close()
  }
}

/**
 * 等新建的标签页出现在清单里。
 *
 * `Target.createTarget` 返回时标签页可能还没进 `/json/list`，直接读会读不到。
 */
async function waitForTarget(
  debugBaseUrl: string,
  targetId: string,
  timeoutMs = 10_000,
): Promise<CdpPageTarget | undefined> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${debugBaseUrl}/json/list`, {
        signal: AbortSignal.timeout(Math.min(CDP_HTTP_TIMEOUT_MS, timeoutMs)),
      })
      if (response.ok) {
        const payload: unknown = await response.json()
        if (Array.isArray(payload)) {
          for (const entry of payload) {
            const page = parsePageTarget(entry)
            if (page !== undefined && page.id === targetId) {
              return page
            }
          }
        }
      }
    } catch {
      // 单次清单读取超时/断开：继续轮询，到 deadline 仍无结果返回 undefined。
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 100)
    })
  }
  return undefined
}

function readStringField(source: unknown, key: string): string | undefined {
  if (typeof source !== 'object' || source === null) {
    return undefined
  }
  const value = (source as Record<string, unknown>)[key]
  return typeof value === 'string' ? value : undefined
}

/** CDP HTTP 端点单次请求超时，毫秒。避免浏览器卡死时服务启动/清理请求永久挂起。 */
const CDP_HTTP_TIMEOUT_MS = 15_000

/** 真实发现端点：`/json/list`、`/json/new`、`/json/close`、`/json/version`。 */
export function createHttpDiscovery(debugBaseUrl: string): CdpDiscovery {
  return {
    listPages: async () => {
      const response = await fetch(`${debugBaseUrl}/json/list`, {
        signal: AbortSignal.timeout(CDP_HTTP_TIMEOUT_MS),
      })
      if (!response.ok) {
        throw new BrowserChannelError(`读取 CDP 页面清单失败：HTTP ${String(response.status)}`)
      }
      const payload: unknown = await response.json()
      if (!Array.isArray(payload)) {
        throw new BrowserChannelError(`CDP 页面清单不是数组：${JSON.stringify(payload)}`)
      }
      const pages: CdpPageTarget[] = []
      for (const entry of payload) {
        const page = parsePageTarget(entry)
        if (page !== undefined && isPageEntry(entry)) {
          pages.push(page)
        }
      }
      return pages
    },
    createPage: async (url) => {
      // 走浏览器级 CDP 而不是 HTTP 的 `/json/new`：后者会把新标签页切到前台，
      // 连带把最小化的窗口还原到桌面。「窗口全程最小化」是硬判据，不能碰。
      const created = await sendBrowserCommand(
        await browserWebSocketUrlOf(debugBaseUrl),
        'Target.createTarget',
        { url, background: true },
      )
      const id = created['targetId']
      if (typeof id !== 'string') {
        throw new BrowserChannelError('新建页面标签没有返回 targetId')
      }
      const target = await waitForTarget(debugBaseUrl, id)
      if (target === undefined) {
        throw new BrowserChannelError(`新建的页面标签没有出现在清单里：${id}`)
      }
      return target
    },
    closePage: async (id) => {
      // `/json/close/<id>` 是 Chrome 的既有端点，返回纯文本；关不掉的常见原因是页面已不存在。
      const response = await fetch(`${debugBaseUrl}/json/close/${encodeURIComponent(id)}`, {
        signal: AbortSignal.timeout(CDP_HTTP_TIMEOUT_MS),
      })
      if (!response.ok && response.status !== 404) {
        throw new BrowserChannelError(
          `关闭页面标签失败：HTTP ${String(response.status)}（${id}）`,
        )
      }
    },
    browserWebSocketUrl: async () => {
      const response = await fetch(`${debugBaseUrl}/json/version`, {
        signal: AbortSignal.timeout(CDP_HTTP_TIMEOUT_MS),
      })
      if (!response.ok) {
        throw new BrowserChannelError(
          `读取 CDP 浏览器地址失败：HTTP ${String(response.status)}`,
        )
      }
      const url = readStringField(await response.json(), 'webSocketDebuggerUrl')
      if (url === undefined) {
        throw new BrowserChannelError('CDP 浏览器地址缺失 webSocketDebuggerUrl')
      }
      return url
    },
  }
}
