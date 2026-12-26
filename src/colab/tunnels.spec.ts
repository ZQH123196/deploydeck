import { spawn, type ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { createServer as createHttpServer, request as createHttpRequest } from 'node:http'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ColabConfig } from '../config/paths.js'
import { ConfigError, ColabTunnelError } from '../errors.js'
import type { ColabFileOpenInput, ColabFilesClient } from './files-proxy.js'
import {
  buildColabProxyCommand,
  buildColabTunnelSshArgs,
  COLAB_PROBE_COMMAND,
  COLAB_PROBE_MARKER,
  createColabTunnelManager,
  createDefaultColabSshRunner,
  parseColabProbeOutput,
  type ColabPortForwardProcess,
  type ColabPortForwardStartRequest,
  type ColabProbeCommandRequest,
  type ColabProbeCommandResult,
  type ColabSshRunner,
} from './tunnels.js'

const tempParents: string[] = []

afterEach(async () => {
  const { rm } = await import('node:fs/promises')
  while (tempParents.length > 0) {
    const parent = tempParents.pop()
    if (parent !== undefined) {
      await rm(parent, { recursive: true, force: true })
    }
  }
})

async function tempStateDir(): Promise<string> {
  const base = join(process.cwd(), '.tmp')
  await mkdir(base, { recursive: true })
  const parent = await mkdtemp(join(base, 'colab-tunnel-spec-'))
  tempParents.push(parent)
  return parent
}

function configWith(stateDir: string): ColabConfig {
  return {
    cdpPort: 9358,
    chromeProfileDir: 'C:\\colab-profile',
    proxyUrl: 'http://127.0.0.1:10808',
    cliBin: '/opt/colab',
    colabUrl: 'https://colab.research.google.com/',
    stateDir: join(stateDir, 'colab'),
    tunnelStateDir: join(stateDir, 'colab', 'tunnels'),
    cliTimeoutMs: 30_000,
  }
}

interface FakeRunnerHarness {
  readonly runner: ColabSshRunner
  readonly starts: ColabPortForwardStartRequest[]
  readonly probeRequests: ColabProbeCommandRequest[]
  readonly processState: {
    stopCalls: number
    waitResolvers: Array<() => void>
    onStop?: () => void
  }
  probeResult: ColabProbeCommandResult
}

function createFakeRunner(): FakeRunnerHarness {
  const starts: ColabPortForwardStartRequest[] = []
  const probeRequests: ColabProbeCommandRequest[] = []
  const processState: FakeRunnerHarness['processState'] = {
    stopCalls: 0,
    waitResolvers: [],
  }
  const harness: FakeRunnerHarness = {
    starts,
    probeRequests,
    processState,
    probeResult: {
      exitCode: 0,
      stdout: `NVIDIA A100-SXM4-80GB, 81920\n${COLAB_PROBE_MARKER}\nFilesystem 1B-blocks Used Available Use% Mounted on\noverlay 100000 40000 60000 40% /content\n`,
      stderr: '',
      timedOut: false,
      durationMs: 12,
    },
    runner: {
      startPortForward: async (request) => {
        starts.push(request)
        const handle: ColabPortForwardProcess = {
          wait: async () =>
            await new Promise<void>((resolve) => {
              processState.waitResolvers.push(resolve)
            }),
          stop: async () => {
            processState.stopCalls += 1
            processState.onStop?.()
          },
        }
        return handle
      },
      runProbe: async (request) => {
        probeRequests.push(request)
        return harness.probeResult
      },
    },
  }
  return harness
}

async function allocateFreePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen({ host: '127.0.0.1', port: 0 }, () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      server.close(() => {
        if (!Number.isInteger(port) || port <= 0) {
          reject(new Error('无法分配测试回环端口'))
          return
        }
        resolve(port)
      })
    })
  })
}

