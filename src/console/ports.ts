import type { ConsoleInstanceSnapshot } from '../domain/instance.js'
import type { PrivateImageSnapshot } from '../domain/image.js'
import type { Logger } from '../logging/logger.js'
import type { Clock } from '../util/clock.js'

/**
 * 控制面端口。
 *
 * 上层只依赖这些接口，不依赖 CDP 与浏览器。实现见 src/console/。
 * 每个动作产出两类东西：结构化结果，以及落进 Run 目录的截图。
 */

/** 浏览器通道。所有控制台动作都经它。 */
export interface ConsoleChannel {
  /** 打开页面。已在该页时不重复导航。 */
  goto(url: string): Promise<void>
  /** 当前页面 URL。 */
  currentUrl(): Promise<string>
  /** 在页面里求值。返回值必须可被 JSON 序列化。 */
  evaluate<Result>(script: string): Promise<Result>
  /**
   * 点击匹配元素。
   *
   * 必须走 CDP `Input.dispatchMouseEvent`。实测 JS `.click()` 对 Element Plus 按钮无效。
   * 元素可能还没渲染（独占标签页每次都是冷页），所以先等到它出现再点；
   * 等到超时仍不出现才抛错。
   */
  click(selector: string): Promise<void>
  /** 向输入框写入文本。先清空再写。 */
  type(selector: string, text: string): Promise<void>
  /**
   * 点击并等待一次匹配的响应。
   *
   * 返回 false 表示等待超时，页面可能没有发请求。调用方据此退回固定等待窗口。
   */
  clickAndWaitForResponse(selector: string, urlIncludes: string, timeoutMs: number): Promise<boolean>
  /** 数满足选择器的可见元素。调用方用它校验刷新按钮唯一。 */
  countVisible(selector: string): Promise<number>
  /** 等待选择器出现。超时即抛错。 */
  waitFor(selector: string, timeoutMs: number): Promise<void>
  /** 等待选择器消失。超时即抛错。 */
  waitForGone(selector: string, timeoutMs: number): Promise<void>
  /** 截图落盘。目录不存在时先创建。 */
  screenshot(filePath: string): Promise<void>
  /** 关闭连接。不关闭浏览器本身。 */
  close(): Promise<void>
}

/**
 * 控制台动作的公共上下文。
 *
 * 每个动作工厂都收它，保证所有动作在同一套超时与落盘目录下运行。
 */
export interface ConsoleActionContext {
  readonly channel: ConsoleChannel
  /**
   * 控制台实例列表页地址。
   *
   * 容器实例与容器实例Pro 是两个列表页。缺省取容器实例列表页；
   * 操作 Pro 实例时必须显式传 Pro 的列表页，否则整表读不到目标行。
   */
  readonly consoleUrl?: string
  /** 本步日志目录。动作前后的截图落在这里。 */
  readonly logDir: string
  /** 单次动作的默认超时。 */
  readonly timeoutMs: number
  /** 等状态变化时的轮询间隔。 */
  readonly pollIntervalMs: number
  /** 本动作的中止信号。轮询等待也应在中止时及时退出，不拖过租约超时。 */
  readonly abortSignal?: AbortSignal
  /**
   * 时钟与等待。测试注入假时钟。
   * 不传时用系统时钟；真实运行路径必须走系统时钟，测试必须显式注入。
   */
  readonly clock?: Clock
  /**
   * 部署器自身的运行日志。
   *
   * 判据（docs/plan-and-budget.md 第 8 节）：部署器自身日志落 run 目录。
   * 装配方传本次 run 的日志器；动作模块自建各自的动作证据文件（JSONL 落 `logDir`），
   * 运行日志走这里。不传时落回 stderr，只在测试或独立调用时发生。
   */
  readonly logger?: Logger
}

/** 读列表时的选项。 */
export interface ListInstancesOptions {
  /**
   * 先让控制台刷新数据再读。
   *
   * 判据：控制台实例列表不自动刷新。实测页面空闲 45 秒内发出 0 个请求，
   * 列表页工具栏的 `.refresh-btn` 是唯一刷新入口。
   * 等状态变化的轮询必须带它，否则会一直读到同一份旧数据。
   */
  readonly refresh?: boolean
  /**
   * 目标实例 ID（可选提示）。
   *
   * 容器实例与容器实例Pro 是两个列表页。已知目标实例时，provider 据 ID 前缀选择
   * 正确的列表，不把 Pro 实例误判成「不在列表」。
   */
  readonly instanceId?: string
}

/** 读实例列表。 */
export interface InstanceListPort {
  listInstances(options?: ListInstancesOptions): Promise<readonly ConsoleInstanceSnapshot[]>
}

