import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  readBuildMtimeMs,
  readDaemonBuildRecord,
  removeDaemonBuildRecord,
  writeDaemonBuildRecord,
} from './build-record.js'

/**
 * 构建记录的行为用例（ADR-0050 决策 5）。
 *
 * 判据：
 * - 记录写进去能原样读回。
 * - 文件不在、形状不对，一律返回 null。调用方按「没有记录」处理。
 * - 读构建产物的 mtime 是纯文件操作，读不到即抛错。
 */

let root = ''

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'dd-build-record-'))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('构建记录', () => {
  it('写进去能原样读回', async () => {
    const path = join(root, 'daemon.build.json')
    const record = {
      pid: 1234,
      buildMtimeMs: Date.parse('2026-12-09T12:19:00+08:00'),
      startedAt: '2026-12-09T12:20:00+08:00',
    }

    await writeDaemonBuildRecord(path, record)

    expect(await readDaemonBuildRecord(path)).toEqual(record)
  })

  it('文件不在时返回 null', async () => {
    expect(await readDaemonBuildRecord(join(root, 'missing.json'))).toBeNull()
  })

  it('字段缺失时返回 null，不拿半个记录凑合', async () => {
    const path = join(root, 'broken.json')
    await writeFile(path, '{"pid": 1}\n', 'utf8')

    expect(await readDaemonBuildRecord(path)).toBeNull()
  })

  it('删除后读不到', async () => {
    const path = join(root, 'daemon.build.json')
    await writeDaemonBuildRecord(path, { pid: 1, buildMtimeMs: 1, startedAt: '2026-12-09T12:20:00+08:00' })

    await removeDaemonBuildRecord(path)

    expect(await readDaemonBuildRecord(path)).toBeNull()
  })

  it('读构建产物的 mtime 取文件真实值', async () => {
    const path = join(root, 'main.js')
    await writeFile(path, '// build\n', 'utf8')

    expect(await readBuildMtimeMs(path)).toBeGreaterThan(0)
  })
})
