import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createStateStore } from '../state/store.js'
import {
  createServicePageStore,
  resolveServicePageStorePath,
  SERVICE_PAGE_STORE_RELATIVE_PATH,
} from './service-page-store.js'

const temporaryDirs: string[] = []

afterEach(async () => {
  await Promise.all(
    temporaryDirs.splice(0).map(async (dir) => await rm(dir, { recursive: true, force: true })),
  )
})

async function tempRoot(): Promise<{ stateDir: string; configDir: string }> {
  const root = await mkdtemp(join(tmpdir(), 'deploydeck-service-page-'))
  temporaryDirs.push(root)
  return { stateDir: join(root, 'state'), configDir: join(root, 'config') }
}

function makeStore(
  dirs: { stateDir: string; configDir: string },
  now: () => Date = () => new Date('2026-12-20T00:00:00Z'),
): ReturnType<typeof createServicePageStore> {
  return createServicePageStore({
    ...dirs,
    lockTimeoutMs: 2000,
    lockRetryIntervalMs: 10,
    now,
  })
}

describe('服务页面 id 持久化', () => {
  it('落在 console/service-page.json，可写可读', async () => {
    const dirs = await tempRoot()
    expect(SERVICE_PAGE_STORE_RELATIVE_PATH).toBe('console/service-page.json')
    expect(resolveServicePageStorePath(dirs.stateDir)).toBe(
      join(dirs.stateDir, 'console', 'service-page.json'),
    )
    const store = makeStore(dirs)
    expect(await store.load()).toBeNull()

    await store.save('  PAGE-ABC123  ')
    expect(await store.load()).toBe('PAGE-ABC123')
    const stored = JSON.parse(
      await readFile(resolveServicePageStorePath(dirs.stateDir), 'utf8'),
    ) as Record<string, unknown>
    expect(stored['servicePageId']).toBe('PAGE-ABC123')
    expect(stored['updatedAt']).toBe('2026-12-20T00:00:00.000Z')
  })

  it('覆盖写入后读回新 id，不残留临时文件与锁文件', async () => {
    const dirs = await tempRoot()
    const store = makeStore(dirs)
    await store.save('PAGE-1')
    await store.save('PAGE-2')
    expect(await store.load()).toBe('PAGE-2')
    expect(await readdir(join(dirs.stateDir, 'console'))).toEqual(['service-page.json'])
    expect(await readdir(join(dirs.stateDir, 'locks')).catch(() => [])).toEqual([])
  })

  it('并发保存串行化，最终文件仍是合法 JSON，不留临时文件', async () => {
    const dirs = await tempRoot()
    const store = makeStore(dirs)
    await Promise.all(
      Array.from({ length: 12 }, async (_, index) => await store.save(`PAGE-${String(index)}`)),
    )
    const finalId = await store.load()
    expect(finalId).toMatch(/^PAGE-\d+$/)
    expect(await readdir(join(dirs.stateDir, 'console'))).toEqual(['service-page.json'])
    expect(await readdir(join(dirs.stateDir, 'locks')).catch(() => [])).toEqual([])
  })

  it('文件损坏、缺字段或空 id 按没有记录处理，不抛错', async () => {
    const dirs = await tempRoot()
    const store = makeStore(dirs)
    const path = resolveServicePageStorePath(dirs.stateDir)
    await mkdir(join(dirs.stateDir, 'console'), { recursive: true })
    await writeFile(path, 'not json', 'utf8')
    expect(await store.load()).toBeNull()
    await writeFile(path, '{"servicePageId":123}', 'utf8')
    expect(await store.load()).toBeNull()
    await writeFile(path, '{"servicePageId":"   ","updatedAt":"x"}', 'utf8')
    expect(await store.load()).toBeNull()
  })

  it('拒绝写入空 id；状态目录位于配置目录内时构造即拒绝', async () => {
    const dirs = await tempRoot()
    const store = makeStore(dirs)
    await expect(store.save('   ')).rejects.toThrow()
    expect(() =>
      createServicePageStore({
        stateDir: join(dirs.configDir, 'nested-state'),
        configDir: dirs.configDir,
        lockTimeoutMs: 2000,
        lockRetryIntervalMs: 10,
      }),
    ).toThrow(/状态目录不能位于配置目录内/)
  })

  it('禁止写配置目录：与 StateStore 同一路径校验', async () => {
    const dirs = await tempRoot()
    const stateStore = createStateStore({
      stateDir: dirs.stateDir,
      configDir: dirs.configDir,
      lockTimeoutMs: 2000,
      lockRetryIntervalMs: 10,
    })
    await expect(
      stateStore.writeJson('../config/escape.json', { servicePageId: 'x' }),
    ).rejects.toThrow()
    expect(await readdir(dirs.configDir).catch(() => [])).toEqual([])
  })
})
