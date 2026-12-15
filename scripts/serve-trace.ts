/**
 * 本地 Trace Viewer 静态服务（手动工具，不进自动测试、不打包）。
 *
 *   ./node_modules/.bin/tsx scripts/serve-trace.ts <trace.zip> [--port <port>]
 *
 * 判据（ADR-0010，2026-12-16）：只监听 127.0.0.1 并打印访问 URL，由人自己决定用哪个浏览器打开。
 * 本脚本与所启动的服务不调用任何系统 opener、不启动子进程、不创建浏览器或可见窗口。
 * Ctrl-C 结束。
 */
import { parseArgs } from 'node:util'
import { ConfigError } from '../src/errors.js'
import { startTraceViewerServer } from '../src/console/trace-viewer.js'

async function main(): Promise<void> {
  const parsed = parseArgs({
    allowPositionals: true,
    options: {
      port: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  })
  if (parsed.values.help === true) {
    process.stdout.write(
      '用法：./node_modules/.bin/tsx scripts/serve-trace.ts <trace.zip> [--port <port>]\n' +
        '只启动本地只读服务并打印 URL，不打开浏览器或窗口。\n',
    )
    return
  }
  const tracePath = parsed.positionals[0]
  if (tracePath === undefined || tracePath.length === 0) {
    throw new ConfigError(
      '缺少 trace 文件路径。用法：./node_modules/.bin/tsx scripts/serve-trace.ts <trace.zip> [--port <port>]',
    )
  }
  let port: number | undefined
  if (parsed.values.port !== undefined) {
    if (!/^\d+$/.test(parsed.values.port)) {
      throw new ConfigError(`--port 必须是 0-65535 的整数，当前值：${parsed.values.port}`)
    }
    port = Number(parsed.values.port)
    if (port > 65535) {
      throw new ConfigError(`--port 必须是 0-65535 的整数，当前值：${parsed.values.port}`)
    }
  }
  const server = await startTraceViewerServer({
    traceFile: tracePath,
    ...(port === undefined ? {} : { port }),
  })
  process.stdout.write(
    '\nTrace Viewer 本地服务已启动（仅监听 127.0.0.1，不自动打开浏览器或窗口）。\n' +
      `请在你自己的浏览器中打开：\n  ${server.url}\n` +
      '按 Ctrl-C 结束。\n\n',
  )
  let closing = false
  const shutdown = (): void => {
    if (closing) {
      return
    }
    closing = true
    void server
      .close()
      .catch(() => undefined)
      .then(() => {
        process.exit(0)
      })
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error)
  process.stderr.write(`[serve-trace] 失败：${message}\n`)
  process.exit(1)
})
