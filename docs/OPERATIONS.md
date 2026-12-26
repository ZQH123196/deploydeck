# deploydeck 操作手册

本文供外部项目的人员与 agent 使用。读完本文即可操作 deploydeck，不需要读 deploydeck 源码。
精确字段、状态码与错误体见 [REST / HTTP API](api.md)；决策见各 ADR。

> 阶段 4 已删除全部 CLI 与旧 `POST /v1/exec`（见 [ADR-0009](adr/0009-remove-cli-and-legacy-exec.md)）。
> 唯一操作入口是常驻服务的 HTTP REST、MCP Streamable HTTP 与 Web PTY（WebSocket）。

## 1. 这个工具做什么

deploydeck 是一个部署工具箱，不是全自动部署器。它只负责两件事：操作机器，以及提供自动连接到部署机的 TTY。

凡是动态行为——装环境、拉代码、起服务、排查——全部由使用者自己决定和执行。全自动不是本工具的性质：要全自动，由 agent 操作这个工具箱来实现，agent 能判断某个动作成没成、要不要重连、下一步做什么。

它把一次云端实例获取收敛成一条链路：

```text
申请计划 → 获取实例 → 等 SSH 就绪 → 设置平台定时关机 → 结束
```

三件事由它保证：

1. 没有计划不得开机或克隆。计划写明可用时长与预算上限。
2. 实例到手后自动设置平台定时关机。到点平台关停实例，不依赖 deploydeck 进程存活。
3. 每一步留日志与账本。实例销毁后，现场仍在本机。

装环境、拉代码、起服务不在链路里。它们由使用者自己在实例上执行，见 §2.4。

判据：run 成功只保证「实例已获取、SSH 已就绪（`ssh-ready` 步骤通过）」。它不保证业务服务可用。
引擎不在实例里执行任何使用者的命令。连通性探测归独立动作 `probe`，见 §5.9。

deploydeck 不构建业务依赖镜像内容，但支持对已有实例保存/查询私有镜像，并支持用私有镜像创建容器实例Pro。它不管本地部署、不替代 AutoDL 控制台。

### 1.1 六个名词

| 名词 | 一句话含义 |
|---|---|
| 部署配置（Profile） | 一个场景怎么取实例：实例名、算力规格优先级、开机形态、时长、预算、失败策略 |
| 项目清单（Project） | 项目标识与闲置停机规则。它不承载任何要引擎执行的文本 |
| 计划（Plan） | 一次授权窗口：能用多久、最多花多少 |
| 执行（Run） | 计划下的一次实例获取动作，含逐步日志 |
| 实例 | AutoDL 控制台里的一台容器实例 |
| 账本 | 一行一个实例生命周期：规格、起止时刻、单价、金额 |

完整术语见 [术语表](../GLOSSARY.md)。

## 2. 外部项目接入：准备两个文件

deploydeck 不认识任何具体项目。接入一个项目只需在配置目录放两个 JSONC 文件。
被部署的仓库里不需要放任何脚本。

### 2.1 配置目录

| 目录 | 默认位置 | 谁写 |
|---|---|---|
| 配置目录 | `~/.config/deploydeck` | **人写，机器只读** |
| 状态目录 | `~/.local/state/deploydeck` | 机器写 |

```text
<配置目录>/
├── projects/<projectId>.jsonc    项目清单，一个项目一份
└── profiles/<profileId>.jsonc    部署配置，一个场景一份
```

判据：deploydeck 不会改写配置目录里的文件。状态目录不得放在配置目录内。

### 2.2 项目清单 `projects/<id>.jsonc`

| 字段 | 必填 | 含义 |
|---|---|---|
| `id` | 是 | 项目标识。文件名去掉 `.jsonc` 必须等于它 |
| `idleShutdown` | 否 | 有卡机闲置停机规则，见 2.2.1。不写即本项目不参与闲置停机 |

```jsonc
{
  "id": "my-project",
  "idleShutdown": {
    "apps": ["my-service"],
    "idleMinutes": 15
  }
}
```

判据：

1. 项目清单只承载「这是什么项目」与闲置停机规则，不承载实例内目录、也不承载要引擎执行的文本。
2. `workdir` 与 `healthCheck` 已删除。写进去不报错，但引擎不读它们。
3. 服务是否起来、怎么查，由使用者自己判断：经 `POST /v1/instances/:instanceId/exec` 或 Web PTY 跑自己的检查。

#### 2.2.1 `idleShutdown`：有卡机闲着就停机

有卡机开着但应用没在干活，按小时计费照走。实测 RTX PRO 6000 单价 8.3 元/时，空转 15 分钟就是 2.1 元。
idle-guard 循环专门收这笔钱。

| 字段 | 必填 | 含义 |
|---|---|---|
| `apps` | 是 | 属于本项目的 pm2 应用名。整名相等算命中；应用名以「它 + 连字符」开头也算 |
| `idleMinutes` | 是 | 这些应用连续多少分钟没有新日志就停机 |

**只动归属明确的机器。** 归属链是：控制台实例名 → 部署配置的 `instanceNamePattern` → 配置的 `project` → 项目清单的 `idleShutdown`。链上任何一环缺失，这台实例就不归它管：不连 SSH、不读 pm2、不停机，报告里也不会出现它们。

**只动有卡机。** 无卡机单价可忽略，不归它管。
**证明不了就不动。** 读不到 pm2 列表、读不到日志时间、实例上没有本项目应用，一律不停机，只在报告里写 `skipped-unreadable` 或 `skipped-no-project-app`。
**一台机命中两个项目时按各自的限制判。** 每个项目都超过自己的分钟数才停机；任何一项还在写日志就保留。

巡检间隔是 5 分钟，所以实际停机时刻会晚于「刚好 15 分钟」，最晚约 20 分钟。
人工排查单轮可调用 `POST /v1/guards/idle-guard/run`（会真实执行停机动作，按写接口对待）。
本项目源码/构建改动之后必须重启常驻服务：`pm2 restart deploydeck-service`。

### 2.3 部署配置 `profiles/<id>.jsonc`

| 字段 | 必填 | 含义 |
|---|---|---|
| `id` | 是 | 配置标识。文件名去掉 `.jsonc` 必须等于它 |
| `project` | 是 | 引用项目清单的 `id` |
| `provider` | 否 | 控制面实现，缺省 `autodl`。当前只接入了 `autodl` |
| `instanceNamePattern` | 是 | 实例名。控制台已有同名实例时复用它，没有时用它创建 |
| `gpuPreference` | 是 | 算力规格优先级，左端最高。克隆时按它选主机，不跳档 |
| `regionPreference` | 否 | 地区优先级，空数组表示不限制 |
| `powerOnMode` | 否 | 开机形态：`gpu`（缺省）或 `no-gpu` |
| `cloneDataDisk` | 否 | 克隆时是否一起拷贝数据盘，缺省 `true` |
| `cloneSourceInstanceName` | 否 | 克隆源实例的名字或 ID。走克隆路径时必须有 |
| `ttlMinutes` | 是 | 计划默认可用分钟数 |
| `budgetCapYuan` | 是 | 计划默认预算上限，单位元 |
| `onDeployFailure` | 否 | `keep-container`（缺省值）或 `destroy-container` |

```jsonc
{
  "id": "my-project-dev",
  "project": "my-project",
  "provider": "autodl",
  "instanceNamePattern": "my-project-dev",
  "gpuPreference": ["v-32g-p", "5090-p"],
  "regionPreference": [],
  "powerOnMode": "no-gpu",
  "cloneDataDisk": true,
  "cloneSourceInstanceName": "my-project-dev",
  "ttlMinutes": 60,
  "budgetCapYuan": 6,
  "onDeployFailure": "keep-container"
}
```

`gpuPreference` 可以是 AutoDL 算力规格 id 或选主机页显示名。已收录 id：

| 规格 id | 选主机页显示名 |
|---|---|
| `v-48g` | vGPU-48GB |
| `v-32g-p` | vGPU-32GB |
| `5090-p` | RTX 5090 |
| `pro6000-p` | RTX PRO 6000 |
| `v-48g-350w` | vGPU-48GB-350W |
| `h800` | H800 |
| `4090D` | RTX 4090D |

表外取值原样当作页面型号名匹配。匹配失败时 deploydeck 报错并列出页面可选型号，不猜。

### 2.3.1 `powerOnMode`：开发测试用无卡，需要算力才用有卡

| 取值 | 行为 | 代价 |
|---|---|---|
| `gpu` | 租用算力开机。主机没有空闲 GPU 时开不了机，引擎改走克隆 | 贵 |
| `no-gpu` | 无卡模式开机。不占 GPU，主机没有空闲 GPU 也能开机 | 便宜，几乎可忽略 |

