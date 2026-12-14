# Release Notes

## v0.7.0

发布日期：2026-12-15

### 豆包 CLI

- 发送 `/runtime doubao` 切换到豆包，使用 `/t doubao` 查看和接管云会话。在其他设备继续同一会话时，飞书也能跟进消息和工具进度。
- 运行中可追加指令。在兼容的 CLI 上，指令随下一次工具结果送达；不支持时排队到下一轮。部分限流和网关错误支持有限重试。

### Google Antigravity 与通用 ACP

- Google Antigravity CLI（`agy`）现为内置运行时。安装并登录后，发送 `/runtime agy` 即可切换，无需另外注册。
- 通过 `/acp` 或 Web 工作台的「ACP 框架」页注册、探测和管理其他 ACP 工具，再用 `/runtime <id>` 切换。各工具独立保留会话，支持的模型、模式和恢复能力取决于对应的 CLI。详见 [ACP 接入指南](acp-agents.md)。
- 使用常驻 `acp-host` 时，Bridge 重启后可以继续处理待审批请求。对不支持 `loadSession` 的工具，切换模型时尽量复用存活会话；进程退出后不会擅自新建会话并重发输入。

### Cursor 与任务自动化

- Cursor 支持中途补充指令并显示排队和送达状态。使用 `//compact` 在原会话压缩上下文，或用 `//goal <目标和完成条件>` 让任务持续推进。
- 新增 `/loop` 和 `/loop-until`，每轮结束后自动继续，支持设置带时区的截止时间。到点不再启动新一轮，已开始的任务可继续完成。短时间内连续失败会暂停循环，稍后自动恢复。
- `/then` 会在上一轮失败或中断后继续发送排队的指令，不重复发送已提交的输入。详见[日常工作流](daily-workflow.md)。

### 飞书卡片与会话恢复

- 引用回复显示原文，跨 Agent 消息保留来源。公式与表格在后台渲染；卡片翻页后，待办列表只保留在最新一张卡片上。
- 改善 ACP 断线和 Bridge 重启后的任务恢复，减少重复回放。`/stop` 可解除本地运行状态对切换运行时的阻塞。
- 改善 Codex 后端崩溃恢复与 CLI 升级后的同步，修复 Kimi Code 2.10+ 的项目信任提示和全屏模式下的会话识别问题。

### 升级卡片

升级提示卡和完成卡新增「本次更新」，展示版本亮点。从 `0.6.0` 一键升级时，旧版提示卡仍然只显示版本信息，重启后的完成卡即可看到摘要。之后发现带摘要的新版本时，升级前也能查看亮点。

### 升级

```bash
npm install -g codelark@0.7.0
```

## v0.6.0

发布日期：2026-11-26

`0.6.0` 将 Cursor Agent 统一收口为 ACP 协议流式执行（下线 Cursor CLI tmux 支持、保留 Cursor Desktop 接管，并将不支持 tmux 的 runtime 的 `/p tmux` 直接解释为 `/p acp`），新增群聊话题线程回复与卡片一键 Fork 会话，完善飞书公式与表格渲染，并集中加固 Codex、Claude Code 与 Kimi 2.4.0 的会话隔离和跨平台可靠性。

### Cursor ACP 收口与 Desktop 接管解耦

- Cursor Agent 统一使用 ACP 协议作为唯一公开 Provider：流式输出、工具活动、原生文件 diff、取消排空、控制通道切换与作用域确认命令均经由 ACP 协议完成，并在模式命令中明确回报当前活跃 Provider。
- 下线 Cursor CLI 的 `tmux` 执行路径：历史配置里的 `runtime.cursor.provider = "tmux"` 读取时自动归一为 `acp`；在 Cursor 会话中发送 `/p tmux` 会直接解释为 `/p acp`（不再启动 Cursor tmux TUI）。
- Cursor Desktop 接管与 `tmux` 彻底解耦：通过 `/t` 接管或已绑定的 Cursor Desktop 对话自动走 `CursorDesktopTransport`（保留消息 steer、Stop、模型选择与后台 mirror），`/p tmux` 不会破坏已绑定的 Desktop 对话。
- 加固 ACP 容错与恢复：瞬态故障与资源耗尽按上限退避重试并保留错误终态，空会话保留原生身份，工作目录切换后仍能跨 workspace 解析绑定输出；跨思考段/工具调用恢复正文时自动补齐段落换行，避免相邻回复粘连。

