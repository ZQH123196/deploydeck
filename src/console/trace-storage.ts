import { readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { Logger } from '../logging/logger.js'
import { isErrnoCode } from '../util/validate.js'

/**
 * Playwright trace 磁盘占用统计与超阈值提示。
 *
 * 判据（Item #52 / ADR-0010 修订）：
 * 1. 默认阈值 1 GiB（1024 × 1024 × 1024 字节）。
 * 2. 只提示，不自动删除：trace 是排障证据，自动清理可能删掉关键现场。
 * 3. 统计范围：指定部署目录时只扫 `<部署目录>/traces`；否则扫状态目录下所有 `traces/` 目录。
 * 4. 告警清单列出最旧 zip，提醒只手动删旧 zip（部署目录为 `traces/raw/*.zip`），保留 `index.jsonl`。
 */

export const TRACES_DIRECTORY_NAME = 'traces'
export const TRACE_RAW_DIRECTORY_NAME = 'raw'
export const TRACE_INDEX_FILE_NAME = 'index.jsonl'
export const DEFAULT_TRACE_STORAGE_WARN_BYTES = 1024 * 1024 * 1024
export const DEFAULT_OLDEST_ZIP_COUNT = 5

export interface TraceStorageCheckOptions {
  /** 未配置部署目录时扫描的状态目录。 */
  readonly stateDir?: string
  /** 部署目录。给出时只统计 `<deployDir>/traces`。 */
  readonly deployDir?: string
  /** 告警阈值，字节。缺省 1 GiB。 */
  readonly thresholdBytes?: number
}

export interface TraceStorageFileInfo {
  /** 文件绝对路径。 */
  readonly path: string
  readonly bytes: number
  /** 修改时刻，UTC ISO 串。 */
  readonly modifiedAt: string
}

export interface TraceStorageInspection {
  readonly currentBytes: number
  readonly thresholdBytes: number
  readonly tracePaths: readonly string[]
  readonly fileCount: number
  readonly zipCount: number
  readonly oldestZips: readonly TraceStorageFileInfo[]
  readonly overThreshold: boolean
}

export interface TraceStorageWarning {
  readonly currentBytes: number
  readonly thresholdBytes: number
  readonly tracePath: string
  readonly fileCount: number
  readonly zipCount: number
  readonly oldestZips: readonly TraceStorageFileInfo[]
  readonly cleanupHint: string
}

interface CollectedFile {
  readonly path: string
  readonly bytes: number
  readonly mtimeMs: number
}

async function collectFilesInDirectory(
  directory: string,
  files: CollectedFile[],
): Promise<void> {
  let entries
  try {
    entries = await readdir(directory, { withFileTypes: true })
  } catch (error: unknown) {
    if (isErrnoCode(error, 'ENOENT')) {
      return
    }
    throw error
  }
  for (const entry of entries) {
    const fullPath = join(directory, entry.name)
    if (entry.isSymbolicLink()) {
      continue
    }
    if (entry.isDirectory()) {
      await collectFilesInDirectory(fullPath, files)
      continue
    }
    if (!entry.isFile()) {
      continue
    }
    try {
      const info = await stat(fullPath)
      files.push({ path: fullPath, bytes: info.size, mtimeMs: info.mtimeMs })
    } catch (error: unknown) {
      if (!isErrnoCode(error, 'ENOENT')) {
        throw error
      }
      // 单个文件在扫描期间被手工清理掉：按不存在处理，不影响统计。
    }
  }
}

interface ScanResult {
  readonly tracePaths: string[]
  readonly files: CollectedFile[]
}

async function scanTraceRoots(options: TraceStorageCheckOptions): Promise<ScanResult> {
  const tracePaths: string[] = []
  const files: CollectedFile[] = []
  if (options.deployDir !== undefined && options.deployDir.length > 0) {
    const root = join(options.deployDir, TRACES_DIRECTORY_NAME)
    let info
    try {
      info = await stat(root)
    } catch (error: unknown) {
      if (isErrnoCode(error, 'ENOENT')) {
        return { tracePaths, files }
      }
      throw error
    }
    if (info.isDirectory()) {
      tracePaths.push(root)
      await collectFilesInDirectory(root, files)
    }
    return { tracePaths, files }
  }
  if (options.stateDir === undefined || options.stateDir.length === 0) {
    return { tracePaths, files }
  }
  const walk = async (directory: string): Promise<void> => {
    let entries
    try {
      entries = await readdir(directory, { withFileTypes: true })
    } catch (error: unknown) {
      if (isErrnoCode(error, 'ENOENT')) {
        return
      }
      throw error
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) {
        continue
      }
      if (entry.name === 'chrome-profile' || entry.name === 'locks') {
        continue
      }
      const fullPath = join(directory, entry.name)
      if (entry.name === TRACES_DIRECTORY_NAME) {
        tracePaths.push(fullPath)
        await collectFilesInDirectory(fullPath, files)
        continue
      }
      await walk(fullPath)
    }
  }
  await walk(options.stateDir)
  return { tracePaths, files }
}

