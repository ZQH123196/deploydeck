/**
 * deploydeck 常驻服务与客户端之间的帧格式。
 *
 * 判据：一条命令的所有输出与退出码都必须能被客户端原样转发。
 * 所以帧只有三种：一条 exec 请求、若干段流输出、一条退出码。
 *
 * 走换行分隔的 JSON。不引第三方协议：这里只有两个进程通信，且它必须能被
 * `nc`/`socat` 手工调试，二进制协议会让排障多一层工具。
 */

export interface ExecRequestFrame {
  readonly type: 'exec'
  readonly id: string
  readonly argv: readonly string[]
  readonly cwd: string
}

export type ClientFrame = ExecRequestFrame

export interface StreamFrame {
  readonly type: 'stream'
  readonly id: string
  readonly stream: 'stdout' | 'stderr'
  readonly text: string
}

export interface ExitFrame {
  readonly type: 'exit'
  readonly id: string
  readonly code: number
}

export type ServerFrame = StreamFrame | ExitFrame

export function encodeFrame(frame: ClientFrame | ServerFrame): string {
  return `${JSON.stringify(frame)}\n`
}

export interface DecodedFrames {
  readonly frames: readonly ClientFrame[]
  /** 尚未闭合的半行，留给下一次读取。 */
  readonly rest: string
}

/** 解析客户端发来的帧。坏行直接抛：服务端不猜客户端想说什么。 */
export function decodeClientFrames(buffer: string): DecodedFrames {
  const frames: ClientFrame[] = []
  const parts = buffer.split('\n')
  const rest = parts.pop() ?? ''
  for (const part of parts) {
    if (part.trim() === '') {
      continue
    }
    frames.push(parseClientFrame(part))
  }
  return { frames, rest }
}

function parseClientFrame(text: string): ClientFrame {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error(`请求不是合法 JSON：${text.slice(0, 200)}`)
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error('请求必须是对象。')
  }
  const record = parsed as Record<string, unknown>
  if (record['type'] !== 'exec') {
    throw new Error(`未知请求类型：${String(record['type'])}`)
  }
  const id = record['id']
  const argv = record['argv']
  const cwd = record['cwd']
  if (typeof id !== 'string' || id === '') {
    throw new Error('请求缺 id。')
  }
  if (!Array.isArray(argv) || argv.some((item) => typeof item !== 'string')) {
    throw new Error('请求的 argv 必须是字符串数组。')
  }
  if (typeof cwd !== 'string' || cwd === '') {
    throw new Error('请求缺 cwd。')
  }
  return { type: 'exec', id, argv: argv as string[], cwd }
}
