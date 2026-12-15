import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { HttpError } from './http-errors.js'
import type { RestApi } from './rest-api.js'

function bodyTextOf(request: FastifyRequest): string {
  const body = request.body
  if (typeof body === 'string') return body
  if (Buffer.isBuffer(body)) return body.toString('utf8')
  if (body === undefined || body === null) return ''
  return String(body)
}

function requireJsonContentType(request: FastifyRequest): void {
  const contentType = request.headers['content-type']
  if (
    typeof contentType !== 'string' ||
    !contentType.toLowerCase().trim().startsWith('application/json')
  ) {
    throw new HttpError(415, 'UNSUPPORTED_MEDIA_TYPE', '请求体必须是 application/json。')
  }
}

function validationError(error: z.ZodError): HttpError {
  return new HttpError(400, 'CONFIG_INVALID', '请求参数非法。', {
    issues: error.issues.map((issue) => ({
      path: issue.path.map((part) => String(part)),
      message: issue.message,
      code: issue.code,
    })),
  })
}

function parseJsonBody<Schema extends z.ZodType>(
  request: FastifyRequest,
  schema: Schema,
): z.infer<Schema> {
  requireJsonContentType(request)
  const text = bodyTextOf(request)
  if (text.trim().length === 0) {
    throw new HttpError(400, 'CONFIG_INVALID', '请求体不能为空。')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new HttpError(400, 'CONFIG_INVALID', '请求体不是合法 JSON。')
  }
  const result = schema.safeParse(parsed)
  if (!result.success) {
    throw validationError(result.error)
  }
  return result.data
}

function parseEmptyBody(request: FastifyRequest): void {
  const text = bodyTextOf(request)
  if (text.trim().length === 0) return
  requireJsonContentType(request)
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new HttpError(400, 'CONFIG_INVALID', '请求体不是合法 JSON。')
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed) || Object.keys(parsed).length > 0) {
    throw new HttpError(400, 'CONFIG_INVALID', '本端点不接受请求体字段。')
  }
}

function parseQuery<Schema extends z.ZodType>(
  request: FastifyRequest,
  schema: Schema,
): z.infer<Schema> {
  const result = schema.safeParse(request.query)
  if (!result.success) {
    throw validationError(result.error)
  }
  return result.data
}

function parseParams<Schema extends z.ZodType>(
  request: FastifyRequest,
  schema: Schema,
): z.infer<Schema> {
  const result = schema.safeParse(request.params)
  if (!result.success) {
    throw validationError(result.error)
  }
  return result.data
}

const PlanParamsSchema = z.object({ planId: z.string().min(1) })
const RunParamsSchema = z.object({ runId: z.string().min(1) })
const InstanceParamsSchema = z.object({ instanceId: z.string().min(1) })

const CreatePlanBodySchema = z.strictObject({
  profileId: z.string().min(1),
  ttlMinutes: z.number().int().positive().optional(),
  budgetYuan: z.number().positive().optional(),
})

const ListPlansQuerySchema = z.strictObject({
  status: z.enum(['active', 'all']).optional(),
  balance: z.enum(['true', 'false']).optional(),
})

const GetPlanQuerySchema = z.strictObject({
  balance: z.enum(['true', 'false']).optional(),
})

const CreateRunBodySchema = z
  .strictObject({
    planId: z.string().min(1).optional(),
    profileId: z.string().min(1).optional(),
    createPlan: z.boolean().optional(),
  })
  .superRefine((value, context) => {
    if ((value.planId !== undefined) === (value.profileId !== undefined)) {
      context.addIssue({
        code: 'custom',
        path: ['planId'],
        message: '必须且只能给出 planId 或 profileId 其中之一。',
      })
    }
    if (value.createPlan === true && value.profileId === undefined) {
      context.addIssue({
        code: 'custom',
        path: ['createPlan'],
        message: 'createPlan 只能与 profileId 一起用。',
      })
    }
  })

const ListRunsQuerySchema = z.strictObject({
  planId: z.string().min(1).optional(),
  profileId: z.string().min(1).optional(),
  state: z.enum(['queued', 'created', 'running', 'succeeded', 'failed', 'stray']).optional(),
  limit: z
    .string()
    .regex(/^\d+$/, 'limit 必须是正整数。')
    .transform((raw) => Number(raw))
    .refine((value) => value >= 1 && value <= 1000, 'limit 必须在 1-1000 之间。')
    .optional(),
})

const PowerBodySchema = z.strictObject({
  action: z.enum(['on', 'off']),
  mode: z.enum(['gpu', 'no-gpu']).optional(),
  profileId: z.string().min(1).optional(),
})

