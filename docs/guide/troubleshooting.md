# 排障指南

本文合并排障步骤和常见问题。遇到问题时，先确认本地 bridge 是否运行，再区分是飞书长连接收不到事件、runtime 没有输出，还是 CardKit 刷新失败。

## 桥接服务无法启动

**现象**：从本地工作台启动 bridge 失败，或者 daemon 启动后立即退出。

**排查步骤**：

1. 运行本地 doctor 脚本，或查看工作台日志定位问题。
2. 确认已安装 Node.js 24+：`node --version`。
3. 确认 Codex CLI 可用：`codex --version`。
4. 确认配置文件存在：`ls -la ~/.codelark/config.toml`。
5. 查看 `~/.codelark/logs/` 下的启动错误日志。

**常见原因**：

- `config.toml` 缺失或内容无效。打开本地工作台并保存一份有效配置；旧版 `config.json` / `config.env` 会在启动迁移后归档。
- Node.js 未安装或版本不正确。安装 Node.js 24+。
- 端口或资源冲突。检查是否已有另一个 bridge 实例正在运行。
- bridge 实例已经死亡，但是 PID 文件仍然存在。可以先尝试 `codelark stop`，仍失败时手动删除 `~/.codelark/runtime/bridge.pid` 后重新启动。

### `codelark run` 后 bridge 启动失败

先查看：

```bash
codelark status
```

再打开工作台日志页，确认飞书凭据、Codex / Claude Code / Kimi Code 登录态和本机 Node.js 版本。日志目录通常在：

```text
~/.codelark/logs/
```

## 收不到消息

**现象**：bot 在线，但不会回复消息。

**排查步骤**：

1. 查看 `~/.codelark/logs/bridge.log` 中最近的 JSONL 日志；优先筛选 `level` 为 `ERROR` 或 `WARN`，再看 `msg` 里是否有 `ws client` 或 WebSocket 连接错误。如果有，说明 bridge 没有连上飞书长连接服务器。
2. 查看 `~/.codelark/logs/bridge.log` 中是否有 bot OpenID 相关日志；如果没有获取到，通常是 bot 配置有误，可以用 `codelark setup` 重新配置。
3. 查看 `~/.codelark/logs/bridge.log` 中是否有消息事件日志；结构化日志可重点看 `event`、`channel`、`chat`、`message`、`msg` 字段。如果没有，很可能是飞书 bot 没有添加对应事件回调，或当前应用版本还未发布/审批生效。到飞书开发者后台添加事件与回调后重新发布应用。
4. 如果是在群聊中，尝试 @bot 发送消息，确认是否可以正常回复。`@bot /require-at off`（也支持 `/require_at`）关闭当前绑定会话的 @bot 要求，其他会话不受影响。
5. 检查配置中的 allowed user IDs。如果已设置，只有列表中的用户可以交互。

### 飞书配置检查清单

- 飞书应用是否已发布并审批。
- Bot 能力是否已启用。
- 长连接事件订阅是否保存成功。
- `im.message.receive_v1`、`drive.notice.comment_add_v1`、`im.chat.member.bot.deleted_v1`、`im.chat.disbanded_v1` 是否已添加。
- `card.action.trigger` 回调是否已添加。
- 云文档评论回复是否缺少 `docs:document.comment:create` 或 `docs:document.comment:write_only` 权限。
- bridge 是否正在运行。

## 权限或用户限制不符合预期

默认 `CODELARK_FEISHU_ALLOWED_USERS=` 为空，表示不做用户白名单限制。要限制用户，设置为飞书 open_id 列表：

```bash
CODELARK_FEISHU_ALLOWED_USERS=ou_xxx,ou_yyy
```

修改后重启 bridge：

```bash
codelark stop
codelark run
```

如果用户在白名单内仍无法交互，优先检查日志里识别到的 open_id 是否和配置一致。飞书 user id、union id、open_id 不是同一个值。

## 很久没有回复/流式卡片很久没有更新

- 群聊如果太多，先尝试解散不再使用的群聊并重启 bridge。
- 如果不是 `yolo` mode，可能是 agent 卡在权限确认上。可以先用 `/` 查看当前 mode，再按任务风险决定是否用 `/mode yolo` 或 `/m yolo` 切换。
- 使用 `/tmux-screen` 查看本地 agent 的真实终端状态；如果当前 TUI 已退出，可发送 `/p tmux` 重启。
- 如果卡片已经进入终态但没有追加新的纯文本消息，先看卡片上是否已有最终内容和终态 reaction；当前实现会在最终更新失败但已有卡片内容时保留卡片，避免重复发送 fallback 文本。

