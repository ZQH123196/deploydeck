import { afterEach, describe, expect, it } from 'vitest'
import { ServiceUnavailableError } from '../errors.js'
import { startHttpService, type ServiceHandle } from '../service/server.js'
import { readServiceHealth, runViaService } from './service-client.js'

/**
 * 服务客户端的转发用例。
 *
 * 客户端连本机回环端口上的真服务；服务里的执行器是假的。
 * 不连浏览器、不连 SSH、不产生费用。
 */

const handles: ServiceHandle[] = []

afterEach(async () => {
  await Promise.all(handles.splice(0).map(async (handle) => handle.close()))
})

async function start(execute: Parameters<typeof startHttpService>[0]['execute']): Promise<ServiceHandle> {
  const handle = await startHttpService({
    host: '127.0.0.1',
    port: 0,
    meta: { version: 'test', startedAt: '2026-12-10T03:00:00+08:00' },
    execute,
  })
  handles.push(handle)
  return handle
}

describe('CLI 客户端：经端口执行命令', () => {
  it('把 argv 交给服务，并按原样打印两路输出', async () => {
    let receivedArgv: readonly string[] = []
    const handle = await start(async ({ argv, cwd, write }) => {
      receivedArgv = argv
      write('stdout', `cwd=${cwd}\n`)
      write('stderr', '注意\n')
      return 0
    })
    let stdout = ''
    let stderr = ''

    const code = await runViaService({
      baseUrl: handle.url,
      argv: ['plan', 'show'],
      cwd: '/tmp',
      stdout: { write: (text) => { stdout += text } },
      stderr: { write: (text) => { stderr += text } },
    })

    expect(code).toBe(0)
    expect(receivedArgv).toEqual(['plan', 'show'])
    expect(stdout).toBe('cwd=/tmp\n')
    expect(stderr).toBe('注意\n')
  })

  it('退出码原样返回', async () => {
    const handle = await start(async () => 2)

    const code = await runViaService({
      baseUrl: handle.url,
      argv: ['run'],
      cwd: '/tmp',
      stdout: { write: () => {} },
      stderr: { write: () => {} },
    })

    expect(code).toBe(2)
  })

  it('服务未运行时抛 SERVICE_UNAVAILABLE', async () => {
    const handle = await start(async () => 0)
    const url = handle.url
    await handle.close()
    handles.splice(handles.indexOf(handle), 1)

    await expect(
      runViaService({
        baseUrl: url,
        argv: ['status'],
        cwd: '/tmp',
        stdout: { write: () => {} },
        stderr: { write: () => {} },
      }),
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' })
  })
})

describe('CLI 客户端：健康检查', () => {
  it('服务在跑时读到 pid 与版本', async () => {
    const handle = await start(async () => 0)

    const health = await readServiceHealth(handle.url)

    expect(health.pid).toBe(process.pid)
    expect(health.version).toBe('test')
  })

  it('服务不在时抛 SERVICE_UNAVAILABLE', async () => {
    const handle = await start(async () => 0)
    const url = handle.url
    await handle.close()
    handles.splice(handles.indexOf(handle), 1)

    await expect(readServiceHealth(url)).rejects.toBeInstanceOf(ServiceUnavailableError)
  })
})
