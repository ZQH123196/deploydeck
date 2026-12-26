# 状态目录布局

> 契约来源：[Phase 2 spec](specs/deploydeck-phase2.md) 第 11 节。
> 实现见 `src/state/store.ts`（状态存储）与 `src/state/ledger-store.ts`（账本）。
> 计划与单价缓存的落点见 `src/plan/`。

## 1. 目录分离

| 目录 | 内容 | 谁写 | 默认位置 |
|---|---|---|---|
| 配置目录 | Profile、Project | 人写，机器只读 | `~/.config/deploydeck` |
| 状态目录 | Plan、Run、账本、日志、截图 | 机器写 | `~/.local/state/deploydeck` |

Web PTY 会话只登记在服务进程内存中，不写入状态目录；服务重启或会话关闭即清理。
终端读取 SSH 凭据时密码只留在内存，不落盘、不写日志，也不进入状态文件。

环境变量 `DEPLOYDECK_CONFIG_DIR`、`DEPLOYDECK_STATE_DIR` 可以覆盖默认位置，见 `src/config/paths.ts`。

判据：机器不得改写配置目录里的文件。

## 2. 状态目录结构

```text
<状态目录>/
├── plans/                     计划，一条计划一份
│   └── <planId>.jsonc
├── prices/                    单价缓存，一个部署配置的每种开机形态一份
│   └── <profileId>-<slot>.jsonc  单价、观测时刻、gpuSpec；slot = gpu | no-gpu
├── runs/                      执行记录与现场
│   ├── <runId>.jsonc          执行记录：步骤、命令、退出码、耗时
│   └── <runId>/               本次执行的证据目录
│       ├── logs/              每步的完整命令输出
│       ├── screenshots/       预留：克隆失败时写入 clone-failure-*.png/json
│       ├── traces/            Playwright trace 录制（见 2.3）
│       └── *.png / *.jsonl    控制台动作的截图与动作日志（见 2.1）
├── shell/                     不带 run 的命令证据（见 2.2）
│   └── <instanceId>/
│       └── command.log        `shell -- <命令>` 的完整输出
├── addresses/                 读入口地址的证据（见 2.2）
│   └── <instanceId>/
│       └── addresses.log      读命令的完整输出
├── gates/                     派发前门禁的证据
│   └── <instanceId>/
│       ├── dispatch-evidence.log     采样器与 sglang 日志可读性检查命令的完整输出
│       └── dispatch-evidence-fa.log  FA 机 alignServer 白名单核对与内部探活的脱敏状态标记
├── status/console/            状态查询的控制台证据与 traces/（见 2.3）
├── balance/console/           余额读取的控制台证据与 traces/（见 2.3）
├── login/session/             登录会话的控制台证据与 traces/（见 2.3）
├── console/
│   ├── service-page.json      服务持有的控制台页面 id（重启后复用，见 2.4）
│   └── session/               其它服务级控制台会话的证据与 traces/（见 2.3）
├── colab/                     Colab 独立子系统受管状态
│   ├── tunnels/<tunnelId>.sock  OpenSSH ControlMaster socket（仅回环）
│   └── chrome-profile/        非 WSL 时 Colab 专用 Chrome user-data-dir（WSL 落 Windows 本地磁盘）
├── mcp/session/               MCP 会话的调用日志与 traces/（DEPLOYDECK_MCP=1）
├── plan-guard/console/        无绑定 run 时的 plan-guard 证据与 traces/（见 2.3）
├── ledger.jsonl               账本，一行一个实例生命周期，只追加
├── access/
│   └── events.jsonl           控制台访问与许可事件，一行一条，只追加
├── idle-guard/
│   └── next-access.json       空闲退避的下一次控制台访问时刻
├── ssh-known-hosts.txt        SSH 主机密钥指纹，一行一个端点，可手工删行
├── chrome-profile/            非 WSL 时的专用 Chrome user-data-dir（WSL 下改落 Windows 本地磁盘）
└── locks/                     锁文件，短生命周期，正常释放后消失
    └── <name>.lock            状态存储的锁（重试到超时）
```