### tmux 更新后本地 agent 无法启动

tmux 服务端会长期驻留；更新磁盘上的客户端不会自动升级已运行的服务端。CodeLark 会用 `capture-pane` 探测兼容性，并在新客户端无法读取旧服务端时自动选择本机兼容的 tmux 可执行文件，不会终止已有 sessions。

如果本机没有兼容客户端，错误卡会明确显示 `tmux client/server version mismatch` 和实际 stderr，而不会误报 session 已退出。可用卡片中的诊断命令核对；需要手工确认时运行 `tmux -V` 和 `tmux display-message -p '#{version}'`，分别查看客户端与服务端版本。

## 飞书流式卡片不可用

**现象**：飞书只收到最终普通消息，或者已经开启流式卡片但卡片没有出现。

**排查步骤**：

1. 查看 `~/.codelark/logs/bridge.log`；日志是一行一条 JSON 的结构化 JSONL。
2. 搜索飞书错误 `99991672`，或筛选 `level=ERROR/WARN` 后查看 `msg` 和飞书响应字段。
3. 如果错误提到 `cardkit:card:write`、`cardkit:card:read` 或 `im:message:update`，补充对应权限并发布新版本。
4. 新版本审批通过后，重启 bridge。

即使权限正确，Codex SDK 也通常不是逐字 token 流；飞书流式卡片主要展示 thinking、工具进度和最终答案更新。

### 流式卡片没有逐字输出

这是当前预期行为。飞书卡片的 `streaming_mode` 控制 CardKit 打字机展示效果，但 CodeLark 的主要投递机制是本地 desired state 合并、投递计划和 CardKit 刷新。当前 Codex SDK 事件通常在 assistant 消息完成时给出最终文本，所以用户更常看到 thinking、工具进度、状态和最终答案阶段性更新，而不是 token-by-token 输出。

如果卡片完全不更新，再看 `~/.codelark/logs/bridge.log` 中这些日志：

- `Streaming sync plan`
- `cardElement.content:*`
- `card.batchUpdate:*`
- `card.update:streaming_refresh`
- `Streaming card perf summary`

## Bridge 很卡，但主机内存看起来充足

容器中的 `free`、`nproc` 可能显示宿主机资源；先核实际 CPU 和内存配额。cgroup v2 查看 `cpu.max`、`cpu.stat`、`memory.max`、`memory.current`；v1 查看对应 cpu/memory 控制器的 quota、period、stat 和 limit/usage。CPU quota 除以 period 才是可用核数。

同时对照 Bridge 日志中的 `perf.event_loop.stall` 和 `perf.feishu.request`。本机事件循环持续停顿时，飞书请求超时也可能来自本地无法及时处理响应，不能直接归因飞书网络。若 `cpu.stat` 的节流周期持续增长，且 Bridge 的 `/proc/<pid>/schedstat` 显示大量调度等待，应限制本地验证/计算任务的总并行 CPU 使用，为交互进程保留余量。设置启动器及现有子进程的 CPU 亲和性可以让后续子进程继承；单独降低 nice 值不能保证在共享 quota 下留出 CPU。先核进程与任务归属并保存原设置，不凭父进程为 1 就杀掉后台任务。

## Cursor ACP 提示上一轮尚未确认结束

这表示独立 ACP Host 仍拥有上一轮执行权。Bridge 重启或暂时断连不会结束 Cursor/豆包的原生轮次；接管查询超时也不等于任务失败。CodeLark 保留原轮次归属并自动重新接管，期间 `/loop` 不提交下一轮、不累计原生任务失败次数。原轮在断连期间完成时，仍会恢复其完成结果和卡片。

人工新消息会先请求取消仍在运行的原轮，收到取消确认后再提交一次。无需删除 socket、清空会话或反复发送相同输入。若持续无法接管，检查 ACP Host 的连接和上述 CPU 节流/事件循环日志；恢复传输不应靠放开并发执行保护来实现。

## 命令被当成 slash 命令

发送以 `/` 开头的普通文本时，在前面多加一个 `/`：

```text
//status
```

这会把 `/status` 作为普通消息发给 Codex / Claude Code / Kimi Code，而不是执行 CodeLark 命令。

## 本地会话找不到

`/t` 依赖本机 runtime 会话索引。排查顺序：

1. 确认当前 runtime 是否正确：`/runtime codex`、`/runtime claude`、`/runtime kimi` 或 `/runtime cursor`。
2. 发送 `/` 确认当前 agent 和工作目录是否符合预期。
3. 在本机确认 Codex / Claude Code / Kimi Code 已经产生过会话。
4. 在工作台查看本地会话列表和 bridge 日志。

