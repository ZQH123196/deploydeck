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
因此**不需要** `playwright install`。

单元测试也不启动浏览器：它们只测页面判据与端口契约。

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

## 实测结论

最小化窗口里的实测数据见《最小化窗口里的实测结论》。

一句话：帧被节流到每秒 2 帧，没停；点击照常成功，耗时约 1.8 秒；
四个反节流开关没有可测量的作用，保留作零成本保险。

## 抓取日期

2026-12-05。

## 更新方式

1. 先看 `microsoft/playwright-mcp` 新版本的 `package.json`，读出它锁的 Playwright 版本。
2. 两个包一起改，跑 `pnpm install`。
3. 跑 `pnpm typecheck` 与 `pnpm test`。
4. MCP 的内部请求处理表是读取点。若 `readRequestHandlers` 抛错，说明上游改了结构，要先适配。
