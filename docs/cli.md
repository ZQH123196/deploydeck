# CLI 命令面

> 契约来源：[Phase 2 spec](specs/deploydeck-phase2.md) 第 12 节、[Phase 3 spec](specs/deploydeck-phase3-shell.md) 第 3 与第 4 节、各工单验收。
> 实现入口：`src/cli/main.ts`；命令实现：`src/cli/commands/`；依赖装配：`src/cli/dependencies.ts`。
> 退出码与错误行格式见本文第 5 节。操作步骤版见 [操作手册](OPERATIONS.md)。

CLI 是唯一稳定接口。TUI、Web、Agent 都调用同一批命令，人也能直接跑。

外部项目接 deploydeck 时先读 [操作手册](OPERATIONS.md)。本文是命令的逐个参考。

## 1. 通用约定

### 1.1 `--json`

每条命令都支持 `--json`。它既可写在根命令之前，也可写在具体命令之后：

```bash
deploydeck --json status
deploydeck status --json
```

判据：`--json` 模式下 stdout 只有**一行一个 JSON 对象**，没有别的行。
进度、引擎日志与错误信息一律走 stderr。人读模式的结果走 stdout，进度走 stderr。

### 1.2 目录

| 目录 | 默认位置 | 谁能写 |
|---|---|---|
| 配置目录 | `~/.config/deploydeck` | 人写，机器只读 |
| 状态目录 | `~/.local/state/deploydeck` | 机器写 |

环境变量一览。环境变量只有一个读取入口（`src/config/paths.ts`），命令与动作模块不直接读：

| 变量 | 默认值 | 用途 |
|---|---|---|
| `DEPLOYDECK_CONFIG_DIR` | `~/.config/deploydeck` | 配置目录 |
| `DEPLOYDECK_STATE_DIR` | `~/.local/state/deploydeck` | 状态目录 |
| `DEPLOYDECK_CDP_PORT` | `9222` | 专用 Chrome 的 CDP 端口 |
| `DEPLOYDECK_CHROME_PROFILE_DIR` | WSL 下 `%LOCALAPPDATA%\deploydeck\chrome-profile`，其余 `<状态目录>/chrome-profile` | 专用 Chrome 的 user-data-dir |
| `DEPLOYDECK_CHROME_EXECUTABLE` | 按平台查找 | 专用 Chrome 可执行文件绝对路径 |
| `DEPLOYDECK_WINDOWS_PROFILE_ROOT` | `%LOCALAPPDATA%` | WSL 下 Chrome profile 的 Windows 根目录 |
| `DEPLOYDECK_CONSOLE_INSTANCE_LIST_URL` | `https://www.autodl.com/console/instance/list` | 控制台实例列表页地址。操作容器实例Pro 时置 `https://www.autodl.com/console/instance/pro/list`；一个进程只操作一个列表页 |
| `DEPLOYDECK_BALANCE_WARN_BELOW_YUAN` | 无 | 余额告警阈值（元）。`plan-guard` 必填，不配则启动报错 |
| `DEPLOYDECK_PLAN_GUARD_ENABLED` | `0` | 是否随服务启动 `plan-guard` |
| `DEPLOYDECK_SERVICE_HOST` | `127.0.0.1` | 服务监听地址 |
| `DEPLOYDECK_SERVICE_PORT` | `8787` | 服务监听端口 |
| `DEPLOYDECK_PTY_MAX_SESSIONS` | `4` | Web PTY 并发会话上限 |
| `DEPLOYDECK_PTY_IDLE_TIMEOUT_MS` | `600000` | Web PTY 空闲超时（毫秒） |
| `DEPLOYDECK_PTY_SESSION_TIMEOUT_MS` | `7200000` | Web PTY 单会话最长存活时间（毫秒） |
| `DEPLOYDECK_SERVICE_ALLOWED_ORIGINS` | 按实际端口的回环 Origin | WebSocket Origin 白名单，逗号分隔精确 Origin |

配置目录下 `profiles/<id>.jsonc` 与 `projects/<id>.jsonc` 分别放部署配置与项目清单。
完整布局见 [状态目录布局](state-layout.md)。

### 1.3 命令清单

| 命令 | 作用 |
|---|---|
| `service status` | 查看常驻服务是否运行、地址、pid、版本与启动时刻 |
| `profile list` | 列出配置目录里的全部部署配置 |
| `plan create` | 创建一份计划（授权窗口） |
| `plan show [planId]` | 列出全部生效计划，或显示单份 |
| `run-deploy` | 发起一次执行：在生效计划下获取实例，等 SSH 就绪并设置平台定时关机 |
| `status` | 查看生效计划、绑定实例的状态、单价、花费与账本摘要 |
| `teardown <planId>` | 销毁计划绑定的实例，确认消失后写账本并关闭计划 |
| `login` | 打开专用 Chrome，等人登录完成 |
| `plan-guard` | 计划层守护：过期计划销毁、预算熔断、余额告警。随服务运行；CLI 只保留 `--once` 排障 |
| `idle-guard` | 有卡机闲置停机：pm2 日志停了就停机。随服务运行；CLI 只保留 `--once` 排障 |
| `shell <instanceId>` | 连到运行中实例的交互式终端 |
| `shell <instanceId> -- <command>` | 用登录 shell 跑一条命令并返回远端退出码 |
| `power <instanceId>` | 开机或关机，并核实终态 |
| `switch <instanceId>` | 关机 → 按目标形态开机 → 复验形态 |
| `probe <instanceId>` | 确认实例能不能连上并执行一条命令 |
| `addresses <instanceId>` | 读实例的平台入口地址（6006 / 6008 公网域名） |
| `creds <instanceId>` | 读取实例的 SSH 登录信息 |
| `tunnel <instanceId>` | 把实例的远端端口转发到本机回环 |
| `plan extend` | 未实现（Phase 3），退出码 2 |
| `ledger` | 未实现（Phase 3），退出码 2 |

