/**
 * 页面几何与页内脚本。
 *
 * 点击前要先知道元素的视口坐标。这些脚本只在页面里读事实，不做判断：
 * 判断（几何是否可点击、两次读数是否一致）留在这里的纯函数上，便于单测。
 *
 * 用绝对定位而不是 `scrollIntoView` 的 `behavior: 'smooth'`：后台标签的平滑滚动
 * 不推进，会把坐标读在半路。
 */

import { ConsoleParseError } from '../errors.js'
import { jsString } from './dom.js'

const NO_ANIMATION_STYLE_ID = 'deploydeck-no-animation'
const NO_ANIMATION_CSS =
  '*, *::before, *::after {' +
  ' transition-duration: 0s !important;' +
  ' transition-delay: 0s !important;' +
  ' animation-duration: 0s !important;' +
  ' animation-delay: 0s !important;' +
  ' scroll-behavior: auto !important;' +
  ' }'

/** 页面元素的视口几何。鼠标事件坐标与 `getBoundingClientRect()` 同源。 */
export interface ElementRect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export interface ViewportSize {
  readonly width: number
  readonly height: number
}

export interface PageGeometry {
  readonly rect: ElementRect
  readonly viewport: ViewportSize
}

/**
 * 注入零时长过渡与动画。脚本幂等：已注入时不再挂第二份。
 *
 * 难点在注入时机。作为「新文档预注册脚本」执行时，文档刚创建，
 * `document.documentElement` 还可能不存在，直接 append 会抛 TypeError。
 * 所以先试一次，挂不上就在 DOMContentLoaded / load 时再试。
 */
export function buildNoAnimationScript(): string {
  return `(() => {
  const styleId = ${jsString(NO_ANIMATION_STYLE_ID)}
  const install = () => {
    if (document.getElementById(styleId) !== null) return
    const parent = document.head ?? document.documentElement
    if (parent === null) return
    const style = document.createElement('style')
    style.id = styleId
    style.textContent = ${jsString(NO_ANIMATION_CSS)}
    parent.appendChild(style)
  }
  install()
  if (document.readyState !== 'complete') {
    document.addEventListener('DOMContentLoaded', install, { once: true })
    window.addEventListener('load', install, { once: true })
  }
})()`
}

/**
 * 读元素几何，可选先滚进可视区。
 *
 * 不用 smooth 滚动：后台标签的平滑滚动同样不推进，会把坐标读在半路。
 */
/**
 * 穿透开放 shadow root 的查询辅助脚本。
 *
 * 新版 Colab 页面大量使用 Web Components（material 控件与自定义元素），
 * 交互元素位于开放 shadow root 内；普通 document.querySelector 找不到。
 * 仍按文档顺序返回，旧页面行为不变。
 */
export const DEEP_QUERY_HELPER_JS = `  const __deepWalk = (root, onElement) => {
    for (const element of root.children ?? []) {
      if (onElement(element) === true) return true
      if (element.shadowRoot !== null && element.shadowRoot !== undefined) {
        if (__deepWalk(element.shadowRoot, onElement) === true) return true
      }
      if (__deepWalk(element, onElement) === true) return true
    }
    return false
  }
  const __validateSelector = (selector) => {
    if (document.documentElement && typeof document.documentElement.matches === 'function') {
      document.documentElement.matches(selector)
    }
  }
  const __deepQueryAll = (selector) => {
    __validateSelector(selector)
    const results = []
    __deepWalk(document, (element) => {
      if (element.matches(selector)) results.push(element)
      return false
    })
    return results
  }
  const __deepQuery = (selector) => {
    __validateSelector(selector)
    let found = null
    __deepWalk(document, (element) => {
      if (element.matches(selector)) {
        found = element
        return true
      }
      return false
    })
    return found
  }
`

export function buildReadGeometryScript(selector: string, scrollIntoView: boolean): string {
  const scrollStatement = scrollIntoView
    ? `  element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })\n`
    : ''
  return `(() => {
${DEEP_QUERY_HELPER_JS}
  const element = __deepQuery(${jsString(selector)})
  if (element === null) return null
${scrollStatement}  const rect = element.getBoundingClientRect()
  return {
    rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
    viewport: { width: window.innerWidth, height: window.innerHeight },
  }
})()`
}

