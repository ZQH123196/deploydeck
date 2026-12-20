# 接入 Playwright trace 录制用于控制台动作调试

状态：提议
日期：2026-12-16

## 背景

1. deploydeck 已经用 Playwright over CDP 接 Windows 侧既有 Chrome；窗口全程最小化是硬判据，禁止 `Page.bringToFront`。
2. 现有控制台动作证据是截图与 JSONL 动作日志，能回答「做了什么、结果怎样」，但回答不了「点之前页面长什么样、哪一步网络返回了什么、哪个选择器变了」。
3. Playwright 自带 tracing 与 Trace Viewer，可以录制时间线、截图（screencast）、DOM 快照、网络与控制台，并离线回看。
4. 既有约束不能破：不新增浏览器依赖、不激活最小化窗口、不改变动作可靠性/失败语义与状态布局判据。
   （2026-12-20 起默认录制以保留关键时刻证据；`DEPLOYDECK_TRACE=0` 可关闭。）

## 决策

1. **录制方式：在既有 CDP 浏览器上下文上开 Playwright tracing。**
   在 `openConsoleSession` 创建通道后挂 `context.tracing.start({ screenshots: true, snapshots: true, sources: true, title })`。
   不新开浏览器，不调用 `Page.bringToFront`；`screenshots` 走 Playwright 自己的 CDP screencast 通道。
   实测（2026-12-16，Windows Chrome 最小化，CDP 9231）：录制期间动作照常执行，
   窗口状态在动作前后均为 `minimized`，自有截图 screencast 与 tracing screencast 可同时工作。
2. **默认开启，开关 `DEPLOYDECK_TRACE`。**
   （2026-12-20 修订）默认开启，方便关键时刻查验与复现；显式设 `DEPLOYDECK_TRACE=0` 关闭
   （单测或特殊排查时用）。关闭时 `createConsoleTracer` 返回零开销空实现，通道与旧版完全相同。
   取值只接受 `1`/`0`，非法值按现有配置约定抛 `ConfigError`。
3. **原始 CDP 动作不改实现，用 `tracing.group` 补可读动作名。**
   点击/输入仍走 CDP 鼠标/键盘事件（ADR-0001），不切回 `locator.click()`/`page.mouse`；
   `traced-channel.ts` 用 `tracing.group('deploydeck click <selector>')` 等分组把这些动作标进时间线。
   `evaluate`、网络、控制台消息与 DOM 快照由 Playwright 原生记录。
4. **录制范围与生命周期。**
   - 一次性动作经 `withProvider` / `openConsoleActionSession`：整次动作一份 trace，provider 方法调用在 trace 内成为分组。
   - 守护每轮的 provider 会话：`withTracedProvider` 在每个 provider 方法外层 `run`，方法级各启停一份 trace，避免会话结束前无法落盘。
   - login / MCP 的独立控制台会话：随会话打开开始、关闭结束。
   - 同一浏览器（以 CDP WebSocket 地址为键）同一时刻只允许一条录制；后到者记录制失败但仍执行原动作。
5. **落盘位置。**
   统一落证据目录下的 `traces/`：`runs/<runId>/traces/` 或 `<动作名>/<instanceId>/traces/`；
   每次录制追加一行到 `traces/index.jsonl`（id、label、起止时间、actionStatus、traceStatus、
   traceFile、traceError、sizeBytes；脱敏，不含敏感正文/Cookie）。
   为给没有 run 的只读/守护动作固定证据目录，`status`、`balance`、`plan-guard` 的兜底目录从 `runs/` 根改到
   `status/console/`、`balance/console/`、`plan-guard/console/`，`login` 用 `login/session/`，MCP 用 `mcp/session/`。
   `runs/` 下仍只允许 `<runId>` 一级目录（ADR/state-layout 判据不变）。
   （2026-12-20 修订）**部署目录归档**：设置 `DEPLOYDECK_DEPLOY_DIR=<部署目录>` 时，所有动作的 trace
   归档到 `<部署目录>/traces/`，原始 zip 放 `traces/raw/*.zip`（写入 `.gitignore`，敏感），
   `traces/index.jsonl` 保留可提交 git；未指定部署目录时保持状态目录兜底布局。
   **磁盘占用提示**：每次落盘后与启动时统计 trace 目录总字节数与文件数；超过
   `1 GiB`（`DEPLOYDECK_TRACE_STORAGE_WARN_BYTES` 可覆盖）时打 `console.trace.storage_warning`
   warning 日志。`/v1/health` 按需统计并返回 `traceStorageWarning`（含占用、阈值、路径、最旧 zip 与安全清理建议；
   健康轮询不重复打 warning 日志）。**只提示不自动删除**，避免误删关键排障证据。
