import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

/**
 * 常驻服务加载的构建记录。
 *
 * 判据（ADR-0050 决策 5）：服务启动时记下所加载构建的 mtime。
 * 磁盘上的构建一旦比它新，说明服务跑的是旧代码，命令必须失败。
 */
export interface DaemonBuildRecord {
  readonly pid: number
  readonly buildMtimeMs: number
  readonly startedAt: string
}

export async function writeDaemonBuildRecord(path: string, record: DaemonBuildRecord): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, `${JSON.stringify(record, null, 2)}\n`, 'utf8')
}

/** 读记录。读不到或形状不对返回 null：调用方按「没有记录」处理。 */
export async function readDaemonBuildRecord(path: string): Promise<DaemonBuildRecord | null> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, 'utf8'))
    if (typeof parsed !== 'object' || parsed === null) {
      return null
    }
    const record = parsed as Record<string, unknown>
    if (
      typeof record['pid'] !== 'number'
      || typeof record['buildMtimeMs'] !== 'number'
      || typeof record['startedAt'] !== 'string'
    ) {
      return null
    }
    return {
      pid: record['pid'],
      buildMtimeMs: record['buildMtimeMs'],
      startedAt: record['startedAt'],
    }
  } catch {
    return null
  }
}

export async function removeDaemonBuildRecord(path: string): Promise<void> {
  await rm(path, { force: true })
}

/** 读构建产物的 mtime。读不到即抛错：判断不了新旧就不放行。 */
export async function readBuildMtimeMs(buildFilePath: string): Promise<number> {
  return (await stat(buildFilePath)).mtimeMs
}
