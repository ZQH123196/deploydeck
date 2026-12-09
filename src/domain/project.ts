import { z } from 'zod'

/**
 * 项目清单。它随被部署的项目走，不进 deploydeck 仓库。
 *
 * 判据：清单只承载「这是什么项目」，不承载任何要引擎执行的文本。
 * 引擎在实例里执行的命令由引擎自己写死，见 `src/engine/steps.ts`。
 */
/**
 * 项目里有卡机闲置多少分钟就停机。
 *
 * 判据：属于本项目，不属于引擎。TTS 与 FA 是两套限制：值现在相同，
 * 但要能各自改，所以是每个项目各写一份，不设全局缺省。
 *
 * 只看 pm2 里这些应用的日志更新时间：pm2 在写日志说明它还在干活。
 */
export const ProjectIdleShutdownSchema = z.object({
  /** 属于本项目的 pm2 应用名。整名匹配，或应用名以它开头即算。 */
  apps: z.array(z.string().min(1)).min(1),
  /** 这些应用连续多少分钟没有新日志就停机。 */
  idleMinutes: z.number().int().positive(),
})

export const ProjectSchema = z.object({
  id: z.string().min(1),
  /** 不写即本项目的机器不参与闲置停机。 */
  idleShutdown: ProjectIdleShutdownSchema.optional(),
})

export type ProjectIdleShutdown = z.infer<typeof ProjectIdleShutdownSchema>
export type Project = z.infer<typeof ProjectSchema>
