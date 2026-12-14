# 新增 Agent / Runtime 接入边界

## 结论

`agent` / `runtime` 表示一类底层对话系统的身份、会话索引、历史来源与状态归属；`provider` 只表示 CodeLark 如何驱动这个 agent（例如 `tmux`、`pty`、`sdk` 或 `acp`）。

截至当前版本，CodeLark 已内置 6 个同级 runtime，并收敛出两条清晰的接入范式：

- **本地 Store / TUI + Mirror 范式**：`codex`（`app-server` 主执行 + `tmux` 查看/兼容回退）、`claude`（`tmux` / `pty` / `sdk`）、`kimi`（`tmux` + `wire.jsonl`）、`zcode`（`tmux` + SQLite/WAL）。
- **标准 ACP v1 + 持久化 `acp-host` 范式**：`cursor`（默认 `acp`，接管已有桌面会话时内部自动走 Desktop transport）与 `doubao`（`acp`，驱动 `doubao acp serve`）。

因此任何新 agent 都不应塞进已有 agent 的 provider 命名空间，而应作为独立 runtime 接入（或通过通用 ACP 插件/注册表接入）：

```toml
[runtime]
agent = "<agent>"

[runtime.<agent>]
provider = "acp" # 或 "tmux" 等
model = ""
```

这里的 `runtime.agent` 是全局、通道或会话 TOML 配置字段；`BridgeSession` 持久化运行态使用 `runtime.activeRuntime`。两者语义一致但处于不同层级：TOML 决定有效配置，`BridgeSession.runtime.activeRuntime` 记录当前本地会话实际归属的 agent 与原生身份。

## Agent 接入面

新增一个内置同级 agent 至少要接入这些系统面：

- 配置、TOML schema 与 `BridgeSession` 运行态身份。
- `/new`、`/clear`、`/runtime`、`/provider` 等会话生命周期命令。
- `/t` 本地/远端会话列表、materialize、绑定、接管冲突与归档。
- 输出与同步链路：TUI 型接入 `MirrorJsonlSource` / SQLite source 与 subscription registry；ACP 型接入 `acp-host`、`HostedSession` 与 `session/load` 回放抑制。
- `/his` 历史读取（原生本地存储或 Bridge 持久化消息兜底）。
- Turn 归属、工具事件归一化（`ToolCallEvent` / `ToolCallDetail`）、最终回复和健康状态。
- `/check` 健康诊断的 runtime identity 与工作目录。
- Operator UI 本地会话、具体聊天绑定和 session config。
- 本地子进程 E2E 与真实 Feishu E2E runtime/provider 矩阵。

只新增一个 `streamChat` provider 不够。它最多让用户发起一轮对话，但不能可靠列出、切换、恢复、归档、断线续接或诊断会话。

## 两条接入范式的工程差异

### 1. 本地 Store / TUI + Mirror 范式（Codex / Claude / Kimi / ZCode）

- 底层工具自己把对话状态落到本机 JSONL / `wire.jsonl` / SQLite-WAL。
- 除 `codex` 默认走 `app-server`、仅在不可用或显式兼容时退回 tmux 外，其它 TUI 型 agent 由 CodeLark 持有 `clk-<agent>-<bridgeSessionId>` tmux 会话并通过 `src/bridge/tmux/input-state-machine.ts` 协调 ready 探测、草稿清理、粘贴注入与提交确认。
- 需要实现独立 `MirrorJsonlSource`（或如 ZCode 的 SQLite/WAL 聚合快照 source）与 `SessionTranscriptSource`，并处理好 **direct stream 与后台 mirror 的终态唯一所有权（suppression / `claimRuntimeTerminal`）**。
- Parser 必须先区分中间 loop 事件（例如 Kimi `step.end` 的 `finishReason: tool_use`）与真正的 turn 终态（`end_turn` → `task_complete`），并定期审计新版本协议新增的记录类型。

### 2. ACP v1 + 持久化 `acp-host` 范式（Cursor / Doubao）

