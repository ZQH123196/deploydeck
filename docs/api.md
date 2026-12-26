# REST / HTTP API

基准地址：服务默认监听 `http://127.0.0.1:8787`。CLI 与旧 `POST /v1/exec`（argv 透传 NDJSON）已在阶段 4 删除
（见 [ADR-0009](adr/0009-remove-cli-and-legacy-exec.md)），当前唯一入口是 HTTP REST / MCP HTTP / WebSocket Web PTY。

所有端点走共享应用用例层（`src/app/`）；请求体/查询参数由 zod 校验；
控制台动作接入同一 `pageCoordinator`（单页串行）与共享访问闸门。

## 1. 统一响应与错误模型

成功响应为 JSON（MCP `/mcp` 按 Streamable HTTP 协议）；Web PTY 为 WebSocket；旧 `/v1/exec` 返回 404。

失败响应统一为：

```json
{ "error": { "code": "CONFIG_INVALID", "message": "请求参数非法。", "details": { "issues": [] } } }
```

`details` 仅在校验等场景出现。业务错误保留原 `DeploydeckError.code`：

| HTTP | code | 含义 |
|---|---|---|
| 400 | `CONFIG_INVALID`、`INVALID_INPUT` | JSON/字段/查询参数/尺寸/文件路径边界等校验失败 |
| 403 | `FORBIDDEN_ORIGIN` | 写请求的 `Origin` 不在白名单 |
| 404 | `INSTANCE_NOT_FOUND`、`IMAGE_NOT_FOUND`、`STATE_FILE_MISSING`、`PLAN_INVALID`（计划不存在）、`RUN_NOT_FOUND`、`LOGIN_NOT_FOUND`、`TUNNEL_NOT_FOUND`、`COLAB_TUNNEL_NOT_FOUND`、`COLAB_ACQUIRE_NOT_FOUND`、`COLAB_SESSION_NOT_FOUND`、`COLAB_FILE_NOT_FOUND` | 资源不存在 |
| 409 | `PLAN_INVALID`（过期/关闭/状态不符）、`CONSOLE_PAGE_BUSY`、`INSTANCE_NOT_RUNNING`、`INSTANCE_FORM_MISMATCH`、`COMMAND_ABORTED`、`HOST_KEY_CHANGED`、`STATE_LOCK_TIMEOUT`、`POWER_ON_FAILED`、`POWER_OFF_FAILED`、`POWER_OFF_TIMEOUT`、`SHELL_FAILED`、`HUMAN_REQUIRED`、`HEALTH_CHECK_FAILED`、`EVIDENCE_MISSING`、`COLAB_ACQUIRE_CONFLICT`、`COLAB_ACQUIRE_EXHAUSTED`、`COLAB_TEARDOWN_ESCALATED` 等业务冲突 | 当前状态不允许/业务失败或部署门禁阻断；默认业务错误归 409，错误码保持原样 |
| 409 | `RUN_NOT_CANCELLABLE` | 执行已结束，取消请求被拒绝 |
| 415 | `UNSUPPORTED_MEDIA_TYPE` | 需要 JSON 请求体的端点收到非 `application/json` |
| 429 | `CONSOLE_ACCESS_BLOCKED` | 控制台访问额度硬停 |
| 504 | `IMAGE_SAVE_TIMEOUT` | 等待镜像保存完成超时；镜像可能仍在保存，可稍后查询 |
| 501 | `NOT_IMPLEMENTED` | 未实现能力 |
| 502 | `SSH_AUTH_FAILED`、`SSH_CONNECT_FAILED`、`SSH_COMMAND_TIMEOUT`、`BROWSER_CHANNEL_FAILED`、`PROBE_FAILED`、`ADDRESSES_UNAVAILABLE`、`CONSOLE_PARSE_FAILED`、`COLAB_FILES_PROXY_ERROR` | 远端/浏览器/Colab runtime proxy 通道失败 |
| 503 | `LOGIN_REQUIRED`、`PLATFORM_MAINTENANCE`、`CHROME_LAUNCH_FAILED`、`CHROME_BACKGROUND_LAUNCH_UNAVAILABLE`、`SERVICE_UNAVAILABLE`、`MCP_DISABLED`、`COLAB_LOGIN_REQUIRED`、`COLAB_CLI_UNAVAILABLE`、`COLAB_TUNNEL_ERROR` | 需要人工介入或服务不可用 |
| 500 | `UNEXPECTED` | 未包装的内部异常 |

非 `GET/HEAD/OPTIONS` 请求若带 `Origin` 头，必须精确命中 Origin 白名单（与 Web PTY 一致；缺省为实际监听端口的回环 Origin，可用 `DEPLOYDECK_SERVICE_ALLOWED_ORIGINS` 覆盖），否则 403。非浏览器本机客户端不带 `Origin` 时放行；带请求体的新端点要求 `Content-Type: application/json`（否则 415）。全局请求体上限仍为 1 MiB。服务默认只绑定 `127.0.0.1`；凭据/login/tunnel 边界见第 7 节与 ADR-0008，生产对外暴露前仍需完整用户鉴权。

## 2. Profiles

### `GET /v1/profiles`

`200`：

```json
{ "profiles": [ { "id": "asyncproxy-dev", "project": "trans-app", "provider": "autodl", "powerOnMode": "no-gpu", "ttlMinutes": 60, "budgetCapYuan": 6 } ] }
```

只读配置目录，不碰状态目录、不打开浏览器。

## 3. Plans

### `GET /v1/plans?status=active|all&balance=true|false`

`status` 缺省 `active`；`balance` 缺省 `false`（不读余额）。`200`：

```json
{
  "plans": [
    {
      "plan": { "id": "plan-...", "profileId": "asyncproxy-dev", "createdAt": "...", "expiresAt": "...", "budgetCapYuan": 6, "spentYuan": 0, "state": "active", "instanceId": null },
      "remainingMinutes": 59.9,
      "spentYuan": 0,
      "remainingBudgetYuan": 6,
      "state": "active",
      "timedShutdownAt": "..."
    }
  ],
  "balanceYuan": null
}
```

`balance=true` 时才打开控制台读账户余额；`state` 是展示层状态（过期的 active 报 `expired`）。

### `POST /v1/plans`

请求体：

```json
{ "profileId": "asyncproxy-dev", "ttlMinutes": 60, "budgetYuan": 6 }
```

`ttlMinutes` 正整数可选，`budgetYuan` 正数可选；其余沿用 Profile 默认值。`201`：

```json
{ "plan": { "...": "完整 Plan" }, "timedShutdownAt": "...", "onDeployFailure": "keep-container" }
```

纯本地创建（静态 provider 能力校验），不打开浏览器、不写账本。

### `GET /v1/plans/:planId?balance=true|false`

`200`：PlanView 全部字段加 `balanceYuan`（未请求时为 `null`）。计划不存在时 404 `PLAN_INVALID`「计划不存在」；过期/关闭按展示状态返回。

### `GET /v1/account/balance`

显式读取账户余额（需要页面租约）。`200`：`{ "balanceYuan": 100 }`。未显式请求余额的端点不会隐式读取。

### `POST /v1/plans/:planId/teardown`

**同步完成**（沿用 `teardown` 语义：等待销毁并确认实例从控制台消失，最多受命令层 5 分钟超时约束）。
请求体可空；也接受可选 JSON 字段：

