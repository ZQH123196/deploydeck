import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { PrivateImageSnapshot } from '../domain/image.js'
import { ConfigError } from '../errors.js'
import { beijingIso } from '../util/time.js'
import type { AppDependencies } from './dependencies.js'

export const IMAGE_EVIDENCE_DIRECTORY = 'image'
export const DEFAULT_IMAGE_WAIT_SECONDS = 600
export const MAX_IMAGE_WAIT_SECONDS = 3600

export interface SaveImageCommandOptions {
  readonly instanceId: string
  readonly name: string
  readonly wait?: boolean
  readonly timeoutSeconds?: number
}

export interface SaveImageCommandResult {
  readonly image: PrivateImageSnapshot
  readonly recordPath: string | null
}

function assertTimeoutSeconds(value: number | undefined): number | undefined {
  if (value === undefined) return undefined
  if (!Number.isInteger(value) || value < 1 || value > MAX_IMAGE_WAIT_SECONDS) {
    throw new ConfigError(
      `timeoutSeconds 必须是 1-${String(MAX_IMAGE_WAIT_SECONDS)} 的整数，当前值：${String(value)}。`,
    )
  }
  return value
}

export async function listImages(deps: AppDependencies): Promise<readonly PrivateImageSnapshot[]> {
  const logDir = await deps.commandEvidenceDir(IMAGE_EVIDENCE_DIRECTORY, 'list')
  return await deps.withProvider(logDir, async (provider) => await provider.listImages(), {
    traceLabel: 'image-list',
  })
}

export async function getImage(
  deps: AppDependencies,
  imageUuid: string,
): Promise<PrivateImageSnapshot> {
  if (imageUuid.trim().length === 0) throw new ConfigError('imageUuid 不能为空。')
  const logDir = await deps.commandEvidenceDir(IMAGE_EVIDENCE_DIRECTORY, 'get')
  return await deps.withProvider(logDir, async (provider) => await provider.getImage(imageUuid), {
    traceLabel: 'image-get',
  })
}

export async function saveImage(
  deps: AppDependencies,
  options: SaveImageCommandOptions,
): Promise<SaveImageCommandResult> {
  if (options.instanceId.trim().length === 0) throw new ConfigError('instanceId 不能为空。')
  const wait = options.wait ?? false
  const timeoutSeconds = assertTimeoutSeconds(options.timeoutSeconds)
  const logDir = await deps.commandEvidenceDir(IMAGE_EVIDENCE_DIRECTORY, options.instanceId)
  await mkdir(logDir, { recursive: true })
  const writeRecord = async (image: PrivateImageSnapshot): Promise<string> => {
    const path = join(logDir, `save-${image.imageUuid}.json`)
    await writeFile(
      path,
      `${JSON.stringify(
        {
          recordedAt: beijingIso(new Date(deps.clock.now())),
          instanceId: options.instanceId,
          requestedName: options.name,
          wait,
          image,
        },
        null,
        2,
      )}\n`,
      'utf8',
    )
    return path
  }
  let initialRecordPath: string | null = null
  const result = await deps.withProvider(
    logDir,
    async (provider) => {
      const saved = await provider.saveImage({
        instanceId: options.instanceId,
        imageName: options.name,
      })
      // 保存请求受理后先落盘：即使后续等待超时/失败，调用方仍有 imageUuid 与记录。
      initialRecordPath = await writeRecord(saved)
      if (!wait) return saved
      return await provider.waitForImage(saved.imageUuid, {
        timeoutMs: (timeoutSeconds ?? DEFAULT_IMAGE_WAIT_SECONDS) * 1000,
      })
    },
    { traceLabel: 'image-save' },
  )
  const recordPath = initialRecordPath ?? (await writeRecord(result))
  if (initialRecordPath !== null) await writeRecord(result)
  return { image: result, recordPath }
}

export async function waitForImage(
  deps: AppDependencies,
  imageUuid: string,
  options?: { readonly timeoutSeconds?: number },
): Promise<PrivateImageSnapshot> {
  if (imageUuid.trim().length === 0) throw new ConfigError('imageUuid 不能为空。')
  const timeoutSeconds = assertTimeoutSeconds(options?.timeoutSeconds)
  const logDir = await deps.commandEvidenceDir(IMAGE_EVIDENCE_DIRECTORY, 'wait')
  const timeoutMs = (timeoutSeconds ?? DEFAULT_IMAGE_WAIT_SECONDS) * 1000
  return await deps.withProvider(
    logDir,
    async (provider) => await provider.waitForImage(imageUuid, { timeoutMs }),
    { traceLabel: 'image-wait' },
  )
}