### 1.4 命令记录

一切命令都记，不分读命令与写命令，不分本进程执行与服务内执行。判据见 ADR-0006。

1. 记的是命令本身，不是页面动作。页面动作仍在 `access/events.jsonl`。
2. 一条命令两行：开始一行、结束一行，两行用 `id` 配对。
3. 开始行先落盘，再执行命令。进程被杀也看得到跑到哪一步。
4. 落点 `<状态目录>/commands.jsonl`，一行一条，只追加。
5. 一条命令一个 `outcome`，取值：`succeeded`、`failed`、`human-required`、`timeout`、`aborted`、`crashed`。

字段：

| 字段 | 出现位置 | 含义 |
|---|---|---|
| `phase` | 两行 | `start` 或 `end` |
| `id` | 两行 | 配对标识 |
| `at` | 两行 | 时刻，北京时间 ISO 串 |
| `command` | 两行 | 命令名。没有位置参数时为空串 |
| `argv` | 开始行 | 完整参数。凭据值已替换 |
| `origin` | 开始行 | `service` 或 `cli` |
| `cwd` | 开始行 | 发起进程的工作目录 |
| `pid` | 开始行 | 发起进程号 |
| `page` | 两行 | 用到的控制台页面：`targetId` 与 `url`。没有页面时为 `null` |
| `durationMs` | 结束行 | 起止之间的毫秒数 |
| `exitCode` | 结束行 | CLI 退出码：0、1、2 |
| `outcome` | 结束行 | 结论，见上 |
| `errorCode` | 结束行 | 错误码。成功时为 `null` |
| `detail` | 结束行 | 人可读结论。成功时为 `null` |
| `remoteExitCode` | 结束行 | 远端进程退出码。只有 `shell --` 有 |
| `powerOnMode` | 结束行 | 目标形态。`power`、`switch` 有 |

示例：

```json
{"phase":"start","id":"9f1c","at":"2026-12-13T12:00:00.000+08:00","command":"power","argv":["power","af9c-1","--off"],"origin":"service","cwd":"/srv/deploydeck","pid":4123,"page":{"targetId":"A1B2","url":"https://www.autodl.com/console/instance/list"}}
{"phase":"end","id":"9f1c","at":"2026-12-13T12:00:42.000+08:00","command":"power","durationMs":42000,"exitCode":0,"outcome":"succeeded","errorCode":null,"detail":null,"page":{"targetId":"A1B2","url":"https://www.autodl.com/console/instance/list"},"powerOnMode":"no-gpu"}
```

判据：

1. `power` 的开机成功与失败看 `outcome` 与 `exitCode` 两栏，不看人读输出。
2. 超时与被 `kill` 由服务判定：命令已正常收尾也记 `timeout` 或 `aborted`。
3. 参数错误记 `failed`，不记 `crashed`。`crashed` 只给未预料的异常。
4. `--password`、`--token`、`--secret` 这类开关的值记成 `***`。凭据只记引用名。
5. 只记真正执行的命令。连不上服务时命令没有执行，也就没有记录，只报 `SERVICE_UNAVAILABLE`。

## 2. 命令

### 2.1 `profile list`

```bash
deploydeck profile list [--json]
```

读 `<配置目录>/profiles/`。任一文件非法时一次报完全部问题，退出码 2。

人读输出一行一份配置，列：ID、项目、provider、开机、时长(分)、预算(元)、失败后。
开机列写「有卡」或「无卡」，对应 Profile 的 `powerOnMode`。

`--json` 输出形状：

```json
{ "profiles": [ { "id": "asyncproxy-dev", "project": "asyncproxy-server", "...": "..." } ] }
```

### 2.2 `plan create`

```bash
deploydeck plan create --profile <id> [--ttl <minutes>] [--budget <yuan>] [--json]
```

读配置目录里的 Profile，用 provider 的静态能力声明校验（不打开浏览器），落盘一份计划。
`--ttl` 与 `--budget` 覆盖 Profile 里的默认值。

`--json` 输出形状：

```json
{
  "plan": { "id": "plan-...", "profileId": "asyncproxy-dev", "createdAt": "...", "expiresAt": "...", "budgetCapYuan": 6, "spentYuan": 0, "state": "active", "instanceId": null },
  "timedShutdownAt": "2026-11-25T03:40:00+08:00",
  "onDeployFailure": "keep-container"
}
```

`timedShutdownAt` = `expiresAt` 减 5 分钟安全余量（spec 第 7.4 节）。

### 2.3 `plan show`

```bash
deploydeck plan show [planId] [--balance] [--json]
```

- 不带参数：列出全部生效计划及剩余时长。
- 带参数：显示单份计划。计划不存在时退出码 1。
- `--balance`：打开控制面读账户余额。不带时输出明确写「余额未读取」，不拿预算余量冒充余额。
  需要读余额时会检查登录态，未登录退出码 2。

`--json` 输出形状（单份：`plan`；列表：`plans`）：

```json
{
  "plan": { "...": "..." },
  "remainingMinutes": 59,
  "spentYuan": 0.5,
  "remainingBudgetYuan": 5.5,
  "state": "active",
  "timedShutdownAt": "2026-11-25T03:40:00+08:00",
  "balanceYuan": 100.5
}
```

```json
{ "plans": [ { "...": "同上，单份 PlanView" } ], "balanceYuan": 100.5 }
```

`balanceYuan` 为 `null` 表示本次没有读取余额（没给 `--balance`，或控制面不可用）。

### 2.4 `run-deploy`

```bash
deploydeck run-deploy --plan <planId> [--run-id <id>] [--json]
deploydeck run-deploy --profile <profileId> [--create-plan] [--run-id <id>] [--json]
```

`--plan` 与 `--profile` 必须且只能给一个。