判据：

1. 开发与测试环境写 `no-gpu`；真的需要算力时才写 `gpu`。
2. 引擎不会自行降级到无卡模式，也不会从无卡模式升到有卡模式。
3. 实例已经以有卡形态运行时，run 不会为了走无卡模式去关机重开。它报错要人决定。
4. 要在一台已有实例上换形态，调用 `POST /v1/instances/:instanceId/switch`，请求体 `{ "mode": "gpu" | "no-gpu" }`。

有卡开机不是每次都能成：按量计费实例关机后 GPU 已释放给其他主机。开机或切换有卡失败返回 `POWER_ON_FAILED`，错误消息末尾给下一步：先通过 `POST /v1/plans/:planId/teardown` 销毁实例，再用 `POST /v1/runs` 带 `profileId` + `createPlan: true` 新建计划并克隆；原地重试或等待都拿不到卡。

### 2.3.2 `onDeployFailure`：部署失败后容器怎么办

`onDeployFailure` 只管容器，不管代码。

| 取值 | 部署失败后 |
|---|---|
| `keep-container` | 容器保留，实例停机。人可进去查现场。到计划过期时由 plan-guard 销毁。 |
| `destroy-container` | 当前与 `keep-container` 行为相同：保留容器并停机，不自动销毁。 |

判据：自动判定失败只停机止损，不销毁容器。销毁入口只有 teardown 端点一条。

### 2.4 哪些事引擎不做

run 只做三件事：获取实例（开机复用或克隆）、等 SSH 就绪、设置平台定时关机。
它不碰实例里的代码与环境，也不在实例里执行任何命令。装环境、拉代码、起服务都由使用者经 `exec` 或 Web PTY 完成。

| 这件事 | 入口 |
|---|---|
| 装环境（系统包、运行时、依赖） | `POST /v1/instances/:id/exec`，或 Web 终端 `/terminal?instance=<id>` |
| 拉代码、切版本、构建产物 | 同上 |
| 起服务、改配置、导入数据 | 同上 |

推荐顺序：

1. `POST /v1/runs` 并轮询到 `state: "succeeded"`。此时实例已开机、SSH 已连通。
2. 用 `exec` 或 Web PTY 执行自己的环境准备与启动命令。
3. 执行自己的验证命令，确认业务服务真的可用。
4. 收工 `POST /v1/plans/:planId/teardown`。

单条命令：

```bash
curl -sS -X POST http://127.0.0.1:8787/v1/instances/<instanceId>/exec \
  -H 'content-type: application/json' \
  -d '{"command":"cd /root/my-project && npm ci","timeoutSeconds":600}'
```

判据：

1. 命令包进交互 shell 执行（远端收到 `bash -ic '<原文>' 2>/dev/null`），环境与交互终端一致。
2. 一条命令超时默认 600 秒（可传 1–600 秒）；超时/会话断开时 `exitCode: null`、`timedOut` 或 `transportFailure` 给出说明；远端非 0 退出码原样返回结构化结果，不包成 HTTP 错误。
3. 完整输出落 `logPath`（`<状态目录>/shell/<instanceId>/command.log`）。装环境、下载模型这类可能超过 600 秒的任务用 Web PTY。
4. 使用者自己保证脚本幂等；业务服务是否就绪用使用者自己的判据确认。

### 2.5.1 私有镜像与容器实例Pro（2026-12-18 增加，纯控制台网页自动化）

当前镜像与 Pro 操作实现只走 AutoDL 控制台网页真实点击/表单/DOM 读取，**不调用非官方/内部接口**（控制台内部 JSON API、页面内 localStorage token fetch、抓包/页面内 fetch）。deploydeck 自身 REST 入口保持不变并已纯网页化。

> **平台操作口径（2026-12-21 主人澄清）**：禁止的是非官方或内部接口；主人明确给出的官方 **Instance Pro API**（https://www.autodl.com/docs/instance_pro_api/）**允许使用**，2026-12-21 已用该官方 API 执行 Pro 实例关机与释放。日常镜像/Pro 创建与开关机仍优先控制台网页；使用官方 API 时保留 deploydeck 自身 REST 入口，不删除自身接口。

- `GET /v1/images`：打开 `/console/image` 读取「我的镜像」表格 DOM（UUID、名称、大小、状态、基础镜像、创建时间、缓存地区）；状态中文归一为 `finished/saving/failed/unknown`。
- `GET /v1/images/:imageUuid`：同上列表查找；不存在 404 `IMAGE_NOT_FOUND`。
- `POST /v1/images`：对已关机实例保存新镜像。请求体 `{ "instanceId": "...", "name": "...", "wait": false, "timeoutSeconds": 600 }`。网页路径：目标实例列表页（标准或 Pro 按实例 ID 前缀自动选择）→ 目标行「更多」→「保存镜像」→ 对话框填写镜像名称并点击「确定」→ 在 `/console/image` 表格轮询新镜像出现。`wait: true` 等待到 finished，失败/超时返回 `IMAGE_SAVE_FAILED`/`IMAGE_SAVE_TIMEOUT`；不覆盖已有镜像名（`IMAGE_NAME_EXISTS`）。
- `POST /v1/images/:imageUuid/wait`：等待已发起保存的镜像完成（`timeoutSeconds` 可选，默认 600），轮询网页镜像列表。
- `POST /v1/pro/instances`：用私有镜像创建容器实例Pro。请求体 `{ "imageUuid": "...", "instanceName": "...", "region": "westDC3", "waitForRunning": false, "waitForNoGpu": false, "machineCudaV": 120 }`（region 省略默认 `westDC3` 即西北B区，其他值拒绝；machineCudaV 传 130 表示 CUDA 大于等于 13.0）。纯网页流程：先读 `/console/image` DOM 将 `imageUuid` 映射为镜像名称；Pro 列表页点击「租用新实例」进入 `/create/pro`；点击选择「西北B区」；逐个点击空闲>0 的 GPU 型号读取配置费用，选择最便宜型号/规格；确认 GPU 数量 1、30GB 基础系统盘、按需选择 CUDA；点击「我的镜像」并在下拉中选中镜像名称；点击「创建并开机」；在 Pro 列表页按新实例 ID 确认出现并校验地区文字「西北B区」，可选用「设置名称」改名。无可用型号返回 `PRO_CAPACITY_UNAVAILABLE`。响应含实例 ID/名称/区域/型号/规格/单价/候选列表/镜像名与记录文件 `recordPath`（状态目录 `pro/records/<instanceId>/create.json`；provider 返回实例后即写初始记录，后续等待/开关机失败仍保留记录；provider 返回前失败需到控制台核对）。
- **平台机制**：Pro 创建按钮只有「创建并开机」，创建后会先有卡运行。不要创建后立即关机：必须等创建后的有卡启动完全进入 `running` 并完成系统盘/SSH/依赖验证后，再用 `POST /v1/instances/:pro-id/power {"action":"off", "mode":"no-gpu"}`（网页点击目标行「关机」→确认）正常关机，再 `POST .../power {"action":"on","mode":"no-gpu"}`（网页点击目标行「更多」→「无卡模式开机」→确认）。2026-12-18 07:15 前「Pro 无卡是平台问题」的结论已撤回：当时混用了 deploydeck REST、手工 curl 与页面内 token fetch 调用控制台内部接口；主人随后手动在控制台网页用同一私有镜像验证 Pro 有卡/无卡均正常。纯网页重试记录见 `docs/refs/autodl/pro-web.md` 与证据目录。若关机后再开机出现「已关机 开机异常」，见 §10.7 处理建议（平台暂时性现象，可等约 5 秒后重试，无卡模式可成功）。
- **镜像边界**：AutoDL 保存镜像只包含系统盘；标准容器实例的数据盘 `/root/autodl-tmp` 不进入镜像。容器实例Pro 没有数据盘，`/root/autodl-tmp` 只是系统盘上的普通目录（更换镜像/重置系统默认保留其内容）。项目源码运行时从 GitHub 克隆，模型放文件存储（`/root/autodl-fs/models`，Pro 也可见共享网盘），依赖环境放系统盘（例如 `/opt/deploydeps/<project>`），新实例通过项目目录 `.venv` 软链复用依赖。

### 2.5 接入检查清单

1. 配置目录里放好 `projects/<id>.jsonc` 与 `profiles/<id>.jsonc`。
2. 项目清单 `id` 与 Profile 的 `project` 字段一致。
3. 服务是否起来、怎么查，已经写好在实例上能跑通的形态，接入时经 `exec` 执行。
4. 控制台里有一台**已关机**实例，名字或 ID 等于 `cloneSourceInstanceName`。它是克隆模板。
5. 环境准备与启动命令已经写好在实例上能跑通的形态，接入时经 `exec` 或 Web PTY 执行。
6. `GET /v1/profiles` 返回 200，确认配置能被解析；配置有错时返回 400 且不做任何控制台动作。

