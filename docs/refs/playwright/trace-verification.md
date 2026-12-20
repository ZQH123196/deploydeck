# Playwright trace 录制验证记录

> 历史验证记录（2026-12-16）。2026-12-20 起 trace 默认开启（`DEPLOYDECK_TRACE=0` 关闭）、支持部署目录
> 归档（`DEPLOYDECK_DEPLOY_DIR`，`traces/index.jsonl` + `traces/raw/*.zip`）与 >1 GiB 磁盘占用提示；
> 现行口径见 [ADR-0010](../../adr/0010-playwright-trace-recording.md) 与 [状态目录布局](../../state-layout.md) 第 2.3 节。

日期：2026-12-16（北京时间）

环境：WSL2 调 Windows Chrome 158（专用/临时 profile，后台最小化启动）；本地 Linux Chromium 仅用于额外协议验证。
本次未改动线上 `deploy/web` 状态目录，也未做任何写入控制台的动作；真机 AutoDL 只读一次实例列表刷新。

## 1. 单元测试

命令：`pnpm typecheck` 与 `pnpm test`（worktree `feat/playwright-trace`）。

结果：typecheck 通过；57 个测试文件、763 个用例全部通过。新增覆盖：

- `src/console/trace.spec.ts`（11 例）：当时（默认关闭阶段）关闭时零开销；录制成功落 zip 与 `index.jsonl`；Playwright 选项含
  `screenshots/snapshots/sources`；嵌套范围并入分组；原动作错误原样抛出；启动失败/落盘失败/分组失败写入清单与
  error 日志；同一浏览器并发录制互斥且不阻塞动作。
- `src/console/trace.spec.ts` traced channel：录制中 click/type/goto/waitFor/waitForGone/screenshot 带
  `deploydeck ...` 分组，evaluate 不重复套分组；关闭时返回原通道。
- `src/providers/traced-provider.spec.ts`（2 例）：provider 各方法转发参数/结果不变，各自在 `provider.<method>` 范围里运行。
- `src/config/paths.spec.ts`：当时 `DEPLOYDECK_TRACE` 默认关闭、只接受 `1/0`（2026-12-20 起改为默认开启，`0` 关闭）。

## 2. 真机：Windows Chrome 最小化窗口录制

方式：临时 Windows profile 后台最小化启动 Chrome（CDP 9231），用仓库真实代码
`createPlaywrightChannel` + `createConsoleTracer` + `createTracedConsoleChannel`，在 `tracer.run('provider.listInstances')`
里导航本地拦截页、等待元素、点击按钮（原始 CDP 鼠标事件）、输入文本（原始 CDP 按键/插入）、调 `channel.screenshot()`（最小化走 CDP screencast）、读回 DOM。

结果：

- 动作全部成功：点击后标题变「已点击」、输入值 `minimized-instance`、网络请求返回 `[{"id":"inst-1"}]`。
- 窗口状态 `minimized -> minimized`（动作前后 `Browser.getWindowForTarget` 均为最小化，未被激活）。
- 自有截图成功写出（33,648 字节）；同时 trace.zip 写出（`traces/index.jsonl` 记 `traceStatus=ok`、`actionStatus=succeeded`）。
- trace 内含 `trace.trace`、`trace.network`、4 张 screencast 帧、DOM 快照资源与源码；`playwright trace actions`
  显示 23 个动作，包含 `deploydeck goto`、`deploydeck click #btn`、`deploydeck type #name`、
  `deploydeck screenshot minimized.png`、Evaluate 与网络请求。

## 3. 真机：真实 AutoDL 控制台只读动作录制

方式：e2e 隔离运行方式（主 profile 复制到 Windows 临时目录、独立 CDP 9232、后台最小化、独立状态目录），
`openE2eRuntime(..., { trace: true })` 后执行 `provider.listInstances({ refresh: true })`（只读刷新列表，不点任何写按钮）。
运行结果：`LIST_INSTANCES_OK count=10`，10 台均为已关机；未触发平台写操作。

结果：

- 产出 `logs/traces/trace-20261216074208-e47e-provider-listinstances.zip`（约 1.8 秒，ok）。
- trace 含 10 张以上 screencast 帧、6 个网络请求（含 `POST .../instance` 200）、30 条控制台消息、DOM 快照；
  `playwright trace actions` 显示 18 个动作，包含 `deploydeck goto`、`deploydeck waitFor .el-table`、
  `deploydeck click .refresh-btn`（内部 `Wait for event "response"` 504ms）与 Evaluate。
- 收尾清理：Chrome 已关闭；profile 副本首次删除遇 `lockfile` EACCES，等待后已手工确认删除干净（e2e 既有收尾竞态，不影响录制功能）。

