# 架构与分层判据

## 1. 一句话

deploydeck 是一个部署工具箱。它接收“用哪台机器、用多久、花多少”的计划，然后获取实例、打通 SSH、设置平台定时关机、销毁实例。
它另有 `probe` 动作回答一个窄问题：这台机器能不能连上并执行一条命令。

它不执行使用者的业务脚本。装环境、拉代码、起服务不在它的能力范围内，由使用者经交互终端自己完成。全自动性由 agent 操作这个工具箱来实现，不是这个工具箱本身的性质。

## 2. 分层

```mermaid
flowchart TB
  subgraph U["L6 界面与 Agent"]
    WEB["Web（终端页面）"]
    SCRIPT["脚本 / HTTP 客户端"]
    AGENT["Agent / MCP 客户端"]
  end

  CS["L5 服务<br/>REST / MCP HTTP / Web PTY<br/>唯一入口"]

  subgraph CORE["L1-L4 内核"]
    ENG["L4 执行引擎<br/>步骤编排 / 失败语义 / 终态验证"]
    PLN["L3 计划与预算<br/>有效期 / 熔断 / 两重关机"]
    PRV["L2 provider<br/>创建 / 执行 / 销毁"]
    DOM["L1 领域模型<br/>Profile / Project / Plan / Run"]
  end

  CLOUD[("云端资源<br/>容器实例")]
  DISK[("本机状态<br/>计划 / 账本 / 日志")]

  WEB --> CS
  SCRIPT --> CS
  AGENT --> CS
  CS --> ENG
  CS --> PLN
  ENG --> PRV
  ENG --> DOM
  PLN --> PRV
  PLN --> DISK
  PRV --> CLOUD
  ENG --> DISK
```

进程形态：L5「服务」是唯一的常驻进程（`deploydeck-service`），监听 `127.0.0.1:8787`，
由 pm2 托管。外部只有 HTTP / MCP HTTP / WebSocket Web PTY 入口；阶段 4 已删除 CLI 与 `/v1/exec`
（ADR-0009）。守护循环在服务进程内装配，不经过 HTTP。服务、执行与守护共用一个控制台页面，一次只跑一条；
页面归服务所有。接口见 [REST / HTTP API](api.md)。

## 3. 每层只回答一个问题

| 层 | 它回答的问题 | 输入 | 输出 |
|---|---|---|---|
| L1 领域模型 | 一次部署是什么形状 | 配置与请求 | 校验过的数据结构 |
| L2 provider | 怎么在某类资源上创建、执行、销毁 | 领域对象 | 资源标识与观测结果 |
| L3 计划与预算 | 这次能用多久、能花多少、何时必须关 | Profile 与 Plan | 允许或拒绝，以及关机指令 |
| L4 执行引擎 | 按什么顺序跑哪些步骤，失败怎么办 | Plan | Run 记录与终态 |
| L5 服务 | 外部怎么发起动作、怎么读结果 | HTTP 请求/WebSocket | JSON/事件与 HTTP 状态 |
| L6 界面与 Agent | 人怎么看、Agent 怎么调 | 服务 | 文本、JSON、图形 |

## 4. 硬性判据

### 4.1 L1 到 L5 不得引用任何模型或 Agent

判据：内核代码里不出现模型调用。

理由：模型不可用时，人必须还能完成全部部署。这是可用性底线。

### 4.2 人机同入口

Web、Agent 与脚本都必须经过 L5 服务。

判据：不存在只有 Agent 能触发、人不能触发的动作。

理由：两条路径会分叉。分叉后行为不一致，无法验收。

### 4.3 HTTP 端口是唯一稳定接口

所有界面与客户端都调用 L5 服务提供的 REST / MCP HTTP；交互式终端经同一服务的 WebSocket `/v1/instances/:instanceId/pty` 提供。

判据：任何界面能做的事，都能用一条 HTTP 请求做到。