Cursor Desktop 对话能列出但发送失败时，在 Cursor 的 Beta 设置中确认已启用 `Allow CLI to access desktop agents`，并保持目标对话所在的 Cursor 窗口打开。CodeLark 不会把这类失败降级到 Cursor Agent tmux，因为那会产生另一条本地会话；重启 Cursor 后仍失败时，检查 `~/.cursor/desktop-bridge` 是否只有 live PID 对应的 discovery。

Cursor Desktop 的 transcript 导出可能只有工具调用，没有结果。CodeLark 的直接执行和镜像现在共用原生会话数据库的只读读取器，按 bubble 身份关联输入、完成状态与保留的输出，并观察 SQLite WAL 更新；不需要安装 Desktop 增强补丁。CLI 继续读取自己的 transcript，公开 provider 仍为 `tmux`。展开 Cursor 工具卡可查看保留的完整输出，超长内容按卡片容量分页。Cursor 已裁剪的 Read/Grep 等历史结果只显示保留的摘要，并注明“未保留完整原始输出”；不会把当前文件内容当成历史结果。旧版 Cursor 没有该数据库结构时仍兼容 transcript，结果完整性取决于其导出。

飞书流式卡片创建失败时，待发工具历史会保留，终态改由 IM 接口发送同样带折叠工具块的静态卡片，而不是普通 Markdown 富文本。分页恢复只推进已确认的页，重试复用页级 UUID；若静态卡片也失败，镜像投递保持待重试并记录错误。

如果本机路径是符号链接，CodeLark 会尽量同时识别原始路径和 realpath；仍找不到时，把 `/status` 和相关日志一起用于排查。

## 云文档评论无法回复

能收到 `drive.notice.comment_add_v1` 事件但不能写回评论时，通常是权限问题。检查：

- 飞书控制台是否添加 `docs:document.comment:read`。
- 是否添加 `docs:document.comment:create`。
- 是否添加 `docs:document.comment:write_only`。
- 新权限是否已经重新发布并审批。
- bridge 是否在审批后重启。

云文档转群聊使用机器人 IM 建群能力，创建请求会通过 `owner_id` 和 `user_id_list` 直接把评论用户加入新群；如果建群失败，检查 `im:chat:create`、`im:chat:create_by_user`、`im:chat:read`、`im:chat:update` 等机器人权限和应用发布审批状态。该流程不需要 `im:chat` 或 `im:chat.members:write_only` 做二次邀请。

## 卸载和清理

停止 bridge：

```bash
codelark stop
```

如需清理 CodeLark 本地数据，再删除：

```bash
rm -rf ~/.codelark
```

删除 `~/.codelark` 会移除配置、聊天绑定、会话缓存、日志和运行状态；不会删除 Codex / Claude Code / Kimi Code 自己的会话数据。


## 两个 Claude 群出现相同输出

先对照各群的 Bridge session、tmux 窗口、Claude session ID 和 JSONL 的用户消息。不同窗口共用工作目录时，目录里最新更新的日志不能证明属于当前窗口。修复后的新建流程会显式传入 `--session-id`，恢复用 `--resume`，绑定只接受目标窗口的明确 ID；JSONL 文件名与内容 ID 不符也不会绑定。

已保存的错误绑定不会仅凭目录自动“修正”。先保存配置和日志证据、暂停错误镜像，再用 `/t` 查看本地 Claude 会话，依据原始用户任务核实正确会话并接管；核对不会操作另一群仍在运行的窗口。旧窗口仅缺少启动 ID、原绑定记录完整且没有重复绑定时，下一条普通消息会自动恢复同一会话并继续发送，无需手动 `/p tmux`。正在运行的任务应先确认结束或明确停止；不要删除 JSONL，也不要直接清理同目录的其他 tmux 窗口。

如果日志提示“无法确认 Claude tmux 窗口的会话 ID”或“绑定不一致”，表示 CodeLark 拒绝猜测归属。保存的 ID、目标窗口和真实任务需先核对一致，再恢复镜像。代码升级本身不会更改远端机器中已错绑的配置。


## Claude 提示 Transcript saving is off

`inherited CLAUDE_CODE_CHILD_SESSION marker` 表示独立 Claude 进程误继承了启动者的子会话标记，导致记录不保存。CodeLark 会在服务和 Claude 启动边界清除该标记，也会清除存活 tmux server 传给新窗口的副本。已有窗口空闲且绑定记录可恢复时，下一条消息会自动重建并恢复该记录；任务执行中不自动中断，缺少可恢复记录时不会假装恢复成功。此前未保存的内容不保证存在于恢复后的会话中。
