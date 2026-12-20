import {
  createRealAppDependencies,
  type AppDependencies,
  type RealAppDependenciesOptions,
} from '../app/dependencies.js'
import type { ConsoleAccessGate } from '../console/access-gate.js'

export interface ServiceDepsFactoryOptions {
  readonly accessGate: ConsoleAccessGate
  readonly consolePage: { targetId: string | null }
  /** 服务页面 id 选定或变更时回调（持久化用）。 */
  readonly onServicePageTarget?: (targetId: string) => void
  /** 单测替换依赖装配，验证共享 accessGate/consolePage/keepPage/abortSignal 注入。 */
  readonly createDependencies?: (options: RealAppDependenciesOptions) => AppDependencies
}

/**
 * 服务端 REST / Web PTY / MCP 共享依赖工厂。
 *
 * 每次调用生成一份独立依赖与中止生命周期，但共享：
 * - 同一个访问闸门（控制台额度计数不分裂）；
 * - 同一个服务页面与 keepPage=true（页面归服务所有）；
 * - dedicated 绑定与后台启动（不抢前台）。
 */
export interface ServiceDepsOverrides {
  /** login 需要可见窗口（false）；普通动作保持后台启动（true）。 */
  readonly backgroundLaunch?: boolean
}

export function createServiceDepsFactory(
  options: ServiceDepsFactoryOptions,
): (abortSignal?: AbortSignal, overrides?: ServiceDepsOverrides) => AppDependencies {
  const create = options.createDependencies ?? createRealAppDependencies
  return (abortSignal?: AbortSignal, overrides?: ServiceDepsOverrides): AppDependencies => {
    const depsOptions: RealAppDependenciesOptions = {
      accessGate: options.accessGate,
      pageBinding: 'dedicated',
      keepPage: true,
      consolePage: options.consolePage,
      ...(options.onServicePageTarget === undefined
        ? {}
        : { onServicePageTarget: options.onServicePageTarget }),
      backgroundLaunch: overrides?.backgroundLaunch ?? true,
      ...(abortSignal === undefined ? {} : { abortSignal }),
    }
    return create(depsOptions)
  }
}