async function waitFor<T>(
  probe: () => Promise<T | undefined> | T | undefined,
  label: string,
): Promise<T> {
  for (let index = 0; index < 500; index += 1) {
    const value = await probe()
    if (value !== undefined) return value
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
  throw new Error(`等待状态超时：${label}`)
}

describe('Colab SSH 参数与探活解析', () => {
  it('ControlMaster 参数落受管 socket，带 ServerAlive 与仅回环转发', () => {
    const args = buildColabTunnelSshArgs({
      controlSocketPath: '/home/repo/.local/state/deploydeck/colab/tunnels/t1.sock',
      proxyCommand: '/usr/bin/node bridge.mjs --session s --cli colab --proxy http://127.0.0.1:10808',
      forwards: [
        { listenPort: 16006, remotePort: 6006 },
        { listenPort: 16008, remotePort: 6008 },
      ],
    })
    expect(args).toContain('ControlPath=/home/repo/.local/state/deploydeck/colab/tunnels/t1.sock')
    expect(args).toContain('ServerAliveInterval=30')
    expect(args).toContain('ServerAliveCountMax=3')
    expect(args).toContain('127.0.0.1:16006:127.0.0.1:6006')
    expect(args).toContain('127.0.0.1:16008:127.0.0.1:6008')
    expect(args.some((arg) => arg.startsWith('ProxyCommand='))).toBe(true)
    expect(args[args.length - 1]).toBe('root@colab-runtime')
  })

  it('ProxyCommand 仅调用托管官方桥接脚本并携带 session/cli/proxy', () => {
    const command = buildColabProxyCommand({
      session: 'https://x.tun/m/abc',
      cliBin: '/home/zqh/.local/bin/colab',
      proxyUrl: 'http://127.0.0.1:10808',
      bridgeScriptPath: '/dist/colab/scripts/colab-ssh-bridge.mjs',
      nodePath: '/usr/bin/node',
    })
    expect(command).toContain('/dist/colab/scripts/colab-ssh-bridge.mjs')
    expect(command).toContain('--session')
    expect(command).toContain('https://x.tun/m/abc')
    expect(command).toContain('--cli')
    expect(command).toContain('/home/zqh/.local/bin/colab')
    expect(command).toContain('--proxy')
    expect(command).toContain('http://127.0.0.1:10808')
    expect(existsSync(join(process.cwd(), 'src/colab/scripts/colab-ssh-bridge.mjs'))).toBe(true)
    expect(command).not.toContain('ngrok')
    expect(command).not.toContain('cloudflared')
  })

  it('解析 GPU 型号/显存与 /content 剩余磁盘；无 GPU 时保留磁盘读数', () => {
    const parsed = parseColabProbeOutput(
      `NVIDIA A100-SXM4-80GB, 81920\n${COLAB_PROBE_MARKER}\n` +
        'Filesystem 1B-blocks Used Available Use% Mounted on\n' +
        'overlay 107374182400 40737418240 66636864160 38% /content\n',
    )
    expect(parsed).toEqual({
      gpuModel: 'NVIDIA A100-SXM4-80GB',
      vramMiB: 81920,
      contentFreeBytes: 66636864160,
    })
    const cpu = parseColabProbeOutput(
      `nvidia-smi: command not found\n${COLAB_PROBE_MARKER}\n` +
        'Filesystem 1B-blocks Used Available Use% Mounted on\n' +
        'overlay 1000 100 900 10% /content\n',
    )
    expect(cpu).toEqual({ gpuModel: null, vramMiB: null, contentFreeBytes: 900 })
    expect(() => parseColabProbeOutput('broken output')).toThrow(ColabTunnelError)
  })
})

describe('Colab 隧道与探活管理器', () => {
  it('开启排队代理并落受管 socket；停止后清理进程、代理与控制 socket', async () => {
    const stateDir = await tempStateDir()
    const queueLocalPort = await allocateFreePort()
    const directLocalPort = await allocateFreePort()
    const fake = createFakeRunner()
    const manager = createColabTunnelManager({
      config: configWith(stateDir),
      runner: fake.runner,
      tunnelIdGenerator: () => 'tunnel-test-1',
    })
    const view = await manager.startTunnel({
      session: 'https://x.tun/m/abc',
      forwards: [
        { remotePort: 6006, localPort: queueLocalPort, queueHttp: true },
        { remotePort: 6008, localPort: directLocalPort },
      ],
      maxHttpConcurrency: 3,
    })
    expect(view.state).toBe('open')
    expect(view.controlSocketPath).toBe(
      join(configWith(stateDir).tunnelStateDir, 'tunnel-test-1.sock'),
    )
    expect(view.controlSocketPath.startsWith('/tmp/')).toBe(false)
    expect(fake.starts).toHaveLength(1)
    expect(fake.starts[0]?.controlSocketPath).toBe(view.controlSocketPath)
    expect(fake.starts[0]?.forwards[1]).toEqual({
      listenPort: directLocalPort,
      remotePort: 6008,
    })
    const internalPort = fake.starts[0]?.forwards[0]?.listenPort
    expect(internalPort).not.toBe(queueLocalPort)
    expect(view.forwards[0]).toMatchObject({
      remotePort: 6006,
      localPort: queueLocalPort,
      queueHttp: true,
      internalPort,
    })
    expect(view.forwards[0]?.stats).not.toBeNull()
    expect(view.forwards[0]?.stats?.activeHttp).toBe(0)
    expect(view.forwards[1]).toMatchObject({
      remotePort: 6008,
      localPort: directLocalPort,
      queueHttp: false,
      internalPort: null,
      stats: null,
    })
    expect(manager.listTunnels().map((item) => item.tunnelId)).toEqual(['tunnel-test-1'])

    await writeFile(view.controlSocketPath, 'socket-placeholder', 'utf8')
    let socketExistsDuringProcessStop = false
    fake.processState.onStop = () => {
      socketExistsDuringProcessStop = existsSync(view.controlSocketPath)
    }
    const stopped = await manager.stopTunnel('tunnel-test-1')
    expect(stopped).toMatchObject({ state: 'closed', closeReason: 'requested', error: null })
    expect(fake.processState.stopCalls).toBe(1)
    expect(socketExistsDuringProcessStop).toBe(true)
    expect(existsSync(view.controlSocketPath)).toBe(false)
    expect(await manager.stopTunnel('missing')).toBeNull()
    await manager.close()
  })

  it('服务退出时停止全部打开隧道与代理', async () => {
    const stateDir = await tempStateDir()
    const queueLocalPort = await allocateFreePort()
    const fake = createFakeRunner()
    const manager = createColabTunnelManager({
      config: configWith(stateDir),
      runner: fake.runner,
      tunnelIdGenerator: () => 'tunnel-close',
    })
    await manager.startTunnel({
      session: 's1',
      forwards: [{ remotePort: 6006, localPort: queueLocalPort, queueHttp: true }],
    })
    await manager.close()
    expect(fake.processState.stopCalls).toBe(1)
    expect(manager.listTunnels()[0]).toMatchObject({
      state: 'closed',
      closeReason: 'service_shutdown',
    })
    // 代理端口已释放。
    const probe = createServer()
    await new Promise<void>((resolve, reject) => {
      probe.once('error', reject)
      probe.listen(queueLocalPort, '127.0.0.1', () => resolve())
    })
    await new Promise<void>((resolve) => probe.close(() => resolve()))
  })

  it('拒绝把受管状态目录或控制 socket 放进系统 /tmp', () => {
    expect(() =>
      createColabTunnelManager({
        config: { ...configWith('/tmp'), tunnelStateDir: '/tmp/colab-tunnels' },
        runner: createFakeRunner().runner,
      }),
    ).toThrow(ConfigError)
  })

  it('探活返回 GPU 型号/显存与 /content 空闲字节；失败抛 COLAB_TUNNEL_ERROR', async () => {
    const stateDir = await tempStateDir()
    const fake = createFakeRunner()
    const manager = createColabTunnelManager({
      config: configWith(stateDir),
      runner: fake.runner,
    })
    const result = await manager.probe({ session: 'https://x.tun/m/abc' })
    expect(result).toMatchObject({
      session: 'https://x.tun/m/abc',
      reachable: true,
      gpuModel: 'NVIDIA A100-SXM4-80GB',
      vramMiB: 81920,
      contentFreeBytes: 60000,
    })
    expect(fake.probeRequests[0]).toMatchObject({
      session: 'https://x.tun/m/abc',
      command: COLAB_PROBE_COMMAND,
      proxyUrl: 'http://127.0.0.1:10808',
      cliBin: '/opt/colab',
    })

    fake.probeResult = {
      exitCode: 255,
      stdout: '',
      stderr: 'Connection refused',
      timedOut: false,
      durationMs: 5,
    }
    await expect(manager.probe({ session: 's' })).rejects.toMatchObject({
      code: 'COLAB_TUNNEL_ERROR',
    })
    fake.probeResult = { ...fake.probeResult, exitCode: null, timedOut: true }
    await expect(manager.probe({ session: 's' })).rejects.toMatchObject({
      code: 'COLAB_TUNNEL_ERROR',
    })
  })
  it('隧道异常退出只对外暴露已知错误码，不泄露系统码', async () => {
    const stateDir = await tempStateDir()
    const localPort = await allocateFreePort()
    let rejectWait: ((error: unknown) => void) | undefined
    const manager = createColabTunnelManager({
      config: configWith(stateDir),
      tunnelIdGenerator: () => 'tunnel-fail',
      runner: {
        startPortForward: async () => ({
          wait: async () =>
            await new Promise<void>((_resolve, reject) => {
              rejectWait = reject
            }),
          stop: async () => undefined,
        }),
        runProbe: async () => {
          throw new Error('本用例不探活')
        },
      },
    })
    await manager.startTunnel({
      session: 's',
      forwards: [{ remotePort: 6006, localPort, queueHttp: true }],
    })
    await waitFor(() => (rejectWait === undefined ? undefined : true), '等待退出回调')
    rejectWait?.(
      Object.assign(new Error('connect failed with ECONNREFUSED'), {
        code: 'ECONNREFUSED',
      }),
    )
    const failed = await waitFor(() => {
      const view = manager.listTunnels()[0]
      return view !== undefined && view.state === 'failed' ? view : undefined
    }, '隧道失败终态')
    expect(failed.error).toMatchObject({ code: 'COLAB_TUNNEL_ERROR' })
    await manager.close()
  })

  it('探活超时先 SIGTERM，短延时后升级 SIGKILL 并保证 promise settle', async () => {
    const signals: string[] = []
    const fakeChild = new EventEmitter() as ChildProcess
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    Object.assign(fakeChild, {
      stdout,
      stderr,
      killed: false,
      kill: (signal: string) => {
        signals.push(signal)
        return true
      },
    })
    const runner = createDefaultColabSshRunner({
      spawnProcess: (() => fakeChild) as unknown as typeof spawn,
      probeKillGraceMs: 5,
    })
    const result = await runner.runProbe({
      session: 'https://x.tun/m/abc',
      command: 'true',
      proxyUrl: 'http://127.0.0.1:10808',
      cliBin: '/opt/colab',
      timeoutMs: 5,
    })
    expect(result.timedOut).toBe(true)
    expect(result.exitCode).toBeNull()
    expect(signals).toEqual(['SIGTERM', 'SIGKILL'])
    expect(result.stderr).toContain('probe_sigkill_timeout')
  })

})


describe('Colab A1 directFilesRoutes 隧道透明分流', () => {
  it('配置 directFilesRoutes 时自动挂载本地代理；命中 GET 走 A1，其余请求走 SSH 隧道且 stats 准确', async () => {
    const stateDir = await tempStateDir()
    const localPort = await allocateFreePort()
    const remoteRequests: Array<{ readonly method: string; readonly url: string }> = []
    let waitResolve: (() => void) | undefined
    let remoteServerClosed = false
    const runner: ColabSshRunner = {
      startPortForward: async (request) => {
        const forward = request.forwards[0]
        if (forward === undefined) throw new Error('缺少转发')
        const server = createHttpServer((req, res) => {
          const method = req.method ?? 'GET'
          const url = req.url ?? '/'
          remoteRequests.push({ method, url })
          if (method === 'POST') {
            res.writeHead(200, { 'content-length': '11' })
            res.end('tunnel-post')
            return
          }
          res.writeHead(200, { 'content-length': '2' })
          res.end('ok')
        })
        await new Promise<void>((resolve, reject) => {
          server.once('error', reject)
          server.listen(forward.listenPort, '127.0.0.1', () => resolve())
        })
        return {
          wait: async () =>
            await new Promise<void>((resolve) => {
              waitResolve = resolve
            }),
          stop: async () => {
            waitResolve?.()
            server.closeAllConnections()
            await new Promise<void>((resolve) => server.close(() => resolve()))
            remoteServerClosed = true
          },
        }
      },
      runProbe: async () => {
        throw new Error('本用例不探活')
      },
    }
    const openCalls: ColabFileOpenInput[] = []
    const filesClose = vi.fn(async () => undefined)
    const filesClient: ColabFilesClient = {
      openFile: async (input) => {
        openCalls.push(input)
        const payload = Buffer.from('a1-body')
        return {
          statusCode: 200,
          headers: {
            'content-type': 'application/octet-stream',
            'content-length': String(payload.length),
          },
          body: Readable.from([payload]),
          destroy: () => undefined,
        }
      },
      close: filesClose,
    }
    const manager = createColabTunnelManager({
      config: configWith(stateDir),
      runner,
      filesClient,
      tunnelIdGenerator: () => 'tunnel-direct',
    })
    const view = await manager.startTunnel({
      session: 'https://x.tun/m/abc',
      forwards: [
        {
          remotePort: 6006,
          localPort,
          queueHttp: false,
          directFilesRoutes: [
            {
              urlPrefix: '/download/',
              remoteBaseDir: '/content/asyncProxyServer/artifacts',
              maxConcurrency: 2,
            },
          ],
        },
      ],
    })
    expect(view.forwards[0]).toMatchObject({
      remotePort: 6006,
      localPort,
      queueHttp: true,
      directFilesRoutes: [
        {
          urlPrefix: '/download/',
          remoteBaseDir: '/content/asyncProxyServer/artifacts',
          maxConcurrency: 2,
        },
      ],
    })
    expect(view.forwards[0]?.internalPort).not.toBeNull()
    expect(view.forwards[0]?.internalPort).not.toBe(localPort)
    expect(view.forwards[0]?.stats).toMatchObject({
      directFilesActive: 0,
      directFilesQueued: 0,
      directFilesTotal: 0,
      directFilesBytes: 0,
      directFilesErrors: 0,
    })

    const base = `http://127.0.0.1:${String(localPort)}`
    const direct = await fetch(`${base}/download/task_1.opus`)
    expect(direct.status).toBe(200)
    expect(await direct.text()).toBe('a1-body')
    expect(openCalls).toEqual([
      {
        session: 'https://x.tun/m/abc',
        remotePath: '/content/asyncProxyServer/artifacts/task_1.opus',
        method: 'GET',
        headers: {},
        signal: expect.any(AbortSignal),
      },
    ])
    expect(remoteRequests).toEqual([])

    const post = await fetch(`${base}/download/task_1.opus`, { method: 'POST' })
    expect(post.status).toBe(200)
    expect(await post.text()).toBe('tunnel-post')
    const health = await fetch(`${base}/health`)
    expect(health.status).toBe(200)
    expect(await health.text()).toBe('ok')
    expect(remoteRequests).toEqual([
      { method: 'POST', url: '/download/task_1.opus' },
      { method: 'GET', url: '/health' },
    ])

    const traversal = await new Promise<{ readonly status: number; readonly body: string }>(
      (resolve, reject) => {
        const request = spawnRawHttpGet(localPort, '/download/%2e%2e/secret.opus', (status, body) =>
          resolve({ status, body }),
        )
        request.once('error', reject)
      },
    )
    expect(traversal.status).toBe(400)
    expect(JSON.parse(traversal.body)).toMatchObject({ error: { code: 'INVALID_INPUT' } })
    expect(remoteRequests).toHaveLength(2)
    expect(openCalls).toHaveLength(1)

    const listed = manager.listTunnels()[0]
    expect(listed?.forwards[0]?.stats).toMatchObject({
      totalHttp: 2,
      directFilesActive: 0,
      directFilesQueued: 0,
      directFilesTotal: 2,
      directFilesBytes: Buffer.byteLength('a1-body'),
      directFilesErrors: 1,
    })

    const stopped = await manager.stopTunnel('tunnel-direct')
    expect(stopped?.state).toBe('closed')
    expect(remoteServerClosed).toBe(true)
    expect(filesClose).not.toHaveBeenCalled()
    await manager.close()
  })

  it('非法 directFilesRoutes 在启动期拒绝且不启动 SSH 转发', async () => {
    const stateDir = await tempStateDir()
    const fake = createFakeRunner()
    const manager = createColabTunnelManager({
      config: configWith(stateDir),
      runner: fake.runner,
      filesClient: {
        openFile: async () => {
          throw new Error('本用例不下载')
        },
        close: async () => undefined,
      },
    })
    const localPort = await allocateFreePort()
    const badRoutes = [
      { urlPrefix: 'download/', remoteBaseDir: '/content/artifacts' },
      { urlPrefix: '/download/../x', remoteBaseDir: '/content/artifacts' },
      { urlPrefix: '/download/', remoteBaseDir: '/etc/artifacts' },
      { urlPrefix: '/download/', remoteBaseDir: '/content/../artifacts' },
      { urlPrefix: '/download/', remoteBaseDir: '/content/artifacts', maxConcurrency: 17 },
    ]
    for (const route of badRoutes) {
      await expect(
        manager.startTunnel({
          session: 's',
          forwards: [{ remotePort: 6006, localPort, directFilesRoutes: [route] }],
        }),
      ).rejects.toThrow(ConfigError)
    }
    expect(fake.starts).toHaveLength(0)
    await manager.close()
  })

  it('停隧道时中止执行中的 A1 文件流并回收并发状态', async () => {
    const stateDir = await tempStateDir()
    const localPort = await allocateFreePort()
    const streams: PassThrough[] = []
    let waitResolve: (() => void) | undefined
    const runner: ColabSshRunner = {
      startPortForward: async (request) => {
        const forward = request.forwards[0]
        if (forward === undefined) throw new Error('缺少转发')
        const server = createHttpServer((_req, res) => {
          res.writeHead(200, { 'content-length': '2' })
          res.end('ok')
        })
        await new Promise<void>((resolve) => server.listen(forward.listenPort, '127.0.0.1', () => resolve()))
        return {
          wait: async () => await new Promise<void>((resolve) => { waitResolve = resolve }),
          stop: async () => {
            waitResolve?.()
            server.closeAllConnections()
            await new Promise<void>((resolve) => server.close(() => resolve()))
          },
        }
      },
      runProbe: async () => {
        throw new Error('本用例不探活')
      },
    }
    let destroyed = false
    const filesClient: ColabFilesClient = {
      openFile: async () => {
        const stream = new PassThrough()
        streams.push(stream)
        return {
          statusCode: 200,
          headers: { 'content-type': 'application/octet-stream' },
          body: stream,
          destroy: () => {
            destroyed = true
            stream.destroy()
          },
        }
      },
      close: async () => undefined,
    }
    const manager = createColabTunnelManager({
      config: configWith(stateDir),
      runner,
      filesClient,
      tunnelIdGenerator: () => 'tunnel-abort',
    })
    await manager.startTunnel({
      session: 's',
      forwards: [
        {
          remotePort: 6006,
          localPort,
          directFilesRoutes: [{ urlPrefix: '/download/', remoteBaseDir: '/content/artifacts' }],
        },
      ],
    })
    const pending = fetch(`http://127.0.0.1:${String(localPort)}/download/slow.opus`).then(async (res) => ({
      status: res.status,
      text: await res.text(),
    }))
    await waitFor(
      () => (manager.listTunnels()[0]?.forwards[0]?.stats?.directFilesActive === 1 ? true : undefined),
      'A1 文件流进入执行',
    )
    await manager.stopTunnel('tunnel-abort')
    await expect(pending).rejects.toThrow()
    await waitFor(
      () => (destroyed && manager.listTunnels()[0]?.forwards[0]?.stats?.directFilesActive === 0 ? true : undefined),
      '停隧道后活动请求归零',
    )
    expect(streams[0]?.destroyed).toBe(true)
    expect(manager.listTunnels()[0]?.forwards[0]?.stats).toMatchObject({
      directFilesActive: 0,
      directFilesQueued: 0,
    })
    await manager.close()
  })
})

function spawnRawHttpGet(
  port: number,
  path: string,
  onDone: (status: number, body: string) => void,
): import('node:http').ClientRequest {
  const request = createHttpRequest(
    { host: '127.0.0.1', port, method: 'GET', path },
    (response) => {
      let body = ''
      response.on('data', (chunk: Buffer) => {
        body += chunk.toString('utf8')
      })
      response.on('end', () => onDone(response.statusCode ?? 0, body))
    },
  )
  request.end()
  return request
}
