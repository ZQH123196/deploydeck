# deploydeck

部署工具箱。它按计划获取机器、打通 SSH、设置平台定时关机，然后销毁机器。

## 定位

deploydeck 是一个部署工具箱，不是全自动部署器。

它只负责两件事：操作机器，以及提供自动连接到部署机的 TTY。
凡是动态行为——装环境、拉代码、起服务、排查——全部由使用者自己决定和执行。

全自动不是本工具的性质。要全自动，由 agent 操作这个工具箱来实现：
agent 能自己判断某个动作成没成、要不要重连、下一步做什么，
而引擎无法回答这些问题，所以引擎不替使用者做决定。

这条边界是硬约束。模型不可用时，人仍然能完成全部部署动作。

## 它解决什么问题

1. 云端 GPU 按小时计费。忘记关机就会持续烧钱。
2. 每次部署新建容器。失败后容器可能残留在云端。
3. 多台机器、多家云厂商的操作方式各不相同。

deploydeck 把这些收敛成一条链路：

```
申请计划 → 获取实例 → 等 SSH 就绪 → 设置平台定时关机 → 销毁容器 → 确认容器消失
```

每一步都留日志。容器销毁后，日志仍然在本机。

装环境、拉代码、起服务不在链路里。它们由使用者经实例 `exec` 或 Web PTY 在实例上自行执行。
执行成功只保证「实例已获取、SSH 端点已就绪」，不保证业务服务可用。
引擎不在实例里执行任何使用者的命令。连通性由独立动作 `probe` 确认：它只回答「能不能连上并执行一条命令」。

## 当前状态

阶段 4 已完成去 CLI 收口：唯一运行入口是常驻服务（HTTP REST / MCP HTTP / WebSocket Web PTY），
旧 CLI 与 `POST /v1/exec` 已删除（见 [ADR-0009](docs/adr/0009-remove-cli-and-legacy-exec.md)）。
真机全链路已在 2026-11-25 实测通过（AutoDL 标准容器实例）：
开关机、平台定时关机、克隆、改名、run 全绿、teardown 释放并确认消失。
实测结论与踩到的坑见 `docs/refs/autodl/console-selectors.md`。

