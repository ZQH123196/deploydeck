# Playwright MCP 嵌入进程内，工具调用落独立记录

> 历史记录：阶段 4（ADR-0009）已删除 stdio `deploydeck mcp` CLI，当前 MCP 入口为 `/mcp` Streamable HTTP（默认仍关闭）。


## Status

accepted

## Context

命令面是死板的：只做写死的结构化控制台动作。AutoDL 控制台改版时，agent 需要一条灵活的路
去看现场、去点没覆盖的按钮，而不是另写一个脚本。

Playwright MCP 提供这条路的完整能力：快照、locator 生成、录制、坐标操作、网络与存储工具。

但 MCP 若跑成独立进程，它调用的动作不会进 Run 记录。agent 做了什么，事后无从回查。

## Decision

1. 用 `@playwright/mcp` 导出的 `createConnection(config, contextGetter)` 嵌入。
   `contextGetter` 交回本进程已经接好的 `BrowserContext`，因此 MCP 与命令面共享同一个浏览器。
2. 不 fork，不建子模块。`@playwright/mcp` 已导出该入口，无需改上游。
   MCP 的真实源码在 `microsoft/playwright` 的 `packages/playwright-core/src/tools/mcp`；
   仓库 `microsoft/playwright-mcp` 只有打包产物。
3. 记录层包在外层：取内层的工具清单与工具调用处理器，外层先记录再转调。不改上游代码。
   读不到处理器时立即失败，不兜底。
4. `@playwright/mcp` 与 `playwright` 版本锁死，两处一起升。
   事实：`@playwright/mcp@0.0.86` 依赖 `playwright@1.66.0-alpha-2026-11-18`。
5. 能力组原样全开：`config,core,devtools,network,pdf,storage,testing,vision`。
6. 默认关闭，由 `DEPLOYDECK_MCP=1` 打开。关掉时进程不加载任何 MCP 工具定义。
7. 记录落本次动作目录下的 `mcp/calls.jsonl`，不混进 Run 主记录。

## Consequences

- MCP 的工具能对命令正在操作的控制台页面做写操作。命令侧靠页面身份校验自保：页面被换掉即报错，
  不恢复、不继续。
- 读取 MCP 服务内部请求处理表这件事，依赖 MCP SDK 的内部结构。上游改结构时本仓会立刻失败，
  这是有意的：宁可启动即失败，也不要跑出一个「看起来能记、实际不记」的服务。
- MCP 自带 `session.md`。它与我们的 `calls.jsonl` 并存，我们的记录是权威。
- `--allowed-origins` 缺省允许全部。MCP 不做安全边界，它只做便利入口。