```json
{
  "confirmReleaseWithoutArchive": true,
  "archive": {
    "sglangDecodeLogPaths": ["logs/sglang-decode.log"],
    "samplerJsonlPaths": ["usage/tts.jsonl", "usage/fa.jsonl"]
  }
}
```

- **释放前归档门禁默认 Fail Fast**：证据目录取 `DEPLOYDECK_DEPLOY_DIR`。未配置证据目录、目录为空或归档不全时，在销毁任何实例前返回 409 `EVIDENCE_MISSING`，不做控制台动作。
- 归档路径可选：给出 `archive` 时按列出的相对路径逐项校验（必须落在证据目录内）；省略时在证据目录里按内容识别 `*.log`/`*.txt`（含 `Decode batch,` 与 `#running-req:` 行）与 `*.jsonl`（首条记录为带 `role` 与 `gpu_util` 字段的 JSON 对象，依据 trans_app `apps/server/scripts/deploy-usage-sampler.sh` 每行固定输出 `role` 与 `gpu_util`），跳过 `traces/`。
- `confirmReleaseWithoutArchive: true` 是显式确认标记：归档缺失时允许越过门禁直接释放，并记 warning 日志。不传时不允许静默绕过。
- 归档缺失被拦截时拒绝直接释放。成功 `200`：

```json
{
  "planId": "plan-...",
  "instanceId": "inst-...",
  "state": "closed",
  "ledgerEntry": { "...账本行或 null..." },
  "accountedStoppedAt": null,
  "settledBeforeThisRun": false,
  "spentYuan": 1.23,
  "budgetCapYuan": 6,
  "budgetExhausted": false
}
```

重复 teardown 或已关闭计划返回 409 `PLAN_INVALID`；实例未确认消失转 `escalated` 并返回 409 `INSTANCE_NOT_GONE`；账本结算、计划关闭与去重规则见 `docs/plan-and-budget.md`。

## 4. Status

### `GET /v1/status`

`200`：`{ "plans": [StatusPlanView], "ledger": { "status": "missing|present", "entryCount": n, "recentEntries": [...] } }`。有生效计划时读一次控制台实例列表；无生效计划不打开浏览器。

## 5. Runs（异步长任务/取消）

### `POST /v1/runs`

请求体（与 `run-deploy` 语义一致）：

```json
{ "planId": "plan-..." }
```

或

```json
{ "profileId": "asyncproxy-dev", "createPlan": false }
```

- `planId` 与 `profileId` 必须且只能给一个；`createPlan` 只能配 `profileId`。给 `profileId` 且存在多份生效计划时报 409 `PLAN_INVALID`；没有生效计划且未给 `createPlan: true` 同样报 409 `PLAN_INVALID`；显式 `createPlan: true` 才新建一份计划。
- 立即返回 `202` 与 Run 资源（响应头 `Location: /v1/runs/<runId>`），不等待 35 分钟执行结束。创建时即取得页面租约；页面被占用返回 409 `CONSOLE_PAGE_BUSY`。
- Run 资源形状：

```json
{
  "id": "run-...",
  "runId": "run-...",
  "planId": "plan-...",
  "profileId": "asyncproxy-dev",
  "state": "queued | created | running | succeeded | failed | stray",
  "mode": "reuse | clone | null",
  "instanceId": "inst-..." ,
  "commitSha": null,
  "startedAt": "...",
  "finishedAt": null,
  "logDir": "/state/runs/run-.../logs",
  "instanceAcquiredAt": null,
  "gpuSpec": null,
  "unitPriceYuanPerHour": null,
  "steps": [],
  "createdPlanId": "plan-...（仅本次自动建计划时出现）",
  "cancelRequested": false,
  "cancelRequestedAt": null,
  "error": { "code": "COMMAND_ABORTED", "message": "..." },
  "links": { "self": "/v1/runs/run-...", "cancel": "/v1/runs/run-.../cancel" }
}
```

`queued` 仅出现在引擎写出首份执行记录前的内存态；之后状态与落盘 `runs/<runId>.jsonc` 一致。`succeeded` 表示实例已到手、SSH 就绪且平台定时关机已设置；失败收尾沿用既有语义：`failed`（未取得实例）或 `stray`（实例已保留，失败收尾尝试停机并记账/转计划状态）。终态落盘后服务重启仍可经 `GET /v1/runs/:runId` 读取；REST 取消/失败会把可选字段 `errorCode`、`errorMessage`、`cancelRequestedAt` 补进 Run 记录（旧记录缺这些字段仍可读）。

### `GET /v1/runs`

查询参数（均可选，未知参数 400）：`planId`、`profileId`、`state`、`limit`（1–1000，取最新 N 条）。`200`：`{ "runs": [Run 资源...] }`，按 `startedAt` 升序。轮询用本端点或单份端点即可，不依赖 SSE。

### `GET /v1/runs/:runId`

`200`：Run 资源；不存在 404 `RUN_NOT_FOUND`。

### `POST /v1/runs/:runId/cancel`

- 对仍在排队/执行的 run：置 `cancelRequestedAt`，通过 `AbortController`/`AbortSignal` 中止当前执行；返回 `202` 与当前 Run 资源（`cancelRequested: true`）。调用方轮询 `GET /v1/runs/:runId` 直到终态。
- 中止沿用页面租约与动作边界语义：失败收尾仍尝试停机/记账，Run 终态为 `failed` 或 `stray`，`error.code` 为 `COMMAND_ABORTED`，并持久化取消标记；无论成功或失败都在收尾释放页面租约。
- 已结束的 run 再取消返回 409 `RUN_NOT_CANCELLABLE`；不存在返回 404 `RUN_NOT_FOUND`。重复取消仍在执行的 run 幂等返回 202。
- 既有 `POST /v1/kill` 仍可中止当前占用页面的命令/run（沿原语义）。

## 6. Instances 操作

### `POST /v1/instances/:instanceId/power`

请求体：

```json
{ "action": "on", "mode": "no-gpu", "profileId": "asyncproxy-dev" }
```

`action` 必填 `on|off`；`mode` 可选 `gpu|no-gpu`（显式覆盖，优先于 profile）；`profileId` 可选（决定目标形态；都不给时沿用计划绑定实例的配置解析）。`200`：

```json
{ "instanceId": "inst-...", "action": "on", "powerOnMode": "no-gpu", "status": "running", "statusRaw": "运行中" }
```

只改电源状态，不建计划/不写账本；失败返回 `POWER_ON_FAILED` / `POWER_OFF_FAILED` 等统一错误体。

### `POST /v1/instances/:instanceId/switch`

请求体 `{ "mode": "gpu" }`（也接受 `targetMode` 别名，二者不可冲突）。顺序固定：关机→按目标形态开机→复验形态。`200`：

```json
{ "instanceId": "inst-...", "targetMode": "gpu", "observedNoGpuMode": false, "status": "running", "statusRaw": "运行中" }
```

### `POST /v1/instances/:instanceId/probe`

无请求体。`200`：`{ "instanceId": "inst-...", "reachable": true, "durationMs": 12 }`。只连运行中实例，固定探测命令；失败按 409/502 映射。

### `GET /v1/instances/:instanceId/addresses`

`200`：

