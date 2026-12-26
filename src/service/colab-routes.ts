import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import type { ColabApi } from '../colab/service.js'
import { normalizeColabDirectFilesRoute } from '../colab/files-proxy.js'
import { InvalidInputError } from '../errors.js'
import {
  parseEmptyBody,
  parseJsonBody,
  parseOptionalJsonBody,
  parseParams,
} from './rest-routes.js'

const ProbeBodySchema = z.strictObject({
  session: z.string().min(1).optional(),
})

const DirectFilesRouteSchema = z.strictObject({
  urlPrefix: z.string().min(1),
  remoteBaseDir: z.string().min(1),
  maxConcurrency: z.number().int().min(1).max(16).optional(),
})

const TunnelForwardSchema = z.strictObject({
  remotePort: z.number().int().min(1).max(65535),
  localPort: z.number().int().min(1).max(65535),
  queueHttp: z.boolean().optional(),
  directFilesRoutes: z.array(DirectFilesRouteSchema).optional(),
})

const FilesQuerySchema = z.strictObject({
  session: z.string().min(1),
  path: z.string().min(1),
})

function parseFilesQuery(request: FastifyRequest): { readonly session: string; readonly path: string } {
  const result = FilesQuerySchema.safeParse(request.query)
  if (!result.success) {
    throw new InvalidInputError('请求参数非法：需要 session 与 path，且不接受未知参数。')
  }
  return result.data
}

const CreateTunnelBodySchema = z.strictObject({
  session: z.string().min(1),
  forwards: z.array(TunnelForwardSchema).min(1),
  maxHttpConcurrency: z.number().int().min(1).max(16).optional(),
})

const TunnelParamsSchema = z.object({ tunnelId: z.string().min(1) })

const RetryDelayRangeSchema = z
  .tuple([z.number().int().min(0), z.number().int().min(0)])
  .refine(([min, max]) => min <= max, {
    message: 'retryDelayRangeSec 的最小值不得大于最大值。',
  })

const AcquireBodySchema = z.strictObject({
  preferredGpus: z.array(z.string().min(1)).min(1),
  allowedGpus: z.array(z.string().min(1)).min(1),
  highRam: z.boolean().optional(),
  maxAttempts: z.number().int().min(1).max(12).optional(),
  retryDelayRangeSec: RetryDelayRangeSchema.optional(),
})

const JobParamsSchema = z.object({ jobId: z.string().min(1) })