| 参数 | 含义 |
|---|---|
| `--plan <planId>` | 直接用这份计划 |
| `--profile <profileId>` | 找该 Profile 的生效计划：恰好一份用它；多于一份报错并列出 id；一份都没有则失败 |
| `--create-plan` | 显式授权 `--profile` 在没有生效计划时新建一份。只能与 `--profile` 一起用 |
| `--run-id <id>` | 指定执行 id。测试注入固定值用；默认由 CLI 生成 `run-<时间戳>-<随机>` |

`run-deploy` 的步骤固定：获取实例（开机复用或克隆）、等 SSH 就绪、读单价复核预算与余额、设置平台定时关机。
失败即停，后续步骤不执行。

判据：`run-deploy` 成功只保证「实例已获取、SSH 端点已就绪」。它不保证业务服务可用。
`run-deploy` 不在实例里执行任何命令，执行记录里没有 `ssh` 类型步骤。
连通性探测归独立命令 `probe`，见本文 `probe` 一节。

判据：装环境、拉代码、起服务不由 `run-deploy` 执行。用 `shell` 自己跑，见本文 `shell` 一节。

两条路径都要过「有生效计划」这一关（spec 第 9.1 节）。没有生效计划时 `--profile` 报业务失败
（退出码 1），错误信息给出 `deploydeck plan create --profile <id>` 与 `--create-plan` 两条出路；
`run-deploy` 自己不会创建计划。

顺序判据：CLI 先定 run id、建 `runs/<runId>/`，再把 provider 的 `logDir` 指到该目录，
最后把同一个 id 交给执行引擎。控制台证据因此落进本次 run 的目录。

未登录（控制台页面出现登录入口）时退出码 2，且不会创建 provider：不点任何按钮、不动任何实例。

`--json` 输出形状：

```json
{
  "runId": "run-20261125-023500-1a2b",
  "planId": "plan-20261125-023000-9f8e",
  "mode": "reuse",
  "instanceId": "af9c49bd44-8ee624d7",
  "commitSha": null,
  "state": "succeeded",
  "unitPriceYuanPerHour": 1.2,
  "timedShutdownAt": "2026-11-25T03:40:00+08:00",
  "steps": [
    {
      "stepId": "power-on",
      "kind": "console",
      "command": "powerOn(af9c49bd44-8ee624d7)",
      "exitCode": 0,
      "startedAt": "2026-11-25T02:35:01+08:00",
      "finishedAt": "2026-11-25T02:35:20+08:00",
      "stdoutTail": "",
      "stderrTail": "",
      "stdoutBytes": 0,
      "stderrBytes": 0,
      "logPath": "/home/.../runs/run-20261125-023500-1a2b/logs/power-on.log",
      "screenshotPaths": []
    }
  ]
}
```

走 `--profile --create-plan` 且当场新建计划时，多一个 `createdPlanId` 字段。

判据：

1. `steps` 只含实际跑过的步骤。任一步失败后，后续步骤不出现在这里。
2. `commitSha` 恒为 `null`：引擎不锁定代码版本。
3. `screenshotPaths` 恒为空数组：`Provider` 端口没有把截图路径回传的位置。

### 2.5 `status`

```bash
deploydeck status [--json]
```

列出全部生效计划、绑定的实例、实例当前状态、单价、累计花费，以及账本行数与最近 5 行。
没有生效计划时不打开控制台（省掉一次登录态检查）；有生效计划时需要读控制台，
未登录时退出码 2。

`--json` 输出形状：

```json
{
  "plans": [
    {
      "planId": "plan-...",
      "profileId": "asyncproxy-dev",
      "state": "active",
      "expiresAt": "2026-11-25T03:45:00+08:00",
      "remainingMinutes": 59,
      "instanceId": "af9c49bd44-8ee624d7",
      "instanceStatus": "running",
      "instanceStatusRaw": "运行中",
      "gpuSpec": "RTX 5090(32GB)",
      "unitPriceYuanPerHour": 1.2,
      "spentYuan": 0.5,
      "budgetCapYuan": 6
    }
  ],
  "ledger": {
    "status": "present",
    "entryCount": 1,
    "recentEntries": [ { "...": "账本行，最多 5 行" } ]
  }
}
```

单价来自 `prices/<profileId>-<slot>.jsonc` 的最近一次观测，`slot` 是开机形态（`gpu` 或 `no-gpu`）：
实例列表给出了实测形态时按实测形态取槽，否则取 `gpu` 槽。没观测过时为 `null`。

`ledger.status` 区分「账本文件不存在」（`missing`）与「账本存在但为空」（`present` + `entryCount: 0`）。
文件不存在时人读输出也明说，不冒充 0 行。

### 2.6 `teardown`

```bash
deploydeck teardown <planId> [--json]
```

销毁计划绑定的实例，确认该实例从控制台列表消失后：

1. 写一行账本（同一实例生命周期只写一行，重复执行不重复记账）。
2. 把该行金额加到计划的 `spentYuan`。
3. 计划转 `closed`。

未确认消失时计划转 `ESCALATED`，退出码 2，不自动重试。
计划不存在、已关闭、未绑定实例时退出码 1。
实例已不在控制台列表、但账本没有它的记录时退出码 2：停止时刻无法确定，不编金额。

执行记录缺 `instanceAcquiredAt`、`gpuSpec`、`unitPriceYuanPerHour` 任一字段时退出码 2，
不做任何销毁动作：错误信息说清缺哪个字段、去 `runs/<runId>.jsonc` 核对。
账本文件丢失但计划上已有 `spentYuan` 时同样退出码 2：继续结算会重复记账。

未登录时退出码 2，且不改动任何实例。

`--json` 输出形状：

```json
{
  "planId": "plan-...",
  "instanceId": "af9c49bd44-8ee624d7",
  "state": "closed",
  "ledgerEntry": { "planId": "...", "runId": "...", "instanceId": "...", "gpuSpec": "...", "startedAt": "...", "stoppedAt": "...", "unitPriceYuanPerHour": 1.2, "amountYuan": 0.6 },
  "spentYuan": 1.1,
  "budgetCapYuan": 6,
  "budgetExhausted": false
}
```