## 3. 构建与安装

deploydeck 当前不发 npm 包。从源码构建：

```bash
git clone https://github.com/ZQH123196/deploydeck.git
cd deploydeck
pnpm install
pnpm build
```

要求 Node.js 22 或更高。构建产物入口是 `dist/service/main.js`，不再产出 `dist/cli`。

## 3.1 常驻服务

由 pm2 托管，监听 `127.0.0.1:8787`。所有动作共用一个控制台页面，一次只跑一条；页面归服务所有。
服务页面 id 持久化在 `<状态目录>/console/service-page.json`：重启或崩溃后再启动会优先认领已有的
AutoDL 控制台标签页（地址不同才导航），不会每次重建留下重复标签页。服务启动时与
`POST /v1/pages/cleanup` 会回收专用 Chrome 内多余的 AutoDL 控制台标签页（只限控制台域名、非当前服务页，
支持 `dryRun`）；其它域名与日常浏览器不碰。**单入口约定：所有控制台动作统一经 deploydeck 常驻服务执行，
不要绕开服务另起脚本或会话打开控制台标签页。**

```bash
pm2 delete deploydeck-guard deploydeck-idle-guard   # 旧的三应用形态，升级后删掉
pm2 start ecosystem.config.cjs    # 只有一个应用：service
pm2 restart deploydeck-service    # 重新 build 之后必须重启服务
pm2 stop deploydeck-service
curl -sS http://127.0.0.1:8787/v1/health
```

判据：

1. 同时只能有一个服务。第二个进程因端口被占用而拒绝启动。
2. 重新 build 之后不重启服务，跑的还是旧构建。
3. idle-guard 与 plan-guard 循环在服务进程内运行，没有独立守护进程。
4. idle-guard 常开。plan-guard 默认关；置 `DEPLOYDECK_PLAN_GUARD_ENABLED=1` 才启动，且必须同时配置余额阈值。
5. 服务只默认绑定 `127.0.0.1`；写请求带 `Origin` 时必须命中白名单，不带 `Origin` 的本机脚本放行。

## 3.2 控制台访问额度

服务对所有控制台访问统一计数。计数单位是整页刷新、点击与输入；纯 DOM 读取与 SSH 不计。
10 分钟窗口与 3 秒间隔按域名；24 小时额度按域名加 Chrome profile。

| 限制 | 值 |
|---|---|
| 10 分钟滑动窗口 | 100 次 |
| 整页刷新间隔 | 3 秒 |
| 24 小时滑动窗口 | 1000 次 |
| 操作上限冗余额度 | 基础额度的 50% |
| 硬停线 | 有效额度的 150% |

查看与追加额度：

```bash
curl -sS http://127.0.0.1:8787/v1/access/status
curl -sS -X POST http://127.0.0.1:8787/v1/access/permit
```

许可每次固定加 1000 次。端点不接受 `count`，带任何字段的请求体都会被拒绝（400）。许可额度 24 小时后过期。
到硬停线后不再发起新的控制台动作，返回 429 `CONSOLE_ACCESS_BLOCKED`；守护循环按 `retryAt` 退避。

## 4. 首次使用

### 4.1 登录控制台

```bash
curl -sS -X POST http://127.0.0.1:8787/v1/login
# 202 + Location: /v1/login/<loginId>
curl -sS http://127.0.0.1:8787/v1/login/<loginId>
```

它会启动一个**专用 Chrome** 窗口，打开 AutoDL 控制台，等人完成登录。job 异步执行，不阻塞服务。
登录完成后 `state: "succeeded"`；默认等待 300 秒（可用 `{ "timeoutSeconds": 1..3600 }` 调整），超时 `state: "timed_out"`、`error.code: "LOGIN_REQUIRED"`。

判据：

1. 专用 Chrome 使用独立 user-data-dir，与日常浏览互不干扰。
2. deploydeck 不填账号密码，也不自动输入；登录只由人完成。
3. 登录态保存在专用 Chrome 中。需要重新登录时再调用一次 `POST /v1/login`。
4. 未登录时其它需要控制台的动作返回 503 `LOGIN_REQUIRED`，不点任何按钮、不动任何实例。

### 4.1.1 Colab 子系统

Google Colab 使用独立的专用 Chrome（CDP `9358`、独立 profile、代理 `http://127.0.0.1:10808`）、官方 `google-colab-cli` 与官方 `/colab/ssh` 桥接实现；与 AutoDL 的 `9222` 页面协调器和 Plan/Run/账本分开。桥接脚本按 endpoint 读取官方 `list_assignments()` 的最新 proxy token，不调用会触发自动创建运行时的 `colab ssh -s` 分支。完整前置、REST 分卡、排队代理、海外机部署与两重验证停机见 [Google Colab 工作流手册](colab-workflow.md)。

```bash
curl -sS http://127.0.0.1:8787/v1/colab/usage
curl -sS http://127.0.0.1:8787/v1/colab/status
```

判据：

1. 启动期校验全部 Colab 环境变量；非法值抛 `ConfigError`，不静默回退。
2. Colab 状态只落 `<状态目录>/colab/`，SSH ControlMaster socket 落 `<状态目录>/colab/tunnels/`，禁止系统 `/tmp/`。
3. 服务退出时自动关闭 Colab 隧道、本地排队代理与活跃分卡任务；活跃任务取消或关闭时立即中止连接轮询并关闭驱动。
4. 只使用官方 CLI 与官方 SSH 通道，不引入第三方公网隧道。
5. 停机前先探测 CDP `9358`，离线时不启动 Chrome；每个验证轮次都重试未归零 endpoint 的官方 `colab stop`。

### 4.2 环境变量

| 变量 | 默认值 | 用途 |
|---|---|---|
| `DEPLOYDECK_CONFIG_DIR` | `~/.config/deploydeck` | 配置目录 |
| `DEPLOYDECK_STATE_DIR` | `~/.local/state/deploydeck` | 状态目录 |
| `DEPLOYDECK_CDP_PORT` | `9222` | 专用 Chrome 的 CDP 端口 |
| `DEPLOYDECK_CHROME_PROFILE_DIR` | WSL 下 `%LOCALAPPDATA%\deploydeck\chrome-profile`，其余 `<状态目录>/chrome-profile` | 专用 Chrome user-data-dir（WSL 必须落 Windows 本地磁盘） |
| `DEPLOYDECK_WINDOWS_PROFILE_ROOT` | `%LOCALAPPDATA%` | WSL 下 Chrome profile 的 Windows 根目录 |
| `DEPLOYDECK_CHROME_EXECUTABLE` | 按平台自动查找 | 专用 Chrome 的绝对路径 |
| `DEPLOYDECK_BALANCE_WARN_BELOW_YUAN` | 无 | 余额告警阈值，元（只有 plan-guard 需要） |
| `DEPLOYDECK_PLAN_GUARD_ENABLED` | `0` | 是否随服务启动 plan-guard |
| `DEPLOYDECK_SERVICE_HOST` | `127.0.0.1` | 服务监听地址 |
| `DEPLOYDECK_SERVICE_PORT` | `8787` | 服务监听端口 |
| `DEPLOYDECK_SERVICE_ALLOWED_ORIGINS` | 按实际端口的回环 Origin | WebSocket/REST 写请求 Origin 白名单，逗号分隔精确 Origin |
| `DEPLOYDECK_PTY_MAX_SESSIONS` | `4` | Web PTY 并发会话上限 |
| `DEPLOYDECK_PTY_IDLE_TIMEOUT_MS` | `600000` | Web PTY 空闲超时（毫秒） |
| `DEPLOYDECK_PTY_SESSION_TIMEOUT_MS` | `7200000` | Web PTY 单会话最长存活时间（毫秒） |
| `DEPLOYDECK_MCP` | 未设置（关闭） | 置 `1` 启用 `/mcp` Streamable HTTP |
| `DEPLOYDECK_TRACE` | `1`（默认开启） | 录制 Playwright trace；置 `0` 关闭（单测或特殊排查用） |
| `DEPLOYDECK_DEPLOY_DIR` | 未设置 | 部署目录与本轮本机证据目录；设置后 trace 归档到 `<部署目录>/traces/`（`index.jsonl` 与 `raw/*.zip`），teardown 前归档门禁在 `<部署目录>` 校验 sglang Decode 日志与采样 JSONL；未设置时 trace 落状态目录证据目录兜底布局（teardown 归档门禁因无法核验而默认阻断） |
| `DEPLOYDECK_TRACE_STORAGE_WARN_BYTES` | `1073741824`（1 GiB） | trace 目录占用告警阈值，字节。超过只提示清理，不自动删除 |
| `DEPLOYDECK_CONSOLE_INSTANCE_LIST_URL` | AutoDL 控制台实例列表默认地址 | 可选覆盖控制台实例列表页（Pro/容器实例两产品线不同） |
| `DEPLOYDECK_COLAB_CDP_PORT` | `9358` | Colab 独立专用 Chrome 的 CDP 端口（与 AutoDL `9222` 分开） |
| `DEPLOYDECK_COLAB_CHROME_PROFILE` | WSL 下 `C:\Users\ZQH12\AppData\Local\colab-web\chrome-profile`，其余 `<状态目录>/colab/chrome-profile` | Colab 专用 Chrome user-data-dir；WSL 下必须落 Windows 本地磁盘 |
| `DEPLOYDECK_COLAB_PROXY_URL` | `http://127.0.0.1:10808` | Colab 专用 Chrome 与本机官方 CLI 的代理地址（`http:`/`https:` URL） |
| `DEPLOYDECK_COLAB_CLI_BIN` | 存在时为 `/home/zqh/.local/bin/colab`，否则 PATH 中 `colab` | 官方 `google-colab-cli` 可执行文件路径 |
| `DEPLOYDECK_COLAB_URL` | `https://colab.research.google.com/` | Colab 网页端地址 |
| `DEPLOYDECK_COLAB_CLI_TIMEOUT_MS` | `60000` | 单次官方 `colab-cli` 命令超时（毫秒，正整数） |

