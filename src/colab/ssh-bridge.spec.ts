import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

interface BridgeLogEntry {
  readonly event: string
  readonly [key: string]: unknown
}

interface FakeBridgeFixture {
  readonly fakeCliPath: string
  readonly logPath: string
  readonly tempDir: string
}

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true })
    }
  }
})

async function writeFixtureFile(root: string, relativePath: string, content: string): Promise<void> {
  const path = join(root, relativePath)
  await mkdir(join(path, '..'), { recursive: true })
  await writeFile(path, content, 'utf8')
}

async function createFakeBridgeFixture(): Promise<FakeBridgeFixture> {
  const base = join(process.cwd(), '.tmp')
  await mkdir(base, { recursive: true })
  const tempDir = await mkdtemp(join(base, 'colab-bridge-spec-'))
  tempDirs.push(tempDir)

  await writeFixtureFile(tempDir, 'colab_cli/__init__.py', '')
  await writeFixtureFile(
    tempDir,
    'colab_cli/_fake_log.py',
    `import json
import os

def append(entry):
    path = os.environ.get("FAKE_COLAB_LOG")
    if not path:
        raise RuntimeError("FAKE_COLAB_LOG not set")
    with open(path, "a", encoding="utf-8") as handle:
        handle.write(json.dumps(entry) + "\\n")
`,
  )
  await writeFixtureFile(
    tempDir,
    'colab_cli/state.py',
    `from . import _fake_log

class SessionState:
    def __init__(self, **kwargs):
        self.__dict__.update(kwargs)
        _fake_log.append({
            "event": "session",
            "name": kwargs.get("name"),
            "token": kwargs.get("token"),
            "url": kwargs.get("url"),
            "endpoint": kwargs.get("endpoint"),
            "token_expires_at": kwargs.get("token_expires_at"),
        })
`,
  )
  await writeFixtureFile(
    tempDir,
    'colab_cli/common.py',
    `from . import _fake_log

class FakeRuntimeProxyInfo:
    def __init__(self, token, url, expires):
        self.token = token
        self.url = url
        self._expires = expires

    def expires_at(self):
        return self._expires

class FakeAssignment:
    def __init__(self, endpoint, token, url, expires):
        self.endpoint = endpoint
        self.runtime_proxy_info = FakeRuntimeProxyInfo(token, url, expires)

class FakeClient:
    def list_assignments(self):
        _fake_log.append({"event": "list_assignments"})
        return [
            FakeAssignment("https://x.tun/m/old", "old-token", "https://old.tun/m/ws", "2029-01-01T00:00:00+00:00"),
            FakeAssignment("https://x.tun/m/abc", "stale-token", "https://stale.tun/m/ws", "2029-01-01T00:00:00+00:00"),
            FakeAssignment("https://x.tun/m/other", "other-token", "https://other.tun/m/ws", "2029-01-01T00:00:00+00:00"),
            FakeAssignment("https://x.tun/m/abc", "latest-token", "https://latest.tun/m/ws", "2030-02-03T04:05:06+00:00"),
        ]

class FakeState:
    def __init__(self):
        self.client = FakeClient()

state = FakeState()
`,
  )
  await writeFixtureFile(tempDir, 'colab_cli/commands/__init__.py', '')
  await writeFixtureFile(
    tempDir,
    'colab_cli/commands/ssh.py',
    `import os
import sys
from .. import _fake_log

def _select_proxy_session(*args, **kwargs):
    _fake_log.append({"event": "AUTO_CREATE"})
    raise RuntimeError("不得调用自动创建会话分支")

def _auto_create_session(*args, **kwargs):
    _fake_log.append({"event": "AUTO_CREATE"})
    raise RuntimeError("不得调用自动创建会话分支")

def _run_proxy_bridge(session, identity, rm, mode):
    _fake_log.append({
        "event": "bridge",
        "name": session.name,
        "endpoint": session.endpoint,
        "token": session.token,
        "url": session.url,
        "token_expires_at": session.token_expires_at,
        "identity": identity,
        "rm": rm,
        "mode": mode,
        "http_proxy": os.environ.get("http_proxy"),
        "https_proxy": os.environ.get("https_proxy"),
        "HTTP_PROXY": os.environ.get("HTTP_PROXY"),
        "HTTPS_PROXY": os.environ.get("HTTPS_PROXY"),
        "no_proxy": os.environ.get("no_proxy"),
        "NO_PROXY": os.environ.get("NO_PROXY"),
    })
    payload = sys.stdin.buffer.read()
    sys.stdout.buffer.write(b"FAKE_BRIDGED:" + payload)
    sys.stdout.buffer.flush()
    return 0
`,
  )

  const fakeCliPath = join(tempDir, 'fake-colab')
  await writeFile(fakeCliPath, '#!/usr/bin/env python3\n', 'utf8')
  await chmod(fakeCliPath, 0o755)
  return { fakeCliPath, logPath: join(tempDir, 'bridge-log.jsonl'), tempDir }
}