`ledgerEntry` 为 `null` 表示该实例生命周期已有账本行，本次未重复记账。

### 2.7 `login`

```bash
deploydeck login [--timeout <seconds>] [--json]
```

打开专用 Chrome 并等到页面不再出现登录入口。`--timeout` 默认 300 秒。
不填账号密码：登录只由人完成。超时退出码 2。

`--json` 输出形状：

```json
{ "url": "https://www.autodl.com/console/instance/list", "elapsedMs": 12000, "screenshotPaths": [] }
```

### 2.8 `plan-guard`

```bash
deploydeck plan-guard [--interval-minutes <n>] [--once] [--json]
```

生产形态下由服务进程常驻执行，实现 spec 第 9.3 节的第二层（计划层）与第三层（余额层）。
CLI 的常驻模式只用于排障；生产不要用 CLI 起循环。每轮做三件事：

1. 过期的生效计划：绑定了实例就执行销毁链；确认消失后写账本、把金额记回 `spentYuan`、
   计划转 `closed`；未确认消失则计划转 `escalated`，打 error 日志。没有绑定实例的过期
   计划直接转 `closed`（没有可销毁对象）。
2. 仍生效但 `spentYuan >= budgetCapYuan` 的计划：销毁并转 `closed`。
3. 读账户余额；低于 `DEPLOYDECK_BALANCE_WARN_BELOW_YUAN` 时打 warn。没有生效计划时改为每小时读一次。

| 参数 | 含义 |
|---|---|
| `--interval-minutes <n>` | 巡检间隔分钟数。**默认 5**（spec 第 9.3 节的判据） |
| `--once` | 只巡一轮就退出。测试与人工排查用 |
| `--json` | 只与 `--once` 一起用；输出一轮巡检报告 |

判据：

- 整轮循环复用一个控制台标签页与会话；不在每份计划前新建页面。
- 浏览器连不上时**降级为告警，不静默**：记 error 日志、本轮剩余计划动作留给下一轮，
  进程不退出，已有实例不受影响。
- 控制台访问硬停**不降级**：抛 `CONSOLE_ACCESS_BLOCKED`，循环按 `retryAt` 退避；给不出时刻时 1 小时后重查。
- `plan-guard --once` 的退出码不因 `escalated` 或降级而改变：完成一轮即 0。
- 余额告警阈值必须显式配置。没有 `DEPLOYDECK_BALANCE_WARN_BELOW_YUAN` 时启动期报错（退出码 2），
  信息说明要配哪个变量。
- 默认关闭。置 `DEPLOYDECK_PLAN_GUARD_ENABLED=1` 后随服务启动。首次启用先跑 `--once`。

### 2.8.1 `idle-guard`

```bash
deploydeck idle-guard [--interval-minutes <n>] [--once] [--json]
```

有卡机闲置停机。它解决的问题：机器开着但应用没在干活，按小时计费照走。
生产形态下由服务进程常驻执行；CLI 只保留 `--once` 排障。

管哪些应用、闲置几分钟，由项目清单的 `idleShutdown` 给出。TTS 与 FA 是两套限制，
各写各的一份：

```jsonc
{
  "id": "trans-app",
  "idleShutdown": { "apps": ["sglang-omni"], "idleMinutes": 15 }
}
```

| 参数 | 含义 |
|---|---|
| `--interval-minutes <n>` | 巡检间隔分钟数。**默认 5** |
| `--once` | 只巡一轮就退出。测试与人工排查用 |
| `--json` | 只与 `--once` 一起用；输出一轮巡检报告 |

判据：

- **只碰归属明确的实例。** 归属链：控制台实例名 → 部署配置的 `instanceNamePattern`
  → 配置的 `project` → 项目清单的 `idleShutdown`。链上缺一环，这台实例就不归它管：
  不连 SSH、不读 pm2、不停机，报告里也不出现。别人的机器、实例名与配置对不上的机器
  全部不碰。归属不看计划：计划会过期、会关闭，实例还能继续开着。
- 只处理**有卡运行中**的实例（`status=running` 且 `noGpuMode=false`）。无卡机单价可忽略，不归这里管。
- 「在不在干活」只读 pm2 的日志更新时间：应用名命中项目声明，且该应用 out/err 日志
  中最新的一条距今超过 `idleMinutes`，即判为本项目闲置。
- 一台机命中多个项目时，**每个项目都超过自己的限制**才停机。任何一项还在写日志就不动。
  宁可少关一次，不能把正在干活的机器关掉。
- 证明不了就不动：读不到 pm2 列表、读不到日志时间、实例上没有本项目应用，
  一律不停机，只记 `skipped-unreadable` / `skipped-no-project-app` 报告。
- 单台实例失败不影响整轮；整轮失败不退出进程，下一轮继续。
- 没有任何项目声明 `idleShutdown` 时：常驻服务只告警并跳过循环；单独执行 `idle-guard` 命令时启动期报错（退出码 2）。
- 没有 active 计划、没有进行中的 run、没有 running 实例时，下一次控制台访问延后 60 分钟。
  退避期间仍每 5 分钟扫一次本地计划与进行中的 run；出现新计划或新 run 后，最多 5 分钟恢复。

`--once --json` 输出形状：

```json
{
  "startedAt": "2026-11-25T03:20:00+08:00",
  "activePlanCount": 1,
  "expiredPlanIds": ["plan-..."],
  "overBudgetPlanIds": [],
  "closedPlanIds": ["plan-..."],
  "escalatedPlanIds": [],
  "balanceYuan": 100.5,
  "balanceWarning": false,
  "degraded": false
}
```

### 2.9 `shell`

```bash
deploydeck shell <instanceId> [--term <term>] [--json]
deploydeck shell <instanceId> -- <command...>
```

