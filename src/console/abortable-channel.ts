import type { ConsoleChannel } from './ports.js'

/**
 * 给通道加中止检查。
 *
 * 判据（ADR-0005）：中止只在动作边界生效。每个动作开始前查一次信号，
 * 已中止即抛出信号携带的错误，不再发出这一次控制台访问。
 *
 * 不在动作中间打断：一次点击或一次导航发出去就要有结果，
 * 半途掐断会让页面停在未知状态，下一次命令读到的就是脏页面。
 */
export function createAbortableChannel(
  channel: ConsoleChannel,
  signal: AbortSignal,
): ConsoleChannel {
  const guard = (): void => {
    signal.throwIfAborted()
  }
  return {
    goto: async (url) => {
      guard()
      await channel.goto(url)
    },
    currentUrl: async () => {
      guard()
      return await channel.currentUrl()
    },
    evaluate: async <Result>(script: string): Promise<Result> => {
      guard()
      return await channel.evaluate<Result>(script)
    },
    click: async (selector) => {
      guard()
      await channel.click(selector)
    },
    type: async (selector, text) => {
      guard()
      await channel.type(selector, text)
    },
    clickAndWaitForResponse: async (selector, urlIncludes, timeoutMs) => {
      guard()
      return await channel.clickAndWaitForResponse(selector, urlIncludes, timeoutMs)
    },
    countVisible: async (selector) => {
      guard()
      return await channel.countVisible(selector)
    },
    waitFor: async (selector, timeoutMs) => {
      guard()
      await channel.waitFor(selector, timeoutMs)
    },
    waitForGone: async (selector, timeoutMs) => {
      guard()
      await channel.waitForGone(selector, timeoutMs)
    },
    screenshot: async (filePath) => {
      guard()
      await channel.screenshot(filePath)
    },
    close: async () => {
      await channel.close()
    },
  }
}
