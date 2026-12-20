import { describe, expect, it, vi } from 'vitest'
import type { CdpPageTarget } from '../console/page-discovery.js'
import { isConsoleDomainUrl, isSameConsoleUrl } from '../console/console-url.js'
import { selectConsolePageTarget } from '../console/console-page-claim.js'
import {
  cleanupDuplicateConsolePages,
  recoverServicePagesOnStartup,
  resolveServicePageId,
} from './page-cleanup.js'

const CONSOLE_URL = 'https://www.autodl.com/console/instance/list'

function page(id: string, url: string): CdpPageTarget {
  return { id, url, webSocketDebuggerUrl: `ws://127.0.0.1:9222/devtools/page/${id}` }
}

describe('控制台域名判定与已有页面认领', () => {
  it('只认控制台域名及其子域，不认其它域名、空白页与内部页', () => {
    expect(isConsoleDomainUrl(CONSOLE_URL, CONSOLE_URL)).toBe(true)
    expect(isConsoleDomainUrl('https://www.autodl.com/console/image?_random_=1', CONSOLE_URL)).toBe(true)
    expect(isConsoleDomainUrl('https://autodl.com/console/instance/list', CONSOLE_URL)).toBe(true)
    expect(isConsoleDomainUrl('https://console.autodl.com/x', CONSOLE_URL)).toBe(true)
    expect(isConsoleDomainUrl('https://evil-autodl.com/console/instance/list', CONSOLE_URL)).toBe(false)
    expect(isConsoleDomainUrl('https://autodl.com.evil.test/', CONSOLE_URL)).toBe(false)
    expect(isConsoleDomainUrl('https://example.com/', CONSOLE_URL)).toBe(false)
    expect(isConsoleDomainUrl('about:blank', CONSOLE_URL)).toBe(false)
    expect(isConsoleDomainUrl('chrome://newtab/', CONSOLE_URL)).toBe(false)
    // 回环/单标签主机按 origin（含端口）比对，不把同机其它端口误认成控制台。
    expect(
      isConsoleDomainUrl('http://127.0.0.1:9222/console/instance/list', 'http://127.0.0.1:9222/console/instance/list'),
    ).toBe(true)
    expect(
      isConsoleDomainUrl('http://127.0.0.1:9999/console/instance/list', 'http://127.0.0.1:9222/console/instance/list'),
    ).toBe(false)
    expect(
      isConsoleDomainUrl('http://localhost:9999/console/instance/list', 'http://localhost:9222/console/instance/list'),
    ).toBe(false)
  })

  it('优先复用钉住的页面；失效时认领地址匹配的控制台页，再认领任意控制台页', () => {
    const pro = page('PRO', 'https://www.autodl.com/console/instance/pro/list')
    const list = page('LIST', `https://www.autodl.com/console/instance/list?_random_=123`)
    const other = page('OTHER', 'https://example.com/')
    expect(selectConsolePageTarget([pro, list, other], CONSOLE_URL, 'PRO')?.id).toBe('PRO')
    expect(
      selectConsolePageTarget([other, pro, list], CONSOLE_URL, 'MISSING')?.id,
    ).toBe('LIST')
    expect(
      selectConsolePageTarget(
        [other, page('PRO', 'https://www.autodl.com/console/instance/pro/list')],
        CONSOLE_URL,
        'MISSING',
      )?.id,
    ).toBe('PRO')
    expect(selectConsolePageTarget([other, page('BLANK', 'about:blank')], CONSOLE_URL, 'MISSING')).toBeUndefined()
  })
})

