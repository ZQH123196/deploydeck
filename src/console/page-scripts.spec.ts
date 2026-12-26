import { describe, expect, it } from 'vitest'
import type { ConsoleChannel } from './ports.js'
import {
  buildHasElementScript,
  buildReadGeometryScript,
  buildReadInputValueScript,
  describeGeometry,
  isClickableGeometry,
  isSameElementRect,
  parsePageGeometry,
  selectPageTarget,
  type CdpPageTarget,
  type PageGeometry,
} from './page-scripts.js'

/**
 * 页面几何判据。
 *
 * 这些函数决定「什么时候可以点」。它们是纯函数，不碰浏览器，所以在这里锁死。
 * 相关的既有事实：
 *
 * 1. 控制台表格比视口宽，右侧操作列默认在视口外。
 * 2. 弹层停在过渡半开状态时 `getBoundingClientRect()` 高度为 0。
 * 3. 滚动落定后可能有亚像素抖动。
 */

const rect = { x: 10, y: 20, width: 100, height: 40 }
const viewport = { width: 1280, height: 800 }

function geometry(overrides: Partial<typeof rect> = {}): PageGeometry {
  return { rect: { ...rect, ...overrides }, viewport }
}

describe('parsePageGeometry', () => {
  it('形状正确时原样返回四个数值与视口', () => {
    expect(parsePageGeometry({ rect, viewport })).toEqual({ rect, viewport })
  })

  it('元素不存在时返回 undefined，不抛错', () => {
    expect(parsePageGeometry(null)).toBeUndefined()
  })

  it('缺少 rect 时抛错，不猜', () => {
    expect(() => parsePageGeometry({ viewport })).toThrow(/缺少 rect/)
  })

  it('数值不是有限数时抛错', () => {
    expect(() => parsePageGeometry({ rect: { ...rect, x: Number.NaN }, viewport })).toThrow(
      /不是有限数字/,
    )
  })
})

describe('isClickableGeometry', () => {
  it('正常的可见元素可点击', () => {
    expect(isClickableGeometry(geometry())).toBe(true)
  })

  it('高度为 0 的元素不可点击：弹层还停在过渡半开状态', () => {
    expect(isClickableGeometry(geometry({ height: 0 }))).toBe(false)
  })

  it('宽度为 0 的元素不可点击', () => {
    expect(isClickableGeometry(geometry({ width: 0 }))).toBe(false)
  })

  it('中心点在视口右边界外的元素不可点击：操作列默认在视口外', () => {
    expect(isClickableGeometry(geometry({ x: 1400 }))).toBe(false)
  })

  it('中心点在视口下边界外的元素不可点击', () => {
    expect(isClickableGeometry(geometry({ y: 900 }))).toBe(false)
  })
})

describe('isSameElementRect', () => {
  it('两次读数完全一致时判为同一位置', () => {
    expect(isSameElementRect(rect, { ...rect })).toBe(true)
  })

  it('半像素以内的抖动仍算同一位置', () => {
    expect(isSameElementRect(rect, { ...rect, x: 10.3, y: 20.2 })).toBe(true)
  })

  it('超过半像素就算位置变了', () => {
    expect(isSameElementRect(rect, { ...rect, x: 11 })).toBe(false)
  })
})

describe('describeGeometry', () => {
  it('报错文案里带上矩形与视口，便于现场对照', () => {
    const text = describeGeometry(geometry())
    expect(text).toContain('rect=(10,20,100x40)')
    expect(text).toContain('viewport=1280x800')
  })
})

describe('selectPageTarget', () => {
  const blank: CdpPageTarget = { id: 'blank', url: 'about:blank', webSocketDebuggerUrl: 'ws://fake/blank' }
  const consolePage: CdpPageTarget = {
    id: 'console',
    url: 'https://www.autodl.com/console/instance/list',
    webSocketDebuggerUrl: 'ws://fake/console',
  }

  it('优先选已在控制台域名下的页面', () => {
    expect(selectPageTarget([blank, consolePage], consolePage.url)).toBe(consolePage)
  })

  it('没有控制台页面时退回第一个页面', () => {
    expect(selectPageTarget([blank], consolePage.url)).toBe(blank)
  })

  it('一个页面都没有时返回 undefined', () => {
    expect(selectPageTarget([], consolePage.url)).toBeUndefined()
  })
})

describe('端口形状', () => {
  it('ConsoleChannel 仍是十一个方法：换实现不改契约', () => {
    // 类型级断言：少一个方法或改一个签名，这里就编译不过。
    const names = [
      'goto',
      'currentUrl',
      'evaluate',
      'click',
      'type',
      'clickAndWaitForResponse',
      'countVisible',
      'waitFor',
      'waitForGone',
      'screenshot',
      'close',
    ] as const satisfies readonly (keyof ConsoleChannel)[]
    expect(names).toHaveLength(11)
  })
})


describe('开放 shadow DOM 深查询脚本', () => {
  type FakeElement = {
    children: FakeElement[]
    matches: (selector: string) => boolean
    shadowRoot?: FakeRoot
    scrollIntoView?: () => void
    getBoundingClientRect?: () => typeof rect
    value?: string
  }
  type FakeRoot = {
    children: FakeElement[]
  }

  function makeShadowDocument() {
    const light: FakeElement = {
      children: [],
      matches: (selector) => selector === '#light',
      value: 'light-value',
    }
    const target: FakeElement = {
      children: [],
      matches: (selector) => selector === '#target',
      getBoundingClientRect: () => rect,
      scrollIntoView: () => undefined,
      value: 'shadow-value',
    }
    const shadowRoot: FakeRoot = { children: [target] }
    const host: FakeElement = {
      children: [],
      matches: () => false,
      shadowRoot,
    }
    const document: FakeElement = { children: [light, host], matches: () => false }
    const window = { innerWidth: viewport.width, innerHeight: viewport.height }
    return { target, document, window }
  }

  it('元素存在性、几何读取和输入值都能穿过开放 shadowRoot', () => {
    const dom = makeShadowDocument()
    const exists = new Function('document', 'return ' + buildHasElementScript('#target'))(dom.document)
    expect(exists).toBe(true)
    const raw = new Function(
      'document',
      'window',
      'return ' + buildReadGeometryScript('#target', true),
    )(dom.document, dom.window)
    expect(parsePageGeometry(raw)).toEqual({ rect, viewport })
    const value = new Function(
      'document',
      'return ' + buildReadInputValueScript('#target'),
    )(dom.document)
    expect(value).toBe('shadow-value')
    expect(
      new Function('document', 'return ' + buildHasElementScript('#missing'))(dom.document),
    ).toBe(false)
    expect(
      new Function('document', 'return ' + buildReadInputValueScript('#light'))(dom.document),
    ).toBe('light-value')
  })
})