- CodeLark 通过标准 stdio JSON-RPC 2.0 ACP v1（`src/runtime/acp/client.ts`）驱动本机 `<cli> acp` 进程，**不需要 tmux、屏幕解析，也不注册后台本地文件 mirror**（仅 Cursor Desktop 接管路径保留只读 transcript mirror）。
- 进程托管在独立于 Bridge daemon 的持久化宿主机 **`acp-host`**（`src/runtime/acp/host-server.ts` / `host-client.ts` / `hosted-session.ts`）：
  - `acp-host` 持有原生子进程与 session/turn 状态机，按单调递增 `seq` 记录事件（`turn/event`），并在 Bridge 重启或热更新时保留挂起的 `session/request_permission` / 问卷请求。
  - Bridge 停机时只执行 `detach`，不杀死运行中的原生子进程；新 Bridge 启动后凭 `reattachAcpTurnId` 接回同一轮次并从断线前 `afterSeq` 无缝回放事件。
  - 若目标 CLI 要求 `stdin` 必须为 POSIX `pipe`（如 `doubao` 拒绝 Node `socketpair` 创建的 `S_IFSOCK`），需开启 `AcpClient` 的 `stdinPipe: true`。
- **关键协议边界**：
  - `session/load` 恢复上下文时，必须在注册 turn 事件消费前屏蔽或基线去重回放的历史 `session/update`，避免旧消息重发到卡片（如 Doubao 的云端历史指纹去重与只读观察轮）。
  - 运行期 `/model`、`/mode`、`/reasoning` 优先映射为标准 ACP `session/set_config_option` / `session/set_mode` 热更新，若当前账号或模型不支持须明确拒绝且不提交输入。
  - 权限请求走 `session/request_permission` → `PendingPermissions`；`yolo` / `force` 模式下可在 Host 侧自动选择 `allow_always` / `allow_once`。
  - 中断必须调用 `session/cancel` 并等待确认与 drain 超时，超时后释放坏连接防止重叠执行。
  - `/his` 历史读取：若 agent 像 Cursor 一样有本地 transcript/SQLite 可直接解析；若像 Doubao 等仅云端/ACP 存储，需借助 Bridge 持久化消息记录作为 `/his` 兜底。
  - 运行中追问（steer）：若 CLI 支持原生并发 prompt 或 `_codelark/steer` 扩展，须保证 `queued` / `delivered` / `unsent` / `unconfirmed` 语义诚实，不得把普通的下一轮排队冒充当前轮 steer。

## 从历次接入反推的改动地图

`kimi`、`cursor`（含 `acp` 与 `acp-host`）、`zcode` 与 `doubao` 的接入历史表明，一个内置 runtime 会沿着多条既有边界扩散，PR 审查应逐项核对：

