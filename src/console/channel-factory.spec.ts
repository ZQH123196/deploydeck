import { describe, expect, it } from 'vitest'
import type { ConsoleAccessGate } from './access-gate.js'
import { resolveChromeStartUrl } from './channel-factory.js'

/**
 * Chrome 冷启动地址的选择。
 *
 * 判据：独占标签页冷启动时先开空白页，控制台加载必须经闸门计数；
 * 复用已有页面的形态不受影响。
 */
const gate: ConsoleAccessGate = {
  acquire: async () => undefined,
  status: async () => {
    throw new Error('本用例不读额度状态。')
  },
  permit: async () => {
    throw new Error('本用例不追加许可。')
  },
}

const CONSOLE_URL = 'https://www.autodl.com/console/instance/list'

describe('resolveChromeStartUrl', () => {
  it('独占标签页且有闸门时先开空白页', () => {
    expect(
      resolveChromeStartUrl({ consoleUrl: CONSOLE_URL, pageBinding: 'dedicated', accessGate: gate }),
    ).toBe('about:blank')
  })

  it('复用已有页面时直接打开控制台', () => {
    expect(
      resolveChromeStartUrl({ consoleUrl: CONSOLE_URL, pageBinding: 'shared', accessGate: gate }),
    ).toBe(CONSOLE_URL)
  })

  it('没有闸门时保持原地址', () => {
    expect(
      resolveChromeStartUrl({ consoleUrl: CONSOLE_URL, pageBinding: 'dedicated' }),
    ).toBe(CONSOLE_URL)
  })
})