const SwitchBodySchema = z
  .strictObject({
    mode: z.enum(['gpu', 'no-gpu']).optional(),
    targetMode: z.enum(['gpu', 'no-gpu']).optional(),
  })
  .superRefine((value, context) => {
    const resolved = value.mode ?? value.targetMode
    if (resolved === undefined) {
      context.addIssue({
        code: 'custom',
        path: ['mode'],
        message: '必须给出 mode（gpu 或 no-gpu）。',
      })
    }
    if (value.mode !== undefined && value.targetMode !== undefined && value.mode !== value.targetMode) {
      context.addIssue({
        code: 'custom',
        path: ['mode'],
        message: 'mode 与 targetMode 不能冲突。',
      })
    }
  })

const ExecBodySchema = z.strictObject({
  command: z.string().min(1),
  timeoutSeconds: z.number().int().min(1).max(600).optional(),
})

export function registerRestRoutes(app: FastifyInstance, api: RestApi): void {
  app.get('/v1/profiles', async () => await api.listProfiles())

  app.get('/v1/plans', async (request) => {
    const query = parseQuery(request, ListPlansQuerySchema)
    return await api.listPlans({
      status: query.status ?? 'active',
      balance: query.balance === 'true',
    })
  })

  app.post('/v1/plans', async (request, reply) => {
    const body = parseJsonBody(request, CreatePlanBodySchema)
    const result = await api.createPlan({
      profileId: body.profileId,
      ...(body.ttlMinutes === undefined ? {} : { ttlMinutes: body.ttlMinutes }),
      ...(body.budgetYuan === undefined ? {} : { budgetCapYuan: body.budgetYuan }),
    })
    return reply.code(201).send(result)
  })

  app.get('/v1/plans/:planId', async (request) => {
    const { planId } = parseParams(request, PlanParamsSchema)
    const query = parseQuery(request, GetPlanQuerySchema)
    return await api.getPlan(planId, { balance: query.balance === 'true' })
  })

  app.post('/v1/plans/:planId/teardown', async (request) => {
    const { planId } = parseParams(request, PlanParamsSchema)
    parseEmptyBody(request)
    return await api.teardownPlan(planId)
  })

  app.get('/v1/account/balance', async () => await api.getBalance())

  app.get('/v1/status', async () => await api.getStatus())

  app.post('/v1/runs', async (request, reply) => {
    const body = parseJsonBody(request, CreateRunBodySchema)
    const view = await api.createRun({
      ...(body.planId === undefined ? {} : { planId: body.planId }),
      ...(body.profileId === undefined ? {} : { profileId: body.profileId }),
      ...(body.createPlan === undefined ? {} : { createPlan: body.createPlan }),
    })
    reply.header('location', view.links.self)
    return reply.code(202).send(view)
  })

  app.get('/v1/runs', async (request) => {
    const query = parseQuery(request, ListRunsQuerySchema)
    return await api.listRuns({
      ...(query.planId === undefined ? {} : { planId: query.planId }),
      ...(query.profileId === undefined ? {} : { profileId: query.profileId }),
      ...(query.state === undefined ? {} : { state: query.state }),
      ...(query.limit === undefined ? {} : { limit: query.limit }),
    })
  })

  app.get('/v1/runs/:runId', async (request) => {
    const { runId } = parseParams(request, RunParamsSchema)
    return await api.getRun(runId)
  })

  app.post('/v1/runs/:runId/cancel', async (request, reply) => {
    const { runId } = parseParams(request, RunParamsSchema)
    parseEmptyBody(request)
    const view = await api.cancelRun(runId)
    return reply.code(202).send(view)
  })

  app.post('/v1/instances/:instanceId/power', async (request) => {
    const { instanceId } = parseParams(request, InstanceParamsSchema)
    const body = parseJsonBody(request, PowerBodySchema)
    return await api.powerInstance(instanceId, {
      action: body.action,
      ...(body.mode === undefined ? {} : { mode: body.mode }),
      ...(body.profileId === undefined ? {} : { profileId: body.profileId }),
    })
  })

  app.post('/v1/instances/:instanceId/switch', async (request) => {
    const { instanceId } = parseParams(request, InstanceParamsSchema)
    const body = parseJsonBody(request, SwitchBodySchema)
    const targetMode = body.mode ?? body.targetMode
    if (targetMode === undefined) {
      throw new HttpError(400, 'CONFIG_INVALID', '必须给出 mode（gpu 或 no-gpu）。')
    }
    return await api.switchInstance(instanceId, { targetMode })
  })

  app.post('/v1/instances/:instanceId/probe', async (request) => {
    const { instanceId } = parseParams(request, InstanceParamsSchema)
    parseEmptyBody(request)
    return await api.probeInstance(instanceId)
  })

  app.get('/v1/instances/:instanceId/addresses', async (request) => {
    const { instanceId } = parseParams(request, InstanceParamsSchema)
    return await api.getAddresses(instanceId)
  })

  app.post('/v1/instances/:instanceId/exec', async (request) => {
    const { instanceId } = parseParams(request, InstanceParamsSchema)
    const body = parseJsonBody(request, ExecBodySchema)
    return await api.execInstance(instanceId, {
      command: body.command,
      ...(body.timeoutSeconds === undefined ? {} : { timeoutSeconds: body.timeoutSeconds }),
    })
  })
}
