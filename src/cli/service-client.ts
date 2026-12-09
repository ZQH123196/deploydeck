import { ConfigError, ServiceUnavailableError } from '../errors.js'

/**
 * 常驻服务客户端。
 *
 * 判据：
 * - CLI 不自己执行命令，把 argv 交给服务，边收边打印，退出码透传。
 * - 服务不在就报错（退出码 2），不拉起、不退化成本地执行。
 *   进程生命周期归 pm2；deploydeck 自己 spawn 会让 pm2 的视图与实际脱节。
 * - 退出码没收到就断线，一律按失败处理，不当成 0。
 */

export interface OutputSink {
  write(text: string): void
}

export interface RunViaServiceOptions {
  /** 服务地址，例如 `http://127.0.0.1:8787`。 */
  readonly baseUrl: string
  readonly argv: readonly string[]
  readonly cwd: string
  readonly stdout: OutputSink
  readonly stderr: OutputSink
}

interface StreamFrame {
  readonly type: 'stream'
  readonly stream: 'stdout' | 'stderr'
  readonly text: string
}

interface ExitFrame {
  readonly type: 'exit'
  readonly code: number
}

export async function runViaService(options: RunViaServiceOptions): Promise<number> {
  let response: Response
  try {
    response = await fetch(`${options.baseUrl}/v1/exec`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ argv: options.argv, cwd: options.cwd }),
    })
  } catch (error: unknown) {
    throw new ServiceUnavailableError(
      `连不上服务：${options.baseUrl}。先执行 pm2 start deploydeck-service。`,
      { cause: error },
    )
  }

  if (!response.ok) {
    throw await readHttpError(response)
  }
  if (response.body === null) {
    throw new ServiceUnavailableError('服务没有返回输出流。')
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let exitCode: number | null = null

  for (;;) {
    const { done, value } = await reader.read()
    if (done) {
      break
    }
    buffer += decoder.decode(value, { stream: true })
    let newline = buffer.indexOf('\n')
    while (newline >= 0) {
      const line = buffer.slice(0, newline)
      buffer = buffer.slice(newline + 1)
      if (line.trim().length > 0) {
        exitCode = handleFrame(line, options, exitCode)
      }
      newline = buffer.indexOf('\n')
    }
  }

  if (exitCode === null) {
    throw new ServiceUnavailableError('服务在返回退出码之前断开了连接。')
  }
  return exitCode
}

function handleFrame(
  line: string,
  options: RunViaServiceOptions,
  currentExitCode: number | null,
): number | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    throw new ServiceUnavailableError('服务返回的帧无法解析。')
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new ServiceUnavailableError('服务返回的帧不是对象。')
  }
  const record = parsed as Record<string, unknown>
  if (record['type'] === 'stream') {
    const stream = record['stream']
    const text = record['text']
    if (stream !== 'stdout' && stream !== 'stderr') {
      throw new ServiceUnavailableError(`未知输出流：${String(stream)}`)
    }
    if (typeof text === 'string') {
      const sink = stream === 'stdout' ? options.stdout : options.stderr
      sink.write(text)
    }
    return currentExitCode
  }
  if (record['type'] === 'exit') {
    const code = record['code']
    if (typeof code !== 'number') {
      throw new ServiceUnavailableError('退出帧缺数字退出码。')
    }
    return code
  }
  throw new ServiceUnavailableError(`未知帧类型：${String(record['type'])}`)
}

async function readHttpError(response: Response): Promise<Error> {
  const text = await response.text()
  let message = `服务拒绝执行：HTTP ${String(response.status)}。`
  try {
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed === 'object' && parsed !== null) {
      const error = (parsed as Record<string, unknown>)['error']
      if (typeof error === 'object' && error !== null) {
        const detail = (error as Record<string, unknown>)['message']
        if (typeof detail === 'string' && detail.length > 0) {
          message = detail
        }
      }
    }
  } catch {
    // 不是 JSON 就保留状态码消息。
  }
  return response.status >= 500
    ? new ServiceUnavailableError(message)
    : new ConfigError(message)
}

export interface ServiceHealth {
  readonly status: string
  readonly pid: number
  readonly version: string
  readonly startedAt: string
}

/** 读服务健康信息。连不上即抛 `ServiceUnavailableError`。 */
export async function readServiceHealth(baseUrl: string): Promise<ServiceHealth> {
  let response: Response
  try {
    response = await fetch(`${baseUrl}/v1/health`)
  } catch (error: unknown) {
    throw new ServiceUnavailableError(`连不上服务：${baseUrl}。`, { cause: error })
  }
  if (!response.ok) {
    throw new ServiceUnavailableError(`服务健康检查失败：HTTP ${String(response.status)}。`)
  }
  const parsed: unknown = await response.json()
  if (typeof parsed !== 'object' || parsed === null) {
    throw new ServiceUnavailableError('服务健康检查返回的不是对象。')
  }
  const record = parsed as Record<string, unknown>
  if (
    record['status'] !== 'ok'
    || typeof record['pid'] !== 'number'
    || typeof record['version'] !== 'string'
    || typeof record['startedAt'] !== 'string'
  ) {
    throw new ServiceUnavailableError('服务健康检查返回的形状不对。')
  }
  return {
    status: 'ok',
    pid: record['pid'],
    version: record['version'],
    startedAt: record['startedAt'],
  }
}