/** 注册 Colab 独立子系统 REST 路由。不占用 AutoDL 页面协调器。 */
export function registerColabRoutes(app: FastifyInstance, colab: ColabApi): void {
  app.get('/v1/colab/usage', async () => await colab.getUsage())
  app.get('/v1/colab/status', async () => await colab.getStatus())

  app.post('/v1/colab/probe', async (request) => {
    const body = parseOptionalJsonBody(request, ProbeBodySchema)
    return await colab.probe({
      ...(body.session === undefined ? {} : { session: body.session }),
    })
  })

  app.post('/v1/colab/tunnels', async (request, reply) => {
    const body = parseJsonBody(request, CreateTunnelBodySchema)
    const tunnel = await colab.startTunnel({
      session: body.session,
      forwards: body.forwards.map((forward) => ({
        remotePort: forward.remotePort,
        localPort: forward.localPort,
        ...(forward.queueHttp === undefined ? {} : { queueHttp: forward.queueHttp }),
        ...(forward.directFilesRoutes === undefined
          ? {}
          : {
              directFilesRoutes: forward.directFilesRoutes.map((route) => {
                const normalized = normalizeColabDirectFilesRoute({
                  urlPrefix: route.urlPrefix,
                  remoteBaseDir: route.remoteBaseDir,
                  ...(route.maxConcurrency === undefined
                    ? {}
                    : { maxConcurrency: route.maxConcurrency }),
                })
                return {
                  urlPrefix: normalized.urlPrefix,
                  remoteBaseDir: normalized.remoteBaseDir,
                  ...(route.maxConcurrency === undefined
                    ? {}
                    : { maxConcurrency: normalized.maxConcurrency }),
                }
              }),
            }),
      })),
      ...(body.maxHttpConcurrency === undefined
        ? {}
        : { maxHttpConcurrency: body.maxHttpConcurrency }),
    })
    reply.header('location', tunnel.links.self)
    return reply.code(201).send(tunnel)
  })

  app.route({
    method: ['GET', 'HEAD'],
    url: '/v1/colab/files',
    handler: async (request, reply) => {
      const query = parseFilesQuery(request)
      const method = request.method === 'HEAD' ? 'HEAD' : 'GET'
      const controller = new AbortController()
      let finished = false
      const onAborted = (): void => {
        if (!finished) controller.abort()
      }
      const onFinish = (): void => {
        finished = true
        cleanup()
      }
      const onClose = (): void => {
        if (!reply.raw.writableEnded) {
          finished = true
          controller.abort()
        }
        cleanup()
      }
      const cleanup = (): void => {
        request.raw.removeListener('aborted', onAborted)
        reply.raw.removeListener('finish', onFinish)
        reply.raw.removeListener('close', onClose)
      }
      request.raw.once('aborted', onAborted)
      reply.raw.once('finish', onFinish)
      reply.raw.once('close', onClose)
      const headerValue = (name: string): string | undefined => {
        const raw = request.headers[name]
        if (typeof raw === 'string') return raw
        if (Array.isArray(raw) && raw.length > 0) return raw[0]
        return undefined
      }
      const range = headerValue('range')
      const ifRange = headerValue('if-range')
      const ifNoneMatch = headerValue('if-none-match')
      let download: Awaited<ReturnType<ColabApi['openFile']>>
      try {
        download = await colab.openFile({
          session: query.session,
          path: query.path,
          method,
          ...(range === undefined ? {} : { range }),
          ...(ifRange === undefined ? {} : { ifRange }),
          ...(ifNoneMatch === undefined ? {} : { ifNoneMatch }),
          signal: controller.signal,
        })
      } catch (error: unknown) {
        cleanup()
        if (
          controller.signal.aborted ||
          (error instanceof Error && error.name === 'AbortError')
        ) {
          if (!reply.raw.writableEnded) {
            reply.raw.destroy()
          }
          return reply
        }
        throw error
      }
      reply.code(download.statusCode)
      for (const [name, value] of Object.entries(download.headers)) {
        reply.header(name, value)
      }
      if (method === 'HEAD' || download.body === null) {
        download.body?.destroy()
        finished = true
        cleanup()
        return reply.send()
      }
      const body = download.body
      body.once('error', () => {
        finished = true
        cleanup()
        if (!reply.raw.writableEnded) {
          reply.raw.destroy()
        }
      })
      reply.send(body)
      return reply
    },
  })

  app.get('/v1/colab/tunnels', async () => await colab.listTunnels())

  app.post('/v1/colab/tunnels/:tunnelId/stop', async (request) => {
    const { tunnelId } = parseParams(request, TunnelParamsSchema)
    parseEmptyBody(request)
    return await colab.stopTunnel(tunnelId)
  })

  app.post('/v1/colab/runtime/acquire', async (request, reply) => {
    const body = parseJsonBody(request, AcquireBodySchema)
    const job = await colab.startAcquire({
      preferredGpus: body.preferredGpus,
      allowedGpus: body.allowedGpus,
      ...(body.highRam === undefined ? {} : { highRam: body.highRam }),
      ...(body.maxAttempts === undefined ? {} : { maxAttempts: body.maxAttempts }),
      ...(body.retryDelayRangeSec === undefined
        ? {}
        : { retryDelayRangeSec: body.retryDelayRangeSec }),
    })
    reply.header('location', job.links.self)
    return reply.code(202).send(job)
  })

  app.get('/v1/colab/runtime/jobs/:jobId', async (request) => {
    const { jobId } = parseParams(request, JobParamsSchema)
    return await colab.getAcquire(jobId)
  })

  app.post('/v1/colab/runtime/jobs/:jobId/cancel', async (request, reply) => {
    const { jobId } = parseParams(request, JobParamsSchema)
    parseEmptyBody(request)
    const job = await colab.cancelAcquire(jobId)
    return reply.code(202).send(job)
  })

  app.post('/v1/colab/runtime/stop', async (request) => {
    parseEmptyBody(request)
    return await colab.stopRuntime()
  })
}
