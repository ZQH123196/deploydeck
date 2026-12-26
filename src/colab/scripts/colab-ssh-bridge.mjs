#!/usr/bin/env node
/**
 * Google Colab 官方 /colab/ssh 通道桥接脚本。
 *
 * 只通过本机安装的官方 google-colab-cli 的 Python 模块解析 endpoint 对应的活跃
 * assignment（含最新 runtime proxy token），再调用官方 ssh 桥接实现。
 * 禁止把 endpoint 交给 `colab ssh --proxy-mode -s`：该分支在本地无同名会话时
 * 会自动创建新 runtime，可能额外消耗 CU；这里不进入该分支，也不启动第三方隧道。
 */
import { spawn } from 'node:child_process'
import { accessSync, constants, readFileSync, realpathSync } from 'node:fs'
import { basename, isAbsolute, join } from 'node:path'

const PYTHON_BRIDGE = `
import sys
from colab_cli.common import state
from colab_cli.commands import ssh as ssh_cmd
from colab_cli.state import SessionState

def main():
    endpoint = sys.argv[1]
    try:
        assignments = state.client.list_assignments()
        by_endpoint = {item.endpoint: item for item in assignments}
        match = by_endpoint.get(endpoint)
        if match is None:
            sys.stderr.write(
                "[deploydeck-colab-bridge] no active assignment for endpoint: "
                + endpoint
                + "\\n"
            )
            return 1
        info = match.runtime_proxy_info
        session = SessionState(
            name="deploydeck-colab",
            token=info.token,
            url=info.url,
            endpoint=match.endpoint,
            token_expires_at=info.expires_at(),
        )
        return ssh_cmd._run_proxy_bridge(session, None, False, "proxy")
    except SystemExit as exc:
        code = exc.code
        return code if isinstance(code, int) else 1
    except Exception as exc:
        sys.stderr.write(
            "[deploydeck-colab-bridge] failed to resolve or bridge official Colab session ("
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
    process.stderr.write(`[deploydeck-colab-bridge] ${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(2)
  }
  const env = processEnv()
  const endpoint = args.session ?? env['COLAB_BRIDGE_SESSION'] ?? ''
  const cliBin = args.cli ?? env['DEPLOYDECK_COLAB_CLI_BIN'] ?? 'colab'
  const proxyUrl =
    args.proxy ?? env['DEPLOYDECK_COLAB_PROXY_URL'] ?? 'http://127.0.0.1:10808'
  if (endpoint.trim().length === 0) {
    process.stderr.write('[deploydeck-colab-bridge] 缺少 --session 或 COLAB_BRIDGE_SESSION\n')
    process.exit(2)
  }
  const python = resolvePythonExecutable(cliBin, env)
  const child = spawn(python, ['-c', PYTHON_BRIDGE, endpoint], {
    env: {
      ...env,
      http_proxy: proxyUrl,
      https_proxy: proxyUrl,
      HTTP_PROXY: proxyUrl,
      HTTPS_PROXY: proxyUrl,
      no_proxy: 'localhost,127.0.0.1,::1',
      NO_PROXY: 'localhost,127.0.0.1,::1',
    },
    stdio: 'inherit',
  })
  const forwardSignal = (signal) => {
    if (!child.killed) {
      child.kill(signal)
    }
  }
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, () => forwardSignal(signal))
  }
  child.once('error', (error) => {
    process.stderr.write(`[deploydeck-colab-bridge] 无法启动官方 Colab Python 桥接：${error.message}\n`)
    process.exit(127)
  })
  child.once('close', (code, signal) => {
    if (signal !== null) {
      process.exit(0)
      return
    }
    process.exit(code ?? 1)
  })
}

main()