### 飞书话题、Fork 与卡片渲染

- 群聊回复默认保持在对应话题线程内，`/every` 等定时任务回复隔离在新话题并保留原线程目标；消息卡片支持一键 Fork 对话，覆盖 tmux 与 app-server runtime 以及飞书/Lark 双站点。
- 公式与表格渲染升级：简单公式保持行内可复制文本，复杂公式按受限尺寸渲染为图片并保留强调格式，含公式的表格整表渲染为图片并保留代码单元格内的竖线。
- 修复流式卡片吞空格与续接体验：按原始快照追加正文增量，保留单词间空格、纯空白分片、段落换行和代码缩进；修复重写答案跨页丢失、停止历史卡片重复正文与超大最终回复投递；续接旧卡冻结时清除残留的「停止」按钮，工具组先追加子面板再更新标题计数，并收紧工具详情预览上限（普通输入/输出 1200 字符 / 30 行 / 1500 字节，patch 2400 字符 / 60 行）以减少高频工具下的过早续接。
- 修正附件与技能同步行为：带行号的源码引用不进入附件上传，普通链接与图片展示保留前后文；冷启动自动检查并同步内置 skills，同步失败不再报告启动成功。

### Codex、Claude Code 与 Kimi

- Codex app-server：限制实时工具输出与恢复历史体积，补齐 resume 漏记提交对账，明确上游错误与 tmux 查看入口，并在交接会话前回收 bootstrap 进程树。
- Claude Code：新建进程显式指定会话 UUID，tmux/PTY 仅监听自身 ID 的 JSONL，修复共用工作目录时的输出镜像错绑；支持旧版 Claude tmux 会话自动升级与 Windows 粘贴重试。
- Kimi Code：适配 Kimi CLI 2.4.0 协议与生命周期变更，持久化延迟返回的 session id 并规范时间戳。

### 升级

```bash
npm install -g codelark@0.6.0
```

## v0.5.1

发布日期：2026-10-16

- 普通 Markdown 本地文件链接保留在正文，不再自动上传；只有 `![说明](图片路径)` 自动发送原生图片。此行为覆盖流式输出和最终回复。
- `/file <path>` 自动识别支持的图片扩展名，使用飞书图片消息发送；普通文件和大文件确认流程保持原有行为。
- 显式 `<clk-send>` 文件发送继续支持。详见[图片与文件说明](../product/message-attachments.md)。

- 修复 Windows tmux 初始化只结束 Codex 启动包装器、留下后台子进程和输出管道的问题；成功或失败都先回收本次 bootstrap 进程树，再交接会话。

```bash
npm install -g codelark@0.5.1
```

## v0.5.0

发布日期：2026-10-16

`0.5.0` 新增客服话题模式和通用附件输入，完善 Cursor Desktop 的原生控制与持续同步，并适配 Codex CLI 0.163.0。

### 客服群与附件

- 普通群和话题群均可用 `/customer on` 开启客服模式；追问沿多层回复链续接同一话题，不同话题隔离会话。是否需要 @ 机器人沿用群的 `/require-at` 设置。
- `/whitelist` 支持通过飞书 @ 选择器管理控制用户。空名单默认授权机器人创始人；普通客户可提问，控制命令、表单和按钮仅向管理员开放。
- 图片、文件和引用附件适用于普通会话与客服话题。引用文件会自动解析类型并下载，附件通过 `<local_attachments>` XML 和 Codex 原生图片输入交给模型，不再为附件额外创建 SDK 执行卡。
- 合并转发保留嵌套关系和资源信息。飞书不支持直接下载合并子消息资源时，尝试读取可访问的原消息；无法获取时明确保留附件信息和补发提示。
- 模型输出的本地 Markdown 图片、文件链接与 `<clk-send>` 均交付为真实飞书附件，兼容带空格和编码的路径；富文本图片的 width、height 字段不再被误报为不支持。