/** 元素是否存在。`waitFor` / `waitForGone` 用它。 */
export function buildHasElementScript(selector: string): string {
  return `(() => {
${DEEP_QUERY_HELPER_JS}
  return __deepQuery(${jsString(selector)}) !== null
})()`
}

/** 读输入框当前值。`type` 用它校验写入是否生效。 */
export function buildReadInputValueScript(selector: string): string {
  return `(() => {
${DEEP_QUERY_HELPER_JS}
  const element = __deepQuery(${jsString(selector)})
  if (element === null) return null
  const value = element.value
  return typeof value === 'string' ? value : null
})()`
}

function readFiniteNumber(source: Record<string, unknown>, key: string): number {
  const value = source[key]
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ConsoleParseError(`页面返回的几何结构里 ${key} 不是有限数字：${JSON.stringify(value)}`)
  }
  return value
}

/** 校验页内求值返回的几何结构。形状不符即抛错，不猜。 */
export function parsePageGeometry(raw: unknown): PageGeometry | undefined {
  if (raw === null || raw === undefined) {
    return undefined
  }
  if (typeof raw !== 'object') {
    throw new ConsoleParseError(`页面返回的几何结构非法：${JSON.stringify(raw)}`)
  }
  const record = raw as Record<string, unknown>
  const rectRecord = record['rect']
  const viewportRecord = record['viewport']
  if (typeof rectRecord !== 'object' || rectRecord === null) {
    throw new ConsoleParseError(`页面返回的几何结构缺少 rect：${JSON.stringify(raw)}`)
  }
  if (typeof viewportRecord !== 'object' || viewportRecord === null) {
    throw new ConsoleParseError(`页面返回的几何结构缺少 viewport：${JSON.stringify(raw)}`)
  }
  const rectSource = rectRecord as Record<string, unknown>
  const viewportSource = viewportRecord as Record<string, unknown>
  return {
    rect: {
      x: readFiniteNumber(rectSource, 'x'),
      y: readFiniteNumber(rectSource, 'y'),
      width: readFiniteNumber(rectSource, 'width'),
      height: readFiniteNumber(rectSource, 'height'),
    },
    viewport: {
      width: readFiniteNumber(viewportSource, 'width'),
      height: readFiniteNumber(viewportSource, 'height'),
    },
  }
}

/**
 * 几何是否可点击。
 *
 * 退化的高度/宽度说明弹层还停在过渡的半开状态，鼠标落点会落空。
 * 中心点必须在视口内，否则按钮坐标会落在画布外。
 */
export function isClickableGeometry(geometry: PageGeometry): boolean {
  const { rect, viewport } = geometry
  if (rect.width <= 0 || rect.height <= 0) {
    return false
  }
  const centerX = rect.x + rect.width / 2
  const centerY = rect.y + rect.height / 2
  return centerX >= 0 && centerX <= viewport.width && centerY >= 0 && centerY <= viewport.height
}

/** 两次读数的矩形是否一致。留半像素容差：滚动落定后可能有亚像素抖动。 */
export function isSameElementRect(left: ElementRect, right: ElementRect): boolean {
  const tolerance = 0.5
  return (
    Math.abs(left.x - right.x) <= tolerance &&
    Math.abs(left.y - right.y) <= tolerance &&
    Math.abs(left.width - right.width) <= tolerance &&
    Math.abs(left.height - right.height) <= tolerance
  )
}

export function describeGeometry(geometry: PageGeometry): string {
  const { rect, viewport } = geometry
  const round = (value: number): number => Math.round(value * 100) / 100
  return (
    `rect=(${String(round(rect.x))},${String(round(rect.y))},` +
    `${String(round(rect.width))}x${String(round(rect.height))}) ` +
    `viewport=${String(viewport.width)}x${String(viewport.height)}`
  )
}

/** 页面标签的地址与标识。选标签与页面身份校验都用它。 */
export interface CdpPageTarget {
  readonly id: string
  readonly url: string
  readonly webSocketDebuggerUrl: string
}

/** 选出要驱动的页面标签：优先已在控制台域名下的页面，否则用第一个页面。 */
export function selectPageTarget(
  pages: readonly CdpPageTarget[],
  consoleUrl: string,
): CdpPageTarget | undefined {
  const consoleOrigin = new URL(consoleUrl).origin
  const onConsole = pages.find((page) => page.url.startsWith(consoleOrigin))
  if (onConsole !== undefined) {
    return onConsole
  }
  return pages[0]
}
