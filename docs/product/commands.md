# 命令体系

IM 命令从用户视角分为五组。命令入口是 [src/bridge/command/dispatch.ts](https://github.com/huiyeruzhou/codelark/blob/main/src/bridge/command/dispatch.ts)，具体处理按工作流拆在 [src/bridge/command/](https://github.com/huiyeruzhou/codelark/blob/main/src/bridge/command/) 下；会话、绑定、线程接管和归档的业务规则归 [src/bridge/session/](https://github.com/huiyeruzhou/codelark/blob/main/src/bridge/session/) 所有，command 层主要负责 slash 解析、用户文案、卡片和 delivery。

| 分组 | 典型命令 | 功能 |
| --- | --- | --- |
| 会话和线程 | `/t`、`/new`、`/fork`、`/clear`、`/t rename`、`/t unbind` | 接管、新建、分叉、云文档群聊模式、切换、归档、重命名、解绑会话 |
| runtime 设置 | `/runtime`、`/provider`、`/model`、`/mode`、`/reasoning`、`/sandbox`、`/network`、`/cd` | 修改当前会话的运行参数 |
| 状态和诊断 | `/`、`/status`、`/check`、`/doctor`、`/his` | 查看状态、健康检查、历史和排障 |
| 终端和文件 | `/shell`、`/tmux-*`、`/pty-screen`、`/cat`、`/file` | 执行命令、观察终端、发送文件（图片直接发为图片） |
| 自动化和管理 | `/every`、`/then`、`/loop`、`/loop-until`、`/require-at`、`/customer`、`/whitelist`、`/ui`、`/set`、`/hot-update` | 定时输入、后续输入、循环截止、会话触发策略、客服群与管理员、显示和全局设置 |

从本机 `audit.jsonl` 的匿名聚合看，普通消息占绝大多数；命令使用主要集中在 `/tmux-screen`、`/p tmux`、`/new`，随后是 `/clear`、`/every`、`/runtime`、`/t` 和 `/set`。用户教程据此优先讲“新建任务—直接对话—观察 tmux—继续或切换会话”，详见 [5 分钟上手：日常工作流](../guide/daily-workflow.md)。

## 用户使用原则

- 直接发送普通文本：继续当前绑定会话。
- 直接发送 `/fork [新群名]`：默认从当前会话最近一张已完成的 Codex 对话卡片分叉；运行中、失败和中断卡片不会被默认选中。回复已结束或已续接的卡片发送同一命令则精确选择该卡片。省略名称时使用原会话名加 `fork`。
- 分叉创建独立 Agent 会话和飞书群，并把操作者加入新群；默认仅将所选卡片及之前最近 10 条有效消息按时间顺序逐条转发到新群，最多 11 条，不足则全部转发，系统提示与已删除消息不计数。直接 `/fork` 和回复卡片均遵循此限制。按卡片创建时间倒序分页获取，凑齐后停止，不扫描全群历史。消息读取失败时不创建分支；部分转发失败时明确返回新群链接及已转发数量，不报全部成功。Agent 仍继承截至所选卡片的完整原生对话历史，转发范围不影响记忆，也不会把转发记录再次输入模型。
- 默认选择需要卡片记录已完成状态；升级前仅记录了历史边界的卡片仍可通过“回复”分叉。转发后的有效 Codex 卡片保留边界，可继续从它们分叉。
- 分支沿用工作目录及会话设置，但只复制对话历史，不复制或回退文件。原会话可继续运行。当前仅支持本机 Codex；旧版本卡片、活动卡片、单条原生记录的中间分页、外部 app-server 和其他 runtime 会明确拒绝，不会用最新历史替代卡片边界。
- 发送 `//...`：把以 `/` 开头的内容作为模型 prompt，而不是 bridge 命令。
- Cursor ACP 使用 `//goal <目标及完成条件>` 调用原生 goal skill，目标未完成时会自动续跑，结果显示在当前对话卡片；完成、暂停、清除或 `/stop` 时停止。连续输入时 goal 保持独立，不与相邻消息拼成同一个目标；空 `//goal` 仅显示用法。
- Cursor ACP 使用 `//compact` 原地压缩上下文（同义 `//compress`、`//summarize`）。临时调用 Cursor CLI 原生压缩，再接回相同 session、目录和模型；历史和目标保留。命令期间可以 `/stop`，失败不把未完成的压缩写回原会话。
- Cursor ACP 执行中直接发送普通消息即可 steer，无需额外命令。支持的 Cursor CLI 会在当前轮次接收追加指令，继续当前输出流，并立刻给原消息添加 `Get` 表情表示已发送；卡片会显示实际接收状态。当前阶段或版本暂时不支持原位追加时，消息进入排队并先添加 `Typing`（打字中）表情表示正在等待，等待当前轮自然结束（或后续 steer 恢复后按到达顺序排空送入当前轮），真正发给模型后自动移除 `Typing` 并切换为 `Get`；`/stop` 会清除尚未执行的追加及其 `Typing` 表情。
- 新聊天收到普通文本或 slash 命令时，都会先按当前默认 runtime 建立隐藏的临时 BridgeSession；正式接管用 `/t`。
- 修改当前会话参数优先用 `/runtime`、`/provider`、`/model`、`/cd` 等会话级命令。
- 修改全局默认值用 `/set`；卡片按 TOML section 写入 `~/.codelark/config.toml`。
- `/reasoning` 会按当前 runtime 展示有效选项：Codex 到 `ultra`、Claude 到 `max`、Kimi 为 on/off、Cursor 为模型 effort；ZCode 不映射该命令，使用 ZCode 自己的原生命令。
- `/every` 用于按固定间隔重复发送 prompt；`/then` 用于在当前任务完成、失败或中断后发送一次后续 prompt。多条后续输入按创建顺序接续，其中一条失败也不会阻止下一条；`/then` 不会自动重发已经发送的输入。两者都支持列表卡片和卡片操作，`/then` 还支持通过卡片新建、修改和取消。
- `/loop <prompt>` 是重复的 `/then`：空闲时开始，否则等当前任务结束；每轮完成、失败或中断后再次发送，无固定发送间隔，也不在运行中插入输入。一分钟滚动窗口内累计三次失败（包括发送失败）后暂停半小时，到期自动恢复；成功不会清除窗口内的失败。循环状态与冷却截止时间跨 Bridge 重启保留。每个会话只保留一个循环；再次发送 `/loop <prompt>` 更新下一轮内容，当前轮次不中断，失败计数与已有暂停保持不变。`/loop` 查看内容、次数与暂停状态，`/loop no` 停止循环。SDK/ACP 自动输入与人工输入共用会话队列，排队的人工输入和一次性 `/then` 优先于下一轮循环；停止循环不取消已经接手会话的人工任务。循环每轮按当前聊天绑定检查回复归属；仍绑定原会话时正常收尾，切换或取消绑定后才跳过旧回复。取消绑定时循环也会停止。
- 开启 `/thread-mode` 后，`/every`、`/then` 和 `/loop` 每次触发都先发送一条新的文字标题，本次输入展示、模型卡片和最终回复都进入该标题的话题。重复定时任务每次创建新标题。自动创建新话题目前支持普通群共享会话的 thread 模式；隔离客服话题会在创建标题前明确拒绝，保持原会话。标题发送失败或没有返回消息 ID 时，本次不提交模型。关闭 thread 模式后继续按原方式在群中输出。通过 `codelark send agent` 发送跨 Agent / 监控输入时，可选传 `--reply-to <om_...>` 续接已有话题，或传 `--thread-key <key>`（可配 `--thread-title`）在 `/thread-mode on` 群聊中自动首次建帖并在后续刷新中复用同一话题；若目标群未开启 `/thread-mode`，即使传了 `--thread-key` 也会自动保持在群主时间线输出。`codelark sessions --json` 会对开启该模式的群返回 `"thread_mode": true`，便于持续监控在 `thread-mode` 群聊里自动开启 `--thread-key`。
- `/loop-until YYYY.MM.DD-HH:mm:ss[±时差] [prompt]` 只控制当前会话的循环截止。无 prompt 时更新已有循环，有 prompt 时创建或更新同一个循环。时差直接接在时间后面，如 `/loop-until 2026.12.06-00:00:00+0`：`+0` 为 UTC、`+8` 为北京时间、`-5` 为 UTC 减 5 小时，省略按北京时间，也支持 `+5:30`。日期必须完整且有效；旧版分开的 IANA/UTC/UTC±HH:mm 和 `--tz` 写法继续兼容，夏令时重复或不存在的当地时刻须使用明确偏移。到点停止后续发送，当前轮次继续完成。回显统一换算为中文日期的北京时间，例如输入 `2026.12.01-00:00:00+0` 显示“2026年12月1日 08:00（北京时间）”。`/loop` 显示截止时间、时区与已截止状态；普通 `/loop 内容` 更新、冷却和重启保留截止，到点后也不因修改 prompt 自动恢复。再次设置未来的截止可恢复；`/loop no` 取消后新建为独立循环。旧任务未设置截止时维持无限循环，旧多循环合并保留最早已有截止，避免放宽额度限制。`/then`、`/every` 与人工输入不受影响。
- `/doctor` 可不带参数；也可使用 `/doctor bridge_id:d3c20e05 2026-06-04 17:48` 或 `/doctor d3c20e05 2026-06-04 17:48`，让当前会话读取结构化 JSONL `bridge.log` 时优先用目标 id 和时间点搜索，并优先检查 `level=ERROR/WARN`、`event`、`msg`、`chat`、`lane` 等字段。

## 设计模块

| 命令主题 | 模块 |
| --- | --- |
| 帮助 | [src/bridge/command/help.ts](https://github.com/huiyeruzhou/codelark/blob/main/src/bridge/command/help.ts) |
| 会话和线程 | [src/bridge/session/](https://github.com/huiyeruzhou/codelark/blob/main/src/bridge/session/)；slash 聚合入口在 [src/bridge/command/session-thread.ts](https://github.com/huiyeruzhou/codelark/blob/main/src/bridge/command/session-thread.ts) |
| runtime 设置 | [src/bridge/command/runtime-settings.ts](https://github.com/huiyeruzhou/codelark/blob/main/src/bridge/command/runtime-settings.ts)、[src/bridge/command/provider-settings.ts](https://github.com/huiyeruzhou/codelark/blob/main/src/bridge/command/provider-settings.ts)、[src/bridge/command/runtime-bootstrap.ts](https://github.com/huiyeruzhou/codelark/blob/main/src/bridge/command/runtime-bootstrap.ts)、[src/bridge/command/runtime-session.ts](https://github.com/huiyeruzhou/codelark/blob/main/src/bridge/command/runtime-session.ts) |
| 全局设置 | [src/bridge/command/global-settings.ts](https://github.com/huiyeruzhou/codelark/blob/main/src/bridge/command/global-settings.ts) |
| 状态 | [src/bridge/command/status.ts](https://github.com/huiyeruzhou/codelark/blob/main/src/bridge/command/status.ts) |
| 诊断和历史 | [src/bridge/command/diagnostics.ts](https://github.com/huiyeruzhou/codelark/blob/main/src/bridge/command/diagnostics.ts) |
| 控制和权限 | [src/bridge/command/control.ts](https://github.com/huiyeruzhou/codelark/blob/main/src/bridge/command/control.ts) |
| tmux | [src/bridge/command/tmux.ts](https://github.com/huiyeruzhou/codelark/blob/main/src/bridge/command/tmux.ts)、[src/bridge/command/tmux-args.ts](https://github.com/huiyeruzhou/codelark/blob/main/src/bridge/command/tmux-args.ts) |
| pty 屏幕 | [src/bridge/command/pty.ts](https://github.com/huiyeruzhou/codelark/blob/main/src/bridge/command/pty.ts) |
| shell | [src/bridge/command/shell.ts](https://github.com/huiyeruzhou/codelark/blob/main/src/bridge/command/shell.ts) |
| 定时/后续输入 | [src/bridge/command/every.ts](https://github.com/huiyeruzhou/codelark/blob/main/src/bridge/command/every.ts)、[src/bridge/command/then.ts](https://github.com/huiyeruzhou/codelark/blob/main/src/bridge/command/then.ts) |
| 热更新 | [src/bridge/command/hot-update.ts](https://github.com/huiyeruzhou/codelark/blob/main/src/bridge/command/hot-update.ts) |
| 展示格式 | [src/bridge/command/presentation/](https://github.com/huiyeruzhou/codelark/blob/main/src/bridge/command/presentation/) |

## 命令展示

活动对话卡片及本地会话同步卡片都提供“停止”按钮。切换 runtime/provider 被运行中的任务阻止时，提示卡也会提供该按钮；点击或发送 `/stop` 后会立即解除本地运行状态与切换阻塞（即使底层后端断连、排空或返回错误，`/stop` 也会无条件完成本地停止，不再阻塞 `/runtime` 切换）。

`/stop` 是严格无参数控制命令：仅当消息正文为 `/stop`（或 `/stop@bot`）时才触发停止；以 `/stop ` 开头的自然语言或粘贴的报错文本会作为普通消息发送给当前 Agent，不会被误拦截为停止命令。

Codex thread 模式中，单独发送 `<C-c>`（也支持 `<Ctrl+C>`、`<Cmd+C>`）等同 `/stop`，请求中断当前轮次；没有运行中的轮次时只返回空闲提示。其他终端按键及组合序列（例如 `<Enter>`、`<Esc>`、`<C-c><Enter>`）直接返回不支持，不会提交给模型。`/tmux` 和 `/tmux-key` 使用同样规则；正文或代码块中的按键示例仍按普通消息发送。

飞书群聊中，仅当本轮实际消费了 Bridge 已接受的真人消息，或持久化的原生 Goal 由 `active` 转为 `complete` 时，Agent 正常完成并交付结果后才会回复结果卡片发送一条 `@用户 已完成` / `@用户 Goal 已完成` 提醒。`/every`、`/then`、`/loop`、Agent 中继和自动推进的 active goal 轮次只更新卡片、不发送 `@` 提醒；若同轮消费了多个真人消息或同时触发 Goal 完成，合并为一条提醒。停止、失败、单聊、云文档及没有有效 `ou_...` 用户身份的会话不发送提醒；通知状态与失败重试队列按会话持久化，重启、重放或重试不会重复发送。

IM 内 `/h` 的文案由 [src/bridge/command/help.ts](https://github.com/huiyeruzhou/codelark/blob/main/src/bridge/command/help.ts) 生成。Web 工作台“命令说明”页面在 [src/operator-ui/shell.ts](https://github.com/huiyeruzhou/codelark/blob/main/src/operator-ui/shell.ts) 中渲染。新增命令时需要同步这两处用户入口。

模块边界：生产代码中只有 `bridge/host` 直接调用 `bridge/command`；通道、turn、runtime 等横向 owner 不直接 import command，command 也不反向 import `bridge/host/*`。跨 turn 和 command 共用的 agent question 回调协议位于 [src/bridge/callbacks/agent-question.ts](https://github.com/huiyeruzhou/codelark/blob/main/src/bridge/callbacks/agent-question.ts)。命令需要的聊天绑定和 startup target 共享入口分别是 [src/bridge/session/channel-router.ts](https://github.com/huiyeruzhou/codelark/blob/main/src/bridge/session/channel-router.ts) 和 [src/bridge/startup-notice-target.ts](https://github.com/huiyeruzhou/codelark/blob/main/src/bridge/startup-notice-target.ts)。

`/require-at on|off|status`（别名 `/require_at`）只控制当前绑定会话的群聊 @bot 要求，也可在 `/current common` 修改。私聊不受影响；`/clear`、`/new` 和首次切换到新 runtime 会话会继承设置，切回已有会话保留其自身设置。

`/customer` 查看当前群客服模式，`/customer on|off` 开启或关闭；已有话题内执行也修改所属群。`/whitelist` 查看客服管理员，`/whitelist add|remove @成员` 管理名单。两者均要求客服控制权限，空名单默认 bot 创始人，是否需要 @ 仍遵循群设置。详见 [客服模式](./customer-service.md)。

飞书附件在对应消息或富文本图片位置显示本地路径。合并转发会按子消息的原始 message_id 自动读取有权限访问的原消息，取得可下载的 key；无法读取时保留资源标识、限制原因和 lark-cli 恢复步骤。自动下载预算为每条消息累计 20 MiB、最多 20 个附件；已知大小或响应 Content-Length 超限时不读取正文，大小未知时有界读取并及时停止。未下载的附件保留 message_id、file_key、类型、名称、已知大小与按需下载命令。

通过本机 `/v1/input` 注入的 monitor/Agent 消息也支持显式 `replyToMessageId`。thread 模式下未提供目标时，机器人先发送纯文本标题，再将该条输入的模型卡片和最终答复放到标题下；内部 `manual:` ID 仍只用于执行去重。标题发送失败时不提交模型输入。