/**
 * 需要「先定位到某一行」的动作收这个上下文：它多一个读列表能力。
 *
 * 靠列表定位实例的动作（开机、克隆、定时关机、销毁、SSH 取密码）都收它，
 * 这样它们不直接依赖列表模块，只依赖端口。
 */
export interface ConsoleRuntimeContext extends ConsoleActionContext {
  readonly instances: InstanceListPort
}

/** 开机结果。开机失败的定义见 spec 第 4.1 节。 */
export type PowerOnOutcome =
  | { readonly ok: true; readonly instanceId: string }
  | { readonly ok: false; readonly reason: 'no-gpu' | 'timeout'; readonly detail: string }

/**
 * 开机形态。
 *
 * 判据（spec 第 4.1 节与第 7.2 节）：
 * - `gpu`：租用算力开机。主机没有空闲 GPU 时开不了机，会返回 `no-gpu`。
 * - `no-gpu`：无卡模式开机。不占 GPU，始终能开机，单价低。
 *   它只允许由部署配置显式指定，引擎不得自行降级到这条路径。
 */
export type PowerOnMode = 'gpu' | 'no-gpu'

export interface PowerPort {
  /** 按给定形态开机并等待到 `running`。`no-gpu` 形态不会返回 `no-gpu` 失败。 */
  powerOn(instanceId: string, mode: PowerOnMode): Promise<PowerOnOutcome>
  /** 关机并等待到 `stopped`。 */
  powerOff(instanceId: string): Promise<void>
}

/** 克隆请求。规格与地区优先级来自 Profile。 */
export interface CloneRequest {
  readonly sourceInstanceId: string
  readonly gpuPreference: readonly string[]
  readonly regionPreference: readonly string[]
  /** 是否一起拷贝数据盘。系统盘固定拷贝。 */
  readonly cloneDataDisk: boolean
  /** 新实例名称。取 Profile 的 instanceNamePattern。 */
  readonly instanceName: string
}

export interface CloneOutcome {
  readonly instanceId: string
  readonly sourceInstanceId: string
}

export interface ClonePort {
  /**
   * 当日剩余克隆次数。
   *
   * 次数显示在「克隆实例」对话框里，所以必须先给一台源实例。
   * 为 0 时调用方不得尝试克隆。
   *
   * 容器实例Pro 的克隆面板没有配额这一项（2026-12-08 实测），此时返回 `null`。
   * `null` 表示平台不限额，不是「次数未知」：调用方照常克隆，不拿它做任何判断。
   */
  readCloneQuota(sourceInstanceId: string): Promise<number | null>
  /** 克隆并等待完成。超时抛 CloneTimeoutError。 */
  clone(request: CloneRequest): Promise<CloneOutcome>
}

/**
 * 单价与余额。
 *
 * 单价只能从控制台的定时关机对话框反推，见 spec 第 7.5 节。
 * 时间一律以对话框显示的服务器时间为准。
 */
export interface PriceQuote {
  /** 控制台显示的服务器时间，北京时间 ISO。 */
  readonly serverTime: string
  /** 反推的每小时单价，单位元。 */
  readonly unitPriceYuanPerHour: number
  /** 对话框显示的预计消费，单位元。 */
  readonly estimatedCostYuan: number
  /** 本次填入的时长，单位分钟。 */
  readonly ttlMinutes: number
  /** 账户余额，单位元。 */
  readonly balanceYuan: number
}

/** 平台定时关机的回执。 */
export interface TimedShutdownReceipt {
  /** 控制台显示的服务器时间。 */
  readonly serverTime: string
  /** 已设置的关机时刻，北京时间 ISO。 */
  readonly shutdownAt: string
}

export interface PricePort {
  /** 在定时关机对话框里填入时长，读预计消费与余额，反推单价。不改变实例状态。 */
  readPriceQuote(instanceId: string, ttlMinutes: number): Promise<PriceQuote>
  /** 设置平台定时关机。 */
  setTimedShutdown(instanceId: string, shutdownAt: string): Promise<TimedShutdownReceipt>
  /**
   * 取消平台定时关机。
   *
   * 平台在定时关机触发后**不自动清除**那条记录，列表会一直显示已过去的时刻。
   * 清除入口是列表第 6 列的「关闭」按钮 + 「取消定时关机」确认框。
   * 没有记录时什么都不做（幂等）。
   */
  clearTimedShutdown(instanceId: string): Promise<void>
  /** 读账户余额。 */
  readBalance(): Promise<number>
}

/** 销毁链结果。终态判据是实例从列表消失。 */
export type TeardownOutcome =
  | { readonly state: 'gone' }
  | { readonly state: 'escalated'; readonly reason: string }