判据：`DEPLOYDECK_BALANCE_WARN_BELOW_YUAN` 没有默认值。不配置时 plan-guard 启动即报错（`CONFIG_INVALID`，服务启动失败）。

### 4.3 控制台动作 trace 录制（默认开启）

正式部署默认录制 Playwright trace，方便关键时刻查验与复现。特殊排查或单测要关闭时设置
`DEPLOYDECK_TRACE=0` 后重启服务（`pm2 restart deploydeck-service --update-env`）。

部署目录关联（推荐）：启动服务时设置 `DEPLOYDECK_DEPLOY_DIR=<部署目录>`，所有动作的 trace 归档到
`<部署目录>/traces/`：

```text
<部署目录>/traces/
├── index.jsonl              轻量步骤索引（动作名、起止时刻、状态、相对路径、大小；脱敏）
└── raw/
    └── <traceId>-<label>.zip  Playwright trace（截图/DOM/网络/登录态，敏感）
```

- `traces/index.jsonl` 可提交进 git（只含动作名、时刻、状态、相对路径与 `sizeBytes`，不含敏感正文/Cookie）。
- `traces/raw/*.zip` 写入 `.gitignore`，严禁提交；含 DOM、截图、网络与控制台输出，按敏感证据保存。
- 未设置部署目录时保持状态目录兜底布局：每个动作证据目录下 `traces/index.jsonl` 与 `traces/<traceId>-<label>.zip`：
  - run：`<状态目录>/runs/<runId>/traces/`
  - 单动作：`<状态目录>/<动作名>/<instanceId>/traces/`（如 `power/`、`switch/`、`creds/`、`tunnel/`、`shell/`）
  - 只读/守护/会话：`status/console/traces/`、`balance/console/traces/`、`idle-guard/rounds/traces/`、`plan-guard/console/traces/`、`login/session/traces/`、`mcp/session/traces/`

**磁盘占用提示（> 1 GiB）**：每次录制落盘后与服务启动时会统计 trace 目录总字节数与文件数，超过 `1 GiB`
（可用 `DEPLOYDECK_TRACE_STORAGE_WARN_BYTES` 覆盖）时打 `console.trace.storage_warning` warning 日志。
同时 `GET /v1/health` 按需统计并在超阈值时返回 `traceStorageWarning`（含 `currentBytes`、`thresholdBytes`、
`tracePath`、`fileCount`、`zipCount`、`oldestZips`、`cleanupHint`；健康轮询不重复打 warning 日志）。
**只提示不自动删除**：请按提示手动只删最旧 zip（部署目录下为 `traces/raw/*.zip`），保留 `traces/index.jsonl`，
不要删整个 `traces/` 目录。

本机查看（不需要启动服务；**不自动打开浏览器或可见窗口**）：

```bash
# 图形回看：只启动本地只读服务并打印 URL，不调用系统 opener、不拉起任何浏览器窗口
./node_modules/.bin/tsx scripts/serve-trace.ts <部署目录>/traces/raw/<file>.zip
# 状态目录兜底布局：./node_modules/.bin/tsx scripts/serve-trace.ts <状态目录>/runs/<runId>/traces/<file>.zip
# 把打印出的 http://127.0.0.1:<port>/trace/index.html?... 地址复制到你自己的浏览器打开

# 命令行检查（离线，不启动浏览器）
pnpm exec playwright trace open <trace.zip>
pnpm exec playwright trace actions
pnpm exec playwright trace requests
pnpm exec playwright trace close
```

不要使用 Playwright 自带的 Trace Viewer 启动命令：它带端口/主机参数时会调用系统 opener，WSL 下通过
PowerShell `Start` 打开 Windows 默认浏览器；不带参数则会拉起 Playwright 自带可见 Chromium 窗口。
根因与防回归判据见 [ADR-0010](adr/0010-playwright-trace-recording.md)。

回看范围：时间线、截图、DOM 快照、网络、控制台与 `deploydeck click ...` 等动作分组。
不提供对真实控制台的动作重放；`playwright trace snapshot` 离线 DOM 查询需另装匹配的 Playwright headless 浏览器，
且只以 headless 运行（`--serve` 也只打印 URL）。自动验证一律 headless，不得打开用户浏览器或可见窗口。
录制失败只写入 `index.jsonl`（`traceStatus: "failed"`）与 error 日志，不改变原动作结果/错误。
trace 含 DOM/截图/网络，可能含登录态，按敏感证据保存；不自动删除，按健康接口/日志提示手动清理。

### 4.4 确认配置

```bash
curl -sS http://127.0.0.1:8787/v1/profiles
```

返回 `{ "profiles": [...] }`。配置有错时一次报完全部配置问题，不做任何控制台动作。

## 5. 一次完整的取实例流程

### 5.1 创建计划

```bash
curl -sS -X POST http://127.0.0.1:8787/v1/plans \
  -H 'content-type: application/json' \
  -d '{"profileId":"<profileId>","ttlMinutes":60,"budgetYuan":6}'
```

`ttlMinutes` 与 `budgetYuan` 可选，覆盖配置默认值。计划决定这次能用多久、最多花多少；**没有生效计划时运行请求拒绝开机或克隆**。
判据：计划创建不打开浏览器，只校验配置并落盘；平台定时关机时刻 = 计划过期时刻减 5 分钟（安全余量）。

### 5.2 执行

```bash
# 指定计划
curl -sS -X POST http://127.0.0.1:8787/v1/runs \
  -H 'content-type: application/json' \
  -d '{"planId":"<planId>"}'

# 或按配置查找生效计划（createPlan:true 才允许在零份生效计划时新建）
curl -sS -X POST http://127.0.0.1:8787/v1/runs \
  -H 'content-type: application/json' \
  -d '{"profileId":"<profileId>","createPlan":false}'
```

- `planId` 与 `profileId` 必须且只能给一个；`createPlan` 只能与 `profileId` 一起用。给 `profileId` 且存在多份生效计划时报 409 `PLAN_INVALID`；没有生效计划且未给 `createPlan: true` 同样报 409 `PLAN_INVALID`。
- 立即返回 `202` 与 Run 资源（`Location: /v1/runs/<runId>`），不等待 35 分钟执行结束；轮询 `GET /v1/runs/<runId>` 看 `state`、`steps` 与 `error`。取消用 `POST /v1/runs/<runId>/cancel`。
- 页面被占用返回 409 `CONSOLE_PAGE_BUSY`；可用 `GET /v1/pages` 查看标签页、`POST /v1/kill` 中止当前占用者。

run 的内部顺序：

```mermaid
flowchart TB
  A[校验计划] --> B{有可复用实例?}
  B -- 已运行 --> R[直接复用]
  B -- 已关机 --> C[开机]
  C -- 成功 --> R
  C -- 失败或无实例 --> D{有克隆源?}
  D -- 有 --> E[按 gpuPreference 选主机克隆]
  D -- 无 --> Z1[报错, 不做任何动作]
  E --> R
  R --> F[等 SSH 就绪]
  F --> G[读单价, 复核预算与余额]
  G -- 超限 --> Z2[停机保留实例, failed/stray]
  G -- 通过 --> H[设置平台定时关机]
  H --> OK[succeeded]
  H -- 任一步失败, 且实例已到手 --> M{停机}
  M -- 成功 --> N[run 记 stray, 计划转 stopped-pending-settlement]
  M -- 失败 --> O[run 记 stray, 计划转 escalated]
```

