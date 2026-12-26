import { describe, expect, it } from 'vitest'
import { ColabCliUnavailableError, ColabLoginRequiredError } from '../errors.js'
import {
  buildColabCliEnv,
  createColabCli,
  parseColabSessions,
  parseColabUsage,
  type ColabCommandRequest,
  type ColabCommandResult,
} from './cli.js'

const usageOut =
  'Current balance: 1032.63 compute units\nUsage rate: 13.10/hr\nActive assignments: 1'

function makeCli(
  responses: readonly ColabCommandResult[],
  options: { readonly timeoutMs?: number } = {},
) {
  const requests: ColabCommandRequest[] = []
  let index = 0
  const cli = createColabCli({
    cliBin: '/opt/colab',
    proxyUrl: 'http://127.0.0.1:10808',
    timeoutMs: options.timeoutMs ?? 12345,
    baseEnv: { PATH: '/usr/bin', HOME: '/home/test' },
    execute: async (request) => {
      requests.push(request)
      const response = responses[Math.min(index, responses.length - 1)]
      index += 1
      if (response === undefined) {
        throw new Error('没有配置假响应')
      }
      return response
    },
  })
  return { cli, requests }
}

describe('Colab CLI 输出解析', () => {
  it('解析余额、费率与活跃分配数', () => {
    expect(parseColabUsage(usageOut)).toEqual({
      balanceCu: 1032.63,
      usageRatePerHr: 13.1,
      activeAssignments: 1,
    })
  })

  it('解析无活跃会话与多条会话行', () => {
    expect(parseColabSessions('[colab] No active sessions found on server.')).toEqual([])
    const sessions = parseColabSessions(
      '[main] https://x.tun/m/abc | Hardware: A100 | Shape: HIGH_RAM | Variant: GPU | Status: IDLE\n' +
        '[?] https://x.tun/m/def | Hardware: L4 | Shape: DEFAULT | Variant: GPU',
    )
    expect(sessions).toEqual([
      {
        name: 'main',
        endpoint: 'https://x.tun/m/abc',
        hardware: 'A100',
        shape: 'HIGH_RAM',
        variant: 'GPU',
        status: 'IDLE',
      },
      {
        name: '?',
        endpoint: 'https://x.tun/m/def',
        hardware: 'L4',
        shape: 'DEFAULT',
        variant: 'GPU',
        status: null,
      },
    ])
  })

  it('parseColabSessions 跳过官方 [colab] 提示行，未知行仍抛错', () => {
    const sessions = parseColabSessions(
      '[colab] Pruned 1 stale local session(s).\n' +
        '[main] https://x.tun/m/abc | Hardware: A100 | Shape: HIGH_RAM | Variant: GPU | Status: IDLE',
    )
    expect(sessions).toEqual([
      {
        name: 'main',
        endpoint: 'https://x.tun/m/abc',
        hardware: 'A100',
        shape: 'HIGH_RAM',
        variant: 'GPU',
        status: 'IDLE',
      },
    ])
    expect(() => parseColabSessions('unexpected garbage line')).toThrow(
      ColabCliUnavailableError,
    )
  })
})

describe('Colab CLI 适配器', () => {
  it('注入代理与 no_proxy 环境变量并携带超时调用官方命令', async () => {
    const { cli, requests } = makeCli([{ exitCode: 0, stdout: usageOut, stderr: '', timedOut: false }])
    const usage = await cli.getUsage()
    expect(usage.balanceCu).toBe(1032.63)

    expect(requests).toHaveLength(1)
    expect(requests[0]).toMatchObject({
      command: '/opt/colab',
      args: ['usage'],
      timeoutMs: 12345,
    })
    expect(requests[0]?.env).toMatchObject({
      PATH: '/usr/bin',
      http_proxy: 'http://127.0.0.1:10808',
      https_proxy: 'http://127.0.0.1:10808',
      no_proxy: 'localhost,127.0.0.1,::1',
      NO_PROXY: 'localhost,127.0.0.1,::1',
    })
  })

  it('sessions 与 stop 调用对应官方子命令', async () => {
    const { cli, requests } = makeCli([
      {
        exitCode: 0,
        stdout: '[main] https://x.tun/m/abc | Hardware: A100 | Shape: HIGH_RAM | Variant: GPU',
        stderr: '',
        timedOut: false,
      },
      { exitCode: 0, stdout: '[colab] Session terminated.', stderr: '', timedOut: false },
    ])
    const sessions = await cli.listSessions()
    expect(sessions[0]?.endpoint).toBe('https://x.tun/m/abc')
    await cli.stopSession('https://x.tun/m/abc')
    expect(requests.map((request) => request.args)).toEqual([
      ['sessions'],
      ['stop', '--session', 'https://x.tun/m/abc'],
    ])
  })

  it('找不到 CLI 或超时抛 COLAB_CLI_UNAVAILABLE', async () => {
    const missing = makeCli([
      { exitCode: null, stdout: '', stderr: '', timedOut: false, errorCode: 'ENOENT' },
    ])
    await expect(missing.cli.getUsage()).rejects.toMatchObject({ code: 'COLAB_CLI_UNAVAILABLE' })

    const timeout = makeCli([{ exitCode: null, stdout: '', stderr: '', timedOut: true }])
    await expect(timeout.cli.getUsage()).rejects.toBeInstanceOf(ColabCliUnavailableError)
  })

  it('认证失败抛 COLAB_LOGIN_REQUIRED，非零退出抛 COLAB_CLI_UNAVAILABLE', async () => {
    const auth = makeCli([
      { exitCode: 1, stdout: '', stderr: 'Warning: failed to fetch compute-unit info: 401', timedOut: false },
    ])
    await expect(auth.cli.getUsage()).rejects.toBeInstanceOf(ColabLoginRequiredError)
    await expect(auth.cli.getUsage()).rejects.toMatchObject({ code: 'COLAB_LOGIN_REQUIRED' })

    const failed = makeCli([
      { exitCode: 1, stdout: '', stderr: 'server error', timedOut: false },
    ])
    await expect(failed.cli.getUsage()).rejects.toMatchObject({ code: 'COLAB_CLI_UNAVAILABLE' })
  })

  it('stop 目标已不存在时幂等成功', async () => {
    const { cli } = makeCli([
      { exitCode: 1, stdout: '', stderr: "[colab] Session 'x' not found.", timedOut: false },
    ])
    await expect(cli.stopSession('x')).resolves.toBeUndefined()
  })

  it('buildColabCliEnv 覆盖已有代理变量', () => {
    const env = buildColabCliEnv('http://127.0.0.1:10808', {
      http_proxy: 'http://old:1',
      HTTPS_PROXY: 'http://old:2',
    })
    expect(env['http_proxy']).toBe('http://127.0.0.1:10808')
    expect(env['HTTPS_PROXY']).toBe('http://127.0.0.1:10808')
    expect(env['no_proxy']).toBe('localhost,127.0.0.1,::1')
  })
})
