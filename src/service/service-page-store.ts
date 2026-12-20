import { join } from 'node:path'
import { z } from 'zod'
import { StateFileInvalidError, StateFileMissingError } from '../errors.js'
import { createStateStore, type StateStoreOptions } from '../state/store.js'

/**
 * 服务持有的控制台页面 id 持久化。
 *
 * 判据（ADR-0005 修订）：
 * - 服务重启、崩溃或热重载后仍要记住自己持有的标签页；只在内存里记 id 会让下一次动作
 *   找不到页面，进而新建标签页留下孤儿。
 * - 落点：`<状态目录>/console/service-page.json`，内容只有页面 id 与写入时刻，不含登录态或页面内容。
 * - 写状态必须走 StateStore 的原子写（随机临时文件 + fsync + rename + 尽力目录 fsync），
 *   并持有锁文件；文件缺失或内容损坏按「没有记录」处理，不抛错。
 */

export const SERVICE_PAGE_STORE_DIRECTORY = 'console'
export const SERVICE_PAGE_STORE_FILE = 'service-page.json'
export const SERVICE_PAGE_STORE_RELATIVE_PATH = `${SERVICE_PAGE_STORE_DIRECTORY}/${SERVICE_PAGE_STORE_FILE}`
export const SERVICE_PAGE_LOCK_NAME = 'service-page'

const ServicePageRecordSchema = z.object({
  servicePageId: z.string().trim().min(1),
  updatedAt: z.string().min(1),
})

export function resolveServicePageStorePath(stateDir: string): string {
  return join(stateDir, SERVICE_PAGE_STORE_DIRECTORY, SERVICE_PAGE_STORE_FILE)
}

export interface ServicePageStoreOptions {
  readonly stateDir: string
  readonly configDir: string
  readonly lockTimeoutMs: number
  readonly lockRetryIntervalMs: number
  /** 注入时钟。测试用；缺省系统时间。 */
  readonly now?: () => Date
}

export interface ServicePageStore {
  /** 读持久化的服务页面 id。文件缺失或非法返回 null；其它 IO 错误向上抛。 */
  load(): Promise<string | null>
  /** 持锁原子写入服务页面 id。 */
  save(servicePageId: string): Promise<void>
}

export function createServicePageStore(options: ServicePageStoreOptions): ServicePageStore {
  if (options.stateDir.trim().length === 0) {
    throw new Error('状态目录不能为空。')
  }
  const now = options.now ?? (() => new Date())
  const storeOptions: StateStoreOptions = {
    stateDir: options.stateDir,
    configDir: options.configDir,
    lockTimeoutMs: options.lockTimeoutMs,
    lockRetryIntervalMs: options.lockRetryIntervalMs,
  }
  const store = createStateStore(storeOptions)

  return {
    load: async () => {
      try {
        const record = await store.readJson(SERVICE_PAGE_STORE_RELATIVE_PATH, ServicePageRecordSchema)
        return record.servicePageId
      } catch (error: unknown) {
        if (error instanceof StateFileMissingError || error instanceof StateFileInvalidError) {
          return null
        }
        throw error
      }
    },
    save: async (servicePageId: string) => {
      const trimmed = servicePageId.trim()
      if (trimmed.length === 0) {
        throw new Error('服务页面 id 不能为空。')
      }
      await store.withLock(SERVICE_PAGE_LOCK_NAME, async () => {
        await store.writeJson(SERVICE_PAGE_STORE_RELATIVE_PATH, {
          servicePageId: trimmed,
          updatedAt: now().toISOString(),
        })
      })
    },
  }
}