理由：机器可读、可测试、可进入 CI。仓库内不存在绕过服务的本地 CLI 入口。

### 4.4 层与层之间只通过数据契约对话

判据：上层不读下层的内部字段，下层不 import 上层的模块。

理由：provider 是最需要替换的部分。契约稳定，provider 才能增减。

### 4.5 不执行使用者的脚本

判据：`run` 没有远端步骤。引擎唯一执行的远端命令是 `probe` 里写死的 `true`，它不来自任何配置。

理由：脚本失败怎么处置、卡住怎么判超时、重复执行如何幂等，这三个问题在引擎层没有通解。把判断责任挪到配置或记录文件，只是换个地方无法回答。装环境、拉代码、起服务由使用者经交互终端自己执行。依据见主仓 ADR-0047。

### 4.6 失败不静默

判据：任何一步失败都终止后续步骤，并写入 Run 记录。

理由：部分成功会让线上状态不可知。

### 4.7 执行引擎的终态与记账时机

一次 Run 的落盘终态有多个值：`created`、`running`、`succeeded`、`failed`、`stray`。
下表只写三种收尾结局。

| 终态 | 判据 | 容器 | 计划 |
|---|---|---|---|
| `succeeded` | 全部步骤退出码 0 | 仍运行，已设平台定时关机 | 保持 `active` |
| `failed` | 失败且容器已确认消失 | 消失 | 保持 `active` |
| `stray` | 实例到手后任一步失败 | 被保留，已停机；停机失败时可能仍在计费 | 停机成功转 `stopped-pending-settlement`；停机失败转 `escalated` |

判据：`stray` 不是 `failed`。`stray` 的报错必须给出进容器查现场的方法；`failed` 的报错必须给出本机现场目录。

步骤分三类，都要留痕。容器消失后只能靠它们还原现场。

| 类型 | 内容 | 日志 |
|---|---|---|
| `console` | 控制台动作：开机、克隆、读单价、设定时关机、销毁 | 引擎写开始与结束记录 |
| `builtin` | 引擎内部判定：复用已运行实例、等 SSH 就绪、单价漂移、预算复核、余额熔断 | 同上 |
| `ssh` | 实例内命令。`run` 不产生此类步骤：引擎不在实例里执行任何命令 | SSH 通道写命令完整输出 |

判据：账本只在实例被销毁并确认消失时写一行。成功路径的实例仍在运行，账等后续 `teardown` 或计划过期时封口；单价未知时不写，因为账本只记已封口的金额。

判据：账本封口一行后，该行金额必须记回 `plan.spentYuan`。账本是事实，计划上的金额是它的投影。
`teardown` 与 `run` 失败收尾都走同一条约定；不投影时预算复核永远从 0 起算。

判据：预算超限、余额不足、单价漂移、计划窗口不足这四类失败与 `onDeployFailure` 无关。它们表示「没有合法窗口继续跑」，一律先停机保留实例再报错；销毁入口仍然只有 teardown 端点。

判据：`run` 不在实例里执行任何命令。成功只要求实例到手、SSH 端点就绪、单价与预算复核通过、定时关机已设上。

判据：引擎唯一执行的远端命令是 `probe` 的探测命令（`true`，超时 30 秒）。它写死在引擎里，不读任何配置。
它只证明实例能连上并执行一条命令，不证明业务服务可用。

取实例的判定表见《计划、预算与关机》第 3.3 节。

## 5. 浏览器通道

控制台动作经一条浏览器通道执行。它由三个文件组成，各自只回答一个问题。

| 文件 | 回答什么 |
|---|---|
| `src/console/chrome.ts` | 浏览器在不在、是不是本进程要用的那个、怎么启动、怎么关 |
| `src/console/playwright-channel.ts` | 怎么驱动一个页面：导航、求值、点击、写值、截图 |
| `src/console/page-scripts.ts` | 页内脚本与几何判据。纯函数，不碰浏览器 |

