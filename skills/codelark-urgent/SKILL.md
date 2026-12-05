---
name: codelark-urgent
description: Use when an agent running through CodeLark discovers that the user needs to approve permissions, confirm a high-risk action, authorize an external step, or respond to a blocking approval prompt, and must urgently buzz (飞书加急) the user via the `codelark urgent` CLI under strict rate limits (at most once per minute and 10 times per hour).
---

# CodeLark Urgent Approval Notification

当你在任务中发现需要用户**审批权限**、**确认高风险操作**、**完成外部授权**或**处理阻塞中的审批/确认卡片**时，使用 `codelark urgent` 对发给用户的消息执行飞书应用内加急提醒。

## 何时触发加急

仅在以下需要用户人工审批/决策才能继续推进的场景使用加急：

- 检测到需要用户审批权限（例如命令执行权限、敏感文件/目录修改权限、沙箱或网络权限确认、TUI 选择审批、飞书开放平台权限授权等）；
- 发出了 `<clk-ask>` 确认卡或权限审批提示，且任务阻塞等待用户操作；
- 用户明确要求某条通知必须加急提醒。

以下场景**不要**加急：

- 普通回复、阶段性进度汇报、已完成任务的总结；
- 非阻塞的普通提问或参考信息；
- 同一件审批事项短时间内已经加急过一次且尚未变化。

## 命令行用法

1. 先用 `codelark sessions --json` 定位当前会话（拿到唯一的 `target` 和 `codelark_home`）：

```bash
codelark sessions --json
```

2. 按场景选择加急方式（不传 `--user-id` 时会自动解析当前会话用户 `open_id`）：

- **场景 A：已有待审批卡片 / 正在等待用户点击当前对话卡片（推荐）**
  自动加急目标会话最新未决权限审批卡或当前活跃卡片，避免额外刷屏消息：

```bash
codelark urgent --target "<target>" --home "<codelark_home>"
```

- **场景 B：需要同时发送一条明确审批说明并加急**
  先发送一条橙色醒目提醒卡片，并立即对该消息加急：

```bash
codelark urgent \
  --target "<target>" \
  --home "<codelark_home>" \
  --text "需要您审批权限：<简述需要审批的操作和原因>" \
  --idempotency-key "<stable-unique-key>"
```

- **场景 C：加急指定机器人消息 ID**

```bash
codelark urgent --target "<target>" --home "<codelark_home>" --message-id "<om_...>"
```

- **可选：查看当前加急配额使用状态（不消耗次数）**

```bash
codelark urgent status --home "<codelark_home>" --json
```

## 严格限流与处理规范

CodeLark 在 Bridge 服务端按持久化滑动窗口强制执行以下硬限流（跨重启保留）：

- **1 分钟内最多加急 1 次**
- **1 小时内最多加急 10 次**

调用方必须遵守以下纪律：

1. **检查退出码与 JSON 输出**：只有退出码为 `0` 且返回 `ok: true` 时才可确认加急已送达；失败时不得声称“已加急通知”。
2. **遇到限流（退出码非 0 / `URGENT_RATE_LIMITED`）不要强行重试**：报错信息会给出剩余冷却秒数（如“请 45 秒后再试”）。不要循环重试或退化为多次 `codelark send message` 轰炸；在当前正常回复里说明等待用户审批即可。
3. **缺少飞书权限（错误码 `99991672` / `im:message.urgent`）**：如果命令返回飞书权限缺失错误及授权链接，直接把该授权链接发给用户开通并发布应用版本，不要重复重试。
4. **只能加急机器人自己发送的消息**：加急仅支持在当前会话由 CodeLark 机器人发出的消息。