### Cursor Desktop 与 CLI

- `/t` 可接管并继续 Cursor Desktop 的原对话，旧绑定自动恢复正确来源。Desktop 与 CLI 对外统一为 `tmux`，实际输入仍交给各自原生执行入口。
- 模型选择统一使用目标入口的实时能力；Desktop 模型切换遵循管理员禁用规则和原生切换回执，卡片区分保存的配置与实际执行模型。
- 实验性 Desktop 增强支持 steer、Stop 和原生模型切换，默认不修改 Cursor.app；安装需显式允许，支持状态查询、卸载预览及完整卸载。修复服务访问器跨异步失效、已 steer 却误报排队和重复错误弹窗。
- 思考和工具进度持续更新同一张结构化卡。直接执行与镜像共用只读会话数据库，补齐工具结果；已被 Cursor 裁剪的输出明确标注。流式卡创建失败时保留工具历史，使用静态结构化卡恢复。
- 长时间未同步时先提供历史同步选择，可同步最近 20 条或跳过；修复重启后的历史重放、元数据引发的空回合，以及积压后无法继续读取最新对话的问题。

### Codex 与投递可靠性

- 兼容 Codex CLI 0.163.0 的 app-server socket 符号链接、模型迁移提示、goal 弹窗和恢复模型信息；Linux 与 macOS 的提示写法均覆盖。
- 本地 bootstrap 不再向用户配置的模型服务发送占位请求，恢复后保持原自定义服务；tmux 查看窗口与 app-server 使用同一线程，关闭查看窗口不停止原生执行。
- app-server MCP 工具调用显示可读名称、参数和结果，代码参数直接使用代码块；恢复会话保留实际模型，Bridge 重启不重放在途历史。
- 修复飞书流式超时续卡的状态顺序，避免进度长期积压后集中补发；修复手动命令回复、同会话 Agent 回执，以及 macOS detached 热更新任务重复执行的问题。

### 验证与升级

功能提交已通过 Linux、macOS、Windows/psmux、Chromium、四版本 Codex 协议及官方 Desktop GUI 检查。真实飞书端到端自动检查 36/36 通过，测试群已清理；真人审批按钮点击仍未验收，自动通过不代表人工点击验收。详见 [Codex 兼容性记录](../testing/codex-cli-compatibility.md)、[客服模式](../product/customer-service.md)和[附件说明](../product/message-attachments.md)。

```bash
npm install -g codelark@0.5.0
```

## v0.4.0

发布日期：2026-10-08

`0.4.0` 把 Codex 的默认执行链路升级为共享 app-server，并明确收敛 provider 边界：app-server 是自动优先的唯一协议 writer，`tmux` 是唯一公开 Codex Provider、可 attach 查看入口和协议不可用时的兼容回退。本版本同时补齐 ZCode、强化跨 runtime 会话隔离，并集中修复恢复、停止、配置和飞书投递中的静默失败。

### Codex app-server 与 Desktop