两种形态：

| 形态 | 判据 | 需要本地 tty | 远端通道 |
|---|---|---|---|
| 交互 | 没给 `--` 之后的命令 | 是 | PTY |
| 非交互 | 给了 `--` 之后的命令 | 否 | `exec`，不开 PTY |

判据：非交互形态走 `exec`，不开 PTY。PTY 会话的结束事件依赖远端 shell 主动退出，
远端退出后本地可能收不到，命令跑得再对也会卡到超时。

**连接前置校验**（任一步不过都不建立 SSH 连接）：

1. 交互形态先查本地 tty。不是 tty 抛 `INTERACTIVE_TERMINAL_REQUIRED`（退出码 2）。
   命令在常驻服务里执行，服务进程没有 tty，所以交互形态经服务不可用；
   用 `shell <instanceId> -- <command>`，长任务用 `nohup` 拉。
2. 打开控制台通道并判登录态。未登录抛 `LOGIN_REQUIRED`（退出码 2）。
3. 读实例列表。页面里读不到该实例时先点列表刷新按钮重读，读满上限仍读不到才抛
   `INSTANCE_NOT_FOUND`（退出码 1）。判据：`switch` 返回后页面停在旧 DOM，不刷新会误报实例不存在。
4. 判实例状态。不是运行中抛 `INSTANCE_NOT_RUNNING`（退出码 1）。

两种形态各判一次第 3、4 步：交互形态由终端通道判，非交互形态由命令在开 `exec` 之前判。

**不做的检查**：

- 不校验计划。计划外手工开机的实例照样能连。
- 不读单价、不设定时关机、不写账本。非交互形态只补一条命令记录的字段，不改 Run 记录。
- 不自动开机。要连已关机实例，先自己把它开起来。

**交互形态的会话行为**：

1. 分配 PTY（`$TERM` 由 `--term` 给出，默认 `xterm-256color`）。
2. 窗口尺寸跟随本地终端。本地终端改变尺寸时通知远端。
3. 主机密钥指纹校验规则与 `probe` 完全一致：首次记录，变化即 `HOST_KEY_CHANGED`（退出码 2）。
4. 远端字节直接写进真实终端，不写进 stdout 抽象。stdin 直接转发给远端。

**非交互形态的行为**：

1. `--` 之后的全部参数用空格拼成一条命令，记作原文。
2. 引擎把原文包成 `bash -ic '<原文>' 2>/dev/null` 在远端执行。判据：命令用交互 shell 执行，
   环境与交互终端一致（`~/.bashrc` 里的 nvm 等工具读得到）。原文里的单引号先按 shell 规则转义，原文语义不变。
3. 超时 600 秒。超时被终止即 `SHELL_FAILED`（退出码 2）。
4. 完整输出落盘到 `<状态目录>/shell/<instanceId>/command.log`。`exec` 只回尾部摘要，本地不攒全量。
5. 人读模式回读落盘文件全文写进终端，不写尾部摘要。输出非空时末尾补一行完整输出的路径。
6. `--json` 模式只输出一个对象，`stderrTail` 非空时写 stderr。
7. 远端退出码补进命令记录（见 1.4 节）的 `remoteExitCode` 一栏。远端退出码与 CLI 退出码不是一回事。
   交互形态不补：会话起止由人决定，引擎不判断人什么时候开始干活。

**退出码**：

| 情况 | 退出码 |
|---|---|
| 交互形态正常结束 | 远端 shell 的退出码 |
| 非交互形态下远端命令退出码非 0 | 2（`SHELL_FAILED`） |
| 没拿到远端退出码（超时、连接中断等） | 2（`SHELL_FAILED`） |
| 没有本地 tty（交互形态） | 2（`INTERACTIVE_TERMINAL_REQUIRED`） |
| 实例不在列表里（已先刷新重读，读满上限仍读不到） | 1（`INSTANCE_NOT_FOUND`） |
| 实例不在运行中 | 1（`INSTANCE_NOT_RUNNING`） |

判据：没拿到退出码不得当 0。远端命令是否执行完未知，必须人工核对。

**`--json` 输出形状**（只与非交互形态一起用）：

```json
{
  "instanceId": "af9c49bd44-8ee624d7",
  "command": "apt-get update",
  "exitCode": 0,
  "transportFailure": null
}
```

判据：

1. `command` 字段是命令原文，不是包装后的 `bash -ic '...'`。引擎会把命令包成 `bash -ic`，但字段报原文。
2. 交互形态与 `--json` 互斥，同时给出即抛 `SHELL_FAILED`（退出码 2）。

### 2.10 `probe`

```bash
deploydeck probe <instanceId> [--json]
```

确认一台实例能不能连上并执行一条命令。

判据：

1. 探测只回答「SSH 能不能连上并执行一条命令」。它不回答「业务服务起来没有」。
2. 执行引擎写死的一条命令（`true`），超时 30 秒。
   命令恒真、无输出、不依赖任何目录或配置，所以失败只可能来自链路或 shell。
3. 只连运行中的实例。已关机即 `INSTANCE_NOT_RUNNING`（退出码 1），不开 SSH 连接。
   实例读不到时与 `shell` 同一条规则：先刷新重读，读满上限才报 `INSTANCE_NOT_FOUND`。
4. 不建计划、不读单价、不设定时关机、不写账本、不改实例状态，也不写执行记录。
   与 `shell` / `power` 同一条判据。
5. 不校验计划。计划外手工开机的实例照样能 probe。
6. 证据目录是 `<状态目录>/probe/<instanceId>/`。`true` 没有输出，所以不落盘输出。
7. 连接失败、命令超时、命令退出码非 0、没拿到退出码，一律 `PROBE_FAILED`（退出码 1）。

**`--json` 输出形状**：

```json
{
  "instanceId": "af9c49bd44-8ee624d7",
  "reachable": true,
  "durationMs": 412
}
```

