import type { ConsoleAccessGate } from './access-gate.js'
import { isSameConsoleUrl } from './console-url.js'
import type { ConsoleChannel } from './ports.js'

/**
 * 用闸门包住通道。
 *
 * 判据：同一 URL 的 `goto` 不算一次访问。真实通道自己也会跳过重复导航，
 * 这里先比对 URL 是为了不把「没发生的导航」记进额度。
 */
export function createGuardedConsoleChannel(
  base: ConsoleChannel,
  gate: ConsoleAccessGate,
): ConsoleChannel {
  return {
    async goto(url: string): Promise<void> {
      const currentUrl = await base.currentUrl()
      if (isSameConsoleUrl(currentUrl, url)) {
        await base.goto(url)
        return
      }
      await gate.acquire('navigation', url)
      await base.goto(url)
    },
    currentUrl: async () => await base.currentUrl(),
    evaluate: async <Result>(script: string): Promise<Result> => await base.evaluate<Result>(script),
    async click(selector: string): Promise<void> {
      await gate.acquire('click', `点击 ${selector}`)
      await base.click(selector)
    },
    async clickAndWaitForResponse(
      selector: string,
      urlIncludes: string,
      timeoutMs: number,
    ): Promise<boolean> {
      await gate.acquire('click', `点击 ${selector}`)
      return await base.clickAndWaitForResponse(selector, urlIncludes, timeoutMs)
    },
    async countVisible(selector: string): Promise<number> {
      return await base.countVisible(selector)
    },
    async type(selector: string, text: string): Promise<void> {
      await gate.acquire('input', `写入 ${selector}`)
      await base.type(selector, text)
    },
    waitFor: async (selector: string, timeoutMs: number) => await base.waitFor(selector, timeoutMs),
    waitForGone: async (selector: string, timeoutMs: number) => await base.waitForGone(selector, timeoutMs),
    screenshot: async (filePath: string) => await base.screenshot(filePath),
    close: async () => await base.close(),
  }
}