```json
{ "instanceId": "inst-...", "services": [{ "port": 6006, "url": "https://...", "variable": "AutoDLService6006URL" }], "containerUuid": "...", "region": "west-B" }
```

### `POST /v1/instances/:instanceId/exec`

在运行中实例上执行一条非交互命令（走 SSH `exec`，不开 PTY；命令包进登录交互 shell，完整输出落盘）。请求体：

```json
{ "command": "printf hello", "timeoutSeconds": 600 }
```

`command` 必填非空；`timeoutSeconds` 可选 1–600，缺省 600。`200` 返回结构化结果，远端非 0 退出码/超时不包装成 HTTP 错误：

```json
{
  "instanceId": "inst-...",
  "command": "printf hello",
  "timeoutSeconds": 600,
  "exitCode": 0,
  "timedOut": false,
  "stdoutTail": "hello",
  "stderrTail": "",
  "stdoutBytes": 5,
  "stderrBytes": 0,
  "durationMs": 12,
  "logPath": "/state/shell/inst-.../command.log",
  "transportFailure": null
}
```

完整输出落 `logPath`；`exitCode: null` 表示未拿到退出码（超时或会话断开，`transportFailure` 给出说明）。实例不在运行中 409 `INSTANCE_NOT_RUNNING`，SSH 失败按 `SSH_*` 502 映射。

### 6.1 私有镜像与容器实例Pro

镜像端点：

| 方法 | 路径 | 作用 |
|---|---|---|
| `GET` | `/v1/images` | 列出私有镜像 |
| `GET` | `/v1/images/:imageUuid` | 查询单个镜像（404 `IMAGE_NOT_FOUND`） |
| `POST` | `/v1/images` | 对已关机实例保存新镜像 |
| `POST` | `/v1/images/:imageUuid/wait` | 等待已发起保存的镜像完成 |

`POST /v1/images` 请求体：

```json
{ "instanceId": "cbe249b746-d59509c3", "name": "deps-20261218", "wait": false, "timeoutSeconds": 600 }
```

响应 `201`：

```json
{
  "image": {
    "imageUuid": "image-...",
    "name": "deps-20261218",
    "status": "saving",
    "statusRaw": "saving",
    "sizeBytes": null,
    "createdAt": null,
    "sourceInstanceId": null,
    "sourceDataCenters": ["westDC3"],
    "baseImage": null,
    "progress": null,
    "error": null
  },
  "recordPath": "/state/image/<instanceId>/save-image-....json"
}
```

约束：实例必须已关机；名称唯一且 1–32 字符（`IMAGE_NAME_EXISTS` / `CONFIG_INVALID` / `HUMAN_REQUIRED`）。`wait: true` 时等待到 `finished`；失败抛 `IMAGE_SAVE_FAILED`，超时抛 `IMAGE_SAVE_TIMEOUT`（504）。`status` 取 `saving | finished | failed | unknown`。**实现方式（纯控制台网页，不使用非官方/内部接口或请求）**：列表/详情/等待通过打开 `/console/image` 读取可见表格 DOM（状态中文「就绪/保存中/失败」归一）；保存通过目标实例列表行「更多」→「保存镜像」对话框填写名称并点「确定」；`sourceInstanceId` 页面不显示时为 `null`。provider 返回保存结果后会先落盘 `save-<imageUuid>.json`，之后等待失败/超时也保留镜像 UUID 记录；`POST /v1/images/:imageUuid/wait` 会先确认 UUID 存在（不存在 404 `IMAGE_NOT_FOUND`），再轮询，参数 `{ "timeoutSeconds": 600 }`。

容器实例Pro 创建：

`POST /v1/pro/instances` 请求体：

```json
{ "imageUuid": "image-...", "instanceName": "deps-probe", "region": "westDC3", "waitForNoGpu": false, "waitForRunning": false, "systemDiskSizeGb": 100, "machineCudaV": 120 }
```

- `region` 可省略或填 `westDC3` / `西北B区`；其他地区返回 400 `CONFIG_INVALID`，不静默改区域。`systemDiskSizeGb` 是系统盘**总容量（GB，含 30GB 基础容量）**，省略或 30 不扩容，可填 30–530 的整数（如 50、100）；页面实际填写的是「扩容」输入框的 `size - 30` GB（上限 500 GB），提交前回读扩容勾选、输入值与总容量。`machineCudaV` 对应创建页「GPU驱动：支持CUDA 大于等于」下拉（默认保留页面当前值或传 130 选择 `13.0`）。
- **纯控制台网页实现，不调用非官方/内部接口**（控制台内部 JSON API/页面内 token fetch）：先用 `/console/image` 页面 DOM 把 `imageUuid` 解析为镜像名称；在 Pro 列表页点击「租用新实例」进入 `/create/pro`；按页面 DOM 选择「西北B区」、逐个点击空闲>0 的 GPU 型号读取当前配置费用、选最低价型号与规格、确认 GPU 数量 1、核对 30GB 基础系统盘并按需勾选「扩容」填写容量、按需选择 CUDA 版本、点击「我的镜像」并从下拉选中镜像名称；点击「创建并开机」后在 Pro 列表页按新实例 ID 确认出现并核对地区文字为「西北B区」。无可用型号返回 409 `PRO_CAPACITY_UNAVAILABLE`。注：主人 2026-12-21 已澄清官方 Instance Pro API 允许使用（用于关机/释放等运维动作，见 [OPERATIONS.md](OPERATIONS.md) §2.5.1）；当前 `POST /v1/pro/instances` 创建实现仍为纯控制台网页。
- 返回 `201`：`instanceId`、`instanceName`、`regionSign`、`regionName`、`gpuType`、`gpuModelLabel`、`specName`、`vcpuRange`、`memoryRange`、`priceYuanPerHour`、`normalPriceYuanPerHour`、`systemDiskSizeGb`、`dailyFeeYuan`、`imageName`、`imageUuid`、`cudaVersion`、`status`、`statusRaw`、`noGpuMode`、`startMode`、`createdAt`、`consideredCandidates`、`recordPath`。provider 返回实例后即写创建记录 `<状态目录>/pro/records/<instanceId>/create.json`，后续等待/开关机失败仍保留；若创建请求在 provider 返回前（列表轮询/区域校验）失败，请到控制台核对是否已创建。
- **平台机制**：Pro 创建按钮为「创建并开机」，创建后默认有卡运行。`waitForNoGpu: true` 会等创建后的有卡启动进入 `running`（最多约 5 分钟）再关机确认，随后通过网页「更多」→「无卡模式开机」→确认；`waitForRunning: true` 只等到 `running` 不切无卡；也可分开调用 `POST /v1/instances/:id/power`。`pro-` 前缀实例的开关机、probe、exec、addresses、credentials 走 Pro 控制台通道（开关机与状态读取均为网页点击/列表 DOM）。
- 创建后地区不是 `westDC3` 会报 `PRO_REGION_MISMATCH`（实例保留，不自动销毁）。

## 7. creds / login / tunnel / MCP / guards / health & pages

### 7.1 `POST /v1/instances/:instanceId/credentials`

显式读取实例 SSH 凭据（复用既有控制台凭据读取与 known-hosts，不启动子进程）：

```json
{ "confirm": true }
```

