import {
  createRealCliDependencies,
  type CliDependencies,
  type RealCliDependenciesOptions,
} from '../cli/dependencies.js'
import type { ConsoleAccessGate } from '../console/access-gate.js'

function createNoopWriteStream(): NodeJS.WriteStream {
  const writer = {
    write: (): boolean => true,
    on: (): unknown => writer,
    off: (): unknown => writer,
  }
  return writer as unknown as NodeJS.WriteStream
}

export interface ServiceDepsFactoryOptions {
  readonly accessGate: ConsoleAccessGate
  readonly consolePage: { targetId: string | null }
  /** 单测替换依赖装配，验证共享 accessGate/consolePage/keepPage/abortSignal 注入。 */
  readonly createDependencies?: (options: RealCliDependenciesOptions) => CliDependencies
}

/**
 * 服务端 REST / 命令共享依赖工厂。
 *
 * 每次调用生成一份独立依赖（独立输出出口与命令生命周期），但共享：
 * - 同一个访问闸门（控制台额度计数不分裂）；
 * - 同一个服务页面与 keepPage=true（页面归服务所有）；
 * - dedicated 绑定与后台启动（不抢前台）。
 */
export interface ServiceDepsOverrides {
  /** login 需要可见窗口（false）；普通命令保持后台启动（true）。 */
  readonly backgroundLaunch?: boolean
}

export function createServiceDepsFactory(
  options: ServiceDepsFactoryOptions,
): (abortSignal?: AbortSignal, overrides?: ServiceDepsOverrides) => CliDependencies {
  const create = options.createDependencies ?? createRealCliDependencies
  return (abortSignal?: AbortSignal, overrides?: ServiceDepsOverrides): CliDependencies => {
    const depsOptions: RealCliDependenciesOptions = {
      accessGate: options.accessGate,
      commandOrigin: 'service',
      stdout: { write: () => undefined },
      stderr: { write: () => undefined },
      terminalStreams: {
        stdin: process.stdin,
        stdout: createNoopWriteStream(),
      },
      pageBinding: 'dedicated',
      keepPage: true,
      consolePage: options.consolePage,
      backgroundLaunch: overrides?.backgroundLaunch ?? true,
      ...(abortSignal === undefined ? {} : { abortSignal }),
    }
    return create(depsOptions)
  }
}