| 路径 | 内容 | 写者 |
|---|---|---|
| `plans/<planId>.jsonc` | 计划 | REST 计划接口（工单 09） |
| `prices/<profileId>-<slot>.jsonc` | 单价缓存：单价、观测时刻、gpuSpec。`slot` 是开机形态，取 `gpu` 或 `no-gpu` | 执行引擎（工单 10） |
| `runs/<runId>.jsonc` | 执行记录 | 执行引擎（工单 10） |
| `runs/<runId>/logs/<stepId>.log` | 一步一份：控制台动作与内置判定是引擎写的开始与结束记录。`run` 没有 SSH 步骤 | 执行引擎（工单 10） |
| `runs/<runId>/screenshots/` | 克隆失败证据：`clone-failure-*.png` 与同名 `.json` | 克隆动作 |
| `runs/<runId>/traces/` | 控制台动作 trace 录制：`index.jsonl` 与 `*.zip`（见 2.3） | trace 录制器 |
| `<动作证据目录>/traces/` | power/switch/creds/tunnel/status/balance/idle-guard/login/console/mcp/plan-guard 等动作的 trace 录制（见 2.3） | trace 录制器 |
| `shell/<instanceId>/command.log` | `POST .../exec` 非交互命令的完整输出 | REST exec 用例 |
| `probe/<instanceId>/` | 探测的证据目录。探测命令 `true` 没有输出，目录里没有产物 | probe 动作 |
| `addresses/<instanceId>/addresses.log` | 读入口地址命令的完整输出 | addresses 动作 |
| `gates/<instanceId>/dispatch-evidence.log` | 派发前采样器与 sglang 日志可读性门禁的远端检查输出 | 派发前门禁 |
| `gates/<faInstanceId>/dispatch-evidence-fa.log` | FA→TTS 跨机门禁的 `.env` 核对与内部探活输出；只含脱敏状态标记，不写 `.env` 明文/密钥 | 派发前门禁 |
| `status/console/` | 状态查询读实例列表的控制台证据目录 | 状态用例 |
| `balance/console/` | 余额读取的控制台证据目录 | 余额用例 |
| `login/session/` | 登录会话的控制台证据目录 | 登录用例 |
| `console/service-page.json` | 服务持有的控制台页面 id 与写入时刻（`{ servicePageId, updatedAt }`）；重启/崩溃后据此复用页面（见 2.4） | 服务进程 |
| `console/session/` | 其它服务级控制台会话（未特别命名时）的证据目录 | 控制台会话装配 |
| `colab/` | Colab 独立子系统受管状态根：默认为 `<状态目录>/colab`；Colab 状态不落系统 `/tmp/` | Colab 子系统 |
| `colab/tunnels/<tunnelId>.sock` | OpenSSH ControlMaster 控制 socket；只允许受管状态目录，服务退出时清理 | Colab 隧道管理器 |
| `colab/chrome-profile/` | 非 WSL 时 Colab 专用 Chrome 的 user-data-dir；与 AutoDL `chrome-profile/` 分开（WSL 默认落 Windows `C:\Users\ZQH12\AppData\Local\colab-web\chrome-profile`） | Colab 专用 Chrome 进程 |
| `mcp/session/` | MCP 会话的 `mcp/calls.jsonl` 与 `traces/`（`DEPLOYDECK_MCP=1`） | MCP 入口 / trace 录制器 |
| `plan-guard/console/` | plan-guard 没有绑定 run 目录时的证据目录；不再落 `runs/` 根 | plan-guard |
| `ledger.jsonl` | 账本 | 账本存储（工单 11） |
| `access/events.jsonl` | 控制台访问与许可事件：时刻、域名、profile、动作、原因、结果、许可过期时刻 | 服务进程内的访问闸门 |
| `idle-guard/next-access.json` | 空闲退避的下一次控制台访问时刻 | `idle-guard` 循环 |
| `ssh-known-hosts.txt` | SSH 主机密钥指纹 | SSH 通道（工单 07） |
| `chrome-profile/` | 专用 Chrome 的 user-data-dir：控制台登录态与浏览器缓存。仅非 WSL 时使用 | 专用 Chrome 进程 |
| `locks/<name>.lock` | 锁 | 状态存储（工单 11） |

判据：状态存储只接受相对路径。任何相对路径都落在状态目录内。上表是 Phase 2 的约定落点，新增落点必须在本表登记。

