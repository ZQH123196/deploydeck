import { spawn } from 'node:child_process'
import { connect } from 'node:net'
import { rm } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { EXIT_OK, HumanRequiredError } from '../../errors.js'
import type { CliDependencies } from '../dependencies.js'
import { writeJson, writeLine } from '../output.js'
import type { CommandContext } from './shared.js'
import { readDaemonPid } from '../../daemon/server.js'
import { daemonPidPath, daemonSocketPath } from '../../daemon/paths.js'

/**
 * `daemon` 命令：启停与查看常驻服务。
 *
 * 判据（ADR-0048）：服务是一等运行形态，不是内部细节。人能显式启停它，
 * 也能问出「它在不在、pid 多少、socket 在哪」。
 */

export type DaemonAction = 'start' | 'status' | 'stop'

export async function runDaemonCommand(
  context: CommandContext,
  action: DaemonAction,
): Promise<void> {
  const socketPath = daemonSocketPath(context.deps.stateDir)
  const pidPath = daemonPidPath(context.deps.stateDir)

  if (action === 'status') {
    const pid = await readDaemonPid(pidPath)
    const running = await isSocketConnectable(socketPath)
    if (context.json) {
      writeJson(context.deps.stdout, { running, pid, socketPath, pidPath })
      return
    }
    writeLine(context.deps.stdout, running
      ? `服务运行中：pid ${String(pid ?? '未知')}，socket ${socketPath}`
      : `服务未运行。socket ${socketPath}`)
    return
  }

  if (action === 'start') {
    if (await isSocketConnectable(socketPath)) {
      const pid = await readDaemonPid(pidPath)
      writeLine(context.deps.stdout, `服务已在运行：pid ${String(pid ?? '未知')}`)
      return
    }
    await spawnDaemonProcess(socketPath)
    const pid = await readDaemonPid(pidPath)
    if (context.json) {
      writeJson(context.deps.stdout, { started: true, pid, socketPath })
      return
    }
    writeLine(context.deps.stdout, `服务已启动：pid ${String(pid ?? '未知')}，socket ${socketPath}`)
    return
  }

  const pid = await readDaemonPid(pidPath)
  if (pid === null) {
    // socket 在但 pid 文件没了：把残留清掉，别让下一次连上去等超时。
    await rm(socketPath, { force: true })
    throw new HumanRequiredError(`没有找到运行中的服务（pid 文件 ${pidPath} 不存在）。`)
  }
  try {
    process.kill(pid, 'SIGTERM')
  } catch {
    throw new HumanRequiredError(`结束服务进程失败：pid ${String(pid)} 不存在或无权结束。`)
  }
  await waitUntilGone(socketPath)
  writeLine(context.deps.stdout, `服务已停止：pid ${String(pid)}`)
}

/** 拉起一个脱离本进程的常驻服务，并等到 socket 可用。 */
export async function spawnDaemonProcess(socketPath: string): Promise<void> {
  const entryPath = fileURLToPath(new URL('../daemon-entry.js', import.meta.url))
  const child = spawn(process.execPath, [entryPath], {
    detached: true,
    stdio: 'ignore',
    env: { ...process.env, DEPLOYDECK_DAEMON_CHILD: '1' },
  })
  child.unref()
  await waitUntilReady(socketPath)
}

async function waitUntilReady(socketPath: string): Promise<void> {
  const deadline = Date.now() + 20_000
  for (;;) {
    if (await isSocketConnectable(socketPath)) {
      return
    }
    if (Date.now() >= deadline) {
      throw new HumanRequiredError(`服务 20 秒内没有就绪：${socketPath}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

async function waitUntilGone(socketPath: string): Promise<void> {
  const deadline = Date.now() + 10_000
  for (;;) {
    if (!await isSocketConnectable(socketPath)) {
      return
    }
    if (Date.now() >= deadline) {
      throw new HumanRequiredError(`服务 10 秒内没有停止：${socketPath}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

export async function isSocketConnectable(socketPath: string): Promise<boolean> {
  return await new Promise<boolean>((resolve) => {
    const socket = connect(socketPath)
    socket.once('connect', () => {
      socket.destroy()
      resolve(true)
    })
    socket.once('error', () => {
      socket.destroy()
      resolve(false)
    })
  })
}

/** 供入口判断用：`daemon` 子命令必须在本进程执行，不能再转发给服务。 */
export function isDaemonControlCommand(argv: readonly string[]): boolean {
  return argv[0] === 'daemon'
}

export const DAEMON_CONTROL_EXIT_OK = EXIT_OK
