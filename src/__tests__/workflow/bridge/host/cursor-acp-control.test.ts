import '../../../setup/test-setup.js';
import assert from 'node:assert/strict';
import { it } from 'node:test';
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { initBridgeTestContext, RecordingAdapter } from '../../../helpers/bridge/test-bridge-utils.js';
import { _testOnly as manager } from '../../../../bridge/host/manager.js';
import { createConfigService } from '../../../../configuration/service.js';
import { sseEvent } from '../../../../runtime/sse.js';
import type { StreamChatParams } from '../../../../runtime/contracts.js';
import type { StreamingHistoryItem } from '../../../../domain/index.js';
import { tmuxCore } from '../../../../runtime/tmux/core.js';

async function until(check: () => boolean) {
  for (let i = 0; i < 600; i++) { if (check()) return; await delay(10); }
  assert.ok(check(), 'ACP input did not reach its next lifecycle state');
}

it('ACP without steer queues rapid follow-ups without cancelling, preserves both inputs and uses the latest reply target', { timeout: 15_000 }, async t => {
  const calls: StreamChatParams[] = [];
  const streams: ReadableStreamDefaultController<string>[] = [];
  const jobs: Promise<void>[] = [];
  const store = initBridgeTestContext({ llm: { streamChat(params) {
    calls.push(params);
    return new ReadableStream({ start(controller) {
      streams.push(controller);
      controller.enqueue(sseEvent('status', { session_id: 'acp-native-session' }));
      params.onInputAccepted?.();
    } });
  } } });
  manager.resetStateForTests();
  const session = store.createSession('ACP control', 'model', undefined, os.tmpdir());
  store.updateSession(session.id, { runtime: { activeRuntime: 'cursor', cursor: { provider: 'acp', sessionProvider: 'acp' } } });
  createConfigService({ migrate: false }).set({ kind: 'session', sessionId: session.id }, { runtime: { cursor: { provider: 'acp' } } });
  const address = { channelType: 'feishu', chatId: 'oc_cursor_acp_control' };
  store.upsertChannelChat({ ...address, bridgeSessionId: session.id });
  class Adapter extends RecordingAdapter {
    starts: Array<{ key?: string; origin?: string }> = [];
    reactions: string[] = [];
    reactionEvents: Array<{ id: string; emoji: string }> = [];
    removedReactions: Array<{ id: string; reactionId: string; emoji?: string }> = [];
    histories: StreamingHistoryItem[][] = [];
    finalHistories = new Map<string, StreamingHistoryItem[]>();
    historyByStream = new Map<string, StreamingHistoryItem[]>();
    onMessageStart(_chat: string, key?: string, origin?: string) { this.starts.push({ key, origin }); }
    supportsStructuredStreamingUi() { return true; }
    onStreamText() {}
    hasActiveStreamingUi() { return true; }
    onStreamHistory(_chat: string, items: StreamingHistoryItem[], key?: string) {
      this.histories.push(structuredClone(items));
      this.historyByStream.set(key || '', structuredClone(items));
    }
    async onStreamEnd(_chat: string, _status: unknown, _text?: string, key?: string) {
      this.finalHistories.set(key || '', structuredClone(this.historyByStream.get(key || '') || []));
      return true;
    }
    async addMessageReaction(id: string, emoji: string) {
      if (emoji === 'Get') this.reactions.push(id);
      this.reactionEvents.push({ id, emoji });
      return `${id}:${emoji}`;
    }
    async removeMessageReaction(id: string, reactionId: string, emoji?: string) {
      this.removedReactions.push({ id, reactionId, emoji });
    }
  }
  const adapter = new Adapter();
  const originalCapture = tmuxCore.capturePane;
  tmuxCore.capturePane = async () => { throw new Error('ACP must not inspect or drive tmux'); };
  let closed = 0;
  const finish = (index: number, outcome = 'completed') => {
    streams[index]!.enqueue(sseEvent('result', { session_id: 'acp-native-session', outcome }));
    streams[index]!.close(); closed++;
  };
  t.after(async () => {
    for (let i = closed; i < streams.length; i++) { try { finish(i, 'aborted'); } catch {} }
    await Promise.allSettled(jobs);
    tmuxCore.capturePane = originalCapture;
    manager.resetStateForTests();
  });
  const msg = (text: string, id: string) => ({ address, text, messageId: id, timestamp: Date.now() });
  const first = msg('先分析这个问题', 'om_initial');
  assert.equal(manager.shouldBypassSessionLock(first), true, 'ACP has an independent intake even before its first turn');
  assert.equal(manager.adapterImmediateLane(first, 'bypass')?.laneKind, 'control');
  jobs.push(manager.handleMessageWithoutDeliveryWait(adapter, first));
  await until(() => calls.length === 1);
  streams[0]!.enqueue(sseEvent('text', '正在分析。'));
  let cancellations = 0;
  calls[0]!.abortController!.signal.addEventListener('abort', () => { cancellations++; });
  jobs.push(manager.handleMessageWithoutDeliveryWait(adapter, msg('先修复吞吐', 'om_followup_1')));
  jobs.push(manager.handleMessageWithoutDeliveryWait(adapter, msg('并保留数值精度', 'om_followup_2')));
  await until(() => adapter.reactionEvents.length === 3);
  assert.deepEqual(adapter.reactionEvents, [
    { id: 'om_initial', emoji: 'Get' },
    { id: 'om_followup_1', emoji: 'Typing' },
    { id: 'om_followup_2', emoji: 'Typing' },
  ], 'queued follow-ups must immediately react with Typing while waiting in the queue');
  await delay(30);
  assert.equal(cancellations, 0);
  assert.equal(calls.length, 1, 'next prompt must wait for natural completion when steer is unavailable');
  streams[0]!.enqueue(sseEvent('text', '自然结束前已生成的最后一句。'));
  streams[0]!.enqueue(sseEvent('tool_use', { id: 'tail-tool', name: 'Shell', input: { command: 'pwd' } }));
  streams[0]!.enqueue(sseEvent('tool_result', { tool_use_id: 'tail-tool', content: '/isolated', is_error: false }));
  finish(0);
  await until(() => calls.length === 2);
  assert.equal(calls[1]!.cursorProvider, 'acp');
  assert.equal(calls[1]!.cursorSessionId, 'acp-native-session');
  assert.equal(calls[1]!.prompt, '先修复吞吐\n\n并保留数值精度');
  assert.equal(adapter.starts.at(-1)?.origin, 'om_followup_2');
  await until(() => adapter.reactions.length === 3 && adapter.removedReactions.length === 2);
  assert.deepEqual(adapter.reactions, ['om_initial', 'om_followup_1', 'om_followup_2']);
  assert.deepEqual(adapter.removedReactions.map((r) => ({ id: r.id, emoji: r.emoji })), [
    { id: 'om_followup_1', emoji: 'Typing' },
    { id: 'om_followup_2', emoji: 'Typing' },
  ], 'queued follow-ups must clear Typing and switch to Get once accepted by the model');
  streams[1]!.enqueue(sseEvent('text', '两个要求都已接收。'));
  finish(1);
  await Promise.all(jobs);
  const oldKey = adapter.starts[0]!.key!;
  await until(() => adapter.finalHistories.has(oldKey));
  assert.match(JSON.stringify(adapter.finalHistories.get(oldKey)), /自然结束前已生成的最后一句/,
    'the original card must retain output through natural completion');
  assert.doesNotMatch(JSON.stringify(adapter.finalHistories.get(oldKey)), /两个要求都已接收/);
  assert.match(JSON.stringify(store.getMessages(session.id).messages), /自然结束前已生成的最后一句/,
    'completed output remains in local history exactly once');
  assert.equal(calls.length, 2, 'both rapid follow-ups share one next prompt, without replay');
  jobs.push(manager.handleMessageWithoutDeliveryWait(adapter, {
    ...msg('迁移后的追加', 'manual:migration-once'),
    outputReplyToMessageId: 'om_existing_topic', raw: { manualIngress: true },
  }));
  await until(() => calls.length === 3);
  assert.equal(adapter.starts.at(-1)?.origin, 'om_existing_topic', 'manual continuation preserves its explicit real topic');
  assert.match(adapter.starts.at(-1)?.key || '', /manual:migration-once$/, 'execution identity stays independent of the topic');
  assert.equal(calls[2]!.prompt, '迁移后的追加');
  assert.equal(adapter.reactions.length, 3, 'manual delivery cannot react to an unrelated user message');
  finish(2);
  await Promise.all(jobs);
  assert.equal(store.getSession(session.id)?.runtime?.cursor?.sessionProvider, 'acp');
  assert.ok(adapter.histories.some(items => JSON.stringify(items).includes('先修复吞吐')),
    'ACP user input must appear in the card without a transcript mirror');
  await manager.reconcileMirrorSubscriptions();
  assert.equal(store.getSession(session.id)?.runtime?.cursor?.sessionId, 'acp-native-session',
    'the absent TUI transcript must not clear the ACP identity');
});