| 能力 | HTTP/Web 入口 | 状态 |
|---|---|---|
| 浏览器通道：Playwright over CDP，最小化窗口可用 | 内部通道 | 可用；单测与 typecheck 绿，真机已验证 |
| 内嵌 Playwright MCP（`DEPLOYDECK_MCP=1`，默认关闭） | `/mcp` Streamable HTTP、`GET /v1/mcp/status` | 可用；默认关闭 |
| Playwright trace 录制（`DEPLOYDECK_TRACE`，默认开启；`0` 关闭） | 证据目录 `traces/` 或部署目录 `traces/`（`index.jsonl` + `raw/*.zip`），用 `scripts/serve-trace.ts` 本地只读服务（仅打印 URL）或 `playwright trace` CLI 查看；超 1 GiB 提示清理 | 可用；最小化窗口与真实控制台只读动作已验证（ADR-0010） |
| 部署清单（Profile / Project）校验 | `GET /v1/profiles` | 可用 |
| 计划创建/查看 | `POST/GET /v1/plans`、`GET /v1/plans/:id` | 可用 |
| 执行：开机复用或克隆、等 SSH 就绪、预算与余额复核、平台定时关机、逐步日志 | `POST/GET /v1/runs`、`GET /v1/runs/:id`、`POST /v1/runs/:id/cancel` | 可用（异步） |
| 状态：生效计划、实例状态、单价、花费、账本摘要 | `GET /v1/status` | 可用 |
| 销毁、终态验证、账本结算、计划关闭 | `POST /v1/plans/:id/teardown` | 可用 |
| 部署门禁：本机 `/health`、公网双 200 探活、派发前采样器/日志可读（可选 FA→TTS 白名单核对与内部探活）、释放前归档校验 | `POST /v1/gates/{local-health,public-openapi,dispatch-evidence}`、teardown 请求体 | 可用（默认 Fail Fast） |
| 登录：打开专用 Chrome 等人登录 | `POST/GET /v1/login`、`GET /v1/login/:id` | 可用（异步 job） |
| 交互式终端（PTY） | `GET /terminal?instance=<id>`、`GET /v1/instances/:id/pty` | 可用 |
| 单条命令执行（走 SSH exec，不开 PTY） | `POST /v1/instances/:id/exec` | 可用 |
| 开关机 / 切换形态 | `POST /v1/instances/:id/{power,switch}` | 可用 |
| 私有镜像保存 / 查询 / 等待完成（纯控制台网页） | `GET/POST /v1/images`、`GET /v1/images/:id`、`POST /v1/images/:id/wait` | 可用（系统盘保存为镜像；数据盘不进镜像） |
| 容器实例Pro 创建（指定私有镜像、西北B区、最低价、可选系统盘总容量 30–530GB；纯控制台网页点击） | `POST /v1/pro/instances` | 可用（创建后默认有卡；无卡需先关机再 `power` `no-gpu`） |
| 连通性探测 / 入口地址 | `POST /v1/instances/:id/probe`、`GET /v1/instances/:id/addresses` | 可用 |
| SSH 凭据显式读取（confirm + no-store） | `POST /v1/instances/:id/credentials` | 可用 |
| 本地端口转发 | `POST/GET /v1/tunnels`、`GET /v1/tunnels/:id`、`POST /v1/tunnels/:id/stop` | 可用 |
| Google Colab 只读用量/状态/探活（独立 9358 专用 Chrome 与官方 CLI） | `GET /v1/colab/usage`、`GET /v1/colab/status`、`POST /v1/colab/probe` | 可用（见 [docs/colab-workflow.md](docs/colab-workflow.md)） |
| Colab 防降级分卡与两重验证停机归零（取消立即中止轮询并关闭驱动） | `POST /v1/colab/runtime/acquire`、`GET /v1/colab/runtime/jobs/:jobId`、`POST .../cancel`、`POST /v1/colab/runtime/stop` | 可用 |
| Colab 官方 `/colab/ssh` 隧道与本地 HTTP 下载排队代理（按 endpoint 解析官方 assignments） | `POST/GET /v1/colab/tunnels`、`POST /v1/colab/tunnels/:id/stop` | 可用 |
| guard 状态与单轮排障 | `GET /v1/guards`、`POST /v1/guards/{plan-guard,idle-guard}/run` | 可用 |
| 计划层守护（过期销毁、预算熔断、余额告警） | 服务内循环，默认关 | 随服务运行 |
| 有卡机闲置停机 | 服务内循环，按项目配置常开 | 随服务运行 |
| `ledger` 完整读取 / `plan extend` | — | 未实现（账本摘要见 `GET /v1/status`） |

## 测试

两套测试，分开跑，不混在一起。

| 套件 | 入口 | 跑什么 | 花钱 |
|---|---|---|---|
| 常规单测 | `pnpm test` | `src/**/*.spec.ts`，全部假通道 | 否 |
| 真机测试 | `pnpm test:e2e` | `e2e/**/*.e2e.test.ts`，连真实控制台与 SSH | **是** |

真机测试会开关机、克隆、释放真实实例，耗时较长。它与常规测试完全分开：
`pnpm test` 永远不跑它，只能经 `pnpm test:e2e` 显式触发，且必须给三个环境变量
（开关、源实例 ID、批准的花费额度），缺一个就拒绝，不做任何控制台动作。
预计花费与授权命令见 `e2e/README.md`。真机套件直接使用 `src/providers/autodl/runtime.ts`
与 SSH 通道，不依赖已删除的 CLI。

真机测试的浏览器与人正在用的 Chrome 完全分开：它用独立的 e2e profile，并且后台启动。

## 快速开始

```bash
pnpm install
pnpm build
pm2 start ecosystem.config.cjs --only deploydeck-service
curl -sS http://127.0.0.1:8787/v1/health
```

