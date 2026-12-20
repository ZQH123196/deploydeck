import type { CdpDiscovery, CdpPageTarget } from '../console/page-discovery.js'
import { isConsoleDomainUrl, isSameConsoleUrl } from '../console/console-url.js'

/**
 * 安全回收专用 Chrome 里的重复 AutoDL 控制台标签页。
 *
 * 判据：
 * 1. 只关闭「专用 Chrome 内」「匹配控制台域名」「不是服务持有的页面 id」的标签页。
 * 2. 其它域名、`about:blank`、`chrome://` 等页面一律不碰。
 * 3. 服务持有页面之外唯一需要再排除的是被活跃租约占用的页面；调用方必须在页面协调器
 *    租约内调用本模块（服务启动时与 `POST /v1/pages/cleanup` 都先取租约），
 *    因此有动作在跑时不会关闭任何页面。
 * 4. `dryRun=true` 只返回候选清单，不关闭任何页面。
 */

export interface CleanupPageEntry {
  readonly id: string
  readonly url: string
}

export interface CleanupPageFailure extends CleanupPageEntry {
  readonly error: string
}

export interface ConsolePageCleanupResult {
  readonly dryRun: boolean
  readonly chromeRunning: boolean
  readonly servicePageId: string | null
  readonly totalPages: number
  /** 匹配控制台域名、将被回收（或已回收）的重复页面。 */
  readonly duplicates: readonly CleanupPageEntry[]
  /** 实际关闭成功的页面；dryRun=true 时始终为空。 */
  readonly closed: readonly CleanupPageEntry[]
  /** 关闭失败的页面，失败不中断其它页面回收。 */
  readonly failed: readonly CleanupPageFailure[]
}

export interface ConsolePageCleanupInput {
  readonly consoleUrl: string
  readonly servicePageId: string | null
  readonly dryRun: boolean
  readonly listPages: () => Promise<readonly CdpPageTarget[]>
  readonly closePage: (id: string) => Promise<void>
}

/** 只列页面，不关闭。列表读取失败按 Chrome 未运行处理（与 `/v1/pages` 判据一致）。 */
async function listPagesOrEmpty(
  listPages: () => Promise<readonly CdpPageTarget[]>,
): Promise<{ readonly chromeRunning: boolean; readonly pages: readonly CdpPageTarget[] }> {
  try {
    return { chromeRunning: true, pages: await listPages() }
  } catch {
    return { chromeRunning: false, pages: [] }
  }
}

export async function cleanupDuplicateConsolePages(
  input: ConsolePageCleanupInput,
): Promise<ConsolePageCleanupResult> {
  const listed = await listPagesOrEmpty(input.listPages)
  if (!listed.chromeRunning) {
    return {
      dryRun: input.dryRun,
      chromeRunning: false,
      servicePageId: input.servicePageId,
      totalPages: 0,
      duplicates: [],
      closed: [],
      failed: [],
    }
  }

  // 只认控制台域名、且不是服务持有的那一页。servicePageId 为空时没有任何页面受保护，
  // 此时不做回收，避免把唯一可复用的控制台标签页关掉。
  const duplicates: CdpPageTarget[] = []
  if (input.servicePageId !== null) {
    for (const page of listed.pages) {
      if (page.id === input.servicePageId) {
        continue
      }
      if (!isConsoleDomainUrl(page.url, input.consoleUrl)) {
        continue
      }
      duplicates.push(page)
    }
  }

  const duplicateEntries: CleanupPageEntry[] = duplicates.map((page) => ({
    id: page.id,
    url: page.url,
  }))
  if (input.dryRun) {
    return {
      dryRun: true,
      chromeRunning: true,
      servicePageId: input.servicePageId,
      totalPages: listed.pages.length,
      duplicates: duplicateEntries,
      closed: [],
      failed: [],
    }
  }

  const closed: CleanupPageEntry[] = []
  const failed: CleanupPageFailure[] = []
  for (const page of duplicates) {
    try {
      await input.closePage(page.id)
      closed.push({ id: page.id, url: page.url })
    } catch (error: unknown) {
      failed.push({
        id: page.id,
        url: page.url,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
  return {
    dryRun: false,
    chromeRunning: true,
    servicePageId: input.servicePageId,
    totalPages: listed.pages.length,
    duplicates: duplicateEntries,
    closed,
    failed,
  }
}

export interface ResolveServicePageInput {
  readonly pages: readonly CdpPageTarget[]
  readonly consoleUrl: string
  readonly persistedPageId: string | null
}

/**
 * 取当前有效的服务页面 id。
 *
 * 顺序：持久化 id 仍在页面清单里 → 认领地址匹配的控制台页 → 认领任意控制台域名页 → null。
 * 返回 `adopted` 表示是否需要写回持久化记录。
 */
export function resolveServicePageId(
  input: ResolveServicePageInput,
): { readonly servicePageId: string | null; readonly adopted: boolean } {
  if (input.persistedPageId !== null) {
    const pinned = input.pages.find((page) => page.id === input.persistedPageId)
    if (pinned !== undefined) {
      return { servicePageId: pinned.id, adopted: false }
    }
  }
  const consolePages = input.pages.filter((page) =>
    isConsoleDomainUrl(page.url, input.consoleUrl),
  )
  const match =
    consolePages.find((page) => isSameConsoleUrl(page.url, input.consoleUrl)) ??
    consolePages[0]
  if (match === undefined) {
    return { servicePageId: null, adopted: false }
  }
  return { servicePageId: match.id, adopted: match.id !== input.persistedPageId }
}

/** 从 CDP 发现端点做一次启动期认领 + 回收（不导航、不新建页面）。 */
export async function recoverServicePagesOnStartup(options: {
  readonly consoleUrl: string
  readonly persistedPageId: string | null
  readonly discovery: Pick<CdpDiscovery, 'listPages' | 'closePage'>
  readonly dryRun?: boolean
}): Promise<{
  readonly chromeRunning: boolean
  readonly servicePageId: string | null
  readonly adopted: boolean
  readonly cleanup: ConsolePageCleanupResult
}> {
  const listed = await listPagesOrEmpty(options.discovery.listPages)
  if (!listed.chromeRunning) {
    return {
      chromeRunning: false,
      servicePageId: options.persistedPageId,
      adopted: false,
      cleanup: {
        dryRun: options.dryRun ?? false,
        chromeRunning: false,
        servicePageId: options.persistedPageId,
        totalPages: 0,
        duplicates: [],
        closed: [],
        failed: [],
      },
    }
  }
  const resolved = resolveServicePageId({
    pages: listed.pages,
    consoleUrl: options.consoleUrl,
    persistedPageId: options.persistedPageId,
  })
  const cleanup = await cleanupDuplicateConsolePages({
    consoleUrl: options.consoleUrl,
    servicePageId: resolved.servicePageId,
    dryRun: options.dryRun ?? false,
    listPages: async () => listed.pages,
    closePage: options.discovery.closePage,
  })
  return {
    chromeRunning: true,
    servicePageId: resolved.servicePageId,
    adopted: resolved.adopted,
    cleanup,
  }
}