- 新 Codex thread 默认由 CodeLark 管理的本地 app-server 执行；macOS Codex Desktop 可通过共享 endpoint 使用同一个 server，避免两个独立 writer 争抢同一 thread。
- app-server 原生覆盖提交、流式事件、停止、清空、新建、恢复、问答、审批和 MCP 请求。只读状态查询不会隐式创建 thread，启动、连接和当前后端状态也会明确展示。
- 补齐 app-server 事件兼容：原生 `fileChange` 复用旧链路已有的 patch 卡片，显示真实文件列表、分文件 diff 与语法高亮，不再暴露协议 JSON；上下文压缩也与旧版 `compacted` 使用相同提示与展示语义。
- 升级前的 tmux 会话会在下一次输入前迁移到 app-server；只有确认 app-server 可连接后才释放 CodeLark 自己记录的旧 writer。迁移失败时不会发送输入、不会更新绑定，也不会静默回退。
- 若旧 Codex Desktop 仍持有 writer，CodeLark 会停止重试并显示“重启并重试 / 取消”卡片。确认后使用脚本正常退出并重开 Desktop，再自动重试原文本；不会强制杀进程。
- Codex `/provider`、全局配置和 Web UI 现在只支持 `tmux`。app-server 不再伪装成并列 provider；历史 `sdk/pty` 配置仍可读取，但统一归一为 `tmux`，不再进入对应执行路径。

### Runtime 与会话可靠性

- 新增 ZCode tmux runtime，支持创建、接管、恢复、SQLite 结果同步、工具与 usage 展示，以及 tmux 丢失后的恢复。
- 修复 Claude Code 的首次启动、信任与 YOLO 确认流程，并适配当前 TUI 状态和嵌套工具输出；高风险启动必须经过明确确认。
- `/clear`、`/new`、runtime 切换和配置继承使用更严格的 session owner 边界。旧任务的取消、停止、终态和 stale tmux 清理不会污染替换后的会话。
- mirror 可从已保存进度和已绑定卡片页继续恢复；Bridge 重启只恢复当前最新 turn，不再重放历史 orphan 或把它错误显示为 interrupted；已终结 turn 的迟到工具、消息、计划和 usage 事件也不会重新创建幽灵卡。
- Windows Codex tmux 多行输入保留 Unicode、空行和尾随换行，并避免粘贴边界丢失导致的重复或截断。

### 飞书、跨 Agent 与可观测性

- 跨 Agent 消息成功发送后，目标 Agent 直接在常规对话卡中接收输入；源群当前卡追加默认收起的 `✉️ 已发送 · <目标群聊> — <正文摘要>` 事件。没有活动源卡时保留紧凑回执，失败继续独立报错。
- 本地 Markdown 图片会上传为飞书图片，本地 Markdown 文件链接会作为真实文件交付，不再只显示无法访问的本机路径。
- app-server 原生问题、权限与 MCP 交互使用飞书卡片呈现；状态查询走独立只读调度，不会被长 turn 阻塞。
- 后端状态区分 app-server、tmux 查看入口和 legacy 路径；错误保留可执行原因，避免只暴露裸 RPC `-32600` 或把未提交输入显示为成功。

### 安装与升级

- 从 GitHub `main` 安装时会自动执行 build，CLI 与 daemon 不再因缺少 `dist` 无法启动；README 已给出经过验证的源码安装命令。
- 测试中的 Claude CLI 与 lark-cli 使用隔离凭据路径，不再触发 macOS “找不到用于存储 master.key 的钥匙串”弹窗。

```bash
npm install -g --yes codelark@0.4.0 && codelark
```

已有 Codex Desktop 会话若首次迁移时提示 writer 冲突，请在对应群点击“重启并重试”。这会正常重启 Desktop 并中断其中正在运行的其他任务。

## v0.3.0

发布日期：2026-08-11

`0.3.0` 的核心升级是 Multi-Agent 协作：CodeLark 不再只连接“一个群聊里的一个 Agent”，而是让多个独立任务群能够被发现、明确选择并通过内部 lane 互相委派工作。消息不会依赖飞书 Bot 回投，Agent 也不需要看到全量群聊目录。

### Multi-Agent 协作

