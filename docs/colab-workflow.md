# Google Colab 工作流手册

> 实测锚点：2026-12-24（Item 139 / Item 140 / Item 145）。覆盖从一次性前置到两重验证停机归零的完整流程。
> API 字段与错误码以 [REST / HTTP API](api.md) 第 7.8 节为准；运行参数见 [操作手册](OPERATIONS.md) 第 4.2 节。

## 1. 定位与红线

Colab 子系统是 `deploydeck` 常驻服务内的独立资源组（`/v1/colab/*`），不接入 AutoDL 的 Plan、Run、克隆、平台定时关机或人民币账本。它只管理 Colab 运行时、只读探活、官方 SSH 隧道、本地下载排队代理与停机归零。

```mermaid
flowchart LR
  A[查询 usage / status] --> B[acquire 分卡任务]
  B --> C{官方 colab sessions 校验}
  C -->|非 allowedGpus| D[两重停机归零 + 随机等待重试]
  D --> B
  C -->|allowedGpus| E[官方 /colab/ssh 隧道 + 本地排队代理]
  E --> F[海外机业务部署]
  F --> G[两次验证 stopRuntime]
  G --> H[usageRatePerHr = 0 且 activeAssignments = 0]
```

红线：

1. **专用 Chrome 隔离**：Colab 使用独立 CDP 端口 `9358`、独立 profile 与代理 `http://127.0.0.1:10808`，与 AutoDL 的 `9222` 完全分开。始终最小化启动，禁止 `--headless=new`、禁止 `--enable-automation`，不抢占前台焦点。
2. **只用官方通道**：唯一远程接口是官方 `google-colab-cli` 的 `usage`、`sessions`、`stop --session <endpoint>`，以及官方 Python 包 `colab_cli` 的 `/colab/ssh` 桥接实现。托管桥接脚本按 endpoint 解析官方 `list_assignments()` 的最新 proxy token 后调用该实现。禁止 `ngrok`、`cloudflared` 等第三方公网隧道，禁止非官方接口、抓包或页面内 token 调用，也禁止调用会触发自动创建运行时的 `colab ssh -s` 分支。
3. **状态落受管目录**：Colab 配置状态落 `<状态目录>/colab/`，SSH ControlMaster socket 落 `<状态目录>/colab/tunnels/<tunnelId>.sock`。禁止落系统 `/tmp/` 或 `/var/tmp/`，遵守 [状态目录布局](state-layout.md)。
4. **不执行业务脚本**：deploydeck 不自动安装依赖、不拉代码、不启动业务服务。本文第 6 节的业务命令由操作者执行。
5. **计费以官方后端为准**：网页文案、`已断开` 或灰色禁用菜单都不能证明已归零。必须用 `colab sessions` 与 `colab usage` 复核。
6. **零云端测试**：开发与自动测试只运行本地回环 mock、fake 浏览器与 CLI 桩，不访问真实 Colab，不消耗 CU。

## 2. 2026-12-24 实测锚点

| 项目 | 实测值 | 使用含义 |
|---|---|---|
| 账号余额变化 | `1032.63 CU` → `984.65 CU`（净耗 `47.98 CU`） | 以 `GET /v1/colab/usage` 的 `balanceCu` 记录前后差额 |
| 目标加速器 | `A100-SXM4-80GB` High-RAM | 费率 `13.10 CU/hr`；`allowedGpus` 写 `A100` |
| 官方 `/colab/ssh` 下行 | 约 `0.5–0.65 MB/s`，3 路并行单流中位 `169 KB/s` | 下载走本地 HTTP FIFO 排队代理，不并发硬打桥接 |
| 高并发现象 | 23 章下载并发直接冲击单条桥接会导致通道假死 | HTTP 下载限并发（默认 `3`），WebSocket 保持全并发透传 |
| 降级风险 | 网页选高阶卡可能静默落到 `L4`/`T4`/`CPU` | 连上后立即用官方 `colab sessions` 对照 `allowedGpus` |

### 2.1 文件传输链路实测（2026-12-24，Item 140）

环境：Colab 最低档 CPU 运行时（`Hardware: CPU`、`Shape: Standard`，费率 `0.08 CU/hr`），余额 `984.65 CU → 984.58 CU`（本次实测消耗约 `0.07 CU`，结束后已两重验证停机归零）。样本为 20 个段音频（奇数 4MiB、偶数 6MiB，合计 100MiB）加 1 个 100MiB 大包，共 200MiB；所有成功项均做 SHA-256 校验。