## 4. 查看与回放验证（安全入口，headless only）

> **更正（2026-12-16）**：本节早先记录使用了 Playwright 自带 Trace Viewer 命令行入口并指定端口验证；
> 该入口在 Playwright 1.66 中带端口/主机参数时会调用系统 opener，WSL 下 `open` 包通过 PowerShell `Start`
> 打开 Windows 默认浏览器（主人正在用的 Chrome）Trace Viewer 标签——这就是本次侵入事故的直接原因。
> 相关命令与推荐已从全部文档删除；查看改用只打印 URL 的本地只读服务，自动验证只用 headless。

- `./node_modules/.bin/tsx scripts/serve-trace.ts <trace.zip>`：实测只监听 `127.0.0.1` 并打印 URL，
  服务进程无子进程、不调用 opener、不创建可见窗口。
- 用本地 **headless** Chromium（`chromium.launch({ headless: true, executablePath: ... })`，独立临时 profile）
  打开打印出的 URL：页面标题 `Playwright Trace Viewer`、时间线刻度、`deploydeck goto` / `waitFor .el-table` /
  `click .refresh-btn` 动作与 Before/After 面板正常渲染，页面 0 个 JS 报错；
  本地 `/trace/...` 静态资源与 trace zip 请求均 200（快照 iframe 对 trace 未收录的 autodl 样式表有 404，不影响查看）。
- 无可见窗口证据：验证前后各取一次 Windows 侧 `Get-Process chrome` 的 PID 与 `MainWindowTitle` 快照，
  两次完全一致（主窗口仍为用户原窗口，无新增 Chrome 进程/窗口）；安全服务进程树只有 tsx 的 node 启动壳，
  无浏览器、opener、`powershell.exe`/`explorer.exe`/`xdg-open` 子进程；自动验证全程 headless。
- 防回归：`src/console/trace-viewer.spec.ts` 断言 docs/README/scripts/e2e/src 不再出现自动开窗入口，
  且 `trace-viewer.ts`/`serve-trace.ts` 不含 `child_process`/opener 调用；`pnpm test` 58 文件 768 用例全过。
- `pnpm exec playwright trace open/actions/requests/errors/action/close`：在真实控制台 trace 上验证通过（离线，不启动浏览器）。
- `playwright trace snapshot <action-id> -- screenshot/eval`：本机未安装当前 Playwright 版本要求的
  `chromium_headless_shell-1255`，命令提示需 `playwright install`；因此离线 DOM 快照命令在本机未跑通，
  属可选能力（其代码固定 headless，不弹可见窗口），不影响本地只读 Trace Viewer 回看。

## 5. 未覆盖/边界

- 未在真实控制台上录制写动作（开机/克隆/销毁等），因为部署暂停且写动作有副作用；录制链路与只读动作相同。
- 未测试多标签页同时操作：tracing 录的是浏览器上下文，trace 可能包含同上下文其它标签页的活动。
- 未做自动磁盘清理；trace 含 DOM/截图/网络，按敏感证据处理。

## 6. 最终独立子 agent 评审与修复（2026-12-16）

评审方式：最终交付前用独立子 agent 只读评审提交 `7d056d7` 与 `2659b58`（相对 `c0b995d`）。
初评结论：**需修改**。修复记录：

- 高：打开会话时导航失败或 `ensureLoggedIn()` 失败会泄漏 trace 录制锁 → 在 `channel-factory.ts` 与
  `dependencies.ts` 增加失败收尾，并补 `channel-factory-trace.spec.ts`、`dependencies-session.spec.ts`。
- 中：`status` 证据目录与文档不一致 → `status.ts` 统一落 `status/console/`。
- 中低：结束录制超时后并发 `stop` 与提前释放锁竞态 → 只调用一次首次 `stop`，超时等底层 stop 结束后再释放锁；
  启动录制增加 15 秒超时；补超时与 id 生成失败用例。
- 低：`plan-guard` 注释错位、`trace snapshot` 文档缺少源码证据、防回归扫描盲区、HEAD 响应体 → 已修复并更新文档。
- 追加加固：trace 查看服务校验 `Host` 头（仅允许 `127.0.0.1:<port>`/`localhost:<port>`，防 DNS rebinding）；
  静态资源加 CSP（保留 Trace Viewer 所需 inline/eval/blob，禁止外部脚本与外部连接）；trace/静态文件改为按 Range
  流式读取，不再每次 Range 整文件 `readFile`；补 Host/CSP/HEAD 单测并用本地 headless Chromium 验证页面与 trace 正常打开、无 CSP 报错。
- 修复后 `pnpm typecheck` 通过，`pnpm test` 60 文件 773 用例通过（加固后随提交再跑全量）。
