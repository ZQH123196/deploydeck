import { execFileSync } from 'node:child_process'
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import { createServer, type RequestListener, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { INSTANCE_ID, createFixture } from '../test-support/fixture.js'
import type { ShellSession } from '../app/dependencies.js'
import {
  ConfigError,
  EvidenceMissingError,
  HealthCheckFailedError,
} from '../errors.js'
import type { SshExecResult } from '../ssh/ports.js'
import {
  DEFAULT_FA_ALIGN_ENV_PATH,
  FA_DISPATCH_EVIDENCE_LOG_FILE,
  assertDispatchEvidenceReady,
  assertLocalTransAppHealthy,
  assertPublicOpenApiDual200,
  assertReleaseArchiveArchived,
  buildDispatchEvidenceCheckCommand,
  buildFaCrossHostCheckCommand,
  normalizeTtsPublicOrigin,
} from './deploy-gates.js'
import type { DispatchEvidenceGateOptions } from './deploy-gates.js'

const SGLANG_DECODE_LINE =
  '2026-12-23 02:50:00,123 INFO metrics_reporter Decode batch, #running-req: 2 #queue-req: 0 token usage: 35.5 gen throughput (token/s): 120.0'
const SAMPLER_RECORD = {
  t: '2026-12-23T02:50:00+08:00',
  epoch: 1,
  role: 'tts',
  gpu_util: 61,
}

const CREDENTIAL_ORIGIN_CASES: ReadonlyArray<{
  readonly label: string
  readonly ttsPublicOrigin: string
}> = [
  { label: '裸 userinfo', ttsPublicOrigin: 'https://alice:secret-pass@tts.example.com' },
  {
    label: 'userinfo + 路径',
    ttsPublicOrigin: 'https://alice:secret-pass@tts.example.com/openapi.json',
  },
  {
    label: 'userinfo + 查询串',
    ttsPublicOrigin: 'https://alice:secret-pass@tts.example.com?x=1',
  },
  {
    label: 'userinfo + 片段',
    ttsPublicOrigin: 'https://alice:secret-pass@tts.example.com#frag',
  },
  {
    label: 'userinfo + 尾随换行',
    ttsPublicOrigin: 'https://alice:secret-pass@tts.example.com\n',
  },
  {
    label: 'userinfo + 制表符',
    ttsPublicOrigin: 'https://alice:secret-pass@tts.example.com\t',
  },
  {
    label: 'userinfo + 空白',
    ttsPublicOrigin: 'https://alice:secret-pass@tts.example.com x',
  },
  {
    label: 'userinfo + 反斜杠',
    ttsPublicOrigin: 'https://alice:secret-pass@tts.example.com\\path',
  },
  { label: 'userinfo + 缺少主机', ttsPublicOrigin: 'https://alice:secret-pass@' },
  { label: 'userinfo + 缺少主机路径', ttsPublicOrigin: 'https://alice:secret-pass@/openapi.json' },
  {
    label: 'userinfo + 非法 scheme',
    ttsPublicOrigin: 'ftp://alice:secret-pass@tts.example.com',
  },
  {
    label: 'userinfo + 非法端口',
    ttsPublicOrigin: 'https://alice:secret-pass@tts.example.com:99999',
  },
  {
    label: 'userinfo + 控制字符',
    ttsPublicOrigin: 'https://alice:secret-pass@\tts.example.com',
  },
]

async function startLoopbackServer(
  handler: RequestListener,
): Promise<{ readonly server: Server; readonly baseUrl: string }> {
  const server = createServer(handler)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address() as AddressInfo
  return { server, baseUrl: `http://127.0.0.1:${String(address.port)}` }
}

async function stopLoopbackServer(server: Server): Promise<void> {
  server.closeAllConnections()
  await new Promise<void>((resolve) => {
    server.close(() => resolve())
  })
}

describe('本机 trans_app /health 门禁', () => {
  it('/health 返回 200 时放行；给了 preset 时再校验 /preset/<name> 可读', async () => {
    const requested: string[] = []
    const result = await assertLocalTransAppHealthy({
      baseUrl: 'http://127.0.0.1:3000',
      preset: 'round-1',
      fetchImpl: async (url) => {
        requested.push(url)
        return { status: 200 }
      },
    })
    expect(requested).toEqual([
      'http://127.0.0.1:3000/health',
      'http://127.0.0.1:3000/preset/round-1',
    ])
    expect(result).toMatchObject({
      ok: true,
      healthStatus: 200,
      preset: 'round-1',
      presetStatus: 200,
    })
  })

  it('/health 非 200 直接阻断并报告状态码，不再探测 preset', async () => {
    const requested: string[] = []
    const error = await assertLocalTransAppHealthy({
      baseUrl: 'http://127.0.0.1:3000',
      preset: 'round-1',
      fetchImpl: async (url) => {
        requested.push(url)
        return { status: 503 }
      },
    }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(HealthCheckFailedError)
    expect((error as Error).message).toContain('HTTP 503')
    expect((error as Error).message).toContain('未开 GPU')
    expect(requested).toEqual(['http://127.0.0.1:3000/health'])
  })

  it('preset 非 200 直接阻断并指明预设不可读', async () => {
    const error = await assertLocalTransAppHealthy({
      baseUrl: 'http://127.0.0.1:3000',
      preset: 'missing-preset',
      fetchImpl: async (url) => ({ status: url.includes('/preset/') ? 404 : 200 }),
    }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(HealthCheckFailedError)
    expect((error as Error).message).toContain('/preset/missing-preset')
    expect((error as Error).message).toContain('HTTP 404')
  })

  it('baseUrl 非 http(s) 抛 ConfigError', async () => {
    await expect(
      assertLocalTransAppHealthy({ baseUrl: 'ftp://127.0.0.1:3000', fetchImpl: async () => ({ status: 200 }) }),
    ).rejects.toBeInstanceOf(ConfigError)
  })

  it('baseUrl 只允许本机回环地址：localhost 与 [::1] 放行，非回环阻断且不发请求', async () => {
    for (const baseUrl of ['http://localhost:3000', 'http://[::1]:3000']) {
      const result = await assertLocalTransAppHealthy({
        baseUrl,
        fetchImpl: async () => ({ status: 200 }),
      })
      expect(result.healthStatus).toBe(200)
    }
    let fetched = false
    await expect(
      assertLocalTransAppHealthy({
        baseUrl: 'http://192.168.1.20:3000',
        fetchImpl: async () => {
          fetched = true
          return { status: 200 }
        },
      }),
    ).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
      message: expect.stringContaining('本机回环地址'),
    })
    expect(fetched).toBe(false)
  })

  it('baseUrl 含 URL userinfo 直接抛 CONFIG_INVALID 且不发请求', async () => {
    let fetched = false
    await expect(
      assertLocalTransAppHealthy({
        baseUrl: 'http://user:pass@127.0.0.1:3000',
        fetchImpl: async () => {
          fetched = true
          return { status: 200 }
        },
      }),
    ).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
      message: expect.stringContaining('userinfo'),
    })
    expect(fetched).toBe(false)
  })

  it('preset 为 . / .. 或含路径分隔符时 Fail Fast 且不发请求', async () => {
    for (const preset of ['.', '..', 'a/b', 'a\\b']) {
      let fetched = false
      await expect(
        assertLocalTransAppHealthy({
          baseUrl: 'http://127.0.0.1:3000',
          preset,
          fetchImpl: async () => {
            fetched = true
            return { status: 200 }
          },
        }),
      ).rejects.toBeInstanceOf(ConfigError)
      expect(fetched).toBe(false)
    }
  })

  it('合法 preset 仍通过并编码为单个路径段', async () => {
    const requested: string[] = []
    await assertLocalTransAppHealthy({
      baseUrl: 'http://127.0.0.1:3000',
      preset: 'round-1.v2',
      fetchImpl: async (url) => {
        requested.push(url)
        return { status: 200 }
      },
    })
    expect(requested).toEqual([
      'http://127.0.0.1:3000/health',
      'http://127.0.0.1:3000/preset/round-1.v2',
    ])
  })

  it('默认探活用 redirect: manual：302 不放行且不跟随到登录页', async () => {
    const requests: string[] = []
    const { server, baseUrl } = await startLoopbackServer((request, response) => {
      requests.push(request.url ?? '')
      if (request.url === '/login') {
        response.statusCode = 200
        response.end('login page')
        return
      }
      response.statusCode = 302
      response.setHeader('location', '/login')
      response.end('redirect')
    })
    try {
      const error = await assertLocalTransAppHealthy({ baseUrl, timeoutMs: 1_000 }).catch(
        (caught: unknown) => caught,
      )
      expect(error).toBeInstanceOf(HealthCheckFailedError)
      expect((error as Error).message).toContain('HTTP 302')
      expect(requests).toEqual(['/health'])
    } finally {
      await stopLoopbackServer(server)
    }
  })

  it('默认探活在 timeoutMs 到点中止请求并阻断', async () => {
    const { server, baseUrl } = await startLoopbackServer((_request, _response) => {
      // 故意不响应，验证 AbortSignal 超时中断。
    })
    try {
      const startedAt = Date.now()
      const error = await assertLocalTransAppHealthy({ baseUrl, timeoutMs: 50 }).catch(
        (caught: unknown) => caught,
      )
      expect(error).toBeInstanceOf(HealthCheckFailedError)
      expect((error as Error).message).toMatch(/请求失败/)
      expect(Date.now() - startedAt).toBeLessThan(2_000)
    } finally {
      await stopLoopbackServer(server)
    }
  })
})

