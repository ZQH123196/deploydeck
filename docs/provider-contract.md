# provider 能力契约

> 控制面事实：AutoDL 标准容器实例没有管理 API。控制面走浏览器自动化，数据面走 SSH。
> 因此 provider 的接口按「控制台动作 + SSH」定义，不按 HTTP 端点定义。
> 平台事实与 API 快照见 [AutoDL 文档快照](refs/autodl/)。

## 1. 目的

provider 屏蔽云厂商差异。上层只按能力询问，不按厂商名分支。

新增一家厂商时只新增一个实现。计划、预算、执行引擎三层不改。

## 2. 能力声明

每个 provider 启动时声明自己支持哪些能力。声明见 `ProviderCapabilities`。

| 能力 | 含义 | AutoDL |
|---|---|---|
| `create` | 能创建全新实例 | 是，用克隆实例实现 |
| `powerCycle` | 实例可关机后再开机，数据保留 | 是 |
| `noGpuMode` | 支持无卡模式开机 | 是 |
| `timedShutdown` | 平台自带定时关机 | 是，控制台每行有入口 |
| `accessInfo` | 能查询 SSH 登录信息 | 是，在列表的 SSH 登录列 |
| `imageSnapshot` | 能把实例保存成镜像 | 否，见下 |
| `clone` | 支持克隆实例 | 是。容器实例有每日次数上限，容器实例Pro 不限额 |

判据：能力为否时，上层必须显式拒绝该路径，不得静默降级。

`readCloneQuota` 在平台不限额时返回 `null`。`null` 不是「次数未知」，
调用方不得拿它做配额判断。容器实例Pro 的克隆面板没有配额行，走的就是这条。

两个产品线的克隆不是同一套页面，见 `docs/cli.md` 的 `DEPLOYDECK_CONSOLE_INSTANCE_LIST_URL`：
容器实例是对话框加选主机页，容器实例Pro 是列表下方的内联面板，
没有配额、没有实例名、没有数据盘，型号即主机。

例子：`create` 为否的 provider 不能用于「每次新建」的部署配置。上层在 `plan create` 阶段就报错，绝不拖到运行时。

### 2.1 能力回答的是「引擎能不能走这条路」

能力声明描述 deploydeck 是否**使用**某个平台功能，不是描述平台有没有这个功能。
代码里的声明（`src/providers/autodl/runtime.ts` 的 `AUTODL_CAPABILITIES`）是唯一事实源；
本表与代码不一致时以代码为准。

两处容易误读：

| 能力 | 平台事实 | 声明 | 理由 |
|---|---|---|---|
| `noGpuMode` | 控制台「更多」里有「无卡模式开机」 | `true` | 走不走这条路径由部署配置的 `powerOnMode` 决定。引擎不得自行降级到无卡模式，也不得从无卡模式升到有卡模式。判据见 [Phase 3 spec](specs/deploydeck-phase3-shell.md) 第 2 节。 |
| `imageSnapshot` | 控制台有「保存镜像」 | `false` | Phase 2 不做镜像构建，端口也没有对应动作。能力为真是给上层一个可以走的路径，没有动作就不能声明为真。 |

### 2.2 声明位置

能力表跟着 provider 实现走，不单独维护一份配置。新增 provider 时同时给出实现与声明；
本表只在接入时同步一次，之后以代码为准。

## 3. 接口形状

provider 是一个组合对象，由四组端口装成。

```text
Provider = InstanceListPort + PowerPort + ClonePort + PricePort + TeardownPort + SshPort
```

端口定义在 `src/console/ports.ts` 与 `src/ssh/ports.ts`。

| 端口 | 回答的问题 |
|---|---|
| `InstanceListPort` | 控制台现在有哪些实例，各是什么状态 |
| `PowerPort` | 怎么开机、怎么关机 |
| `ClonePort` | 当日还能克隆几次，怎么克隆到新主机 |
| `PricePort` | 单价是多少，余额多少，怎么设定时关机与取消定时关机 |
| `TeardownPort` | 怎么让实例彻底消失 |
| `SshPort` | 怎么在实例里执行一条命令 |

判据：端口只描述动作与观测，不描述实现。上层不得知道 CDP、选择器、SSH 库的存在。

## 4. 观测值判据

### 4.1 实例状态

控制台给出中文原文，归一成闭合枚举 `InstanceStatus`。`unknown` 不是安全状态：不得当作已关机，也不得当作已消失。

### 4.2 销毁链必须验证

销毁不是一次请求。它是一条链，末态要验证。

```text
powerOff
  → 轮询列表，直到状态为「已关机」
  → release
  → 轮询列表，直到该实例 ID 不再出现
  → 任一环超时 → 状态转 ESCALATED，退出码 2，不再自动重试
```

判据：`powerOff` 返回成功不等于实例已停。`release` 返回成功不等于实例已消失。

理由：计费按实例存在判定。请求成功但实例仍在，钱照样烧。

`ESCALATED` 的含义是「钱可能还在烧，人必须介入」。它不是普通失败。

### 4.3 消失判据只认全量列表

判据：判定实例消失必须查全量列表，不得复用单条查询路径。

理由：单条查询可能命中缓存或残留记录。

## 5. 单价与余额

判据：单价只能从控制台取得。

取得方式：在定时关机对话框填入时长，读「预计消费」，用「预计消费 ÷ 时长」反推单价。

理由：官方 API 的 `payg_price` 单位未标注，且标准实例没有该 API。

## 6. 换厂商判据

契约里不出现厂商专有字段。厂商差异一律收敛进 provider 实现。

判据：上层代码里不出现厂商名。除 provider 工厂一处例外。