describe('重复控制台标签页安全回收', () => {
  const pages = [
    page('SERVICE', 'https://www.autodl.com/console/instance/list'),
    page('DUP-1', 'https://www.autodl.com/console/instance/list?_random_=1'),
    page('DUP-2', 'https://www.autodl.com/console/image'),
    page('OTHER-DOMAIN', 'https://example.com/keep-me'),
    page('BLANK', 'about:blank'),
  ]

  it('dryRun 只返回候选，不关闭任何页面', async () => {
    const closePage = vi.fn(async () => undefined)
    const result = await cleanupDuplicateConsolePages({
      consoleUrl: CONSOLE_URL,
      servicePageId: 'SERVICE',
      dryRun: true,
      listPages: async () => pages,
      closePage,
    })
    expect(result.chromeRunning).toBe(true)
    expect(result.totalPages).toBe(5)
    expect(result.duplicates.map((entry) => entry.id)).toEqual(['DUP-1', 'DUP-2'])
    expect(result.closed).toEqual([])
    expect(closePage).not.toHaveBeenCalled()
  })

  it('只关闭同域名、非服务页的重复标签页，不碰其它域名与空白页', async () => {
    const closedIds: string[] = []
    const result = await cleanupDuplicateConsolePages({
      consoleUrl: CONSOLE_URL,
      servicePageId: 'SERVICE',
      dryRun: false,
      listPages: async () => pages,
      closePage: async (id) => {
        closedIds.push(id)
      },
    })
    expect(closedIds).toEqual(['DUP-1', 'DUP-2'])
    expect(result.closed.map((entry) => entry.id)).toEqual(['DUP-1', 'DUP-2'])
    expect(result.failed).toEqual([])
  })

  it('没有服务页面 id 时不做回收，避免误关唯一标签页', async () => {
    const closePage = vi.fn(async () => undefined)
    const result = await cleanupDuplicateConsolePages({
      consoleUrl: CONSOLE_URL,
      servicePageId: null,
      dryRun: false,
      listPages: async () => pages,
      closePage,
    })
    expect(result.duplicates).toEqual([])
    expect(closePage).not.toHaveBeenCalled()
  })

  it('Chrome 未运行时返回 chromeRunning=false 空结果；单个关闭失败不阻断其它页面', async () => {
    await expect(
      cleanupDuplicateConsolePages({
        consoleUrl: CONSOLE_URL,
        servicePageId: 'SERVICE',
        dryRun: false,
        listPages: async () => {
          throw new Error('connect ECONNREFUSED')
        },
        closePage: async () => undefined,
      }),
    ).resolves.toMatchObject({ chromeRunning: false, duplicates: [], closed: [] })

    const result = await cleanupDuplicateConsolePages({
      consoleUrl: CONSOLE_URL,
      servicePageId: 'SERVICE',
      dryRun: false,
      listPages: async () => pages,
      closePage: async (id) => {
        if (id === 'DUP-1') {
          throw new Error('页面已不存在')
        }
      },
    })
    expect(result.closed.map((entry) => entry.id)).toEqual(['DUP-2'])
    expect(result.failed).toHaveLength(1)
    expect(result.failed[0]?.id).toBe('DUP-1')
  })
})

describe('启动期认领与回收', () => {
  it('持久化 id 失效时认领地址匹配的控制台页（忽略 _random_）并回收其余重复页', async () => {
    const pages = [
      page('PRO', 'https://www.autodl.com/console/instance/pro/list'),
      page('LIST', `https://www.autodl.com/console/instance/list?_random_=99`),
      page('DUP', 'https://www.autodl.com/console/instance/list'),
      page('OTHER', 'https://example.com/'),
    ]
    const closed: string[] = []
    const result = await recoverServicePagesOnStartup({
      consoleUrl: CONSOLE_URL,
      persistedPageId: 'GONE',
      discovery: {
        listPages: async () => pages,
        closePage: async (id) => {
          closed.push(id)
        },
      },
    })
    expect(result).toMatchObject({ chromeRunning: true, servicePageId: 'LIST', adopted: true })
    expect(isSameConsoleUrl(pages[1]!.url, CONSOLE_URL)).toBe(true)
    expect(closed.sort()).toEqual(['DUP', 'PRO'])
    expect(result.cleanup.servicePageId).toBe('LIST')
  })

  it('持久化 id 仍在时保留它并清理其它同域标签页', async () => {
    const pages = [
      page('PERSISTED', 'https://www.autodl.com/console/instance/list'),
      page('DUP', 'https://www.autodl.com/console/image'),
      page('OTHER', 'https://example.com/'),
    ]
    const closed: string[] = []
    const result = await recoverServicePagesOnStartup({
      consoleUrl: CONSOLE_URL,
      persistedPageId: 'PERSISTED',
      discovery: {
        listPages: async () => pages,
        closePage: async (id) => {
          closed.push(id)
        },
      },
    })
    expect(result).toMatchObject({
      chromeRunning: true,
      servicePageId: 'PERSISTED',
      adopted: false,
    })
    expect(closed).toEqual(['DUP'])
  })

  it('resolveServicePageId 对持久化 id 有效且无重复时保持 adopted=false', () => {
    expect(
      resolveServicePageId({
        pages: [page('P1', CONSOLE_URL)],
        consoleUrl: CONSOLE_URL,
        persistedPageId: 'P1',
      }),
    ).toEqual({ servicePageId: 'P1', adopted: false })
  })
})