- 仅 `POST`，请求体必须 `application/json` 且严格包含 `confirm: true`；不接受任何查询参数。缺失/额外字段 400，非 JSON 415，跨站 Origin 403。
- `200`：`{ "instanceId": "...", "host": "...", "port": 2222, "user": "root", "password": "..." }`。
- 响应头固定带 `Cache-Control: no-store, no-cache, must-revalidate`、`Pragma: no-cache`、`Expires: 0`、`X-Content-Type-Options: nosniff`、`Vary: Origin`。
- 密码只在响应体内存返回，不写日志/错误/URL/终端页面；失败错误体沿统一模型且不含密码。没有查询串参数，禁止把凭据放 URL。本轮没有完整用户鉴权：跨站浏览器由 Origin 白名单拦截，本机无 Origin 客户端（agent/脚本）可显式读取；受信同源页面理论上可调用，所以终端页不提供任何凭据 UI/调用，服务仍只监听回环。生产对外暴露前需补鉴权边界。

### 7.2 Login（服务化触发与状态查询）

- `POST /v1/login` 请求体可为空或 `{ "timeoutSeconds": 300 }`（1–3600，缺省 300）；不接受账号/密码等任何字段。立即 `202` + LoginJob，响应头 `Location: /v1/login/<loginId>`；后台异步打开专用 Chrome 窗口并等待人完成登录，不阻塞事件循环，不自动输入凭据、不绕过平台登录。页面租约被占用时 409 `CONSOLE_PAGE_BUSY`。
- LoginJob 形状：

```json
{
  "loginId": "login-...",
  "state": "pending | running | succeeded | timed_out | failed",
  "startedAt": "...",
  "finishedAt": null,
  "timeoutSeconds": 300,
  "url": null,
  "elapsedMs": null,
  "error": null,
  "links": { "self": "/v1/login/login-..." }
}
```

成功时 `state:"succeeded"` 并给 `url`/`elapsedMs`；等待超时 `state:"timed_out"`、`error.code="LOGIN_REQUIRED"`；其他失败 `state:"failed"` 保留 `DeploydeckError.code`。登录窗口以 `backgroundLaunch:false` 打开（人必须看得见）；job 终态与记录只存进程内存，服务重启后不保留历史 job。

- `GET /v1/login/:loginId` 查看单任务；`GET /v1/login` 返回 `{ "logins": [LoginJob, ...] }`；未知 404 `LOGIN_NOT_FOUND`。

### 7.3 Tunnel（服务端管理的本地端口转发）

- `POST /v1/tunnels` 请求体严格为：

```json
{ "instanceId": "inst-...", "localPort": 16006, "remotePort": 6006 }
```

端口 1–65535 整数；不得传 `listenHost`/`remoteHost` 等字段（400）。监听地址恒为 `127.0.0.1`，远端目标恒为实例回环 `127.0.0.1`，经既有 `openForward` 凭据/known-hosts 校验；本地端口占用 409 `TUNNEL_LOCAL_PORT_IN_USE`，SSH/实例错误保留原 code。`201` + TunnelView，`Location: /v1/tunnels/<tunnelId>`：

```json
{
  "tunnelId": "tunnel-...",
  "instanceId": "inst-...",
  "localPort": 16006,
  "remotePort": 6006,
  "listenHost": "127.0.0.1",
  "remoteHost": "127.0.0.1",
  "state": "open | closed | failed",
  "openedAt": "...",
  "closedAt": null,
  "closeReason": null,
  "error": null,
  "links": { "self": "/v1/tunnels/tunnel-...", "stop": "/v1/tunnels/tunnel-.../stop" }
}
```

- `GET /v1/tunnels?state=open|closed|failed|all`（缺省 all，按 openedAt 升序）；`GET /v1/tunnels/:tunnelId`；未知 404 `TUNNEL_NOT_FOUND`。
- `POST /v1/tunnels/:tunnelId/stop` 停止并清理；对已关闭隧道幂等返回 200，`closeReason:"requested"`。
- 生命周期：创建超时（默认 2 小时，服务内部配置）→ `state:"closed", closeReason:"timeout"`；SSH 通道异常断开 → `state:"failed"` + `closeReason:"forward_failed"` + 保留错误 code；服务退出 → 全部 open 隧道 `closeReason:"service_shutdown"` 后释放监听。隧道只存在进程内存，服务重启后不留隧道记录。

### 7.4 MCP（Streamable HTTP，默认仍关闭）

- `GET /v1/mcp/status`：`{ "enabled": boolean, "transport": "streamable-http", "activeSessions": n, "maxSessions": 4, "idleTimeoutMs": 1800000 }`。
- `POST /mcp`、`GET /mcp`、`DELETE /mcp`：MCP Streamable HTTP 入口，复用既有内嵌 Playwright MCP 服务、工具清单、调用记录与 `beforeToolCall` 访问闸门，不新增工具/权限。**默认关闭**，只有 `DEPLOYDECK_MCP=1` 时启用；关闭时 `/mcp` 返回 503 `{"error":{"code":"MCP_DISABLED",...}}`；旧 stdio `deploydeck mcp` 已随阶段 4 删除。
- 校验：`Origin` 存在时必须命中白名单（否则 403 `FORBIDDEN_ORIGIN`）；`POST` 必须 `application/json`（否则 415）且合法 JSON（否则 400）；使用有状态会话（`mcp-session-id`），上限 4 个并发会话、30 分钟空闲超时，会话关闭/DELETE/空闲超时/服务退出都会关闭对应控制台会话与后端资源。
- 工具调用（JSON-RPC `method:"tools/call"`）额外获取页面协调器租约（页面被占 409 `CONSOLE_PAGE_BUSY`）后再转发；`tools/list` 等只读协议请求不占页面。协议层错误（未知会话 404、无会话 400、超会话上限 503 等）按 MCP JSON-RPC 错误形状返回；服务端关闭/会话初始化前错误用统一 `{error:{...}}` 模型。

### 7.5 Guards 状态与单轮排障

`GET /v1/guards` 返回配置/状态快照（只读，不启动/停止/触发守护，不改变 plan-guard 默认关闭、idle-guard 按项目配置常开的既有行为）：

```json
{
  "planGuard": {
    "name": "plan-guard",
    "enabled": false,
    "defaultEnabled": false,
    "intervalMinutes": 5,
    "balanceWarnBelowYuan": 10,
    "configValid": true,
    "configError": null,
    "mutationEndpoints": true
  },
  "idleGuard": {
    "name": "idle-guard",
    "enabled": true,
    "defaultEnabled": true,
    "intervalMinutes": 5,
    "backoffMinutes": 60,
    "projects": [{ "projectId": "trans-app", "apps": ["sglang-omni"], "idleMinutes": 15 }],
    "configValid": true,
    "configError": null,
    "mutationEndpoints": true
  }
}
```

`planGuard.balanceWarnBelowYuan` 缺失时 `configValid:false` 并给 `configError`；项目清单非法时 `idleGuard.configValid:false` 并给 `configError`。
`GET /v1/guards` 本身不做任何销毁/停机/控制台访问。

为保留原 `plan-guard --once` / `idle-guard --once` 排障能力：

