#!/usr/bin/env node
/**
 * Google Colab 官方 Runtime Proxy 凭据解析脚本（Item 145）。
 *
 * 只通过本机安装的官方 google-colab-cli 的 Python 模块读取
 * `state.client.list_assignments()`，按 endpoint 取最新 assignment 的
 * `runtime_proxy_info.url` 与 `token`，以 JSON 写到标准输出。
 * 绝不调用会触发建机的 `colab ssh -s` 分支；stdout 只交给父进程解析，
 * 不写磁盘、不打印日志，错误只输出错误类型与 endpoint，不含 token。
 */
import { spawn } from 'node:child_process'
import { accessSync, constants, readFileSync, realpathSync } from 'node:fs'
import { basename, isAbsolute, join } from 'node:path'

const PYTHON_RESOLVER = `
import json
import sys
from colab_cli.common import state

def main():
    endpoint = sys.argv[1]
    try:
        assignments = state.client.list_assignments()
        match = None
        for item in assignments:
            if item.endpoint == endpoint:
                match = item
        if match is None:
            sys.stderr.write(
                "[deploydeck-colab-files] no active assignment for endpoint: "
                + endpoint
                + "\\n"
            )
            return 3
        info = match.runtime_proxy_info
        expires_at = None
        try:
            exp = info.expires_at()
            if exp is not None:
                expires_at = str(exp)
        except Exception:
            expires_at = None
        payload = {"url": info.url, "token": info.token}
        if expires_at is not None:
            payload["expiresAt"] = expires_at
        sys.stdout.write(json.dumps(payload))
        sys.stdout.flush()
        return 0
    except Exception as exc:
        sys.stderr.write(
            "[deploydeck-colab-files] failed to resolve official Colab assignment ("
            + type(exc).__name__
            + ")\\n"
        )
        return 1

if __name__ == "__main__":
    raise SystemExit(main())
`

function parseArgs(argv) {
  const values = {}
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === '--session' || token === '--cli' || token === '--proxy') {
      const next = argv[index + 1]
      if (typeof next !== 'string' || next.length === 0) {
        throw new Error(`${token} 需要非空取值`)
      }
      values[token.slice(2)] = next
      index += 1
    } else {
      throw new Error(`未知参数：${token}`)
    }
  }
  return values
}

function processEnv() {
  const env = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === 'string') {
      env[key] = value
    }
  }
  return env
}

function isExecutableFile(path) {
  try {
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

function resolveCliPath(cliBin, env) {
  if (cliBin.includes('/') || isAbsolute(cliBin)) {
    return cliBin
  }
  for (const directory of (env['PATH'] ?? '').split(':')) {
    if (directory.length === 0) continue
    const candidate = join(directory, cliBin)
    if (isExecutableFile(candidate)) {
      return candidate
    }
  }
  return cliBin
}

function parseShebangCommand(firstLine) {
  if (!firstLine.startsWith('#!')) {
    return null
  }
  const tokens = firstLine.slice(2).trim().split(/\s+/).filter(Boolean)
  if (tokens.length === 0) {
    return null
  }
  let command = tokens[0]
  if (basename(command) === 'env') {
    const rest = tokens.slice(1)
    const candidate = rest.find(
      (token) => !token.startsWith('-') && !token.includes('='),
    )
    command = candidate ?? 'python3'
  }
  return command
}

function resolvePythonExecutable(cliBin, env) {
  const resolvedCli = resolveCliPath(cliBin, env)
  try {
    const real = realpathSync(resolvedCli)
    const firstLine = readFileSync(real, 'utf8').split(/\r?\n/, 1)[0] ?? ''
    const command = parseShebangCommand(firstLine)
    if (command !== null) {
      return command
    }
  } catch {
    // CLI 路径不可读时退回 PATH 中的 python3。
  }
  return 'python3'
}

function main() {
  let args
  try {
    args = parseArgs(process.argv.slice(2))
  } catch (error) {
    process.stderr.write(
      `[deploydeck-colab-files] ${error instanceof Error ? error.message : String(error)}\n`,
    )
    process.exit(2)
  }
  const env = processEnv()
  const endpoint = args.session ?? env['COLAB_BRIDGE_SESSION'] ?? ''
  const cliBin = args.cli ?? env['DEPLOYDECK_COLAB_CLI_BIN'] ?? 'colab'
  const proxyUrl =
    args.proxy ?? env['DEPLOYDECK_COLAB_PROXY_URL'] ?? 'http://127.0.0.1:10808'
  if (endpoint.trim().length === 0) {
    process.stderr.write('[deploydeck-colab-files] 缺少 --session\n')
    process.exit(2)
  }
  const python = resolvePythonExecutable(cliBin, env)
  const child = spawn(python, ['-c', PYTHON_RESOLVER, endpoint], {
    env: {
      ...env,
      http_proxy: proxyUrl,
      https_proxy: proxyUrl,
      HTTP_PROXY: proxyUrl,
      HTTPS_PROXY: proxyUrl,
      no_proxy: 'localhost,127.0.0.1,::1',
      NO_PROXY: 'localhost,127.0.0.1,::1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let childClosed = false
  child.once('exit', () => {
    childClosed = true
  })
  const forwardSignal = (signal) => {
    if (!childClosed) {
      child.kill(signal)
    }
  }
  let signalKillTimer
  let receivedSignal = null
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, () => {
      receivedSignal = signal
      forwardSignal(signal)
      if (signalKillTimer === undefined) {
        signalKillTimer = setTimeout(() => {
          if (!childClosed) {
            child.kill('SIGKILL')
          }
        }, 300)
        signalKillTimer.unref()
      }
    })
  }
  child.stdout.pipe(process.stdout)
  child.stderr.pipe(process.stderr)
  child.once('error', (error) => {
    process.stderr.write(
      `[deploydeck-colab-files] 无法启动官方 Colab Python 解析：${error.message}\n`,
    )
    process.exit(127)
  })
  child.once('close', (code, signal) => {
    childClosed = true
    if (signalKillTimer !== undefined) {
      clearTimeout(signalKillTimer)
    }
    if (signal !== null || receivedSignal !== null) {
      process.exit(1)
      return
    }
    process.exit(code ?? 1)
  })
}

main()
