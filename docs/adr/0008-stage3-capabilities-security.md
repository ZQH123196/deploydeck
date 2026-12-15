# 阶段 3：tunnel / login / creds / MCP 与安全边界

> 历史记录：阶段 4（ADR-0009）已删除 CLI/stdio 旧入口并新增 `POST /v1/guards/{plan-guard,idle-guard}/run` 保留单轮排障能力；其余安全边界仍有效，当前端点见 `docs/api.md`。


状态：提议
日期：2026-12-16

## 背景

1. 阶段 1/2 已把服务迁移到 Fastify、Web PTY、核心资源 REST 与异步 run；CLI 仍保留旧命令面。
2. `creds`、`login`、`tunnel`、`mcp`、`plan-guard`/`idle-guard` 尚无服务端非 CLI 入口，需要审计后补齐并明确边界。
3. `creds` 是少数返回明文密码的能力，桌面/浏览器入口不能无约束暴露；`tunnel` 若接受任意目标会变成跳板机；MCP 工具能操作共享控制台页面，不能额外扩权。

## 决策

1. **creds**：新增 `POST /v1/instances/:instanceId/credentials`，必须 JSON 严格 `{confirm:true}`，不接受查询参数；复用 `openCredentials`/`readSshCredentials` 与共享页面租约。响应加 `no-store/no-cache/must-revalidate`、`Pragma:no-cache`、`Expires:0`、`nosniff`、`Vary: Origin`；密码不写日志/错误/URL/终端页。跨站 Origin 拒绝；本机无 Origin 客户端可读取；未做完整用户鉴权，终端页不提供凭据 UI。
2. **login**：新增 `POST /v1/login` 异步 job + `GET /v1/login`/`GET /v1/login/:id` 查询；`timeoutSeconds` 1–3600 默认 300；不接受凭据字段；以 `backgroundLaunch:false` 打开可见专用窗口，复用 `runLoginCommand`，不自动输入、不绕过平台登录；终态 `succeeded/timed_out(LOGIN_REQUIRED)/failed`，只存进程内存，服务退出会中止等待并释放页面租约。
3. **tunnel**：新增 `POST/GET /v1/tunnels`、`GET /v1/tunnels/:id`、`POST /v1/tunnels/:id/stop`；请求只接受 `instanceId/localPort/remotePort`，监听与远端主机固定 `127.0.0.1`，复用 `openForward` 凭据/known-hosts；服务端登记表管理 open/closed/failed、默认 2 小时超时、异常断开保留错误码、服务退出统一关闭清理；不暴露任意主机/端口跳板参数。
4. **MCP**：新增 `/mcp` Streamable HTTP（有状态会话 + JSON 响应）与 `GET /v1/mcp/status`；仅 `DEPLOYDECK_MCP=1` 时启用，默认关闭；复用既有 `createEmbeddedMcp`/`createConsoleSession` 的工具清单、调用记录与 `beforeToolCall` 访问闸门，不新增工具；校验 Origin 与 `application/json`，并发/空闲/服务退出清理会话；`tools/call` 另行获取页面协调器租约。stdio `deploydeck mcp` 保留至阶段 4。
5. **guards**：仅新增只读 `GET /v1/guards` 状态/配置校验（plan-guard 默认关闭、idle-guard 项目配置、余额阈值/项目校验错误），不提供启停/触发/变更端点，不改变既有守护行为。`ledger`/`plan extend` 仍为未实现占位，不新增功能。
6. 所有新入口沿用阶段 2 的统一错误体、请求体大小上限（1 MiB）、回环监听、写请求 Origin 精确白名单/无 Origin 本机放行、JSON Content-Type 校验与既有 CLI/`/v1/exec` 兼容；不推送、不合入 main，阶段 4 再删除 CLI。

## 后果

1. 本机 agent/脚本可通过 REST/HTTP 完成 creds/login/tunnel/MCP/guard 状态查询，不再必须调用 CLI；旧 CLI 与 `/v1/exec` 行为保持不变。
2. Credential 端点的安全边界是 loopback + Origin + JSON confirm + no-store；同源受信页面/本机进程仍能读取，生产对外暴露前需补鉴权（已列入后续）。
3. Login/tunnel/MCP 会话状态只存进程内存；服务重启不保留历史，服务退出执行清理。真实账号/控制台/SSH 窗口/SSH 转发在本轮用假 provider/假通道在 8788 验证，不触碰 AutoDL 实例。
4. 路由与测试增加，既有 889 用例保持通过；新增覆盖包括 creds 脱敏/no-store、login 成功/超时/并发占用、tunnel 启停/超时/失败/关闭清理、guards 只读配置校验、MCP 握手/工具列表/调用/Origin/Content-Type/会话清理。