开发期直接跑 TypeScript 服务入口：

```bash
pnpm dev
```

### 常驻服务

deploydeck 生产形态只有一个服务进程，监听 `127.0.0.1:8787`。
守护循环在服务进程内装配。所有动作共用一个控制台页面，一次只跑一条；页面归服务所有。

```bash
pm2 delete deploydeck-guard deploydeck-idle-guard   # 旧的三应用形态，升级后删掉
pm2 start ecosystem.config.cjs    # 只有一个应用：service
pm2 restart deploydeck-service    # 重新 build 之后必须重启
curl -sS http://127.0.0.1:8787/v1/health   # 在不在、pid、版本、启动时刻
```

服务入口：

| 方法 | 路径 | 作用 |
|---|---|---|
| `GET` | `/v1/health` | 服务状态（含 `traceStorageWarning`：trace 占用超阈值告警） |
| `GET/POST` | `/v1/access/status`、`/v1/access/permit` | 控制台访问额度查询 / 固定追加 1000 额度（带字段即拒绝） |
| `GET` | `/v1/pages` | 浏览器标签页清单 |
| `POST` | `/v1/pages/cleanup` | 安全回收专用 Chrome 内多余的 AutoDL 控制台标签页（`{ "dryRun": true/false }`，只限控制台域名且非服务页） |
| `POST` | `/v1/kill` | 中止当前占用控制台页面的动作或执行 |
| `GET` | `/v1/instances/:instanceId/pty` | WebSocket 直连实例交互式 PTY（Origin 白名单校验） |
| `GET` | `/terminal?instance=<instanceId>` | 最小 Web 终端页面（xterm.js + FitAddon） |
| `GET/POST` | `/v1/profiles`、`/v1/plans`、`/v1/plans/:id`、`/v1/plans/:id/teardown`、`/v1/account/balance`、`/v1/status` | 配置/计划/余额/状态/销毁 |
| `POST` | `/v1/gates/local-health`、`/v1/gates/public-openapi`、`/v1/gates/dispatch-evidence` | 部署前/释放前门禁（见 [docs/api.md](docs/api.md) §7.7） |
| `POST/GET` | `/v1/runs`、`/v1/runs/:id`、`/v1/runs/:id/cancel` | 异步 run 创建/轮询/取消 |
| `POST/GET` | `/v1/instances/:id/{power,switch,probe,exec,credentials}`、`/v1/instances/:id/addresses` | 实例动作、命令执行与凭据 |
| `GET/POST` | `/v1/images`、`GET /v1/images/:id`、`POST /v1/images/:id/wait`、`POST /v1/pro/instances` | 私有镜像与容器实例Pro 创建 |
| `POST/GET` | `/v1/login`、`/v1/login/:id` | 异步登录流程与状态查询 |
| `POST/GET` | `/v1/tunnels`、`/v1/tunnels/:id`、`/v1/tunnels/:id/stop` | 服务端本地端口转发生命周期 |
| `GET/POST` | `/v1/colab/{usage,status,probe}`、`/v1/colab/runtime/{acquire,stop}`、`/v1/colab/runtime/jobs/:jobId`、`POST .../cancel`、`/v1/colab/tunnels`、`/v1/colab/tunnels/:id/stop` | Colab 独立子系统（官方 CLI/SSH、按 endpoint 解析官方 assignments、防降级分卡、取消立即中止轮询、两重验证停机、回环隧道与下载排队代理）；手册见 [docs/colab-workflow.md](docs/colab-workflow.md) |
| `GET/POST` | `/v1/guards`、`/v1/guards/plan-guard/run`、`/v1/guards/idle-guard/run`、`GET /v1/mcp/status`、`/mcp` | guard 状态/单轮排障、MCP Streamable HTTP（默认关闭） |

旧 `POST /v1/exec`（argv 透传 NDJSON）已删除并返回 404。

