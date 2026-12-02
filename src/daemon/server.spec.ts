import { mkdtemp } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { startDaemon, type DaemonHandle } from './server.js'
import { DaemonUnavailableError } from '../errors.js'
import { encodeFrame } from './protocol.js'
import { runViaDaemon } from './client.js'
import { isSocketConnectable } from './socket.js'

const handles: DaemonHandle[] = []

afterEach(async () => {
  for (const handle of handles.splice(0)) {
    await handle.close()
  }
})

async function buildPaths(): Promise<{ socketPath: string; pidPath: string }> {
  const root = await mkdtemp(join(tmpdir(), 'deploydeck-daemon-'))
  return { socketPath: join(root, 'daemon.sock'), pidPath: join(root, 'daemon.pid') }
}

describe('常驻服务', () => {
  it('输出与退出码原样转发给客户端', async () => {
    const paths = await buildPaths()
    const daemon = await startDaemon({
      ...paths,
      execute: async ({ argv, write }) => {
        write('stdout', `hello ${argv.join(' ')}\n`)
        write('stderr', 'warn\n')
        return 3
      },
    })
    handles.push(daemon)

    let stdout = ''
    let stderr = ''
    const code = await runViaDaemon({
      socketPath: paths.socketPath,
      argv: ['profile', 'list'],
      cwd: process.cwd(),
      stdout: { write: (text) => { stdout += text } },
      stderr: { write: (text) => { stderr += text } },
      startDaemon: async () => {
        throw new Error('服务已就绪，不该拉起')
      },
      connectTimeoutMs: 2_000,
    })

    expect(code).toBe(3)
    expect(stdout).toBe('hello profile list\n')
    expect(stderr).toBe('warn\n')
  })

  it('多条命令并行执行，不等前一条结束（ADR-0048 决策 4）', async () => {
    const paths = await buildPaths()
    let running = 0
    let maxRunning = 0
    const daemon = await startDaemon({
      ...paths,
      execute: async ({ argv, write }) => {
        running += 1
        maxRunning = Math.max(maxRunning, running)
        await new Promise((resolve) => setTimeout(resolve, 60))
        running -= 1
        write('stdout', `${argv[0] ?? ''}\n`)
        return 0
      },
    })
    handles.push(daemon)

    const runOne = async (name: string): Promise<number> => await runViaDaemon({
      socketPath: paths.socketPath,
      argv: [name],
      cwd: process.cwd(),
      stdout: { write: () => undefined },
      stderr: { write: () => undefined },
      startDaemon: async () => {
        throw new Error('服务已就绪，不该拉起')
      },
      connectTimeoutMs: 2_000,
    })

    const codes = await Promise.all([runOne('a'), runOne('b'), runOne('c')])

    expect(codes).toEqual([0, 0, 0])
    expect(maxRunning).toBeGreaterThan(1)
  })

  it('已有服务在监听时，第二份服务拒绝启动，不抢 socket', async () => {
    const paths = await buildPaths()
    const first = await startDaemon({ ...paths, execute: async () => 0 })
    handles.push(first)

    await expect(
      startDaemon({ ...paths, execute: async () => 0 }),
    ).rejects.toBeInstanceOf(DaemonUnavailableError)

    // 第一份仍在服务：socket 换成第二份就是并发入口重新打开。
    expect(await isSocketConnectable(paths.socketPath)).toBe(true)
  })

  it('坏帧回一条错误，不静默丢请求', async () => {
    const paths = await buildPaths()
    const daemon = await startDaemon({ ...paths, execute: async () => 0 })
    handles.push(daemon)

    const received = await new Promise<string>((resolve) => {
      const socket = createConnection(paths.socketPath)
      let buffer = ''
      socket.setEncoding('utf8')
      socket.on('data', (chunk: string) => { buffer += chunk })
      socket.on('close', () => resolve(buffer))
      socket.on('connect', () => {
        socket.write(encodeFrame({ type: 'exec', id: 'x', argv: [], cwd: '' }))
      })
    })

    expect(received).toContain('DAEMON_BAD_FRAME')
  })
})