| 链路 | 实测吞吐 / 耗时 | 完整性 / 结论 |
|---|---|---|
| 本机代理基线 `127.0.0.1:10808` 下行 | Cloudflare 50MiB 三次 `3.63–6.09 MiB/s`（8.21–13.77s） | 仅作海外下行参考 |
| 旧基线：deploydeck `/colab/ssh` 隧道 + 本地 FIFO 排队代理（`maxHttpConcurrency=3`） | 段音频单流 `40.115s = 2.493 MiB/s`；3 并发 `46.352s = 2.157 MiB/s`；大包单流 `29.046s = 3.443 MiB/s` | 20/20 段 + 大包 SHA 全匹配；3 并发无增益（略慢于单流） |
| A1：官方 Runtime Proxy 原生 HTTPS `/files/content/...`（凭据来自官方 assignments，经代理访问） | 段音频单流 `88.948s = 1.124 MiB/s`；3 并发 `26.069s = 3.836 MiB/s`；6 并发 `33.358s = 2.998 MiB/s`；大包单流 `25.257s = 3.959 MiB/s`；大包 6 路 Range 并发 `16.585s = 6.03 MiB/s` | 20/20 段 + 大包 SHA 全匹配；支持 `Accept-Ranges: bytes`、`206 Content-Range`，越界 Range `416`；无凭据 `/files/...` `404` |
| A2：远端 `6006` 端口经官方外部 Runtime Proxy | 不可用：端口前缀 host 与 `/_proxy/6006/...` 外部路径均 `404`（一次 Range 读取 `20.9s` 超时）；页面内 kernel 端口代理调用不可用 | 外部不暴露；远端端口访问继续走官方 `/colab/ssh` 隧道，不使用页面内非官方取 token 手段 |
| B：Google Drive / rclone | 未测吞吐（阻塞） | 官方 CLI 的 `colab drivemount` 只能人工交互完成 OAuth，agent 不可运行；远端无 `/content/drive`、无 rclone，本机无 rclone 配置；需人工授权后再测 |
| D：夸克网盘（只读复用 WebSync + kuake v1.6.0 / goquark v1.2.0） | VM 上传 21 文件 200MiB：累计有效 `845.86s = 0.236 MiB/s`（19 段 94MiB 用 `627s`，其中主上传 `442.5s`、sidecar `69.3s`、list `98.3s`；第 20 段 `43.487s = 0.138 MiB/s`；大包 `175.373s = 0.570 MiB/s`）。本机直连（显式移除代理）下载：`123.902s = 1.614 MiB/s`；大包 `8.403s = 11.901 MiB/s`；小段单文件约 `5.1–6.5s` | 上传 21/21、下载 21/21 `sha256` 全验证通过；上传显著慢于 WebSync README 声称的 4.8MB/s，且小文件每次 sidecar/list 固定开销很高；下载明显快于上传但每文件仍有约 5s WebSync/list/goquark 开销 |

- A1 路径必须以 `/files/content/` 开头（例如 `/files/content/bench/<name>`）；`/files/bench/...` 为 `404`，`/api/contents/content/...` 返回 JSON 元数据而非原文件流。
- 大包用 Range 分片并发能明显提高 A1 吞吐；段音频因每个请求约 `2.6s` 的冷启动/代理开销，单流只有 `1.1 MiB/s`，3 并发提升到 `3.8 MiB/s`。
- **冻结锚点（2026-12-24，Item 145）**：deploydeck 已将 A1 原生 `/files/` 下载通道内置为受管 REST 接口 `GET/HEAD /v1/colab/files`，并为 `/v1/colab/tunnels` 增加声明式 `directFilesRoutes` 透明分流；`trans_app` 业务代码无需改动即可让 `/download/<task_id>.opus` 走 A1。下游集成以第 5.3、5.4 节与 [REST / HTTP API](api.md) 第 7.8 节为准。
- 夸克上传首轮因本机采集超时在 19 个文件处中断，使用同一前缀断点续传补齐剩余 2 个；远端 WebSync 日志命令均 `rc=0`，最终 21/21 字节与 SHA-256 校验通过。
- 夸克复测只读引用 `apps/supportProject/webSync` 的 `src` 与临时配置，不修改 WebSync 仓库；kuake 放在临时工具目录。

### 2.2 新版 Colab 页面 UI 锚点与驱动适配（2026-12）

