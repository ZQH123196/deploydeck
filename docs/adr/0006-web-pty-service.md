# Web PTY：服务端直连实例交互终端

> 历史记录：阶段 4（ADR-0009）已删除 CLI 与 `/v1/exec`；Web PTY 协议与安全边界仍有效。


状态：提议
日期：2026-12-16

## 背景

1. 交互式 `shell` 目前经 CLI 连接；经 `/v1/exec` 没有 stdin 通道，浏览器也无法直接使用。
2. 迁移方向是服务端统一提供 REST / Web PTY，最终删除 CLI，但本阶段只落 Web PTY，不动 CLI 与 `/v1/exec`。
3. 终端必须复用现有 SSH 凭据读取、实例状态判断与 known-hosts 校验，不能另起 `deploydeck creds` 子进程。

## 决策

1. 服务改用 Fastify，保留既有 6 个 HTTP 入口及 `/v1/exec` 的 NDJSON 帧、1 MiB 请求体上限与错误格式。
2. 新增 `GET /v1/instances/:instanceId/pty` WebSocket 入口；升级前校验 `Origin` 白名单，缺省只允许实际监听端口上的回环 Origin，可用 `DEPLOYDECK_SERVICE_ALLOWED_ORIGINS` 覆盖；缺失或不匹配时返回 HTTP 403 `{"error":{"code":"FORBIDDEN_ORIGIN","message":"..."}}`，不建立升级。服务默认仍绑定 `127.0.0.1`。
3. 服务端 PTY 管理器由现有 `ssh2` 交互式 shell 端口驱动；凭据只在服务进程内经既有控制台上下文、`readSshCredentials` 与 known-hosts 读取，只留内存，不写日志、不进错误、不进页面。控制台页面只在读状态与凭据时短暂占用，读完立即还页。
4. 会话注册表管理并发、空闲与最长存活：默认最多 4 条、空闲 10 分钟、最长 2 小时；可用 `DEPLOYDECK_PTY_MAX_SESSIONS`、`DEPLOYDECK_PTY_IDLE_TIMEOUT_MS`、`DEPLOYDECK_PTY_SESSION_TIMEOUT_MS` 覆盖。socket 关闭、错误、远端退出、超限与服务关闭都会清理远端会话。
5. 协议：
   - 客户端 -> 服务端：`{"type":"input","data":"..."}`（UTF-8 最多 64 KiB）、`{"type":"resize","cols":1..500,"rows":1..300}`；zod 校验，非法消息回 `CONFIG_INVALID` 错误帧。
   - 服务端 -> 客户端：`{"type":"ready","sessionId":"...","cols":80,"rows":24}`、`{"type":"data","data":"..."}`、`{"type":"exit","code":0|null,"transportFailure":null|"..."}`、`{"type":"error","code":"...","message":"...","exitCode":2}`。
   - socket 监听在建连前同步挂上，`ready` 前的 `input`/`resize` 排队并在就绪后按顺序回放。
   - 远端退出码只由会话终态产生并只发一次；socket 关闭不覆盖已经发出的退出码。建连失败保留 `DeploydeckError` 的稳定错误码与退出码。
6. 用 `@fastify/static` 托管最小终端页 `/terminal?instance=<instanceId>`，加载 `@xterm/xterm` 5.5.0 与 `@xterm/addon-fit` UMD/CSS（无打包器）；FitAddon 初次适配 + 防抖 resize 同步远端，键盘输入经 `input` 帧发送，状态栏显示连接状态与远端退出码，关闭页面时清理定时器、监听与 WebSocket。

## 后果

1. 服务新增 WebSocket 长连接与静态资源；HTTP 既有契约与测试保持兼容。
2. `pnpm-workspace.yaml` 显式配置构建脚本策略：允许 `esbuild`，明确忽略 `cpu-features` 与 `ssh2` 的安装脚本（ssh2 用纯 JS 路径，无原生依赖）。
3. 终端会话不持久化到状态目录；服务重启即清理。终端不改计划、执行、账本或实例开关机状态。
4. 真实远端 SSH 验收不在本阶段单测范围内，单测使用注入的假 provider；真机接入后另行验收。

## 被否决的方案

1. 在服务内 spawn `deploydeck creds --json` 取凭据：多一个进程边界，凭据会经过子进程管道与命令行环境。
2. 让 `/v1/exec` 兼做双向 stdin：会破坏现有 NDJSON 单向流契约，也不是标准终端协议。
