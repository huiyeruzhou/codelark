---
name: condition-monitor
description: Use when a user asks to send one message to a specified CodeLark chat or Agent when an external condition becomes true. Creates a persistent, read-only Python condition monitor that stays silent while false, sends once when true, and then stops.
---

# Condition Monitor

Use this workflow for requests such as “when X is ready, notify chat Y” or “when condition X holds, send a message to Agent Y.” Do not use `/every` to make a model repeatedly inspect the condition, and do not recreate the removed `/auto` command.

## Gather the user contract

Collect these values before creating anything:

- Condition: infer a precise read-only assertion from the user's natural-language condition. Ask only if different interpretations would change the result.
- Interval: how often to poll.
- Target: the chat or Agent that should receive the notification.
- Delivery: ordinary Agent-lane input or a user-visible Feishu message.
- Content: exact notification text or card content.
- Feishu shape: text, post, or interactive card when delivery is user-visible.
- Mention: whether anyone must be @ mentioned. Keep `MENTION_USER_IDS` empty for no mention; otherwise list the exact user IDs and use the official representation for the selected Feishu `msg_type` in `MESSAGE_CONTENT`.

Ask the user for any missing choice that changes an external message. Do not force the user to write code; formulate the assertion yourself and keep it auditable.

## Resolve stable CodeLark targets

Use `codelark sessions --json` with compound filters. Resolve both the current conversation (monitor owner) and notification target to exactly one result. Copy each result's opaque `target` and `codelark_home`; never use a card number or construct an ID.

## Write the detector

Copy `scripts/condition_monitor_template.py` into a durable task directory such as `<owner-codelark-home>/condition-monitors/<name>.py`. Do not place a persistent monitor only in a disposable worktree or temporary directory. Fill its constants and implement `condition_is_met()`.

The assertion must be read-only. It may query APIs, files, processes, queues, or cluster state, but it must not create, restart, stop, resize, repair, or otherwise mutate the monitored resource. Use a domain-specific read skill when one exists.

The script protocol is fixed:

- `--describe`: output only `interval_seconds` and `timeout_seconds` JSON.
- `--check`: evaluate once without sending; exit 0 when true, 1 when false.
- `--tick`: evaluate once; exit 1 silently while false; when true, call `codelark send` with the stable monitor UUID as its idempotency key, return 0 only after successful delivery, and otherwise return 2.

For Agent delivery, configure `codelark send agent`. For a visible Feishu text/card, configure `codelark send message` with official `msg_type + content`. Keep `MENTION_USER_IDS` consistent with the user's explicit choice.

## Verify and register

Run the script with `--describe`, then `--check`. A false check is expected to exit 1 and print nothing. Do not run `--tick` against a true production condition as a dry run because it sends the real notification.

Register it:

```bash
codelark monitor create \
  --owner "<owner-target>" \
  --home "<owner-codelark-home>" \
  --script "/absolute/path/to/monitor.py" \
  --label "<short-readable-name>"
```

Record the returned stable task ID. CodeLark persists the task, restores running monitors after Bridge restart, runs each poll without a model turn, and marks it completed after the script sends successfully.

Inspect or cancel by stable identity:

```bash
codelark monitor list --home "<owner-codelark-home>" --json
codelark monitor cancel "<stable-task-id>" --home "<owner-codelark-home>"
```

Report the script path, stable task ID, interval, exact target, notification shape, mention choice, and dry-check result to the user.

话题通知（可选；在 `/thread-mode on` 群聊里自动开启）：
- 话题参数（`REPLY_TO_MESSAGE_ID`、`THREAD_KEY`、`THREAD_TITLE`）均为**可选**；普通主时间线群聊或单次通知可留空。即使配置了 `THREAD_KEY`，目标群未开启 `/thread-mode on` 时也会自动按普通主时间线发送，不会建帖。
- `DELIVERY_KIND="message"` 时，仅当需要将通知回复到指定话题时，才把目标群中本次发起消息的真实 `om_` ID 固定到 `REPLY_TO_MESSAGE_ID`（模板通过 `codelark send message --reply-to` 传递）。在目标群启用 `/thread-mode on` 后，通知会进入该消息的话题。不要使用监控 UUID、会话 ID、其他群消息或运行时最新消息作为目标；跨群通知必须单独指定目标群的话题来源。
- `DELIVERY_KIND="agent"` 时，**特别是在目标群已开启 `/thread-mode on`（例如 `codelark sessions --json` 返回 `"thread_mode": true`）的群聊里**，持续守护/多次刷新应**自动开启**稳定的 `THREAD_KEY`（可选配 `THREAD_TITLE`），通过 `codelark send agent --thread-key` 在目标群首次触发时自动创建一次话题根消息并在后续所有刷新中复用同一 thread，避免主时间线刷屏（若用户明确要求每次唤醒单独开帖或指定了已有 `REPLY_TO_MESSAGE_ID`，则按用户要求留空或传 `--reply-to <om_...>`）。`agent` 通知仍是向模型提交任务，不代表直接发送静态平台通知。