判据：

1. 先开机，开机失败才克隆。开机是秒级，克隆是分钟级，克隆还消耗每日配额（10 次）。
2. 实例名重复时报错并列出全部同名实例 ID，不猜该用哪一台。
3. 克隆前检查当日剩余次数。次数为 0 时报错，建议改用开机复用。
4. 单价只从控制台读取。读不到就打警告跳过，不影响执行结论。与上次观测偏差超过 20% 时记 warn 日志，不停机、不阻断。
5. 预算或余额不足时**只记 warn 日志**。不停机、不改计划状态、不阻止任何后续步骤。钱的事实交给人判断。
6. 成功时实例**继续运行**。run 不等同于「部署完就关机」。
7. run 不在实例里执行任何命令；要确认连通性用 `POST /v1/instances/:id/probe`（§5.9）。

### 5.3 查看状态

```bash
curl -sS http://127.0.0.1:8787/v1/status
```

输出：生效计划、绑定实例、实例当前状态、单价、累计花费、账本摘要。没有生效计划时不打开控制台。

### 5.4 收工

```bash
# 前提：本轮 sglang Decode 原始日志与采样 JSONL 已归档到 DEPLOYDECK_DEPLOY_DIR。
# 缺归档时显式确认：加 -H 'content-type: application/json' -d '{"confirmReleaseWithoutArchive":true}'
curl -sS -X POST http://127.0.0.1:8787/v1/plans/<planId>/teardown
```

执行顺序：销毁容器 → 确认实例从控制台列表消失 → 写账本 → 计划转 `closed`。

判据：

1. 终态判据是「实例从列表消失」，不是「释放请求返回成功」。
2. 未确认消失时计划转 `ESCALATED` 并返回 409 `INSTANCE_NOT_GONE`，不自动重试；此时钱可能还在烧，必须人工去控制台确认。
3. 同一实例生命周期只写一行账本。重复 teardown 不重复记账，已关闭计划返回 409 `PLAN_INVALID`。
4. run 失败收尾并确认实例已停机时也会写一行账本，此时再做 teardown 不新增行（输出 `settledBeforeThisRun: true` 与 `accountedStoppedAt`）。
5. **释放前归档门禁默认 Fail Fast**：本机证据目录（`DEPLOYDECK_DEPLOY_DIR`）里必须已归档本轮 `sglang` Decode 原始日志与采样 JSONL。缺失时在任何控制台动作前返回 409 `EVIDENCE_MISSING`，拒绝直接释放。确需带缺口释放时，请求体显式传 `{"confirmReleaseWithoutArchive":true}`；也可传 `archive` 明确列出相对路径：

```bash
curl -sS -X POST http://127.0.0.1:8787/v1/plans/<planId>/teardown \
  -H 'content-type: application/json' \
  -d '{"archive":{"sglangDecodeLogPaths":["logs/sglang-decode.log"],"samplerJsonlPaths":["usage/tts.jsonl","usage/fa.jsonl"]}}'
```

### 5.5 计划层守护

```bash
DEPLOYDECK_PLAN_GUARD_ENABLED=1 DEPLOYDECK_BALANCE_WARN_BELOW_YUAN=20 pm2 restart deploydeck-service
```

生产形态下服务进程每 5 分钟跑一轮，做三件事：

1. 过期的生效计划：销毁绑定实例，确认消失后记账并关闭计划。
2. 超预算的计划：销毁并关闭。
3. 读账户余额，低于阈值时告警。没有生效计划时改为每小时读一次。

人工排查单轮：

```bash
curl -sS -X POST http://127.0.0.1:8787/v1/guards/plan-guard/run
curl -sS -X POST http://127.0.0.1:8787/v1/guards/idle-guard/run
```

单轮接口会真实执行守护动作（过期/超预算销毁、闲置停机），需要页面租约；返回 `{ "report": ... }`。
`GET /v1/guards` 只读报告配置/状态（plan-guard 默认关闭、idle-guard 项目配置、余额阈值/项目校验错误）。

判据：

1. 浏览器连不上时降级为告警，进程不退出，已有实例不受影响。
2. 控制台访问硬停不降级：按 `retryAt` 退避；给不出时刻时 1 小时后重查。
3. plan-guard 只处理计划。它不扫描实例列表，也不关机任何不在计划里的实例。
4. 默认不启用。首次启用先调用 `POST /v1/guards/plan-guard/run` 确认它读到的计划、实例与余额与人工看到的一致。
5. `plan-guard` 的过期/超预算自动销毁是财务止损兜底，刻意不经过 teardown 归档门禁；该守护默认关闭。启用前请在计划到期前完成本轮 `sglang` Decode 日志与采样 JSONL 归档，避免自动销毁后缺少证据。

不做第三层兜底：plan-guard 不扫描「运行中但没有生效计划」的实例。这类实例会一直计费，必须人工处理（`POST /v1/instances/<instanceId>/power` 带 `{ "action": "off" }`）。判据与后果见 [计划、预算与关机](plan-and-budget.md) 第 5.2 节。

### 5.9 探测这台机器能不能连上

```bash
curl -sS -X POST http://127.0.0.1:8787/v1/instances/<instanceId>/probe
```

只回答一个问题：这台实例能不能连上并执行一条命令。返回 `{ "instanceId": "...", "reachable": true, "durationMs": 12 }`。

判据：

1. 执行一条引擎写死的命令（`true`），超时 30 秒，不读任何配置。
2. 只连**运行中**的实例。已关机返回 409 `INSTANCE_NOT_RUNNING`，不开 SSH 连接。
3. 不建计划、不读单价、不设定时关机、不写账本、不改实例状态。不校验计划，计划外手工开机的实例照样能 probe。
4. 连接失败、超时、退出码非 0 返回 502 `PROBE_FAILED`。
5. 证据目录 `<状态目录>/probe/<instanceId>/`。
6. 它不回答「服务起来没有」。服务是否就绪用使用者自己的判据确认，见 §6。

### 5.10 取实例的入口地址

```bash
curl -sS http://127.0.0.1:8787/v1/instances/<instanceId>/addresses
```

平台每次克隆都给出新的公网域名。要把域名写进调用方配置时，按当次实例取，不要沿用上一次的。

判据：

1. 地址取自实例自身环境变量，不取自控制台页面。只连**运行中**的实例（已关机 409 `INSTANCE_NOT_RUNNING`）。
2. 端口取自变量名：`AutoDLService<端口>URL` 的端口就是变量名里的数字；通用 `AutoDLServiceURL` 按 6006 记。
3. 读不到地址返回 502 `ADDRESSES_UNAVAILABLE`，不返回空列表；面板 token 等其它变量不进输出。
4. 证据目录 `<状态目录>/addresses/<instanceId>/`；`services` 按端口升序。

### 5.11 部署门禁（开 GPU / 派发 / 释放前）

三个可复用门禁都走 REST，默认 Fail Fast；不满足条件直接返回错误，不降级、不静默放行。字段与响应见 [REST / HTTP API](api.md) §7.7。

