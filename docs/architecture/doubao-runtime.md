# Doubao ACP runtime

Doubao 在 CodeLark 中是独立 runtime，当前唯一 provider 是 `doubao:acp`。CodeLark 直接通过标准 stdio JSON-RPC 2.0 ACP v1 协议驱动本机 `doubao acp serve`，复用共享 `src/runtime/acp/client.ts` 客户端，不依赖 tmux 或屏幕解析。

## 用户合同

- `/runtime doubao` 创建或切回该聊天记住的独立 Doubao BridgeSession，不与 Codex/Claude/Kimi/Cursor/ZCode 共用原生会话。
- `/mode normal|plan|yolo`（或 `/yolo on|off`）映射为 ACP `default` / `plan` / `bypass_permissions`。当前轮立即同步 Host 审批策略，并在切 yolo 时处理遗留审批；空闲原生会话立即 `session/set_mode`，忙碌原生会话下一轮同步，无需重启子进程。
- `/model <id|名称|default>` 与 `/reasoning none|minimal|low|medium|high|xhigh|max|default` 在下一轮通过 `session/set_config_option`（`model` / `effort`）热更新，若当前账号或模型不支持则会明确拒绝而不提交输入。
- `/provider` / `/p` 固定展示 `acp`；切换为不支持的 provider 会明确拒绝。发送 `/p acp`（或别名 `/p tmux`）会重启当前会话的 Doubao ACP 子进程、通过 `session/load` 重新拉回原原生会话（不重发业务 prompt），并在确认本地与云端均空闲时经 `_codelark/revive` 自动解除 `stop_unconfirmed`（`history-only`）只读锁定；若当前有运行中轮次则先弹出确认卡片。
- `/stop` 通过 `session/cancel` 显式中断当前生成并等待 drain 确认，取消失败明确透出。普通运行中追问优先走 `_codelark/steer` 兼容扩展，不 interrupt、不重发 prompt：追加指令在原轮次下一次本地工具结果上传时进入模型上下文。`queued` 表示本轮暂存、`delivered` 表示结果上传成功；若纯文本收尾或原轮正常结束前未出现工具边界，补丁会先从本地未取走队列中回收明确未发出条目（`unsent`）并在本轮收尾后自动作为下一轮接续发出；仅当指令已随工具结果发出但未获确认（`unconfirmed`）或 `/stop` 显式取消（`cancelled`）时才严格不自动重发。兼容扩展不可用时才等待自然结束，不将下一轮排队冒充当前轮次 steer。
- `/t doubao` 通过 ACP `session/list`（带短期内存缓存与刷新）列出云端 Doubao 会话，按 `doubaoSessionId + cwd` 接管与恢复；`/t archive` 调用 `doubao delete <sessionId>` 删除。

## 协议与生命周期

