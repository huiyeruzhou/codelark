# 流式卡片

飞书的流式卡片功能非常强大，其丰富的前端效果组合是 CodeLark 能够实现精美交互的关键。使用中，有时会遇到流失卡片更新加载不及时，或者弱网环境下卡片更新较慢的情况。为此引入了大量面向用户体验和性能的优化、埋点分析。本文说明 CodeLark 把 runtime 输出投递到飞书流式卡片的完整链路及响应机制的模块归属。

> 飞书文档：
>
> - [富文本](https://open.feishu.cn/document/feishu-cards/card-json-v2-components/content-components/rich-text)
> - [标题](https://open.feishu.cn/document/feishu-cards/card-json-v2-components/content-components/title)
> - [表单容器](https://open.feishu.cn/document/feishu-cards/card-json-v2-components/containers/form-container)
> - [折叠面板](https://open.feishu.cn/document/feishu-cards/card-json-v2-components/containers/collapsible-panel)

## 总览

```mermaid
flowchart LR
  runtime[Codex / Claude / Kimi 事件]
  mirror[本地 mirror turn]
  desired[FeishuCardState desired]
  plan[投递计划]
  shadow[本地 remote shadow]
  api[飞书 CardKit / IM API]
  client[飞书客户端]

  runtime --> mirror
  mirror --> desired
  desired --> plan
  shadow --> plan
  plan --> api
  api --> shadow
  api --> client
```

核心原则：

- runtime、mirror、工具进度、任务进度和状态文本只改本地 desired state。
- `scheduleCardFlush()` 负责把细碎变化合并到下一轮 flush。
- `flushCardUpdate()` 在 flush 时读取一份 desired snapshot，和本地 shadow 比较后生成投递计划。
- 只有投递计划执行器能调用飞书 CardKit API。
- 本地 shadow 表示“飞书服务端接受过什么”，不表示“用户客户端已经完成重绘”。

## 生命周期

### 数学公式

飞书卡片 Markdown 与普通富文本消息的公式能力不同，不能依靠 LaTeX 分隔符自动排版。`FeishuCardMath` 在发送边界识别 `$…$`、`$$…$$`、`\(…\)` 和 `\[…\]`，按表达式选择行内文字或本地 MathJax 与 resvg 生成的 PNG 图片。未闭合公式、代码、链接和常见金额保留原样，原生会话及本地正文始终保留原始 LaTeX。

简单行内公式优先转成可复制的 Unicode 文字，保留在原 Markdown 段落、列表或加粗中，例如 `$E=mc^2$` → `E=mc²`、`$x_i$` → `xᵢ`、`$\alpha + \beta$` → `α + β`。转换只接受明确支持的字母、运算符和上下标，不能完整表达时保留整条公式的 TeX 渲染；不删除粗体、分式或分组来强行转文字。原始会话正文仍保留 LaTeX。

复杂行内公式和显式块公式（`$$…$$`、`\[…\]`）使用独立 `img` 组件和明确的像素尺寸，按自然大小显示、宽度最多 320px；不使用会拉满卡片宽度的 Markdown 图片。图片采用两倍分辨率，点击可查看原图。这些公式独占一行，周围文字仍为可复制的 Markdown；图片不是可复制的数学文本。跨图片的加粗、斜体由 Markdown 解析器配对，文字片段在切口闭合、下一片段恢复，空样式不生成独立星号；代码和转义标记不参与配对。复杂列表布局仍不保证与原文完全一致。简单行内公式不占用图片上传额度，也不增加分页组件预算。

含公式的 Markdown 表格先识别完整表格块。所有公式都能无损转成行内文字时，保留可复制的 Markdown 表格，例如只有 `$\tau=0.42$` 的表格不会绘图或上传。含复杂公式时，才用原始 Markdown 与 TeX 生成整表图片：MathJax 生成公式路径，Skia（`@napi-rs/canvas`）负责 Unicode 文字和 PNG 栅格化。加粗、斜体和行内代码按完整单元格解析。表格分列前同时保护 TeX 和闭合行内代码中的管道符（如 `Acc|Box`、双反引号代码）；只有单元格外的竖线才作为列边界，文本降级时也保留这一保护，避免 GFM 静默截掉多出的列。禁止从已经拆分、转换的飞书卡片重建渲染输入或测试原文。无公式的普通表格保持 Markdown。表格图片宽度最多 560px，使用两倍分辨率并支持点击查看原图；图片里的文本不能直接复制。分页预算按整表一张图片计算，能独立放进一张卡的表格移到下一卡，避免在单元格中间截断。

表格渲染或上传失败时，保留完整 Markdown 表格：可表达的公式转 Unicode，其余保留可读 TeX 文本并转义管道和 Markdown 标记，不把独立图片或 LaTeX 代码围栏塞进单元格。超过 8 列、40 行、16,000 字符或图片自然高度 1,800px 的表格也采用这个降级；更大的正文仍受卡片分页限制。单个机器人缓存整表上传结果与短期失败，流式追加行时原位替换图片，终态复用最后一张。

绘图在共享 worker 中串行执行，日志 `perf.math.render` 分别记录 `queue_ms`（含 worker 冷启动）、`render_ms` 和 `png_bytes`。本地公式/表格转换与上传准备完成后才启动 CardKit API 请求计时，避免把本地绘图误判为远端超时并启动重叠刷新。

正文、历史记录和折叠摘要共用此适配。同一公式在同一机器人内缓存上传结果；流式公式出现或消失时，按原 `element_id` 替换正文组件，不重建外层折叠面板。分页估算为公式拆分出的图片和文字预留组件数，不再另设“每段最多 32 个图片公式”的截断；有效公式不能因为超过该数量而降为代码块。只有真实解析或上传失败时才保留完整 LaTeX 代码块，不阻止其他回答内容送达。

### 卡片容量

CardKit 官方 create/update 文档将 `200860` 定义为卡片体积超限，并要求内容控制在 30 KB 内。CodeLark 按序列化后的 UTF-8 字节数使用 28,000 bytes 软阈值，分页时另预留 1,024 bytes 给最终状态和续接提示；组件与 Markdown 数量限制继续独立生效。字符数只用于日志观察，不再另设等值字符阈值，避免把中文或 emoji 的字符数量当作实际传输体积。

普通工具结果先生成有界预览，再进入卡片容量计算；原始结果保留在会话记录中。几个约 3 KB 的工具结果可留在同一张卡，真正超过预算的历史或工具组仍分页。真实接口偶尔接受更大的卡片不构成提高产品上限的依据，不能用放宽整卡预算代替工具输出限长。

Cursor ACP 的 Read `rawOutput.content` 展开为真实正文和换行。原生修改工具在完成时才给出 `diff(path, oldText, newText)`，完成事件按原工具 ID 补全正式 patch 和文件动作；新增、修改、删除与清空文件分别处理，不再只提取 newText 或新增重复的工具调用。diff 只包含变化部分及相邻上下文，避免大文件前部挤掉真正修改。若 Cursor 删除结果用路径占位而未传删除前正文，只显示删除的文件并明确说明原文未提供，不能伪造删除行。搜索结果只有 totalMatches/totalFiles 元数据时保留原生统计，不能把格式化 JSON 的行数当成匹配数。

### 首屏创建

入口是 `FeishuAdapter.createStreamingCard()`，实际创建在 `_doCreateStreamingCard()`。

1. 用当前正文、任务、状态、工具、actions 和 metadata 渲染初始 CardKit JSON，日志为 `Streaming card create payload`。
2. 调用 `cardkit.v1.card.create` 创建 CardKit 卡片，payload 是 `{ type: "card_json", data: <card json> }`。
3. 把返回的 `card_id` 包成 interactive 消息内容。
4. 如果是回复已有消息，调用 `im.message.reply`；否则调用 `im.message.create`，消息类型都是 `interactive`。
5. 把 `cardId`、`messageId`、sequence、desired 字段、rendered 字段和 perf 统计写入 `activeCards`。

需要观察：

- `card.create` 耗时、超时次数、payload bytes、component count。
- `im.message.*:interactive` 耗时和超时次数。
- 从 `onMessageStart` 到 card message id 可见的首屏耗时。

### 流式更新

运行中的入口包括：

- `updateCardContent()`：正文。
- `updateCardStatus()`：状态和 context usage。
- `updateToolProgress()`：工具面板。
- `updateTaskProgress()`：任务列表。
- `updateStreamingHistory()`：history-driven transcript。
- `updateCardMetadata()`：runtime、model、effort 和 bridge 标签；runtime 以无前缀的 `codex`/`claude`/`kimi` 橙色 tag 展示在 model/effort 前。
- `updateCardActions()`：按钮和表单 actions。

这些函数只更新 desired 字段，递增 `desiredRevision`，然后调用 `scheduleCardFlush()`。真正远端请求在 `flushCardUpdate()` 中执行。

调度规则：

- 同一张卡同时只允许一个 `flushInFlight` 或 `backgroundFlushInFlight`。
- 请求进行中又有新状态到来，只设置 `flushQueued=true`。
- 成功后下一次最早 flush 间隔默认 2s。
- 第一次失败后最早间隔默认 5s。
- 多次失败后封顶默认 10s。
- 单个飞书请求默认 timeout 为 15s。

需要观察：

- 每个 stream 的 flush attempt 数、成功数、失败数、timeout 数。
- 每次 flush 的 plan：`noop`、`batchUpdate`、`fullRefresh`。
- `flushQueued` 发生次数，表示请求期间又有新状态进来。
- 每次 flush 从 schedule 到发起、从发起到结束的耗时。

### 增量更新

flush 阶段分四步：

```text
snapshotStreamingDesiredState(state)
  -> buildDesiredRenderSnapshot(state, snapshot)
  -> planStreamingSync(state, desiredRender)
  -> executeStreamingSyncPlan(...) 或 flushFullCardRefresh(...)
```

`planStreamingSync()` 只产出三类计划：

| 计划            | 触发条件                                                                          | 投递方式                                                                                |
| ------------- | ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `noop`        | desired 和 shadow 已一致                                                          | 不调用飞书 API                                                                           |
| `batchUpdate` | 只有可证明安全的局部差异                                                                  | `cardElement.content`、`cardElement.create`、`cardElement.patch` 或 `card.batchUpdate` |
| `fullRefresh` | shadow 不可信、metadata/action/layout 变化、history/tool 结构风险、周期性校正、小卡片直接刷新或用户文本边界更新 | `card.update` 写整张卡                                                                  |

`executeStreamingSyncPlan()` 可能调用：

- `card.batchUpdate`：批量 create/patch 元素。
- `cardElement.create`：追加元素。
- `cardElement.patch`：局部 patch 元素。
- `cardElement.content`：更新单个元素内容，常见目标是 `streaming_content`、`streaming_tasks`、`streaming_status`。

工具组支持稳定的子元素更新：工具详情使用独立 ID，结果变化通过 `cardElement.content` 更新；标题和边框通过仅含 `header` / `border` 的 patch 更新，新工具追加到原有组。此类 patch 不写 `expanded`、不替换 `elements`，且每个成功操作提交对应的中间 shadow，避免部分成功后重复追加。正常工具变化不走小卡整卡刷新规则；不兼容结构或缺少 element patch 能力时仍回退 full refresh。

工具组的追加和 patch 使用独立 `cardElement.create` / `cardElement.patch` 顺序执行，不合入 batch。2026-10-09 隔离群实测 batch 返回成功后，新工具正文的后续 content 请求仍报 `300313 not find elementID`；不能把 batch 成功当成新子元素已可更新的证据。

需要观察：

- 按 target 分组的耗时：`streaming_content`、`streaming_tasks`、`streaming_status`、tool/history element。
- `cardElement.content:streaming_status` 的频率和耗时，判断状态刷新是否占用预算。
- `batchUpdate` 的 action count、payload bytes、耗时。
- `patch` 是否导致 `shadowTrust=weak`，以及随后是否触发 full refresh。

### Full Refresh

入口是 `flushFullCardRefresh()`，底层调用 `card.update:streaming_refresh` 更新整张卡 JSON。Full refresh 通常比单 element update 更重，但在 shadow 不可信或结构变化时更可靠。

常见触发条件：

- `shadowTrust !== "trusted"`，例如 timeout、失败、慢 batch 或 patch 后进入 `shadow_unknown` / `shadow_weak`。
- actions、metadata、正文 layout signature 或 history signature 变化。
- history/tool append 需要 full refresh。
- 用户文本边界更新走 `direct_refresh_user_text`。
- 小卡片里如果本来要形成 batch，优先 `direct_refresh_small_card`。
- 非 historyDriven 卡片周期性 refresh。

需要观察：

- fullRefresh 次数和原因：`shadow_unknown`、`shadow_weak`、`direct_refresh_user_text`、`direct_refresh_small_card`、`periodic_refresh` 等。
- full refresh payload bytes、component count、耗时、超时次数。
- full refresh 后是否立即又有 `flushQueued`，表示刷新期间新状态继续堆积。

### 状态栏与活动时间

状态栏从 turn 开始显示，默认每 5 秒刷新一次。每次正文、思考、工具、任务或状态事件都算一次可见活动，并把“上次响应”归零；若这些事件本身已经触发卡片更新，状态栏必须使用同一个时刻立即重算，不能等下一次心跳。

所有运行中、续接和最终卡片共用同一套 footer 格式。状态字段（例如异常原因、已续接到下一条）排在最前，公共字段固定为“当前时刻 `HH:mm:ss` · 已运行时长 · 上次响应时长 · Context 使用 · 上一轮输入输出”；缺失字段省略，分隔符统一为 ` · `。时长使用紧凑格式并省略零值高位，例如 `3m11s`、`1h2m10s`、`0s`，不得补 `00h` 或混用中英文单位。

`stream_status_idle_start_seconds = 0` 表示从任务开始立即显示状态栏；`stream_status_check_interval_seconds = 5` 是默认心跳间隔。进程启动时只解析一次系统时区：shell `TZ` 优先，macOS/Windows 使用 runtime 系统时区，Linux 在 runtime 默认与系统文件冲突时读取 `/etc/timezone` 或 `/etc/localtime`；后续刷新只复用缓存的时区和 formatter，不得重复文件 I/O。这个 formatter 也是所有用户可见绝对时刻的唯一来源，包括 `/every`、`/then`、`/status`、会话活动时间、tmux/pty screen、hot-update 和 Web 状态页；不得再直接使用 `Date#getHours()` 或未指定时区的 `toLocaleString()`。持续时长仍使用 duration formatter，不参与时区换算。

### 卡片交互响应边界

飞书 `card.action.trigger` 必须在 2 秒内返回。SDK 回调只允许完成 callback data 解析、构造内部消息、入队并返回 toast；按钮、下拉、表单和确认卡共享这一条边界。文件扫描、配置写盘、命令执行、CardKit 恢复和卡片更新全部在返回后执行。`perf.feishu.card_action_response` 单独记录这段耗时，不能用后台命令的 `adapter.message.finished` 冒充 ACK 耗时。

CardKit create/update/settings/element 与 interactive/rich-card message 请求使用 10 秒上限；`card.idConvert` 只是恢复旧卡的优化路径，最多等待 2 秒，失败后立即创建替代卡。interactive delivery queue 仍按聊天保序，但任何可降级恢复请求都不得长期占住队头；`perf.delivery.queue_wait.queue_class` 用于区分 interactive 与 ordinary 排队。

新增工具与状态栏刷新必须保持为两个 CardKit 动作：先原子创建或更新工具 history，再单独更新 `streaming_status`。这既保持工具调用的原子边界，也让 footer 保留流式效果；不能为了合并请求而把工具正文和状态栏一起重绘成整张卡。

### 流式正文的空白保留

SDK 和原生 mirror 的正文快照共用 `applyUnifiedTurnHistoryModelTextSnapshot`。前缀比较和增量追加使用原始字符串，不能对快照或增量调用 `trim()`，也不能丢弃纯空白分片。例如 `This sample` → `This sample keeps` 的增量是 ` keeps`，开头的空格属于正文；换行、Markdown 硬换行和代码缩进同样必须保留。相同快照不重复追加，非前缀修订替换旧 assistant 正文并保留工具历史。

回归同时覆盖逐字符输入、仅含空白的分片、同一原生消息的多次替换、SDK/Codex 共用 reducer，以及工具事件穿插。真实飞书验收使用分段模型夹具，经用户入站、独立 daemon、原生 Codex 到流式卡片，最终以用户身份读回完整单词、段落和代码缩进；记录见 [空白保留验证](../testing/real-feishu/streaming-whitespace.md)。

### 流式出站附件

`<clk-send>` 不等待 turn completed。SDK runtime 从只包含 assistant answer 的累积快照检测完整块；tmux/mirror runtime 只从 assistant/commentary 正文检测。thinking、reasoning、状态栏和工具预览即使包含合法的 `<clk-send>`，也不得触发附件发送。

解析成功的协议块从展示正文提取为交付项。SDK 正文和 mirror `StreamingHistoryItem` 在送入卡片前共用该清理规则；原始 turn 文本继续保留到附件控制器和终态解析完成。无效块保留原文，文件链接（包括图片链接）和源码行号引用保留在正文，代码围栏、内联代码及转义示例不执行。流式控制器直接解析完整 Markdown 快照，不再截出标签后丢失代码上下文。源码位置误放进发送块或携带附件时转成正文链接，不查找带行号的文件，也不去掉行号后上传。

每个 turn 使用一个流式附件交付控制器：新发现的附件进入同聊天 interactive delivery queue，模型事件消费不等待远端发送；控制器按附件类型、路径、caption 和 name 去重。若结构化流式卡片仍在异步创建，附件 worker 必须先等待 adapter 返回真实 message id，再把附件回复到该卡片；不能用同步查询得到的空值把附件发成脱离当前 turn 的根消息。卡片创建失败时才沿用通道原有的降级发送。终态处理先等待已排队的附件发送收口，再从 final response 中删除已经成功发送的项，因此 completed 不会重复发送。中间发送失败的项不标记为成功，仍保留给终态交付重试。

### Finalize

入口是 `finalizeCard()`。

收尾超过前台等待预算后，后台交付任务继续持有卡片状态、回复目标和完整历史；`onMessageEnd()` 只登记交付完成后的清理，不能在模型结束时直接删除这些状态。后台收尾失败时也由同一任务执行结构化恢复。进入最后一页的终态写入后，晚到的图片刷新不得再写回流式卡片，避免覆盖完整正文或恢复停止按钮。下一轮可独立开始，不需要给 `/loop` 增加发送间隔。

1. 等待已有 flush 完成，等待时间是请求超时加一个额外缓冲。
2. 调用 `card.settings`，写入 `{ streaming_mode: false }`，sequence 递增。
3. 渲染最终卡片 JSON，包括最终正文、任务、工具、footer、actions 和 metadata。
4. 如果组件数超过上限，裁剪较早 history/tool 内容。
5. 调用 `card.update` 写最终卡。
6. 成功后按 completed/error 添加终态 reaction。

模型正文中的 CardKit Markdown 图片目标必须是飞书 `img_*` image key。本地路径、HTTP URL 等目标不能直接作为 image key 发送，否则飞书会以 `200570` 拒绝整张卡片。本地 Markdown 链接按扩展名识别图片，PNG/JPEG/GIF/WebP/BMP/ICO/TIFF 大小写无关，`[说明](路径)` 和 `![说明](路径)` 都会被提取为出站 artifact：通过飞书图片接口上传并回复当前流式卡，同时保留正文原链接及上下文；本地 `![]` 转为同标签、同目标的普通链接以兼容 CardKit。成功、失败和终态去重都不能删除原链接。其他文件链接保留在正文，流式和终态都不上传，非图片误写 `![]` 时降为普通链接；文件附件须由用户的发送请求触发模型输出 `<clk-send>`。上传失败的项在终态重试，仍失败则回复包含文件名和原因的错误提示。远程 URL 保持普通 Markdown。renderer 还会将绕过 artifact pipeline 的非 image-key 图片语法降级为可读文本，作为最后的 payload 防线。

如果 final `card.update` 失败，history-driven 卡片必须先用 `cardElement.content` 将已有 `streaming_status` 原位改成最终 footer，保持整张卡只有一个结尾状态栏。仅当该元素更新也失败或接口不可用时，才追加 `stream_done` 作为最后兜底；card id 已失效则直接进入消息级 fallback，不再发送必然失败的元素请求。

final full update 必须以 desired history 为权威。`responseText` 为空不代表卡片没有正文：mirror 在流式卡已包含正文时会传空 text 防止重复，工具和消息仍可能全部存在于 `historyItems`。因此 final renderer 的 content gate 同时检查 text、legacy tools 和 history；history-only 的 apply_patch 也必须在关闭 streaming mode 后完整保留。

error 终态不能只靠红色边框或泛化的 `Error` footer。runtime adapter 把真实错误写入 `FinalizedBridgeMirrorTurn.errorText`；feedback controller 从 JSON 中提取 type/message（非 JSON 则保留原文），压成最多 600 个 Unicode 字符的单行状态，先更新“当前步骤：❌ 原因 + 已运行时间 + context/token usage”，再关闭 streaming mode。final footer 复用同一条原因，并继续追加 adapter 计算的真实耗时和 context；错误、时间、token 信息不能互相覆盖。history 不再重复插入错误块。新版结构化 JSONL error 与旧版 TUI `■` fallback 共用这个字段，channel renderer 不识别 Codex 专属格式。

mirror source 可以提供独立于主 JSONL 的补充增量事件源，但补充事件仍必须归一化成 `BridgeMirrorRecord`，由同一个 reconcile、turn 和 delivery 生命周期消费。Kimi 的 `wire.jsonl` 在 provider 失败时可能没有 terminal；此时 source 增量读取同 session 的 `kimi-code.log`，只在完整 `ERROR turn failed` 及错误详情出现后合成 `task_complete(isError=true)`。active provider stream 与 mirror 必须复用这一个终态 parser；可重试的 `WARN llm request failed` 不代表终态，不能由任一路径提前终止 turn。补充游标与主 wire 游标分离，主 wire 未变化也会检查补充源，channel renderer 不解析 Kimi 日志。

Mirror首次接管一个没有任何读取或投递记录的会话时，只建立cursor，不回放已有历史。换群或Bridge重启恢复已有会话时，优先从持久化的 `mirror_read_position` 接续，读取最后事件签名之后的记录；旧数据没有该字段时先用 `last_progress_at`，再回退到 `mirror_last_event_at`。最后完整轮次的投递时间可能远早于当前进展，不能在已有读取位置时用它恢复整轮历史。

Cursor 的“选择历史同步范围”只暂停选择卡创建时已有的历史。即使用户尚未选择，之后开始的新轮次也继续同步；Bridge 重启后接管的当前回答同样不受旧选择阻挡。处理混合批次时，只清除历史范围内的缓冲、待重试投递和未完成卡片，新轮次的缓冲、重试与完成事件必须保留。历史预览也只收录该范围内的内容，不能不断吸收后续新回答。新旧划分沿用两分钟的新内容窗口，兼容 CLI 只有分钟精度的时间戳；没有时间戳的增量已经过读取位置去重，不能仅因缺时间就当作历史丢弃。

未处理的旧选择卡不能豁免后来发生的积压。若旧卡时间范围以外的记录再次满足积压条件，必须在创建任何输出卡之前暂停这批历史，生成新的选择卡，显示本次检测到的记录数、回复数和 UTC 时间范围；旧按钮失效。检测涵盖新读取的记录、缓冲和投递重试。重复轮询同一批历史不重复提醒；仅恢复一条刚生成的新回复也不重新提醒。用户可在同一张卡中分页查看最多 20 条回复摘要，或跳过历史；这不会批量补发历史工具过程。

Cursor CLI 2026.11 的 ACP 会把捕获的异常作为独立 `\n\nError: …` 消息块发送，然后仍返回 `end_turn`。ACP provider 在原生协议边界识别带异常类型的诊断块，转换成错误状态，不扫描普通回答或工具输出中的错误示例。对于 `RetriableError` 的 HTTP/2 CANCEL、unavailable 和 deadline_exceeded，在旧 prompt 已结束、连接仍可用且没有未确认完成的工具或交互时，最多自动续接 2 次，分别等待 1 秒、2 秒。`RetriableError: [resource_exhausted]` 同样最多续接 2 次，但等待 30 秒、60 秒，避免对容量或额度受限的上游快速重试；原生 ACP 诊断只提供字符串，没有 Retry-After，不能仅凭该错误判断具体限额。沿用原生会话，只提交核对既有进度后继续的指令，不重复原始输入。卡片显示续接次数；用户停止、后续输入中断或服务关闭会立即取消等待，不再提交旧任务。认证失败、执行进程断开、工具结果未确认及重试耗尽均明确标为失败。该机制只处理已知原生异常格式，不据此声称模型执行具有 exactly-once 保证。

需要观察：

- finalize 前等待 flush 的耗时和是否超时。
- `card.settings` 耗时。
- final `card.update` payload bytes、component count、耗时。
- background finalize 触发次数：`Streaming card finalize exceeded blocking budget`。

## 卡片结构

流式卡片按“稳定分区 + 局部元素 ID”组织，目标是让 adapter 能用 diff 决定低成本局部更新，必要时回退到 full refresh。

| 分区                 | 主要元素 ID                        | 数据来源                                    | 正常更新方式                                   | 失效时回退                              |
| ------------------ | ------------------------------ | --------------------------------------- | ---------------------------------------- | ---------------------------------- |
| Header             | header title、`streaming_tag_*` | stream metadata、bridge 标签 | metadata 变化触发 `card.update` full refresh | 关闭流式后 final `card.update`          |
| Metadata body tags | `runtime_meta_tags`            | runtime、model、effort tags；runtime 为无前缀 `codex`/`claude`/`kimi` 橙色 tag | full refresh                             | final `card.update`                |
| History / 正文容器     | `stream_history`               | `historyItems` 或正文 + tools              | 追加 markdown/tool panel 子元素               | full refresh 或续接新卡片                |
| Runtime notice       | `stream_notice_N`              | `RuntimeNoticeInfo`                       | 正文引用横幅，不改变 turn 终态                    | final full refresh                  |
| 正文 markdown        | `streaming_content`            | `pendingText`                           | `cardElement.content`                    | full refresh                       |
| 工具面板               | `stream_tool_N`                   | `toolCalls` 或 history tool panel        | create/append；工具结构变化倾向 full refresh      | full refresh 或续接新卡片                |
| 任务区                | `streaming_tasks`              | task progress                           | `cardElement.content`                    | full refresh                       |
| 状态区                | `streaming_status`             | elapsed/status/context usage            | `cardElement.content`                    | final full refresh 失败时原位写终态；原位失败才 append `stream_done` |
| Actions            | action rows                    | stream actions                          | full refresh                             | 关闭流式后 final `card.update`          |

这个分区不是 CardKit 原生概念，是 CodeLark adapter 的同步边界。`renderedHistoryElementJson`、`renderedToolSnapshots`、`renderedComponentCount` 等状态只表示“本地认为已经提交到飞书服务端的结构”，不能证明用户客户端已经完成重绘。

### Runtime 诊断与任务终态

错误的显示级别和生命周期影响是两个独立维度。runtime 可以报告一次局部操作失败，而当前 agent turn 仍正常完成；renderer 不得因为文本含 `Failed`、`error` 或终端使用红色符号就推导整轮失败。

- `RuntimeNoticeInfo` 表示不终止当前 turn 的可见诊断；feedback controller 通过通道级 `onRuntimeNotice` 投递，支持结构化流式 UI 的 adapter 将其作为独立 `runtime_notice` history item 追加到现有正文，以 `> ⚠️ **操作未完成**` 引用横幅显示，并明确任务仍在继续。没有该接口或投递失败时，controller 把同一引用块降级写入最终正文，不能静默丢失。
- turn 失败必须来自结构化 terminal event，或有明确生命周期语义的兼容诊断；它才改变 footer、任务状态和最终 reaction。
- session 终止还必须同时进入 runtime/session lifecycle，不能只靠正文横幅表达。
- runtime adapter 负责把原始事件分类；Feishu renderer 只消费公共 notice/terminal 合同，不包含 Codex、Claude、Kimi 专属字符串判断。

## 工具调用呈现契约

工具卡片的输入不是 Codex/Kimi 原始事件，而是公共中间层：runtime adapter 先生成 `ToolCallEvent` 和 `ToolCallDetail`，reducer 合成 `ToolCallInfo`，`ToolPresentation` 再给出标题动作、对象、证据摘要、图标和边框语义。Feishu renderer 不判断 runtime，也不解析 Codex wrapper 或 Kimi wire。

沿用既有的“历史记录”外层容器，并在每批工具事件上保留共用的“工具调用 · N”折叠栏；展开工具调用组后，每个工具仍有自己的折叠面板，即“历史记录 → 工具调用组 → 单工具”。单工具内部不再为长输出增加折叠。标题由代码拼成一行，依次显示动作图标、动作、对象和范围/命中数/输出行数/耗时/非零 exit code；过长时由 Feishu 自然换行。完成态使用 `📖/🔎/🛠️/💻` 等动作图标，运行中和异常仍使用状态图标；标题和详情不再重复 `Success`、`Completed` 或“完成”。

展开后必须能审计真实调用参数：command 使用 `bash` fence，read/search/generic 工具显示结构化参数。shell 中的 `rg`/`grep` 即使位于复合命令里，也保留搜索语义和完整原始 command；解析 query/path 时必须按带引号 token 的原始源码长度推进，不能把引号误当成路径。普通工具的 output 仍可在中间层用于标题的行数、命中数、exit code 等摘要，但默认不把 output 正文放进卡片；`apply_patch` 是例外，显示真实修改内容。多文件 patch 按文件分成独立代码块，每块按自己的目标文件后缀选择语言；所有文件共同使用一份 8000 字符/160 行预算，而不是每个文件各获得一份预算。`Script completed`、`Wall time`、`Chunk ID`、`Original token count` 等 transport envelope 在 adapter 层消费，不进入详情。

飞书 CardKit Markdown 对 fenced code 有一个客户端兼容问题：当 fence 正文包含字面 `${...}` 表达式时，即使完全没有内部反引号，整个代码块也可能被布局成一行。公共 `ToolCallDetail` 和 Markdown renderer 不得为此改写内容；只在 Feishu 出站预处理边界，把命中 `${` 的完整 fenced block 改成 CommonMark 四空格缩进代码块。该异常块会失去语言高亮，但换行和可复制正文必须保持；普通反引号、单独 `$`、单独 `{...}` 和其他 block 继续保留文件语言高亮。禁止使用零宽字符、反斜杠或 HTML entity 替换正文，因为这些方案会污染用户看到和复制的 patch。

若一次工具结果明确返回仍在运行的 background session/cell id，当前工具标题追加一次“后台终端 N”，方便后续等待工具与终端关联；详情不再重复该 id。这个标记属于产生 background id 的历史工具事件，不跨事件维护动态状态，也不因为后续 `wait` 完成而回写旧标题。普通已完成工具以及只消费既有 session 的 `wait` 不显示该标记。

所有长内容在生成 Markdown 之前调用同一个预览 helper，并同时受字符数和行数两个 hard upper bound 约束；任何一个先达到就停止。普通输入/输出预览上限为 1200 Unicode code points、30 行和 1500 UTF-8 bytes；显式 `showOutput` 以及长 shell 命令、MCP/dynamic 详情同样受限，不再绕过预览直接嵌入全文。原始工具结果不因展示限长而改写。patch 上限为 2400 code points 和 60 行；多文件分块不能乘算这份预算。省略提示写在代码块外。禁止对已经生成的 Markdown 盲切，否则会切掉 closing fence。读取、写入和单文件修改的标题只显示文件名，完整路径只在展开详情或 diff 中保留一次。多文件工具标题同样不能把已经包好的 inline-code Markdown 交给通用字符截断：文件名全部放得下就完整显示，放不下全部但能放下首个完整文件名时显示“`文件名` 等 N 个文件”，连一个完整文件名也放不下时只显示文件数量。Feishu 兼容层的缩进代码降级必须发生在预览完成之后，并覆盖完整 block。

## 本地镜像

创建后的 `FeishuCardState` 同时保存两类状态：

| 类型            | 代表字段                                                                                                                                                                                                                  | 含义                  |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- |
| Desired state | `pendingText`、`pendingTasksText`、`pendingStatusText`、`toolCalls`、`historyItems`、`metadata`、`actionRows`、`desiredRevision`                                                                                             | 本地现在希望卡片长什么样        |
| Remote shadow | `renderedText`、`renderedTasksText`、`renderedStatusText`、`renderedHistoryElementIds`、`renderedHistoryItemCount`、`renderedHistoryElementJson`、`renderedToolSnapshots`、`rendered*Signature`、`renderedComponentCount`、`shadowRevision`、`shadowTrust` | 本地认为已经被飞书服务端接受的卡片状态 |

Remote shadow 不是从飞书客户端反查出来的真实 DOM，而是 CodeLark 在每次 API 成功后提交的本地账本：

- `cardElement.content` 成功后，只更新对应 element 的 rendered 内容。
- `cardElement.create` / `patch` / `card.batchUpdate` 成功后，更新对应 history/tool element 的快照。
- `card.update` full refresh 成功后，用完整 desired render 覆盖 shadow。
- 慢 batch 或一般 patch 成功后，`shadowTrust` 会降级为 `weak`，下一轮优先整卡校正。上述不改动子元素及展开状态的工具标题/边框 patch 保持可信；失败和超时仍使 shadow 失效。
- 失败或 timeout 会把 shadow 视为不可信，后续投递倾向 full refresh。

这层 shadow 的价值是抑制重复投递：如果 desired snapshot 和 shadow 已一致，planner 直接返回 `noop`。

## 抑制碎片投递

CodeLark 不会让每个 mirror record 都触发一次远端请求。抑制碎片投递靠三层机制完成。

第一层是 desired 覆盖写。正文、任务、状态、工具和 history 事件到来时只覆盖本地最新状态；flush 还没发生时，中间态自然被合并。

第二层是 per-card flush gate。同一张卡同时只允许一个 `flushInFlight` 或 `backgroundFlushInFlight`。请求进行中又来了新状态，只设置 `flushQueued=true`，当前请求结束后再排下一轮。

第三层是拥塞窗口。成功后下一轮最早 flush 间隔使用基础间隔；失败后进入第一次失败间隔，再进入最大失败间隔。飞书请求默认也有超时保护，timeout 会进入失败路径。

这个设计牺牲了逐事件可见性，换来三个稳定性收益：

- 远端 API 频率受控。
- 飞书客户端弱网或慢刷新时，不会堆积大量过期更新。
- 每轮投递都基于最新 desired snapshot，而不是 replay 一串已经过时的事件。

## 打字机模式

CardKit 的 `streaming_mode` 只影响文本流式上屏的表现，不应成为卡片内容可靠同步的前提。CodeLark 当前的主要用户可见内容集中在正文区和工具区，各区域都允许用 full refresh 或最终普通卡片更新：

- 正文区：不强制流式。可以用 `cardElement.content` 更新固定 `streaming_content` 元素，也可以用 `card.update` / full refresh 直接写入全文。
- 状态区：不需要严格流式。`streaming_status` 可以用 `cardElement.content` 低频更新；如果结构变化或客户端不同步，可以接受 full refresh。
- 任务区：不需要严格流式。`streaming_tasks` 可以低频更新；多任务结构变化可以接受 full refresh。
- 工具区：不需要严格流式。历史记录内的单工具面板和 history/tool panel 追加不应依赖高频 `batchUpdate` 保证每个中间态都上屏。
- header、tag、actions、按钮、表单：不需要流式。运行中可以低频 full refresh；最终交互组件应在关闭流式后再更新。

飞书文档中的 `streaming_config.print_frequency_ms`、`print_step`、`print_strategy` 控制的是流式更新文本的打字机上屏，不控制 `batchUpdate` 组件树同步。因此不要把 `batchUpdate` 当成正文流式刷新机制。

## 长连接刷新

飞书侧的长连接负责把用户消息、云文档评论、群生命周期和卡片交互回调推到本地 bridge。CodeLark 订阅的关键事件和回调包括：

- `im.message.receive_v1`：IM 消息入口。
- `drive.notice.comment_add_v1`：云文档评论入口。
- `im.chat.member.bot.deleted_v1`：bot 被移出群。
- `im.chat.disbanded_v1`：群被解散。
- `card.action.trigger`：卡片按钮、表单和交互动作。

长连接刷新和流式卡片刷新是两条不同链路：

- 长连接刷新解决“飞书事件如何到达本地 bridge”。
- CardKit 刷新解决“本地 bridge 如何把 stream UI 状态写回飞书卡片”。

如果长连接断开，bridge 收不到新的用户输入或按钮回调；如果 CardKit 刷新失败，bridge 仍可能继续执行 runtime，但用户看到的卡片会停留在旧状态。排障时需要分别看 WebSocket/事件日志和 `perf.card.sync_plan`、`cardElement.*`、`card.update:*` 日志。

## 续接与飞书限制

飞书流式卡片有 200 个组件的限制，当前 adapter 使用 `STREAMING_CARD_COMPONENT_LIMIT=160` 作为组件软上限。组件数不是唯一风险，实际 CardKit 写入还会受 payload 大小、字符数和 markdown element 数影响；因此运行中还会用 `payload_bytes`、`payload_chars`、`markdown_count` 做提前续接判断。

历史驱动的卡片使用 `streaming-history-page.ts` 从原始历史的当前位置选择一个完整前缀。每页同时检查组件数和序列化后的UTF-8字节数，正文为最终footer预留1024 bytes；不会通过删除尚未送出的前部历史来满足容量限制。一个工具组可在工具之间分页，单条过长的Markdown或工具详情可在字符位置续接，分段保留Unicode字符和代码围栏；工具详情仍遵守既有预览长度/行数限制，不因此扩大或缩小预览。

续接顺序：

1. 根据上一页成功投递的游标，构造大小合规的下一页。
2. 创建下一张卡并确认IM消息发送成功。失败时原卡保持可用，沿现有退避机制重试续卡，不再把超大整卡刷新作为fallback。
3. 用相同stream key接管新卡，保留创建期间到来的新历史、状态和metadata。
4. 把旧卡标为“已续接到下一条”，关闭streaming，再用实际成功写入的shadow生成静态卡。旧卡收尾失败也不把消息输出回滚到旧卡。
5. 若仍有待送历史，继续安排下一次flush；runtime没有新事件时也会把积压页送完。收到终态时先送完剩余页，再关闭最终卡。

后台 `cardElement.content` 请求发生上述错误时，错误 handler 必须返回并等待续卡 Promise，直到新卡接管与旧卡收尾完成，再由请求的 `finally` 清理当前卡上的 `backgroundFlushInFlight`。只启动续卡就返回，会让清理先发生在旧卡；随后新卡继承已经完成的 Promise，所有后续刷新都只设置 `flushQueued`，直到终态等待超时才集中补发。终态到达时也必须等待这个恢复过程，不能提前终结旧卡。续卡失败则释放后台请求，保留原卡并按退避重试。

回归用例 `src/__tests__/unit/channels/feishu/feishu-stream-timeout-rollover.test.ts` 用 deferred CardKit 创建响应控制该时序，覆盖 200850/200860、创建期间新增内容、续卡后的 20 次实时更新、终态与续卡并发，以及续卡创建失败。使用 Node.js 24 运行 `node --import tsx --test src/__tests__/unit/channels/feishu/feishu-stream-timeout-rollover.test.ts`。2026-10-16 在修复前的 main 上，两个实时刷新用例均出现“已完成 Promise 留在新卡、刷新为零”，并发现终态提前结束旧卡；三项失败、一项通过，修正等待顺序后四项通过。离线测试缩短等待，不用截图中的 182 条消息或 10 张卡片数量作为通用判据。

2026-10-16 真实飞书验证在隔离群中运行产品 adapter：仅注入一次 `200850` 错误，其余 CardKit 创建/更新、IM 发送均通过 `lark-cli` 访问真实 API，检查结果来自用户身份读取。续卡创建期间的新内容得以保留，20 次更新在结束前发出，用户回读进度从 1 到 10 再到 19；关闭流式并写终态后，最终卡包含全部 20 条进度和结束正文，旧卡标记已续接，该轮共两张卡。当前测试用户在群中，群保留供查看。

本次流式用户回读会停留在前一版 snapshot：第 20 次请求成功后仍读到 19，关闭流式后才读到 20。即时逐帧相等的前三次手测判据失败记录保留，未用 API `code=0` 替代显示确认；最终检查以运行中可见进度持续前进、关闭流式后的完整卡片为准。证据位于该任务 worktree 的 `work/real-timeout-rollover-r4/report.json`。这验证 adapter 恢复和真实飞书卡片，不包含入站 WebSocket、模型执行或真实等待卡片过期的全链路场景。

游标包含原始 `historyItemOffset`、组内 `historyToolCallOffset` 和必要时的 `historyTextOffset`，不能用卡片组件数代替。旧卡静态内容直接来自成功写入的元素shadow；因此大型详情拆页后，旧卡不会重新带回完整详情或后续页的内容。

Mirror把最新读取位置保存在会话的 `mirror_read_position` 中，包含thread ID、最后一条事件的签名、时间、类型、角色、语义turn ID和事件数；不保存消息正文。解绑前保存该位置，新群绑定及bridge重启后都从它继续，已经在旧群读过的内容不会从本轮开头重放，解绑期间新增的事件仍会进入新群。事件签名用于区分时间戳相同的不同事件。Cursor Desktop transcript 是会整体重写和重排的snapshot，Cursor事件签名和turn ID因此只使用稳定内容身份，不能包含byte offset；重写时优先从上一语义turn之后恢复，同turn assistant revision只替换该turn的后续内容。升级前的offset签名无法可靠映射时先静默建立新基线，不能猜测并回放历史。Cursor 当前轮还保存已读取的稳定事件签名：SQLite 补齐的工具结果可能一直排在快照末尾，新正文插在它前面也必须识别为新增内容；暂时消失又恢复的旧修订不得重复发送。签名随读取位置持久化，进入下一轮后释放上一轮的集合，不保存消息正文。`mirror_last_event_at` 继续表示完整轮次的投递进度，不能代替读取位置；旧数据尚无读取位置时优先使用 `last_progress_at` 接续。绑定变更不停止runtime。Mirror的stream key包含binding ID，旧群卡片的异步收尾不会影响新群卡片。批量新事件超过单卡容量时才使用上述分页流程。

Codex app-server 的 mirror 卡片和权限问卷从 lifecycle 的原生 turn 回复目标取得话题。monitor/Agent 自动输入创建文字标题后，提交 `turn/start` 或 `turn/steer` 必须把 `outputReplyToMessageId` 传入该目标；`manual:` 只标识内部执行，不能因它不是飞书消息而把已经生成的真实标题 ID 一并丢弃。每次自动触发的新标题都会更新本次输出位置，人工显式指定的续接目标同样保留；thread 模式关闭且没有显式目标时，内部执行 ID 不会作为回复目标。

卡片内容超限与流式有效期结束必须分开处理。`card streaming timeout`（现场错误码 `200850`）或 `streaming mode is closed`（`300309`）表示该卡不能再使用流式增量接口，adapter 转为对同一 `card_id` 写普通卡片，继续保留正文、状态和停止按钮；没有新增正文的状态计时不得触发新消息。只有实际 payload 或组件容量不足才续页。上述 2026-10-16 注入超时后续卡的旧验收只证明当时的交接过程，不能证明长时间静默等待不会反复发卡。当前回归覆盖连续 48 次十分钟状态刻度、随后新正文和最终回答都更新原消息，以及真正超限时的续页与并发交接。首次建卡成功不代表 mirror 可用；自动化 payload 检查也不能代替飞书客户端视觉验收。

## 底层飞书 API

| 阶段           | SDK 调用                           | 关键参数                                                                                                  | 用途                                           |
| ------------ | -------------------------------- | ----------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| 创建 CardKit 卡 | `cardkit.v1.card.create`         | `data.type="card_json"`、`data.data=<card json>`                                                       | 在 CardKit 创建可复用卡片，获得 `card_id`               |
| 发送卡片消息       | `im.message.reply`               | `msg_type="interactive"`、`content={"type":"card","data":{"card_id":...}}`                             | 回复已有 IM 消息                                   |
| 发送卡片消息       | `im.message.create`              | `receive_id_type="chat_id"`、`msg_type="interactive"`、`content={"type":"card","data":{"card_id":...}}` | 主动向 chat 发送卡片                                |
| 更新固定文本区      | `cardkit.v1.cardElement.content` | `card_id`、`element_id`、`content`、`sequence`                                                           | 更新正文、任务、状态等固定 element                        |
| 追加元素         | `cardkit.v1.cardElement.create`  | `card_id`、`type="append"`、`target_element_id`、`elements`、`sequence`                                   | 追加 history/tool 子元素                          |
| 局部 patch     | `cardkit.v1.cardElement.patch`   | `card_id`、`element_id`、`partial_element`、`sequence`                                                   | 更新工具面板等结构的一部分                                |
| 批量更新         | `cardkit.v1.card.batchUpdate`    | `actions`、`sequence`                                                                                  | 合并 `add_elements` 和 `partial_update_element` |
| 整卡刷新         | `cardkit.v1.card.update`         | `card={type:"card_json",data:<card json>}`、`sequence`                                                 | full refresh 或最终定稿                           |
| 关闭流式         | `cardkit.v1.card.settings`       | `settings={"streaming_mode":false}`、`sequence`                                                        | 定稿；续接状态写入后关闭 streaming mode             |
| 终态 reaction  | `im.messageReaction.create`      | `message_id`、emoji type                                                                               | completed/error 结果提示                         |

所有 CardKit 更新都依赖递增的 `sequence`。关闭 streaming mode 本身也占用一个 sequence；普通 finalize 会先关闭 streaming mode 再写最终普通卡，rollover 先创建并发送下一张卡，再依次写旧卡“已续接到下一条”状态、关闭 streaming mode、写静态旧卡。禁止把 `card.settings` 当成客户端静态化的最后一步。

## 日志与性能观测

已经有的日志：

- `Request start/success/timeout/error`：所有 `withFeishuRequestTimeout()` 包裹的飞书 API 请求。
- `Streaming card create payload`：首屏卡片 payload 摘要。
- `Streaming sync plan`：每次 flush 的计划类型和原因。
- `Streaming card full refresh payload`：full refresh payload 摘要。
- `Streaming card threshold reached; opening continuation card`：组件或 payload 安全线触发续接，包含 `reason`、`component_count`、`payload_bytes`、`payload_chars`、`markdown_count`。
- `Final card update payload`：最终卡 payload 摘要。
- `cardElement.* failed`、`card.update streaming refresh failed`：更新失败。
- `Streaming batch shadow downgraded`：慢 batch 或 patch 导致 shadow trust 降级。
- `Streaming card perf summary` / `perf.card.lifecycle`：单张流式卡片生命周期汇总。

`Streaming card perf summary` 建议重点看：

- 基础：`stream_key`、`chat`、`card_id`、`message_id`、`duration_ms`。
- 首屏：`create_card_ms`、`send_message_ms`、`initial_payload_bytes`、`initial_component_count`。
- flush：`flush_attempts`、`flush_successes`、`flush_failures`、`flush_timeouts`、`flush_queued_count`。
- plan：`noop_count`、`batch_update_count`、`full_refresh_count`、`full_refresh_reasons`。
- API 汇总：`api_top` 按 `operation` 记录 `count`、`timeout_count`、`error_count`、`total_ms`、`max_ms`、`avg_ms`。
- payload：`max_payload_bytes`、`max_component_count`、`final_payload_bytes`、`final_component_count`。
- finalize：`finalize_wait_ms`、`settings_ms`、`final_update_ms`、`background_finalize`。

### 最终回答与原生后台补充

公式会在出站时转换为图片容器，转换后的 JSON 可能比 Markdown 分页时更大。收尾必须在关闭流式模式之前检查实际终态 payload；如果超限，收紧当前页预算并用同一历史游标继续分页，直到正文完整送达。只有当前正文已确认投递时，最终全量更新失败才可仅恢复状态栏；不能用状态栏更新成功代替正文投递成功。

Cursor 原生后台任务完成通知会生成独立轮次，并注入固定的 `Briefly inform the user about the task result and perform any follow-up actions (if needed).` 输入。解析器在这一明确的原生格式上保存 `inputTurnId`，补充轮次仍保持自身 ID，用于防止历史重放；输出目标按对应的真实输入轮次恢复。连续后台补充沿用同一来源，普通本地用户新输入建立自己的来源，不能自动继承旧飞书话题。