it('ACP commands stay separate from rapid follow-ups; malformed compact and goal help do not interrupt work', { timeout: 15_000 }, async t => {
  const calls: StreamChatParams[] = [];
  const streams: ReadableStreamDefaultController<string>[] = [];
  const jobs: Promise<void>[] = [];
  const store = initBridgeTestContext({ llm: { streamChat(params) {
    calls.push(params);
    return new ReadableStream({ start(controller) {
      streams.push(controller);
      controller.enqueue(sseEvent('status', { session_id: 'native-goal-session' }));
      params.onInputAccepted?.();
    } });
  } } });
  manager.resetStateForTests();
  const session = store.createSession('ACP commands', 'model', undefined, os.tmpdir());
  store.updateSession(session.id, { runtime: { activeRuntime: 'cursor', cursor: { provider: 'acp', sessionProvider: 'acp' } } });
  createConfigService({ migrate: false }).set({ kind: 'session', sessionId: session.id }, { runtime: { cursor: { provider: 'acp' } } });
  const address = { channelType: 'feishu', chatId: 'oc_cursor_acp_commands' };
  store.upsertChannelChat({ ...address, bridgeSessionId: session.id });
  const adapter = new RecordingAdapter();
  const message = (text: string, id: string) => ({ address, text, messageId: id, timestamp: Date.now() });
  const finish = (index: number) => {
    streams[index]!.enqueue(sseEvent('text', `完成 ${index}`));
    streams[index]!.enqueue(sseEvent('result', { session_id: 'native-goal-session', outcome: 'completed' }));
    streams[index]!.close();
  };
  t.after(async () => {
    for (const stream of streams) { try { stream.close(); } catch {} }
    await Promise.allSettled(jobs);
    manager.resetStateForTests();
  });
  jobs.push(manager.handleMessageWithoutDeliveryWait(adapter, message('当前工作', 'om_work')));
  await until(() => calls.length === 1);
  await manager.handleMessage(adapter, message('//compact extra', 'om_compact'));
  await manager.handleMessage(adapter, message('//goal', 'om_goal_help'));
  assert.equal(calls[0].abortController!.signal.aborted, false);
  assert.equal(calls.length, 1);
  assert.match(JSON.stringify(adapter.sent), /用法/);
  assert.match(JSON.stringify(adapter.sent), /目标及完成条件/);
  jobs.push(manager.handleMessageWithoutDeliveryWait(adapter, message('先记住约束', 'om_before')));
  jobs.push(manager.handleMessageWithoutDeliveryWait(adapter, { ...message('//goal 完成修复并验证', 'om_goal'), contextText: '<quoted_message>thread source</quoted_message>' }));
  jobs.push(manager.handleMessageWithoutDeliveryWait(adapter, { ...message('//compact', 'om_compact_valid'), contextText: '<quoted_message>thread source</quoted_message>' }));
  jobs.push(manager.handleMessageWithoutDeliveryWait(adapter, message('补充说明', 'om_after')));
  await delay(20);
  assert.equal(calls[0].abortController!.signal.aborted, true);
  finish(0);
  await until(() => calls.length === 2);
  assert.equal(calls[1].prompt, '先记住约束');
  finish(1);
  await until(() => calls.length === 3);
  assert.equal(calls[2].prompt, '/goal 完成修复并验证\n\n<quoted_message>thread source</quoted_message>');
  finish(2);
  await until(() => calls.length === 4);
  assert.equal(calls[3].prompt, '/compact');
  jobs.push(manager.handleMessageWithoutDeliveryWait(adapter, message('压缩中追加', 'om_during_compact')));
  await delay(20);
  assert.equal(calls[3].abortController!.signal.aborted, false, 'ordinary input must not cancel compaction');
  finish(3);
  await until(() => calls.length === 5);
  assert.equal(calls[4].prompt, '补充说明\n\n压缩中追加');
  finish(4);
  await Promise.all(jobs);
  assert.ok(calls.slice(1).every(call => call.cursorSessionId === 'native-goal-session'));
});