1. **零云费前置门禁（开 GPU 前）**：`POST /v1/gates/local-health`，传本机 `trans_app` 地址 `baseUrl`（仅允许 `127.0.0.1` / `localhost` / `::1`，禁止 userinfo）与可选 `preset`（非空、不能是 `.`/`..`、不含 `/` 或 `\`）；参数非法返回 400 `CONFIG_INVALID`。`/health` 或指定 preset 非 200（含 3xx，不跟随重定向）返回 409 `HEALTH_CHECK_FAILED`。
2. **公网双 200 探活门禁（派发前）**：先 `GET /v1/instances/:id/addresses`，把实时 `services` 传给 `POST /v1/gates/public-openapi`。从本机逐一探测 TTS `6006/openapi.json` 与 FA `6008/openapi.json`，任一非 200 返回 409 `HEALTH_CHECK_FAILED`，不得派发。
3. **5s 采样器与 sglang 日志门禁（派发前，实例内）**：`POST /v1/gates/dispatch-evidence`，传 `instanceId`、`samplerJsonlPaths`（如 `/root/autodl-tmp/deploy-usage/tts.jsonl`）与 `sglangLogPaths`（如 `/root/.pm2/logs/sglang-omni-out.log`）。经既有 SSH 数据面只读检查文件存在、可读且非空；缺失返回 409 `EVIDENCE_MISSING`，不得派发。
   - 可选 FA→TTS 跨机门禁：同时传 `faInstanceId` 与 `ttsPublicOrigin`（实时 TTS 公网 origin，只写 `scheme://host[:port]`，如 `https://tts.example:8443`），需要时加 `requireAllowPrivateIps: true`。任 FA 字段传入即触发检查；缺 `faInstanceId` 或 `ttsPublicOrigin`、非法 origin、相对 `faAlignEnvPath` 等返回 400 `CONFIG_INVALID`。四个 FA 字段均不传时行为不变。
   - FA 机只读核对 alignServer 的 `.env`（默认 `/root/projects/alignServer/.env`，可用 `faAlignEnvPath` 覆盖绝对路径）：`AUDIO_URL_ALLOWED_ORIGINS` 按逗号切分归一化后必须精确包含 `ttsPublicOrigin`，`requireAllowPrivateIps: true` 时 `AUDIO_URL_ALLOW_PRIVATE_IPS` 必须为 `1`/`true`/`yes`/`on`（大小写不敏感、去空白）；缺失、为空、不匹配或值不合要求返回 409 `EVIDENCE_MISSING`。
   - FA 机内部只读探测 `<ttsPublicOrigin>/openapi.json`：超时 10 秒且不跟随重定向，非 HTTP 200、超时、连接失败或 curl 非零退出返回 409 `HEALTH_CHECK_FAILED`，消息带探测 URL 与观测状态；`.env` 核对失败时不探测。
   - 脱敏：`.env` 只在 FA 机内解析并输出状态标记，远端命令、错误消息与证据日志（`<状态目录>/gates/<faInstanceId>/dispatch-evidence-fa.log`）不出现 `.env` 明文或密钥。成功响应附带 `faCheck`（字段见 [REST / HTTP API](api.md) §7.7）。
4. **归档门禁（释放前）**：见 §5.4。`DEPLOYDECK_DEPLOY_DIR` 指向本轮证据目录；未显式给路径时按内容识别其中的 sglang Decode 原始日志（`*.log`/`*.txt`）与采样 JSONL（`*.jsonl`，首行需含 `role` 与 `gpu_util`，依据 trans_app `deploy-usage-sampler.sh` 固定输出字段），跳过 `traces/`。

## 6. 进容器

### 6.1 交互式终端（Web PTY）

浏览器打开 `http://127.0.0.1:8787/terminal?instance=<instanceId>`（也可在页面顶部输入实例 ID）。
页面用 xterm.js + FitAddon，键盘输入与窗口尺寸同步到远端，状态栏显示连接状态与远端退出码。

判据：

1. WebSocket 入口为 `GET /v1/instances/:instanceId/pty`，升级前校验 Origin 白名单；服务默认只监听 `127.0.0.1`。
2. 凭据由服务进程内经既有控制台上下文、`readSshCredentials` 与 known-hosts 读取；密码只在内存里使用，不落盘、不进日志、不进错误、不出现在页面。
3. 只连运行中实例，不自动开机，不校验计划。
4. 会话只在内存中登记；页面关闭、socket 错误、远端退出、超限或服务退出都会关闭远端 PTY。
5. 默认并发 4 条、空闲 10 分钟、最长 2 小时；可用环境变量覆盖。
6. 协议帧、错误码与退出码语义见 [ADR-0006](adr/0006-web-pty-service.md)。

### 6.2 用一条命令执行（无 PTY）

```bash
curl -sS -X POST http://127.0.0.1:8787/v1/instances/<instanceId>/exec \
  -H 'content-type: application/json' \
  -d '{"command":"cd /root/my-project && git fetch && git checkout -f <sha>","timeoutSeconds":600}'
```

走 SSH 数据面的 `exec` 通道，跑完这一条命令并返回结构化结果（`exitCode`、`timedOut`、`stdoutTail`、`stderrTail`、`bytes`、`durationMs`、`logPath`、`transportFailure`）。

判据：

1. 命令包成 `bash -ic '<原文>' 2>/dev/null` 在远端执行，环境与交互终端一致；单引号按 shell 规则转义。
2. 超时默认 600 秒（可传 1–600）；远端非 0 退出码/超时**不包装成 HTTP 错误**，按结构体返回。
3. 完整输出落 `<状态目录>/shell/<instanceId>/command.log`。
4. 实例不在运行中返回 409 `INSTANCE_NOT_RUNNING`；SSH 失败返回 502 `SSH_*`。主机密钥变化返回 `HOST_KEY_CHANGED`（409/相应错误码，按状态映射）。

### 6.3 终端不改任何状态

| 项 | 终端/exec 是否改变 |
|---|---|
| 计划状态 | 否 |
| 执行记录 | 否 |
| 账本 | 否 |
| 实例开关机状态 | 否 |

判据：开终端不等于开始计费，关终端不等于结束计费。计费只跟实例是否存在有关。用完必须自己处理实例：teardown 或等平台定时关机。

### 6.4 安全边界

1. 密码取自控制台 SSH 登录列，只用一次。不落盘、不进日志、不进错误消息。
2. 主机密钥指纹照样校验。首次记录，变化即 `HOST_KEY_CHANGED`，不自动更新。
3. Web PTY 输出直接进浏览器，不写日志。
4. 需要明文凭据时用显式凭据端点：

```bash
curl -sS -X POST http://127.0.0.1:8787/v1/instances/<instanceId>/credentials \
  -H 'content-type: application/json' \
  -d '{"confirm":true}'
```

仅 `POST`、严格 `{ "confirm": true }`、不接受查询参数；响应头带 `Cache-Control: no-store, no-cache, must-revalidate`、`Pragma: no-cache`、`Expires: 0`、`X-Content-Type-Options: nosniff`、`Vary: Origin`。跨站 Origin 被 403 拒绝；密码不写日志/错误/URL/终端页。

## 7. HTTP 接口速查

完整字段见 [REST / HTTP API](api.md)。

| 方法 | 路径 | 作用 | 需要控制台 |
|---|---|---|---|
| `GET` | `/v1/health` | 服务状态/pid/版本/启动时刻/trace 占用告警 `traceStorageWarning` | 否 |
| `GET` | `/v1/profiles` | 列出全部部署配置 | 否 |
| `POST` | `/v1/plans` | 创建计划（授权窗口） | 否 |
| `GET` | `/v1/plans` / `/v1/plans/:id` | 查看计划；`balance=true` 显式读余额 | 带 balance 时需要 |
| `POST` | `/v1/plans/:id/teardown` | 释放前校验归档门禁，销毁实例、记账、关闭计划 | 是 |
| `POST` | `/v1/gates/local-health` | 零云费前置门禁：本机 trans_app `/health` 与可选 preset 必须 200 | 否 |
| `POST` | `/v1/gates/public-openapi` | 公网双 200 探活：实时 addresses 的 TTS 6006 与 FA 6008 | 否（本机探测公网） |
| `POST` | `/v1/gates/dispatch-evidence` | 派发前检查实例上采样器 JSONL 已落盘且 sglang 日志可读；可选 FA→TTS 跨机 alignServer 白名单核对与内部探活 | 是 |
| `POST/GET` | `/v1/runs`、`/v1/runs/:id`、`/v1/runs/:id/cancel` | 异步执行/查询/取消 | 是 |
| `GET` | `/v1/status` | 查看计划、实例、花费、账本摘要 | 有生效计划时需要 |
| `GET` | `/v1/account/balance` | 显式读取账户余额 | 是 |
| `POST` | `/v1/instances/:id/power` | 开机或关机，`action: on|off`，核实终态 | 是 |
| `POST` | `/v1/instances/:id/switch` | 关机 → 目标形态开机 → 复验形态 | 是 |
| `POST` | `/v1/instances/:id/probe` | 确认实例能不能连上并执行一条命令 | 是 |
| `GET` | `/v1/instances/:id/addresses` | 读实例平台入口地址 | 是 |
| `POST` | `/v1/instances/:id/exec` | 跑一条命令并返回结构化结果 | 是 |
| `POST` | `/v1/instances/:id/credentials` | 显式读取 SSH 登录信息（confirm + no-store） | 是 |
| `GET` | `/terminal` + `GET /v1/instances/:id/pty` | Web 交互终端（WebSocket） | 是 |
| `POST/GET` | `/v1/login`、`/v1/login/:id` | 异步登录 job 与状态查询 | 是 |
| `POST/GET` | `/v1/tunnels`、`/v1/tunnels/:id`、`POST /v1/tunnels/:id/stop` | 服务端本地端口转发（仅回环） | 是 |
| `GET` | `/v1/guards` | guard 配置/状态（只读） | 否 |
| `POST` | `/v1/guards/{plan-guard,idle-guard}/run` | 单轮 guard 巡检（会真实执行） | 是 |
| `GET/POST/DELETE` | `/mcp`、`GET /v1/mcp/status` | MCP Streamable HTTP（默认关闭） | 是 |
| `GET/POST` | `/v1/pages`、`POST /v1/pages/cleanup`、`POST /v1/kill` | 页面清单 / 安全回收重复控制台页（`dryRun`）/ 中止当前占用者 | 是 |
| `GET/POST` | `/v1/access/status`、`/v1/access/permit` | 访问额度查询 / 固定追加 1000 | 否 |
| `GET` | `/v1/colab/usage`、`/v1/colab/status` | Colab 只读用量 / 9358 专用 Chrome 连通与登录状态（含 `loginCommand`） | 否（status 仅在 9358 可达时读取页面） |
| `POST` | `/v1/colab/probe` | 官方 `/colab/ssh` 只读 GPU/显存与 `/content` 剩余空间探活 | 否（官方 CLI/SSH） |
| `POST/GET` | `/v1/colab/tunnels`、`/v1/colab/tunnels/:id/stop` | Colab 回环 SSH 隧道与本地 HTTP 下载排队代理 | 否（官方 CLI/SSH） |
| `POST/GET` | `/v1/colab/runtime/acquire`、`/v1/colab/runtime/jobs/:jobId`、`POST .../cancel`、`POST /v1/colab/runtime/stop` | Colab 防降级分卡、取消与两重验证停机归零 | 是 |

