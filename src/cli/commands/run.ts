import { createId } from '../../util/id.js'
import { executeRun, resolveRunLaunch } from '../../app/runs.js'
import type { RunSummary } from '../../engine/run-engine.js'
import type { Profile } from '../../domain/profile.js'
import { formatYuan, writeJson, writeLine, writeTable } from '../output.js'
import {
  emitProgress,
  formatOnDeployFailure,
  type CommandContext,
} from './shared.js'

export interface RunCommandOptions {
  readonly plan?: string
  readonly profile?: string
  readonly runId?: string
  readonly createPlan?: boolean
}

/** `run`：CLI 输出与进度层；计划解析、provider 装配与引擎执行在共享应用层。 */
export async function runRunCommand(
  context: CommandContext,
  options: RunCommandOptions,
): Promise<void> {
  const launch = await resolveRunLaunch(context.deps, {
    ...(options.plan === undefined ? {} : { planId: options.plan }),
    ...(options.profile === undefined ? {} : { profileId: options.profile }),
    ...(options.createPlan === true ? { createPlan: true } : {}),
  })
  const runId =
    options.runId ??
    createId('run', { now: () => new Date(context.deps.clock.now()) })

  const executed = await executeRun(context.deps, launch, {
    runId,
    onLayout: (layout) => {
      if (launch.createdPlanId !== undefined) {
        emitProgress(
          context,
          `已创建计划 ${launch.createdPlanId}（来自 --profile ${launch.profile.id}）`,
        )
      }
      emitProgress(
        context,
        `执行 ${runId} 开始：计划 ${launch.plan.id}，实例日志目录 ${layout.logDirectory}`,
      )
    },
  })
  const summary = executed.summary
  if (context.json) {
    const payload =
      executed.createdPlanId === undefined
        ? summary
        : { ...summary, createdPlanId: executed.createdPlanId }
    writeJson(context.deps.stdout, payload)
    return
  }

  for (const line of formatRunSummary(summary, launch.profile, executed.createdPlanId)) {
    writeLine(context.deps.stdout, line)
  }
  if (summary.steps.length > 0) {
    writeLine(context.deps.stdout, '')
    writeTable(
      context.deps.stdout,
      ['步骤', '类型', '退出码', '日志'],
      summary.steps.map((step) => [
        step.stepId,
        step.kind,
        step.exitCode === null ? '-' : String(step.exitCode),
        step.logPath,
      ]),
    )
  }
}

function formatRunSummary(
  summary: RunSummary,
  profile: Profile,
  createdPlanId: string | undefined,
): readonly string[] {
  const lines: string[] = []
  if (createdPlanId !== undefined) {
    lines.push(`已创建计划 ${createdPlanId}（来自 --profile ${profile.id}）`)
  }
  lines.push(
    `执行 ${summary.runId} 完成：${summary.state}`,
    `  计划：${summary.planId}`,
    `  部署配置：${profile.id}`,
    `  模式：${summary.mode === 'reuse' ? '开机复用' : '克隆'}`,
    `  实例：${summary.instanceId}`,
    `  单价：${
      summary.unitPriceYuanPerHour === null
        ? '未读取（读价只是观测，不影响执行结论）'
        : `${formatYuan(summary.unitPriceYuanPerHour)} 元/时`
    }`,
    `  平台定时关机：${summary.timedShutdownAt}`,
    `  失败策略：${formatOnDeployFailure(profile.onDeployFailure)}`,
    `  步骤数：${String(summary.steps.length)}`,
  )
  return lines
}
