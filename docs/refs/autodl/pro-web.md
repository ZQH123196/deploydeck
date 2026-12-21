# AutoDL 控制台网页自动化事实（私有镜像与容器实例Pro，2026-12-18）

本文件记录通过浏览器真实点击/表单/DOM 读取核对到的页面事实。deploydeck 当前对私有镜像与容器实例Pro 的实现**只使用控制台网页交互**：
不调用非官方/内部接口（控制台内部 JSON API、页面内 localStorage token fetch）。控制台改版导致 DOM 不匹配时，动作必须报错停止，不猜、不换非官方接口兜底。

> **2026-12-21 主人澄清**：禁止的是非官方/内部接口；主人明确给出的官方 **Instance Pro API**（https://www.autodl.com/docs/instance_pro_api/）**允许使用**，2026-12-21 已用该官方 API 执行 Pro 实例关机与释放。本文页面的 DOM/点击事实仍是当前网页自动化实现依据。

## 1. 统一约束

- 除主人明确给出的官方 Instance Pro API 外，禁止直接调用 AutoDL 的任何非官方/内部 HTTP 接口（含只读查询）。页面自身由 UI 点击触发的数据加载属于控制台页面行为。
- 生命周期动作必须是真实页面交互：点击按钮/菜单、选择单选、填写表单、点击确认弹窗，并按 DOM 状态等待和校验。
- SSH 只用于实例启动后的实例内只读验证或拉取 GitHub 项目；不用于生命周期控制。

## 2. 私有镜像页面（`https://www.autodl.com/console/image`）

- 表格列（0 基）：`镜像UUID | 镜像名称 | 大小 | 状态 | 共享信息 | 来源 | 缓存地区 | 原基础镜像信息 | 创建时间 | 操作`。
- 状态原文：已验证 `就绪` 表示完成；保存中/失败按中文关键词归一（`保存中/创建中/处理中` -> saving；`失败/错误/异常` -> failed）。
- 页面只展示当前页可见表格；翻页用分页按钮 `.btn-next`。
- 保存镜像：`/console/instance/list` 或 `/console/instance/pro/list` 目标行「更多」→「保存镜像」对话框（标题「保存镜像」），填写 `镜像名称`（placeholder「请输入镜像名称」）后点击「确定」。保存前实例必须已关机，名称最多 32 字符且不重复。对话框原文提示：镜像完整保存系统盘，数据盘不进入镜像。

## 3. 容器实例Pro 列表页（`https://www.autodl.com/console/instance/pro/list`）

- 列结构、状态/磁盘/付费/释放时间/操作列与标准容器实例列表一致，DOM 解析复用 `instance-list.ts`。
- 目标行操作：`开机`、`关机`、`更多`下拉（含 `无卡模式开机`、`保存镜像` 等）；开机/关机/无卡开机都有 Element Plus 二次确认框，需点击「确定」。
- 新实例创建后按「点击前不存在的实例 ID」识别；列表第 0 列显示「设置名称」按钮，点击后行内输入框失焦提交改名。
- 创建后**必须等默认有卡启动完全进入 running 并完成 SSH/系统盘/依赖验证后再正常关机**；严禁创建后几秒就关机。

## 4. 容器实例Pro 创建页（`https://www.autodl.com/create/pro`）

入口：从 Pro 列表页点击「租用新实例」按钮进入（同标签页跳转 `/create/pro`）。

