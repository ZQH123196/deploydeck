/**
 * 控制台页面地址比较。
 *
 * AutoDL 控制台的刷新按钮在 SPA 内把路由 query 改成 `{...query, _random_: Date.now()}`，
 * 文档不会重新加载，但地址栏会多出 `_random_` 缓存破坏参数。
 * 比较地址时必须忽略它：否则复用页面会被判成地址不同，每条动作都整页刷新。
 */

/** 只比较页面身份：忽略 `_random_` 查询参数与路径尾斜杠。 */
export function isSameConsoleUrl(current: string, wanted: string): boolean {
  return canonicalConsoleUrl(current) === canonicalConsoleUrl(wanted)
}

/** 规范形式。解析失败退回原文去尾斜杠：比较只为省一次导航，不抛错。 */
export function canonicalConsoleUrl(raw: string): string {
  try {
    const parsed = new URL(raw)
    parsed.searchParams.delete('_random_')
    if (parsed.pathname.length > 1 && parsed.pathname.endsWith('/')) {
      parsed.pathname = parsed.pathname.slice(0, -1)
    }
    return parsed.href
  } catch {
    return raw.replace(/\/$/, '')
  }
}