/** 统计 trace 目录占用；只读，不删除任何文件。 */
export async function inspectTraceStorage(
  options: TraceStorageCheckOptions & { readonly maxOldestZips?: number } = {},
): Promise<TraceStorageInspection> {
  const thresholdBytes = options.thresholdBytes ?? DEFAULT_TRACE_STORAGE_WARN_BYTES
  if (!Number.isFinite(thresholdBytes) || thresholdBytes <= 0) {
    throw new Error(`trace 告警阈值必须是正数，当前值：${String(thresholdBytes)}。`)
  }
  const scan = await scanTraceRoots(options)
  let currentBytes = 0
  let fileCount = 0
  const zipFiles: CollectedFile[] = []
  for (const file of scan.files) {
    currentBytes += file.bytes
    fileCount += 1
    if (file.path.toLowerCase().endsWith('.zip')) {
      zipFiles.push(file)
    }
  }
  const maxOldest = options.maxOldestZips ?? DEFAULT_OLDEST_ZIP_COUNT
  zipFiles.sort((left, right) => {
    const delta = left.mtimeMs - right.mtimeMs
    return delta !== 0 ? delta : left.path.localeCompare(right.path)
  })
  const oldestZips: TraceStorageFileInfo[] = zipFiles.slice(0, maxOldest).map((file) => ({
    path: file.path,
    bytes: file.bytes,
    modifiedAt: new Date(file.mtimeMs).toISOString(),
  }))
  return {
    currentBytes,
    thresholdBytes,
    tracePaths: scan.tracePaths,
    fileCount,
    zipCount: zipFiles.length,
    oldestZips,
    overThreshold: currentBytes > thresholdBytes,
  }
}

const CLEANUP_HINT =
  '请手动清理旧 trace：只删除最旧的 trace zip（部署目录下为 traces/raw/*.zip），' +
  '保留 traces/index.jsonl；不要删除整个 traces/ 目录，也不要删除当前排障仍在用的 zip。'

/** 超过阈值时生成告警对象；未超过返回 null。 */
export function buildTraceStorageWarning(
  inspection: TraceStorageInspection,
): TraceStorageWarning | null {
  if (!inspection.overThreshold) {
    return null
  }
  return {
    currentBytes: inspection.currentBytes,
    thresholdBytes: inspection.thresholdBytes,
    tracePath:
      inspection.tracePaths.length === 1
        ? (inspection.tracePaths[0] ?? '')
        : inspection.tracePaths.join(', '),
    fileCount: inspection.fileCount,
    zipCount: inspection.zipCount,
    oldestZips: inspection.oldestZips,
    cleanupHint: CLEANUP_HINT,
  }
}

/** 统计并在超阈值时打 `console.trace.storage_warning` warning 日志。 */
export async function checkAndWarnTraceStorage(
  options: TraceStorageCheckOptions & {
    readonly logger?: Logger
    readonly maxOldestZips?: number
  },
): Promise<TraceStorageWarning | null> {
  const inspection = await inspectTraceStorage(options)
  const warning = buildTraceStorageWarning(inspection)
  if (warning === null) {
    return null
  }
  options.logger?.warn('console.trace.storage_warning', {
    currentBytes: warning.currentBytes,
    thresholdBytes: warning.thresholdBytes,
    tracePath: warning.tracePath,
    fileCount: warning.fileCount,
    zipCount: warning.zipCount,
    oldestZips: warning.oldestZips,
    cleanupHint: warning.cleanupHint,
  })
  return warning
}