`ledger` 完整读取与 `plan extend` 原本就是未实现占位，不提供独立端点；账本摘要见 `GET /v1/status`。

## 8. 机器读者约定

外部项目接 deploydeck 时按这一节写集成代码。

### 8.1 一律用 JSON 与 HTTP 状态码

```bash
curl -sS http://127.0.0.1:8787/v1/status
```

判据：

1. 成功响应是 JSON（`Content-Type: application/json`）；`/mcp` 按 MCP Streamable HTTP 协议；Web PTY 是 WebSocket。
2. 失败统一为 `{ "error": { "code": "...", "message": "...", "details"?: ... } }`，业务错误保留稳定 `DeploydeckError.code`，并映射 HTTP 状态（见 API 文档第 1 节）。
3. 带请求体的写端点要求 `Content-Type: application/json`（否则 415）；请求体上限 1 MiB（否则 413 `CONFIG_INVALID`）。
4. 写请求带 `Origin` 时必须命中白名单（否则 403 `FORBIDDEN_ORIGIN`）；本机脚本不带 `Origin` 时放行。
5. 数据目录仍由服务持有；不要直接改状态文件。

### 8.2 按 HTTP 状态与错误码分叉，不按错误文本分叉

| HTTP | 含义 | 集成方该做什么 |
|---|---|---|
| 200/201/202 | 成功/已创建/已受理（异步 run/login） | 读 JSON；202 轮询 `links.self` 或 `Location` |
| 400 `CONFIG_INVALID` | 请求参数/JSON/配置非法 | 修正输入；不要盲目重试 |
| 403 `FORBIDDEN_ORIGIN` | 写请求 Origin 不在白名单 | 修正客户端，不要绕过 |
| 404 | 资源不存在（计划/run/登录/隧道等）或旧 `/v1/exec` | 检查 id/路径 |
| 409 | 业务冲突（计划状态、页面忙、实例不在运行、未确认消失、本地端口占用等） | 按 `error.code` 分支 |
| 413 `CONFIG_INVALID` | 请求体超过 1 MiB | 缩小请求体 |
| 415 `UNSUPPORTED_MEDIA_TYPE` | 缺少 JSON Content-Type | 加 `application/json` |
| 429 `CONSOLE_ACCESS_BLOCKED` | 控制台访问额度硬停 | 停下自动重试，按提示许可/等待 |
| 502 | 远端/浏览器通道失败（SSH/PROBE/ADDRESSES 等） | 视错误码排查实例或控制台 |
| 503 | 需要人工介入（`LOGIN_REQUIRED`、`PLATFORM_MAINTENANCE`、`MCP_DISABLED` 等） | 转人工或修正开关，不要循环重试 |

常用的 `error.code`：

| 错误码 | 含义 |
|---|---|
| `PLAN_INVALID` | 没有生效计划、计划不存在/过期/已关闭或状态不允许 |
| `BUDGET_EXCEEDED` / `BALANCE_INSUFFICIENT` | 预算/余额相关业务错误 |
| `PROBE_FAILED` | 探测未通过：连不上、30 秒超时或探测命令退出码非 0 |
| `LOGIN_REQUIRED` | 控制台未登录（login job 超时也用它） |
| `PLATFORM_MAINTENANCE` | 控制台弹出平台维护/下架弹窗；已停止动作，等待平台恢复 |
| `CONFIG_INVALID` | 配置文件非法或请求参数非法 |
| `CLONE_QUOTA_EXHAUSTED` / `CLONE_TIMEOUT` / `CLONE_RESULT_UNKNOWN` | 克隆配额用尽 / 超时 / 已创建但未确认（实例状态未知，需人工核对） |
| `INSTANCE_NOT_GONE` | 销毁后未确认实例消失，钱可能还在烧 |
| `BROWSER_CHANNEL_FAILED` / `CHROME_LAUNCH_FAILED` | 浏览器通道不可用 / 专用 Chrome 起不来 |
| `INSTANCE_NOT_RUNNING` / `INSTANCE_NOT_FOUND` | 实例不在运行中 / 控制台列表读不到 |
| `SHELL_FAILED` | PTY/SSH shell 会话失败或断开 |
| `POWER_ON_FAILED` / `POWER_OFF_FAILED` / `POWER_OFF_TIMEOUT` | 开机失败（不降级形态）/ 关机后终态不符 / 等关机超时 |
| `INSTANCE_FORM_MISMATCH` | 切换形态后复验不一致，实例已保留 |
| `TUNNEL_LOCAL_PORT_IN_USE` | 本地端口已被占用，转发未建立 |
| `HOST_KEY_CHANGED` | SSH 主机密钥变化，不自动更新 |
| `CONSOLE_PAGE_BUSY` | 控制台页面正被另一动作占用；确认该停时调用 `POST /v1/kill` |
| `HUMAN_REQUIRED` | 需要人工核对（账本/实例状态异常等） |

### 8.3 典型集成流程

```bash
set -e
BASE=http://127.0.0.1:8787

# 1. 确认配置
curl -fsS "$BASE/v1/profiles"

# 2. 开计划
plan_id=$(curl -fsS -X POST "$BASE/v1/plans" \
  -H 'content-type: application/json' \
  -d '{"profileId":"my-project-dev"}' | jq -r '.plan.id')

# 3. 异步取实例并轮询终态
run_id=$(curl -fsS -X POST "$BASE/v1/runs" \
  -H 'content-type: application/json' \
  -d "{\"planId\":\"$plan_id\"}" | jq -r '.runId')
until state=$(curl -fsS "$BASE/v1/runs/$run_id" | jq -r '.state'); \
  [ "$state" = succeeded ] || [ "$state" = failed ] || [ "$state" = stray ]; do sleep 5; done

# 4. 查询
curl -fsS "$BASE/v1/status" | jq '.plans[] | { planId, instanceId, spentYuan }'

# 5. 自己的环境准备与启动，由使用者决定
instance_id=$(curl -fsS "$BASE/v1/plans/$plan_id" | jq -r '.plan.instanceId')
curl -fsS -X POST "$BASE/v1/instances/$instance_id/exec" \
  -H 'content-type: application/json' \
  -d '{"command":"cd /root/my-project && npm ci","timeoutSeconds":600}'

# 6. 收工（先归档本轮证据；缺归档时显式传 confirmReleaseWithoutArchive: true）
curl -fsS -X POST "$BASE/v1/plans/$plan_id/teardown"
```

判据：第 6 步必须执行。run 成功后实例仍在运行并计费，只有 teardown 或计划过期才会销毁。

### 8.4 agent 使用的额外约束

1. 不要自动创建 `ttlMinutes` 超过用户声明的总时长的计划。计划就是花钱授权。
2. 不要自动重试 teardown；返回 409 `INSTANCE_NOT_GONE` 时停下，把实例 ID 报给用户。
3. run 终态是 `stray` 时实例仍在，必须提示用户进容器查现场或立刻 teardown。
4. 不要用 `createPlan: true` 绕过计划。它是人工授权开关，不是默认行为。
5. 关掉浏览器窗口不影响平台定时关机，但会让 plan-guard 与后续需要控制台的动作失败。
6. 不要声称 run 成功等于环境就绪。装环境、拉代码、起服务要另跑命令确认。
7. Credential 端点返回明文密码，读到后只在内存使用，不要写日志、错误或证据文件。

## 9. 文件落点

