import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { CliAlreadyRunningError } from '../errors.js'
import { acquireCliLock } from './cli-lock.js'

const HOLDER = { pid: 4242, startedAt: '2026-12-03T02:00:00.000Z', command: 'deploydeck run --plan p1' }

async function buildLockPath(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'deploydeck-cli-lock-'))
  return join(root, 'locks', 'cli.lock')
}

describe('单实例锁', () => {
  it('没有锁时取锁成功，释放后锁文件消失', async () => {
    const lockPath = await buildLockPath()
    const lock = await acquireCliLock({ lockPath, holder: HOLDER, isProcessAlive: () => false })

    expect(JSON.parse(await readFile(lockPath, 'utf8'))).toEqual(HOLDER)

    await lock.release()
    await expect(readFile(lockPath, 'utf8')).rejects.toThrow()
  })

  it('持有者进程还活着时拒绝启动，错误码是 CLI_ALREADY_RUNNING', async () => {
    const lockPath = await buildLockPath()
    const first = await acquireCliLock({ lockPath, holder: HOLDER, isProcessAlive: () => true })

    await expect(
      acquireCliLock({ lockPath, holder: { ...HOLDER, pid: 5252 }, isProcessAlive: () => true }),
    ).rejects.toBeInstanceOf(CliAlreadyRunningError)

    await first.release()
  })

  it('持有者进程已死时按残留回收，不报占用', async () => {
    const lockPath = await buildLockPath()
    const dead = await acquireCliLock({ lockPath, holder: HOLDER, isProcessAlive: () => false })
    // 模拟进程异常退出：锁文件留在盘上。
    await dead.release()
    await writeFile(lockPath, `${JSON.stringify(HOLDER)}\n`, 'utf8')

    const lock = await acquireCliLock({
      lockPath,
      holder: { ...HOLDER, pid: 5353 },
      isProcessAlive: (pid) => pid === 5353,
    })

    expect(JSON.parse(await readFile(lockPath, 'utf8'))).toMatchObject({ pid: 5353 })
    await lock.release()
  })

  it('锁文件内容坏掉时按残留回收', async () => {
    const lockPath = await buildLockPath()
    const first = await acquireCliLock({ lockPath, holder: HOLDER, isProcessAlive: () => false })
    await first.release()
    await writeFile(lockPath, 'not-json', 'utf8')

    const lock = await acquireCliLock({ lockPath, holder: HOLDER, isProcessAlive: () => true })

    expect(JSON.parse(await readFile(lockPath, 'utf8'))).toMatchObject({ pid: HOLDER.pid })
    await lock.release()
  })

  it('拒绝启动时原锁文件不被删掉', async () => {
    const lockPath = await buildLockPath()
    const first = await acquireCliLock({ lockPath, holder: HOLDER, isProcessAlive: () => true })

    await expect(
      acquireCliLock({ lockPath, holder: { ...HOLDER, pid: 6262 }, isProcessAlive: () => true }),
    ).rejects.toBeInstanceOf(CliAlreadyRunningError)

    expect(JSON.parse(await readFile(lockPath, 'utf8'))).toEqual(HOLDER)
    await first.release()
  })
})
