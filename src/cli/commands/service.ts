import { readServiceHealth } from '../service-client.js'
import type { CommandContext } from './shared.js'
import { writeJson, writeLine } from '../output.js'

/**
 * `service status`：查看常驻服务。
 *
 * 判据：启停归 pm2，这里只回答「在不在、pid 多少、地址在哪、跑的是哪版」。
 * 不调 pm2：进程状态以端口应答为准。
 */
export async function runServiceStatusCommand(
  context: CommandContext,
  baseUrl: string,
): Promise<void> {
  let health: Awaited<ReturnType<typeof readServiceHealth>> | null = null
  try {
    health = await readServiceHealth(baseUrl)
  } catch {
    health = null
  }

  if (context.json) {
    writeJson(context.deps.stdout, {
      running: health !== null,
      url: baseUrl,
      pid: health?.pid ?? null,
      version: health?.version ?? null,
      startedAt: health?.startedAt ?? null,
    })
    return
  }

  if (health === null) {
    writeLine(context.deps.stdout, `服务未运行：${baseUrl}。启动：pm2 start deploydeck-service`)
    return
  }

  writeLine(
    context.deps.stdout,
    `服务运行中：${baseUrl}，pid ${String(health.pid)}，版本 ${health.version}，启动于 ${health.startedAt}`,
  )
}