it('ACP steer reacts with Get immediately, queued fallback shows Typing then swaps to Get on FIFO drain or clears on /stop', { timeout: 15_000 }, async t => {
  const calls: StreamChatParams[] = [];
  const streams: ReadableStreamDefaultController<string>[] = [];
  const jobs: Promise<void>[] = [];
  const store = initBridgeTestContext({ llm: { streamChat(params) {
    calls.push(params);
    return new ReadableStream({ start(controller) {
      streams.push(controller);
      controller.enqueue(sseEvent('status', { session_id: 'acp-steer-session' }));
      params.onInputAccepted?.();
    } });
  } } });
  manager.resetStateForTests();
  const session = store.createSession('ACP steer reactions', 'model', undefined, os.tmpdir());
  store.updateSession(session.id, { runtime: { activeRuntime: 'cursor', cursor: { provider: 'acp', sessionProvider: 'acp' } } });
  createConfigService({ migrate: false }).set({ kind: 'session', sessionId: session.id }, { runtime: { cursor: { provider: 'acp' } } });
  const address = { channelType: 'feishu', chatId: 'oc_cursor_acp_steer_reactions' };
  store.upsertChannelChat({ ...address, bridgeSessionId: session.id });
  class SteerAdapter extends RecordingAdapter {
    reactionEvents: Array<{ id: string; emoji: string }> = [];
    removedReactions: Array<{ id: string; reactionId: string; emoji?: string }> = [];
    async addMessageReaction(id: string, emoji: string) {
      this.reactionEvents.push({ id, emoji });
      return `${id}:${emoji}`;
    }
    async removeMessageReaction(id: string, reactionId: string, emoji?: string) {
      this.removedReactions.push({ id, reactionId, emoji });
    }
  }
  const adapter = new SteerAdapter();
  let steerAvailable = false;
  const steeredIds: string[] = [];
  manager.setCursorAcpSteerHandlerForTests(async (_sessionId, _text, messageId) => {
    if (!steerAvailable) return false;
    steeredIds.push(messageId);
    return true;
  });
  const finish = (index: number) => {
    streams[index]!.enqueue(sseEvent('text', `完成 ${index}`));
    streams[index]!.enqueue(sseEvent('result', { session_id: 'acp-steer-session', outcome: 'completed' }));
    streams[index]!.close();
  };
  t.after(async () => {
    for (const stream of streams) { try { stream.close(); } catch {} }
    await Promise.allSettled(jobs);
    manager.resetStateForTests();
  });
  const msg = (text: string, id: string) => ({ address, text, messageId: id, timestamp: Date.now() });

  // 1. Idle turn starts normally -> Get reaction via onInputAccepted
  jobs.push(manager.handleMessageWithoutDeliveryWait(adapter, msg('开始跑任务', 'om_turn1')));
  await until(() => calls.length === 1);
  await until(() => adapter.reactionEvents.some((e) => e.id === 'om_turn1' && e.emoji === 'Get'));

  // 2. Native steer succeeds -> Get immediately (already sent, never Typing)
  steerAvailable = true;
  await manager.handleMessageWithoutDeliveryWait(adapter, msg('直接 steer 第一条', 'om_steer_1'));
  assert.deepEqual(steeredIds, ['om_steer_1']);
  assert.deepEqual(adapter.reactionEvents.filter((e) => e.id === 'om_steer_1'), [{ id: 'om_steer_1', emoji: 'Get' }]);
  assert.equal(calls.length, 1);

  // 3. Temporary steer unavailability -> message enters queue and gets Typing (waiting)
  steerAvailable = false;
  jobs.push(manager.handleMessageWithoutDeliveryWait(adapter, msg('临时进队列', 'om_queued_1')));
  await until(() => adapter.reactionEvents.some((e) => e.id === 'om_queued_1' && e.emoji === 'Typing'));
  assert.equal(adapter.reactionEvents.some((e) => e.id === 'om_queued_1' && e.emoji === 'Get'), false);
  assert.equal(calls.length, 1);

  // 4. Steer recovers; next user message must NOT be permanently blocked by om_queued_1.
  // om_queued_1 drains via steer in FIFO order (clears Typing -> adds Get), then om_steer_2 steers (-> Get).
  steerAvailable = true;
  await manager.handleMessageWithoutDeliveryWait(adapter, msg('数据咋样了', 'om_steer_2'));
  assert.deepEqual(steeredIds, ['om_steer_1', 'om_queued_1', 'om_steer_2']);
  await until(() => adapter.removedReactions.some((r) => r.id === 'om_queued_1' && r.emoji === 'Typing'));
  assert.ok(adapter.reactionEvents.some((e) => e.id === 'om_queued_1' && e.emoji === 'Get'));
  assert.deepEqual(adapter.reactionEvents.filter((e) => e.id === 'om_steer_2'), [{ id: 'om_steer_2', emoji: 'Get' }]);

  // 5. Queued message cancelled by /stop -> Typing is removed and never receives Get
  steerAvailable = false;
  jobs.push(manager.handleMessageWithoutDeliveryWait(adapter, msg('被停止取消的排队消息', 'om_cancelled')));
  await until(() => adapter.reactionEvents.some((e) => e.id === 'om_cancelled' && e.emoji === 'Typing'));
  await manager.handleMessageWithoutDeliveryWait(adapter, msg('/stop', 'om_stop_cmd'));
  await until(() => adapter.removedReactions.some((r) => r.id === 'om_cancelled' && r.emoji === 'Typing'));
  assert.equal(adapter.reactionEvents.some((e) => e.id === 'om_cancelled' && e.emoji === 'Get'), false);

  finish(0);
  await Promise.all(jobs);
  assert.equal(calls.length, 1);
});