判据：失败时本命令抛错，不输出 `reachable: false`。退出码 0 与 `reachable: true` 是同一件事。

### 2.11 `power`

```bash
deploydeck power <instanceId> (--on | --off) [--gpu | --no-gpu] [--profile <id>] [--json]
```

开机或关机一台实例，输出动作结束后的控制台终态。

| 参数 | 含义 |
|---|---|
| `--on` / `--off` | 必选其一，且只能给一个。两者都给或都不给抛 `CONFIG_INVALID`（退出码 2） |
| `--gpu` / `--no-gpu` | 覆盖目标形态。两个同时给抛 `CONFIG_INVALID`（退出码 2） |
| `--profile <id>` | 目标形态取自这份部署配置。不给时取实例所属计划的部署配置 |

判据：

1. 目标形态的优先级：`--gpu` / `--no-gpu` > `--profile` > 实例所属计划。三处都拿不到即 `CONFIG_INVALID`，不猜成有卡。
2. 只开关机。不建计划、不读单价、不设定时关机、不写账本、不改计划状态。
3. 终态以列表事实为准：`--on` 后必须是运行中，`--off` 后必须是已关机。不符即报错，不静默当成功。
4. 开机失败报 `POWER_ON_FAILED`（退出码 1），不降级形态。关机失败报 `POWER_OFF_FAILED`（退出码 1）。
   有卡开机失败时，错误消息末尾附下一步：销毁该实例后重新执行 `run-deploy`，
   `run` 按 `cloneSourceInstanceName` 克隆一台新的有卡实例。控制台只给自由文本提示，
   所以不按文案判定，所有有卡开机失败都附同一句。
5. 控制台截图落 `<状态目录>/power/<instanceId>/`；起止、结论与目标形态由命令记录统一写（见 1.4 节）。
   同一实例反复开关会覆盖同名截图。

`--json` 输出形状：

```json
{
  "instanceId": "af9c49bd44-8ee624d7",
  "action": "on",
  "powerOnMode": "no-gpu",
  "status": "running",
  "statusRaw": "运行中"
}
```

`powerOnMode` 在 `--off` 时也给：它是下次按配置开机的形态。

### 2.12 `switch`

```bash
deploydeck switch <instanceId> (--gpu | --no-gpu) [--json]
```

把实例切到指定的开机形态。内部顺序固定：关机 → 按目标形态开机 → 复验形态。

判据：

1. `--gpu` 与 `--no-gpu` 必选其一。都不给抛 `CONFIG_INVALID`（退出码 2）。
2. 实例已经是目标形态且运行中时直接返回，不关机重开。重复关机会打断正在跑的服务。
3. 切换后实例仍在，`instanceId` 不变。本命令没有任何销毁动作。
4. 不读单价、不读单价缓存、不写计划与账本。形态换了单价不同，不判成单价漂移。
   起止与结论由命令记录统一写（见 1.4 节），本命令只补 `powerOnMode`。
5. 关机后状态不是已关机即 `POWER_OFF_FAILED`（退出码 1），切换中止。
6. 复验形态不一致即 `INSTANCE_FORM_MISMATCH`（退出码 2）。实例已保留，未销毁。
   形态取自状态格标记：`无卡模式` 是无卡；`GPU充足` 是有卡（已关机且主机有空闲卡）；
   运行中且没有 `无卡模式` 标记时也按有卡算 —— 有卡运行实例正占着 GPU，控制台不打标记。
7. 实例不在控制台列表里即 `CONFIG_INVALID`（退出码 2），在第一步之前就失败。
8. 有卡开机失败报 `POWER_ON_FAILED`（退出码 1），实例保留、不销毁。
   错误消息末尾给下一步：销毁该实例后重新执行 `run-deploy`，按 `cloneSourceInstanceName`
   克隆一台新的有卡实例。原地重试 `switch --gpu` 或等待都拿不到卡。

`--json` 输出形状：

```json
{
  "instanceId": "af9c49bd44-8ee624d7",
  "targetMode": "gpu",
  "observedNoGpuMode": false,
  "status": "running",
  "statusRaw": "运行中"
}
```

`observedNoGpuMode` 是复验读到的实测形态：`true` 无卡、`false` 有卡、`null` 页面没给出。
`null` 只出现在已关机且没有 `GPU充足` 的行上：那台主机的卡被谁占着看不出来。

### 2.13 `creds`

```bash
deploydeck creds <instanceId> [--json]
```

读取一台实例的 SSH 登录信息：主机、端口、用户、密码。
存在理由只有一个：密码在控制台页面上是掩码，人只能靠本命令拿到明文。

判据：

1. 密码只写 stdout。不落盘、不进日志、不进错误消息。
2. 人读输出四行，顺序是 `host:`、`port:`、`user:`、`password:`。密码在最后一行，便于复制。
3. **人读模式要求 stdout 是终端。** 被管道或重定向时拒绝输出，抛 `HUMAN_REQUIRED`（退出码 2）。
4. **拒绝发生在取凭据之前。** 此时不开浏览器、不读控制台，一条凭据都不取出来。
5. `--json` 不受第 3 条限制：它本来就是给机器读的。
6. 只读。除控制台截图（落 `<状态目录>/creds/<instanceId>/`）外不写任何文件，不改实例状态。

`--json` 输出形状：

```json
{ "host": "region-xx.autodl.com", "port": 20345, "user": "root", "password": "<明文>" }
```

### 2.14 `tunnel`

```bash
deploydeck tunnel <instanceId> --ports <本地端口>:<远端端口> [--json]
```

SSH 本地端口转发。前台运行，直到按 `Ctrl+C`。

判据：

