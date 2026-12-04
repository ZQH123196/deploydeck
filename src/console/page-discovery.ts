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

function readStringField(source: unknown, key: string): string | undefined {
  if (typeof source !== 'object' || source === null) {
    return undefined
  }
  const value = (source as Record<string, unknown>)[key]
  return typeof value === 'string' ? value : undefined
}

/** 真实发现端点：`/json/list`、`/json/new`、`/json/close`、`/json/version`。 */
export function createHttpDiscovery(debugBaseUrl: string): CdpDiscovery {
  return {
    listPages: async () => {
      const response = await fetch(`${debugBaseUrl}/json/list`)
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
      // Chrome 只接受 PUT，且地址参数是裸 query string。
      const response = await fetch(`${debugBaseUrl}/json/new?${encodeURIComponent(url)}`, {
        method: 'PUT',
      })
      if (!response.ok) {
        throw new BrowserChannelError(
          `新建页面标签失败：HTTP ${String(response.status)}（${await response.text()}）`,
        )
      }
      const page = parsePageTarget(await response.json())
      if (page === undefined) {
        throw new BrowserChannelError('新建页面标签的响应缺少 webSocketDebuggerUrl')
      }
      return page
    },
    closePage: async (id) => {
      // `/json/close/<id>` 是 Chrome 的既有端点，返回纯文本；关不掉的常见原因是页面已不存在。
      const response = await fetch(`${debugBaseUrl}/json/close/${encodeURIComponent(id)}`)
      if (!response.ok && response.status !== 404) {
        throw new BrowserChannelError(
          `关闭页面标签失败：HTTP ${String(response.status)}（${id}）`,
        )
      }
    },
    browserWebSocketUrl: async () => {
      const response = await fetch(`${debugBaseUrl}/json/version`)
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
