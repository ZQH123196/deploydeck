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

function isIpHost(host: string): boolean {
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.includes(':')
}

/**
 * 页面地址是否属于控制台域名。
 *
 * 判据：用于标签页认领与重复页回收，只匹配配置的控制台域名及其子域（例如 `www.autodl.com`
 * 接受 `autodl.com` 与 `*.autodl.com`）；其它域名、`about:blank`、`chrome://` 一律不算。
 * 非 DNS 主机（回环 IP、`localhost`）只接受完全相等，不做后缀匹配。
 */
export function isConsoleDomainUrl(rawUrl: string, consoleUrl: string): boolean {
  let candidate: URL
  let wanted: URL
  try {
    candidate = new URL(rawUrl)
    wanted = new URL(consoleUrl)
  } catch {
    return false
  }
  if (candidate.protocol !== 'http:' && candidate.protocol !== 'https:') {
    return false
  }
  const host = candidate.hostname.toLowerCase()
  const targetHost = wanted.hostname.toLowerCase()
  if (host.length === 0 || targetHost.length === 0) {
    return false
  }
  // 非 DNS 主机（回环 IP、localhost、单标签主机）按完整 origin 比对，连同端口；
  // 避免把同机其它端口的页面误当成同一控制台域名。
  if (isIpHost(targetHost) || targetHost === 'localhost' || !targetHost.includes('.')) {
    return candidate.origin === wanted.origin
  }
  if (host === targetHost || host === targetHost.replace(/^www\./, '')) {
    return true
  }
  const strippedWant = targetHost.replace(/^www\./, '')
  const strippedHost = host.replace(/^www\./, '')
  if (strippedHost === strippedWant) {
    return true
  }
  if (isIpHost(targetHost) || isIpHost(strippedWant) || !strippedWant.includes('.')) {
    return false
  }
  const base = strippedWant.includes('.') ? strippedWant : targetHost
  return strippedHost === base || strippedHost.endsWith(`.${base}`)
}
