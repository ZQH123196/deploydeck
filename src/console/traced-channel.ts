import { basename } from 'node:path'
import type { ConsoleChannel } from './ports.js'
import type { ConsoleTracer } from './trace.js'

/**
 * 给控制台通道加 trace 动作分组。
 *
 * 判据：点击、输入等动作走原始 CDP 事件，Playwright 不会自动把它们记成 trace 动作；
 * 这里用 `tracing.group` 给它们可读的动作名。`evaluate` 本身会被 Playwright 记成
 * Evaluate 动作（带 DOM 快照），这里不再套一层重复分组。
 *
 * 关闭录制时直接返回原通道：不改变既有调用路径与错误语义。
 */
export function createTracedConsoleChannel(
  base: ConsoleChannel,
  tracer: ConsoleTracer,
): ConsoleChannel {
  if (!tracer.enabled) {
    return base
  }
  return {
    goto: async (url) => await tracer.group(`deploydeck goto ${url}`, async () => await base.goto(url)),
    currentUrl: async () => await base.currentUrl(),
    evaluate: async <Result>(script: string): Promise<Result> =>
      await base.evaluate<Result>(script),
    click: async (selector) =>
      await tracer.group(`deploydeck click ${selector}`, async () => await base.click(selector)),
    clickAndWaitForResponse: async (selector, urlIncludes, timeoutMs) =>
      await tracer.group(
        `deploydeck clickAndWaitForResponse ${selector}`,
        async () => await base.clickAndWaitForResponse(selector, urlIncludes, timeoutMs),
      ),
    countVisible: async (selector) => await base.countVisible(selector),
    type: async (selector, text) =>
      await tracer.group(`deploydeck type ${selector}`, async () => await base.type(selector, text)),
    waitFor: async (selector, timeoutMs) =>
      await tracer.group(
        `deploydeck waitFor ${selector}`,
        async () => await base.waitFor(selector, timeoutMs),
      ),
    waitForGone: async (selector, timeoutMs) =>
      await tracer.group(
        `deploydeck waitForGone ${selector}`,
        async () => await base.waitForGone(selector, timeoutMs),
      ),
    screenshot: async (filePath) =>
      await tracer.group(
        `deploydeck screenshot ${basename(filePath)}`,
        async () => await base.screenshot(filePath),
      ),
    close: async () => await base.close(),
  }
}