单价缓存按开机形态分槽：有卡与无卡单价不同源，同一个槽比较必然被判成漂移。
`slot` 取值只允许 `gpu` 与 `no-gpu`，由 `src/plan/price-cache.ts` 的 `resolvePriceSlot` 给出：
取实例时已知实测形态用实测值，否则用部署配置的 `powerOnMode`。

旧版落点 `prices/<profileId>.jsonc` 不再写入，只在读取 `gpu` 槽时读一次并迁移到新路径，之后删掉旧文件也不影响。

`chrome-profile/` 不落配置目录：浏览器会往里写登录态与缓存，而配置目录由人写、机器只读。

**WSL 下调 Windows Chrome 时，profile 不落状态目录，改落 Windows 本地磁盘。**
原因：Windows Chrome 无法给 `\\wsl.localhost\...` 上的 LevelDB 加锁。
Local Storage 写不进磁盘，而 AutoDL 的登录态正在 Local Storage 里（`token` 与 `user` 两个键）。
后果是每次启动都弹「打开您的个人资料时出了点问题」，且每次都要重新登录。

默认位置 `%LOCALAPPDATA%\deploydeck\chrome-profile`，可用 `DEPLOYDECK_WINDOWS_PROFILE_ROOT` 改根目录。
取值见 `src/config/paths.ts` 的 `resolveChromeProfileDirForChrome`。
WSL 下启动 Chrome 前会校验路径，落 `\\wsl.localhost\` 或 `\\wsl$\` 直接报错。

### 2.1 控制台证据按 run 分目录

服务在执行前先定 run id、建 `runs/<runId>/`，再把 provider 的 `logDir` 指到该目录。
控制台动作的前后截图与动作日志（例如 `teardown.jsonl`）因此落在本次 run 目录根下。
单独执行 teardown 时，`logDir` 指到绑定该实例那次 run 的目录。

判据：执行引擎的装配自检要求 provider 的 `logDir` 落在本次 run 目录内，否则抛 `ConfigError`
且零控制台动作。反过来，谁在打开 provider 之前没定下 run id，谁就会在第一次执行时拿到这个错误。

`runs/<runId>/screenshots/` 仍由执行记录创建；克隆失败时写入 `clone-failure-*.png` 与同名证据 JSON，
`StepResult.screenshotPaths` 仍恒为空数组：`Provider` 端口没有把截图路径回传的位置。

### 2.2 不带 run 的命令证据目录

带 run 之外的 exec、creds、tunnel、power、switch 等动作也会在控制台上动作或建立连接，
它们各自产出截图与动作日志。

判据：**不带 run 的动作，证据目录一律 `<状态目录>/<动作名>/<instanceId>/`。**

```text
<状态目录>/
├── shell/<instanceId>/       exec 非交互命令的完整输出（command.log）
├── creds/<instanceId>/       取凭据时的控制台截图与动作日志
├── tunnel/<instanceId>/      建端口转发时的控制台证据
├── power/<instanceId>/       开机与关机动作的截图与动作日志
├── switch/<instanceId>/      切换开机形态的截图与动作日志
├── status/console/           状态查询的控制台证据
├── balance/console/          余额读取的控制台证据
├── login/session/            登录会话的控制台证据
├── console/session/          其它服务级控制台会话的证据
├── plan-guard/console/       plan-guard 无常驻 run 目录时的证据
└── runs/<runId>/             一次 run 执行的全部现场（只有这一种）
```

`runs/` 下**只允许有 `<runId>` 一级目录**。它是「一次 `run` 执行的全部现场」的唯一落点。
动作证据塞进 `runs/` 会让这条判据失去意义：事后按 `runs/<runId>` 找不到的东西，
就不知道该去哪找。新增动作要写证据时，按 `<动作名>/<instanceId>/` 建目录，不要进 `runs/`。
`status`、`balance`、`plan-guard` 没有实例或 run 绑定时也使用上表的固定目录，不再把证据写进 `runs/` 根。

### 2.3 控制台 trace 录制落点

Playwright trace 默认开启（ADR-0010）。开关是环境变量 `DEPLOYDECK_TRACE`：
未设置或 `1` 开启，`0` 关闭（单测或特殊排查时用）；其它值在装配期抛 `ConfigError`（退出码 2）。
关闭时行为与旧版相同：不创建 `traces/`、不写录制清单、不连浏览器录制。

**部署目录归档**：设置 `DEPLOYDECK_DEPLOY_DIR=<部署目录>` 时，所有动作的 trace 统一归档到
`<部署目录>/traces/`；索引 `index.jsonl` 是轻量文本，可提交进 git；原始 zip 落 `raw/`，写入
`.gitignore` 严禁提交。未指定部署目录时保持状态目录证据目录兜底布局。

部署目录布局：

```text
<部署目录>/traces/
├── index.jsonl              一行一次录制，只追加（可提交进 git）
└── raw/
    └── <traceId>-<label>.zip  Playwright trace（含截图/DOM/网络/登录态，敏感，gitignore）
