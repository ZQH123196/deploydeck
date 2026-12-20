# Playwright 依赖登记

## 为什么登记

浏览器通道与内嵌 MCP 都依赖 Playwright。它的版本与 Chrome 版本有兼容面，
而 MCP 包对 Playwright 版本是硬依赖。升级要三处一起动，不能各升各的。

## 地址

| 项目 | 地址 |
|---|---|
| Playwright | https://github.com/microsoft/playwright |
| Playwright MCP 发布仓 | https://github.com/microsoft/playwright-mcp |
| Playwright MCP 真实源码 | `microsoft/playwright` 的 `packages/playwright-core/src/tools/mcp` |

MCP 发布仓只有打包产物（`index.js`、`cli.js`、`config.d.ts`）。
要读 MCP 的实现，去 monorepo。

## 锁定版本

| 包 | 版本 | 位置 |
|---|---|---|
| `playwright` | `1.66.0-alpha-2026-11-18` | dependencies，精确锁定 |
| `@playwright/mcp` | `0.0.86` | dependencies，精确锁定 |
| `@modelcontextprotocol/sdk` | `^1.25.2` | dependencies，服务 MCP 实现直接使用 |

三条互相约束：

1. `@playwright/mcp@0.0.86` 的 dependencies 写死 `playwright@1.66.0-alpha-2026-11-18`。
   两处版本不同步会在运行时炸。
2. `@modelcontextprotocol/sdk` 由服务 MCP Streamable HTTP 入口与测试直接使用。
3. Playwright 的 alpha 版本要配它自己要求的 Chromium 版本，见下节。

## 浏览器二进制

本仓用 `connectOverCDP` 接 Windows Chrome，不启动 Playwright 自带浏览器。
因此 trace 录制与本地只读 Trace Viewer 服务（`scripts/serve-trace.ts`）都**不需要** `playwright install`。

只有可选的 `playwright trace snapshot <action-id>`（对已保存的 DOM 快照离线 eval/截图）会启动 Playwright 自带
headless 浏览器（固定 `headless: true`，不会弹可见窗口），需要 `pnpm exec playwright install chromium` 安装与当前锁定版本匹配的二进制；
未安装时该命令会提示缺浏览器，不影响录制与 Trace Viewer 查看。

单元测试也不启动浏览器：它们只测页面判据与端口契约；自动验证只允许 headless。

## 反节流开关

窗口全程最小化是本仓的硬判据。Chrome 启动参数里必须带这四个开关：

| 开关 | 作用 |
|---|---|
| `--disable-background-timer-throttling` | 后台标签的 JS 定时器不降频 |
| `--disable-backgrounding-occluded-windows` | 被遮挡的窗口不当后台处理 |
| `--disable-renderer-backgrounding` | 渲染进程不降优先级 |
| `--disable-features=CalculateNativeWinOcclusion` | 不算原生窗口遮挡 |

少了它们，页面在最小化窗口里不派帧，Playwright 的稳定判据不返回。
取值写死在 `src/console/chrome.ts` 的常量里，调用方无法覆盖。

## 内嵌 MCP

默认关闭。开关是环境变量 `DEPLOYDECK_MCP=1`。

打开后：

1. 进程内起一个 MCP 服务，用本进程的浏览器上下文，不自己启浏览器。
2. 工具调用记进本次动作目录的 `mcp/calls.jsonl`，一行一次调用。
3. 能力组原样全开：`config,core,devtools,network,pdf,storage,testing,vision`。

agent 侧的接法：设置 `DEPLOYDECK_MCP=1` 后调用服务 `POST /mcp`（Streamable HTTP，
`GET /v1/mcp/status` 查看开关与会话数）；`tools/call` 会占用页面协调器租约，
调用记录落对应动作目录的 `mcp/calls.jsonl`。旧 stdio `deploydeck mcp` 已删除（ADR-0009）。

## trace 录制与回看（`DEPLOYDECK_TRACE`，默认开启）

默认开启，方便关键时刻查验与复现；单测或特殊排查时设 `DEPLOYDECK_TRACE=0` 关闭。
开关是环境变量 `DEPLOYDECK_TRACE`：未设置或 `1` 开启，`0` 关闭；其它值装配期抛
`ConfigError`（退出码 2）。每次控制台动作会额外产出 Playwright trace：

