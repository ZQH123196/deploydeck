import { z } from 'zod'

/** 私有镜像状态归一。平台原始状态保留在 statusRaw。 */
export const PrivateImageStatusSchema = z.enum(['saving', 'finished', 'failed', 'unknown'])
export type PrivateImageStatus = z.infer<typeof PrivateImageStatusSchema>

/** 控制台私有镜像列表的一行。 */
export const PrivateImageSnapshotSchema = z.object({
  imageUuid: z.string().min(1),
  name: z.string(),
  status: PrivateImageStatusSchema,
  statusRaw: z.string(),
  sizeBytes: z.number().int().nonnegative().nullable(),
  createdAt: z.string().nullable(),
  sourceInstanceId: z.string().nullable(),
  sourceDataCenters: z.array(z.string()),
  baseImage: z.string().nullable(),
  progress: z.number().nullable(),
  error: z.string().nullable(),
})
export type PrivateImageSnapshot = z.infer<typeof PrivateImageSnapshotSchema>

/**
 * 把平台镜像状态原文归一。
 *
 * 已知实测：`finished` = 就绪。平台保存中/失败的状态词可能变化，
 * 这里按可识别的失败关键词与完成词归一，其余保留为 saving（可继续轮询）。
 */
export function normalizePrivateImageStatus(
  statusRaw: string,
  error: string | null | undefined,
): PrivateImageStatus {
  const raw = statusRaw.trim().toLowerCase()
  if (error !== undefined && error !== null && error.trim().length > 0) {
    return 'failed'
  }
  // 先排除「未完成」这类含完成字样的未完成状态，再判失败，最后判完成。
  if (raw.includes('未完成') || raw.includes('未就绪')) {
    return 'saving'
  }
  if (
    raw.includes('fail') ||
    raw.includes('error') ||
    raw.includes('reject') ||
    raw === 'canceled' ||
    raw.includes('失败') ||
    raw.includes('错误') ||
    raw.includes('异常')
  ) {
    return 'failed'
  }
  if (
    raw === 'finished' ||
    raw === 'success' ||
    raw === 'done' ||
    raw === 'ready' ||
    raw === 'completed' ||
    raw.includes('就绪') ||
    raw.includes('完成') ||
    raw.includes('可用')
  ) {
    return 'finished'
  }
  if (raw.length === 0) {
    return 'unknown'
  }
  return 'saving'
}
