import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ActionStore } from './action-store.js'
import { ACTIONS_FILE, createActionStore } from './action-store.js'
import { createStateStore } from './store.js'

/**
 * 动作记录的落盘用例。
 *
 * 判据：
 * - 一行一个动作，只追加不重写。
 * - 写前按 schema 校验。形状不对即抛错，不落半条。
 */

const temporaryParents: string[] = []

afterEach(async () => {
  while (temporaryParents.length > 0) {
    const parent = temporaryParents.pop()
    if (parent !== undefined) {
      await rm(parent, { recursive: true, force: true })
    }
  }
})

async function createActionStoreUnderTemporaryDirectory(): Promise<{
  readonly actions: ActionStore
  readonly stateDir: string
}> {
  const baseDirectory = join(process.cwd(), '.tmp')
  await mkdir(baseDirectory, { recursive: true })
  const parent = await mkdtemp(join(baseDirectory, 'action-store-spec-'))
  temporaryParents.push(parent)
  const stateDir = join(parent, 'state')
  const store = createStateStore({
    stateDir,
    configDir: join(parent, 'config'),
    lockTimeoutMs: 1_000,
    lockRetryIntervalMs: 10,
  })
  return { actions: createActionStore(store), stateDir }
}

async function readRecords(stateDir: string): Promise<readonly Record<string, unknown>[]> {
  const text = await readFile(join(stateDir, ACTIONS_FILE), 'utf8')
  return text
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>)
}

describe('动作记录：只追加', () => {
  it('两次追加得到两行，顺序与写出顺序一致', async () => {
    // Arrange
    const { actions, stateDir } = await createActionStoreUnderTemporaryDirectory()

    // Act
    await actions.append({
      kind: 'power',
      instanceId: '实例甲',
      startedAt: '2026-11-29T10:00:00.000+08:00',
      finishedAt: '2026-11-29T10:00:05.000+08:00',
      durationMs: 5_000,
      outcome: 'succeeded',
      powerOnMode: 'gpu',
    })
    await actions.append({
      kind: 'shell',
      instanceId: '实例甲',
      startedAt: '2026-11-29T10:00:06.000+08:00',
      finishedAt: '2026-11-29T10:00:09.000+08:00',
      durationMs: 3_000,
      outcome: 'failed',
      exitCode: 1,
    })

    // Assert
    const records = await readRecords(stateDir)
    expect(records).toHaveLength(2)
    expect(records[0]).toMatchObject({ kind: 'power', powerOnMode: 'gpu', durationMs: 5_000 })
    expect(records[1]).toMatchObject({ kind: 'shell', exitCode: 1, outcome: 'failed' })
  })
})

describe('动作记录：形状校验', () => {
  it('形状不对即抛错，不写半条', async () => {
    // Arrange
    const { actions, stateDir } = await createActionStoreUnderTemporaryDirectory()

    // Act
    const error = await actions
      .append({
        kind: 'not-a-kind',
        instanceId: '实例甲',
        startedAt: '2026-11-29T10:00:00.000+08:00',
        finishedAt: '2026-11-29T10:00:05.000+08:00',
        durationMs: 5_000,
        outcome: 'succeeded',
      } as never)
      .catch((caught: unknown) => caught)

    // Assert
    expect(error).toBeInstanceOf(Error)
    await expect(readFile(join(stateDir, ACTIONS_FILE), 'utf8')).rejects.toThrow()
  })
})
