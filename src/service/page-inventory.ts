/**
 * 浏览器标签页清单。
 *
 * 判据（ADR-0005 第 6 条）：`pages` 只读，不导航、不新建、不关页。
 * 它直接读 CDP 的 `/json/list`，不经通道，因此不消耗控制台访问额度。
 *
 * 「是否前台」不提供：CDP 的页面清单里没有前台标记，编一个出来等于给假事实。
 * 给出的是 `servicePage`：这一页是不是服务持有的那一页。
 */

export interface ConsolePageSummary {
  readonly id: string
  readonly url: string
  readonly title: string
  /** 是不是服务持有的控制台页面。 */
  readonly servicePage: boolean
}

export interface ConsolePageInventory {
  /** Chrome 是否在跑。没在跑时 `pages` 为空。 */
  readonly chromeRunning: boolean
  readonly pages: readonly ConsolePageSummary[]
}

export interface ReadConsolePagesOptions {
  /** CDP 的 HTTP 端点，例如 `http://127.0.0.1:9222`。 */
  readonly debugBaseUrl: string
  /** 服务持有的页面 id。没有时为 null。 */
  readonly servicePageId: string | null
}

export async function readConsolePages(
  options: ReadConsolePagesOptions,
): Promise<ConsolePageInventory> {
  let payload: unknown
  try {
    const response = await fetch(`${options.debugBaseUrl}/json/list`)
    if (!response.ok) {
      return { chromeRunning: false, pages: [] }
    }
    payload = await response.json()
  } catch {
    // 连不上就是不在于：Chrome 没起、端口没开，两种情况对读者是同一件事。
    return { chromeRunning: false, pages: [] }
  }
  if (!Array.isArray(payload)) {
    return { chromeRunning: true, pages: [] }
  }

  const pages: ConsolePageSummary[] = []
  for (const entry of payload) {
    if (typeof entry !== 'object' || entry === null) {
      continue
    }
    const record = entry as Record<string, unknown>
    if (record['type'] !== 'page') {
      continue
    }
    const id = record['id']
    const url = record['url']
    if (typeof id !== 'string' || typeof url !== 'string') {
      continue
    }
    const title = typeof record['title'] === 'string' ? record['title'] : ''
    pages.push({ id, url, title, servicePage: id === options.servicePageId })
  }
  return { chromeRunning: true, pages }
}