判据：`chrome.ts` 保留。它管启动、端口分配、profile 核对、`Browser.close`，与通道实现无关。
`chrome.ts` 里还有两处手写 CDP（关浏览器、读进程表）。它们是装配层动作，不属于通道。

判据：通道必须能在最小化窗口里工作。窗口全程不可见是本仓的硬判据。

判据：点击自己算几何中心再发鼠标事件，不用 Playwright 的稳定判据。
理由：等待上限因此可预期。实测数据见《最小化窗口里的实测结论》。

事实：最小化后 rAF 从每秒 60 帧降到每秒 2 帧，但没停。稳定判据仍能满足，
`locator.click()` 每次耗时约 1.8 秒。这条事实决定了上面那条判据是「更稳」而非「必需」。

判据：启动参数必须带四个反节流开关。取值写死在 `chrome.ts` 的常量里，调用方无法覆盖。

判据：零时长动画注入与自绘几何点击保留。开关管进程调度，注入管页面动画，两者不能互相替代。

详情见 `docs/refs/playwright/README.md`，决策见 ADR-0001。

### 5.1 内嵌 MCP

agent 需要一条不受固定动作约束的路。站点改版时，它要能自己看现场、自己点。

判据：MCP 与固定动作共享同一个浏览器上下文，不共享当前页。动作每次执行前校验页面身份。MCP 经 `/mcp` Streamable HTTP 提供（默认关闭）。

判据：MCP 默认关闭。关掉时进程不加载任何 MCP 工具定义。

判据：MCP 的工具调用必须留记录，落本次动作目录下的独立文件，不混进 Run 主记录。

决策见 ADR-0002。

## 5.2 控制台访问闸门

所有控制台动作经同一道闸门计数。计数单位是整页刷新、点击与输入。
纯 DOM 读取与 SSH 不计。10 分钟窗口与 3 秒间隔按域名；24 小时额度按域名加 Chrome profile。

限额数值以 [运维手册](OPERATIONS.md) 的「控制台访问额度」一节为准。

判据：

1. 闸门在服务进程内。MCP 经同一份状态文件与锁共享计数。
2. 超过 10 分钟窗口时等待窗口滑动；整页刷新之间不足 3 秒时等待。
3. 24 小时额度用满后自动使用操作上限冗余额度；到硬停线抛 `CONSOLE_ACCESS_BLOCKED`，退出码 2。
4. 许可额度 24 小时后过期，没用完作废。
5. 服务与守护共用服务持有的唯一控制台页面；守护每轮在页面租约内开会话、轮末关闭会话并还页，每轮只点刷新按钮，不整页刷新。

决策见 ADR-0003。

## 5.3 Web PTY

L5 服务提供 Web PTY：`GET /v1/instances/:instanceId/pty` 建立服务端直连实例的 SSH PTY，
`GET /terminal` 托管最小 xterm.js 页面。服务在进程内复用既有控制台凭据读取与 known-hosts 校验，
不启动外部进程；凭据只在内存中使用。会话注册表负责并发、空闲与最长存活限制，
关闭/错误/服务退出统一清理。执行模型是 Fastify + `@fastify/websocket` + `@fastify/static`。
协议与决策见 ADR-0006。

## 5.4 资源型 REST 与异步 Run

L5 服务提供资源型 REST（Profiles/Plans/Status/Runs/Instances/Teardown 等），
入口见 [docs/api.md](api.md)。所有入口共用 `src/app/` 应用用例层，不各写一套业务；
控制台动作仍经同一页面协调器与访问闸门。长任务 `POST /v1/runs` 同步解析计划并取得页面租约后
返回 202，后台用 AbortSignal 驱动引擎；取消通过 `POST /v1/runs/:runId/cancel` 请求并轮询终态，
Run 记录共享既有 `runs/<runId>.jsonc` 格式（仅追加可选失败/取消字段）。统一错误体保留
`DeploydeckError.code` 并映射 HTTP 状态。决策见 ADR-0007。

