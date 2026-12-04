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
4. 启动参数补反节流开关：
   `--disable-background-timer-throttling`、
   `--disable-backgrounding-occluded-windows`、
   `--disable-renderer-backgrounding`、
   `--disable-features=CalculateNativeWinOcclusion`。
5. 点击不走 `locator.click()`，改成自己算几何中心再发 CDP 鼠标事件。
6. 既有的零时长动画注入与自绘几何点击保留。开关管进程调度，注入管页面动画，两者层次不同。
7. 旧通道实现整份删除，回滚靠 git。

## Consequences

- 第 5 条的代价：放弃了 Playwright 的自动等待，换来在最小化窗口里可用。
  Playwright 的「元素稳定」判据靠连续两帧几何比对，帧由 `requestAnimationFrame` 驱动。
  Chromium 在窗口被遮挡或最小化时按后台标签处理：停止派帧，JS 定时器被降频。
  本项目的窗口全程最小化，所以该判据不会返回。第 4 条的开关是缓解，第 5 条是根治。
- 通道不再是零依赖。之前靠 Node 自带 WebSocket，现在多一个运行时依赖，并且
  `playwright` 与 `@playwright/mcp` 的版本必须同步（后者对前者有硬依赖）。
- 单测从「假 CDP 传输」的协议级测试退到「页面判据与端口契约」的纯函数测试。
  真正验证通道行为的是真机测试。
- `chrome.ts` 里仍有两处手写 CDP（`Browser.close`、`SystemInfo.getProcessInfo`）。
  它们是装配层动作，不属于通道，不要因为「已经上 Playwright 了」而删。
