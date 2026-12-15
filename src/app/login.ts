import type { AppDependencies } from '../app/dependencies.js'
import { ConfigError } from '../errors.js'
import {
  DEFAULT_LOGIN_TIMEOUT_SECONDS,
  runLoginCommand,
  type LoginCommandResult,
} from '../console/login.js'

export interface LoginFlowOptions {
  readonly timeoutSeconds?: number
  readonly onWaitStart?: (info: { readonly timeoutMs: number }) => void
}

export interface LoginFlowResult extends LoginCommandResult {
  readonly timeoutSeconds: number
}

/**
 * 服务化登录流程：打开专用控制台会话并等待人完成登录。
 *
 * 不自动输入任何账号密码，不绕过平台登录；超时由 `runLoginCommand` 抛 `LoginRequiredError`。
 * 调用方负责提供可见窗口的依赖（backgroundLaunch=false）并在后台异步等待。
 */
export async function loginToConsole(
  deps: AppDependencies,
  options: LoginFlowOptions = {},
): Promise<LoginFlowResult> {
  const timeoutSeconds = options.timeoutSeconds ?? DEFAULT_LOGIN_TIMEOUT_SECONDS
  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds <= 0 || timeoutSeconds > 3600) {
    throw new ConfigError(
      `timeoutSeconds 必须是 1-3600 的整数，当前值：${String(timeoutSeconds)}。`,
    )
  }
  const session = await deps.openConsoleSession({ traceLabel: 'login' })
  try {
    const result = await runLoginCommand({
      channel: session.channel,
      consoleUrl: deps.consoleUrl,
      timeoutMs: timeoutSeconds * 1000,
      clock: deps.clock,
      ...(options.onWaitStart === undefined ? {} : { onWaitStart: options.onWaitStart }),
    })
    return { ...result, timeoutSeconds }
  } finally {
    await session.close()
  }
}