1. 端口号必须是 1–65535 的十进制整数。非法即 `CONFIG_INVALID`（退出码 2），不猜、不纠正、不退回默认端口。
2. `--ports` 只接受恰好一个冒号。三段输入与空段都不是本命令的参数形式。
3. 只监听 `127.0.0.1`，不暴露到局域网。
4. 远端目标恒为实例自己的 `127.0.0.1`。本命令不做跳板机。
5. 本地端口被占用时报 `TUNNEL_LOCAL_PORT_IN_USE`（退出码 1），不静默重试、不换端口。
   判据是真实监听的 `EADDRINUSE`，不做预检试绑。
6. 一次调用只开一次浏览器会话。凭据读取、主机指纹校验与转发合成一次控制台会话。
7. 主机密钥指纹校验规则与 `probe` 一致。
8. 收到 `SIGINT` 或 `SIGTERM` 时先关转发再返回。`Ctrl+C` 是正常退出，不是失败。
9. 转发异常断开即报错，不静默保持一个断掉的监听。
10. 每个本地连接开一条转发。适合临时连一次调试端口，不承担长期服务。

`--json` 输出形状在建立转发后输出一次：

```json
{
  "instanceId": "af9c49bd44-8ee624d7",
  "localPort": 6006,
  "remotePort": 6006,
  "listenHost": "127.0.0.1",
  "remoteHost": "127.0.0.1"
}
```

### 2.15 `addresses`

```bash
deploydeck addresses <instanceId> [--json]
```

读一台运行中实例的平台入口地址。

用途：平台每次克隆都给出新的公网域名，调用方必须按当次实例取地址，不能沿用上一次的域名。

判据：

1. 地址来自实例自身的环境变量，不来自控制台页面。本机能不能打开控制台不影响读数。
2. 只连运行中的实例。已关机即 `INSTANCE_NOT_RUNNING`（退出码 1）。
3. 只读。不建计划、不读单价、不设定时关机、不写账本、不改实例状态、不开 PTY。
4. 端口取自变量名：`AutoDLService<端口>URL` 的端口就是变量名里的数字。
   不带端口号的 `AutoDLServiceURL` 只在没有带端口号变量时记作 6006。
5. 值为空的变量视为该端口没有映射，跳过。读不到任何地址即 `ADDRESSES_UNAVAILABLE`（退出码 1），
   不返回空列表。
6. 地址必须是 `http` 或 `https` 的合法 URL。非法值即 `ADDRESSES_UNAVAILABLE`，不改写它。
7. 只回传地址类变量，面板 token 之类的其它变量不进输出。
8. 证据目录是 `<状态目录>/addresses/<instanceId>/`，完整输出落 `addresses.log`。

**`--json` 输出形状**：

```json
{
  "instanceId": "wtcnbd3acn-c332d5fc",
  "services": [
    {
      "port": 6006,
      "url": "https://u211364-3ifc8bh8-westb.seetacloud.com:8443",
      "variable": "AutoDLService6006URL"
    }
  ],
  "containerUuid": "wtcnbd3acn-c332d5fc",
  "region": "west-B"
}
```

判据：`services` 按端口升序，至少一条。`containerUuid` 与 `region` 读不到时为 `null`。

### 2.16 `service`

常驻服务的运维面。deploydeck 是一个常驻进程：它持有状态目录，是控制台的唯一入口。
守护循环也在服务进程内。CLI 只保留排障入口。进程生命周期由 pm2 管理。

| 子命令 | 作用 |
|---|---|
| `service status` | 输出是否运行、地址、pid、版本与启动时刻。`--json` 给五个字段 |

判据：

1. 启停不归 deploydeck。用 `pm2 start|stop|restart deploydeck-service`。
2. 同时只能有一个服务。第二个进程因端口被占用而拒绝启动（退出码 2）。
3. 命令与执行共用一个控制台页面，一次只跑一条。页面被占时新命令立即失败，
   错误里带占用者名称与已运行时长（退出码 2）。页面归服务所有，服务退出时关闭。
4. 服务把输出与退出码逐帧回传，重定向与管道行为与本地执行一致。
5. 连不上服务时抛 `SERVICE_UNAVAILABLE`（退出码 2），不拉起，不退化成让 CLI 自己执行。
6. 交互式 `shell` 经 `/v1/exec` 仍没有 stdin 通道；浏览器交互终端走 Web PTY 入口（`/terminal` 与 `/v1/instances/:instanceId/pty`）。

### 2.17 `pages`

```bash
deploydeck pages [--json]
```

列出浏览器标签页。只读：不导航、不新建、不关页，也不消耗控制台访问额度。

| 字段 | 含义 |
|---|---|
| `id` | 标签页 id |
| `url` | 当前地址 |
| `title` | 页面标题 |
| `servicePage` | 是不是服务持有的控制台页面 |

判据：

1. Chrome 没在运行时 `chromeRunning` 为 false，`pages` 为空，退出码 0。
2. 不提供「是否前台」：CDP 页面清单里没有这个事实。用 `servicePage` 判断哪一页归 deploydeck。

### 2.18 `kill`

```bash
deploydeck kill [--json]
```

中止当前占用控制台页面的命令或执行，并释放页面。

判据：

1. 没有占用者时输出「当前没有命令占用控制台页面」，退出码 0。中止是幂等的。
2. 有占用者时输出命令名与已运行时长；被中止的命令退出码 1，错误码 `COMMAND_ABORTED`。
3. 只中止占用者，不关页面：页面归服务所有。

### 2.19 HTTP 接口

服务只监听 TCP 端口，不写 socket。默认 `http://127.0.0.1:8787`。

| 方法 | 路径 | 作用 |
|---|---|---|
| `GET` | `/v1/health` | 服务状态：`pid`、`version`、`startedAt` |
| `POST` | `/v1/exec` | 执行一条命令。请求体 `{"argv":["status","--json"],"cwd":"."}` |
| `GET` | `/v1/access/status` | 控制台访问额度、用量与下次可用时刻 |
| `POST` | `/v1/access/permit` | 追加一次固定许可额度（+1000）。无请求体；带字段即拒绝 |
| `GET` | `/v1/pages` | 标签页清单：`chromeRunning` 与 `pages` |
| `POST` | `/v1/kill` | 中止当前占用者。返回 `{killed, occupant}` |
| `GET` | `/v1/instances/:instanceId/pty` | WebSocket 直连实例 PTY；升级前校验 Origin 白名单 |
| `GET` | `/terminal?instance=<instanceId>` | 最小 Web 终端页面（xterm.js + FitAddon） |