| 接入证据 | 稳定接入义务 |
| --- | --- |
| `src/runtime/<agent>/session-index.ts`、provider 与 local-process E2E | 每个 runtime 都需要清晰的会话索引（本地文件或 ACP `session/list`）、resume identity、`cwd` 规则、驱动 provider 和真实 CLI 生命周期/子进程测试。 |
| `schema.ts`、`fields.ts`、`defaults.toml`、`merge.ts`、`service.ts`、`setup-wizard` | `runtime.agent`、`runtime.<agent>`、发布 JSON schema、旧配置/存储迁移、scope 校验与 UI 配置写入必须同时覆盖；不能将新 runtime 塞进其它 agent 的 namespace。 |
| `routing-provider.ts`、`/runtime`、`/provider`、`/current`、`/set` | 命令分发必须按 active runtime 读写对应配置；provider 切换、`/mode`、`/model`、`/reasoning` 只作用于当前 agent，绝不串写其它 runtime。 |
| `/new`、`/clear`、`channel-chats` 与 `runtimeBridgeSessionIds` | 会话生命周期命令必须保留每个聊天在各 agent 下的独立 `BridgeSession` 映射，继承当前 active runtime 与 provider，清理时只回收目标 agent 的受管进程/tmux。 |
| `/t`、session registry、thread display、archive 与 Operator UI | 新 runtime 必须能被列出、materialize、绑定到唯一明确的聊天、归档，并在 Web 工作台展示正确的 runtime identity 与表单字段。 |
| `MirrorJsonlSource` / SQLite source 或 `acp-host` + `HostedSession` | 明确 direct stream 与后台 mirror（如有）的终态唯一所有权；ACP 型接入 `acp-host` 保证热更新/重启不断任务、能 `reattachAcpTurnId` 续接。 |
| `src/shared/progress/tool-events.ts`（`ToolCallEvent` / `ToolCallDetail`） | 原生工具事件必须在 adapter/provider 边界归一化为公共 `ToolCallDetail`（command、file read/search/change/write、fetch、sub-agent、todo 等），保留原始字段与 generic fallback，禁止在 Feishu renderer 增加 agent 特判。 |
| Feishu 卡片状态区与思考渲染 | agent 特有信号（如 Kimi `think`、ACP `agent_thought_chunk`）只进入状态区或受限思考摘要，严禁混入最终回答正文。 |
| `local-process` 与 `real-feishu` E2E matrix | 新 runtime 应纳入既有测试矩阵；凭据边界须显式只读，所有测试 config/data/session 必须隔离到独立 `runRoot`，真实 E2E 须验证真实 provider 被调用且只有一个 terminal owner。 |

## 配置与状态

内置 agent 至少需要这些持久化状态：

- 全局、通道或会话 TOML 配置：`runtime.agent = "<agent>"`、`runtime.<agent>.provider`、`runtime.<agent>.model`（及各自支持的 `mode`、`reasoningEffort` 等）。
- `BridgeSession` runtime state：`runtime.activeRuntime = "<agent>"`、`runtime.<agent>.sessionId`（Codex 为 `threadId`）、`runtime.<agent>.cwd` 等。
- binding 记忆：`ChannelChat.runtimeBridgeSessionIds.<agent>`。

`runtimeBridgeSessionIds.<agent>` 保证了同一聊天在多个 runtime 之间切换时，各自保留独立上下文，互不覆盖。`cwd` 通常须随会话身份一起持久化（大多数 CLI 恢复或 ACP `session/load` 均与 `cwd` 强绑定）。

## 会话生命周期命令

新增 agent 必须完整参与以下生命周期命令：

- `/runtime <agent>`：切换当前聊天的 active runtime，并在 `runtimeBridgeSessionIds.<agent>` 中恢复或创建对应 `BridgeSession`。
- `/provider` / `/p`：只修改当前 active runtime 的 provider 配置；对仅支持 `acp` 的 runtime（Cursor/Doubao），`/p tmux` 显式解释为 `/p acp`（重置受管 ACP 子进程并以原会话 ID 恢复）。
- `/new`：从当前聊天创建新群聊时，继承当前 active runtime 与 provider，仅写入新聊天的 `runtimeBridgeSessionIds[activeRuntime]`，绝不串带其它 runtime 映射。
- `/clear`：清空当前 active runtime 上下文时，替换该 runtime 的 `BridgeSession` 并关闭/清理其受管进程（tmux session 或 `acp-host` session），同时保留其它 runtime 的绑定映射。

## `/t` 与历史（`/his`）

`/t` 展示底层 agent 历史与当前聊天绑定关系，不同类型 agent 可通过不同途径实现：

- 本地文件型（Codex / Claude / Kimi）：扫描对应目录的 JSONL / `wire.jsonl`，异步缓存用户输入轮数，禁止在列表中同步扫描整份大文件。
- 本地 SQLite 型（ZCode / Cursor）：聚合主库与 WAL 判变或合并 CLI/Desktop 索引。
- ACP / 云端型（Doubao 等）：通过 ACP `session/list`（配合短期缓存与刷新）拉取会话列表；`/t archive` 调用对应的删除/归档能力（如 `doubao delete`）。