- `POST /v1/guards/plan-guard/run`：无请求体（非空必须是空对象 JSON，Content-Type 校验同其它写端点），获取页面租约并执行一轮 plan-guard 巡检；`200` 返回 `{ "report": PlanGuardRoundReport }`（字段含 `startedAt`、`activePlanCount`、`expiredPlanIds`、`overBudgetPlanIds`、`closedPlanIds`、`stoppedPendingSettlementPlanIds`、`escalatedPlanIds`、`balanceYuan`、`balanceWarning`、`degraded`）。缺余额阈值返回 400 `CONFIG_INVALID`。
- `POST /v1/guards/idle-guard/run`：同样无请求体，执行一轮 idle-guard 巡检；`200` 返回 `{ "report": IdleShutdownRoundReport, "hadRunningInstance": boolean }`。无项目声明 `idleShutdown` 返回 400 `CONFIG_INVALID`。
- 两者均可能触发真实的守护动作（过期/超预算销毁、闲置停机），安全边界与其它写端点一致（loopback + Origin 白名单 + JSON 校验）；页面被占用返回 409 `CONSOLE_PAGE_BUSY`。

### 7.6 健康检查、页面清单与重复页回收

- `GET /v1/health`：`200`，`{ status: "ok", pid, version, startedAt, traceStorageWarning }`。
  `traceStorageWarning` 未超阈值时为 `null`；超过 `1 GiB`（`DEPLOYDECK_TRACE_STORAGE_WARN_BYTES` 可覆盖）时为
  `{ currentBytes, thresholdBytes, tracePath, fileCount, zipCount, oldestZips: [{ path, bytes, modifiedAt }], cleanupHint }`。
  只提示不自动删除；清理时只手动删旧 zip（部署目录为 `traces/raw/*.zip`），保留 `traces/index.jsonl`。
- `GET /v1/pages`：只读标签页清单 `{ chromeRunning, pages: [{ id, url, title, servicePage }] }`；`servicePage` 标记服务持有的页面。
- `POST /v1/pages/cleanup`：在页面租约内安全回收专用 Chrome 内多余的 AutoDL 控制台标签页。
  请求体可空（等同 `{ "dryRun": false }`）或 `{ "dryRun": true|false }`，其它字段/类型 400 `CONFIG_INVALID`，非 JSON 请求体 415。
  只关闭「匹配控制台域名、不是当前服务页面」的标签页；其它域名、`about:blank`、`chrome://` 不碰。
  `dryRun: true` 只列候选，不关闭标签页、不写回/认领服务页面状态。返回 `{ dryRun, chromeRunning, servicePageId, totalPages, duplicates, closed, failed }`，
  其中 `duplicates`/`closed` 为 `{ id, url }[]`，`failed` 含 `error`；单个关闭失败不阻断其余页面。
  页面被动作占用时返回 409 `CONSOLE_PAGE_BUSY`。服务端 `servicePageId` 持久化在
  `<状态目录>/console/service-page.json`，重启后优先认领已有控制台页而不是新建。
- `POST /v1/kill`：中止当前占用控制台页面的动作/执行（沿原语义）。

### 7.7 部署门禁（gates）

三个门禁都可独立调用，默认 Fail Fast：失败直接返回统一错误体，不降级、不静默放行。

- `POST /v1/gates/local-health`：零云费前置门禁。请求体：

```json
{ "baseUrl": "http://127.0.0.1:3000", "preset": "round-1" }
```

  `baseUrl` 必填，必须是本机回环地址（主机只能是 `127.0.0.1`、`localhost` 或 `::1`）且不得含 URL userinfo；`preset` 可选，必须非空、不能是 `.` 或 `..`、不得含路径分隔符 `/` 或 `\`；任一校验失败返回 400 `CONFIG_INVALID`（不发请求）。校验 `GET <baseUrl>/health` 为 HTTP 200；给了 `preset` 时再校验 `GET <baseUrl>/preset/<preset>` 为 HTTP 200。非 200（含 3xx；探活不跟随重定向）或请求失败返回 409 `HEALTH_CHECK_FAILED`，消息含目标 URL、状态码与「未开 GPU」说明。成功 `200`：

```json
{
  "ok": true,
  "baseUrl": "http://127.0.0.1:3000/",
  "healthUrl": "http://127.0.0.1:3000/health",
  "healthStatus": 200,
  "preset": "round-1",
  "presetUrl": "http://127.0.0.1:3000/preset/round-1",
  "presetStatus": 200
}
```

- `POST /v1/gates/public-openapi`：公网双 200 探活门禁。请求体：

```json
{
  "services": [
    { "port": 6006, "url": "https://tts.example:8443" },
    { "port": 6008, "url": "https://fa.example:8443" }
  ]
}
```

  `services` 直接放 `GET /v1/instances/:id/addresses` 的实时结果；端口缺省要求 `6006`（TTS）与 `6008`（FA），可选 `ttsPort`/`faPort` 覆盖。逐一向每个地址请求 `/openapi.json`（从本机直接探测公网 URL；3xx 不跟随，按非 200 处理），任一非 HTTP 200 或请求失败（或 addresses 缺目标端口）返回 409 `HEALTH_CHECK_FAILED`，列出全部失败项。成功 `200` 返回 `{ ok, ttsPort, faPort, checks: [{ role, port, sourceUrl, probeUrl, status }] }`。

- `POST /v1/gates/dispatch-evidence`：派发前 5s 采样器与 sglang 日志门禁。请求体：

```json
{
  "instanceId": "inst-...",
  "samplerJsonlPaths": ["/root/autodl-tmp/deploy-usage/tts.jsonl", "/root/autodl-tmp/deploy-usage/fa.jsonl"],
  "sglangLogPaths": ["/root/.pm2/logs/sglang-omni-out.log"],
  "faInstanceId": "fa-inst-...",
  "ttsPublicOrigin": "https://tts.example:8443",
  "faAlignEnvPath": "/root/projects/alignServer/.env",
  "requireAllowPrivateIps": true
}
```

  经既有 SSH 数据面（占用页面租约）在运行中实例上逐项只读检查：路径必须为绝对路径，目标必须存在、是普通文件、可读且字节数大于 0。任一不满足返回 409 `EVIDENCE_MISSING` 并指出具体路径与原因（不存在/不是普通文件/不可读/为空）；证据日志落 `<状态目录>/gates/<instanceId>/dispatch-evidence.log`。成功 `200` 返回 `{ ok, instanceId, checks: [{ kind, path, bytes }] }`。

  可选 FA→TTS 跨机核对与探活（不传任何 FA 字段时行为与上面完全一致）：

  - 触发条件：传入 `faInstanceId`、`ttsPublicOrigin`、`faAlignEnvPath`、`requireAllowPrivateIps` 中任意字段即触发 FA 检查；必须同时给出非空 `faInstanceId` 与 `ttsPublicOrigin`，否则返回 400 `CONFIG_INVALID`（不打开 SSH）。四个字段均不传时不触发 FA 检查、不打开 FA SSH、不执行 FA 探测。
  - `ttsPublicOrigin`：实时 TTS 公网 origin，只接受 `scheme://host[:port]`（scheme 只允许 http/https）；路径只允许空或单个 `/`；拒绝 userinfo、查询串、片段、控制字符、空白与非法端口。归一化口径与 alignServer 一致：scheme/host 小写、默认端口省略（`https://x:443` 等价 `https://x`）。
  - `faAlignEnvPath`：可选，FA 机上 alignServer 的 `.env` 路径；默认 `/root/projects/alignServer/.env`，必须是远端绝对路径，非法返回 400 `CONFIG_INVALID`。
  - `requireAllowPrivateIps`：可选布尔，默认 `false`。仅 `true` 时要求 `AUDIO_URL_ALLOW_PRIVATE_IPS` 为允许真值（`1`/`true`/`yes`/`on`，大小写不敏感、去空白）；`false` 或缺省时不要求该项。
  - FA 机 `.env` 只读核对：经既有 SSH 数据面在 FA 实例内只读解析 `.env`（支持 `KEY=VALUE`、`export ` 前缀、空白、引号、注释、CRLF、BOM；同名键以后出现为准），只输出脱敏状态标记，不回显 `.env` 原文或密钥。`AUDIO_URL_ALLOWED_ORIGINS` 按逗号切分归一化后必须精确包含 `ttsPublicOrigin`（不做通配或前缀匹配）；缺失、为空、不匹配或含非法条目返回 409 `EVIDENCE_MISSING`，消息含 `AUDIO_URL_ALLOWED_ORIGINS` 与实时 TTS origin。`requireAllowPrivateIps: true` 时 `AUDIO_URL_ALLOW_PRIVATE_IPS` 缺失、为空、`false`/`off` 或非法值同样返回 409 `EVIDENCE_MISSING`，消息写明期望 `true`。
  - FA 机内部只读 HTTP 探测：在 FA 实例内用 curl GET `<ttsPublicOrigin>/openapi.json`，超时 10 秒且不跟随重定向（3xx 按非 200 处理）；HTTP 非 200、超时、连接失败或 curl 非零退出返回 409 `HEALTH_CHECK_FAILED`，消息含探测 URL 与观测状态。`.env` 核对失败时不执行探测。
  - 证据日志：FA 检查输出落 `<状态目录>/gates/<faInstanceId>/dispatch-evidence-fa.log`，其中只含 `DEPLOYDECK_FA` 脱敏状态标记，不写 `.env` 明文或密钥。
  - 成功 `200` 在保留既有字段的同时附带脱敏的 `faCheck`：`{ instanceId, ttsPublicOrigin, alignEnvPath, allowedOriginsMatched, allowPrivateIpsRequired, allowPrivateIps, probeUrl, probeStatus }`；`allowPrivateIps` 为 `true`/`false`，键缺失、为空或非法时为 `null`。

