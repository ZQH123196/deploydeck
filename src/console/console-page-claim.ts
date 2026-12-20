import type { CdpPageTarget } from './page-scripts.js'
import { isConsoleDomainUrl, isSameConsoleUrl } from './console-url.js'

/**
 * 选出服务持有的控制台页面。
 *
 * 判据：
 * 1. 持久化的页面 id 还在时优先复用它（服务自己那一页）。
 * 2. 页面 id 失效或冷启动时，优先认领专用 Chrome 内已有的 AutoDL 控制台标签页：
 *    先找地址与本次控制台地址一致的（忽略 `_random_` 等既有判据），再找任意控制台域名页面。
 * 3. 不认领其它域名的标签页。
 *
 * 调用方决定是否需要导航：认领到的页面地址不同时，由 `openConsoleSession` 只导航一次。
 */
export function selectConsolePageTarget(
  pages: readonly CdpPageTarget[],
  consoleUrl: string,
  preferredPageId?: string | null,
): CdpPageTarget | undefined {
  if (preferredPageId !== undefined && preferredPageId !== null && preferredPageId.length > 0) {
    const pinned = pages.find((page) => page.id === preferredPageId)
    if (pinned !== undefined) {
      return pinned
    }
  }
  const consolePages = pages.filter((page) => isConsoleDomainUrl(page.url, consoleUrl))
  return (
    consolePages.find((page) => isSameConsoleUrl(page.url, consoleUrl)) ?? consolePages[0]
  )
}
