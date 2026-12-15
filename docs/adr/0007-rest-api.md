# 资源型 REST 与异步 Run

> 历史记录：阶段 4（ADR-0009）已完成去 CLI 收口并删除 `/v1/exec`；REST 资源与异步 Run 契约仍有效，完整端点见 `docs/api.md`。


状态：提议
日期：2026-12-16

## 背景

1. 阶段 1 已把服务迁移到 Fastify 并新增 Web PTY，但核心动作仍只经 `/v1/exec` 的 argv 协议暴露。
2. 去 CLI 迁移需要资源型 REST：Profiles / Plans / Status / Runs / Instances / Teardown，供 Web、Agent 与脚本直接调用。
3. 现有 run 最长 35 分钟，HTTP 同步等待不可接受；取消必须接回既有页面租约与 AbortSignal 机制，不能留下错账或悬挂租约。
4. 现有 CLI 与 `/v1/exec` 在阶段 4 前必须完全兼容，CLI 仍经服务执行。

## 决策

1. 在 `src/app/` 抽出共享应用用例层（profiles/plans/status/instances/teardown/runs/command），CLI 命令与 REST 后端共用同一业务实现；CLI 只保留输出/命令记录包装。
2. 新增 `src/service/rest-api.ts` 后端与会话工厂、`src/service/rest-routes.ts` Fastify 路由；zod 校验请求体/查询参数；所有控制台动作通过同一 `pageCoordinator` 与共享 `accessGate`/`consolePage`，单页串行与 ADR-0005 一致。
3. 统一错误体 `{error:{code,message,details?}}`；保留 `DeploydeckError.code`，按错误类别映射 HTTP 状态（见 `docs/api.md` 第 1 节）。写请求带 `Origin` 时执行与 Web PTY 一致的 Origin 白名单校验；带请求体的新端点要求 `application/json`；旧 `/v1/exec` 契约不变。
4. `POST /v1/runs` 同步完成本地参数/计划解析并取得 35 分钟页面租约后返回 202 + Run 资源；后台任务持有租约，使用 `AbortSignal`（租约超时/取消/服务关闭）驱动引擎在动作边界/等待中止，失败收尾沿用停机、计划状态与账本规则。
5. Run 记录继续复用 `runs/<runId>.jsonc`；仅增加可选 `errorCode`/`errorMessage`/`cancelRequestedAt` 字段，旧记录兼容。`POST /v1/runs/:runId/cancel` 中止并返回 202，轮询 GET 观察终态；已结束 run 返回 409 `RUN_NOT_CANCELLABLE`。
6. `GET /v1/status` 与 `plan show --json` 同源；余额只在显式 `balance=true` 或 `GET /v1/account/balance` 时读取。Teardown 选择同步端点，沿用实例消失确认、账本封口与计划关闭语义。
7. 不暴露 creds/login/tunnel/mcp/guards/ledger/plan extend；Web PTY 保持原路由与协议。本轮不推送、不合入 main，先在 worktree 验收。

## 后果

1. 业务行为只有一份实现，CLI 既有 874 测试继续通过；REST 增加路由/生命周期/取消/冲突/安全测试。
2. Run 资源在引擎写出首份记录前为内存 `queued` 态；写出记录后与落盘记录一致，终态在服务重启后可读。
3. 取消依赖 AbortSignal 在动作边界/等待中生效；失败收尾仍尝试停机与记账，无法停机时保留既有 `stray`/`escalated` 人工介入语义。
4. `/v1/exec` 与 CLI 仍是生产入口；阶段 3 再收敛 login/tunnel/凭据与完整鉴权边界，阶段 4 再删除 CLI。