```

状态目录兜底布局（未配置部署目录时；每个证据目录各自一份 `traces/`）：

```text
<证据目录>/traces/
├── index.jsonl              一行一次录制，只追加
└── <traceId>-<label>.zip    Playwright trace（敏感，不提交）
```

| 动作/范围 | 证据目录（兜底布局） | trace 粒度 |
|---|---|---|
| `run`（含其中各 provider 调用） | `runs/<runId>/` | 一次 run 一份，provider 调用是内部分组 |
| `teardown` | 绑定该实例那次 run 的 `runs/<runId>/` | 一次动作一份 |
| `power` / `switch` | `power/<instanceId>/` / `switch/<instanceId>/` | 一次动作一份 |
| `creds` / `tunnel` / `shell` | `creds/<instanceId>/` / `tunnel/<instanceId>/` / `shell/<instanceId>/` | 一次控制台会话一份 |
| `status` / `balance` | `status/console/` / `balance/console/` | 一次读取一份 |
| `idle-guard` 单轮 / 常驻会话 | `idle-guard/rounds/` | 单轮一份；常驻会话按 provider 方法各一份 |
| `plan-guard` | 绑定 run 的 `runs/<runId>/`，否则 `plan-guard/console/` | 单轮或常驻会话按 provider 方法一份 |
| `login` / MCP 会话 | `login/session/` / `mcp/session/`（其它服务会话 `console/session/`） | 一次会话一份 |

`traces/index.jsonl` 每行字段（脱敏：只含动作名、时刻、状态、路径与大小，不含页面正文、Cookie 或凭据）：

| 字段 | 含义 |
|---|---|
| `id` | 录制 id，例如 `trace-20261216074208-e47e` |
| `label` | 动作/范围名，例如 `run`、`power`、`provider.listInstances`、`login` |
| `startedAt` / `finishedAt` / `durationMs` | 北京时间 ISO 与毫秒耗时 |
| `actionStatus` | `succeeded` / `failed` / `unknown`（随会话关闭且未显式给结果时为 `unknown`） |
| `traceStatus` | `ok` / `failed` |
| `traceFile` | 相对证据目录（部署目录布局为相对部署目录）的 `traces/<file>.zip` 或 `traces/raw/<file>.zip`；落盘失败时为 `null` |
| `traceError` | 录制失败原因；成功为 `null` |
| `sizeBytes` | zip 字节数；未落盘时为 `null` |

判据（失败语义、互斥与占用提示）：

1. 录制启动、分组或落盘失败时，清单写 `traceStatus: "failed"` 与 `traceError`，并打 `console.trace.failed` error 日志；
   不静默，也不改写原动作的返回值或错误（原动作失败时原错误原样抛出）。
2. 结束录制等待上限 15 秒；超时记失败，不阻塞动作收尾。
3. 同一浏览器 CDP 地址同一时刻只允许一条录制；并发后到者记录制失败，动作照常执行。
4. `traces/` 不落在配置目录；trace 含 DOM、截图、网络与控制台输出，按敏感证据保存；**不自动删除**。
5. 录制落盘后与服务启动时会统计 trace 目录总字节数与文件数；默认阈值
   `1 GiB = 1024 × 1024 × 1024` 字节，可用 `DEPLOYDECK_TRACE_STORAGE_WARN_BYTES` 覆盖。
   超过阈值时打 `console.trace.storage_warning` warning 日志；`GET /v1/health` 按需统计并在超阈值时返回
   `traceStorageWarning`（当前占用、阈值、路径、文件数、最旧 zip 清单与安全手动清理建议；健康轮询不重复打 warning 日志）。
   **只提示不自动删除**：建议只手动删除最旧 zip（部署目录下为 `traces/raw/*.zip`），保留 `traces/index.jsonl`。
6. 查看 trace 一律用 `scripts/serve-trace.ts`（只监听回环并打印 URL，不自动打开浏览器/窗口）或离线
   `playwright trace` CLI；禁止自动开窗入口，详见 ADR-0010。

判据：不要声称 `traces/` 里一定有内容：虽然默认开启录制，但 `DEPLOYDECK_TRACE=0` 时不写入。

判据：不要声称 `runs/<runId>/screenshots/` 已经有完整步骤截图：只有克隆失败时会写入 `clone-failure-*` 证据。

### 2.4 服务持有的控制台页面与重复页回收

1. 服务页面 id 持久化在 `<状态目录>/console/service-page.json`。写入是原子写（临时文件 + 改名），
   只含 `servicePageId` 与 `updatedAt`，不含登录态或页面内容；缺失或损坏按没有记录处理。
2. 冷启动或页面 id 失效时，服务先列专用 Chrome 的标签页，优先认领已有的 AutoDL 控制台标签页；
   认领页地址与目标控制台地址不同（忽略 `_random_`）时才导航一次，避免每次都新建标签页。
3. 服务启动时与 `POST /v1/pages/cleanup` 在页面协调器租约内回收重复页：只关闭
   「专用 Chrome 内」「匹配控制台域名」「不是当前 `servicePageId`」的标签页；其它域名、`about:blank`
   与 `chrome://` 页面一律不碰。请求体 `{ "dryRun": true }` 只列候选不关闭、不写回持久化状态；
   缺省或 `{ "dryRun": false }` 才实际关闭（必要时认领并写回服务页面 id）。有动作持有页面租约时返回 409 `CONSOLE_PAGE_BUSY`。
4. 单入口约定：所有控制台动作统一经 deploydeck 常驻服务（REST/执行引擎/守护/PTY）执行；
   不要绕开服务另起脚本/会话打开控制台标签页。

## 3. 文件格式

| 扩展名 | 格式 | 读 | 写 |
|---|---|---|---|
| `.jsonc` | JSONC | 容忍注释与尾逗号 | 输出不带注释的 JSON |
| `.jsonl` | 一行一条 JSON | 严格 JSON，逐行按 schema 校验，空行忽略 | 只在尾部追加一行 |

判据：状态文件只供阅读。人工修改通过命令完成。

### 3.1 人工注释会在机器重写时丢失

判据：机器重写状态文件时不再保留人工注释。状态文件只供阅读，人工修改通过命令完成。

具体行为：

1. 读取时容忍人工注释与尾逗号。
2. 写入时重写整个文件，注释、空行与手工调整的格式全部丢失。
3. 手工改动如果破坏了结构或不符合 schema，读取抛 `StateFileInvalidError`，不会静默跳过。

因此不要手工编辑状态文件。需要改状态时用命令。

例外是 `ssh-known-hosts.txt`：它的设计目标就是让人能手工删一行。见 3.2 节。

### 3.2 ssh-known-hosts.txt

主机密钥指纹记录。一行一个 SSH 端点，字段以制表符分隔。

| 序号 | 字段 | 含义 |
|---|---|---|
| 1 | 主机 | 例如 `region-xx.autodl.com` |
| 2 | 端口 | 实例的 SSH 端口 |
| 3 | 指纹 | 主机公钥的 sha256，OpenSSH 写法 `SHA256:...` |
| 4 | 实例 ID | 便于人核对是哪台实例 |
| 5 | 首次记录时刻 | 北京时间 ISO 串 |

以 `#` 开头的行是注释。端点没有记录时机器追加一行；已有记录且指纹一致时放行；指纹不一致抛 `HostKeyChangedError`，退出码 2，不自动更新。

判据：删除某一行即让该端点按首次连接重新记录。落点由 `resolveKnownHostsPath` 给出（`src/config/paths.ts`）。

## 4. 原子写与锁

### 4.1 原子写

```mermaid
flowchart LR
  A[取得锁] --> B[同目录写临时文件]
  B --> C[fsync 文件]
  C --> D[rename 覆盖目标]
  D --> E[尽力 fsync 目录]
  E --> F[释放锁]
```

判据：并发读写时，读到的文件要么是完整的旧版本，要么是完整的新版本，不会读到半个文件。

临时文件名以 `.` 开头、以 `.tmp` 结尾。进程崩溃可能留下临时文件，可以安全删除。

### 4.2 锁

| 项 | 约定 |
|---|---|
| 落点 | `<状态目录>/locks/<name>.lock` |
| 创建 | `O_EXCL` 独占创建（Node 的 `writeFile` 加 `wx`）。创建与占用是同一个原子动作 |
| 等待 | 拿不到锁按 `lockRetryIntervalMs` 重试，直到 `lockTimeoutMs` |
| 超时 | 抛 `StateLockTimeoutError`，退出码 2 |
| 释放 | 锁内动作抛错也释放。锁文件已被删除时释放视为成功 |
| 崩溃 | 进程崩溃会留下锁文件。错误信息给出锁文件路径与持有者进程号；确认没有其它 deploydeck 进程在运行后删除它 |

判据：写状态必须走「临时文件加改名」的原子写，并持有锁文件。读状态不需要加锁。

多步读改写必须整段包在 `withLock` 内。存储层不替调用方猜锁名：哪些动作互斥由业务决定。

### 4.3 参数必须显式

`createStateStore` 要求显式给出 `lockTimeoutMs` 与 `lockRetryIntervalMs`。两者都是并发参数，存储层不设默认值。

## 5. 账本

1. 落点 `ledger.jsonl`，一行一个实例生命周期。
2. 字段由 `LedgerEntrySchema` 定义（`src/state/ledger.ts`），含义见 spec 第 11.4 节。
3. 只追加，不重写。旧行一字不改。
4. 读回时逐行按 schema 校验。任意一行非法即报错并指出行号，不跳过。
5. 单行内禁止注释：JSONL 按行解析，一行必须是一条完整 JSON。
6. 时刻字段是北京时间 ISO 串（带 `+08:00` 后缀），由写入方生成。
7. 账本封口一行后，把该行金额记回 `plan.spentYuan`（见 [计划、预算与关机](plan-and-budget.md) 第 7.1 节）。
   同一实例生命周期只写一行，重复执行 `teardown` 不重复记账。

## 6. 配置目录保护

1. `resolve` 只接受相对路径。绝对路径或含 `..` 一律抛 `ConfigError`。
2. 任何落在配置目录内的路径一律抛 `ConfigError`，信息说明「配置目录由人写，机器只读」。
3. 状态目录不得位于配置目录内。构造状态存储时即拒绝。

判据：机器不得改写配置目录里的文件。

## 7. 错误与退出码

| 错误 | 代码 | 退出码 | 触发条件 |
|---|---|---|---|
| `StateFileMissingError` | `STATE_FILE_MISSING` | 1 | 读的状态文件不存在 |
| `StateFileInvalidError` | `STATE_FILE_INVALID` | 2 | 文件不是合法 JSONC，或内容不符合 schema |
| `StateLockTimeoutError` | `STATE_LOCK_TIMEOUT` | 2 | 取锁等待超过上限 |
| `ConfigError` | `CONFIG_INVALID` | 2 | 路径越界、写配置目录、参数非法 |

读不存在的文件不返回空值：空账本与账本文件丢失必须能区分。

落法：账本存储的 `readSnapshot` 返回 `{ status: 'missing' }` 或
`{ status: 'present', entries }`，不把缺失翻译成空数组。`GET /v1/status` 的 JSON 输出里有同名
`ledger.status` 字段；teardown 在「账本丢失但计划已有 spentYuan」时拒绝结算，
避免重复记账。

## 8. 跨进程压测

`scripts/state-store-stress.ts` 手动运行，不进自动测试：

```bash
./node_modules/.bin/tsx scripts/state-store-stress.ts
```

两个子进程共享同一状态目录，各写 100 次。跑完校验：计数器无丢写、账本行数与唯一性、运行记录完整性、临时文件与锁无残留。任一项不符即退出码 1，并保留状态目录供人工查看。