```text
<状态目录>/
├── plans/<planId>.jsonc             计划
├── prices/<profileId>-<slot>.jsonc  单价缓存（slot = gpu | no-gpu）
├── runs/<runId>.jsonc               执行记录：步骤、命令、退出码、耗时
├── runs/<runId>/logs/<stepId>.log   每一步的完整命令输出
├── shell/<instanceId>/command.log   exec 的完整输出
├── probe/<instanceId>/              探测证据目录
├── addresses/<instanceId>/addresses.log  读入口地址命令的完整输出
├── gates/<instanceId>/dispatch-evidence.log  派发前门禁远端检查输出
├── creds/<instanceId>/              取凭据时的控制台截图与动作日志
├── power/<instanceId>/              开关机截图与动作日志
├── image/<instanceId>/              镜像保存记录（save-<imageUuid>.json）
├── pro/records/<instanceId>/create.json  Pro 创建记录（规格/价格/候选/时间）
├── switch/<instanceId>/             切换形态截图与动作日志
├── tunnel/<instanceId>/             建端口转发时的控制台证据
├── status/console/                  状态查询的控制台证据
├── balance/console/                 余额读取的控制台证据
├── login/session/                   登录会话的控制台证据
├── console/service-page.json        服务持有的控制台页面 id（重启后复用）
├── console/session/                 其它服务级控制台会话证据
├── mcp/session/                     MCP 会话的调用日志与 traces
├── colab/                          Colab 受管状态（tunnels/<tunnelId>.sock、非 WSL 的 chrome-profile/）
├── plan-guard/console/              plan-guard 无常驻 run 目录时的证据
├── <证据目录>/traces/               trace 兜底布局（未配置部署目录时）：zip 与 index.jsonl
├── <部署目录>/traces/index.jsonl    配置 DEPLOYDECK_DEPLOY_DIR 时：轻量步骤索引（可提交）
├── <部署目录>/traces/raw/*.zip      配置 DEPLOYDECK_DEPLOY_DIR 时：原始 trace（gitignore，敏感）
├── ledger.jsonl                     账本，只追加
├── access/events.jsonl              控制台访问与许可事件
├── idle-guard/next-access.json      空闲退避的下一次访问时刻
├── ssh-known-hosts.txt              SSH 主机密钥指纹
├── chrome-profile/                  专用 Chrome 登录态（WSL 下落 Windows）
└── locks/<name>.lock                状态存储锁
```

完整说明见 [状态目录布局](state-layout.md)。

判据：

1. 状态文件只供阅读，不要手工编辑。机器重写时不保留人工注释。
2. 需要改状态时用对应 HTTP 接口，不用编辑器。
3. 实例销毁后，`runs/<runId>/logs/` 仍在本机，是唯一现场。
4. 不带 run 的动作写证据时落在 `<动作名>/<instanceId>/`，不进 `runs/`。

## 10. 出问题时

### 10.1 未登录（503 `LOGIN_REQUIRED`）

处理：`POST /v1/login` 并轮询 job，在打开的专用 Chrome 窗口里完成登录后重试。
未登录时 deploydeck 不点任何按钮、不动任何实例。

### 10.2 实例未确认消失（409 `INSTANCE_NOT_GONE`，计划 `escalated`）

含义：钱可能还在烧。处理：

1. 打开 AutoDL 控制台，按实例 ID 找到它。
2. 手工关机并释放。
3. 确认列表里不再有它。

deploydeck 不自动重试。计划状态停在 `escalated`，plan-guard 只巡检 `active` 计划，不会再处理它。

### 10.3 执行失败但实例保留（run 状态 `stray`）

含义：任一步失败后引擎只停机保留实例，容器仍在，人该进去查现场。
`onDeployFailure=keep-container` 是缺省行为，`destroy-container` 当前与它相同：失败时不自动销毁。

处理：

```bash
# 查日志
ls <状态目录>/runs/<runId>/logs/

# 进容器查现场：先开机，再打开 Web 终端 / terminal?instance=<instanceId>
curl -sS -X POST http://127.0.0.1:8787/v1/instances/<instanceId>/power \
  -H 'content-type: application/json' -d '{"action":"on","mode":"no-gpu"}'

# 立刻销毁，别等计划过期（应急止损可显式确认跳过归档门禁）
curl -sS -X POST http://127.0.0.1:8787/v1/plans/<planId>/teardown \
  -H 'content-type: application/json' \
  -d '{"confirmReleaseWithoutArchive":true}'
```

判据：

1. `stray` 不是 `failed`。实例仍在列表里，可能仍在计费。
2. 停机成功时实例已关机、钱已停，但地址与端口保留，所以用 `power` 重新开机后还能连。
3. 失败收尾的停机步骤 id 是 `power-off-on-failure`。

### 10.4 锁超时（`STATE_LOCK_TIMEOUT`）

上一个动作崩溃后留下了锁文件。处理：

1. 确认没有其它 deploydeck 进程在运行。
2. 删除 `<状态目录>/locks/<name>.lock`。
3. 重试。

### 10.5 控制台页面改版

deploydeck 靠页面结构定位。页面改版会让全部控制面动作失效，返回 502 `CONSOLE_PARSE_FAILED`。
判据：解析失败时直接报错，不返回空列表冒充结果。遇到这个错误，升级 deploydeck。

### 10.6 检查清单

1. 看 HTTP 状态码与错误体里的 `error.code`。
2. 有 `planId` 时 `GET /v1/plans/<planId>` 看计划是否还有效。
3. `GET /v1/status` 看实例是否还在、在计费。
4. 看 `<状态目录>/runs/<runId>/logs/` 里失败那一步的完整输出。
5. `GET /v1/health` 看服务是否存活；`GET /v1/pages`/`POST /v1/kill` 处理页面占用。

### 10.7 容器实例Pro 再开机显示「已关机 开机异常」

**现象**：AutoDL 容器实例Pro 运行正常后通过控制台网页正常关机，再次点击有卡或网页开机可能出现「已关机 开机异常」（状态格补充文字）。这是 AutoDL 平台的暂时性现象，不是实例损坏；主人手动把正常机子开机也复现过「开机异常」，随后再次无卡开机即成功。

**处理建议**（详见 `docs/refs/autodl/facts.md` 第 13 节）：
1. 不要销毁、不要释放，不要立刻判定实例坏了。
2. 等待约 5 秒后在控制台网页重试开机；无卡模式开机（目标行「更多」→「无卡模式开机」→确认框「确定」）可成功。可多试几次（例如最多 10 次），每次记录时间、状态格原文与页面截图；每次失败后等待约 5 秒再下一次，不连续叠加点击。成功后保持运行中，不再额外关机。
3. 继续只走 AutoDL 控制台网页真实点击/表单/DOM：禁用非官方/内部接口（控制台内部 JSON API、页面内 localStorage token fetch、页面内 fetch/抓包）；主人明确给出的官方 Instance Pro API 按 §2.5.1 允许使用；保留 deploydeck 自身 REST 入口；无系统级鼠标/键盘控制；不要加慢速拟人停顿（已回退高速版 `f2e492d`）。
4. 不操作其他实例、不新建对照；若网页入口找不到或能力不足，停下如实报告。

**教训**：不要把平台暂时性「开机异常」归因成自己的操作或表单速度，不要因此反复改操作方式/加拟人停顿；先确认平台侧的可重试性。相关实测证据见 `/home/zqh/.local/state/deploydeck/evidence/autodl-image-pro-20261218/web-fast-cycle-0925/` 与 `web-human-0853/`。

## 11. 限制与边界

| 限制 | 说明 |
|---|---|
| 平台 | 接入 AutoDL 标准容器实例与容器实例Pro（创建/开关机/镜像；Pro 创建天然先有卡） |
| 控制面 | 走浏览器自动化。页面改版会导致全部控制面动作失效 |
| 一台实例一个部署单元 | 实例对外只有两个端口 |
| 克隆配额 | 每天 10 次（界面显示） |
| 连续关机释放 | 15 天。超过未处理会被平台回收 |
| plan-guard 自启动 | 随服务启动；默认关，置 `DEPLOYDECK_PLAN_GUARD_ENABLED=1` 开启 |
| plan extend / ledger 完整读取 | 未实现 |
| 交互式终端 | 不做跳板机、文件传输；端口转发走独立 tunnel 接口（仅回环） |
| 无卡模式 | 只由部署配置显式指定；已有卡运行的实例不会被自动关机重开。要换形态用 switch 接口 |
| 装环境与起服务 | 不由引擎执行。入口是 exec 或 Web PTY，耗时与失败处置归使用者 |
| 账本对账 | 按量计费不是逐秒结算，余额差额可能小于真实花费。以账本为准 |

判据：deploydeck 不替代 AutoDL 控制台。控制台仍是唯一事实源。