`/his` 与 Operator UI 会话详情通过 `SessionTranscriptSource` 读取历史：优先解析本地原生记录（过滤系统注入、内部上下文与瞬时 think）；对于仅云端或尚未落本地可读文件的 ACP runtime，回退读取 Bridge 持久化的 `messages/<sessionId>.json`。

## Turn 归属、工具归一化与健康诊断

- **Turn 归属**：在 `BridgeTurnRuntime`、`BridgeTurnProgressSource`、`BridgeTurnFinalSource` 中登记专属枚举值；provider 在发现原生 session ID 后必须通过 status/result 同时回写 `sessionId` 和 `cwd`。
- **工具归一化**：无论是 JSONL/SQLite mirror 还是 ACP `tool_call` / `tool_call_update`（含 diff block），都在 provider/parser 边界转为统一 `ToolCallEvent` 与 `ToolCallDetail`，使折叠分组、动作标题、截断与 `apply_patch` diff 渲染在所有 runtime 下保持一致。
- **健康诊断（`/check`）**：输出清晰的 runtime label、底层原生 ID（如 `codex_thread_id`、`doubao_session_id`）及 `cwd`；Codex thread process probe 仅对 Codex 生效，不得在其他 runtime 上误报缺失进程。

## 演进方向：ACP 通用插件化

当前 `cursor:acp` 与 `doubao:acp` 已共用 `src/runtime/acp/client.ts` 与 `acp-host`，但在 provider 与 `host-protocol.ts` 中仍存在一定耦合。后续新 ACP runtime（例如 Google Antigravity `agy acp` 及任意第三方 ACP 框架）的接入，将进一步收敛为 **「通用 ACP 引擎 + Runtime 插件 + 可动态注册的通用 ACP 保底服务」**，避免为每个新 ACP 工具重复编写一套 `streamHostedChat`、工具映射和命令骨架。

---

## 新增内置 Agent 改动 Checklist

以 Codex（app-server）/ Claude / Kimi / Cursor（ACP）/ ZCode / Doubao 的最新实践为准，新增一个内置同级 agent 的完整检查清单如下：

### 类型、配置与存储

- [ ] `RuntimeAgent` 联合类型、`BridgeSession` runtime state（`<agent>.sessionId` / `cwd`）、`runtimeBridgeSessionIds.<agent>`（`src/domain/`）。
- [ ] 配置 schema：`runtime.agent` 枚举、`runtime.<agent>.provider` schema、`runtime.<agent>` 配置块，TOML ↔ camelCase 双向映射（`src/configuration/schema.ts`）。
- [ ] 字段注册：env key、`runtimeSettingsKey`、scopes（`src/configuration/fields.ts`）、`defaults.toml`、`merge.ts`、`config-projections.ts`。
- [ ] **写入校验穷举**：`ConfigService.patchPaths()` 必须列出 `runtime.<agent>.*`，否则 scope 校验会被静默跳过。
- [ ] env 兼容层与历史迁移（`src/configuration/env-compat.ts`、`src/storage/migrations.ts`）：启动迁移必须识别完整运行时集合，不得把新 runtime 当作无效数据回落清理。
- [ ] 发布 JSON schema：`schemas/config.v2.schema.json`、`schemas/data/sessions.v1.schema.json`、`schemas/data/channel-chats.v1.schema.json`。

### 运行时与连接生命周期

- [ ] `src/runtime/<agent>/session-index.ts`：枚举（本地索引或 ACP `session/list`）、按 id/cwd 查找、归档/删除。
- [ ] **若为 TUI + Mirror 范式**：
  - [ ] 接入 `src/bridge/tmux/input-state-machine.ts` 共享输入生命周期（不得在 `host/manager.ts` 按 agent 开路由特例），覆盖首次冷启动、存活 tmux 冷接管、tmux 丢失自动 resume、显式 `/p tmux` job 归属。
  - [ ] 实现 `MirrorJsonlSource`（或 SQLite-WAL source）并注册到 mirror runtime / subscription registry，保证与 direct stream 之间只有一个 terminal owner。
  - [ ] 区分中间 loop 事件与真实 turn 终态；TUI selection prompt 探测不误复用其它 agent 规则。