### 7.8 Colab 独立子系统（`/v1/colab/*`）

Colab 子系统使用独立配置与专用 Chrome（CDP 9358、独立 profile、代理），与 AutoDL 的 `9222` 页面协调器、Plan/Run 和账本分离。完整端到端流程、实测锚点与环境变量见 [Google Colab 工作流手册](colab-workflow.md)；所有写请求仍沿用全局 Origin 白名单与 `application/json` 校验。

#### 只读查询与探活

- `GET /v1/colab/usage`：只读官方 `colab usage`，不启动或读取浏览器。`200` 返回 `{ "balanceCu": 984.65, "usageRatePerHr": 13.1, "activeAssignments": 1 }`；CLI 不可用或输出格式不符返回 503 `COLAB_CLI_UNAVAILABLE`，未登录返回 503 `COLAB_LOGIN_REQUIRED`。
- `GET /v1/colab/status`：对 `127.0.0.1:9358/json/version` 做短超时连通探测。不可达时不启动浏览器，返回 `{ "cdpPort": 9358, "cdpReachable": false, "signedIn": false, "loginRequired": true, "colabUrl": "...", "proxyUrl": "...", "chromeProfileDir": "...", "loginCommand": "..." }`。可达时打开独立页面判断登录态并关闭驱动；已登录时 `loginRequired:false`、`loginCommand:null`。
- `POST /v1/colab/probe`：请求体可空（无活跃会话时返回 503 `COLAB_TUNNEL_ERROR`）或严格 `{ "session": "<endpoint>" }`。经官方 `/colab/ssh` 只读执行 GPU 与磁盘探测，`200` 返回 `{ "session", "reachable": true, "gpuModel": "NVIDIA A100-SXM4-80GB" | null, "vramMiB": 81920 | null, "contentFreeBytes": 123456 | null, "durationMs": 12 }`；SSH/超时/解析失败返回 503 `COLAB_TUNNEL_ERROR`。

#### A1 原生 `/files/` 文件下载（`GET/HEAD /v1/colab/files`）

- `GET /v1/colab/files?session=<endpoint>&path=<remotePath>` 与 `HEAD /v1/colab/files?...`：受管只读文件下载入口。查询参数严格只接受 `session` 与 `path`；`path` 必须是 `/content` 下的规范文件路径（例如 `/content/asyncProxyServer/artifacts/task_1.opus`），拒绝 `..`、`.` 段、反斜杠、控制字符、`?`/`#`、`%` 编码与空段；违规返回 400 `INVALID_INPUT`。
- 服务按 `session`（官方 endpoint）从本机官方 `colab_cli` 的 `list_assignments()` 解析最新 `runtime_proxy_info.url` 与 `token`（凭据解析子进程同样注入配置的 `colab.proxyUrl` 代理环境：`http_proxy`/`https_proxy`/`HTTP_PROXY`/`HTTPS_PROXY`/`no_proxy`/`NO_PROXY`），仅内存短时缓存（默认 5 分钟，不落盘、不进日志与错误消息）。原生 HTTPS 请求经配置的 `colab.proxyUrl`（默认 `http://127.0.0.1:10808`，HTTP CONNECT）发往 `{runtimeUrl}/files/content/...`，携带 `X-Colab-Runtime-Proxy-Token` 与 `X-Colab-Client-Agent: colab-cli`。绝不调用会触发建机的 `colab ssh -s`。
- 请求头透传 `Range`、`If-Range`、`If-None-Match`；响应纯流式转发，不整文件缓冲，透传状态码 `200`、`206`、`304`、`416` 与关键响应头 `Content-Type`、`Content-Length`、`Content-Range`、`Accept-Ranges`、`ETag`、`Last-Modified`（`404` 映射为 404 `COLAB_FILE_NOT_FOUND`）。
- 上游 `401`/`403`，或命中缓存 token 首次 `404` 时，强制刷新官方凭据并重试 1 次；最多重试 1 次，不循环。最终认证失败映射为 502 `COLAB_FILES_PROXY_ERROR`。无活跃 assignment 返回 404 `COLAB_SESSION_NOT_FOUND`。
- 内置 FIFO 并发限制器（默认 `3`，范围 `1..16`）；客户端提前断开或服务退出时中止排队/等待响应头的请求并销毁上游流，释放槽位。所有错误只返回稳定错误码与脱敏消息，不含官方 proxy token 或 `ECONNREFUSED`/`ENOENT` 等系统码。

示例：

```bash
curl -sS -D - -o task_1.opus \
  'http://127.0.0.1:8787/v1/colab/files?session=<endpoint>&path=/content/asyncProxyServer/artifacts/task_1.opus'
curl -sS -I 'http://127.0.0.1:8787/v1/colab/files?session=<endpoint>&path=/content/asyncProxyServer/artifacts/task_1.opus'
curl -sS -H 'Range: bytes=0-1048575' -o part.bin \
  'http://127.0.0.1:8787/v1/colab/files?session=<endpoint>&path=/content/asyncProxyServer/artifacts/bundle.bin'
```

