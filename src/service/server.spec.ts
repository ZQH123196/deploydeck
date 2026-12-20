import { afterEach, describe, expect, it } from 'vitest'
import { ConfigError } from '../errors.js'
import { startHttpService, type AccessControl, type ServiceHandle } from './server.js'

/**
 * 端口服务的行为用例。
 *
 * 只连本机回环端口，不连浏览器、不连 SSH、不产生费用。
 */

const handles: ServiceHandle[] = []

afterEach(async () => {
  await Promise.all(handles.splice(0).map(async (handle) => await handle.close()))
})

async function start(access?: AccessControl): Promise<ServiceHandle> {
  const handle = await startHttpService({
    host: '127.0.0.1',
    port: 0,
    meta: { version: 'test', startedAt: '2026-12-10T03:00:00+08:00' },
    ...(access === undefined ? {} : { access }),
  })
  handles.push(handle)
  return handle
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
    const handle = await start({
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
    const handle = await start({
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
    const handle = await start()

    const response = await fetch(`${handle.url}/v1/health`)
    const body = (await response.json()) as Record<string, unknown>

    expect(response.status).toBe(200)
    expect(body['status']).toBe('ok')
    expect(body['pid']).toBe(process.pid)
    expect(body['version']).toBe('test')
    expect(body['traceStorageWarning']).toBeNull()
  })

  it('健康检查返回 traceStorageWarning（超阈值时含占用、阈值、路径与清理建议）', async () => {
    const warning = {
      currentBytes: 2048,
      thresholdBytes: 1024,
      tracePath: '/tmp/deploy/r01/traces',
      fileCount: 2,
      zipCount: 1,
      oldestZips: [
        {
          path: '/tmp/deploy/r01/traces/raw/old.zip',
          bytes: 2048,
          modifiedAt: '2026-12-20T00:00:00.000Z',
        },
      ],
      cleanupHint: '仅删除 traces/raw/*.zip，保留 traces/index.jsonl。',
    }
    const handle = await startHttpService({
      host: '127.0.0.1',
      port: 0,
      meta: { version: 'test', startedAt: '2026-12-20T00:00:00+08:00' },
      traceStorage: async () => warning,
    })
    handles.push(handle)

    const response = await fetch(`${handle.url}/v1/health`)
    expect(response.status).toBe(200)
    expect((await response.json()) as Record<string, unknown>).toMatchObject({
      status: 'ok',
      traceStorageWarning: warning,
    })
  })

  it('旧 /v1/exec 契约已删除：任何方法都返回 404', async () => {
    const handle = await start()
    for (const method of ['GET', 'POST']) {
      const response = await fetch(`${handle.url}/v1/exec`, {
        method,
        ...(method === 'POST'
          ? {
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ argv: ['status'], cwd: '/tmp' }),
            }
          : {}),
      })
      expect(response.status).toBe(404)
      expect(await response.json()).toMatchObject({ error: { code: 'NOT_FOUND' } })
    }
  })

  it('请求体不是合法 JSON 时返回 400 与稳定错误码', async () => {
    const handle = await start({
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
      body: 'not json',
    })
    const body = (await response.json()) as { error: { code: string } }

    expect(response.status).toBe(400)
    expect(body.error.code).toBe('CONFIG_INVALID')
  })

  it('请求体超过 1 MiB 时返回 413 与稳定错误码', async () => {
    const handle = await start({
      status: async () => {
        throw new Error('本用例不应读状态')
      },
      permit: async () => {
        throw new Error('本用例不应追加额度')
      },
    })
    const big = JSON.stringify({ padding: 'x'.repeat(1024 * 1024) })

    const response = await fetch(`${handle.url}/v1/access/permit`, {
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
    const handle = await start({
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
    const handle = await start()
    const response = await fetch(`${handle.url}/v1/nope`)
    expect(response.status).toBe(404)
  })

  it('端口已被占用时拒绝启动第二份', async () => {
    const first = await start()
    const port = Number(new URL(first.url).port)

    await expect(
      startHttpService({
        host: '127.0.0.1',
        port,
        meta: { version: 'test', startedAt: '2026-12-10T03:00:00+08:00' },
      }),
    ).rejects.toBeInstanceOf(ConfigError)
  })
})

describe('deploydeck 服务：页面清单与中止', () => {
  it('pages 返回清单', async () => {
    const handle = await startHttpService({
      host: '127.0.0.1',
      port: 0,
      meta: { version: 'test', startedAt: '2026-12-13T10:00:00+08:00' },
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
  })

  it('pages cleanup 支持 dryRun 与执行模式，并校验请求体', async () => {
    const calls: boolean[] = []
    const result = {
      dryRun: false,
      chromeRunning: true,
      servicePageId: 'SERVICE',
      totalPages: 3,
      duplicates: [{ id: 'DUP', url: 'https://www.autodl.com/console/image' }],
      closed: [],
      failed: [],
    }
    const handle = await startHttpService({
      host: '127.0.0.1',
      port: 0,
      meta: { version: 'test', startedAt: '2026-12-20T00:00:00+08:00' },
      pages: {
        list: async () => ({ chromeRunning: true, pages: [] }),
        cleanup: async ({ dryRun }) => {
          calls.push(dryRun)
          return { ...result, dryRun }
        },
      },
    })
    handles.push(handle)

    const empty = await fetch(`${handle.url}/v1/pages/cleanup`, { method: 'POST' })
    expect(empty.status).toBe(200)
    expect(((await empty.json()) as Record<string, unknown>)['dryRun']).toBe(false)

    const dry = await fetch(`${handle.url}/v1/pages/cleanup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ dryRun: true }),
    })
    expect(dry.status).toBe(200)
    expect(((await dry.json()) as Record<string, unknown>)['dryRun']).toBe(true)
    expect(calls).toEqual([false, true])

    const badField = await fetch(`${handle.url}/v1/pages/cleanup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ dryRun: true, extra: 1 }),
    })
    expect(badField.status).toBe(400)
    expect(((await badField.json()) as { error: { code: string } }).error.code).toBe('CONFIG_INVALID')

    const badType = await fetch(`${handle.url}/v1/pages/cleanup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ dryRun: 'yes' }),
    })
    expect(badType.status).toBe(400)

    const badJson = await fetch(`${handle.url}/v1/pages/cleanup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{not json',
    })
    expect(badJson.status).toBe(400)

    const badContentType = await fetch(`${handle.url}/v1/pages/cleanup`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: '{}',
    })
    expect(badContentType.status).toBe(415)
  })

  it('没配置 cleanup 时 /v1/pages/cleanup 返回 404', async () => {
    const handle = await start()
    expect((await fetch(`${handle.url}/v1/pages/cleanup`, { method: 'POST' })).status).toBe(404)
  })

  it('kill 中止当前占用者并回传它', async () => {
    const handle = await startHttpService({
      host: '127.0.0.1',
      port: 0,
      meta: { version: 'test', startedAt: '2026-12-13T10:00:00+08:00' },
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
      kill: { kill: () => null },
    })
    handles.push(handle)

    const response = await fetch(`${handle.url}/v1/kill`, { method: 'POST' })
    expect(await response.json()).toEqual({ killed: false, occupant: null })
  })

  it('没配置清单与中止入口时返回 404', async () => {
    const handle = await start()
    expect((await fetch(`${handle.url}/v1/pages`)).status).toBe(404)
    expect((await fetch(`${handle.url}/v1/kill`, { method: 'POST' })).status).toBe(404)
  })
})
