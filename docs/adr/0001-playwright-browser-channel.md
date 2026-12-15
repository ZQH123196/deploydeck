# 浏览器通道实现换成 Playwright，接口不变

## Status

accepted

## Context

deploydeck 的控制台通道原先是手写的 CDP 实现：自建 WebSocket 传输、请求 id 配对、超时、重连、
零时长动画注入、自绘几何点击，共 943 行实现与 491 行测试。

它能跑通真机全链路，但只有「算坐标再点」这一种能力：没有快照、没有 locator、没有自动等待。
而且它与 CDP 协议绑死，agent 遇到没覆盖的页面只能自己拼命令。

运行形态固定：Windows Chrome 由 PowerShell 最小化启动，监听 `0.0.0.0`，WSL 侧连接。

## Decision

1. 实现换成 Playwright，`ConsoleChannel` 端口不变，九个方法不变。上层动作模块零改动。
2. `chrome.ts` 保留。它负责启动、端口分配、profile 核对、`Browser.close`，与通道实现无关。
3. 用 `connectOverCDP` 接既有 Chrome，不用 `launch`：Chrome 在 Windows 侧，WSL 侧无法继承管道。
4. 启动参数带四个反节流开关：
   `--disable-background-timer-throttling`、
   `--disable-backgrounding-occluded-windows`、
   `--disable-renderer-backgrounding`、
   `--disable-features=CalculateNativeWinOcclusion`。
5. 点击不走 `locator.click()`，改成自己算几何中心再发 CDP 鼠标事件。
6. 既有的零时长动画注入与自绘几何点击保留。开关管进程调度，注入管页面动画，两者层次不同。
7. 旧通道实现整份删除，回滚靠 git。

## Consequences

- 第 5 条的真机理由与原设想不同。实测见《最小化窗口里的实测结论》：
  帧被节流到每秒 2 帧，没有停；`locator.click()` 照常成功，单次耗时约 1.8 秒。
  所以第 5 条不是「必须」，选它是因为等待上限可预期，而不是因为不这么做就一定失败。
- 第 4 条的四个开关实测没有可测量的作用。保留是因为零成本，且 Playwright 自己默认就带它们。
- 通道不再是零依赖。之前靠 Node 自带 WebSocket，现在多一个运行时依赖，并且
  `playwright` 与 `@playwright/mcp` 的版本必须同步（后者对前者有硬依赖）。
- 单测从「假 CDP 传输」的协议级测试退到「页面判据与端口契约」的纯函数测试。
  真正验证通道行为的是真机测试。
- `chrome.ts` 里仍有两处手写 CDP（`Browser.close`、`SystemInfo.getProcessInfo`）。
  它们是装配层动作，不属于通道，不要因为「已经上 Playwright 了」而删。
- 截图证据在最小化窗口下改走 CDP `Page.startScreencast` 首帧兜底。实测（2026-12-16，Windows 最小化 Chrome）：
  Playwright 默认截图（`Page.captureScreenshot`）10s 超时，`fromSurface:false` 与设备尺寸覆盖也不解决；
  `Page.bringToFront` 会把窗口恢复（`iconic=false`）并抢走前台，因此后台模式禁止调用它。
  窗口状态经 `Browser.getWindowForTarget` 判断为 `minimized` 时直接走 screencast，不等待超时；
  窗口正常时先试 Playwright、仅超时才退回 screencast；所有路径都失败仍抛错，不跳过证据。
