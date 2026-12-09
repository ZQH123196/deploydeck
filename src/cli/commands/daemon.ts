import { formatBeijingMinute } from '../../util/time.js'
import { readDaemonBuildRecord } from '../../daemon/build-record.js'
import { daemonBuildRecordPath, daemonPidPath, daemonSocketPath } from '../../daemon/paths.js'
import { readDaemonPid } from '../../daemon/server.js'
import { isSocketConnectable } from '../../daemon/socket.js'
import type { CommandContext } from './shared.js'
import { writeJson, writeLine } from '../output.js'

/**
 * `daemon status`：查看常驻服务（ADR-0050）。
 *
 * 判据：启停归 pm2，这里只回答「在不在、pid 多少、socket 在哪、加载的是哪版构建」。
 * 不调 pm2：deploydeck 不依赖 pm2 的 CLI，进程状态以 socket 与 pid 文件为准。
 */

export type DaemonAction = 'status'

export async function runDaemonCommand(
  context: CommandContext,
  action: DaemonAction,
): Promise<void> {
  if (action !== 'status') {
    throw new Error(`未知的 daemon 动作：${String(action)}`)
  }
  const socketPath = daemonSocketPath(context.deps.stateDir)
  const pidPath = daemonPidPath(context.deps.stateDir)
  const running = await isSocketConnectable(socketPath)
  const pid = await readDaemonPid(pidPath)
  const build = running
    ? await readDaemonBuildRecord(daemonBuildRecordPath(context.deps.stateDir))
    : null

  if (context.json) {
    writeJson(context.deps.stdout, {
      running,
      pid,
      socketPath,
      pidPath,
      build: build === null
        ? null
        : { startedAt: build.startedAt, buildMtimeMs: build.buildMtimeMs },
    })
    return
  }

  if (!running) {
    writeLine(
      context.deps.stdout,
      `服务未运行。socket ${socketPath}。启动：pm2 start deploydeck-daemon`,
    )
    return
  }

  const buildText = build === null
    ? '构建时间未知'
    : `构建 ${formatBeijingMinute(new Date(build.buildMtimeMs).toISOString())}`
  writeLine(
    context.deps.stdout,
    `服务运行中：pid ${String(pid ?? '未知')}，socket ${socketPath}，${buildText}`,
  )
}

/** 供入口判断用：`daemon` 子命令必须在本进程执行，不能再转发给服务。 */
export function isDaemonControlCommand(argv: readonly string[]): boolean {
  return argv[0] === 'daemon'
}