新版 Colab 页面大量使用 Material Web Components 与开放 shadow root，普通 `document.querySelector` 找不到交互元素；`deploydeck` 的页面脚本已改为穿透开放 shadow root 的深查询，并适配以下锚点：

- 运行时菜单：工具栏 `#runtime-menu-button` → 菜单项 `[command="change-runtime-type"]`；对话框加速器为 `input.mdc-radio__native-control[type=radio][name=accelerator]`（兼容通用 `input[type=radio][name=accelerator]`），标签读取 `aria-label` 或 `mwc-formfield[label]`；保存按钮为 `md-filled-button[value="ok"]`。
- 高 RAM 开关：`input[type=checkbox][role="switch"][aria-label*="RAM"]`（兼容旧 `name="highRam"` 复选框）；设置后等待 `:checked` / `:not(:checked)`，保存后等待对话框按钮消失。
- 连接按钮与状态：`#connect`（位于 `colab-connect-button` shadow root 内）及 `#connect-icon.icon-okay`；已连接状态读取 `colab-connect-button` 的 `tooltiptext`（`已连接` / `Connected`）或可用断开项。
- 首页与登录：首页新建入口 `a[href*="notebook#create=true"]`；加载中的页面按 200ms 轮询探测，遇到明确登录页/账号页快速失败，不弹窗、不自动登录。
- GPU 名称归一：兼容 `GPU,A100`、`A100 GPU`、`TPU,V6E1`、`v6e-1 TPU`，空值与 `NONE` 归一为 `CPU`。

CPU 运行时 acquire 示例（最低档，不需要高 RAM）：

```bash
curl -sS -X POST http://127.0.0.1:8787/v1/colab/runtime/acquire \
  -H 'content-type: application/json' \
  -d '{
    "preferredGpus": ["CPU"],
    "allowedGpus": ["CPU"],
    "highRam": false
  }'
```

## 3. 一次性前置

1. **确认本机代理可用**：默认 `http://127.0.0.1:10808`。可用 `DEPLOYDECK_COLAB_PROXY_URL` 覆盖，只接受 `http:` 或 `https:` URL。AutoDL 与 Colab 的代理配置互不覆盖。
2. **安装并登录官方 `google-colab-cli`**：默认优先 `/home/zqh/.local/bin/colab`，否则用 PATH 中的 `colab`；可用 `DEPLOYDECK_COLAB_CLI_BIN` 显式指定。首次使用按官方流程完成 OAuth 登录，然后只读验证：

```bash
colab usage
colab sessions
```

   两条命令必须成功并返回官方格式输出。未完成 OAuth、CLI 缺失、超时或非零退出会返回 503 `COLAB_CLI_UNAVAILABLE` 或 503 `COLAB_LOGIN_REQUIRED`。

3. **确认 9358 专用 Chrome 已登录**：

```bash
curl -sS http://127.0.0.1:8787/v1/colab/status
```

   - 若 `cdpReachable: false`，响应里的 `loginCommand` 是干净的一次性登录命令（含 `--remote-debugging-port=9358`、`--proxy-server=http://127.0.0.1:10808`、独立 `--user-data-dir`，以最小化窗口启动）。在 Windows PowerShell 或等价环境执行它，在打开的窗口里**人工完成** Google 登录。
   - 不要把登录窗口改成无头或自动化模式，也不要复用 AutoDL 的 `9222` profile。
   - 登录后再次查询 `GET /v1/colab/status`，确认 `cdpReachable: true` 且 `signedIn: true`、`loginRequired: false`。服务不会自动弹出可见窗口。