async function readBridgeLog(logPath: string): Promise<BridgeLogEntry[]> {
  if (!existsSync(logPath)) return []
  const raw = await readFile(logPath, 'utf8')
  return raw
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as BridgeLogEntry)
}

async function resolveDistBridgeScript(tempDir: string): Promise<string> {
  const sourcePath = join(process.cwd(), 'src/colab/scripts/colab-ssh-bridge.mjs')
  const distPath = join(process.cwd(), 'dist/colab/scripts/colab-ssh-bridge.mjs')
  if (existsSync(distPath)) {
    const [sourceContent, distContent] = await Promise.all([
      readFile(sourcePath, 'utf8'),
      readFile(distPath, 'utf8'),
    ])
    if (sourceContent === distContent) {
      return distPath
    }
  }
  const mirrorPath = join(tempDir, 'dist-mirror/colab/scripts/colab-ssh-bridge.mjs')
  await mkdir(join(mirrorPath, '..'), { recursive: true })
  await copyFile(sourcePath, mirrorPath)
  return mirrorPath
}

function runBridge(
  scriptPath: string,
  fixture: FakeBridgeFixture,
  endpoint: string,
): ReturnType<typeof spawnSync> & { readonly stdout: string; readonly stderr: string } {
  return spawnSync(
    process.execPath,
    [
      scriptPath,
      '--session',
      endpoint,
      '--cli',
      fixture.fakeCliPath,
      '--proxy',
      'http://127.0.0.1:10808',
    ],
    {
      cwd: fixture.tempDir,
      input: 'hello-bridge',
      encoding: 'utf8',
      timeout: 10_000,
      env: {
        ...process.env,
        PYTHONPATH: fixture.tempDir,
        FAKE_COLAB_LOG: fixture.logPath,
      },
    },
  ) as ReturnType<typeof spawnSync> & { readonly stdout: string; readonly stderr: string }
}

describe('官方 Colab SSH 桥接脚本契约', () => {
  it('构建脚本会把桥接脚本复制到 dist 路径', async () => {
    const pkg = JSON.parse(await readFile(join(process.cwd(), 'package.json'), 'utf8')) as {
      readonly scripts: Record<string, string>
    }
    expect(pkg.scripts['build']).toContain('src/colab/scripts')
    expect(pkg.scripts['build']).toContain('dist/colab/scripts')
  })

  const scriptModes = ['src', 'dist'] as const
  for (const mode of scriptModes) {
    it(`从 ${mode} 启动：按 endpoint 取最新 assignment 的 token 调用官方桥接并透传标准输入输出`, async () => {
      const fixture = await createFakeBridgeFixture()
      const scriptPath =
        mode === 'src'
          ? join(process.cwd(), 'src/colab/scripts/colab-ssh-bridge.mjs')
          : await resolveDistBridgeScript(fixture.tempDir)
      const result = runBridge(scriptPath, fixture, 'https://x.tun/m/abc')
      expect(result.status).toBe(0)
      expect(result.stdout).toBe('FAKE_BRIDGED:hello-bridge')
      expect(result.stderr).toBe('')

      const entries = await readBridgeLog(fixture.logPath)
      expect(entries.map((entry) => entry.event)).toEqual([
        'list_assignments',
        'session',
        'bridge',
      ])
      expect(entries.filter((entry) => entry.event === 'AUTO_CREATE')).toEqual([])
      expect(entries[1]).toMatchObject({
        name: 'deploydeck-colab',
        endpoint: 'https://x.tun/m/abc',
        token: 'latest-token',
        url: 'https://latest.tun/m/ws',
        token_expires_at: '2030-02-03T04:05:06+00:00',
      })
      expect(entries[2]).toMatchObject({
        endpoint: 'https://x.tun/m/abc',
        token: 'latest-token',
        url: 'https://latest.tun/m/ws',
        identity: null,
        rm: false,
        mode: 'proxy',
        http_proxy: 'http://127.0.0.1:10808',
        https_proxy: 'http://127.0.0.1:10808',
        HTTP_PROXY: 'http://127.0.0.1:10808',
        HTTPS_PROXY: 'http://127.0.0.1:10808',
        no_proxy: 'localhost,127.0.0.1,::1',
        NO_PROXY: 'localhost,127.0.0.1,::1',
      })
    })

    it(`从 ${mode} 启动：endpoint 不存在时立即失败且不调用桥接或自动创建`, async () => {
      const fixture = await createFakeBridgeFixture()
      const scriptPath =
        mode === 'src'
          ? join(process.cwd(), 'src/colab/scripts/colab-ssh-bridge.mjs')
          : await resolveDistBridgeScript(fixture.tempDir)
      const result = runBridge(scriptPath, fixture, 'https://x.tun/m/missing')
      expect(result.status).toBe(1)
      expect(result.stdout).toBe('')
      expect(result.stderr).toContain('no active assignment for endpoint')
      const entries = await readBridgeLog(fixture.logPath)
      expect(entries.map((entry) => entry.event)).toEqual(['list_assignments'])
    })
  }
})
