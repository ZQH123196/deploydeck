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

export function parseJsonBody<Schema extends z.ZodType>(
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

export function parseEmptyBody(request: FastifyRequest): void {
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

export function parseOptionalJsonBody<Schema extends z.ZodType>(
  request: FastifyRequest,
  schema: Schema,
): z.infer<Schema> {
  const text = bodyTextOf(request)
  if (text.trim().length === 0) {
    const parsed = schema.safeParse({})
    if (!parsed.success) {
      throw validationError(parsed.error)
    }
    return parsed.data
  }
  return parseJsonBody(request, schema)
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

export function parseParams<Schema extends z.ZodType>(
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
const ImageParamsSchema = z.object({ imageUuid: z.string().min(1) })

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

const CredentialConfirmBodySchema = z.strictObject({
  confirm: z.literal(true),
})

const SaveImageBodySchema = z.strictObject({
  instanceId: z.string().min(1),
  name: z.string().min(1).max(64),
  wait: z.boolean().optional(),
  timeoutSeconds: z.number().int().min(1).max(3600).optional(),
})

const WaitImageBodySchema = z.strictObject({
  timeoutSeconds: z.number().int().min(1).max(3600).optional(),
})

const CreateProInstanceBodySchema = z.strictObject({
  imageUuid: z.string().min(1),
  instanceName: z.string().max(100).optional(),
  region: z.string().min(1).optional(),
  waitForNoGpu: z.boolean().optional(),
  waitForRunning: z.boolean().optional(),
  systemDiskSizeGb: z.number().int().min(30).max(530).optional(),
  machineCudaV: z.number().int().min(100).max(999).optional(),
  preferredGpuModels: z.array(z.string().min(1)).min(1).optional(),
})

const EmptyQuerySchema = z.strictObject({})

const LoginBodySchema = z.strictObject({
  timeoutSeconds: z.number().int().min(1).max(3600).optional(),
})

const TunnelParamsSchema = z.object({ tunnelId: z.string().min(1) })
const LoginParamsSchema = z.object({ loginId: z.string().min(1) })

const CreateTunnelBodySchema = z.strictObject({
  instanceId: z.string().min(1),
  localPort: z.number().int().min(1).max(65535),
  remotePort: z.number().int().min(1).max(65535),
})

const ListTunnelsQuerySchema = z.strictObject({
  state: z.enum(['open', 'closed', 'failed', 'all']).optional(),
})

const ReleaseArchiveBodySchema = z.strictObject({
  sglangDecodeLogPaths: z.array(z.string().min(1)).min(1),
  samplerJsonlPaths: z.array(z.string().min(1)).min(1),
})

const TeardownBodySchema = z.strictObject({
  confirmReleaseWithoutArchive: z.boolean().optional(),
  archive: ReleaseArchiveBodySchema.optional(),
})

const LocalHealthGateBodySchema = z.strictObject({
  baseUrl: z.string().min(1),
  preset: z.string().min(1).optional(),
})

const ServiceAddressBodySchema = z.strictObject({
  port: z.number().int().min(1).max(65535),
  url: z.string().min(1),
  variable: z.string().optional(),
})

const PublicOpenApiGateBodySchema = z.strictObject({
  services: z.array(ServiceAddressBodySchema).min(1),
  ttsPort: z.number().int().min(1).max(65535).optional(),
  faPort: z.number().int().min(1).max(65535).optional(),
})

const DispatchEvidenceGateBodySchema = z.strictObject({
  instanceId: z.string().min(1),
  samplerJsonlPaths: z.array(z.string().min(1)).min(1),
  sglangLogPaths: z.array(z.string().min(1)).min(1),
  faInstanceId: z.string().min(1).optional(),
  ttsPublicOrigin: z.string().min(1).optional(),
  faAlignEnvPath: z.string().min(1).optional(),
  requireAllowPrivateIps: z.boolean().optional(),
}).superRefine((value, context) => {
  const anyFaField =
    value.faInstanceId !== undefined ||
    value.ttsPublicOrigin !== undefined ||
    value.faAlignEnvPath !== undefined ||
    value.requireAllowPrivateIps !== undefined
  if (!anyFaField) return
  if (value.faInstanceId === undefined) {
    context.addIssue({
      code: 'custom',
      path: ['faInstanceId'],
      message: '传入 FA 校验参数时必须同时给出 faInstanceId。',
    })
  }
  if (value.ttsPublicOrigin === undefined) {
    context.addIssue({
      code: 'custom',
      path: ['ttsPublicOrigin'],
      message: '传入 FA 校验参数时必须同时给出 ttsPublicOrigin。',
    })
  }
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
    const body = parseOptionalJsonBody(request, TeardownBodySchema)
    if (body.confirmReleaseWithoutArchive === undefined && body.archive === undefined) {
      return await api.teardownPlan(planId)
    }
    return await api.teardownPlan(planId, {
      ...(body.confirmReleaseWithoutArchive === undefined
        ? {}
        : { confirmReleaseWithoutArchive: body.confirmReleaseWithoutArchive }),
      ...(body.archive === undefined ? {} : { archive: body.archive }),
    })
  })

  app.get('/v1/account/balance', async () => await api.getBalance())

  app.get('/v1/status', async () => await api.getStatus())

  app.post('/v1/gates/local-health', async (request) => {
    const body = parseJsonBody(request, LocalHealthGateBodySchema)
    return await api.checkLocalHealth({
      baseUrl: body.baseUrl,
      ...(body.preset === undefined ? {} : { preset: body.preset }),
    })
  })

  app.post('/v1/gates/public-openapi', async (request) => {
    const body = parseJsonBody(request, PublicOpenApiGateBodySchema)
    return await api.checkPublicOpenApi({
      services: body.services.map((service) => ({
        port: service.port,
        url: service.url,
      })),
      ...(body.ttsPort === undefined ? {} : { ttsPort: body.ttsPort }),
      ...(body.faPort === undefined ? {} : { faPort: body.faPort }),
    })
  })

  app.post('/v1/gates/dispatch-evidence', async (request) => {
    const body = parseJsonBody(request, DispatchEvidenceGateBodySchema)
    return await api.checkDispatchEvidence({
      instanceId: body.instanceId,
      samplerJsonlPaths: body.samplerJsonlPaths,
      sglangLogPaths: body.sglangLogPaths,
      ...(body.faInstanceId === undefined ? {} : { faInstanceId: body.faInstanceId }),
      ...(body.ttsPublicOrigin === undefined ? {} : { ttsPublicOrigin: body.ttsPublicOrigin }),
      ...(body.faAlignEnvPath === undefined ? {} : { faAlignEnvPath: body.faAlignEnvPath }),
      ...(body.requireAllowPrivateIps === undefined
        ? {}
        : { requireAllowPrivateIps: body.requireAllowPrivateIps }),
    })
  })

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

  app.get('/v1/images', async () => await api.listImages())

  app.post('/v1/images', async (request, reply) => {
    const body = parseJsonBody(request, SaveImageBodySchema)
    const result = await api.saveImage({
      instanceId: body.instanceId,
      name: body.name,
      ...(body.wait === undefined ? {} : { wait: body.wait }),
      ...(body.timeoutSeconds === undefined ? {} : { timeoutSeconds: body.timeoutSeconds }),
    })
    return reply.code(201).send(result)
  })

  app.get('/v1/images/:imageUuid', async (request) => {
    const { imageUuid } = parseParams(request, ImageParamsSchema)
    return await api.getImage(imageUuid)
  })

  app.post('/v1/images/:imageUuid/wait', async (request) => {
    const { imageUuid } = parseParams(request, ImageParamsSchema)
    const body = parseOptionalJsonBody(request, WaitImageBodySchema)
    return await api.waitForImage(imageUuid, {
      ...(body.timeoutSeconds === undefined ? {} : { timeoutSeconds: body.timeoutSeconds }),
    })
  })

  app.post('/v1/pro/instances', async (request, reply) => {
    const body = parseJsonBody(request, CreateProInstanceBodySchema)
    const result = await api.createProInstance({
      imageUuid: body.imageUuid,
      ...(body.instanceName === undefined ? {} : { instanceName: body.instanceName }),
      ...(body.region === undefined ? {} : { region: body.region }),
      ...(body.waitForNoGpu === undefined ? {} : { waitForNoGpu: body.waitForNoGpu }),
      ...(body.waitForRunning === undefined ? {} : { waitForRunning: body.waitForRunning }),
      ...(body.systemDiskSizeGb === undefined
        ? {}
        : { systemDiskSizeGb: body.systemDiskSizeGb }),
      ...(body.machineCudaV === undefined ? {} : { machineCudaV: body.machineCudaV }),
      ...(body.preferredGpuModels === undefined
        ? {}
        : { preferredGpuModels: body.preferredGpuModels }),
    })
    return reply.code(201).send(result)
  })

  app.post('/v1/instances/:instanceId/credentials', async (request, reply) => {
    const { instanceId } = parseParams(request, InstanceParamsSchema)
    parseQuery(request, EmptyQuerySchema)
    parseJsonBody(request, CredentialConfirmBodySchema)
    const credentials = await api.readCredentials(instanceId)
    reply.header('cache-control', 'no-store, no-cache, must-revalidate')
    reply.header('pragma', 'no-cache')
    reply.header('expires', '0')
    reply.header('x-content-type-options', 'nosniff')
    reply.header('vary', 'Origin')
    return reply.code(200).send(credentials)
  })

  app.post('/v1/login', async (request, reply) => {
    const body = parseOptionalJsonBody(request, LoginBodySchema)
    const job = await api.startLogin({
      ...(body.timeoutSeconds === undefined ? {} : { timeoutSeconds: body.timeoutSeconds }),
    })
    reply.header('location', job.links.self)
    return reply.code(202).send(job)
  })

  app.get('/v1/login', async () => await api.listLogins())

  app.get('/v1/login/:loginId', async (request) => {
    const { loginId } = parseParams(request, LoginParamsSchema)
    return await api.getLogin(loginId)
  })

  app.post('/v1/tunnels', async (request, reply) => {
    const body = parseJsonBody(request, CreateTunnelBodySchema)
    const tunnel = await api.startTunnel({
      instanceId: body.instanceId,
      localPort: body.localPort,
      remotePort: body.remotePort,
    })
    reply.header('location', tunnel.links.self)
    return reply.code(201).send(tunnel)
  })

  app.get('/v1/tunnels', async (request) => {
    const query = parseQuery(request, ListTunnelsQuerySchema)
    return await api.listTunnels({
      ...(query.state === undefined ? {} : { state: query.state }),
    })
  })

  app.get('/v1/tunnels/:tunnelId', async (request) => {
    const { tunnelId } = parseParams(request, TunnelParamsSchema)
    return await api.getTunnel(tunnelId)
  })

  app.post('/v1/tunnels/:tunnelId/stop', async (request) => {
    const { tunnelId } = parseParams(request, TunnelParamsSchema)
    parseEmptyBody(request)
    return await api.stopTunnel(tunnelId)
  })

  app.get('/v1/guards', async () => await api.getGuards())

  app.post('/v1/guards/plan-guard/run', async (request) => {
    parseEmptyBody(request)
    return await api.runPlanGuard()
  })

  app.post('/v1/guards/idle-guard/run', async (request) => {
    parseEmptyBody(request)
    return await api.runIdleGuard()
  })
}
