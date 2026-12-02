/**
 * 常驻服务的显式参数（ADR-0048、state-layout §4.3）。
 *
 * 判据：并发与超时参数不设隐式默认值。它们决定「等多久算失败」，
 * 猜一个数就是把失败时机交给运气。集中在这里声明，读者一眼看到全部取值。
 */

/** 连上服务：单次等待上限。服务在拉起时通常几百毫秒内就绪。 */
export const DAEMON_CONNECT_TIMEOUT_MS = 20_000

/** 连不上时的重试间隔。 */
export const DAEMON_CONNECT_RETRY_INTERVAL_MS = 100

/** 等 socket 消失（`daemon stop` 之后）的上限。 */
export const DAEMON_STOP_TIMEOUT_MS = 10_000
