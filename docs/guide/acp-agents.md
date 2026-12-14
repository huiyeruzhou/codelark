# Antigravity (agy) 与通用 ACP 框架接入指南

除了内置的 `codex`、`claude`、`kimi`、`cursor`、`zcode`、`doubao` 之外，CodeLark 现已把 **Google Antigravity CLI（`agy`）** 作为内置一等公民接入，并提供**通用 ACP 注册表与统一执行引擎**，让你无需改代码即可把任意兼容 ACP v1 stdio 协议的 Agent CLI（例如 OpenCode、Goose、Gemini CLI 或自研 Agent）注册进 CodeLark，在飞书、Web 工作台和持久化 `acp-host` 中无缝使用。

---

## 一、快速使用内置 Google Antigravity（`agy`）

### 1. 自动识别与安装向导

如果本机已安装 Antigravity CLI（默认路径 `~/.local/bin/agy` 或在 `PATH` 中）：

- 运行初始化向导时，CodeLark 会自动探测 `~/.local/bin/agy` 并将其纳入推荐运行时。
- 也可以在 **Web 工作台 → 配置 → Antigravity** 中查看与配置默认模型、默认模式（`normal` / `accept-edits` / `auto` / `plan` / `yolo`）和思考级别。

![CodeLark 配置页：Antigravity 默认值](/images/agy-runtime-config.png)

### 2. 在飞书群聊中切换与使用

在任意群聊或私聊中发送：

```text
/runtime agy
```

CodeLark 会把当前聊天切换到 `agy` 运行时，并为它保持独立的原生会话 ID 记忆（再发 `/runtime codex` 或 `/runtime claude` 切回时互不干扰）。

常用参数控制与原有运行时完全一致：

- `/model`：列出并切换 `agy` 账号当前可用模型（例如 `gemini-3.1-pro-high`、`claude-sonnet-4-6`）
- `/mode normal | accept-edits | auto | plan | yolo`：切换 Antigravity 执行与审批模式
- `/r low | medium | high`：设置思考级别（`thought_level`）
- `/t` / `/t <序号>`：浏览和接管 `agy` 原生会话历史

---

## 二、在 Web 工作台集中新增通用 ACP 框架

打开 Web 工作台左侧导航 **「ACP 框架」**（`/#acp-agents`），可以在一个集中页面完成框架的注册、编辑、环境变量配置、能力探测与删除。

![CodeLark Web 工作台：ACP 框架集中管理页](/images/acp-agents-workbench.png)

### 新增与配置步骤

1. **选择预设模板或从空白创建**：页面顶部提供 `Google Antigravity (agy)`、`Cursor Agent ACP`、`Doubao CLI ACP`、`OpenCode ACP`、`Goose ACP`、`Gemini CLI ACP` 一键预填按钮；也可以点击右上角 **「新增 ACP 框架」** 自定义填写。
2. **填写基础启动信息**：
   - **框架 ID**：唯一小写标识（如 `opencode`、`my-agent`），注册后可直接用 `/runtime <id>` 切换。
   - **启动命令与参数**：例如命令 `opencode`、参数 `acp`（支持多参数空格分隔）。
   - **强制使用 stdin pipe**：兼容部分在 POSIX 下严格要求 stdin 为管道而非 socketpair 的 CLI（例如 `doubao acp serve`）。
3. **选择审批与并发策略（内置保底）**：
   - **权限审批策略**：`prompt`（向飞书发送交互审批卡片）或 `auto_allow`（自动放行）。当目标 ACP Server 未声明模式列表时，`/mode normal` 与 `/mode yolo` 仍可作为 CodeLark 侧审批保底生效。
   - **Steer 并发策略**：`queue`（安全排队等待当前轮结束，推荐默认值）或 `concurrent_prompt`（在确认目标 CLI 支持并发 `session/prompt` 时开启，如 `agy`）。
4. **配置环境变量（自动脱敏与保留原密钥）**：
   - 在多行文本框按 `KEY=VALUE` 填写（如 `OPENAI_API_KEY=sk-...`）。
   - 所有配置落盘在 `~/.codelark/acp-agents.json`（强制 `0600` 权限，仅当前用户可读写）。
   - 回显到界面、API 响应与飞书命令回复时，值会自动脱敏为 `sk-***123`；再次编辑保存时只要未改写该脱敏占位符，CodeLark 会自动保留原明文密钥，不会覆盖丢失。
5. **点击「保存并探测」**：CodeLark 会执行一次真实 `initialize` 握手并尽力尝试 `session/new` 探测，将 `agentInfo`、`loadSession`、`session/list`、`configOptions` 与认证要求记录到**探测与能力快照**。

同时可以在 **Web 工作台 → 配置 → 通用 ACP** 中设置默认 ACP 框架 ID 与通用运行时默认值：

![CodeLark 配置页：通用 ACP 默认值](/images/acp-runtime-config.png)

---

## 三、在飞书中使用 `/acp` 与 `/runtime <id>`

### 1. 集中交互卡片

在飞书发送：

- `/acp`：打开 **ACP 框架中心** 卡片，查看已注册框架、当前激活标识、脱敏环境变量和探测状态。
- `/acp add`：打开集中新增表单卡片（填写 ID、名称、命令、参数、审批策略、Steer 策略、`stdinPipe` 与多行环境变量，提交后自动探测）。
- `/acp add <模板名>`：用预设模板预填表单（例如 `/acp add opencode`）。
- `/acp edit <id>`：打开该框架的集中编辑表单（环境变量自动以 `abc***xyz` 脱敏回显，未修改即自动保留原密钥）。

### 2. 一行流快捷注册与管理

对于熟悉命令行的用户，也可以直接用一条消息完成注册和探测：

```text
/acp add opencode opencode acp --queue --prompt
```

密钥建议在 Web 工作台的环境变量栏填写。聊天命令的原文会留在消息历史中，启动参数也会出现在框架列表里，请勿在这两处填写密钥。

支持的可选标志：

- `--prompt` / `--auto-allow`：设置默认权限审批策略
- `--queue` / `--concurrent`：设置 Steer 策略
- `--stdin-pipe`：开启 POSIX `stdinPipe` 兼容

其他常用子命令：

- `/acp probe <id>`：重新探测指定框架的能力快照与认证方式
- `/acp rm <id>`：从注册表移除指定框架
- `/runtime <id>`：直接切换到已注册的 ACP 框架（例如 `/runtime opencode`）

### 3. `/runtime <id>` 独立会话记忆

每个已注册 ACP 框架拥有独立的会话记忆键（`ChannelChat.runtimeBridgeSessionIds.acpAgents[id]`）：

- 在同一个群聊里执行 `/runtime opencode`、`...`、再 `/runtime goose`、再 `/runtime opencode` 时，CodeLark 会自动恢复你上次在 `opencode` 下的会话，而不会和 `goose` 或内置 `codex` / `agy` 混淆。
- 当配置或探测提示需要认证时（例如未登录的第三方 CLI），CodeLark 会返回清晰的中文提示并引导使用 `/acp edit` 或终端登录后重试。
- 未声明 `loadSession` 的框架可以在进程存活期间连续对话、切换其支持的模型和模式。进程关闭或启动配置变化后不能恢复原生上下文，CodeLark 会提示 `/clear`，不会自动创建替代会话并重发输入。
- 使用常驻 `acp-host` 时，bridge 热更新不会代答待审批请求；续接后仍需人工处理。直连模式不跨进程保留正在执行的任务。