- 所有运行中的 Bridge 注册到不随 `CODELARK_HOME` 改变的本机服务发现目录。`codelark sessions` 支持按 Home、真实群名、Bot 名、runtime、状态和关键词组合筛选；结果只暴露一个可直接用于发送的稳定 `target`。
- Agent 可以向另一个 CodeLark session 发送普通输入或 `/stop`、`/model` 等 slash 命令，也可以先用 `/new` 创建专用任务群再委派。CodeLark skill 会区分跨群 Agent 与 runtime 自带 subagent，不会把两套机制混用，也不会擅自占用主题相近的旧群。
- 目标选择严格核对真实 chat-name 与 bot-name。无法精确确定或存在多个候选时，使用选择卡让用户确认，并允许输入其他名称重新查询；不会因为单个 fuzzy result 匹配了错误字段就直接发送。
- 源群显示“Agent 消息已发送”，目标群显示“收到 Agent 消息”。两张卡均包含来源/目标群聊、Bot 和真实消息正文；长内容可折叠但不会截断。binding UUID、飞书 `oc_...` 群 ID 和 Bridge/session UUID 均可作为兼容输入，展示仍统一为一个 canonical target。
- 跨 Agent 消息默认是旁路协作，不自动移交当前主线，也不会携带未被用户指代的完整上下文或权限。收到其他群的来源 metadata 同样不会自动获得修改当前状态、索取上下文或打断主线的权限。

### 消息、附件与自动化

- CodeLark 通用消息能力合并到统一 `codelark` skill，覆盖飞书文本、富文本、卡片、图片、文件、问题卡片、自动化卡片和 Agent 通讯。setup wizard 默认安装它与职责单一的 `condition-monitor`，npm 升级后首次启动会自动刷新已安装 skill。
- `<clk-send>` 使用飞书官方 `msg_type + content`，不维护易过期的消息类型白名单；SDK 与 tmux/mirror 路径都会真正发送文本。图片和文件支持通过 `local_path` 上传，旧 `type + path` 继续兼容；本地预览或路径展示不再被误认为已经交付。
- 新增独立 `condition-monitor` skill：根据用户描述生成只读 Python 条件脚本，条件为 false 时保持静默，变为 true 时向指定群聊或 Agent 发送一次文本/卡片并自动停止。任务使用稳定 UUID、持久保存并在 Bridge 重启后恢复；飞书 UUID 与 Agent receipt 保证通知不会因发送后重启而重复。
- 新增 `codelark send` 与 `codelark monitor` 脚本接口，便于后台程序复用同一服务发现、消息发送和持久监控能力。

### 可靠性与体验

- Codex TUI 中“目标更新失败”等非致命诊断以正文横幅展示，不再把仍然成功完成的 turn 误报为失败终态。
- Codex 在启动时完成自更新并正常退出后，tmux provider 会重新启动新版 TUI，不再把成功更新识别成启动失败。
- 群头像上传结果按内容缓存，减少 `/new` 重复等待；头像内容变化时缓存键也会变化，因此更新后的头像仍会重新上传。
- 引用飞书特殊消息时，提示模型使用当前群 Bot 或用户身份通过 lark-cli 读取，避免误用无权限的测试身份。

### 升级

```bash
npm install -g --yes codelark@0.3.0 && codelark
```

## v0.2.2

发布日期：2026-08-04

`0.2.2` 聚焦运行时完整性、长任务反馈和运维可观测性：正式补齐 Cursor Agent，修复 Kimi 与跨 runtime 接管的生命周期边界，并同步升级飞书卡片、Operator UI、配置入口和日志合同。

### Change list

- 新增 Cursor Agent 支持，可以创建、接管和恢复 Cursor session；首次工作区索引时会持续显示当前状态，不再看起来像卡死。
- 完善 Kimi Code 和跨 runtime 会话生命周期，修复重启接管、会话切换、tmux 丢失和错误终态。
- 显著优化会话与飞书链路性能：`/t` 不再同步扫描大体积历史，慢回调和卡片 API 也不会长时间阻塞聊天。
- 重新设计 Operator UI，并统一 `/current`、`/set` 和网页配置界面；现在可以直观看到各 runtime 的状态、会话和有效配置。
- 优化卡片与长任务反馈：统一时间和状态栏，补充错误、重连、模型不一致与工作区索引提示。
- 流式附件可以在模型运行中及时发送；`/then` 仍会等待当前 turn 结束，不会在模型只输出一半时提前触发。
- 优化结构化日志，保留关键原始信息并兼容旧日志分析，方便定位飞书、tmux 和 session 问题。
- 收紧聊天与 session 绑定：拒绝重复绑定，不再用通配 channel 接管未知聊天；云文档建群时直接加入相关用户，不再发起冗余成员邀请。
- setup 和 runtime 统一使用标准 `~/.lark-cli` 环境，移除 CodeLark 私有 lark-cli 配置投影与 shim，避免覆盖或分叉用户已有授权。
- Cursor、Kimi、Codex 和 Claude 的关键路径均经过真实 executable/协议测试；Cursor 和配置卡片还完成了真实飞书端验证。

