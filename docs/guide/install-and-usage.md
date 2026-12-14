# CodeLark 安装与使用指南

## 安装

CodeLark 不接管 `~/.codex`、`~/.claude-code`、`~/.claude-code-router`、`~/.kimi-code`、`~/.cursor` 或 `~/.zcode` 的模型供应商配置。Codex CLI、Claude Code、CCR、Kimi Code、Cursor Agent、ZCode 或 API 登录态仍按你的本机环境自行准备；CodeLark 只保存自己的配置和桥接状态。Cursor Agent 可通过 [Cursor 官方安装入口](https://cursor.com/install) 安装，并需先在本机终端完成登录。

```bash
# export OPENAI_API_KEY=sk-xxx
npm install -g codelark
codelark run
```

## 自动检查更新

Bridge 每个本地自然日最多检查一次 npm 最新版本。检查由当天收到的第一条飞书消息触发，但版本查询和提示卡投递都在消息处理链路之外执行，不会延迟这条消息进入会话。

- “立即更新并重启”会在后台执行全局 npm 安装，然后停止并重新启动 CodeLark；它不执行 git pull、项目构建或测试。
- “忽略此版本”会停止提示这个版本，直到 npm 发布更高版本。
- 卡片保留可复制的手动命令：`npm install -g --yes codelark && codelark stop && codelark start`。
- 升级提示卡和一键升级后的完成卡会显示「本次更新」。提示卡读取 npm 最新版本的摘要，完成卡读取实际安装版本的摘要。旧版 Bridge 的提示卡可能没有摘要，升级重启后仍可在完成卡看到。

发版时，在 `package.json` 的 `codelarkHighlights` 数组里用简短的中文纯文本列出本版亮点。摘要不限制条数或单条长度，但所有条目共用一个正文区块。飞书卡片渲染器会截断超过 600 个 UTF-16 代码单元的区块正文，撰写时请给项目符号、换行和 Markdown 转义留出余量，详细说明写入[更新日志](release-notes.md)。缺少有效摘要时保留原有卡片，不额外请求发布说明。

检查状态保存在 `~/.codelark/version-check.json`，Bridge 启动时读取一次，之后在进程内缓存；不会因为每条消息反复读取文件。自动更新日志写在 `~/.codelark/logs/version-update-*.log`。

## 前置条件

- 本机已经可以运行 `codelark`。
- 本机已有可用的 Codex、Claude Code、Kimi Code、Cursor Agent、ZCode 登录态或对应 API 凭据。
- 本机 PATH 中已有 `tmux` 命令；如果没有，`codelark setup` 会按平台说明将执行的命令并帮助安装，具体行为见下方平台说明和首次配置步骤。
- 已创建飞书/Lark 自建应用并拿到 `App ID` / `App Secret`，或允许向导通过开放平台扫码创建机器人配置。
- 飞书应用已启用机器人、权限、事件订阅和长连接。详细步骤见 [平台配置指南](platform-setup.md)。

### Windows 的 tmux 支持

Windows 推荐使用原生 psmux，不使用 WSL。psmux 基于 Windows ConPTY，并提供 `tmux.exe` 兼容命令；CodeLark 的本地 TUI、Kimi runtime、session 复用和输入状态机都走这条路径。Windows x64 是主要支持目标，psmux 同时提供 ARM64 构建。

`codelark setup` 检测不到 `tmux.exe` 时会直接调用 WinGet 安装 psmux，不再额外询问一次确认。安装成功后，向导会把 WinGet command links 加入当前进程 PATH 并立即复检，不要求为了完成本次 setup 重启终端。

```powershell
winget install psmux --accept-package-agreements --accept-source-agreements
```

安装完成后重新打开 PowerShell 或 Windows Terminal，再验证：

```powershell
tmux -V
tmux new-session -d -s codelark_check
tmux has-session -t codelark_check
tmux kill-session -t codelark_check
```

若 `tmux` 仍不在 PATH，先重开终端；不要为此改用 WSL 内的 tmux，因为 Windows bridge 和 WSL 会拥有不同的进程、路径与用户环境。

### macOS 和 Linux 的 tmux 安装

macOS 缺少 tmux 时，向导会先展示安装步骤并询问确认。已有 Homebrew 时直接运行 `brew install tmux`；没有 Homebrew 时先运行 Homebrew 官方交互式安装脚本，再使用对应的 `/opt/homebrew/bin/brew`（Apple Silicon）或 `/usr/local/bin/brew`（Intel）安装 tmux。安装子进程继承当前终端，Homebrew 需要系统权限时可以正常要求用户输入 macOS 登录密码。

Linux 会依次识别 `apt-get`、`dnf`、`yum`、`pacman`、`zypper` 和 `apk`，展示与当前发行版匹配的命令后再询问确认。普通用户执行时，包管理器命令通过交互式 `sudo` 运行，密码提示直接显示在当前终端；root 用户不会额外调用 `sudo`。向导不会使用 `sudo -n`、吞掉错误或在失败后假装 tmux 已可用。

自动安装任一步失败时，错误消息会保留失败步骤、退出状态和整组可复制的手动命令。未识别包管理器时不猜测发行版，改为提示手动安装。

## 首次配置

推荐先运行交互式向导：

```bash
codelark setup
```

向导会依次完成：

1. 检查 `tmux` 是否可用；缺失时展示平台安装计划。Windows 直接安装 psmux；macOS/Linux 先询问确认，并允许安装器在当前终端请求密码。
2. 选择飞书机器人配置方式。
3. 复用 `~/.codelark` 已有配置、扫码创建新 App，或粘贴 `App ID` / `App Secret`。
4. 按本机环境推荐默认 runtime。
5. 选择默认工作目录。
6. 可选设置飞书用户 open_id 白名单。
7. 可选安装 `codelark`、`condition-monitor` 和官方 `lark-doc` skills。`codelark` 覆盖飞书消息、附件、问题卡片、自动化卡片和 Agent 通讯；`condition-monitor` 用于在外部条件满足时向指定群聊或 Agent 只发送一次通知；官方 `lark-doc` 通过 `npx skills add ...` 单独安装。

两个 CodeLark 内置 skills 都随 npm 包发布。向导首次安装它们；无论使用内置更新还是手工升级 npm 包，新版本都会在下一次 Bridge 启动时检查并带锁同步本地 skills，补齐缺失项、替换旧内容、恢复可能中断的旧备份，并清理 `codelark-question`、`codelark-auto` 旧目录。这一步在“已经运行”的快捷返回前也会执行；同步失败会明确终止本次启动，不再带着旧 skill 报告成功。用户自己的 skills 和单独安装的官方 `lark-doc` 不在内置同步范围内。

版本更新 worker 和源码 hot-update 都在停止现有 Bridge 前显式更新内置 skills；失败时不会继续执行重启。已加载旧 skill 的模型会话仍可能保留旧上下文，新会话会读取同步后的指引。手动刷新可运行：

```bash
codelark install-skills codelark condition-monitor
```

配置完成后，向导会通过机器人信息接口获取当前 bot 的 `open_id`，并在终端结束页输出一个直接打开机器人私聊的飞书/Lark AppLink。该链接只展示给当前运行向导的用户，不会主动向 allowed users 群发教程。进入私聊后发送 `/new` 新建聊天，普通消息会透传给 agent；特殊键使用 `/tmux <C-c>`、`/tmux <Esc>` 或 `/tmux <Enter>`，卡住时可用 `/tmux-screen` 查看终端屏幕，并可把卡片标题栏的 Bridge ID 交给本地 Codex 排查。

若机器人信息接口暂时不可用，向导仍会保存配置并完成，不会把私聊链接失败误报为安装失败；此时可直接在飞书/Lark 中搜索机器人名称进入私聊。

在 macOS/Linux 上，如果用户拒绝向导安装 tmux，向导仍会保存配置，并为 Codex、Claude 选择无需 tmux 的后备运行方式。Kimi Code 需要 tmux，因此要在安装 tmux 后再使用。Windows 不显示这次额外确认，而是直接通过 WinGet 安装 psmux；任何平台安装失败时，向导都会保留错误和手动命令，不会伪装成已具备 tmux。

机器人配置方式有三种：

- 使用现有 CodeLark 配置：从 `~/.codelark/config.toml` 加载已有 `App ID` / `App Secret`；首次遇到旧版 `config.json` / `config.env` 时会迁移到 TOML，不会读取用户 HOME 下的 `~/.lark-cli`。
- 扫码创建：通过飞书/Lark 开放平台扫码创建 App，`App ID` / `App Secret` 直接来自扫码返回结果。
- 手动引导：直接粘贴飞书开放平台里的 `App ID` 和 `App Secret`。

保存 App 配置后，向导会检查全局 lark-cli 环境（`~/.lark-cli`）是否已包含 CodeLark 所需的用户授权；缺失时对全局环境发起用户 OAuth 授权扫码。授权只追加到全局环境当前绑定的 App 上，CodeLark 不会修改你已绑定的 App。

默认 runtime 推荐规则：

- 有 `~/.codex`：推荐 Codex。
- 没有 Codex 但有 `~/.claude-code-router`：推荐 Claude Code Router，并使用 `ccr`。
- 没有前两者但有 `~/.claude-code` 或 `~/.claude`：推荐 Claude Code。
- 没有前三者但有 `~/.kimi-code`：推荐 Kimi Code（需要 tmux）。
- 没有上述配置但有 `~/.cursor`：推荐 Cursor Agent（需要 tmux）。
- 都没有：默认 Claude Code，后续可在向导或 IM 命令里切换。

向导会写入：

```text
~/.codelark/config.toml
~/.codelark/config/sessions/<session-id>.toml
~/.codelark/config/channels/<channel-id>.toml
```

`config.toml` 是全局主配置；Session 和 Channel 级持久化覆盖使用同一套 TOML shape 写入 `config/sessions/` 与 `config/channels/`。旧 `config.json` / `config.env` 只作为 v1 迁移输入，迁移成功后会归档，不再作为运行时配置来源。

## 启动

打开本地工作台并启动 bridge：

```bash
codelark run
```

只启动后台 bridge：

```bash
codelark start
```

常用本地命令：

```bash
codelark run
codelark status
codelark --version
codelark url
codelark start
codelark stop
```

`codelark --version`（或 `codelark -v`）输出当前安装版本；CLI 帮助页和 Web 工作台侧边栏也使用同一个安装包版本。

`codelark run` 启动 bridge 前不再初始化任何私有 lark-cli 运行环境：CodeLark 对全局 lark-cli 环境（`~/.lark-cli`）零写入，只会执行一次只读的 `lark-cli auth check` 诊断；缺少用户授权时打印警告提示运行 `codelark setup`，不会阻断启动。manager 和 daemon 进程入口都会清除旧版本遗留的私有 lark-cli 环境变量与 shim PATH，因此通过 supervisor 直接启动 daemon 也遵循同一合同。

生产 bridge 的云文档评论建群路径直接走机器人 OpenAPI，不要求模型或用户手动执行 `lark-cli`；agent（如 lark-doc skill）需要 lark-cli 时直接使用 PATH 上的系统 lark-cli，即全局 `~/.lark-cli` 环境。旧版 `codelark open` 仍作为兼容别名可用，但文档和脚本统一使用 `run`。

默认工作台地址：

```text
http://127.0.0.1:4781
```

## 飞书应用配置

飞书侧至少需要完成：

1. 在飞书开放平台创建自建应用，记录 `App ID` 和 `App Secret`。
2. 启用 Bot 能力。
3. 添加消息发送、消息读取、卡片读写、消息更新、云文档评论写入等权限。
4. 发布版本并由管理员审批。
5. 启动 CodeLark bridge。
6. 在事件订阅里选择长连接。
7. 添加 `im.message.receive_v1`、`drive.notice.comment_add_v1`、`im.chat.member.bot.deleted_v1`、`im.chat.disbanded_v1` 事件和 `card.action.trigger` 回调。
8. 再次发布版本并审批。

如果 `CODELARK_FEISHU_ALLOWED_USERS` 为空，所有能给机器人发消息的人都可以使用该 bot。需要收紧访问时，填写飞书用户 open_id 列表。

云文档评论能力除事件订阅外，还需要文档评论写入权限。缺少 `docs:document.comment:create` 或 `docs:document.comment:write_only` 时，bridge 可以收到评论事件，但无法写回评论或添加 `Typing` 表情。

## 本地工作台

工作台主要用于：

- 查看 UI 和 bridge 是否运行。
- 在侧边栏确认当前 CodeLark 版本。
- 配置飞书通道实例。
- 测试飞书凭据和连通性。
- 查看本地 Codex / Claude Code / Kimi Code 会话。
- 查看 CodeLark Bridge 会话和聊天绑定。
- 查看会话历史。
- 把已经发过消息的具体群聊或单聊切换到目标会话；未知新聊天始终先建立自己的独立临时会话。
- 查看日志和诊断信息。

![CodeLark 工作台](../assets/readme/showcase-workbench-card.png)

## Windows bridge 自启动

Windows 主机可以把 bridge 注册为开机启动任务。UI 仍然按需通过 `codelark` 或 `codelark run` 打开。

```powershell
codelark autostart status
codelark autostart install
codelark autostart uninstall
```

`install` 和 `uninstall` 需要在管理员 PowerShell / 终端中执行。安装时会要求输入当前 Windows 登录密码，用于创建系统任务计划程序任务。自动启动只拉起 bridge，不会自动打开 Web 工作台；手动再次运行 `codelark` 会先停止已有 UI server，再从当前安装包启动新的 UI，bridge 仍按现有交互选择复用或重启。

## 凭据快速验证

写入配置或在 setup 中粘贴飞书凭据后，可以用下面的请求快速确认 App ID、App Secret 和站点域名是否匹配：

```bash
curl -s -X POST "${DOMAIN}/open-apis/auth/v3/tenant_access_token/internal" \
  -H "Content-Type: application/json" \
  -d '{"app_id":"...","app_secret":"..."}'
```

`DOMAIN` 飞书版通常是 `https://open.feishu.cn`，Lark 国际版通常是 `https://open.larksuite.com`。预期响应包含 `"code":0`；如果不是，先检查 App ID、App Secret、站点和应用是否已创建完成。

## IM 中的基础使用

把机器人拉进飞书会话或直接私聊机器人后，建议先完成一次最小工作流：

1. 发送 `/new`，为任务创建独立群聊。
2. 直接发送任务；需要确认运行状态时发送 `/tmux-screen`。
3. 继续发送普通消息追问，或用 `/clear` 在当前群开始新对话。
4. 已有本地会话则发送 `/t`，从卡片中选择并接管。

为避免飞书长连接恢复时重新投递历史指令，消息到达 Bridge 时如果距其飞书发送时间已超过 5 分钟，CodeLark 会引用原消息提示这是重新投递，但不再执行指令或交给模型。5 分钟以内的正常消息不受影响。

完整示例见 [5 分钟上手：日常工作流](daily-workflow.md)。会话 attach/detach、agent 切换和配置继承见 [会话与配置工作流](session-workflows.md)。

## 数据和日志

CodeLark 自有数据位于：

```text
~/.codelark
```

常见文件：

- `config.toml`：全局主配置。
- `config/sessions/`：当前会话级持久化覆盖，例如工作目录、模型、权限设置和 tmux 显式绑定。
- `config/channels/`：Channel 级持久化覆盖。
- `data/sessions.json`：Bridge 会话。
- `data/channel-chats.json`：IM chat 到 Bridge 会话的绑定。
- `data/messages/`：Bridge 消息缓存。
- `logs/`：bridge、UI 和启动器日志。
- `runtime/`：运行状态、PID、端口等临时状态。

Codex 自己的会话数据仍由 Codex 管理，CodeLark 只读取必要的 session index 和 JSONL；Claude Code、Kimi Code 同理：

```text
~/.codex/sessions/**/*.jsonl
~/.kimi-code/sessions/wd_*/session_*/agents/main/wire.jsonl
```

遇到启动、消息收发、权限或卡片问题时，见 [排障指南](troubleshooting.md)。