describe('公网双 200 探活门禁', () => {
  const services = [
    { port: 6006, url: 'https://tts.example.test:8443' },
    { port: 6008, url: 'https://fa.example.test:8443' },
  ]

  it('TTS 6006 与 FA 6008 的 /openapi.json 都为 200 时放行', async () => {
    const requested: string[] = []
    const result = await assertPublicOpenApiDual200({
      services,
      fetchImpl: async (url) => {
        requested.push(url)
        return { status: 200 }
      },
    })
    expect(requested).toEqual([
      'https://tts.example.test:8443/openapi.json',
      'https://fa.example.test:8443/openapi.json',
    ])
    expect(result).toMatchObject({
      ok: true,
      ttsPort: 6006,
      faPort: 6008,
      checks: [
        { role: 'tts', port: 6006, status: 200 },
        { role: 'fa', port: 6008, status: 200 },
      ],
    })
  })

  it('TTS 公网非 200 直接阻断', async () => {
    const error = await assertPublicOpenApiDual200({
      services,
      fetchImpl: async (url) => ({ status: url.includes('tts.example') ? 404 : 200 }),
    }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(HealthCheckFailedError)
    expect((error as Error).message).toContain('TTS')
    expect((error as Error).message).toContain('HTTP 404')
  })

  it('FA 公网非 200 直接阻断；另一个地址 200 也要列出失败项', async () => {
    const error = await assertPublicOpenApiDual200({
      services,
      fetchImpl: async (url) => ({ status: url.includes('fa.example') ? 502 : 200 }),
    }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(HealthCheckFailedError)
    expect((error as Error).message).toContain('FA')
    expect((error as Error).message).toContain('HTTP 502')
    expect((error as Error).message).not.toContain('TTS（端口 6006）')
  })

  it('addresses 缺少目标端口时阻断', async () => {
    await expect(
      assertPublicOpenApiDual200({
        services: [{ port: 6006, url: 'https://tts.example.test:8443' }],
        fetchImpl: async () => ({ status: 200 }),
      }),
    ).rejects.toMatchObject({
      code: 'HEALTH_CHECK_FAILED',
      message: expect.stringContaining('端口 6008'),
    })
  })
})

describe('派发前 5s 采样器与 sglang 日志门禁', () => {
  interface FakeShellEnv {
    stdoutTail: string
    exitCode: number | null
    timedOut?: boolean
  }

  function overrideOpenShell(
    fixture: Awaited<ReturnType<typeof createFixture>>,
    environment: FakeShellEnv,
  ): { readonly commands: string[] } {
    const commands: string[] = []
    const session: ShellSession = {
      shell: {
        openShell: async () => {
          throw new Error('本测试不覆盖 PTY')
        },
      },
      readInstanceStatus: async (instanceId) => ({
        instanceId,
        status: 'running',
        statusRaw: '运行中',
      }),
      exec: async (_instanceId, command, execOptions): Promise<SshExecResult> => {
        commands.push(command)
        await mkdir(dirname(execOptions.logPath), { recursive: true })
        await writeFile(execOptions.logPath, environment.stdoutTail, 'utf8')
        return {
          exitCode: environment.exitCode,
          stdoutTail: environment.stdoutTail,
          stderrTail: '',
          stdoutBytes: Buffer.byteLength(environment.stdoutTail, 'utf8'),
          stderrBytes: 0,
          durationMs: 1,
          timedOut: environment.timedOut ?? false,
        }
      },
      close: async () => undefined,
    }
    fixture.deps.openShell = async () => session
    return { commands }
  }

  it('检查命令逐条引用路径；全部文件可读非空时放行', async () => {
    const command = buildDispatchEvidenceCheckCommand(
      ['/root/autodl-tmp/deploy-usage/tts.jsonl'],
      ['/root/.pm2/logs/sglang-omni-out.log'],
    )
    expect(command).toContain("check_evidence_path sampler '/root/autodl-tmp/deploy-usage/tts.jsonl'")
    expect(command).toContain("check_evidence_path sglang '/root/.pm2/logs/sglang-omni-out.log'")

    const fixture = await createFixture()
    overrideOpenShell(fixture, {
      stdoutTail: [
        'DEPLOYDECK_GATE\tsampler\t/root/autodl-tmp/deploy-usage/tts.jsonl\tok\t128',
        'DEPLOYDECK_GATE\tsglang\t/root/.pm2/logs/sglang-omni-out.log\tok\t4096',
      ].join('\n'),
      exitCode: 0,
    })
    const result = await assertDispatchEvidenceReady(fixture.deps, {
      instanceId: INSTANCE_ID,
      samplerJsonlPaths: ['/root/autodl-tmp/deploy-usage/tts.jsonl'],
      sglangLogPaths: ['/root/.pm2/logs/sglang-omni-out.log'],
    })
    expect(result.checks).toEqual([
      { kind: 'sampler', path: '/root/autodl-tmp/deploy-usage/tts.jsonl', bytes: 128 },
      { kind: 'sglang', path: '/root/.pm2/logs/sglang-omni-out.log', bytes: 4096 },
    ])
  })

  it('采样器未落盘或 sglang 日志不可读时阻断并给出原因', async () => {
    const fixture = await createFixture()
    overrideOpenShell(fixture, {
      stdoutTail: [
        'DEPLOYDECK_GATE\tsampler\t/root/autodl-tmp/deploy-usage/tts.jsonl\tmissing\t0',
        'DEPLOYDECK_GATE\tsglang\t/root/.pm2/logs/sglang-omni-out.log\tempty\t0',
      ].join('\n'),
      exitCode: 0,
    })
    await expect(
      assertDispatchEvidenceReady(fixture.deps, {
        instanceId: INSTANCE_ID,
        samplerJsonlPaths: ['/root/autodl-tmp/deploy-usage/tts.jsonl'],
        sglangLogPaths: ['/root/.pm2/logs/sglang-omni-out.log'],
      }),
    ).rejects.toMatchObject({
      code: 'EVIDENCE_MISSING',
      message: expect.stringMatching(/文件不存在.*尚未落盘/),
    })
  })

  it('相对路径与含控制字符的远端路径直接拒绝', async () => {
    const fixture = await createFixture()
    await expect(
      assertDispatchEvidenceReady(fixture.deps, {
        instanceId: INSTANCE_ID,
        samplerJsonlPaths: ['relative/tts.jsonl'],
        sglangLogPaths: ['/root/.pm2/logs/sglang-omni-out.log'],
      }),
    ).rejects.toBeInstanceOf(ConfigError)
    await expect(
      assertDispatchEvidenceReady(fixture.deps, {
        instanceId: INSTANCE_ID,
        samplerJsonlPaths: ['/root/autodl-tmp/deploy-usage/tts.jsonl'],
        sglangLogPaths: ['/root/.pm2/logs/a\nb.log'],
      }),
    ).rejects.toBeInstanceOf(ConfigError)
  })
})

describe('释放前证据归档门禁', () => {
  async function makeEvidenceDir(
    fixture: Awaited<ReturnType<typeof createFixture>>,
  ): Promise<string> {
    const evidenceDir = join(fixture.stateDir, 'deploy-evidence')
    await mkdir(evidenceDir, { recursive: true })
    return evidenceDir
  }

  async function writeEvidence(
    evidenceDir: string,
    relativePath: string,
    contents: string,
  ): Promise<void> {
    const fullPath = join(evidenceDir, relativePath)
    await mkdir(dirname(fullPath), { recursive: true })
    await writeFile(fullPath, contents, 'utf8')
  }

  it('未配置证据目录或目录为空时默认阻断，不静默放行', async () => {
    const fixture = await createFixture()
    await expect(assertReleaseArchiveArchived({})).rejects.toMatchObject({
      code: 'EVIDENCE_MISSING',
      message: expect.stringContaining('DEPLOYDECK_DEPLOY_DIR'),
    })
    const evidenceDir = await makeEvidenceDir(fixture)
    await expect(assertReleaseArchiveArchived({ evidenceDir })).rejects.toMatchObject({
      code: 'EVIDENCE_MISSING',
      message: expect.stringMatching(/sglang Decode 原始日志.*采样 JSONL/),
    })
  })

  it('显式给定归档路径时，缺失或内容不合规阻断，齐备后放行', async () => {
    const fixture = await createFixture()
    const evidenceDir = await makeEvidenceDir(fixture)
    await writeEvidence(evidenceDir, 'logs/sglang-decode.log', `${SGLANG_DECODE_LINE}\n`)

    // 只归档了 sglang 日志，缺采样 JSONL。
    await expect(
      assertReleaseArchiveArchived({
        evidenceDir,
        archive: {
          sglangDecodeLogPaths: ['logs/sglang-decode.log'],
          samplerJsonlPaths: ['usage/tts.jsonl'],
        },
      }),
    ).rejects.toMatchObject({
      code: 'EVIDENCE_MISSING',
      message: expect.stringContaining('usage/tts.jsonl'),
    })

    await writeEvidence(evidenceDir, 'usage/tts.jsonl', `${JSON.stringify(SAMPLER_RECORD)}\n`)
    const result = await assertReleaseArchiveArchived({
      evidenceDir,
      archive: {
        sglangDecodeLogPaths: ['logs/sglang-decode.log'],
        samplerJsonlPaths: ['usage/tts.jsonl'],
      },
    })
    expect(result).toMatchObject({
      mode: 'archived',
      sglangDecodeLogPaths: ['logs/sglang-decode.log'],
      samplerJsonlPaths: ['usage/tts.jsonl'],
    })
  })

  it('未显式给路径时按内容识别证据目录里的日志与采样 JSONL', async () => {
    const fixture = await createFixture()
    const evidenceDir = await makeEvidenceDir(fixture)
    await writeEvidence(evidenceDir, 'logs/tts-sglang.log', `${SGLANG_DECODE_LINE}\n`)
    await writeEvidence(evidenceDir, 'usage/tts.jsonl', `${JSON.stringify(SAMPLER_RECORD)}\n`)
    // traces/index.jsonl 不是采样产物；不能让它冒充采样归档。
    await writeEvidence(evidenceDir, 'traces/index.jsonl', '{"label":"run"}\n')
    const result = await assertReleaseArchiveArchived({ evidenceDir })
    expect(result.mode).toBe('archived')
    expect(result.sglangDecodeLogPaths).toEqual(['logs/tts-sglang.log'])
    expect(result.samplerJsonlPaths).toEqual(['usage/tts.jsonl'])
  })

  it('内容不合规（空文件、伪 JSONL、无 Decode 标记）阻断', async () => {
    const fixture = await createFixture()
    const evidenceDir = await makeEvidenceDir(fixture)
    await writeEvidence(evidenceDir, 'logs/sglang.log', '普通日志，没有 Decode 行\n')
    await writeEvidence(evidenceDir, 'usage/tts.jsonl', '{"role":"tts"}\n')
    await expect(assertReleaseArchiveArchived({ evidenceDir })).rejects.toMatchObject({
      code: 'EVIDENCE_MISSING',
      message: expect.stringMatching(/未找到已归档的 sglang Decode 原始日志.*未找到已归档的采样 JSONL/),
    })
  })

  it('采样 JSONL 首行缺 role 或 gpu_util 时阻断，齐备后放行（依据采样器固定输出字段）', async () => {
    const fixture = await createFixture()
    const evidenceDir = await makeEvidenceDir(fixture)
    await writeEvidence(evidenceDir, 'logs/sglang.log', `${SGLANG_DECODE_LINE}\n`)
    await writeEvidence(evidenceDir, 'usage/tts.jsonl', '{"gpu_util":61}\n')
    await expect(
      assertReleaseArchiveArchived({
        evidenceDir,
        archive: {
          sglangDecodeLogPaths: ['logs/sglang.log'],
          samplerJsonlPaths: ['usage/tts.jsonl'],
        },
      }),
    ).rejects.toMatchObject({
      code: 'EVIDENCE_MISSING',
      message: expect.stringMatching(/role 或 gpu_util/),
    })

    await writeEvidence(evidenceDir, 'usage/tts.jsonl', '{"role":"tts"}\n')
    await expect(
      assertReleaseArchiveArchived({
        evidenceDir,
        archive: {
          sglangDecodeLogPaths: ['logs/sglang.log'],
          samplerJsonlPaths: ['usage/tts.jsonl'],
        },
      }),
    ).rejects.toMatchObject({
      code: 'EVIDENCE_MISSING',
      message: expect.stringMatching(/role 或 gpu_util/),
    })

    await writeEvidence(evidenceDir, 'usage/tts.jsonl', `${JSON.stringify(SAMPLER_RECORD)}\n`)
    const result = await assertReleaseArchiveArchived({
      evidenceDir,
      archive: {
        sglangDecodeLogPaths: ['logs/sglang.log'],
        samplerJsonlPaths: ['usage/tts.jsonl'],
      },
    })
    expect(result.mode).toBe('archived')
  })

  it('显式确认标记在归档缺失时放行', async () => {
    const fixture = await createFixture()
    const evidenceDir = await makeEvidenceDir(fixture)
    const result = await assertReleaseArchiveArchived({
      evidenceDir,
      confirmReleaseWithoutArchive: true,
    })
    expect(result.mode).toBe('confirmed-without-archive')
  })

  it('绝对路径或越出证据目录的相对路径直接拒绝', async () => {
    const fixture = await createFixture()
    const evidenceDir = await makeEvidenceDir(fixture)
    await expect(
      assertReleaseArchiveArchived({
        evidenceDir,
        archive: {
          sglangDecodeLogPaths: ['../outside.log'],
          samplerJsonlPaths: ['usage/tts.jsonl'],
        },
      }),
    ).rejects.toBeInstanceOf(ConfigError)
    await expect(
      assertReleaseArchiveArchived({
        evidenceDir,
        archive: {
          sglangDecodeLogPaths: ['/etc/passwd'],
          samplerJsonlPaths: ['usage/tts.jsonl'],
        },
      }),
    ).rejects.toBeInstanceOf(ConfigError)
  })
})

describe('TTS 公网 origin 归一化', () => {
  it('按 alignServer 口径归一化 scheme/host 小写、默认端口省略与 IPv6', () => {
    expect(normalizeTtsPublicOrigin('HTTPS://TTS.Example.COM:443/')).toBe('https://tts.example.com')
    expect(normalizeTtsPublicOrigin('http://TTS.Example.COM:80')).toBe('http://tts.example.com')
    expect(normalizeTtsPublicOrigin('https://tts.example.com:8443/')).toBe(
      'https://tts.example.com:8443',
    )
    expect(normalizeTtsPublicOrigin('http://[::1]:80/')).toBe('http://[::1]')
    expect(normalizeTtsPublicOrigin('http://[::1]:6006')).toBe('http://[::1]:6006')
  })

  it('拒绝路径/查询/片段/userinfo/非 http(s)/非法端口/控制字符', () => {
    const invalid = [
      'https://tts.example.com/openapi.json',
      'https://tts.example.com?x=1',
      'https://tts.example.com#frag',
      'https://user:pass@tts.example.com',
      'ftp://tts.example.com',
      'wss://tts.example.com',
      'https://tts.example.com:0',
      'https://tts.example.com:70000',
      'https://tts.example.com:abc',
      'https://tts.example.com:',
      'https://tts.example.com\n',
      'https://tts.example.com\t',
      'https://tts.example.com/a',
      'tts.example.com:443',
      'https://',
    ]
    for (const raw of invalid) {
      expect(() => normalizeTtsPublicOrigin(raw)).toThrow(ConfigError)
    }
  })

  it.each(CREDENTIAL_ORIGIN_CASES)(
    'ttsPublicOrigin 含 userinfo（$label）时报错且不回显用户名与密码明文',
    ({ ttsPublicOrigin }) => {
      const error = (() => {
        try {
          normalizeTtsPublicOrigin(ttsPublicOrigin)
          return null
        } catch (caught: unknown) {
          return caught
        }
      })()
      expect(error).toBeInstanceOf(ConfigError)
      expect(error).toMatchObject({ code: 'CONFIG_INVALID' })
      const message = (error as Error).message
      expect(message).not.toContain('alice')
      expect(message).not.toContain('secret-pass')
      expect(message).not.toMatch(/[\r\n\t]/)
    },
  )
})

describe('FA→TTS 跨机门禁与 alignServer 白名单核对', () => {
  const FA_INSTANCE_ID = 'fa-instance-1'
  const FA_TTS_ORIGIN = 'https://tts.example.com'
  const MAIN_EVIDENCE_OUTPUT = [
    'DEPLOYDECK_GATE\tsampler\t/root/autodl-tmp/deploy-usage/tts.jsonl\tok\t128',
    'DEPLOYDECK_GATE\tsglang\t/root/.pm2/logs/sglang-omni-out.log\tok\t4096',
  ].join('\n')

  type FaMarkerKey = 'file' | 'allowed' | 'private' | 'probe'

  interface RecordedExecCall {
    readonly instanceId: string
    readonly command: string
    readonly logPath: string
  }

  interface FakeExecResponse {
    readonly stdoutTail: string
    readonly exitCode?: number | null
    readonly timedOut?: boolean
  }

  function faOutput(
    options: {
      readonly file?: string
      readonly allowed?: string
      readonly private?: string
      readonly probe?: string
      readonly omit?: readonly FaMarkerKey[]
    } = {},
  ): string {
    const omit = new Set<FaMarkerKey>(options.omit ?? [])
    const lines: string[] = []
    if (!omit.has('file')) lines.push(`DEPLOYDECK_FA\tfile\t${options.file ?? 'ok'}\t128`)
    if (!omit.has('allowed')) {
      lines.push(`DEPLOYDECK_FA\tallowed_origins\t${options.allowed ?? 'match'}`)
    }
    if (!omit.has('private')) {
      lines.push(`DEPLOYDECK_FA\tallow_private_ips\t${options.private ?? 'true'}`)
    }
    if (!omit.has('probe')) lines.push(`DEPLOYDECK_FA\tprobe\t${options.probe ?? '200\t0'}`)
    return lines.join('\n')
  }

  function baseOptions(
    overrides: Partial<DispatchEvidenceGateOptions> = {},
  ): DispatchEvidenceGateOptions {
    return {
      instanceId: INSTANCE_ID,
      samplerJsonlPaths: ['/root/autodl-tmp/deploy-usage/tts.jsonl'],
      sglangLogPaths: ['/root/.pm2/logs/sglang-omni-out.log'],
      ...overrides,
    }
  }

  function faEnabledOptions(
    overrides: Partial<DispatchEvidenceGateOptions> = {},
  ): DispatchEvidenceGateOptions {
    return baseOptions({
      faInstanceId: FA_INSTANCE_ID,
      ttsPublicOrigin: FA_TTS_ORIGIN,
      ...overrides,
    })
  }

  function overrideFaShell(
    fixture: Awaited<ReturnType<typeof createFixture>>,
    responder: (request: RecordedExecCall) => FakeExecResponse,
  ): {
    readonly execCalls: RecordedExecCall[]
    readonly openedInstances: string[]
  } {
    const execCalls: RecordedExecCall[] = []
    const openedInstances: string[] = []
    const session: ShellSession = {
      shell: {
        openShell: async () => {
          throw new Error('本测试不覆盖 PTY')
        },
      },
      readInstanceStatus: async (instanceId) => ({
        instanceId,
        status: 'running',
        statusRaw: '运行中',
      }),
      exec: async (instanceId, command, execOptions): Promise<SshExecResult> => {
        const call: RecordedExecCall = { instanceId, command, logPath: execOptions.logPath }
        execCalls.push(call)
        const response = responder(call)
        await mkdir(dirname(execOptions.logPath), { recursive: true })
        await writeFile(execOptions.logPath, response.stdoutTail, 'utf8')
        return {
          exitCode: response.exitCode === undefined ? 0 : response.exitCode,
          stdoutTail: response.stdoutTail,
          stderrTail: '',
          stdoutBytes: Buffer.byteLength(response.stdoutTail, 'utf8'),
          stderrBytes: 0,
          durationMs: 1,
          timedOut: response.timedOut ?? false,
        }
      },
      close: async () => undefined,
    }
    fixture.deps.openShell = async (options) => {
      openedInstances.push(options.instanceId)
      return session
    }
    return { execCalls, openedInstances }
  }

  function responderWithFa(
    faStdout: string,
    mainResponse: Partial<FakeExecResponse> = {},
  ): (request: RecordedExecCall) => FakeExecResponse {
    return (request) =>
      request.instanceId === FA_INSTANCE_ID
        ? { stdoutTail: faStdout }
        : { stdoutTail: MAIN_EVIDENCE_OUTPUT, ...mainResponse }
  }

  async function expectFaConfigErrorBeforeSsh(
    overrides: Partial<DispatchEvidenceGateOptions>,
  ): Promise<void> {
    const fixture = await createFixture()
    let sshOpened = false
    fixture.deps.openShell = async () => {
      sshOpened = true
      throw new Error('非法参数不应打开 SSH')
    }
    const error = await assertDispatchEvidenceReady(fixture.deps, baseOptions(overrides)).catch(
      (caught: unknown) => caught,
    )
    expect(error).toBeInstanceOf(ConfigError)
    expect((error as ConfigError).code).toBe('CONFIG_INVALID')
    expect(sshOpened).toBe(false)
  }

  async function runFaCommandLocally(
    fixture: Awaited<ReturnType<typeof createFixture>>,
    envContent: string | null,
    options: {
      readonly expectedTtsOrigin?: string
      readonly requireAllowPrivateIps?: boolean
      readonly fakeCurlStatus?: string
      readonly fakeCurlExit?: string
    } = {},
  ): Promise<{ readonly output: string; readonly envPath: string }> {
    const workDir = join(fixture.stateDir, 'fa-local')
    const binDir = join(workDir, 'bin')
    await mkdir(binDir, { recursive: true })
    const curlPath = join(binDir, 'curl')
    await writeFile(
      curlPath,
      [
        '#!/bin/sh',
        `printf '%s' '${options.fakeCurlStatus ?? '200'}'`,
        `exit ${options.fakeCurlExit ?? '0'}`,
        '',
      ].join('\n'),
      'utf8',
    )
    await chmod(curlPath, 0o755)
    const envPath = join(workDir, 'alignServer.env')
    if (envContent !== null) {
      await writeFile(envPath, envContent, 'utf8')
    }
    const expectedTtsOrigin = options.expectedTtsOrigin ?? FA_TTS_ORIGIN
    const command = buildFaCrossHostCheckCommand({
      alignEnvPath: envPath,
      expectedTtsOrigin,
      requireAllowPrivateIps: options.requireAllowPrivateIps ?? true,
      probeUrl: `${expectedTtsOrigin}/openapi.json`,
    })
    const output = execFileSync('bash', ['-c', command], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH ?? ''}`,
      },
      timeout: 10_000,
    })
    return { output, envPath }
  }

  it('不传任何 FA 参数时行为不变：只开主实例 SSH、不附带 faCheck', async () => {
    const fixture = await createFixture()
    const calls = overrideFaShell(fixture, () => ({ stdoutTail: MAIN_EVIDENCE_OUTPUT }))
    const result = await assertDispatchEvidenceReady(fixture.deps, baseOptions())
    expect(calls.openedInstances).toEqual([INSTANCE_ID])
    expect(calls.execCalls).toHaveLength(1)
    expect(result).toEqual({
      ok: true,
      instanceId: INSTANCE_ID,
      checks: [
        { kind: 'sampler', path: '/root/autodl-tmp/deploy-usage/tts.jsonl', bytes: 128 },
        { kind: 'sglang', path: '/root/.pm2/logs/sglang-omni-out.log', bytes: 4096 },
      ],
    })
    expect('faCheck' in result).toBe(false)
  })

  it('FA 参数不完整、相对 env 路径或非法 origin 一律 400 CONFIG_INVALID 且不打开 SSH', async () => {
    const partialCases: Array<Partial<DispatchEvidenceGateOptions>> = [
      { faInstanceId: FA_INSTANCE_ID },
      { ttsPublicOrigin: FA_TTS_ORIGIN },
      { requireAllowPrivateIps: true },
      { requireAllowPrivateIps: false },
      { faAlignEnvPath: '/root/custom/.env' },
      { faInstanceId: '  ', ttsPublicOrigin: FA_TTS_ORIGIN },
    ]
    for (const overrides of partialCases) {
      await expectFaConfigErrorBeforeSsh(overrides)
    }
    for (const faAlignEnvPath of ['alignServer/.env', '/root/a\nb.env']) {
      await expectFaConfigErrorBeforeSsh({
        faInstanceId: FA_INSTANCE_ID,
        ttsPublicOrigin: FA_TTS_ORIGIN,
        faAlignEnvPath,
      })
    }
    for (const ttsPublicOrigin of [
      'https://tts.example.com/openapi.json',
      'https://tts.example.com?x=1',
      'https://tts.example.com#frag',
      'https://user:pass@tts.example.com',
      'ftp://tts.example.com',
      'https://tts.example.com:0',
      'https://tts.example.com\n',
    ]) {
      await expectFaConfigErrorBeforeSsh({
        faInstanceId: FA_INSTANCE_ID,
        ttsPublicOrigin,
      })
    }
  })

  it.each(CREDENTIAL_ORIGIN_CASES)(
    'ttsPublicOrigin 含 userinfo（$label）时 Fail Fast 400 且既不回显也不打开 SSH',
    async ({ ttsPublicOrigin }) => {
      const fixture = await createFixture()
      let sshOpened = false
      fixture.deps.openShell = async () => {
        sshOpened = true
        throw new Error('非法参数不应打开 SSH')
      }
      const error = await assertDispatchEvidenceReady(
        fixture.deps,
        faEnabledOptions({ ttsPublicOrigin }),
      ).catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(ConfigError)
      expect(error).toMatchObject({ code: 'CONFIG_INVALID' })
      const message = (error as Error).message
      expect(message).not.toContain('alice')
      expect(message).not.toContain('secret-pass')
      expect(sshOpened).toBe(false)
    },
  )

  it('白名单精确命中、允许私网真值且 FA 机内部探活 200 时放行并附带脱敏 faCheck', async () => {
    const fixture = await createFixture()
    const calls = overrideFaShell(fixture, responderWithFa(faOutput()))
    const result = await assertDispatchEvidenceReady(
      fixture.deps,
      faEnabledOptions({
        ttsPublicOrigin: 'HTTPS://TTS.Example.COM:443/',
        requireAllowPrivateIps: true,
      }),
    )
    expect(result).toMatchObject({
      ok: true,
      instanceId: INSTANCE_ID,
      faCheck: {
        instanceId: FA_INSTANCE_ID,
        ttsPublicOrigin: FA_TTS_ORIGIN,
        alignEnvPath: DEFAULT_FA_ALIGN_ENV_PATH,
        allowedOriginsMatched: true,
        allowPrivateIpsRequired: true,
        allowPrivateIps: true,
        probeUrl: `${FA_TTS_ORIGIN}/openapi.json`,
        probeStatus: 200,
      },
    })
    expect(calls.openedInstances).toEqual([INSTANCE_ID, FA_INSTANCE_ID])
    const faCall = calls.execCalls.find((call) => call.instanceId === FA_INSTANCE_ID)
    expect(faCall?.logPath.endsWith(FA_DISPATCH_EVIDENCE_LOG_FILE)).toBe(true)
    expect(faCall?.command).toContain(DEFAULT_FA_ALIGN_ENV_PATH)
    expect(faCall?.command).toContain('expected_origin')
    expect(faCall?.command).toContain(FA_TTS_ORIGIN)
    expect(faCall?.command).toContain(`${FA_TTS_ORIGIN}/openapi.json`)
    expect(faCall?.command).toContain('--max-time')
    expect(faCall?.command).toContain('curl -q --max-redirs 0 -sS')
    expect(faCall?.command).not.toMatch(/curl[^\n]*\s-L(?:\s|$)/)
  })

  it('自定义 faAlignEnvPath 透传到远端命令、错误消息与成功结果', async () => {
    const fixture = await createFixture()
    const calls = overrideFaShell(fixture, responderWithFa(faOutput()))
    const customPath = '/root/custom/alignServer/.env'
    const result = await assertDispatchEvidenceReady(
      fixture.deps,
      faEnabledOptions({ faAlignEnvPath: customPath }),
    )
    expect(result.faCheck?.alignEnvPath).toBe(customPath)
    const faCall = calls.execCalls.find((call) => call.instanceId === FA_INSTANCE_ID)
    expect(faCall?.command).toContain(customPath)
  })

  it.each(['missing', 'not-regular', 'unreadable', 'empty'])(
    'FA 机 .env 文件状态 %s 时以 EVIDENCE_MISSING 阻断且不执行探测',
    async (fileStatus) => {
      const fixture = await createFixture()
      overrideFaShell(fixture, responderWithFa(faOutput({ file: fileStatus })))
      const error = await assertDispatchEvidenceReady(
        fixture.deps,
        faEnabledOptions({ requireAllowPrivateIps: true }),
      ).catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(EvidenceMissingError)
      expect((error as Error).message).toContain(DEFAULT_FA_ALIGN_ENV_PATH)
      expect((error as Error).message).toContain(fileStatus)
    },
  )

  it.each([
    {
      label: '缺失',
      allowed: 'missing',
      pattern: /缺失 AUDIO_URL_ALLOWED_ORIGINS/,
    },
    { label: '为空', allowed: 'empty', pattern: /AUDIO_URL_ALLOWED_ORIGINS 为空/ },
    {
      label: '不匹配',
      allowed: 'mismatch',
      pattern: /AUDIO_URL_ALLOWED_ORIGINS 不匹配/,
    },
    {
      label: '含非法条目',
      allowed: 'invalid',
      pattern: /AUDIO_URL_ALLOWED_ORIGINS 含非法条目/,
    },
  ])(
    'AUDIO_URL_ALLOWED_ORIGINS $label 时以 EVIDENCE_MISSING 阻断并指明实时 TTS origin',
    async ({ allowed, pattern }) => {
      const fixture = await createFixture()
      overrideFaShell(
        fixture,
        responderWithFa(
          faOutput({
            allowed,
            probe: '500\t0',
          }),
        ),
      )
      const error = await assertDispatchEvidenceReady(
        fixture.deps,
        faEnabledOptions({ requireAllowPrivateIps: true }),
      ).catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(EvidenceMissingError)
      expect(error).toMatchObject({ code: 'EVIDENCE_MISSING' })
      expect((error as Error).message).toMatch(pattern)
      expect((error as Error).message).toContain(FA_TTS_ORIGIN)
    },
  )

  it.each(['missing', 'empty', 'false', 'invalid'])(
    'requireAllowPrivateIps=true 且 AUDIO_URL_ALLOW_PRIVATE_IPS 状态为 %s 时阻断（期望 true）',
    async (privateStatus) => {
      const fixture = await createFixture()
      overrideFaShell(
        fixture,
        responderWithFa(
          faOutput({
            private: privateStatus,
            omit: privateStatus === 'missing' ? ['private'] : [],
          }),
        ),
      )
      const error = await assertDispatchEvidenceReady(
        fixture.deps,
        faEnabledOptions({ requireAllowPrivateIps: true }),
      ).catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(EvidenceMissingError)
      expect(error).toMatchObject({ code: 'EVIDENCE_MISSING' })
      expect((error as Error).message).toContain('AUDIO_URL_ALLOW_PRIVATE_IPS')
      expect((error as Error).message).toContain('期望 true')
    },
  )

  it.each([
    { requireAllowPrivateIps: undefined, private: 'false', observed: false },
    { requireAllowPrivateIps: false, private: 'false', observed: false },
    { requireAllowPrivateIps: false, private: 'missing', observed: null },
  ])(
    'requireAllowPrivateIps=$requireAllowPrivateIps 时不强制 AUDIO_URL_ALLOW_PRIVATE_IPS（观测 $observed）',
    async ({ requireAllowPrivateIps, private: privateStatus, observed }) => {
      const fixture = await createFixture()
      overrideFaShell(
        fixture,
        responderWithFa(
          faOutput({
            private: privateStatus,
            omit: privateStatus === 'missing' ? ['private'] : [],
          }),
        ),
      )
      const options = faEnabledOptions(
        requireAllowPrivateIps === undefined ? {} : { requireAllowPrivateIps },
      )
      const result = await assertDispatchEvidenceReady(fixture.deps, options)
      expect(result.faCheck).toMatchObject({
        allowPrivateIpsRequired: false,
        allowPrivateIps: observed,
      })
    },
  )

  it.each([
    { label: '404', probe: '404\t0', pattern: /HTTP 404/ },
    { label: '500', probe: '500\t0', pattern: /HTTP 500/ },
    { label: '302 重定向不跟随', probe: '302\t0', pattern: /HTTP 302/ },
    { label: '超时', probe: '000\t28', pattern: /请求超时/ },
    { label: '连接失败', probe: '000\t7', pattern: /连接失败/ },
    { label: 'curl 非零退出', probe: '000\t56', pattern: /curl 退出码 56/ },
  ])(
    'FA 机内部探活 $label 时以 HEALTH_CHECK_FAILED 阻断并报告探测 URL 与观测状态',
    async ({ probe, pattern }) => {
      const fixture = await createFixture()
      overrideFaShell(fixture, responderWithFa(faOutput({ probe })))
      const error = await assertDispatchEvidenceReady(
        fixture.deps,
        faEnabledOptions({ requireAllowPrivateIps: true }),
      ).catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(HealthCheckFailedError)
      expect(error).toMatchObject({ code: 'HEALTH_CHECK_FAILED' })
      expect((error as Error).message).toContain(`${FA_TTS_ORIGIN}/openapi.json`)
      expect((error as Error).message).toMatch(pattern)
    },
  )

  it('FA 机内部探活未返回结果或远端命令超时时以 HEALTH_CHECK_FAILED 阻断', async () => {
    const fixture = await createFixture()
    overrideFaShell(fixture, responderWithFa(faOutput({ omit: ['probe'] })))
    const missingProbe = await assertDispatchEvidenceReady(
      fixture.deps,
      faEnabledOptions({ requireAllowPrivateIps: true }),
    ).catch((caught: unknown) => caught)
    expect(missingProbe).toBeInstanceOf(HealthCheckFailedError)
    expect((missingProbe as Error).message).toContain(`${FA_TTS_ORIGIN}/openapi.json`)

    const timeoutFixture = await createFixture()
    overrideFaShell(timeoutFixture, (request) =>
      request.instanceId === FA_INSTANCE_ID
        ? { stdoutTail: faOutput({ omit: ['probe'] }), timedOut: true, exitCode: null }
        : { stdoutTail: MAIN_EVIDENCE_OUTPUT },
    )
    const timedOut = await assertDispatchEvidenceReady(
      timeoutFixture.deps,
      faEnabledOptions({ requireAllowPrivateIps: true }),
    ).catch((caught: unknown) => caught)
    expect(timedOut).toBeInstanceOf(HealthCheckFailedError)
    expect((timedOut as Error).message).toContain(`${FA_TTS_ORIGIN}/openapi.json`)
    expect((timedOut as Error).message).toContain('30 秒内未返回')
  })

  it('真实脚本解析 .env：export、引号、注释、CRLF、空白、大小写与默认端口归一化后精确命中', async () => {
    const fixture = await createFixture()
    const envContent = [
      '# 无关注释',
      'export AUDIO_URL_ALLOWED_ORIGINS=" https://other.example , HTTPS://TTS.Example.COM:443/ "',
      "AUDIO_URL_ALLOW_PRIVATE_IPS = 'On'",
      'OPENAI_API_KEY=sk-secret-openai',
      'OTHER_SECRET="other secret value"',
      '',
    ].join('\r\n')
    const { output } = await runFaCommandLocally(fixture, envContent, {
      requireAllowPrivateIps: true,
    })
    expect(output).toMatch(/DEPLOYDECK_FA\tfile\tok\t\d+/)
    expect(output).toContain('DEPLOYDECK_FA\tallowed_origins\tmatch')
    expect(output).toContain('DEPLOYDECK_FA\tallow_private_ips\ttrue')
    expect(output).toContain('DEPLOYDECK_FA\tprobe\t200\t0')
    expect(output).not.toContain('sk-secret-openai')
    expect(output).not.toContain('other secret value')
    expect(output).not.toContain('OPENAI_API_KEY')
    expect(output).not.toContain('OTHER_SECRET')
  })

  it.each(['1', 'true', 'TRUE', "'yes'", '"On"'])(
    '真实脚本解析 .env：AUDIO_URL_ALLOW_PRIVATE_IPS=%s 视为允许真值',
    async (rawPrivate) => {
      const fixture = await createFixture()
      const envContent = [
        `AUDIO_URL_ALLOWED_ORIGINS=${FA_TTS_ORIGIN}`,
        `AUDIO_URL_ALLOW_PRIVATE_IPS=${rawPrivate}`,
        '',
      ].join('\n')
      const { output } = await runFaCommandLocally(fixture, envContent, {
        requireAllowPrivateIps: true,
      })
      expect(output).toContain('DEPLOYDECK_FA\tallowed_origins\tmatch')
      expect(output).toContain('DEPLOYDECK_FA\tallow_private_ips\ttrue')
      expect(output).toContain('DEPLOYDECK_FA\tprobe\t200\t0')
    },
  )

  it.each([
    {
      label: '缺失',
      envContent: 'OPENAI_API_KEY=sk-secret-openai\n',
      pattern: 'DEPLOYDECK_FA\tallowed_origins\tmissing',
    },
    {
      label: '为空',
      envContent: 'AUDIO_URL_ALLOWED_ORIGINS=\nOPENAI_API_KEY=sk-secret-openai\n',
      pattern: 'DEPLOYDECK_FA\tallowed_origins\tempty',
    },
    {
      label: '前缀相似不精确',
      envContent:
        'AUDIO_URL_ALLOWED_ORIGINS=https://tts.example.com.evil\nOPENAI_API_KEY=sk-secret-openai\n',
      pattern: 'DEPLOYDECK_FA\tallowed_origins\tmismatch',
    },
    {
      label: '端口不同不精确',
      envContent:
        'AUDIO_URL_ALLOWED_ORIGINS=https://tts.example.com:8443\nOPENAI_API_KEY=sk-secret-openai\n',
      pattern: 'DEPLOYDECK_FA\tallowed_origins\tmismatch',
    },
    {
      label: '带路径非法',
      envContent:
        'AUDIO_URL_ALLOWED_ORIGINS=https://tts.example.com/openapi.json\nOPENAI_API_KEY=sk-secret-openai\n',
      pattern: 'DEPLOYDECK_FA\tallowed_origins\tinvalid',
    },
  ])(
    '真实脚本解析 .env：AUDIO_URL_ALLOWED_ORIGINS $label 时阻断且跳过探测、不泄露密钥',
    async ({ envContent, pattern }) => {
      const fixture = await createFixture()
      const { output } = await runFaCommandLocally(fixture, envContent, {
        requireAllowPrivateIps: true,
      })
      expect(output).toContain(pattern)
      expect(output).toContain('DEPLOYDECK_FA\tprobe\tskipped\t0')
      expect(output).not.toContain('sk-secret-openai')
      expect(output).not.toContain('OPENAI_API_KEY')
    },
  )

  it.each([
    { label: '空值', raw: '', expected: 'empty' },
    { label: 'false', raw: 'false', expected: 'false' },
    { label: 'off', raw: 'off', expected: 'false' },
    { label: '非法值', raw: 'maybe', expected: 'invalid' },
  ])(
    '真实脚本解析 .env：requireAllowPrivateIps=true 且值$label时状态为 $expected 并跳过探测',
    async ({ raw, expected }) => {
      const fixture = await createFixture()
      const envContent = [
        `AUDIO_URL_ALLOWED_ORIGINS=${FA_TTS_ORIGIN}`,
        `AUDIO_URL_ALLOW_PRIVATE_IPS=${raw}`,
        'OPENAI_API_KEY=sk-secret-openai',
        '',
      ].join('\n')
      const { output } = await runFaCommandLocally(fixture, envContent, {
        requireAllowPrivateIps: true,
      })
      expect(output).toContain('DEPLOYDECK_FA\tallowed_origins\tmatch')
      expect(output).toContain(`DEPLOYDECK_FA\tallow_private_ips\t${expected}`)
      expect(output).toContain('DEPLOYDECK_FA\tprobe\tskipped\t0')
      expect(output).not.toContain('sk-secret-openai')
    },
  )

  it('真实脚本解析 .env：文件缺失或为空时输出文件状态标记且不执行探测', async () => {
    const missingFixture = await createFixture()
    const missing = await runFaCommandLocally(missingFixture, null)
    expect(missing.output).toContain('DEPLOYDECK_FA\tfile\tmissing\t0')
    expect(missing.output).not.toContain('probe')

    const emptyFixture = await createFixture()
    const empty = await runFaCommandLocally(emptyFixture, '')
    expect(empty.output).toContain('DEPLOYDECK_FA\tfile\tempty\t0')
    expect(empty.output).not.toContain('probe')
  })

  it('脱敏：fixture .env 含无关密钥时，命令输出、错误消息与证据日志都不出现密钥或完整 .env', async () => {
    const fixture = await createFixture()
    const envContent = [
      'OPENAI_API_KEY=sk-secret-openai',
      'OTHER_SECRET="other-secret-value"',
      'AUDIO_URL_ALLOWED_ORIGINS=https://wrong.example',
      'AUDIO_URL_ALLOW_PRIVATE_IPS=true',
    ].join('\r\n')
    const local = await runFaCommandLocally(fixture, envContent, {
      requireAllowPrivateIps: true,
    })
    expect(local.output).toContain('DEPLOYDECK_FA\tallowed_origins\tmismatch')
    expect(local.output).not.toContain('sk-secret-openai')
    expect(local.output).not.toContain('other-secret-value')
    expect(local.output).not.toContain('OPENAI_API_KEY')
    expect(local.output).not.toContain('OTHER_SECRET')
    expect(local.output).not.toContain('AUDIO_URL_ALLOWED_ORIGINS=https://wrong.example')

    const calls = overrideFaShell(fixture, responderWithFa(local.output))
    const error = await assertDispatchEvidenceReady(
      fixture.deps,
      faEnabledOptions({ requireAllowPrivateIps: true }),
    ).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(EvidenceMissingError)
    const message = (error as Error).message
    expect(message).toContain('AUDIO_URL_ALLOWED_ORIGINS')
    expect(message).toContain(FA_TTS_ORIGIN)
    expect(message).not.toContain('sk-secret-openai')
    expect(message).not.toContain('other-secret-value')
    const faLogPath = calls.execCalls.find((call) => call.instanceId === FA_INSTANCE_ID)?.logPath
    expect(faLogPath).toBeDefined()
    const logContent = await readFile(faLogPath!, 'utf8')
    expect(logContent).not.toContain('sk-secret-openai')
    expect(logContent).not.toContain('other-secret-value')
    expect(logContent).not.toContain('OPENAI_API_KEY')
    expect(logContent).not.toContain('OTHER_SECRET')
    expect(logContent).not.toContain('AUDIO_URL_ALLOWED_ORIGINS=https://wrong.example')
  })

  it('脱敏：成功返回值只含规范化 FA 检查信息，不含 .env 明文或密钥', async () => {
    const fixture = await createFixture()
    const envContent = [
      'OPENAI_API_KEY=sk-secret-openai',
      'OTHER_SECRET="other-secret-value"',
      `AUDIO_URL_ALLOWED_ORIGINS=https://other.example,${FA_TTS_ORIGIN}`,
      'AUDIO_URL_ALLOW_PRIVATE_IPS=yes',
    ].join('\n')
    const local = await runFaCommandLocally(fixture, envContent, {
      requireAllowPrivateIps: true,
    })
    const calls = overrideFaShell(fixture, responderWithFa(local.output))
    const result = await assertDispatchEvidenceReady(
      fixture.deps,
      faEnabledOptions({ requireAllowPrivateIps: true }),
    )
    const serialized = JSON.stringify(result)
    expect(serialized).not.toContain('sk-secret-openai')
    expect(serialized).not.toContain('other-secret-value')
    expect(serialized).not.toContain('OPENAI_API_KEY')
    expect(serialized).not.toContain('OTHER_SECRET')
    expect(serialized).not.toContain('AUDIO_URL_ALLOWED_ORIGINS')
    const faLogPath = calls.execCalls.find((call) => call.instanceId === FA_INSTANCE_ID)?.logPath
    const logContent = await readFile(faLogPath!, 'utf8')
    expect(logContent).not.toContain('sk-secret-openai')
    expect(logContent).not.toContain('other-secret-value')
    expect(logContent).not.toContain('OPENAI_API_KEY')
    expect(logContent).not.toContain('OTHER_SECRET')
  })

  it('证据日志不写入 .env 明文：FA 日志文件只含状态标记', async () => {
    const fixture = await createFixture()
    const calls = overrideFaShell(fixture, responderWithFa(faOutput()))
    await assertDispatchEvidenceReady(
      fixture.deps,
      faEnabledOptions({ requireAllowPrivateIps: true }),
    )
    const faCall = calls.execCalls.find((call) => call.instanceId === FA_INSTANCE_ID)
    expect(faCall?.logPath).toContain(FA_DISPATCH_EVIDENCE_LOG_FILE)
    const logContent = await readFile(faCall!.logPath, 'utf8')
    expect(logContent.split('\n').every((line) => line.startsWith('DEPLOYDECK_FA\t'))).toBe(true)
  })
})