```bash
# 创建计划（纯本地，不打开浏览器）
curl -sS -X POST http://127.0.0.1:8787/v1/plans \
  -H 'content-type: application/json' \
  -d '{"profileId":"asyncproxy-dev"}'

# 异步执行：立即返回 202 与 Run 资源
curl -sS -X POST http://127.0.0.1:8787/v1/runs \
  -H 'content-type: application/json' \
  -d '{"planId":"<planId>"}'

# 轮询 / 查看状态 / 收工
# 收工前先把本轮 sglang Decode 日志与采样 JSONL 归档到 DEPLOYDECK_DEPLOY_DIR；
# 确需带缺口释放时改用 -H 'content-type: application/json' -d '{"confirmReleaseWithoutArchive":true}'
curl -sS http://127.0.0.1:8787/v1/runs/<runId>
curl -sS http://127.0.0.1:8787/v1/status
curl -sS -X POST http://127.0.0.1:8787/v1/plans/<planId>/teardown
```

完整端点、请求/响应形状与错误模型见 [docs/api.md](docs/api.md)，决策见
[ADR-0007](docs/adr/0007-rest-api.md)、[ADR-0008](docs/adr/0008-stage3-capabilities-security.md)
与 [ADR-0009](docs/adr/0009-remove-cli-and-legacy-exec.md)。Web 终端协议与限制见 [ADR-0006](docs/adr/0006-web-pty-service.md)。

配置目录默认是 `~/.config/deploydeck`。你可以用环境变量覆盖：

| 变量 | 默认值 | 用途 |
|---|---|---|
| `DEPLOYDECK_CONFIG_DIR` | `~/.config/deploydeck` | 存放 `profiles/` 与 `projects/` |
| `DEPLOYDECK_STATE_DIR` | `~/.local/state/deploydeck` | 存放计划、运行记录、账本、日志 |
| `DEPLOYDECK_CDP_PORT` | `9222` | 专用 Chrome 的 CDP 端口 |
| `DEPLOYDECK_CHROME_PROFILE_DIR` | WSL 下 `%LOCALAPPDATA%\deploydeck\chrome-profile`，其余 `<状态目录>/chrome-profile` | 专用 Chrome 的 user-data-dir。不落配置目录：Chrome 会往里写登录态，配置目录机器只读。WSL 下必须落 Windows 本地磁盘，`\\wsl.localhost` 上的 LevelDB 加锁失败会让登录态写不进磁盘 |
| `DEPLOYDECK_WINDOWS_PROFILE_ROOT` | `%LOCALAPPDATA%` | WSL 下 Chrome profile 的 Windows 根目录 |
| `DEPLOYDECK_CHROME_EXECUTABLE` | 按平台自动查找 | 专用 Chrome 可执行文件绝对路径。自动查找失败时用它指定 |
| `DEPLOYDECK_BALANCE_WARN_BELOW_YUAN` | 无默认值 | 余额告警阈值，元。只有 `plan-guard` 需要；不配置时 `plan-guard` 启动即报错 |
| `DEPLOYDECK_PLAN_GUARD_ENABLED` | `0` | 是否随服务启动 `plan-guard`。`1` 开启 |
| `DEPLOYDECK_SERVICE_HOST` | `127.0.0.1` | 服务监听地址 |
| `DEPLOYDECK_SERVICE_PORT` | `8787` | 服务监听端口 |
| `DEPLOYDECK_PTY_MAX_SESSIONS` | `4` | Web PTY 并发会话上限 |
| `DEPLOYDECK_PTY_IDLE_TIMEOUT_MS` | `600000` | Web PTY 空闲超时，毫秒 |
| `DEPLOYDECK_PTY_SESSION_TIMEOUT_MS` | `7200000` | Web PTY 单会话最长存活时间，毫秒 |
| `DEPLOYDECK_SERVICE_ALLOWED_ORIGINS` | 按实际端口的回环 Origin | WebSocket/REST 写请求 Origin 白名单，逗号分隔精确 Origin |
| `DEPLOYDECK_MCP` | 未设置（关闭） | 置 `1` 启用 `/mcp` Streamable HTTP |
| `DEPLOYDECK_TRACE` | `1`（默认开启） | 录制 Playwright trace；置 `0` 关闭。落点/部署目录归档见 `docs/refs/playwright/README.md`；查看方式见该文件 |
| `DEPLOYDECK_DEPLOY_DIR` | 未设置 | 部署目录与本轮本机证据目录；设置后 trace 归档到 `<部署目录>/traces/`（`index.jsonl` 可提交，`raw/*.zip` 进 .gitignore），teardown 前归档门禁也在该目录校验 sglang Decode 日志与采样 JSONL |
| `DEPLOYDECK_TRACE_STORAGE_WARN_BYTES` | `1073741824`（1 GiB） | trace 目录占用告警阈值（字节）；超过只打 warning 并经 `/v1/health` 返回 `traceStorageWarning`，不自动删除 |
| `DEPLOYDECK_CONSOLE_INSTANCE_LIST_URL` | AutoDL 控制台实例列表默认地址 | 可选覆盖控制台实例列表页（Pro/容器实例两产品线不同） |
| `DEPLOYDECK_COLAB_CDP_PORT` | `9358` | Colab 独立专用 Chrome CDP 端口 |
| `DEPLOYDECK_COLAB_CHROME_PROFILE` | WSL 下 `C:\Users\ZQH12\AppData\Local\colab-web\chrome-profile`，其余 `<状态目录>/colab/chrome-profile` | Colab 专用 Chrome profile（与 AutoDL 分开） |
| `DEPLOYDECK_COLAB_PROXY_URL` | `http://127.0.0.1:10808` | Colab 专用代理 |
| `DEPLOYDECK_COLAB_CLI_BIN` | 存在时 `/home/zqh/.local/bin/colab`，否则 `colab` | 官方 `google-colab-cli` 路径 |
| `DEPLOYDECK_COLAB_URL` | `https://colab.research.google.com/` | Colab 网页端地址 |
| `DEPLOYDECK_COLAB_CLI_TIMEOUT_MS` | `60000` | 单次 `colab-cli` 命令超时（毫秒） |