**部署目录归档（推荐，正式部署默认）**：设置 `DEPLOYDECK_DEPLOY_DIR=<部署目录>` 时，所有动作的 trace
统一归档到 `<部署目录>/traces/`：

```text
<部署目录>/traces/
├── index.jsonl                 增量步骤索引，可提交进 git（id/label/起止/状态/相对路径/sizeBytes，脱敏）
└── raw/
    └── <traceId>-<label>.zip   Playwright trace（时间线、截图、DOM 快照、网络、控制台、动作分组；敏感，gitignore）
```

- `traces/index.jsonl`：只含动作名、起止时刻、状态、相对路径与 `sizeBytes`，不含敏感正文或 Cookie，可提交。
- `traces/raw/*.zip`：原始 trace 含截图/DOM/网络/登录态，必须写入 `.gitignore`，严禁提交。

**状态目录兜底布局（未设置部署目录时）**：

```text
<证据目录>/traces/
├── index.jsonl                 一行一次录制（id/label/起止/actionStatus/traceStatus/traceFile/traceError/sizeBytes）
└── <traceId>-<label>.zip       Playwright trace（敏感，不提交）
```

证据目录与动作对应关系见 [状态目录布局](../../state-layout.md) 第 2.3 节；要点：

- `run` → `runs/<runId>/traces/`（整次 run 一份，provider 调用为内部分组）
- `power`/`switch`/`creds`/`tunnel`/`shell` → `<动作名>/<instanceId>/traces/`
- `status`/`balance`/`idle-guard`/`plan-guard`/`login`/MCP → 各自固定证据目录的 `traces/`（不写 `runs/` 根）

**超过 1 GiB 自动提示清理（只提示不删除）**：每次录制落盘后与服务启动时统计 trace 目录总字节数与文件数；
超过 `1 GiB`（`DEPLOYDECK_TRACE_STORAGE_WARN_BYTES` 可覆盖）时打 `console.trace.storage_warning` warning 日志。
`GET /v1/health` 按需统计并在超阈值时返回 `traceStorageWarning`（含当前占用、阈值、路径、文件数、最旧 zip 清单
与手动清理建议；健康轮询不重复打 warning 日志）。只提示不自动删除；按提示只手动删旧 zip
（部署目录下为 `traces/raw/*.zip`），保留 `traces/index.jsonl`，不要删除整个 `traces/` 目录。

怎么工作：

1. 在既有 CDP 连接返回的 `BrowserContext` 上调 `tracing.start({ screenshots: true, snapshots: true, sources: true })`。
   不新开浏览器、不调用 `Page.bringToFront`；`screenshots` 走 Playwright 自己的 CDP screencast。
   实测最小化 Windows Chrome 录制期间窗口保持 `minimized`，自带截图 screencast 与 tracing 可同时工作。
2. `evaluate`、网络、控制台消息与 DOM 快照由 Playwright 自动记录。
3. 点击/输入仍走原始 CDP 事件（ADR-0001 的可靠性与等待上限不变），Playwright 看不见它们；
   因此在通道外层用 `tracing.group` 标出 `deploydeck click <selector>`、`deploydeck type <selector>`、
   `deploydeck waitFor <selector>`、`deploydeck screenshot <file>` 等动作分组。
4. 失败语义：录制启动/分组/落盘失败写 `index.jsonl` 的 `traceStatus: "failed"` 与 `traceError` 并打
   `console.trace.failed` error 日志；不改写原动作返回值，原动作抛错时原错误原样抛出。同一浏览器并发录制后到者记失败但仍执行动作。
   结束录制超时 15 秒。详见 [ADR-0010](../../adr/0010-playwright-trace-recording.md)。

### 打开查看（不自动打开浏览器/窗口）

**安全红线（2026-12-16 修正）**：trace 回看与自动验证一律不得自动打开用户默认浏览器、不得拉起可见
Chromium/Windows 窗口、不得触碰用户 profile 或抢前台。原因：Playwright 1.66 自带的 Trace Viewer 命令行入口在带
端口/主机参数时会走系统 opener；WSL 下 `open` 包会用 PowerShell `Start` 打开 Windows 默认浏览器（主人正在用的 Chrome）
标签，不带参数则会直接启动 Playwright 自带可见 Chromium 窗口。本仓已禁用该入口，改用下面的只读本地服务。

在仓库目录下（无需启动服务）：