- **进程与握手**：每个活跃 BridgeSession 对应一个 `doubao acp serve -C <cwd>` 子进程（可选附带 `--model` / `--effort`，权限模式统一在建连后经 ACP `session/set_mode` 同步）；复用 `doubao login` 本机凭据（`authMethods: []`），未登录时透出明确引导运行 `doubao login`。
- **POSIX `stdin` 管道兼容与单例锁复用**：真实 `doubao` CLI 要求 `stdin` 为 terminal、POSIX `pipe`（`S_IFIFO`）或 regular file，会拒绝 Node.js `child_process` 默认通过 `socketpair()` 创建的 `S_IFSOCK`。因此共享 `AcpClient` 为 Doubao 开启 `stdinPipe: true`（在 POSIX 平台通过临时 FIFO 与后台 feeder 桥接真正的内核 `S_IFIFO`，并在目标进程提前退出时立即清理 feeder、透传真实退出码，同时继续丢弃 `stderr` 避免泄露凭据）；`listDoubaoModels`、`listDoubaoSessions` 与 `archiveDoubaoSession` 同样经 `doubaoAcpSteeringOptions` 解析到同一套 `c<hash>-` 私有运行时二进制（以 `stdio: ['ignore', 'pipe', 'pipe']` 或 `stdinPipe: true` 运行），避免未打补丁的 `dcli-` 二进制与运行中的 `c<hash>-` 共享 `--type=service` 在 `~/.local/share/doubao_cli/` 单例锁上冲突超时。
- **新建与恢复**：首次对话调用 `session/new` 获取原生 UUID `sessionId`、当前模式与可用 `configOptions`；已有 `doubaoSessionId` 时调用 `session/load`（要求 `cwd` 与创建会话时一致），并在注册 turn listener 前屏蔽 `session/load` 触发的历史 `session/update` 回放，避免旧消息重新流向当前卡片。
- **跨设备云对话同步**：Native `createRealChatApi` 本已有常驻云消息推送与 `sync.follow`，旧 ACP 仅在本端 prompt 内转发，导致远程继续和本地 SSE 超时后工具进展不可见。`acp-cloud-follow.ts` 把同一云对话的消息、工具快照和完成回执接回 ACP；`opened` 本地等待超时使用原 transport 参数、原 local_message_id 与 unique_key 调用 `followMain` 同键 recovery，不再次构造业务 prompt；同步接续最多两次，耗尽透出失败而不无限显示执行心跳；原异步任务保留其 async resume。空闲时远程消息创建只读观察轮次，由 Host 记账、Bridge 原卡片流程接管，不额外发送业务 prompt。Bridge 重启复用独立 Host，Host/整机重启后仅为当前已绑定 Doubao 历史重新 load 云观察者；用户新消息和工具更新通过原事件路径显示，load 历史以 tracker 基线去重；记录云 order 与末轮稳定消息签名（排除本地 sessionId/turnId），重启仅补停机期间新增/改变的消息，旧历史不泛洪。原生 cloud sync 的异步 message service 先 await，再 fetch/follow；常驻增量轮询补偿推送缺口。仅 `/stop` 显式中断（远端观察轮走既有 break-stream/organizer terminate），停机只断开观察连接。
- **Bridge出口跨轮去重**：Provider 按原生会话隔离持久化已显示云 `messageId` / `toolCallId`。新的被动轮重复发送已完成工具或已有答案时抑制重复，未完成到完成与真正新消息仍发送；同一个 durable turn 重启仍能恢复原卡片。升级前已有工具结果以该聊天本地历史建立基线，不依赖更换正在运行的 Native 进程。全是旧消息的被动轮只确认收口，不另建空状态卡。无原卡的被动接续在第一条真实新文本/工具出现前缓存元信息、按钮和心跳，旧plan不算新内容，不能提前调用消息启动入口；正常用户输入及已有卡的重启续接不受影响。
- **历史去重边界**：云消息签名排除本地 `sessionId` / `turnId` 与补充时间戳，并递归稳定排序字段后压为紧凑 128-bit 指纹（`v2:<status>:<hex>`，单会话 checkpoint 最多保留 200 条、体积控制在 ~15 KB 内，避免写爆 Doubao `ShellAPIStorage` 触发 `storage_error=4`）；同时向后兼容读取历史 JSON 签名记录。已交付终态消息的再次云刷新或补充字段不创建被动新轮，当前本地轮与空闲观察者共用已见消息基线；未完成到完成的真实更新仍转发。被动轮的卡片收尾与确认尚未完成时，Bridge 保留接续占有权，重试确认而不再整轮回放。
- **停止确认超时、设备信息超时与 `history-only` 安全复活**：Native 兼容补丁将停止确认超时 `h.e3` 从 5s 放宽到 12s（仍低于 Host 15s `cancelTimeoutMs`），并将 `getDeviceInfo` / `getSystemInfo` 的共享服务 IPC 超时从 2s 放宽到 10s（`getDeviceInfo` 自动重试一次）；`DoubaoAcpProvider` 在 `ensureSession` 建连阶段遇到 `getDeviceInfo` 超时或共享服务瞬断也会自动重试一次（此时未提交任何 prompt）。若会话仍因 `stop_unconfirmed` 落入 `history-only` 锁定，`session/prompt`、配置修改与 `_codelark/revive`（`/p acp`）会先核验本地无活跃轮次且云端对话/organizer 均已空闲（`sync.isCloudIdle()`），仅在确认云端空闲后自动清除 `acp:failed:*` 锁死标记并恢复原会话；若云端仍在执行或校验失败则保持 fail-closed 拒绝，防止双执行。
- **Native模块作用域**：正常轮 `Q` 与空闲云观察 router 不在同一打包模块；纯签名/终态判定 helper 必须定义在正常轮模块本地，不能引用 router 闭包变量。否则 chat 事件总线吞掉 ReferenceError，正常卡仅剩用户输入，完成后云轮又生成第二张卡。回归须独立执行 Q，不注入模拟的全局 helper；真实验收同时覆盖 ACP 本端 prompt 与异端云跟随。
- **实时流式事件**：`agent_message_chunk` 映射为正文流、`agent_thought_chunk` 映射为思考状态、`tool_call` / `tool_call_update`（含 diff patch 渲染）映射为工具块、`plan` 映射为任务列表更新。工具折叠标题优先显示输入的 `description`，保留原技术 kind、输入与结果；缺少描述时再使用动作/文件等兜底标题。
- **权限审批**：`normal` / `plan` 模式下 `session/request_permission` 经由 `PendingPermissions` 路由到 IM 审批卡片；`yolo`（`bypass_permissions`）模式下直接自动选择 `allow_always` / `allow_once` 放行。
- **steer 兼容层（Linux x64）**：`acp-steering-patch.ts` 校验已安装 Native JS 精确锚点，把完整运行时复制到 CodeLark 私有目录，以独立 socket 名称启动共享 JS service，绝不覆写已安装 CLI。通过 Native 内部消息通道路由 session/sandbox 与稳定消息 ID，在工具结果边界注入用户指令并返回回执；保留真实工具内容和错误状态，移除仅会覆盖文本的结构化渲染字段。取消/终态清理未送达项，不自动重投不确定请求。锚点不匹配或不支持平台时回退无中断排队。
- **瞬态错误自动续接**：遇到 `429` / `resource_exhausted` / `710022004` / `710012007`（容量/限流）或 `unavailable` / `http/2 stream closed` / `error code 710020702`（Doubao `SSE_GATEWAY_ERROR`）等瞬态错误且无未完成工具或挂起审批时，自动在同原生会话发起最多 2 次续接，明确提示不要重复已完成操作；若存在未完成工具或挂起审批则严格 fail-closed 不自动重试。
- **镜像边界**：与 `cursor:acp` 一致，Doubao ACP 实时事件直连流式卡片，不注册后台本地文件 mirror；Bridge 停止时仅 detach 独立 Host，保留原生观察/执行连接；`/clear` 才主动关闭绑定的受管 ACP 子进程。

