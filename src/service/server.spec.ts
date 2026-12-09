import { afterEach, describe, expect, it } from 'vitest'
import { ConfigError } from '../errors.js'
import { startHttpService, type ExecExecutor, type ServiceHandle } from './server.js'

/**
 * 端口服务的行为用例。
 *
 * 只连本机回环端口，不连浏览器、不连 SSH、不产生费用。
 */

const handles: ServiceHandle[] = []

afterEach(async () => {
  await Promise.all(handles.splice(0).map(async (handle) => handle.close()))
})

async function start(execute: ExecExecutor): Promise<ServiceHandle> {
  const handle = await startHttpService({
    host: '127.0.0.1',
    port: 0,
    meta: { version: 'test', startedAt: '2026-12-10T03:00:00+08:00' },
    execute,
  })
  handles.push(handle)
  return handle
}

interface Frame {
  readonly type: string
  readonly stream?: string
  readonly text?: string
  readonly code?: number
}

async function readFrames(response: Response): Promise<readonly Frame[]> {
  const text = await response.text()
  return text
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Frame)
}

describe('deploydeck 服务：端口入口', () => {
  it('健康检查返回进程信息', async () => {
    const handle = await start(async () => 0)

    const response = await fetch(`${handle.url}/v1/health`)
    const body = (await response.json()) as Record<string, unknown>

    expect(response.status).toBe(200)
    expect(body['status']).toBe('ok')
    expect(body['pid']).toBe(process.pid)
    expect(body['version']).toBe('test')
  })

  it('执行命令：输出按流返回，退出码原样返回', async () => {
    const handle = await start(async ({ argv, write }) => {
      write('stdout', `argv=${argv.join(',')}\n`)
      write('stderr', '出错了\n')
      return 2
    })

    const response = await fetch(`${handle.url}/v1/exec`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ argv: ['status', '--json'], cwd: '/tmp' }),
    })

    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('application/x-ndjson')
    expect(await readFrames(response)).toEqual([
      { type: 'stream', stream: 'stdout', text: 'argv=status,--json\n' },
      { type: 'stream', stream: 'stderr', text: '出错了\n' },
      { type: 'exit', code: 2 },
    ])
  })

  it('两条命令并行执行，互不等待', async () => {
    let active = 0
    let maxActive = 0
    const handle = await start(async () => {
      active += 1
      maxActive = Math.max(maxActive, active)
      await new Promise((resolve) => setTimeout(resolve, 30))
      active -= 1
      return 0
    })

    const request = async (): Promise<Response> =>
      await fetch(`${handle.url}/v1/exec`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ argv: ['status'], cwd: '/tmp' }),
      })

    const responses = await Promise.all([request(), request()])

    expect(responses.map((response) => response.status)).toEqual([200, 200])
    expect(maxActive).toBe(2)
  })

  it('请求体不是合法 JSON 时返回 400 与稳定错误码', async () => {
    const handle = await start(async () => 0)

    const response = await fetch(`${handle.url}/v1/exec`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: 'not json',
    })
    const body = (await response.json()) as { error: { code: string } }

    expect(response.status).toBe(400)
    expect(body.error.code).toBe('CONFIG_INVALID')
  })

  it('未知路径返回 404', async () => {
    const handle = await start(async () => 0)

    const response = await fetch(`${handle.url}/v1/nope`)

    expect(response.status).toBe(404)
  })

  it('客户端中途断开不会打挂服务，命令继续收尾', async () => {
    let releaseCommand: () => void = () => {}
    const commandGate = new Promise<void>((resolve) => {
      releaseCommand = resolve
    })
    let markStarted: () => void = () => {}
    const started = new Promise<void>((resolve) => {
      markStarted = resolve
    })
    const handle = await start(async ({ write }) => {
      markStarted()
      await commandGate
      write('stdout', '收尾输出\n')
      return 0
    })
    const controller = new AbortController()
    const request = fetch(`${handle.url}/v1/exec`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ argv: ['run'], cwd: '/tmp' }),
      signal: controller.signal,
    }).catch(() => null)

    await started
    controller.abort()
    releaseCommand()
    await request
    await new Promise((resolve) => setTimeout(resolve, 50))

    const health = await fetch(`${handle.url}/v1/health`)

    expect(health.status).toBe(200)
  })

  it('端口已被占用时拒绝启动第二份', async () => {
    const first = await start(async () => 0)
    const port = Number(new URL(first.url).port)

    await expect(
      startHttpService({
        host: '127.0.0.1',
        port,
        meta: { version: 'test', startedAt: '2026-12-10T03:00:00+08:00' },
        execute: async () => 0,
      }),
    ).rejects.toBeInstanceOf(ConfigError)
  })
})