- 表单结构（2026-12-18 实测）：
  - 计费方式：`按量计费 / 包日 / 包周 / 包月`（radio-button，`payg` 为按量）。
  - 选择地区：`北京B区 (beijingDC2) / 西北B区 (westDC3)`；Pro 创建强制选择「西北B区」。
  - GPU型号：`label.el-radio.deploy-gpu-select`，文字形如 `4080(S)-32G (81/364)`（括号内为空闲/总数），input value 如 `vGPU-32GB`、`RTX 5090`、`vGPU-48GB-350W`。空闲为 0 的型号不可选。
  - 规格：`.deploy-machine-type-item` 行；列含单选、规格名（通用型/性能型）、vCPU、内存、`.current-price` 当前价与 `.origin-price` 原价（￥X/时）。点击型号后规格与价格异步刷新。
  - GPU驱动：`.el-select`，当前值形如 `12.0`；下拉选项如 `13.2/13.0/12.8/.../12.0/...`。页面「支持CUDA 大于等于」。
  - GPU数量：1–8，默认 1；Pro 创建选 1。
  - 系统盘：基础容量 30 GB；勾选 `.disk-info label.el-checkbox`「扩容」后出现输入框 `input[placeholder="最大可扩容 500 GB"]`（`el-input-number`，min 0 / max 500），填写的是**超出 30GB 基础容量的扩容 GB 数**（总容量 = 30 + 输入值）。创建默认不勾选扩容。2026-12-19 实测计费：基础 30GB ￥0.10/日；扩容单价 ￥0.012/日/GB（同会员折扣）；输入 70（总 100GB）页面「日常费用」￥0.89/日，输入 20（总 50GB）￥0.32/日；每日 23:59:59 扣费，系统盘费用无论是否开机只要实例存在即计费，释放实例才结束；扩容后不能缩容。`POST /v1/pro/instances` 的 `systemDiskSizeGb` 为总容量（30–530），创建流程点击扩容、写入 `size-30`、失焦并回读数值后提交。
  - 镜像：`基础镜像 / 社区镜像 / 我的镜像`；点「我的镜像」后出现 `.el-select.custom-image`（placeholder「请选择镜像名称」），下拉 `.el-select-dropdown.my-image-select` 列可见私有镜像（名称 + 缓存地区提示）。页面只列可用于创建页的镜像。
  - 底部按钮：`取消`、`创建并开机`（没有仅创建/无卡选项）。
  - 「配置费用」读取 `.pay-mode` 对应容器 `.num`；余额读取 `.coupon`。
- 创建流程：选西北B区 → 逐个点击所有空闲>0 的型号读取当前配置费用，选择最低价型号/规格（当前常见最便宜为 `4080(S)-32G ￥1.68/时`，实际以下单页当时展示价为准）→ 确认 CUDA/数量/系统盘（按需勾选扩容并填写 `总容量-30` GB）→ 我的镜像下拉选择目标镜像 → 点击「创建并开机」→ 转回 Pro 列表页按新实例 ID 确认出现并核对地区文字 `西北B区`。
- 磁盘布局（2026-12-19 实测）：Pro 无独立 50GB 数据盘。`/root/autodl-tmp` 存在但落在系统盘 overlay（与 `/` 同设备），里面仅有 `.autodl` 目录；`/root/autodl-fs` 是符号链接 `-> ../../autodl-fs/data`，`/root/autodl-fs/models` 实际为 `/autodl-fs/data/models`，挂载为 `AutoFS`（200GB，默认已有模型占 35GB）。

## 5. 2026-12-18 更正记录

此前（05:0x–07:15）出现的「Pro 无卡是平台问题」结论已撤回：当时所谓「网页操作」实际混用了 deploydeck REST、手工 curl、以及页面内 localStorage token 的 fetch 调用 AutoDL 控制台内部接口。主人随后在 AutoDL 控制台网页用同一私有镜像手动验证 Pro 有卡/无卡均正常，确认问题来自运维操作方式。

现在 deploydeck 已删除全部非官方 AutoDL 内部接口调用路径（`src/console/console-api.ts` 删除；`images.ts`/`pro.ts` 全部改为页面 DOM/点击/表单），保留 deploydeck 自身 REST 入口并纯网页化。2026-12-21 主人进一步明确：官方 Instance Pro API 允许使用（已用于 Pro 关机/释放），不恢复任何非官方/内部接口调用。

2026-12-18 08:06–08:16 纯网页重试结果（证据目录 `web-retry-0805/`）：纯网页创建 Pro 实例 `pro-79759db6d18b`（西北B区、4080(S)-32G ￥1.68/时、私有镜像、CUDA>=13.0）成功；默认有卡启动 08:08:57 进入 running，系统盘 65.05%，SSH/三项目依赖导入验证通过，网页正常关机成功；随后网页点击「更多」→「无卡模式开机」→确认，页面变为「已关机 开机异常」，未进入 running。按要求未重试、未新建对照、未销毁，实例保持停止态。该次创建把 CUDA 从页面默认 12.0 改为 13.0，是否与无卡异常相关未知，待主人判断。详见 deploydeck `docs/OPERATIONS.md` 第 10.7 节与 `docs/refs/autodl/facts.md` 第 13 节；原 trans_app v10 部署记录已从工作区移除，原文见 git 历史第 11 节。


