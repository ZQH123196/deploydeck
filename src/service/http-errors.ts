import { DeploydeckError } from '../errors.js'

/** 携带 HTTP 状态、稳定错误码与可选 details 的错误。 */
export class HttpError extends Error {
  readonly status: number
  readonly code: string
  readonly details: unknown

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message)
    this.status = status
    this.code = code
    this.details = details
  }
}

export interface ErrorPayload {
  readonly error: {
    readonly code: string
    readonly message: string
    readonly details?: unknown
  }
}

/** 统一错误体：`{ error: { code, message, details? } }`。 */
export function errorPayload(error: HttpError): ErrorPayload {
  return {
    error: {
      code: error.code,
      message: error.message,
      ...(error.details === undefined ? {} : { details: error.details }),
    },
  }
}

/** 把 DeploydeckError 映射成稳定的 HTTP 状态；保留原错误码供调用方分叉。 */
export function statusForDeploydeckError(error: DeploydeckError): number {
  switch (error.code) {
    case 'CONFIG_INVALID':
    case 'INVALID_INPUT':
      return 400
    case 'STATE_FILE_MISSING':
    case 'INSTANCE_NOT_FOUND':
    case 'IMAGE_NOT_FOUND':
    case 'COLAB_SESSION_NOT_FOUND':
    case 'COLAB_FILE_NOT_FOUND':
      return 404
    case 'PLAN_INVALID':
      return error.message.startsWith('计划不存在') ? 404 : 409
    case 'NOT_IMPLEMENTED':
      return 501
    case 'CONSOLE_ACCESS_BLOCKED':
      return 429
    case 'IMAGE_SAVE_TIMEOUT':
      return 504
    case 'SSH_AUTH_FAILED':
    case 'SSH_CONNECT_FAILED':
    case 'SSH_COMMAND_TIMEOUT':
    case 'COLAB_FILES_PROXY_ERROR':
    case 'BROWSER_CHANNEL_FAILED':
    case 'PROBE_FAILED':
    case 'ADDRESSES_UNAVAILABLE':
    case 'CONSOLE_PARSE_FAILED':
      return 502
    case 'PLATFORM_MAINTENANCE':
    case 'LOGIN_REQUIRED':
    case 'COLAB_LOGIN_REQUIRED':
    case 'COLAB_CLI_UNAVAILABLE':
    case 'COLAB_TUNNEL_ERROR':
    case 'CHROME_LAUNCH_FAILED':
    case 'CHROME_BACKGROUND_LAUNCH_UNAVAILABLE':
    case 'SERVICE_UNAVAILABLE':
      return 503
    case 'COLAB_ACQUIRE_CONFLICT':
    case 'COLAB_ACQUIRE_EXHAUSTED':
    case 'COLAB_TEARDOWN_ESCALATED':
      return 409
    default:
      return 409
  }
}

/** 任意已进入 REST 层的异常 -> 统一 HttpError。未知异常归 500 UNEXPECTED。 */
export function toHttpError(error: unknown): HttpError {
  if (error instanceof HttpError) {
    return error
  }
  if (error instanceof DeploydeckError) {
    return new HttpError(statusForDeploydeckError(error), error.code, error.message)
  }
  return new HttpError(
    500,
    'UNEXPECTED',
    error instanceof Error ? error.message : String(error),
  )
}