服务页面 id 持久化在 `<状态目录>/console/service-page.json`，重启后优先认领已有控制台页而不是新建。
**所有控制台动作统一经该常驻服务执行，不要绕开服务另起会话/脚本打开标签页。**

仓库里的 `examples/` 是一份配置样例。把 `examples/profiles/` 与 `examples/projects/`
复制到配置目录后即可被识别（目录名必须分别是 `profiles` 与 `projects`）。

### 首次真机运行前的准备

真机验证会产生费用，由人工发起。跑之前先确认这四件事：

1. **专用 Chrome 已登录**：调用 `POST /v1/login` 并按 `Location` 轮询登录 job，在打开的窗口里完成控制台登录。
   登录态存在专用 user-data-dir 里，与日常浏览互不干扰。未登录时 run/teardown 等需要控制台的动作返回 503 `LOGIN_REQUIRED`，且不改动任何实例。
2. **配置目录里有 Profile 与 Project**：`profiles/<id>.jsonc` 与 `projects/<id>.jsonc`。
   从 `examples/` 复制后按实际环境改 `gpuPreference`、`ttlMinutes`、`budgetCapYuan`
   与 `cloneSourceInstanceName`。
3. **控制台里有一台已关机实例作为克隆源**：Profile 的 `cloneSourceInstanceName` 必须指向它
   （写名字或实例 ID）。走克隆路径时以它为模板；没有同名实例时才会用克隆。
   源实例不合适时 run 会在动手前报错并列出可用的已关机实例。
4. **状态目录可写且不在配置目录内**：默认 `~/.local/state/deploydeck`。状态目录落在配置目录内时，
   构造状态存储即报错（配置目录由人写，机器只读）。

### 一次取实例