## 5.5 阶段 3：扩展能力与边界

阶段 3 在 REST 层补齐 creds（POST confirm + no-store，日志/错误/页面不含密码）、login（异步 job + 状态查询，可见窗口等待人工登录）、tunnel（服务端登记、仅回环监听/实例回环目标、超时与服务退出清理）、MCP（Streamable HTTP，默认随 `DEPLOYDECK_MCP=1` 关闭，复用既有工具边界与访问闸门，工具调用接入页面协调器）与 guards（状态/配置校验）。`ledger`/`plan extend` 保持未实现占位。安全取舍见 ADR-0008。

## 5.6 阶段 4：去 CLI 收口

阶段 4 删除 `src/cli/**`、CLI 依赖/构建产物与旧 `POST /v1/exec`，共享依赖迁到 `src/app/dependencies.ts`，
守护循环迁到 `src/app/{idle-guard,plan-guard}.ts`；原 CLI 能力全部由 REST/Web PTY 承接，guard 单轮排障由
`POST /v1/guards/{plan-guard,idle-guard}/run` 保留。`e2e` 套件直接使用 provider/SSH 模块，不依赖 CLI。
决策见 ADR-0009。

## 5.7 Playwright trace 录制与回看（调试与复现）

控制台动作默认用 Playwright tracing 录制（`DEPLOYDECK_TRACE` 默认开启；`0` 关闭）。
录制挂在既有 CDP 浏览器上下文上，不新开浏览器、不调用 `Page.bringToFront`；证据落证据目录的 `traces/`
（`trace.zip` + `index.jsonl`），设置 `DEPLOYDECK_DEPLOY_DIR` 时归档到 `<部署目录>/traces/`
（`index.jsonl` 可提交，`raw/*.zip` 进 `.gitignore`）；超过 1 GiB 只在日志与 `/v1/health` 的
`traceStorageWarning` 中提示清理，不自动删除。开关/失败语义/状态布局见 ADR-0010 与 `docs/state-layout.md` 第 2.3 节。
原始 CDP 点击/输入用 `tracing.group` 补动作分组，其余由 Playwright 记录时间线、截图、DOM 快照、网络与控制台。
回看入口是本仓只读本地服务 `scripts/serve-trace.ts`（只监听 127.0.0.1、只打印 URL，不自动打开浏览器/窗口）与离线 `playwright trace` CLI；自动验证一律 headless。本版不做对真实控制台的动作重放、HAR 回放与视频。

## 5.8 服务页面持久化与重复页回收

服务页面 id 持久化在 `<状态目录>/console/service-page.json`（`docs/state-layout.md` 第 2.4 节）；
冷启动或 id 失效时优先认领专用 Chrome 内已有的 AutoDL 控制台标签页，地址不同才导航。
服务启动与 `POST /v1/pages/cleanup` 在页面租约内只回收控制台域名、非当前服务页的重复标签页
（支持 `dryRun`），不动其它域名页面。**所有控制台动作统一经常驻服务执行，禁止绕开服务另起会话开页。**

## 6. 术语

| 术语 | 含义 |
|---|---|
| 实例 | provider 上被创建出来的计算资源。AutoDL 里是控制台的一台容器实例。 |
| Profile | 部署配置。它规定规格优先级、使用时长、预算上限、失败策略。 |
| Project | 被部署的项目。它只有 `id`：引擎不执行任何使用者的命令，所以清单不承载目录与命令。 |
| Plan | 一次授权窗口。它给出一段可用时长和预算额度。 |
| Run | 计划下的一次执行。它记录每一步的结果。 |
| 实例 ID | 实例在 provider 里的标识。内部一律用它关联，不用实例名。 |

## 7. 与仓库的关系

deploydeck 是一个独立仓库。

它当前以 git submodule 形式挂在主仓的 `apps/supportProject/deploydeck`，只为了方便开发期同目录修改。

它不进入主仓的 pnpm workspace。它有自己的依赖与锁文件。