### 升级

```bash
npm install -g --yes codelark@0.2.2 && codelark
```

## v0.2.1

发布日期：2026-07-25

`0.2.1` 是 `0.2.0` 的可靠性与可读性补丁，重点修复自动更新终态、复杂 patch 展示和会话配置回退。

### 用户可见变化

- “立即更新并重启”现在持续显示更新日志和真实运行状态；安装失败会收口为错误卡，安装成功跨 bridge 重启后会把原卡更新为“更新完成”，不再永久停在“正在更新”。
- 多文件 `apply_patch` 按文件拆成独立代码块，每块使用目标文件后缀对应的语言高亮；所有代码块共享 8000 字符/160 行总预算。
- patch 标题主动控制文件名预算：完整放得下时全部显示，空间不足时显示一个完整文件名和“等 N 个文件”，不再由飞书截断半个 Markdown 反引号。
- `/current` 增加当前会话可覆盖的 tmux 输出行数、自动回车和输入回显。输入留空或下拉选择“跟随上层配置”会删除 session 覆盖并恢复上层有效值。

### 可靠性与验证

- long-running 更新任务复用统一 detached log monitor，覆盖 running/completed/error、worker 提前退出、超时、串行刷新和跨重启 operation receipt。
- 修复 npm 12 将 `npm pack --dry-run --json` 顶层结果从数组改为包名对象后，包内容检查脚本无法解析的问题，同时保留 npm 11 数组格式。
- 隔离飞书真实端已从用户身份回读 TypeScript/Python 多文件 patch 卡：一组四工具、两个语言块共享 160 行预算，普通工具输出和 transport envelope 不泄漏。
- 隔离飞书真实端已回读 `/current` 卡：通用 tmux 配置、“跟随上层配置”、保存/刷新按钮和继承值提示均由 CardKit 正常渲染。空值删除 session 覆盖的完整语义由 workflow 回归测试验证。

### 升级

```bash
npm install -g --yes codelark@0.2.1 && codelark
```

## v0.2.0

发布日期：2026-07-25

`0.2.0` 是一次跨运行时、跨平台和交互体验升级，重点改善长时间运行时的响应速度、工具调用可读性，以及 Windows、macOS、Linux 上的一致使用体验。

### 用户可见变化

- 优化飞书消息主链路和 tmux session 探测：消息确认、回复投递和状态更新不再同步拖住入站消息；只检查真实活跃或最近发生变化的 session，减少无效扫描和等待。
- 正式覆盖 Linux、macOS 和 Windows。macOS 使用原生 tmux；Windows x64 使用 psmux 提供兼容的 tmux 工作流，setup 会在缺失时帮助安装，runtime 启动、输入转发和路径处理均按平台验证。
- 完善首次配置向导：Linux 识别发行版包管理器并通过交互式 sudo 安装 tmux，macOS 可安装 Homebrew + tmux，Windows 使用 WinGet + psmux；完成后提供可直接打开机器人私聊的链接和 `/new`、特殊键、`/tmux-screen` 快速教程。
- 增强 Codex 工具调用展示：读取、搜索、命令和 patch 使用统一的中间结构与卡片渲染；折叠标题先给出有用摘要，展开后保留关键参数和修改内容；工具组、超长内容和 continuation 不再丢失工具边界。
- 完整接入 Kimi Code tmux runtime，统一 session 创建、恢复、输入投递、完成检测和 usage 结束语义；Codex、Claude Code、Kimi Code 共用同一套 BridgeSession 生命周期边界。
- 改进流式卡片状态：工具调用、思考和输出都会刷新最近响应时间；continuation、最终卡和异常终态使用一致的 footer，并避免重复状态文案。
- 新增每日版本检查：bridge 启动后在用户当天第一条消息时异步检查 npm；发现新版会显示“立即更新并重启”和“忽略此版本”，更新只执行全局 npm 安装与服务重启，不执行 git pull、build 或测试。
- 修复多行 patch 中 `${...}` 被飞书错误压成单行的问题，并保留按实际文件语言选择的代码高亮。