WebSocket 升级前校验 Origin 白名单；缺失或不匹配返回 HTTP 403
`{"error":{"code":"FORBIDDEN_ORIGIN","message":"..."}}`。
Web PTY 协议帧：客户端发 `{"type":"input","data":"..."}`（UTF-8 ≤64 KiB）与
`{"type":"resize","cols":1..500,"rows":1..300}`；服务端发
`{"type":"ready","sessionId":"...","cols":80,"rows":24}`、`{"type":"data","data":"..."}`、
`{"type":"exit","code":0|null,"transportFailure":null|"..."}`、
`{"type":"error","code":"...","message":"...","exitCode":2}`。
`ready` 前的 `input`/`resize` 会排队并在就绪后回放；远端退出码只由终态产生一次，socket 关闭不覆盖。
非法消息返回 `CONFIG_INVALID` 错误帧；建连失败保留既有 `DeploydeckError` 错误码。
默认并发 4 条、空闲 10 分钟、最长 2 小时，可用环境变量覆盖；会话只在内存中，关闭页或服务退出即清理。
完整决策与安全边界见 [ADR-0006](adr/0006-web-pty-service.md)。

`/v1/exec` 的响应是 NDJSON，每行一个 JSON 对象：

```text
{"type":"stream","stream":"stdout","text":"..."}
{"type":"exit","code":0}
```

`exit` 帧是最后一帧，`code` 取值 0、1、2，与本地执行的退出码一致。
请求体不合法时返回 HTTP 400 与 `{"error":{"code":"CONFIG_INVALID","message":"..."}}`。

`/v1/access/status` 与 `/v1/access/permit` 管控制台访问额度。
`permit` 每次固定加 1000 次，不接受 `count`。
计数单位是整页刷新、点击与输入；纯 DOM 读取与 SSH 不计。
10 分钟窗口与 3 秒间隔按域名；24 小时额度按域名加 Chrome profile。

限额数值以 [运维手册](OPERATIONS.md) 的「控制台访问额度」一节为准。

判据：

1. 超过基础额度先警告，再自动使用操作上限冗余额度，到 150% 才硬停。
2. 硬停时不再发起新的控制台动作；已完成步骤的结果保留；命令退出码 2。
3. 许可额度 24 小时后过期，没用完作废。
4. 10 分钟窗口超限时交互命令等待，守护循环退避。

## 3. 例行操作

### 3.1 首次准备

1. 把 `examples/profiles/*.jsonc` 与 `examples/projects/*.jsonc` 复制到配置目录对应子目录。
2. 按实际环境改 Profile 的实例名、规格优先级、时长、预算与克隆源实例名。
3. 执行 `deploydeck login`，在专用 Chrome 窗口里完成登录。
4. 执行 `deploydeck profile list` 确认配置能被解析。

### 3.2 一次部署

```bash
deploydeck plan create --profile asyncproxy-dev
deploydeck run-deploy --plan <planId>
deploydeck status
```

### 3.3 收工

```bash
deploydeck teardown <planId>
```

平台定时关机是主要保障（到计划过期时刻自动关机）。`teardown` 是提前收工。
计划过期但实例仍在时，`teardown` 同样可以执行。
`plan-guard` 是计划层兜底：它随服务运行期间，过期计划绑定的实例会被销毁。
它默认关闭；需要时打开配置开关并重启服务。

### 3.4 未登录

`run-deploy`、`status`、`teardown` 遇到未登录返回 2，且不改动任何实例：

```bash
deploydeck login
deploydeck run-deploy --plan <planId>
```

### 3.5 机器读者

```bash
deploydeck status --json | jq '.plans[] | { planId, instanceId, spentYuan }'
```

## 4. 人读输出与机器输出的边界

| 流 | 人读模式 | `--json` 模式 |
|---|---|---|
| stdout | 命令结果 | 唯一一个 JSON 对象（一行） |
| stderr | 进度、日志、错误 | 进度、日志、错误 |

判据：`--json` 模式下 stdout 里不允许出现人读文字。命令实现不得直接写 `process.stdout`。

## 5. 退出码

| 退出码 | 含义 | 例子 |
|---|---|---|
| 0 | 成功 | 命令完成并能读到结果 |
| 1 | 业务失败 | 计划不存在或已过期、预算不足、余额不足、探测失败、实例不在运行中、端口被占用 |
| 2 | 需要人工 | 配置非法、未登录、克隆超时、实例未确认消失、克隆配额耗尽、命令未实现、没有本地 tty、会话丢失退出码、人读模式的 `creds` 不是终端 |

错误类自带 `exitCode`（`src/errors.ts`），CLI 只透传，不另建映射表。

### 5.1 错误行格式

`DeploydeckError` 写到 stderr 的行固定是 `<错误码>` 加中文消息：

```text
[PLAN_INVALID] 计划不存在：plan-20261126190100-29b7。请先执行 plan create。
```

判据：错误码在行首方括号里。退出码只有三个值，区分不了具体失败原因，机器读者按错误码分叉。
错误码全集见 `src/errors.ts` 的 `DeploydeckErrorCode`。

`plan-guard` 例外：`escalated` 与控制面降级只记日志，不改变退出码；控制台访问硬停仍返回退出码 2。
参数解析错误（例如缺必填参数）由 commander 抛出，CLI 统一转成退出码 1 并打印可读信息。
未经包装的异常打印 `[UNEXPECTED]` 加消息与栈，退出码 1。
