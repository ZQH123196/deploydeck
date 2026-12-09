import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { CliDependencies } from '../dependencies.js'
import { daemonBuildRecordPath, daemonPidPath, daemonSocketPath } from '../../daemon/paths.js'
import { writeDaemonBuildRecord } from '../../daemon/build-record.js'
import { runDaemonCommand } from './daemon.js'

/**
 * `daemon status` 的行为用例（ADR-0050）。
 *
 * 判据：
 * - 只查不启停。启停归 pm2。
 * - 运行中报 pid、socket 与所加载构建的时间。
 * - 构建记录缺失时报「未知」，不猜。
 *
 * 隔离：socket 是临时目录里的本地监听，不连任何外部服务。
 */

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup()
  }
})

interface StatusFixture {
  readonly stateDir: string
  readonly deps: CliDependencies
  readonly text: () => string
}

async function createState(): Promise<StatusFixture> {
  const stateDir = await mkdtemp(join(tmpdir(), 'dd-status-'))
  const parts: string[] = []
  const deps = {
    stateDir,
    stdout: { write: (chunk: string) => parts.push(chunk) },
    stderr: { write: () => undefined },
  } as unknown as CliDependencies
  cleanups.push(async () => {
    await rm(stateDir, { recursive: true, force: true })
  })
  return { stateDir, deps, text: () => parts.join('') }
}

/** 起一个本地监听，模拟服务在场。 */
async function listen(socketPath: string): Promise<Server> {
  const server = await new Promise<Server>((resolve) => {
    const created = createServer()
    created.listen(socketPath, () => resolve(created))
  })
  cleanups.push(async () => {
    await new Promise<void>((done) => server.close(() => done()))
  })
  return server
}

async function writePid(stateDir: string, pid: number): Promise<void> {
  await writeFile(daemonPidPath(stateDir), `${pid}\n`, 'utf8')
}

describe('daemon status', () => {
  it('服务不在时报未运行，并给出启动命令', async () => {
    const state = await createState()

    await runDaemonCommand({ deps: state.deps, json: false }, 'status')

    expect(state.text()).toContain('服务未运行')
    expect(state.text()).toContain('pm2 start deploydeck-daemon')
  })

  it('服务在跑且构建记录存在时，报构建时间', async () => {
    const state = await createState()
    await writeDaemonBuildRecord(daemonBuildRecordPath(state.stateDir), {
      pid: process.pid,
      buildMtimeMs: Date.parse('2026-12-09T12:19:00+08:00'),
      startedAt: '2026-12-09T12:20:00+08:00',
    })
    await listen(daemonSocketPath(state.stateDir))
    await writePid(state.stateDir, process.pid)

    await runDaemonCommand({ deps: state.deps, json: false }, 'status')

    expect(state.text()).toContain('服务运行中')
    expect(state.text()).toContain('构建 2026-12-09 12:19')
  })

  it('构建记录缺失时报未知，不猜一个时间', async () => {
    const state = await createState()
    await listen(daemonSocketPath(state.stateDir))
    await writePid(state.stateDir, process.pid)

    await runDaemonCommand({ deps: state.deps, json: false }, 'status')

    expect(state.text()).toContain('构建时间未知')
  })
})