export interface TeardownPort {
  /** 关机、释放、验证消失。任一环超时返回 escalated，不重试。 */
  destroy(instanceId: string): Promise<TeardownOutcome>
}

/** 保存私有镜像的请求。 */
export interface SaveImageRequest {
  readonly instanceId: string
  readonly imageName: string
}

/** 私有镜像端口：保存、查询、等待完成。 */
export interface ImagePort {
  /** 列出全部私有镜像（分页取全）。 */
  listImages(): Promise<readonly PrivateImageSnapshot[]>
  /** 按 UUID 查询单个私有镜像；不存在抛 ImageNotFoundError。 */
  getImage(imageUuid: string): Promise<PrivateImageSnapshot>
  /** 对已关机实例发起保存镜像（新镜像，不覆盖旧镜像）。返回已受理的镜像快照。 */
  saveImage(request: SaveImageRequest): Promise<PrivateImageSnapshot>
  /** 轮询直到镜像 finished；失败抛 ImageSaveFailedError，超时抛 ImageSaveTimeoutError。 */
  waitForImage(imageUuid: string, options?: { readonly timeoutMs?: number }): Promise<PrivateImageSnapshot>
}

/** 容器实例Pro 创建结果（全部来自控制台网页 DOM 读数）。 */
export interface ProInstanceCreateResult {
  readonly instanceId: string
  readonly instanceName: string
  /** 创建页区域码，当前固定为 `westDC3`。 */
  readonly regionSign: string
  /** 创建页区域文字，例如「西北B区」。 */
  readonly regionName: string
  /** 页面 GPU 型号单选项的 input value，例如 `vGPU-32GB`。 */
  readonly gpuType: string
  /** 页面展示的 GPU 型号，例如 `4080(S)-32G`。 */
  readonly gpuModelLabel: string
  readonly specName: string
  readonly vcpuRange: string
  readonly memoryRange: string
  readonly priceYuanPerHour: number
  readonly normalPriceYuanPerHour: number | null
  /** 创建时申请的系统盘总容量（GB，含 30GB 基础容量）。 */
  readonly systemDiskSizeGb: number
  /** 控制台「日常费用」显示的付费系统盘日费用（元/日）。 */
  readonly dailyFeeYuan: number | null
  /** 在「我的镜像」下拉中选中的镜像名称。 */
  readonly imageName: string
  /** 请求里的镜像 UUID（仅用于回显；未提供时为 null）。 */
  readonly imageUuid: string | null
  readonly cudaVersion: string | null
  readonly status: ConsoleInstanceSnapshot['status']
  readonly statusRaw: string
  readonly noGpuMode: boolean | null
  readonly startMode: string | null
  readonly createdAt: string | null
  readonly consideredCandidates: readonly ProGpuCandidate[]
}

/** Pro 可用机型/规格候选（从创建页点击各型号后读到的展示价）。 */
export interface ProGpuCandidate {
  readonly gpuType: string
  readonly gpuModelLabel: string
  readonly specName: string
  readonly vcpuRange: string
  readonly memoryRange: string
  readonly idle: number
  readonly total: number
  readonly priceYuanPerHour: number
  readonly normalPriceYuanPerHour: number | null
}

/** 容器实例Pro 端口（纯网页自动化实现，不调用控制台内部接口）。 */
export interface ProInstanceCreateRequest {
  /** 私有镜像 UUID；提供时经控制台「镜像」页面 DOM 查到名称。 */
  readonly imageUuid?: string
  /** 私有镜像名称（与创建页「我的镜像」下拉中的名称完全一致）。 */
  readonly imageName?: string
  readonly instanceName?: string
  readonly region?: string
  /**
   * 系统盘总容量（GB，含 30GB 基础容量）。省略或填 30 不扩容；
   * 50 / 100 分别表示在页面勾选「扩容」并填写 20 / 70 GB（扩容上限 500 GB）。
   */
  readonly systemDiskSizeGb?: number
  /**
   * 可选的 GPU 型号优先顺序（页面展示名，如 `['3090-48G', '4090-48G', 'PRO6000-96G']`）。
   * 提供时按此顺序选择第一个有库存的型号；全部无库存则失败，不降级到未列出的型号。
   * 省略时沿用原有行为：在所有有库存型号中选最便宜规格。
   */
  readonly preferredGpuModels?: readonly string[]
  /** 页面「GPU驱动: 支持CUDA 大于等于」选项，如 120 表示 12.0、130 表示 13.0；省略则保留页面默认值。 */
  readonly machineCudaV?: number
}

export interface ProInstancePort {
  /** 通过控制台创建页网页交互创建 Pro 实例：强制西北B区。 */
  createProInstance(request: ProInstanceCreateRequest): Promise<ProInstanceCreateResult>
}