- [ ] **若为 ACP + `acp-host` 范式**：
  - [ ] 复用 `AcpClient` 与 `acp-host`（`ensureSession`、`turn/start`、`turn/subscribe`、`turn/respond`、`turn/cancel`、`session/close`）；需要 POSIX `S_IFIFO` 时开启 `stdinPipe: true`。
  - [ ] 正确处理 `session/load` 历史回放抑制、auth 探测与未登录提示、`configOptions` / `modes` 运行期热更新、`session/request_permission` 与 yolo 自动放行。
  - [ ] 支持 Bridge 重启/热更新 `detach` 与 `reattachAcpTurnId` 续接，以及 `/p acp` 受管子进程重建恢复。
  - [ ] 若实现运行中 steer，明确区分 `queued` / `delivered` / `unsent` / `unconfirmed`，不冒充普通排队为实时 steer。

### IM 命令层

- [ ] `/runtime`、`/current-runtime`：接受新 agent，切换并恢复 `runtimeBridgeSessionIds.<agent>`。
- [ ] `/provider`：只写当前 agent 的 provider namespace；不支持多 provider 时清晰回显或按规则映射（如 ACP runtime 对 `/p tmux` 的处理）。
- [ ] `/model`、`/mode`、`/sandbox`、`/network`、`/reasoning`：支持或给出明确的“不支持”提示，绝不串写其它 runtime 配置。
- [ ] `/set` 与 `/current`：设置组、`CURRENT_RUNTIME_SETTING_KEYS`、`SETTING_GROUP_ORDERS`、展示 label、identity 字段与配置表单项。
- [ ] `/t` 全家：列表 filter、异步轮数统计、materialize、绑定、冲突确认、archive 与展示 label。
- [ ] `/his`：`SessionTranscriptSource` 解析原生历史或 Bridge 持久化兜底，过滤内部注入与瞬时思考。
- [ ] `/check`：runtime label、原生身份 ID、工作目录。
- [ ] `/new`、`/clear`、`/stop`、`/every`、`/then`、`/loop`、`/help` 与别名：确保 `stopRunningSession`、tmux/ACP 清理钩子均认识新 agent。

### Turn、工具归一化与 Feishu 卡片

- [ ] `BridgeTurnRuntime`、`BridgeTurnProgressSource`、`BridgeTurnFinalSource` 枚举值与 turn classifier / coordinator 接入。
- [ ] 健康 reducer 的 identity/cwd，明确是否适用 Codex process probe。
- [ ] 原生工具事件转为公共 `ToolCallEvent` / `ToolCallDetail`（`src/shared/progress/tool-events.ts`），保留 raw 字段与 generic fallback，不在 channel renderer 添加 agent 特判。
- [ ] 思考/状态信号与最终正文严格分离。

### Operator UI、CLI 与脚本

- [ ] Operator UI：session source、session config 读写、chat binding routes、runtime 下拉、identity 展示。
- [ ] CLI help、`setup-wizard` 自动探测目录与推荐规则、`scripts/doctor.sh`、`run-tests.js`。

### 测试与文档

- [ ] 单元测试：parser 终态/中间事件、config schema、identity 解析、transcript 过滤、工具详情映射。
- [ ] 本地子进程 / Workflow E2E：TUI 覆盖 P0 冷启动/冷接管/丢失 resume；ACP 覆盖真实 stdio JSON-RPC 子进程 `initialize → session/new|load → session/prompt → permission → cancel → reattach`。
- [ ] Mock bridge E2E：命令矩阵全覆盖。
- [ ] 真实 Feishu E2E：纳入既有 runtime/provider 矩阵，隔离测试数据到 `runRoot`、凭据边界只读。
- [ ] 同步更新 `docs/architecture/`（含本页、`current.md`、`backend-status.md`、专篇 runtime 文档）、`docs/product/`、`docs/guide/` 与 `docs/testing/`。
