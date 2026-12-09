/**
 * 常驻服务的显式参数（ADR-0050、state-layout §4.3）。
 *
 * 判据：并发与超时参数不设隐式默认值。它们决定「等多久算失败」，
 * 猜一个数就是把失败时机交给运气。集中在这里声明，读者一眼看到全部取值。
 */

/** 连不上时的重试间隔。 */
export const DAEMON_CONNECT_RETRY_INTERVAL_MS = 100