```bash
# 图形回看：只监听 127.0.0.1 并打印 URL；服务不调用任何 opener、不启动子进程/浏览器窗口
./node_modules/.bin/tsx scripts/serve-trace.ts <部署目录>/traces/raw/<file>.zip
# 状态目录兜底布局：./node_modules/.bin/tsx scripts/serve-trace.ts <证据目录>/traces/<file>.zip
# 把打印出的地址复制到你自己的浏览器打开；Ctrl-C 结束

# 命令行检查（离线，不启动浏览器）
pnpm exec playwright trace open <trace.zip>
pnpm exec playwright trace actions
pnpm exec playwright trace requests
pnpm exec playwright trace console
pnpm exec playwright trace errors
pnpm exec playwright trace action <action-id>
pnpm exec playwright trace close
```

`scripts/serve-trace.ts` 使用 `src/console/trace-viewer.ts`：静态资源直接来自锁定版本的 playwright-core，
`/trace/file` 只允许读取启动时指定的那一个 zip，不暴露同目录其它状态文件；端口缺省由系统分配，也可 `--port` 指定。
Trace Viewer 里可以按时间线回放整段动作、看每个动作前后的截图与 DOM 快照、网络请求/响应与控制台输出。

### 重放范围与边界

- **支持（离线回看/检查）**：本地只读 Trace Viewer 服务的时间线回放、截图、DOM 快照、网络、控制台、动作树；
  `playwright trace` CLI 检查；装有匹配 headless 浏览器时 `playwright trace snapshot <action-id> [--phase before|after] -- eval|screenshot`
  可以对冻结的 DOM 快照离线查询/截图（固定 headless，不弹可见窗口；`--serve` 只打印 URL；需要 `playwright install chromium`）。
  已核对锁定版本 `playwright-core@1.66.0-alpha-2026-11-18` 源码：`traceSnapshot` 的 `runCommandOnSnapshot` 固定
  `chromium.launch({ headless: true })`；`--serve` 只打印 `Serving snapshot at <url>` 并等待，没有系统 opener。
  本机未安装匹配 headless 浏览器，因此未实际执行该命令；自动验证不使用此入口。
- **不支持（本版取舍）**：
  1. 不把 trace 当脚本对真实控制台重放点击/输入。Playwright 没有 trace→action 执行器；真实控制台写动作有副作用，
     还会绕过控制台访问闸门与幂等判断。
  2. 不额外录 HAR 或视频。trace 已含网络与控制台；HAR/视频在既有 CDP 上下文与最小化约束下收益低、落盘成本高。
  3. trace 的 DOM 快照只在 Playwright 记录到的 Evaluate 等动作上，原始 CDP 点击没有独立快照，但前后紧邻的
     Evaluate 快照、screencast 帧与 `deploydeck click ...` 分组足以回看。
- 注意事项：trace 录的是浏览器上下文，可能包含同上下文其它标签页的活动；DOM/截图/网络/控制台可能含登录态或实例信息，
  状态目录与 trace 按敏感证据保存，不提交、不外发。原始 zip 进 `.gitignore`；索引 `traces/index.jsonl` 可提交。
  >1 GiB 只在日志与 `/v1/health` 的 `traceStorageWarning` 中提示，不自动删除，由人按提示清理。

## 实测结论

最小化窗口里的实测数据见《最小化窗口里的实测结论》。trace 验证记录见
[trace-verification.md](trace-verification.md)（2026-12-16：最小化 Windows Chrome 与真实 AutoDL 只读动作均产出可打开 trace；
查看入口改为本地只读服务并以 headless Chromium 验证，不打开用户浏览器或可见窗口）。

一句话：帧被节流到每秒 2 帧，没停；点击照常成功，耗时约 1.8 秒；
四个反节流开关没有可测量的作用，保留作零成本保险。

## 抓取日期

2026-12-05；trace 录制一节与禁止自动开窗入口修正于 2026-12-16。

## 更新方式

1. 先看 `microsoft/playwright-mcp` 新版本的 `package.json`，读出它锁的 Playwright 版本。
2. 两个包一起改，跑 `pnpm install`。
3. 跑 `pnpm typecheck` 与 `pnpm test`。
4. MCP 的内部请求处理表是读取点。若 `readRequestHandlers` 抛错，说明上游改了结构，要先适配。
