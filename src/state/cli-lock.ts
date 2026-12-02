import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { CliAlreadyRunningError } from '../errors.js'

/**
 * deploydeck 的单实例锁。
 *
 * 判据：一个状态目录同时只允许一个 deploydeck 进程。两个进程共用同一个 Chrome 页面与
 * 同一份状态目录，会互相换掉对方正在读的 DOM —— 实测会出现 `CONSOLE_PARSE_FAILED`
 * 与 `SSH_AUTH_FAILED`，且两边的判断都不再可信。
 *
 * 因此不是「排队」，是「拒绝」：第二个进程拿不到锁就退出，不等待、不降级。
 *
 * 锁文件放状态目录的 `locks/` 下，原子创建（`wx`）。持有者信息写 pid 与命令行，
 * 读的人不必去猜是谁占着。持有者进程已死时锁文件是残留：删掉再取一次。
 */

export interface CliLockHolder {
  readonly pid: number
  readonly startedAt: string
  readonly command: string
}

/** 锁文件内容读不出时，隔多久再读一次。 */
const LOCK_REREAD_DELAY_MS = 50

export interface CliLockOptions {
  /** 锁文件绝对路径。 */
  readonly lockPath: string
  /** 本次进程的持有者描述，写进锁文件，供后来者读。 */
  readonly holder: CliLockHolder
  /** 判断进程是否还活着。生产用 `process.kill(pid, 0)`，测试注入。 */
  readonly isProcessAlive: (pid: number) => boolean
}

export interface CliLockHandle {
  /** 释放锁。重复调用幂等。 */
  release(): Promise<void>
}

/**
 * 取单实例锁。拿不到就抛 `CliAlreadyRunningError`。
 *
 * 残留锁只回收一次：删掉后仍抢不到，说明有别的进程在同一个瞬间抢走了，按占用报错。
 */
export async function acquireCliLock(options: CliLockOptions): Promise<CliLockHandle> {
  await mkdir(dirname(options.lockPath), { recursive: true })
  let reclaimed = false
  for (;;) {
    const acquired = await tryWriteLock(options)
    if (acquired) {
      return {
        release: async () => {
          await rm(options.lockPath, { force: true })
        },
      }
    }
    const existing = await readHolder(options.lockPath)
    if (existing !== null && options.isProcessAlive(existing.pid)) {
      throw new CliAlreadyRunningError(describeHolder(existing))
    }
    // 读不出内容可能是别人刚 `O_EXCL` 建了文件、内容还没写完。等一拍再读，
    // 免得把活进程的半写锁当残留删掉，等于放第二个进程进来。
    if (existing === null) {
      await sleep(LOCK_REREAD_DELAY_MS)
      const reread = await readHolder(options.lockPath)
      if (reread !== null && options.isProcessAlive(reread.pid)) {
        throw new CliAlreadyRunningError(describeHolder(reread))
      }
    }
    if (reclaimed) {
      // 刚删过残留还抢不到：有别的进程正抢进来，按占用处理，不无限重试。
      throw new CliAlreadyRunningError(
        existing === null ? '锁文件被别的进程占用' : describeHolder(existing),
      )
    }
    await rm(options.lockPath, { force: true })
    reclaimed = true
  }
}

async function tryWriteLock(options: CliLockOptions): Promise<boolean> {
  try {
    await writeFile(options.lockPath, `${JSON.stringify(options.holder)}\n`, {
      encoding: 'utf8',
      flag: 'wx',
    })
    return true
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      return false
    }
    throw error
  }
}

/** 读锁文件里的持有者。读不出合法内容时返回 null：坏锁按残留处理。 */
async function readHolder(lockPath: string): Promise<CliLockHolder | null> {
  let text: string
  try {
    text = await readFile(lockPath, 'utf8')
  } catch {
    return null
  }
  try {
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed !== 'object' || parsed === null) {
      return null
    }
    const record = parsed as Record<string, unknown>
    const pid = record['pid']
    if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) {
      return null
    }
    return {
      pid,
      startedAt: typeof record['startedAt'] === 'string' ? record['startedAt'] : '未知时刻',
      command: typeof record['command'] === 'string' ? record['command'] : '未知命令',
    }
  } catch {
    return null
  }
}

function describeHolder(holder: CliLockHolder): string {
  return `pid ${String(holder.pid)}，${holder.startedAt}，${holder.command}`
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

/** 生产环境的进程存活判断。`kill(pid, 0)` 不发送信号，只问「还在不在」。 */
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