## 2026-12-18 08:36 纯网页创建（复用第一个控制台标签页，不关机）

- 入口：一次性本地 Node 脚本直接调用 deploydeck 编译后的纯网页动作（`dist/console/pro.js` 的 `createProInstance` / `listInstances`，`openConsoleSession` 固定 `pageTargetId=905D3108B30141CBCCC91FF77F620807`、`pageBinding=shared`、`keepPage=true`）；同一标签页内导航/点击，不新开标签页、不关闭该标签页；未使用任何 AutoDL API/页内 fetch；pm2 `deploydeck-service` 与守护保持停止。
- 修复：08:28 一次尝试在「我的镜像」下拉读取处超时中止（`instanceId=null`，未创建实例）；原因是后台独立标签页首次点击未展开弹层。`pro.ts` 增加兜底：等待 8 秒无选项时再点 `.el-select.custom-image` 外层触发器；同时改为复用主人正在看的第一个标签页。已重新 typecheck/test/build。
- 结果：创建 `pro-7975c5ddc002`（无名称，未改名），西北B区、4080(S)-32G 通用型 ￥1.68/时、CUDA 13.0、私有镜像 `tts-deps-3proj-20261218`（`image-3d14da9835`）、1 卡、基础系统盘 30GB；08:36:49 出现在列表（创建中 0%）→ 08:37:37 开机中 → 08:38:48 运行中，系统盘 65.05%，noGpuMode=false，保持运行中未关机、未无卡、未释放、未改配置；旧实例与其他实例未触碰。
- 证据：`/home/zqh/.local/state/deploydeck/evidence/autodl-image-pro-20261218/web-create-0836/`（`events.log`、`00-preflight-pro-list.png`、`pro-web-01..08*.png`、`status-02-creating.png`、`status-03-starting.png`、`status-04-running.png`、`99-running-confirmed.png` 及状态 JSON）。


## 2026-12-18 08:53 拟人停顿完整测试与再次开机异常

- 征求主人纠正后的实现：**不做多段鼠标移动、无任何系统级鼠标/键盘控制**，只保留原有页面级 CDP 单击/DOM + 人工节奏停顿（每步 1.5~2.5s；下拉选项稳定后 900ms；提交前两次读取间隔 1.2s 一致并显式复核全部字段后停 2s；确认框前后停顿；开机异常从状态格补充文字识别，宽限 5s 后立即判停不重试）。
- 入口：一次性本地 Node 脚本调用 deploydeck `dist/console/pro.js` 纯网页动作；固定复用第一个控制台标签页 `targetId=905D3108B30141CBCCC91FF77F620807`；无 AutoDL API/页内 fetch、无 deploydeck REST/curl；pm2 `deploydeck-service` 与守护保持停止。
- 结果：新建 `pro-797597d1e261`（未改名；西北B区、4080(S)-32G ￥1.68/时、CUDA 13.0、私有镜像 `tts-deps-3proj-20261218`、1卡30GB），创建页耗时约 63 秒（08:53:24→08:54:27）。08:57:14 运行中（系统盘 65.08%），08:57:29 间隔 12 秒二次只读复核仍运行中，08:57:31 SSH 只读验证通过；08:57:55 网页拟人关机至已关机；停顿 7 秒后 08:58:03 网页拟人开机，08:58:11 显示开机中，09:02:47 只读最终状态为**已关机 开机异常**。按要求立即停止，不重试、不新建对照、不销毁/释放，实例保持停止态；旧实例未触碰。
- 证据：`/home/zqh/.local/state/deploydeck/evidence/autodl-image-pro-20261218/web-human-0853/`（详见该目录 `README.md` 与 `events.log`）。


## 2026-12-18 09:17 回退拟人慢速停顿（恢复高速纯网页）与无卡重试前置停止

