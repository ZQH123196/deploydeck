import { afterEach, describe, expect, it } from 'vitest'
import { ConfigError } from '../errors.js'
import {
  startHttpService,
  type AccessControl,
  type ExecExecutor,
  type ServiceHandle,
} from './server.js'

/**
 * 端口服务的行为用例。
 *
 * 只连本机回环端口，不连浏览器、不连 SSH、不产生费用。
 */

const handles: ServiceHandle[] = []

afterEach(async () => {
  await Promise.all(handles.splice(0).map(async (handle) => handle.close()))
})

async function start(execute: ExecExecutor, access?: AccessControl): Promise<ServiceHandle> {
  const handle = await startHttpService({
    host: '127.0.0.1',
    port: 0,
    meta: { version: 'test', startedAt: '2026-12-10T03:00:00+08:00' },
    execute,
    ...(access === undefined ? {} : { access }),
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
  it('访问额度：status 返回用量，permit 每次追加固定额度', async () => {
    let grants = 0
    const status = {
      domain: 'www.autodl.com',
      profileKey: 'chrome-profile',
      tenMinuteCount: 1,
      tenMinuteLimit: 100,
      dayCount: 10,
      dayLimit: 1000,
      hardStopAt: 1500,
      remaining: 1490,
      grants: 0,
      nextTenMinuteAt: null,
      nextAllowedAt: null,
      warnings: [],
    }
    const handle = await start(async () => 0, {
      status: async () => status,
      permit: async () => {
        grants += 1000
        return { ...status, grants }
      },
    })

    const statusResponse = await fetch(`${handle.url}/v1/access/status`)
    expect(statusResponse.status).toBe(200)
    expect((await statusResponse.json()) as Record<string, unknown>).toMatchObject({
      domain: 'www.autodl.com',
      dayCount: 10,
    })

    const permitResponse = await fetch(`${handle.url}/v1/access/permit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    expect(permitResponse.status).toBe(200)
    expect(((await permitResponse.json()) as Record<string, unknown>)['grants']).toBe(1000)
  })

  it('访问额度：permit 拒绝自定义 count', async () => {
    const handle = await start(async () => 0, {
      status: async () => {
        throw new Error('本用例不应读状态')
      },
      permit: async () => {
        throw new Error('本用例不应追加额度')
      },
    })

    const response = await fetch(`${handle.url}/v1/access/permit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ count: 500 }),
    })
    expect(response.status).toBe(400)
  })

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

  it('请求体超过 1 MiB 时返回 413 与稳定错误码', async () => {
    const handle = await start(async () => 0)
    const big = JSON.stringify({ argv: ['status'], cwd: '/tmp', padding: 'x'.repeat(1024 * 1024) })

    const response = await fetch(`${handle.url}/v1/exec`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: big,
    })
    const body = (await response.json()) as { error: { code: string } }

    expect(response.status).toBe(413)
    expect(body.error.code).toBe('CONFIG_INVALID')
  })

  it('permit 请求体为空时仍然合法', async () => {
    let grants = 0
    const handle = await start(async () => 0, {
      status: async () => {
        throw new Error('本用例不应读状态')
      },
      permit: async () => {
        grants += 1000
        return {
          domain: 'www.autodl.com',
          profileKey: 'chrome-profile',
          tenMinuteCount: 0,
          tenMinuteLimit: 100,
          dayCount: 0,
          dayLimit: 1000,
          hardStopAt: 1500,
          remaining: 1500,
          grants,
          nextTenMinuteAt: null,
          nextAllowedAt: null,
          warnings: [],
        }
      },
    })

    const response = await fetch(`${handle.url}/v1/access/permit`, { method: 'POST' })
    expect(response.status).toBe(200)
    expect(((await response.json()) as Record<string, unknown>)['grants']).toBe(1000)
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

describe('deploydeck 服务：页面清单与中止', () => {
  it('pages 返回清单，不经 execute', async () => {
    let executed = 0
    const handle = await startHttpService({
      host: '127.0.0.1',
      port: 0,
      meta: { version: 'test', startedAt: '2026-12-13T10:00:00+08:00' },
      execute: async () => {
        executed += 1
        return 0
      },
      pages: {
        list: async () => ({
          chromeRunning: true,
          pages: [
            {
              id: 'PAGE-1',
              url: 'https://www.autodl.com/console/instance/list',
              title: 'AutoDL',
              servicePage: true,
            },
          ],
        }),
      },
    })
    handles.push(handle)

    const response = await fetch(`${handle.url}/v1/pages`)

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      chromeRunning: true,
      pages: [
        {
          id: 'PAGE-1',
          url: 'https://www.autodl.com/console/instance/list',
          title: 'AutoDL',
          servicePage: true,
        },
      ],
    })
    expect(executed).toBe(0)
  })

  it('kill 中止当前占用者并回传它', async () => {
    const handle = await startHttpService({
      host: '127.0.0.1',
      port: 0,
      meta: { version: 'test', startedAt: '2026-12-13T10:00:00+08:00' },
      execute: async () => 0,
      kill: { kill: () => ({ name: 'run-deploy', startedAtMs: 1_000 }) },
    })
    handles.push(handle)

    const response = await fetch(`${handle.url}/v1/kill`, { method: 'POST' })

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      killed: true,
      occupant: { name: 'run-deploy', startedAtMs: 1_000 },
    })
  })

  it('没有占用者时 kill 回传 killed: false', async () => {
    const handle = await startHttpService({
      host: '127.0.0.1',
      port: 0,
      meta: { version: 'test', startedAt: '2026-12-13T10:00:00+08:00' },
      execute: async () => 0,
      kill: { kill: () => null },
    })
    handles.push(handle)

    const response = await fetch(`${handle.url}/v1/kill`, { method: 'POST' })

    expect(await response.json()).toEqual({ killed: false, occupant: null })
  })

  it('没配置清单与中止入口时返回 404', async () => {
    const handle = await start(async () => 0)

    expect((await fetch(`${handle.url}/v1/pages`)).status).toBe(404)
    expect((await fetch(`${handle.url}/v1/kill`, { method: 'POST' })).status).toBe(404)
  })
})