```bash
# 1. 登录（异步 job，人的窗口可见）
curl -sS -X POST http://127.0.0.1:8787/v1/login

# 2. 读取配置
curl -sS http://127.0.0.1:8787/v1/profiles

# 3. 创建计划，记下返回的 plan.id
curl -sS -X POST http://127.0.0.1:8787/v1/plans \
  -H 'content-type: application/json' \
  -d '{"profileId":"asyncproxy-dev"}'

# 4. 异步执行并轮询
curl -sS -X POST http://127.0.0.1:8787/v1/runs \
  -H 'content-type: application/json' \
  -d '{"planId":"<planId>"}'
curl -sS http://127.0.0.1:8787/v1/runs/<runId>

# 5. 查看状态
curl -sS http://127.0.0.1:8787/v1/status

# 6. 收工（先归档本轮证据；缺归档时显式传 confirmReleaseWithoutArchive: true）
curl -sS -X POST http://127.0.0.1:8787/v1/plans/<planId>/teardown
```

执行结束后实例已开机、SSH 已连通。装环境、拉代码、起服务由你自己执行：

```bash
# 单条命令（结构化结果，远端非 0 退出码原样返回）
curl -sS -X POST http://127.0.0.1:8787/v1/instances/<instanceId>/exec \
  -H 'content-type: application/json' \
  -d '{"command":"cd /root/my-project && npm ci","timeoutSeconds":600}'

# 交互终端：浏览器打开
# http://127.0.0.1:8787/terminal?instance=<instanceId>
```

执行成功只说明实例已就绪可连。业务服务是否可用要由你自己的命令确认。

计划过期后的兜底是 `plan-guard`：它随服务进程每 5 分钟巡检一次过期计划并销毁绑定实例，
同时做预算熔断与余额告警。它默认关闭；启用必须显式打开并配置余额阈值：

```bash
DEPLOYDECK_PLAN_GUARD_ENABLED=1 \
DEPLOYDECK_BALANCE_WARN_BELOW_YUAN=20 \
pm2 restart deploydeck-service
```

## 分层

| 层 | 职责 | 是否知道 AI 存在 |
|---|---|---|
| L1 领域模型 | 定义 Profile、Project、Plan、Run 的形状 | 否 |
| L2 provider | 在某类资源上创建、执行、销毁 | 否 |
| L3 计划与预算 | 有效期、预算上限、两重关机与余额告警 | 否 |
| L4 执行引擎 | 步骤编排、失败语义、终态验证 | 否 |
| L5 服务 | 唯一入口（HTTP REST / MCP HTTP / Web PTY），人机共用 | 否 |
| L6 界面与 Agent | Web 终端、Agent 接入、外部脚本 | 是 |

详细判据见 [docs/architecture.md](docs/architecture.md)。

## 文档

- [操作手册](docs/OPERATIONS.md) —— 外部项目怎么接入、怎么跑、机器读者怎么调。**只看一份就从这里开始**
- [REST / HTTP API](docs/api.md) —— 全部端点、请求/响应形状、错误模型与安全边界
- [架构与分层判据](docs/architecture.md)
- [Phase 2 spec](docs/specs/deploydeck-phase2.md) —— 实例获取链路的设计与验收标准
- [Phase 3 spec](docs/specs/deploydeck-phase3-shell.md) —— 交互式终端与无卡模式开机
- [施工工单](docs/tickets/) —— 按依赖序编号
- [状态目录布局](docs/state-layout.md) —— 计划、执行记录、账本、日志的落点与格式
- [计划、预算与关机](docs/plan-and-budget.md)
- [AutoDL 文档快照](docs/refs/autodl/) —— 离线可查的平台口径
- [AutoDL 控制台选择器清单](docs/refs/autodl/console-selectors.md) —— 页面结构与点击规则
- [术语表](GLOSSARY.md)
- [provider 能力契约](docs/provider-contract.md)
- [ADR-0009：删除 CLI 与旧 `/v1/exec`](docs/adr/0009-remove-cli-and-legacy-exec.md)