- 按主人 09:20 指示，已回退 92f4e95 引入的拟人停顿（删除 `src/console/human.ts`、`human.spec.ts`；Pro 创建表单与开关机恢复原有高速纯网页点击 + DOM 状态等待；保留 `51d1b21` 镜像下拉兜底、`ed89d14` 开机异常识别判停（含无卡开机点击时间宽限）与纯网页化）。本地提交 `f2e492d`，typecheck/test（64 文件 823 passed）/build 通过。页面级 CDP 单击方式不变，无系统级鼠标/键盘控制。
- 09:18:00 只读 preflight（复用第一个标签页 `905D3108B30141CBCCC91FF77F620807`，新证据目录 `web-retry-nogpu-0917/`）显示当前 Pro 列表仅 3 台：`pro-79758f41c4a4`（西北B区，已关机，65.08%）、`pro-797506c42a12`（西北B区，已关机，65.08%）、`pro-79753fff5d73`（北京B区，已关机，65.08%）；**目标 `pro-797597d1e261` 不在列表**，无可见提示。按要求立即停止只读报告：未执行无卡模式开机点击（0 次尝试）、未操作其他实例、未新建无卡实例；唯一页面交互为只读刷新按钮 `.refresh-btn`。证据见 `/home/zqh/.local/state/deploydeck/evidence/autodl-image-pro-20261218/web-retry-nogpu-0917/`。


## 2026-12-18 09:26 高速版完整测试：创建→运行→关机→有卡再开机直接成功

- 使用回退后的高速纯网页版本（无慢速拟人停顿）；入口：第一个标签页 `905D3108B30141CBCCC91FF77F620807`，deploydeck `dist/console/pro.js`/`power.js` 纯网页动作；无 AutoDL API/页内 fetch/REST/curl、无系统级鼠标控制；pm2 服务/守护停止。
- 结果：新建 `pro-7975c3b23d5a`（未改名；西北B区、最便宜 4080(S)-32G ￥1.68/时、CUDA 13.0、私有镜像 `tts-deps-3proj-20261218`、1卡30GB），09:26:02→09:26:24 高速创建完成；09:28:49 首次 running（系统盘读数 22.92%），09:29:03 间隔 12 秒二次复核 running（65.08%，登录指令列），09:29:05 SSH 只读验证 exit 0；09:30:15→09:30:39 网页关机至已关机（65.08%）；停顿 7 秒后 09:30:46 有卡再开机，09:31:19 `powerOn(gpu)` 返回 ok，列表运行中；09:32:09 最终只读复核运行中，系统盘 65.05%，noGpuMode=false（开机后短暂显示 0.00% 为读数延迟）。**首次有卡再开机直接成功，未出现开机异常，无卡模式重试未触发（0 次尝试）**；保持运行中不关机。旧实例（`pro-79758f41c4a4`、`pro-797506c42a12`、`pro-79753fff5d73`）均只读未触碰。
- 备注：一次性脚本首次因未向 `createPowerActions` 传 `instances` 端口在 powerOff 取初态前报 TypeError 中止，未点击关机；修正脚本后对同一实例续跑，未新建第二台。
- 证据：`/home/zqh/.local/state/deploydeck/evidence/autodl-image-pro-20261218/web-fast-cycle-0925/`（详见其 `README.md`、`events.log`）。


## 2026-12-18 09:40 最终结论：Pro「已关机 开机异常」为平台暂时性现象

- 慢速拟人完整测试 `pro-797597d1e261` 关机后再开机 09:02:47 出现「已关机 开机异常」；主人手动验证正常机子开机也复现「开机异常」，再次无卡开机即成功。高速完整测试 `pro-7975c3b23d5a` 09:30:46 有卡再开机直接成功（09:31:19 运行中，09:32:09 最终复核 65.05%），无卡重试未触发。
- 结论：AutoDL Pro「已关机 开机异常」是平台暂时性现象，不是实例真坏，也不是操作/表单速度问题；慢速拟人已回退高速版（`f2e492d`）。遇到时不要销毁/释放，等约 5 秒后在控制台网页重试开机（无卡模式可成功，可多试几次如最多 10 次并记录每次状态）。完整记录与处理建议见 [facts.md 第 13 节](facts.md) 与 [OPERATIONS.md §10.7](../../OPERATIONS.md)。
