# REST API（阶段 2）

基准地址：服务默认监听 `http://127.0.0.1:8787`。资源型 REST 与既有 `/v1/exec` 并行存在；
CLI 仍经 `/v1/exec` 调用原有命令实现，旧端点契约保持不变。

所有新端点走共享应用用例层（`src/app/`），不调用 `/v1/exec`、不解析 argv；
请求体/查询参数由 zod 校验；控制台动作接入同一 `pageCoordinator`（单页串行）与共享访问闸门。

## 1. 统一响应与错误模型

成功响应为 JSON；`/v1/exec` 仍为 NDJSON，Web PTY 仍为 WebSocket。

失败响应统一为：

```json
{ "error": { "code": "CONFIG_INVALID", "message": "请求参数非法。", "details": { "issues": [] } } }
```

`details` 仅在校验等场景出现。业务错误保留原 `DeploydeckError.code`：

| HTTP | code | 含义 |
|---|---|---|
| 400 | `CONFIG_INVALID` | JSON/字段/查询参数/尺寸等校验失败 |
| 403 | `FORBIDDEN_ORIGIN` | 写请求的 `Origin` 不在白名单 |
| 404 | `INSTANCE_NOT_FOUND`、`STATE_FILE_MISSING`、`PLAN_INVALID`（计划不存在）、`RUN_NOT_FOUND` | 资源不存在 |
| 409 | `PLAN_INVALID`（过期/关闭/状态不符）、`CONSOLE_PAGE_BUSY`、`INSTANCE_NOT_RUNNING`、`INSTANCE_FORM_MISMATCH`、`COMMAND_ABORTED`、`HOST_KEY_CHANGED`、`STATE_LOCK_TIMEOUT`、`POWER_ON_FAILED`、`POWER_OFF_FAILED`、`POWER_OFF_TIMEOUT`、`SHELL_FAILED`、`HUMAN_REQUIRED` 等业务冲突 | 当前状态不允许/业务失败；默认业务错误归 409，错误码保持原样 |
| 409 | `RUN_NOT_CANCELLABLE` | 执行已结束，取消请求被拒绝 |
| 415 | `UNSUPPORTED_MEDIA_TYPE` | 需要 JSON 请求体的端点收到非 `application/json` |
| 429 | `CONSOLE_ACCESS_BLOCKED` | 控制台访问额度硬停 |
| 501 | `NOT_IMPLEMENTED` | 未实现能力 |
| 502 | `SSH_AUTH_FAILED`、`SSH_CONNECT_FAILED`、`SSH_COMMAND_TIMEOUT`、`BROWSER_CHANNEL_FAILED`、`PROBE_FAILED`、`ADDRESSES_UNAVAILABLE`、`CONSOLE_PARSE_FAILED` | 远端/浏览器通道失败 |
| 503 | `LOGIN_REQUIRED`、`PLATFORM_MAINTENANCE`、`CHROME_LAUNCH_FAILED`、`CHROME_BACKGROUND_LAUNCH_UNAVAILABLE`、`SERVICE_UNAVAILABLE` | 需要人工介入或服务不可用 |
| 500 | `UNEXPECTED` | 未包装的内部异常 |

非 `GET/HEAD/OPTIONS` 请求若带 `Origin` 头，必须精确命中 Origin 白名单（与 Web PTY 一致；缺省为实际监听端口的回环 Origin，可用 `DEPLOYDECK_SERVICE_ALLOWED_ORIGINS` 覆盖），否则 403。非浏览器本机客户端不带 `Origin` 时放行；带请求体的新端点要求 `Content-Type: application/json`（否则 415）。全局请求体上限仍为 1 MiB。服务默认只绑定 `127.0.0.1`；本轮不做完整用户鉴权（阶段 3 再收敛 login/tunnel/凭据边界）。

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

**同步完成**（沿用 `teardown` 语义：等待销毁并确认实例从控制台消失，最多受命令层 5 分钟超时约束）。成功 `200`：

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

重复 teardown 或已关闭计划返回 409 `PLAN_INVALID`；实例未确认消失转 `escalated` 并返回 409 `INSTANCE_NOT_GONE`；账本结算、计划关闭与去重规则同 CLI。

## 4. Status

### `GET /v1/status`

`200`：与 `deploydeck status --json` 等价：`{ "plans": [StatusPlanView], "ledger": { "status": "missing|present", "entryCount": n, "recentEntries": [...] } }`。有生效计划时读一次控制台实例列表；无生效计划不打开浏览器。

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

只改电源状态，不建计划/不写账本；失败语义同 CLI（`POWER_ON_FAILED` / `POWER_OFF_FAILED` 等）。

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

对应 `shell <instanceId> -- <command>` 的非交互形态（走 SSH `exec`，不开 PTY）。请求体：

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

## 7. 明确不暴露（阶段 3/后续）

`creds`（敏感凭据）、`login`、`tunnel`、`mcp`、`plan-guard`/`idle-guard` 管理端点、`ledger` 读取与 `plan extend` 占位均不在本轮 REST API 内；现有 `GET /v1/instances/:id/pty` WebSocket 保持不变。

## 8. 已知限制

- REST 的 `exec` 页面租约超时取 `max(5 分钟, timeoutSeconds + 60 秒)`，以覆盖长命令；SSH 本身仍受 `timeoutSeconds` 限制。
- 取消后若真实控制台通道因中止无法完成失败收尾停机，沿用既有失败语义落 `stray`/`escalated` 交人工处理，不写错账；页面租约仍会释放。
- 本轮不提供 Run 事件推送（SSE/WS），轮询 `GET /v1/runs/:runId` 即可。
