import { join } from 'node:path'

/**
 * 常驻服务的落点。
 *
 * 判据（ADR-0048）：服务是状态目录的一部分，与计划、账本、运行记录同级。
 * 换状态目录 = 换一个服务，不会串到另一份状态上。
 */

export const DAEMON_SOCKET_FILE_NAME = 'daemon.sock'
export const DAEMON_PID_FILE_NAME = 'daemon.pid'

export function daemonSocketPath(stateDir: string): string {
  return join(stateDir, DAEMON_SOCKET_FILE_NAME)
}

export function daemonPidPath(stateDir: string): string {
  return join(stateDir, DAEMON_PID_FILE_NAME)
}