### 性能与可靠性

- 飞书 reply、reaction、callback ACK 和卡片更新从入站 lane 解耦，慢 OpenAPI 请求不会串行阻塞后续消息。
- tmux mirror 优先用文件状态判断 session 是否变化，只对绑定且活跃的 session 做必要探测；完成后的定时 flush 会及时清理。
- 测试支持按文件和运行时敏感场景分组并行，Windows 专门覆盖 `.cmd`、路径、粘贴边界和 psmux 语义。

### 验证范围

- GitHub Actions 在 Linux、macOS 26 arm64 和 Windows x64 + psmux 上安装并执行真实 Codex、Claude Code、Kimi Code CLI；模型服务由本地 fake proxy 保持确定性，三者的 tmux 生命周期不是 shim 或假 executable 冒充。
- 真实 executable gate 覆盖 Codex 正常输出、结构化/方块错误与长输入，Claude Code TUI + JSONL，以及 Kimi fresh 随机 session id、慢模型 steer、复用、tmux 丢失恢复和 wire 在首条输入前后两种创建时序。各平台还完成 typecheck、对应测试集、build、npm package 检查和打包 CLI smoke test。
- 每日版本卡已在隔离飞书群真实完成发送、用户身份回读、按钮点击、原卡更新和最终回读；callback 不会再额外创建重复卡片。
- Kimi 0.2.0 发布候选已在隔离飞书群通过真实 Kimi executable 完成 `/runtime kimi`、`/p tmux`、流式卡片创建、completed 原卡更新与用户身份最终 transcript 回读。

### 升级

```bash
npm install -g --yes codelark@0.2.0 && codelark stop && codelark start
```

首次安装或重新配置：

```bash
codelark setup
```

## v0.1.1

发布日期：2026-06-14

`0.1.1` 聚焦 tmux provider 的启动恢复、输入透传和文档可用性。npm 包版本为 `codelark@0.1.1`，对应 Git tag `v0.1.1`。

### 用户可见变化

- tmux provider 在 Codex 启动弹窗后会保留待转发输入；选择 `Skip` 后等待 TUI ready 再注入原消息，选择 `Update now` 后会提示并重新拉起 Codex。
- tmux capture 行数语义改为“最终希望看到的行数”。例如配置 20 行、当前 pane 高度为 10 时，只会额外请求 10 行历史，而不是把两个数相加。
- Codex TUI 显示 `Working` 但底部仍有输入行时，会被识别为可输入状态；普通消息可以继续透传到已有 tmux session。
- 新增会话、Provider 与配置工作流文档，集中说明 `/t`、attach/detach、`/provider`、`/tmux-screen`、`/tmux-set`、`/current` 和 home/session 配置层级。

### 验证范围

- GitHub Actions main CI 已通过：typecheck、stable tests、build、docs build、npm package contents。
- 发布前本地也完成过完整 `npm test`、`npm run build`、`npm run typecheck` 和 docs build。
- fake Codex TUI E2E 覆盖普通启动、delayed ready、update prompt、permission prompt、Working 输入行和启动弹窗后的 auto-forward 恢复。

### 升级

```bash
npm install -g codelark@0.1.1
```

或直接运行：

```bash
npx -y codelark@0.1.1 run
```