#### 隧道与本地下载排队代理

- `POST /v1/colab/tunnels`：严格请求体：

```json
{
  "session": "<endpoint>",
  "forwards": [
    {
      "remotePort": 6006,
      "localPort": 26006,
      "queueHttp": true,
      "directFilesRoutes": [
        {
          "urlPrefix": "/download/",
          "remoteBaseDir": "/content/asyncProxyServer/artifacts",
          "maxConcurrency": 3
        }
      ]
    },
    { "remotePort": 6008, "localPort": 26008 }
  ],
  "maxHttpConcurrency": 3
}
```

  `session` 非空；`forwards` 至少一项，`remotePort`/`localPort` 为 1–65535 整数，`queueHttp` 可选布尔；`maxHttpConcurrency` 可选整数 `1..16`，缺省 `3`。`directFilesRoutes` 完全可选：`urlPrefix` 必须以 `/` 开头且不得含 `..`、查询串、反斜杠、`%` 编码或控制字符；`remoteBaseDir` 必须在 `/content` 下且无 `..`；`maxConcurrency` 可选整数 `1..16`，缺省沿用 `3`；非法配置返回 400 `CONFIG_INVALID`。官方 `/colab/ssh` 桥接按 `session` 的 endpoint 从本机 `colab_cli` 的 `list_assignments()` 取最新 proxy token 并调用官方桥接实现；不进入 `colab ssh -s` 的自动创建分支，未找到 endpoint 时返回 `COLAB_TUNNEL_ERROR`。成功 `201` + `Location: /v1/colab/tunnels/<tunnelId>`，返回 TunnelView：

```json
{
  "tunnelId": "colab-tunnel-...",
  "session": "<endpoint>",
  "state": "open | closed | failed",
  "openedAt": "...",
  "closedAt": null,
  "closeReason": null,
  "error": null,
  "forwards": [
    {
      "remotePort": 6006,
      "localPort": 26006,
      "queueHttp": true,
      "internalPort": 41001,
      "stats": {
        "activeWs": 0,
        "activeHttp": 0,
        "queued": 0,
        "totalHttp": 0,
        "totalDownload": 0,
        "directFilesActive": 0,
        "directFilesQueued": 0,
        "directFilesTotal": 0,
        "directFilesBytes": 0,
        "directFilesErrors": 0
      },
      "directFilesRoutes": [
        {
          "urlPrefix": "/download/",
          "remoteBaseDir": "/content/asyncProxyServer/artifacts",
          "maxConcurrency": 3
        }
      ]
    }
  ],
  "controlSocketPath": "<状态目录>/colab/tunnels/<tunnelId>.sock",
  "links": {
    "self": "/v1/colab/tunnels/<tunnelId>",
    "stop": "/v1/colab/tunnels/<tunnelId>/stop"
  }
}
```

  队列代理只绑回环，普通 HTTP 请求 FIFO 限并发并显式 `Connection: close`；WebSocket 升级连接直接透传 TCP，不进入 HTTP 队列。配置 `directFilesRoutes` 时，即使 `queueHttp` 未显式设 `true`，该转发也会由本地代理承接：命中前缀的 `GET`/`HEAD` 请求提取相对路径并做严格防穿越/防编码逃逸校验后，经 A1 原生 `/files/` 通道流式下载，完全绕开 `/colab/ssh` 隧道；相对路径非法直接返回 400 `INVALID_INPUT`，绝不回落到隧道。其余请求（`POST`、`DELETE`、未命中前缀的 `GET`、`/health`、WebSocket 升级等）100% 保持原样走 `/colab/ssh` 隧道。`queueHttp` 未启用且无 `directFilesRoutes` 时 `internalPort` 与 `stats` 为 `null`；`directFilesRoutes` 未配置时为空数组。`stats` 中 `directFilesTotal` 为命中前缀的请求总数，`directFilesBytes` 为转发响应体字节数，`directFilesErrors` 为失败、非法或非成功状态请求数，`directFilesActive`/`directFilesQueued` 为当前执行与排队数；停隧道或服务退出时中止执行中的 A1 请求并回收代理与统计状态。控制 socket 只允许落受管状态目录，拒绝 `/tmp` 与 `/var/tmp`；服务退出时自动清理全部隧道与代理。隧道转发异常、探活或官方桥接失败只返回稳定错误码 `COLAB_TUNNEL_ERROR`，系统错误码不写入响应 `error.code`。
- `GET /v1/colab/tunnels`：`200` 返回 `{ "tunnels": [TunnelView, ...] }`。
- `POST /v1/colab/tunnels/:tunnelId/stop`：请求体为空或 `{}`；停止隧道并返回关闭后的 TunnelView（200）。未知 `tunnelId` 返回 404 `COLAB_TUNNEL_NOT_FOUND`。隧道异常或探活/转发失败返回 503 `COLAB_TUNNEL_ERROR`。

#### 防降级分卡与两重验证停机

- `POST /v1/colab/runtime/acquire`：严格请求体：

```json
{
  "preferredGpus": ["A100"],
  "allowedGpus": ["A100"],
  "highRam": true,
  "maxAttempts": 6,
  "retryDelayRangeSec": [180, 300]
}
```

  `preferredGpus`/`allowedGpus` 为非空字符串数组；`highRam` 可选布尔，缺省 `true`；`maxAttempts` 可选整数 `1..12`，缺省 `6`；`retryDelayRangeSec` 可选 `[最小秒, 最大秒]` 非负整数且最小不大于最大，缺省 `[180, 300]`。同一时刻只允许一个未结束的 acquire 任务，冲突返回 409 `COLAB_ACQUIRE_CONFLICT`。成功 `202` + `Location: /v1/colab/runtime/jobs/<jobId>`，返回 ColabAcquireJobView：

```json
{
  "jobId": "colab-acquire-...",
  "state": "pending | running | waiting | succeeded | failed | cancelled",
  "startedAt": "...",
  "finishedAt": null,
  "preferredGpus": ["A100"],
  "allowedGpus": ["A100"],
  "highRam": true,
  "maxAttempts": 6,
  "attempts": 0,
  "retryDelayRangeSec": [180, 300],
  "nextRetryAt": null,
  "selectedGpu": null,
  "assignedGpu": null,
  "session": null,
  "cancelRequestedAt": null,
  "error": null,
  "links": {
    "self": "/v1/colab/runtime/jobs/<jobId>",
    "cancel": "/v1/colab/runtime/jobs/<jobId>/cancel"
  }
}
```

  作业后台执行：未登录快速失败为 503 `COLAB_LOGIN_REQUIRED`；连接后立刻以官方 `colab sessions` 校验实际硬件是否命中 `allowedGpus`，静默降级时执行停机归零并按区间随机等待后重试；次数耗尽终态 `failed`、错误码 `COLAB_ACQUIRE_EXHAUSTED`（409）。连接判定要求页面 `pageConnected: true` 且出现获取前 baseline `colab sessions` 之外的新 endpoint；获取前已有会话不算成功。 硬件名称比对大小写不敏感，空值/`NONE` 归为 `CPU`，兼容新版页面的 `GPU,A100`、`A100 GPU`、`v6e-1 TPU` 等写法。未分类错误只返回稳定错误码 `UNEXPECTED`，系统错误码不透出。`GET /v1/colab/runtime/jobs/:jobId` 查询任务，未知返回 404 `COLAB_ACQUIRE_NOT_FOUND`。