4. **确认环境变量**：Colab 变量与默认值见 [操作手册 4.2](OPERATIONS.md#42-环境变量)。Startup 阶段非法值直接抛 `ConfigError`，不会静默回退。WSL 下默认 Colab profile 为独立 Windows 目录 `C:\Users\ZQH12\AppData\Local\colab-web\chrome-profile`，与 AutoDL 的 `deploydeck` profile 分开。

## 4. REST 分卡与防降级

### 4.1 只读查询

```bash
curl -sS http://127.0.0.1:8787/v1/colab/usage
curl -sS http://127.0.0.1:8787/v1/colab/status
```

- `usage` 走纯官方 CLI，不读取也不启动页面；返回 `balanceCu`、`usageRatePerHr`、`activeAssignments`。
- `status` 只对 `127.0.0.1:9358` 做短超时连通探测；不可达时不启动浏览器并返回 `loginCommand`。可达时才打开页面判断登录态，检查后关闭驱动。

### 4.2 申请运行时（异步 job）

```bash
curl -sS -X POST http://127.0.0.1:8787/v1/colab/runtime/acquire \
  -H 'content-type: application/json' \
  -d '{
    "preferredGpus": ["A100"],
    "allowedGpus": ["A100"],
    "highRam": true,
    "maxAttempts": 6,
    "retryDelayRangeSec": [180, 300]
  }'
```

- 成功返回 HTTP `202` 与 `Location: /v1/colab/runtime/jobs/<jobId>`；作业在后台执行，立即轮询：

```bash
curl -sS http://127.0.0.1:8787/v1/colab/runtime/jobs/<jobId>
curl -sS -X POST http://127.0.0.1:8787/v1/colab/runtime/jobs/<jobId>/cancel
```

- 参数：`preferredGpus` 与 `allowedGpus` 均为非空字符串数组；`highRam` 缺省 `true`；`maxAttempts` 缺省 `6`、合法范围 `1..12`；`retryDelayRangeSec` 缺省 `[180, 300]`，最小值不得大于最大值。
- 单飞互斥：同一时刻只允许一个分卡作业，重复发起返回 409 `COLAB_ACQUIRE_CONFLICT`。先查询或取消当前 job。
- 未登录快速失败：状态 503 `COLAB_LOGIN_REQUIRED`，不重试、不弹窗。
- 连接判定同时看页面与官方 `colab sessions`，以后端活跃 assignment 为权威：页面必须 `pageConnected: true`，且 `sessions` 中要出现本次获取前不存在的 endpoint。获取前先读取 `colab sessions` 快照 `existingEndpoints` 作为 baseline，旧会话不算连接成功。
- 连上后立即比对 `Hardware` 与 `allowedGpus`（大小写不敏感，`NONE` 归一为 `CPU`）。
- **静默降级处理**：若后端实际分配不在 `allowedGpus`（如 `L4`、`T4`、`CPU`），立即执行第 7 节停机归零，再在 `retryDelayRangeSec` 区间随机等待后重试；不连续刷新页面。
- 次数用尽仍无白名单硬件时，终态 `failed`，错误码 `COLAB_ACQUIRE_EXHAUSTED`（HTTP 409）。
- 取消会立即中止随机等待、连接轮询与当前驱动：`waitConnected` 接收任务的 `AbortSignal`，取消后不再发起后续 `colab sessions` 轮询，并立即关闭驱动；同一时刻只收敛为一个终态。`close` 同样中止活跃任务、强制关闭驱动并等待任务收敛。
- 错误码只返回稳定的 Deploydeck 错误码。未分类系统错误在作业终态映射为 `UNEXPECTED`，隧道失败映射为 `COLAB_TUNNEL_ERROR`；`ECONNREFUSED`、`ENOENT` 等系统码不进入响应错误码。
- 作业状态：`pending` → `running` ↔ `waiting` → `succeeded` / `failed` / `cancelled`；`nextRetryAt` 是等待结束后的预计重试时刻。

## 5. 官方 `/colab/ssh` 隧道与本地下载排队代理

### 5.1 只读探活

取得 job 的 `session`（官方 endpoint）后先探活：

```bash
curl -sS -X POST http://127.0.0.1:8787/v1/colab/probe \
  -H 'content-type: application/json' \
  -d '{"session":"<endpoint>"}'
```

返回 `{ "session", "reachable": true, "gpuModel", "vramMiB", "contentFreeBytes", "durationMs" }`。通过官方 `/colab/ssh` 只读执行 `nvidia-smi` 与 `df -B1 /content`，不写远端。没有 GPU 时 `gpuModel` 为 `null` 仍可看到磁盘剩余量；SSH、超时或解析失败返回 503 `COLAB_TUNNEL_ERROR`。

### 5.2 建立隧道与下载排队代理

```bash
curl -sS -X POST http://127.0.0.1:8787/v1/colab/tunnels \
  -H 'content-type: application/json' \
  -d '{
    "session": "<endpoint>",
    "forwards": [
      { "remotePort": 6006, "localPort": 26006, "queueHttp": true },
      { "remotePort": 6008, "localPort": 26008 }
    ],
    "maxHttpConcurrency": 3
  }'
```

- 返回 HTTP `201`、`Location: /v1/colab/tunnels/<tunnelId>`；`GET /v1/colab/tunnels` 查看统计，`POST /v1/colab/tunnels/<tunnelId>/stop` 关闭（未知 tunnelId 404 `COLAB_TUNNEL_NOT_FOUND`）。
- 所有端口只监听 `127.0.0.1`。ControlMaster socket 落 `<状态目录>/colab/tunnels/<tunnelId>.sock`，并带 `ServerAliveInterval=30`、`ServerAliveCountMax=3`。服务退出时全部隧道、代理与进程自动清理。
- 桥接脚本随构建产物发布在 `dist/colab/scripts/colab-ssh-bridge.mjs`，源码树同路径也可直接运行。脚本把 `--session` 的值当作官方 endpoint：读取本机官方 `colab_cli` 的 `state.client.list_assignments()`，按 endpoint 取最新 assignment 的 `runtime_proxy_info` token 与 URL，构造会话后调用官方 `ssh._run_proxy_bridge`。脚本注入 `http_proxy`/`https_proxy`/`no_proxy`，透传标准输入输出与终止信号。
- 找不到 endpoint 时桥接脚本立即失败（退出码 1），不会调用 `colab ssh -s` 的自动创建分支，也不会创建新运行时或启动第三方公网隧道。`--cli` 用于定位官方 CLI 可执行文件并解析其 Python 解释器。
- `queueHttp: true` 的转发（例如 `6006 -> 26006`）在前面挂本地 FIFO 排队代理：普通 HTTP 请求按先进先出限并发（`maxHttpConcurrency` 默认 `3`，合法范围 `1..16`），向下游显式设 `Connection: close`；WebSocket 升级请求直接透传原始 TCP 流，不进入 HTTP 队列，因此 TTS 提交可保持 GPU 满并发，而音频下载被限流，不会压死单条 `/colab/ssh` 桥接。
- 本次 CPU 实测旧隧道单流约 `2.5–3.4 MiB/s`，`maxHttpConcurrency=3` 的 3 并发并未提升吞吐（略慢于单流）；排队代理保留用于高并发下避免压死单条桥接，不作为提速承诺。
- 官方 `colab ssh` 同时只允许一条活跃连接：部署隧道打开时会占用该连接，此时直接交互式 SSH 可能遇到官方 `HTTP 429`；需要交互式 SSH 时先停隧道再连。
- `queueHttp` 省略或为 `false` 的转发（例如 `26008`）是纯回环直连，适配 FA 等不需要下载排队的端口。视图的 `stats` 返回 `activeWs`、`activeHttp`、`queued`、`totalHttp`、`totalDownload`；排队代理的内部监听端口通过 `internalPort` 暴露。

### 5.3 A1 原生 `/files/` 下载通道（Item 145 冻结锚点）

deploydeck 内置官方 Runtime Proxy 凭据解析与 A1 原生 HTTPS 流式客户端：

- 凭据按 `session`（官方 endpoint）复用本机官方 `colab_cli` 的 `list_assignments()`，取最新 `runtime_proxy_info.url` 与 `token`，只在内存短时缓存，不落盘、不进日志、不进错误消息。解析子进程强制注入配置的 `colab.proxyUrl`（`http_proxy`/`https_proxy`/`HTTP_PROXY`/`HTTPS_PROXY`/`no_proxy`/`NO_PROXY`）。绝不调用会触发建机的 `colab ssh -s` 分支。
- 请求经 `colab.proxyUrl`（默认 `http://127.0.0.1:10808`）以 HTTP CONNECT 隧道发出原生 HTTPS `GET`/`HEAD`，目标是 `{runtimeUrl}/files/content/...`，附带 `X-Colab-Runtime-Proxy-Token` 与 `X-Colab-Client-Agent: colab-cli`。
- 纯流式转发，不整文件缓冲；透传 `Range`/`If-Range`/`If-None-Match`、状态码 `200`/`206`/`304`/`416` 与 `Content-Type`/`Content-Length`/`Content-Range`/`Accept-Ranges`/`ETag`/`Last-Modified`。上游 `401`/`403` 或缓存凭据首次 `404` 时强制刷新凭据并重试 1 次；无活跃会话返回 404 `COLAB_SESSION_NOT_FOUND`，文件不存在返回 404 `COLAB_FILE_NOT_FOUND`。
- 仅允许 `/content` 下的规范文件路径；`..`、`.` 段、反斜杠、控制字符、`%2e`/`%2f`/`%5c` 等编码穿越一律 400 `INVALID_INPUT`。默认并发 `3`（FIFO，范围 `1..16`），客户端断开或服务退出时中止上游流/等待响应头的请求并释放槽位。

受管 REST 下载示例：

```bash
# 完整下载（原生流，不经 /colab/ssh 隧道）
curl -sS -D - -o task_1.opus \
  'http://127.0.0.1:8787/v1/colab/files?session=<endpoint>&path=/content/asyncProxyServer/artifacts/task_1.opus'

# HEAD 查看长度与 Range 能力
curl -sS -I 'http://127.0.0.1:8787/v1/colab/files?session=<endpoint>&path=/content/asyncProxyServer/artifacts/task_1.opus'

# Range 分片（206 Content-Range；越界返回 416）
curl -sS -H 'Range: bytes=0-1048575' -o part.bin \
  'http://127.0.0.1:8787/v1/colab/files?session=<endpoint>&path=/content/asyncProxyServer/artifacts/bundle.bin'
```

### 5.4 `directFilesRoutes` 透明分流：零改 `trans_app` 走 A1（Item 145 冻结锚点）

在隧道转发的 `forwards[]` 上声明 `directFilesRoutes`，即可让指定 URL 前缀的 `GET`/`HEAD` 自动走 A1 原生 `/files/`，其余请求 100% 保持原样走官方 `/colab/ssh` 隧道：

```bash
curl -sS -X POST http://127.0.0.1:8787/v1/colab/tunnels \
  -H 'content-type: application/json' \
  -d '{
    "session": "<endpoint>",
    "forwards": [
      {
        "remotePort": 6006,
        "localPort": 26006,
        "queueHttp": true,
        "directFilesRoutes": [
          {
            "urlPrefix": "/download/",
            "remoteBaseDir": "/content/asyncProxyServer/artifacts",
            "maxConcurrency": 3
          }
        ]
      }
    ]
  }'
```

行为契约：

1. 仅拦截 `GET` / `HEAD` 且路径以 `urlPrefix` 开头的请求；去掉查询串后提取相对路径，经严格防穿越与防编码逃逸校验（拒绝 `..`、`.` 段、反斜杠、控制字符、`%2e`/`%2f`/`%5c` 与二次编码），拼出 `remoteBaseDir + 相对路径` 后直接经 A1 原生 `/files/` 流式拉回，完全绕开 `/colab/ssh` 隧道。非法相对路径返回 400 `INVALID_INPUT`，绝不回落到隧道。
2. `POST` 提交（如 `/v1/tts`）、`DELETE` 清理、未命中前缀的 `GET` 轮询（如 `/health`）、WebSocket 升级连接全部保持原样走 `/colab/ssh` 隧道，不改变业务语义。
3. 配置 `directFilesRoutes` 时，即使 `queueHttp` 未显式设 `true`，该转发也会挂载本地代理承接分流与回环转发；`queueHttp` 视图字段返回 `true`，`internalPort` 为内部回环端口。
4. 不硬编码 `trans_app` 脚本或固定业务路径：实际生产只需把 `urlPrefix` 配成业务下载前缀（例如 `/download/`），把 `remoteBaseDir` 配成产物落盘目录（例如 `/content/asyncProxyServer/artifacts`），`trans_app` 的「边生成边下」`/download/<task_id>.opus` 无需任何代码改动即可自动走 A1。
5. `GET /v1/colab/tunnels` 的 `stats` 新增 A1 分流统计：`directFilesActive`、`directFilesQueued`、`directFilesTotal`、`directFilesBytes`、`directFilesErrors`；停隧道或服务退出时中止执行中的 A1 请求并回收并发与统计状态。

统计核对示例：

```bash
curl -sS http://127.0.0.1:8787/v1/colab/tunnels
# 对 forwards[].stats 观察 directFilesTotal/directFilesBytes/directFilesErrors 增长，
# 同时 totalHttp/totalDownload 仅统计仍走 /colab/ssh 隧道的 HTTP 请求。
```

需要交互式 SSH 时，使用同一个托管桥接脚本：

```bash
ssh -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
  -o "ProxyCommand=node <deploydeck>/dist/colab/scripts/colab-ssh-bridge.mjs --session <endpoint> --cli /home/zqh/.local/bin/colab --proxy http://127.0.0.1:10808" \
  root@colab-runtime
```

## 6. 海外机业务部署清单

1. **先探活再操作**：确认 `probe` 显示目标 GPU 与 `/content` 剩余空间；所有业务文件、模型和下载产物放 `/content`，不落系统 `/tmp`。业务部署由操作者执行，deploydeck 不代跑。
2. **强制官方源**：在 Colab 机的 shell 中设置官方 HuggingFace 与 PyPI 源，避免默认国内镜像拖慢下载：

```bash
export HF_ENDPOINT=https://huggingface.co
export PIP_INDEX_URL=https://pypi.org/simple
export UV_DEFAULT_INDEX=https://pypi.org/simple
```

   确认安装日志确实访问官方源；模型、依赖和权重只从官方源拉取。

3. **同机内网拉取**：业务服务同机互访使用 Colab 机内的 `172.28.0.12` 与 `127.0.0.1.nip.io` 对齐关系（`/etc/hosts` 中 `172.28.0.12 127.0.0.1.nip.io`），服务健康检查与本机下载走该内网地址/域名，不绕公网，也不把临时端口暴露到非回环地址。
4. **生产纪律**：严禁冒烟测试、单章试跑或小批验证。服务健康检查返回 `200` 后直接执行正式全量批量生产；多语种一次传入完整 `targetLangList` 全并发执行，严禁人为按语种串行。下载并发通过隧道排队代理限制，不降低 TTS 的 GPU 并发。
5. **隔离临时 `server-run` 配置并复原**：修改业务仓库的临时 `server-run` 配置前，先备份原文件并记录目标配置；使用独立临时副本运行，不把临时配置提交进仓库。全量生产结束后停止临时进程，逐项恢复原 `server-run` 配置并核对 `git diff` 无残留；临时文件只留在 `/content` 并记录路径。
6. **记录用量**：开始前调用 `GET /v1/colab/usage` 记下 `balanceCu`，结束后再读一次；差额应与 `usageRatePerHr` 及运行时长相符。

## 7. 两重验证停机归零

业务结束后必须执行：

```bash
curl -sS -X POST http://127.0.0.1:8787/v1/colab/runtime/stop
```

服务按顺序执行：

1. 停止全部 Colab 隧道、本地排队代理与转发进程。
2. 先探测 `127.0.0.1:9358` CDP（2 秒超时）。不可达时不创建也不启动 Chrome，`webDisconnect` 为 `{ attempted: false, disconnected: false, reason: "cdp_unreachable" }`。可达时打开页面点击「断开并删除运行时」；网页菜单 `aria-disabled=true`、菜单缺失、确认框未出现（`confirm_unavailable`）或断开失败时记录对应 `reason`（如 `menu_disabled`、`menu_unavailable`）并继续下一步，不把网页状态当结论。
3. 查官方 `colab sessions` 与 `colab usage`。只要仍有活跃 assignment，立即对每个会话补发 `colab stop --session <endpoint>`；验证轮询的每一轮发现仍有活跃会话时都会重试 `stop`，单次失败不终止流程。
4. 再次轮询官方状态，直到 `sessions` 为空、`usageRatePerHr === 0` 且 `activeAssignments === 0`。响应 `verified: true`，并带 `webDisconnect`、`fallbackStoppedEndpoints`（成功调用过 `stop` 的 endpoint 去重列表）、`usage` 与 `verifiedAt`。
5. 超期仍非零则返回 HTTP 409 `COLAB_TEARDOWN_ESCALATED`。这表示计费风险未解除，必须人工登录 Colab 页面并用官方 `colab sessions`/`colab stop --session <endpoint>` 复核，不能当作普通失败忽略。

收尾核对：

```bash
curl -sS http://127.0.0.1:8787/v1/colab/usage
curl -sS http://127.0.0.1:8787/v1/colab/tunnels
```

确认 `usageRatePerHr: 0`、`activeAssignments: 0`，并且没有 `state: "open"` 的隧道。

## 8. 常见坑排查

| 现象 | 处理 |
|---|---|
| 503 `COLAB_LOGIN_REQUIRED` | 调 `GET /v1/colab/status`，用返回的 `loginCommand` 在 9358 独立 profile 人工登录，然后重查 status |
| 503 `COLAB_CLI_UNAVAILABLE` | 检查官方 `google-colab-cli` 安装、OAuth、代理可达与 `DEPLOYDECK_COLAB_CLI_TIMEOUT_MS`；先单独跑 `colab usage` |
| 409 `COLAB_ACQUIRE_CONFLICT` | 已有一个分卡作业在跑；先 `GET /v1/colab/runtime/jobs/<jobId>` 或 `POST .../cancel`，不要并发发起 |
| 409 `COLAB_ACQUIRE_EXHAUSTED` | 账户权益或 `preferredGpus` 与页面可选项不匹配；检查 `allowedGpus` 是否错误地允许/禁止了实际硬件，避免无上限重试 |
| 409 `COLAB_TEARDOWN_ESCALATED` | 后端仍有活跃分配或费率非零；人工在 Colab 页面核对，并用官方 CLI 按 endpoint 逐个 `colab stop --session`，确认 sessions 为空与费率为 0 |
| 503 `COLAB_TUNNEL_ERROR` | 先 `POST /v1/colab/probe` 验证 endpoint；检查官方 CLI OAuth、代理、9358 会话；确认 `dist/colab/scripts/colab-ssh-bridge.mjs` 已随构建生成 |
| 网页显示已断开但仍计费 | 以官方 `colab sessions`/`colab usage` 为权威；直接调用 `POST /v1/colab/runtime/stop` 执行两重验证 |
| 新 UI 找不到运行时/连接/保存按钮 | 确认页面脚本已走开放 shadow DOM 深查询；按第 2.2 节锚点核对；先刷新页面到新 UI 再执行 acquire |
| A2 远端 6006 通过官方外部 Runtime Proxy 404 | 官方外部代理不暴露 `/_proxy/6006`；改用官方 `/colab/ssh` 隧道（第 5 节） |
| Colab 上夸克上传很慢 | 先看是否大量小文件：每个文件 sidecar + list 固定耗时高；上传大包或合并后再传；下载端优先本机直连，不走代理 |
| Drive/rclone 无法测量或挂载 | 需主人在 Colab 页面或本机完成一次性人工 OAuth；agent 不运行交互式 `colab drivemount` |
| HTTP 下载卡死或桥接假死 | 确认下载端口使用 `queueHttp: true` 的本地排队代理且未超过 `maxHttpConcurrency`；保持 WS 升级直连；不要靠降低 TTS GPU 并发来省事 |
| 下载仍走旧隧道或 A1 统计为 0 | 核对 `directFilesRoutes[].urlPrefix` 与实际下载前缀是否精确匹配（必须以 `/` 开头）；确认 `GET`/`HEAD` 请求方法；`POST`/`DELETE`/WS 按设计仍走隧道 |
| 400 `INVALID_INPUT` | 检查 `path` 是否为 `/content` 下的规范文件路径、下载相对路径是否含 `..`、反斜杠、控制字符或 `%2e`/`%2f`/`%5c` 等编码穿越 |
| 404 `COLAB_SESSION_NOT_FOUND` | 官方 `colab sessions` 中没有该 endpoint 的活跃 assignment；先 acquire 或核对 session 参数 |
| 404 `COLAB_FILE_NOT_FOUND` | 确认远端文件位于 `/content` 下且路径与 `remoteBaseDir` 拼接结果一致 |
| 502 `COLAB_FILES_PROXY_ERROR` | 检查本机代理 `colab.proxyUrl`、官方 OAuth 与 `colab sessions`；服务会自动刷新凭据重试一次，仍失败时查看脱敏日志（日志不含 token） |
| 隧道或状态落进 `/tmp` | 非法配置会在启动/创建时抛 `ConfigError`；恢复 `DEPLOYDECK_STATE_DIR` 到受管目录后重启服务 |
| 响应错误码看不到系统码 | 设计如此：作业未分类错误为 `UNEXPECTED`，隧道错误为 `COLAB_TUNNEL_ERROR`；排查请读 `error.message` 与服务日志 |
| 登录态丢失或每次弹资料错误 | WSL 下 Colab profile 必须在 Windows 本地磁盘；不要指向 `\\wsl.localhost`，也不要与 AutoDL profile 混用 |

## 9. 交付验收清单

- `pnpm typecheck && pnpm test && pnpm build` 全绿；`dist/colab/scripts/colab-ssh-bridge.mjs` 存在。
- 自动测试零云端、零 CU、零真实弹窗；仅本地回环 mock 与 fake 组件。
- 启动服务后 `/v1/health`、AutoDL 路由与 `/v1/colab/*` 同时可用；退出服务时自动关闭 Colab 隧道与代理。
- A1 下载通道可用：`GET/HEAD /v1/colab/files` 支持 `200`/`206`/`304`/`416` 与 Range；`directFilesRoutes` 命中走 A1、其余请求走 `/colab/ssh`，`stats` 的 `directFiles*` 字段准确。
- 生产使用前确认 `GET /v1/colab/status` 为 `cdpReachable: true`、`signedIn: true`；结束时确认 `GET /v1/colab/usage` 的 `usageRatePerHr: 0`、`activeAssignments: 0`。
