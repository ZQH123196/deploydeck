# 阶段 4：删除 CLI 与旧 `/v1/exec`，完成去 CLI 收口

状态：提议
日期：2026-12-16

## 背景

1. 阶段 1–3 已把服务入口迁移到 Fastify、Web PTY、资源型 REST、异步 Run 与扩展能力 REST（creds/login/tunnel/MCP/guards），并在 8787 完成真实实例 E2E。
2. 生产形态只剩 `deploydeck-service`；CLI 仅保留排障入口，`/v1/exec` 只服务旧 CLI 透传；继续保留两套契约会让行为与文档分叉。
3. 阶段 4 的目标是删除 CLI 与旧约定，同时确保任何原有可用能力都有非 CLI 入口，不默默丢功能。

## 决策

1. **删除 CLI 面**：删除 `src/cli/**`（入口、命令实现、旧 CLI 依赖装配/输出/单实例锁/命令记录/stdio MCP/service-client）、`src/domain/command-journal.ts`、`src/logging/command-journal.ts`、`src/state/command-journal-store.ts`、`src/state/cli-lock.ts` 及其测试；删除 `docs/cli.md`；`package.json` 移除 `bin` 与 `commander`，`build` 先清理 `dist/`，不生成 `dist/cli`；`dev`/`start` 指向服务入口。
2. **删除旧 `/v1/exec`**：移除 `POST /v1/exec`（argv 透传 NDJSON）路由、schema、测试与文档；旧路径现在统一 404 `NOT_FOUND`。保留结构化 `POST /v1/instances/:instanceId/exec` 与 Web PTY。
3. **共享层迁移**：原 `src/cli/dependencies.ts` 迁为 `src/app/dependencies.ts`（`createRealAppDependencies`/`AppDependencies`），去掉 CLI 输出与命令记录字段；`idle-guard`/`plan-guard` 运行循环迁入 `src/app/{idle-guard,plan-guard}.ts` 供服务守护调用；测试夹具迁为 `src/test-support/fixture.ts`。
4. **能力审计与补齐**：
   - `profile list` → `GET /v1/profiles`；`plan create/show` → `POST/GET /v1/plans`、`GET /v1/plans/:id`；`run-deploy` → `POST/GET /v1/runs`、`POST /v1/runs/:id/cancel`；`status` → `GET /v1/status`；`teardown` → `POST /v1/plans/:id/teardown`；`login` → `POST/GET /v1/login`；`shell -- <cmd>` → `POST /v1/instances/:id/exec`；交互终端 → Web PTY；`probe`/`power`/`switch`/`addresses` → 对应 `/v1/instances/:id/*`；`creds` → `POST .../credentials`；`tunnel` → `/v1/tunnels`；`mcp`（stdio）→ `/mcp` Streamable HTTP；`service status` → `GET /v1/health`；`pages`/`kill` → `GET /v1/pages`、`POST /v1/kill`。
   - 为保留 `plan-guard --once` / `idle-guard --once` 排障能力，新增 `POST /v1/guards/plan-guard/run` 与 `POST /v1/guards/idle-guard/run`：无请求体、沿用 Origin/JSON/1 MiB 校验与页面协调器租约，执行一轮并返回报告；`GET /v1/guards` 的 `mutationEndpoints` 改为 `true`。守护默认关闭/常开、巡检内容与配置校验不变。
   - `ledger` 与 `plan extend` 原本就是 `NOT_IMPLEMENTED` 占位（无可用能力），不新增功能；账本摘要已在 `GET /v1/status` 暴露。
5. **测试与 e2e**：删除 CLI 专属测试，迁移/新增 `src/app/{instances,guards,command}.spec.ts` 覆盖 app 用例；保留 `rest-api`/`rest-routes`/`mcp-http`/`server-pty`/`guard`/`plan`/`engine` 等测试。`e2e/real-machine.e2e.test.ts` 直接使用 `src/providers/autodl/runtime.ts` 与 `src/ssh/shell-channel.ts`，不依赖 CLI；保留 `pnpm test:e2e` 并修正其说明文字，无需改写成 HTTP 服务驱动。
6. **边界不变**：不 push、不合入 main、不重启 8787、不触碰 AutoDL 测试实例/真实状态/计划；`trans_app` 仓库只记录外部引用清单，不修改。

## 后果

1. 运行时与文档只剩 HTTP/REST/WebSocket 唯一入口；`dist` 不再产出 CLI 产物，依赖树移除 `commander`；`@modelcontextprotocol/sdk` 从仅类型 devDependency 转为运行依赖（服务 MCP 实现直接引用）。
2. 旧 `/v1/exec` 调用方需要迁移到对应资源端点（见 `docs/api.md`）；仓库内无遗留调用。
3. 服务仍监听回环、写请求 Origin 白名单、JSON Content-Type 校验；credential 端点安全边界见 ADR-0008。
4. 阶段 3 的 CLI/stdio 兼容承诺被本 ADR 取代；旧 ADR 保留为历史记录。