- `POST /v1/colab/runtime/jobs/:jobId/cancel`：请求体为空或 `{}`，立即中止等待循环并置 `cancelled`，`202` 返回当前 ColabAcquireJobView；已结束任务幂等返回当前视图；未知返回 404 `COLAB_ACQUIRE_NOT_FOUND`。若任务正在连接等待，取消会立即停止后续 `colab sessions` 轮询并关闭当前驱动，不等待连接超时。
- `POST /v1/colab/runtime/stop`：请求体为空或 `{}`。顺序执行：停全部 Colab 隧道/代理 → 探测 `127.0.0.1:9358` CDP，离线时不启动 Chrome 并记 `webDisconnect.reason: "cdp_unreachable"`，在线时尝试网页断开删除 → 官方 `colab sessions`/`colab usage` 检查并对仍有活跃 assignment 的每个 endpoint 补发官方 `colab stop --session` → 轮询复核，每轮发现活跃会话都会重试 `stop`。`webDisconnect.reason` 可为 `null`、`cdp_unreachable`、`menu_disabled`、`menu_unavailable`、`confirm_unavailable`、`no_driver` 或具体错误消息。`200` 返回：

```json
{
  "verified": true,
  "sessions": [],
  "usage": { "balanceCu": 984.65, "usageRatePerHr": 0, "activeAssignments": 0 },
  "webDisconnect": { "attempted": true, "disconnected": false, "reason": "menu_disabled" },
  "fallbackStoppedEndpoints": ["<endpoint>"],
  "verifiedAt": "2026-12-24T08:05:00.000+08:00"
}
```

  复核后仍非零（`sessions` 非空、`usageRatePerHr !== 0` 或 `activeAssignments !== 0`）返回 409 `COLAB_TEARDOWN_ESCALATED`，必须人工介入。`COLAB_TEARDOWN_ESCALATED`、`COLAB_ACQUIRE_CONFLICT`、`COLAB_ACQUIRE_EXHAUSTED` 为 409；`COLAB_LOGIN_REQUIRED`、`COLAB_CLI_UNAVAILABLE`、`COLAB_TUNNEL_ERROR` 为 503；文件下载边界错误 `INVALID_INPUT` 为 400，`COLAB_SESSION_NOT_FOUND`/`COLAB_FILE_NOT_FOUND` 为 404，`COLAB_FILES_PROXY_ERROR` 为 502。作业未分类失败返回 `UNEXPECTED`；两类错误都只返回 Deploydeck 稳定错误码，不透出 `ECONNREFUSED`、`ENOENT` 等系统码。

## 8. CLI 能力审计与替代（阶段 4 完成）

阶段 4 已删除 `src/cli/**`、`bin` 入口、`commander` 依赖与旧 `POST /v1/exec`；所有既有可用能力均有非 CLI 入口：

| 原 CLI/能力 | HTTP/Web 入口 | 说明 |
|---|---|---|
| `profile list` | `GET /v1/profiles` | 只读配置 |
| `plan create` / `plan show` | `POST/GET /v1/plans`、`GET /v1/plans/:id` | 创建/查看计划；`balance=true` 显式读余额 |
| `run-deploy` | `POST/GET /v1/runs`、`GET /v1/runs/:id`、`POST /v1/runs/:id/cancel` | 异步执行、轮询与取消 |
| `status` | `GET /v1/status` | 计划/实例/花费/账本摘要 |
| `teardown` | `POST /v1/plans/:planId/teardown` | 同步销毁、确认消失、账本封口 |
| `login` | `POST /v1/login`、`GET /v1/login/:id`、`GET /v1/login` | 异步 job；可见窗口人工登录 |
| `shell <id>`（交互） | `GET /terminal?instance=<id>` + `GET /v1/instances/:id/pty` | Web PTY（WebSocket） |
| `shell <id> -- <cmd>` | `POST /v1/instances/:id/exec` | 非交互命令，完整输出落盘 |
| `probe` | `POST /v1/instances/:id/probe` | 只读连通性探测 |
| `power` | `POST /v1/instances/:id/power` | `action: on|off` |
| `switch` | `POST /v1/instances/:id/switch` | 关机→目标形态开机→复验 |
| `addresses` | `GET /v1/instances/:id/addresses` | 平台入口地址 |
| `creds` | `POST /v1/instances/:id/credentials` | 显式 confirm + no-store；密码不落日志/错误/页面 |
| `tunnel` | `POST/GET /v1/tunnels`、`GET /v1/tunnels/:id`、`POST /v1/tunnels/:id/stop` | 服务端生命周期与超时清理 |
| `mcp`（stdio） | `/mcp`（Streamable HTTP）、`GET /v1/mcp/status` | 默认关闭（`DEPLOYDECK_MCP=1` 启用）；旧 stdio 入口已删除 |
| `plan-guard` / `idle-guard` | 服务内常驻循环 + `GET /v1/guards` + `POST /v1/guards/{plan-guard,idle-guard}/run` | 默认行为不变；单轮排障用 POST |
| `service status` | `GET /v1/health` | 服务状态/pid/版本/启动时刻；含 `traceStorageWarning`（trace 目录 >1 GiB 时的只提示告警） |
| `pages` / `cleanup` / `kill` | `GET /v1/pages`、`POST /v1/pages/cleanup`、`POST /v1/kill` | 页面清单 / 安全回收重复控制台标签页（`dryRun`）/ 中止占用者 |
| `ledger` / `plan extend` | 不新增 | 原本为 `NOT_IMPLEMENTED` 占位，无可用能力；账本摘要见 `GET /v1/status` |

阶段 4 后代码/脚本/文档中不应再有 CLI 执行入口或 `/v1/exec` 调用；历史 ADR 与旧设计文档保留但已标注被 ADR-0009 取代。

## 9. 明确不暴露（后续）

完整用户鉴权、把凭据/DOM 暴露给任意网页、账号密码输入/保存、平台外 SSH 跳板/任意主机转发、新增 MCP 工具、guard 启停/间隔配置管理、`ledger` 完整读取与 `plan extend` 均不在当前 REST API 内；现有 `GET /v1/instances/:id/pty` WebSocket 协议保持不变。

## 10. 已知限制

- REST 的 `exec` 页面租约超时取 `max(5 分钟, timeoutSeconds + 60 秒)`，以覆盖长命令；SSH 本身仍受 `timeoutSeconds` 限制。
- 取消后若真实控制台通道因中止无法完成失败收尾停机，沿用既有失败语义落 `stray`/`escalated` 交人工处理，不写错账；页面租约仍会释放。
- 不提供 Run 事件推送（SSE/WS），轮询 `GET /v1/runs/:runId` 即可。
- Login job 与 tunnel 记录只在内存中；服务重启不保留历史，安全清理由服务关闭逻辑负责。
- Credential 端点仍依赖 Loopback+Origin 边界而非完整用户鉴权（见 ADR-0008）；guard 单轮 POST 端点可触发真实停机/销毁，调用方须按写接口对待。
- 旧 `/v1/exec` 已删除并返回 404 `NOT_FOUND`；`dist` 不再产出 CLI 产物。