6. **失败语义：录制是旁路证据，不改写业务结果，但不静默。**
   - 录制启动、分组、落盘任一失败：写 `traces/index.jsonl` 的 `traceStatus: "failed"` 与 `traceError`，并打 `console.trace.failed` error 日志。
   - 原动作成功时仍按成功返回（动作可能已有副作用，不能因调试录制把成功说成失败）；
   - 原动作抛错时始终原样抛出原错误，录制清理/落盘失败不会覆盖它。
   - 结束录制有 15 秒超时，不阻塞动作收尾。
7. **重放范围：本地只读 Trace Viewer 服务 + CLI 检查 + 可选离线 DOM 快照。**
   - 支持：本仓 `scripts/serve-trace.ts`（基于 `src/console/trace-viewer.ts`）的本地只读服务（时间线逐帧回放、DOM 快照、网络、控制台、动作树）；
     `playwright trace open/actions/requests/console/errors/action/close` 命令行检查。
   - 可选：`playwright trace snapshot <action-id>` 对已存 DOM 快照离线 eval/截图/起本地服务（已核对锁定版本源码固定 `headless: true`，`--serve` 只打印 URL 无 opener；本机未装匹配浏览器未实测）；需要安装与当前 Playwright 版本匹配的浏览器二进制（`playwright install`，不影响 CDP 主路径）。
   - **不做**：把 trace 当脚本重放真实点击/输入（Playwright 无 trace→action 执行器）；自动 HAR 回放或视频录制。
     原因：真实控制台写动作有副作用且绕过访问闸门/幂等判定；trace 已录网络与截图，HAR/视频在既有 CDP 上下文与最小化约束下收益低、落盘与兼容成本高。
8. **文档与登记。**
   落点、开关与失败语义登记进 `docs/state-layout.md` 与 `docs/refs/playwright/README.md`；
   `docs/OPERATIONS.md` 记录怎么打开查看；验证记录在 `docs/refs/playwright/trace-verification.md`。
9. **查看与验证禁止自动开窗（2026-12-16 修正）。**
   - 事故根因：Playwright 1.66 自带 Trace Viewer 命令行入口带端口/主机参数时启动本地服务后调用系统 opener；
     WSL 下 bundled `open` 包检测到 WSL 与 PowerShell 后会执行 PowerShell `Start <url>`，打开 Windows 默认浏览器
     （主人正在用的 Chrome）Trace Viewer 标签；不带参数则直接启动 Playwright 自带 Chromium 可见窗口。
     之前的文档与验证错误地推荐/使用了带端口参数的该命令。
   - 决策：仓内文档、脚本、验证记录禁止再出现该命令；改为 `src/console/trace-viewer.ts` +
     `scripts/serve-trace.ts` 本地只读静态服务，只监听 `127.0.0.1`、只打印 URL、由人自行决定用哪个浏览器打开；
     服务不引入 `child_process`、不调用 opener、不创建浏览器窗口；`/trace/file` 只允许读取指定 zip。
   - 自动验证一律 headless（`chromium.launch({ headless: true })`），禁止打开用户浏览器/可见窗口/触碰用户 profile/前台。
   - 防回归：`src/console/trace-viewer.spec.ts` 既测服务只读边界，也静态扫描 docs/README/scripts/e2e/src
     禁止出现自动开窗命令，并检查查看实现/脚本不含 `child_process`/opener 调用；ADR/文档同步更新。

## 后果

1. 默认开启后每次动作多一个 trace zip 与一行 manifest，磁盘占用随访问次数增长；配置部署目录时
   原始 zip 落 `traces/raw/`（敏感、gitignore），轻索引 `traces/index.jsonl` 可提交。
   超过 1 GiB 只发 warning 与健康接口告警提示手动清理，不做自动清理/保留期限，由人按需删除。
2. trace 含页面 DOM、截图、网络请求/响应与控制台输出，可能包含登录态/实例信息；状态目录与 trace 按敏感证据对待，不提交、不外发。
3. 录制在进程内同一浏览器上互斥；并发时后到者显式记失败，动作不受影响。
4. 关闭开关（`DEPLOYDECK_TRACE=0`）或删除 `traces/` 不留下任何业务依赖；回滚点集中在新文件 `src/console/trace.ts`、`src/console/traced-channel.ts`、`src/providers/traced-provider.ts`、`src/console/trace-viewer.ts`、`scripts/serve-trace.ts` 与 `channel-factory.ts`/`dependencies.ts` 的装配处。
5. 真实控制台只读动作（`provider.listInstances({refresh:true})`）与最小化 Windows Chrome 真机均已验证产出可被本地只读 Trace Viewer 服务/CLI 打开的 trace；详见验证记录。
6. 2026-12-16 修正后，trace 查看与验证不再调用任何会打开用户默认浏览器或可见窗口的入口；防回归测试会阻止旧用法与 opener/子进程重新进入仓内文档或查看脚本。
