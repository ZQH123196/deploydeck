import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ProInstanceCreateResult } from '../console/ports.js'
import { ConfigError, PowerOnFailedError } from '../errors.js'
import { beijingIso } from '../util/time.js'
import type { AppDependencies } from './dependencies.js'

export const PRO_EVIDENCE_DIRECTORY = 'pro'

/** 等待创建后默认有卡启动进入 running 的最长时间。 */
const PRO_CREATE_RUNNING_TIMEOUT_MS = 5 * 60_000

export interface CreateProInstanceCommandOptions {
  readonly imageUuid: string
  readonly instanceName?: string
  readonly region?: string
  readonly waitForNoGpu?: boolean
  readonly waitForRunning?: boolean
  readonly systemDiskSizeGb?: number
  readonly machineCudaV?: number
  readonly preferredGpuModels?: readonly string[]
}

export interface CreateProInstanceCommandResult extends ProInstanceCreateResult {
  readonly recordPath: string
}

export async function createProInstance(
  deps: AppDependencies,
  options: CreateProInstanceCommandOptions,
): Promise<CreateProInstanceCommandResult> {
  if (options.imageUuid.trim().length === 0) {
    throw new ConfigError('imageUuid 不能为空。')
  }
  const logDir = await deps.commandEvidenceDir(PRO_EVIDENCE_DIRECTORY, 'records')
  const writeRecord = async (instance: ProInstanceCreateResult): Promise<string> => {
    const targetDir = join(logDir, instance.instanceId)
    await mkdir(targetDir, { recursive: true })
    const recordPath = join(targetDir, 'create.json')
    await writeFile(
      recordPath,
      `${JSON.stringify(
        {
          recordedAt: beijingIso(new Date(deps.clock.now())),
          request: options,
          instance,
        },
        null,
        2,
      )}\n`,
      'utf8',
    )
    return recordPath
  }
  let recordPath = ''
  const result = await deps.withProvider(
    logDir,
    async (provider) => {
      const created = await provider.createProInstance({
        imageUuid: options.imageUuid,
        ...(options.instanceName === undefined ? {} : { instanceName: options.instanceName }),
        ...(options.region === undefined ? {} : { region: options.region }),
        ...(options.systemDiskSizeGb === undefined
          ? {}
          : { systemDiskSizeGb: options.systemDiskSizeGb }),
        ...(options.machineCudaV === undefined ? {} : { machineCudaV: options.machineCudaV }),
        ...(options.preferredGpuModels === undefined
          ? {}
          : { preferredGpuModels: options.preferredGpuModels }),
      })
      // 先落盘创建结果：后续等待/开关机即使失败，实例 ID 仍有记录。
      await writeRecord(created)
      const waitForRunning = options.waitForNoGpu === true || options.waitForRunning === true
      if (!waitForRunning) return created
      const deadline = deps.clock.now() + PRO_CREATE_RUNNING_TIMEOUT_MS
      let latest = created.status === 'running' ? created : undefined
      let lastStatusRaw = created.statusRaw
      while (latest === undefined) {
        const found = (
          await provider.listInstances({ refresh: true, instanceId: created.instanceId })
        ).find((instance) => instance.instanceId === created.instanceId)
        if (found !== undefined) {
          lastStatusRaw = found.statusRaw
          if (found.status === 'running') {
            latest = {
              ...created,
              status: found.status,
              statusRaw: found.statusRaw,
              startMode:
                found.noGpuMode === true ? 'non_gpu' : found.noGpuMode === false ? 'gpu' : created.startMode,
            }
            break
          }
          const rawLower = found.statusRaw.toLowerCase()
          if (
            found.status === 'stopped' ||
            rawLower.includes('failed') ||
            rawLower.includes('error')
          ) {
            throw new PowerOnFailedError(
              created.instanceId,
              'gpu',
              'timeout',
              `创建后默认有卡启动未进入运行中（状态：${found.statusRaw}）。`,
              found.statusRaw,
            )
          }
        }
        if (deps.clock.now() >= deadline) {
          throw new PowerOnFailedError(
            created.instanceId,
            'gpu',
            'timeout',
            `等待创建后默认有卡启动 ${String(PRO_CREATE_RUNNING_TIMEOUT_MS / 60_000)} 分钟仍未进入运行中。`,
            lastStatusRaw,
          )
        }
        await deps.clock.sleep(5_000)
      }
      await writeRecord(latest)
      if (options.waitForNoGpu !== true) return latest
      // 平台默认创建即启动 GPU；确认有卡启动完成后先关机，再用无卡模式开机。
      await provider.powerOff(latest.instanceId)
      const outcome = await provider.powerOn(latest.instanceId, 'no-gpu')
      if (!outcome.ok) {
        const detailStatus = /最后状态：([^）)]+)/.exec(outcome.detail)?.[1]?.trim()
        throw new PowerOnFailedError(
          latest.instanceId,
          'no-gpu',
          outcome.reason,
          outcome.detail,
          detailStatus ?? latest.statusRaw,
        )
      }
      const after = (
        await provider.listInstances({ refresh: true, instanceId: latest.instanceId })
      ).find((instance) => instance.instanceId === latest.instanceId)
      if (after === undefined) {
        throw new PowerOnFailedError(
          latest.instanceId,
          'no-gpu',
          'timeout',
          '无卡开机后列表中找不到该实例。',
          latest.statusRaw,
        )
      }
      const finished = {
        ...latest,
        status: after.status,
        statusRaw: after.statusRaw,
        startMode: after.noGpuMode === true ? 'non_gpu' : after.noGpuMode === false ? 'gpu' : latest.startMode,
      }
      recordPath = await writeRecord(finished)
      return finished
    },
    { traceLabel: 'pro-create' },
  )
  if (recordPath.length === 0) recordPath = await writeRecord(result)
  return { ...result, recordPath }
}