## 配置与存储契约

- `config.toml`（v2）：`[runtime.doubao]` 支持 `model`（默认 `""`）、`provider`（固定 `"acp"`）、`mode`（`"normal" | "plan" | "yolo"`，默认 `"normal"`）、`reasoning_effort`（`"" | "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"`，默认 `""`）。
- `sessions.json`：`runtime.activeRuntime = "doubao"`，并在 `runtime.doubao` 中持久化 `sessionId`、`cwd`、`provider: "acp"`、`model`、`mode`、`reasoningEffort`。启动存储迁移按完整运行时集合识别活跃运行时，保留 Doubao/ZCode 原生身份，不回落 Codex 清理；重复启动不得删除原会话 ID。冷启动观察恢复依赖这份身份，只调用 `session/load`，不发送业务 prompt。
- `channel-chats.json`：`runtimeBridgeSessionIds.doubao` 记住每个聊天独立的 Doubao BridgeSession。历史故障导致原生身份丢失时，恢复前须核对 Native `acp:session:<id>` 的云 `conversationId` 与该聊天历史的用户指令、工作阶段连续对应；仅 Host 已连接或两处原生 UUID 相同不等于恢复到正确工作对话。后起告警/临时分支不替代完整工作历史；修正只重载目标空闲观察者，不重发历史指令，也不删除分支成果。
- Operator UI、`/set`、`/current` 和 `codelark setup` 向导（自动探测 `~/.doubao` / `~/.local/share/doubao_cli`）均原生支持 Doubao 配置与会话管理。

## 模块结构

- 共享 ACP 客户端：`src/runtime/acp/client.ts`（同时被 `src/runtime/cursor/acp-client.ts` 与 Doubao 复用）
- Doubao ACP Provider：`src/runtime/doubao/acp-provider.ts`
- 模型列表解析与模糊匹配：`src/runtime/doubao/models.ts`
- 会话列表缓存、查询与删除：`src/runtime/doubao/session-index.ts`

## 测试覆盖与验收边界

- 单元测试覆盖 `DoubaoAcpProvider` 协议交互（流式正文/思考/工具/计划、跨进程 `session/load` 历史回放抑制、热更新 mode/model/effort、权限审批与 yolo 自动放行、取消与重试）、`models.ts` 日志混杂 JSON 解析、`session-index.ts`、`json-schemas.test.ts`、全部 IM 命令/TOML/Operator UI/setup-wizard 配置链路。
- 本地子进程 E2E（`src/__tests__/e2e/local-process/doubao/doubao-acp.e2e.test.ts`）通过真实 stdio JSON-RPC 子进程验证 `AcpClient` + `DoubaoAcpProvider` + `processMessage` 全链路。
- 若涉及飞书客户端卡片视觉表现的最终验收，仍需在隔离测试群进行真实端手测。
