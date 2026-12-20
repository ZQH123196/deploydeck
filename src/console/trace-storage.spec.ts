import { mkdtemp, mkdir, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Logger } from '../logging/logger.js'
import {
  buildTraceStorageWarning,
  checkAndWarnTraceStorage,
  DEFAULT_TRACE_STORAGE_WARN_BYTES,
  inspectTraceStorage,
} from './trace-storage.js'

const temporaryDirs: string[] = []

afterEach(async () => {
  await Promise.all(
    temporaryDirs.splice(0).map(async (dir) => await rm(dir, { recursive: true, force: true })),
  )
})

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'deploydeck-trace-storage-'))
  temporaryDirs.push(dir)
  return dir
}

function fakeLogger(): {
  readonly logger: Logger
  readonly warnings: Array<{ readonly event: string; readonly fields?: Record<string, unknown> }>
} {
  const warnings: Array<{ readonly event: string; readonly fields?: Record<string, unknown> }> = []
  const logger: Logger = {
    info: () => undefined,
    warn: (event, fields) => {
      warnings.push({ event, ...(fields === undefined ? {} : { fields }) })
    },
    error: () => undefined,
  }
  return { logger, warnings }
}

describe('trace 磁盘占用统计与超阈值提示', () => {
  it('默认阈值是 1 GiB', () => {
    expect(DEFAULT_TRACE_STORAGE_WARN_BYTES).toBe(1024 * 1024 * 1024)
  })

  it('统计状态目录下所有 traces/ 目录；超阈值生成含最旧 zip 与清理建议的告警', async () => {
    const stateDir = await tempDir()
    const runTraces = join(stateDir, 'runs', 'run-1', 'traces')
    const rawDir = join(runTraces, 'raw')
    const statusTraces = join(stateDir, 'status', 'console', 'traces')
    await mkdir(rawDir, { recursive: true })
    await mkdir(statusTraces, { recursive: true })
    const oldZip = join(rawDir, 'trace-old.zip')
    const newZip = join(statusTraces, 'trace-new.zip')
    await writeFile(oldZip, Buffer.alloc(120))
    await writeFile(newZip, Buffer.alloc(80))
    await writeFile(join(runTraces, 'index.jsonl'), '{"id":"old"}\n')
    // 状态目录里的其它证据不进 trace 统计。
    await mkdir(join(stateDir, 'shell', 'inst-1'), { recursive: true })
    await writeFile(join(stateDir, 'shell', 'inst-1', 'command.log'), Buffer.alloc(1000))
    const oldTime = new Date('2026-12-18T00:00:00Z')
    const newTime = new Date('2026-12-19T00:00:00Z')
    await utimes(oldZip, oldTime, oldTime)
    await utimes(newZip, newTime, newTime)

    const inspection = await inspectTraceStorage({
      stateDir,
      thresholdBytes: 150,
      maxOldestZips: 1,
    })
    expect(inspection.currentBytes).toBe(120 + 80 + '{"id":"old"}\n'.length)
    expect(inspection.fileCount).toBe(3)
    expect(inspection.zipCount).toBe(2)
    expect(inspection.overThreshold).toBe(true)
    expect(inspection.tracePaths).toHaveLength(2)
    expect(inspection.oldestZips).toHaveLength(1)
    expect(inspection.oldestZips[0]?.path).toBe(oldZip)
    expect(inspection.oldestZips[0]?.bytes).toBe(120)

    const warning = buildTraceStorageWarning(inspection)
    expect(warning).not.toBeNull()
    expect(warning?.currentBytes).toBe(inspection.currentBytes)
    expect(warning?.thresholdBytes).toBe(150)
    expect(warning?.oldestZips[0]?.path).toBe(oldZip)
    expect(warning?.cleanupHint).toContain('traces/raw/*.zip')
    expect(warning?.cleanupHint).toContain('traces/index.jsonl')
  })

  it('配置部署目录时只统计部署目录的 traces/，不扫状态目录', async () => {
    const root = await tempDir()
    const stateDir = join(root, 'state')
    const deployDir = join(root, 'r01-summary')
    const rawDir = join(deployDir, 'traces', 'raw')
    await mkdir(rawDir, { recursive: true })
    await mkdir(join(stateDir, 'runs', 'run-1', 'traces'), { recursive: true })
    await writeFile(join(stateDir, 'runs', 'run-1', 'traces', 'state-only.zip'), Buffer.alloc(500))
    await writeFile(join(rawDir, 'deploy.zip'), Buffer.alloc(300))
    await writeFile(join(deployDir, 'traces', 'index.jsonl'), '{}\n')

    const inspection = await inspectTraceStorage({
      stateDir,
      deployDir,
      thresholdBytes: 500,
    })
    expect(inspection.tracePaths).toEqual([join(deployDir, 'traces')])
    expect(inspection.currentBytes).toBe(303)
    expect(inspection.fileCount).toBe(2)
    expect(inspection.zipCount).toBe(1)
    expect(inspection.overThreshold).toBe(false)
    expect(buildTraceStorageWarning(inspection)).toBeNull()
  })

  it('未超阈值不打 warning；超阈值打 console.trace.storage_warning 且不删除任何文件', async () => {
    const stateDir = await tempDir()
    const rawDir = join(stateDir, 'power', 'inst-1', 'traces', 'raw')
    await mkdir(rawDir, { recursive: true })
    const zip = join(rawDir, 'trace-1.zip')
    await writeFile(zip, Buffer.alloc(64))
    const { logger, warnings } = fakeLogger()

    await expect(
      checkAndWarnTraceStorage({ stateDir, thresholdBytes: 64, logger }),
    ).resolves.toBeNull()
    expect(warnings).toEqual([])

    const warning = await checkAndWarnTraceStorage({ stateDir, thresholdBytes: 32, logger })
    expect(warning?.currentBytes).toBe(64)
    expect(warnings).toHaveLength(1)
    expect(warnings[0]?.event).toBe('console.trace.storage_warning')
    expect(warnings[0]?.fields?.['currentBytes']).toBe(64)
    expect(warnings[0]?.fields?.['thresholdBytes']).toBe(32)
    // 只提示不自动删除：文件必须仍在。
    expect(await inspectTraceStorage({ stateDir, thresholdBytes: 32 })).toMatchObject({
      currentBytes: 64,
      fileCount: 1,
    })
  })
})
