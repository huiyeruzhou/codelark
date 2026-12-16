import '../../../setup/test-setup.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, it } from 'node:test';
import { CODELARK_HOME } from '../../../../configuration/paths.js';
import { createConfigService } from '../../../../configuration/service.js';
import { BaseChannelAdapter } from '../../../../channels/contracts.js';
import type { InboundMessage, OutboundMessage, SendResult, StreamingHistoryItem } from '../../../../domain/index.js';
import type { StreamChatParams } from '../../../../runtime/contracts.js';
import { sseEvent } from '../../../../runtime/sse.js';
import { initBridgeTestContext } from '../../../helpers/bridge/test-bridge-utils.js';
import * as router from '../../../../bridge/host/channel-router.js';
import { _testOnly, registerAdapter } from '../../../../bridge/host/manager.js';
import { listThenTasks, updateThenTask, finishLoopIteration, createThenTask, claimNextPendingThenTaskForSession } from '../../../../bridge/automation/then-tasks.js';
import { listEveryTasks } from '../../../../bridge/automation/every-tasks.js';
import { parseLoopDeadline } from '../../../../bridge/automation/loop-deadline.js';
import { ensureScheduledTaskReplyTarget } from '../../../../bridge/automation/task-reply-target.js';

const address = { channelType: 'feishu-scheduled', channelProvider: 'feishu', chatId: 'oc_scheduled', userId: 'ou_test' };
class Adapter extends BaseChannelAdapter {
  readonly channelType = address.channelType;
  readonly provider = 'feishu';
  sent: OutboundMessage[] = [];
  starts: Array<{ chat: string; key?: string; target?: string }> = [];
  histories: StreamingHistoryItem[][] = [];
  ends: Array<{ status: string; text: string }> = [];
  titleResult?: SendResult;
  titleCount = 0;
  verifyTargetResult: 'valid' | 'missing' | 'unknown' = 'valid';
  verifyTargetCalls: string[] = [];
  async start() {} async stop() {} isRunning() { return true; }
  consumeOne(): Promise<InboundMessage | null> { return Promise.resolve(null); }
  validateConfig() { return null; } isAuthorized() { return true; }
  supportsStructuredStreamingUi() { return true; }
  async verifyThreadReplyTarget(_chatId: string, messageId: string) {
    this.verifyTargetCalls.push(messageId);
    return this.verifyTargetResult;
  }
  async send(message: OutboundMessage) {
    this.sent.push(message);
    if (message.startNewThread) return this.titleResult || { ok: true, messageId: `om_generated_title_${++this.titleCount}` };
    return { ok: true, messageId: `om_sent_${this.sent.length}` };
  }
  onMessageStart(_chat: string, key?: string, target?: string) { this.starts.push({ chat: _chat, key, target }); }
  onStreamText() {}
  onStreamHistory(_chat: string, items: StreamingHistoryItem[]) { this.histories.push(structuredClone(items)); }
  async onStreamEnd(_chatId: string, status: 'completed' | 'interrupted' | 'error', text: string) {
    this.ends.push({ status, text });
    return false;
  }
}
async function until(predicate: () => boolean, timeout = 5_000) {
  const end = Date.now() + timeout;
  while (!predicate()) { assert(Date.now() < end, 'scheduled task did not reach expected state'); await new Promise(r => setTimeout(r, 20)); }
}
function fixture(thread = true, inputAddress = address, streamChat?: (params: StreamChatParams) => ReadableStream<string>) {
  const calls: StreamChatParams[] = [];
  const store = initBridgeTestContext({ llm: { streamChat(params) {
    calls.push(params);
    if (streamChat) return streamChat(params);
    return new ReadableStream({ start(controller) {
      controller.enqueue(sseEvent('text', `result: ${params.prompt}`));
      controller.enqueue(sseEvent('result', { session_id: 'scheduled-native-id' }));
      controller.close();
    } });
  } } });
  _testOnly.resetStateForTests();
  createConfigService({ migrate: false, env: {} }).set({ kind: 'home' }, { channels: [{ id: address.channelType, provider: 'feishu', alias: 'Scheduled', enabled: true,
    config: { threadReplyChats: thread ? [address.chatId] : [], streamingEnabled: true } }] });
  const binding = router.createBinding(inputAddress, '/tmp/scheduled-thread-test');
  createConfigService({ migrate: false, env: {} }).set({ kind: 'session', sessionId: binding.bridgeSessionId }, { runtime: { claude: { provider: 'sdk' } } });
  store.updateSession(binding.bridgeSessionId, { runtime: { activeRuntime: 'claude' }, runtime_status: 'idle' });
  const adapter = new Adapter(); registerAdapter(adapter);
  const send = (text: string, extra: Partial<InboundMessage> = {}) => _testOnly.handleMessage(adapter, {
    address: inputAddress, text, messageId: 'om_command', timestamp: Date.now(), ...extra,
  });
  return { adapter, calls, store, binding, send };
}
beforeEach(() => { fs.rmSync(path.join(CODELARK_HOME, 'data'), { recursive: true, force: true }); fs.rmSync(path.join(CODELARK_HOME, 'config.toml'), { force: true }); });
afterEach(() => _testOnly.resetStateForTests());

it('echoes the quoted original and the reply while delivering the original context to the model', async () => {
  const f = fixture(false);
  const contextText = '<quoted_message platform="feishu" message_id="om_report" message_type="text">\n迁移报告\nQUOTE_END\n</quoted_message>';
  await f.send('1', { contextText });
  assert.equal(f.calls[0].prompt, `${contextText}\n\n1`);
  const users = f.adapter.histories.flat().filter(item => item.type === 'markdown' && item.role === 'user');
  assert(users.some(item => item.type === 'markdown' && item.content.includes('迁移报告\nQUOTE_END\n\n**本次回复**：\n\n1')));
  assert(users.every(item => item.type !== 'markdown' || !item.content.includes('<quoted_message')));
  assert.equal(f.calls[0].acpTurnContext?.userText, '**引用消息**：\n迁移报告\nQUOTE_END\n\n**本次回复**：\n\n1');
});

it('sets /loop-until on the current loop, preserves it on edits and stops future sends without aborting the active round', async () => {
  const streams: ReadableStreamDefaultController<string>[] = [];
  const f = fixture(false, address, () => new ReadableStream({ start(controller) { streams.push(controller); } }));
  await f.send('/loop original');
  await until(() => streams.length === 1);
  const original = listThenTasks()[0];
  await f.send('/loop-until 2099.12.06-07:00:00');
  let task = listThenTasks()[0];
  assert.equal(task.id, original.id);
  assert.equal(task.prompt, 'original');
  assert.equal(task.loop?.deadline?.until, '2099-12-05T23:00:00.000Z');
  await f.send('/loop edited');
  assert.deepEqual(listThenTasks()[0].loop, task.loop);
  await f.send('/loop-until 2000.12.06-07:00:00+0 expired prompt');
  task = listThenTasks()[0];
  assert.equal(task.prompt, 'expired prompt');
  assert.equal(task.id, original.id);
  assert.equal(task.loop?.triggeredCount, 1);
  assert.equal(f.calls[0].abortController?.signal.aborted, false);
  streams[0].enqueue(sseEvent('text', 'finished active round'));
  streams[0].close();
  await until(() => listThenTasks()[0].status === 'pending');
  await f.send('/loop');
  assert(f.adapter.sent.some(message => message.text.includes('已到截止时间') && message.text.includes('2000年12月6日 15:00（北京时间）')));
  await f.send('/loop another edit');
  assert.equal(listThenTasks()[0].loop?.deadline?.until, task.loop?.deadline?.until);
  _testOnly.resetStateForTests(); registerAdapter(f.adapter); _testOnly.startPersistedThenTasks();
  assert.equal(claimNextPendingThenTaskForSession(task.bridgeSessionId), null);
  await f.send('/then still allowed');
  await until(() => streams.length === 2);
  assert.deepEqual(f.calls.map(call => call.prompt), ['original', 'still allowed']);
  streams[1].close();
  await until(() => listThenTasks({ statuses: ['completed'] }).length === 1);
  await f.send('/loop-until 2099.12.06-07:00:00+8');
  await until(() => streams.length === 3);
  assert.equal(f.calls[2].prompt, 'another edit');
  await f.send('/loop no'); streams[2].close();
  await until(() => listThenTasks({ statuses: ['running', 'pending'] }).length === 0);
});

it('validates /loop-until before mutation and can create a cutoff loop with an optional prompt', async () => {
  const f = fixture(false);
  await f.send('/loop-until 2099.12.06-07:00:00');
  assert.equal(listThenTasks().length, 0);
  assert(f.adapter.sent.some(message => message.text.includes('追加 prompt')));
  await f.send('/loop-until 2000.12.06-07:00:00 UTC-03:30 create me');
  const original = listThenTasks()[0];
  assert.equal(original.prompt, 'create me');
  assert.equal(original.loop?.deadline?.until, '2000-12-06T10:30:00.000Z');
  for (const invalid of ['2026.02.30-12:00:00', '2026.12.06-07:00:00 Asia/Invalid', 'tomorrow']) {
    await f.send(`/loop-until ${invalid}`);
    assert.deepEqual(listThenTasks()[0], original);
  }
  assert.equal(f.calls.length, 0);
});

it('enforces the exact cutoff across cooldown, a persisted restart and another session without changing /then', () => {
  const f = fixture(false);
  const deadline = parseLoopDeadline('2000.12.06-07:00:00');
  const task = createThenTask({ bridgeSessionId: f.binding.bridgeSessionId, address, prompt: 'bounded', loop: true, deadline });
  updateThenTask(task.id, { loop: { ...task.loop!, pausedUntil: new Date(Date.now() + 30 * 60_000).toISOString() } });
  _testOnly.startPersistedThenTasks();
  assert.equal(f.calls.length, 0);
  assert.equal(claimNextPendingThenTaskForSession(task.bridgeSessionId, Date.now() + 60 * 60_000), null);
  const other = createThenTask({ bridgeSessionId: 'unrelated', address, prompt: 'legacy unbounded', loop: true });
  assert.equal(claimNextPendingThenTaskForSession('unrelated')?.id, other.id);
  const future = createThenTask({ bridgeSessionId: 'boundary', address, prompt: 'until', loop: true, deadline });
  const time = Date.parse(deadline.until);
  assert.equal(claimNextPendingThenTaskForSession('boundary', time - 1)?.id, future.id);
  finishLoopIteration(future.id, 'completed', undefined, time);
  assert.equal(claimNextPendingThenTaskForSession('boundary', time), null);
  assert.equal(listThenTasks({ bridgeSessionId: 'boundary' })[0].loop?.triggeredCount, 1);
});

it('rechecks cutoff after awaiting the scheduled topic title and before starting a model turn', async () => {
  const f = fixture(true);
  let release!: () => void;
  let titlePending = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const send = f.adapter.send.bind(f.adapter);
  f.adapter.send = async message => {
    if (message.startNewThread) { titlePending = true; await gate; }
    return send(message);
  };
  await f.send('/loop-until 2099.12.06-07:00:00 queued work');
  await until(() => titlePending);
  await f.send('/loop-until 2000.12.06-07:00:00');
  release();
  await until(() => listThenTasks()[0].status === 'pending');
  assert.equal(f.calls.length, 0);
  assert.deepEqual(listThenTasks()[0].loop?.failureTimes, []);
});

it('runs queued /then inputs once in order after the current turn and a follow-up both fail', async () => {
  const streams: ReadableStreamDefaultController<string>[] = [];
  const f = fixture(false, address, () => new ReadableStream({ start(controller) { streams.push(controller); } }));
  const current = f.send('initial turn', { messageId: 'om_initial' });
  await until(() => streams.length === 1);
  await f.send('/then first follow-up', { messageId: 'om_then_first' });
  await f.send('/then second follow-up', { messageId: 'om_then_second' });
  assert.equal(listThenTasks({ statuses: ['pending'] }).length, 2);
  assert.deepEqual(f.calls.map(call => call.prompt), ['initial turn']);

  streams[0].error(new Error('Cursor ACP (-32603): Internal error'));
  await current;
  await until(() => streams.length === 2);
  assert.deepEqual(f.calls.map(call => call.prompt), ['initial turn', 'first follow-up']);
  assert.equal(listThenTasks({ statuses: ['pending'] }).length, 1);

  streams[1].error(new Error('follow-up failed'));
  await until(() => streams.length === 3);
  streams[2].enqueue(sseEvent('text', 'recovered after both failures'));
  streams[2].enqueue(sseEvent('result', { session_id: 'scheduled-native-id' }));
  streams[2].close();
  await until(() => listThenTasks({ statuses: ['pending', 'running'] }).length === 0);
  assert.deepEqual(f.calls.map(call => call.prompt), ['initial turn', 'first follow-up', 'second follow-up']);
  assert(f.adapter.sent.some(message => message.text.includes('recovered after both failures')));
});

it('starts a newly created /then on an already failed idle session', async () => {
  const f = fixture(false);
  f.store.updateSession(f.binding.bridgeSessionId, { health_status: 'failed' });
  await f.send('/then recover failed session');
  await until(() => listThenTasks({ statuses: ['completed'] }).length === 1);
  assert.deepEqual(f.calls.map(call => call.prompt), ['recover failed session']);
  assert(f.adapter.sent.some(message => message.text.includes('result: recover failed session')));
});

it('repeats /loop only after each turn ends, gives /then priority, cools down after three failures and resumes', async () => {
  const streams: ReadableStreamDefaultController<string>[] = [];
  const f = fixture(true, address, () => new ReadableStream({ start(controller) { streams.push(controller); } }));
  await f.send('/loop continue work');
  await until(() => streams.length === 1);
  await f.send('/then one shot');
  assert.deepEqual(f.calls.map(call => call.prompt), ['continue work']);
  streams[0].enqueue(sseEvent('text', 'first success'));
  streams[0].close();
  await until(() => streams.length === 2);
  assert.equal(f.calls[1].prompt, 'one shot');
  streams[1].close();
  await until(() => streams.length === 3);
  for (let index = 2; index <= 4; index++) {
    streams[index].error(new Error(`loop failure ${index - 1}`));
    if (index < 4) await until(() => streams.length === index + 2);
  }
  await until(() => Boolean(listThenTasks().find(task => task.loop)?.loop?.pausedUntil));
  const task = listThenTasks().find(task => task.loop)!;
  assert.equal(task.loop!.triggeredCount, 4);
  assert.equal(task.loop!.failureTimes.length, 3);
  const remaining = Date.parse(task.loop!.pausedUntil!) - Date.now();
  assert(remaining > 29 * 60_000 && remaining <= 30 * 60_000);
  assert.equal(streams.length, 5);
  await f.send('/loop revised after failures');
  const updated = listThenTasks().find(task => task.loop)!;
  assert.equal(updated.id, task.id);
  assert.deepEqual(updated.loop, task.loop, 'editing a paused loop must not reset its cooldown or failures');
  assert.equal(listThenTasks({ statuses: ['pending', 'running'] }).length, 1);
  await f.send('/loop');
  assert(f.adapter.sent.some(message => message.text.includes('暂停至')));
  assert.equal(claimNextPendingThenTaskForSession(f.binding.bridgeSessionId), null);
  _testOnly.resetStateForTests();
  registerAdapter(f.adapter);
  _testOnly.startPersistedThenTasks();
  assert.equal(streams.length, 5, 'restoring a loop must preserve its cooldown');
  // Expire the persisted cooldown, without waiting thirty wall-clock minutes.
  updateThenTask(task.id, { loop: { ...task.loop!, failureTimes: [], pausedUntil: new Date(Date.now() - 1).toISOString() } });
  _testOnly.resetStateForTests();
  registerAdapter(f.adapter);
  _testOnly.startPersistedThenTasks();
  await until(() => streams.length === 6);
  assert.equal(f.calls[5].prompt, 'revised after failures');
  assert.equal(new Set(f.adapter.starts.map(start => start.key)).size, 6);
  await f.send('/loop no');
  streams[5].close();
  await until(() => listThenTasks({ statuses: ['pending', 'running'] }).length === 0);
  assert.equal(streams.length, 6);
  await until(() => f.adapter.ends.length === 6);
  assert.deepEqual(f.adapter.ends.map(end => end.status), ['completed', 'completed', 'error', 'error', 'error', 'interrupted']);
  assert(f.adapter.ends[0].text.includes('first success'));
  for (const end of f.adapter.ends) assert.doesNotMatch(end.text, /当前聊天已解绑该会话/);
});

it('updates the sole loop for its next turn without interrupting or duplicating the current turn', async () => {
  const streams: ReadableStreamDefaultController<string>[] = [];
  const f = fixture(false, address, () => new ReadableStream({ start(controller) { streams.push(controller); } }));
  try {
    await f.send('/loop original work');
    await until(() => streams.length === 1);
    const original = listThenTasks()[0];
    await f.send('/loop revised work');
    await f.send('/loop revised work');
    const active = listThenTasks({ statuses: ['pending', 'running'] });
    assert.equal(active.length, 1);
    assert.equal(active[0].id, original.id);
    assert.equal(active[0].status, 'running');
    assert.deepEqual(active[0].loop, original.loop);
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].abortController?.signal.aborted, false);
    assert(f.adapter.sent.some(message => message.text.includes('已更新 /loop：revised work')));
    streams[0].enqueue(sseEvent('text', 'original turn finished normally'));
    streams[0].close();
    await until(() => streams.length === 2);
    assert.deepEqual(f.calls.map(call => call.prompt), ['original work', 'revised work']);
    await f.send('/loop no');
    streams[1].close();
    await until(() => f.adapter.ends.length === 2);
    assert.equal(f.adapter.ends[0].status, 'completed');
    assert.equal(listThenTasks({ statuses: ['pending', 'running'] }).length, 0);
  } finally {
    for (const task of listThenTasks()) updateThenTask(task.id, { status: 'cancelled' });
    _testOnly.resetStateForTests();
    for (const stream of streams) { try { stream.close(); } catch {} }
  }
});

for (const status of ['running', 'pending'] as const) it(`restores one legacy ${status} loop with the latest prompt and longest cooldown`, () => {
  const f = fixture(false);
  const task = createThenTask({ bridgeSessionId: f.binding.bridgeSessionId, address, prompt: 'older work', loop: true });
  const now = Date.now();
  const deadline = new Date(now + 30 * 60_000).toISOString();
  const earliestCutoff = { until: new Date(now + 60 * 60_000).toISOString(), timeZone: 'Asia/Shanghai' };
  const older = { ...task, status, createdAt: new Date(now - 10_000).toISOString(),
    triggeredAt: new Date(now).toISOString(), loop: { triggeredCount: 44, failureTimes: [now - 90_000], deadline: earliestCutoff } };
  const newer = { ...task, id: 'legacy-newer', prompt: 'latest user intent',
    loop: { triggeredCount: 3, failureTimes: [now - 80_000, now - 70_000], pausedUntil: deadline,
      deadline: { until: new Date(now + 2 * 60 * 60_000).toISOString(), timeZone: 'UTC' } } };
  const file = path.join(CODELARK_HOME, 'data', 'then-tasks.json');
  fs.writeFileSync(file, JSON.stringify({ [older.id]: older, [newer.id]: newer }));
  _testOnly.startPersistedThenTasks();
  const active = listThenTasks({ statuses: ['pending', 'running'] });
  assert.equal(active.length, 1);
  assert.equal(active[0].id, older.id);
  assert.equal(active[0].status, status);
  assert.equal(active[0].prompt, newer.prompt);
  assert.equal(active[0].loop!.triggeredCount, 47);
  assert.deepEqual(active[0].loop!.failureTimes, [now - 90_000, now - 80_000, now - 70_000]);
  assert.equal(active[0].loop!.pausedUntil, deadline);
  assert.deepEqual(active[0].loop!.deadline, earliestCutoff, 'legacy duplicates cannot relax an existing cutoff');
  assert.equal(listThenTasks({ statuses: ['cancelled'] })[0].id, newer.id);
  _testOnly.startPersistedThenTasks();
  assert.equal(listThenTasks({ statuses: ['pending', 'running'] })[0].loop!.triggeredCount, 47, 'migration is idempotent');
  if (status === 'running') finishLoopIteration(older.id, 'completed', undefined, now + 1);
  assert.equal(listThenTasks({ statuses: ['pending'] })[0].loop!.pausedUntil, deadline, 'settling the running turn retains migrated cooldown');
  assert.equal(claimNextPendingThenTaskForSession(task.bridgeSessionId, now + 2), null);
  assert.equal(f.calls.length, 0);
  assert.equal(claimNextPendingThenTaskForSession(task.bridgeSessionId, Date.parse(deadline))!.prompt, newer.prompt);
});

it('keeps loops independent across sessions and permits a fresh loop after cancellation', () => {
  const first = createThenTask({ bridgeSessionId: 'first', address, prompt: 'one', loop: true });
  const second = createThenTask({ bridgeSessionId: 'second', address, prompt: 'two', loop: true });
  const revised = createThenTask({ bridgeSessionId: 'first', address, prompt: 'updated', loop: true });
  assert.equal(revised.id, first.id);
  assert.equal(listThenTasks({ statuses: ['pending'] }).length, 2);
  updateThenTask(first.id, { status: 'cancelled' });
  const replacement = createThenTask({ bridgeSessionId: 'first', address, prompt: 'fresh', loop: true });
  assert.notEqual(replacement.id, first.id);
  assert.equal(listThenTasks({ bridgeSessionId: 'second' })[0].id, second.id);
});

it('drops loop output when the chat really switches to another session', async () => {
  const streams: ReadableStreamDefaultController<string>[] = [];
  const f = fixture(false, address, () => new ReadableStream({ start(controller) { streams.push(controller); } }));
  try {
    await f.send('/loop old work');
    await until(() => streams.length === 1);
    f.store.updateChannelChat(f.binding.id, { bridgeSessionId: 'a-different-session' });
    // Rebinding retires automation; its already running turn can still finish late.
    updateThenTask(listThenTasks()[0].id, { status: 'cancelled' });
    streams[0].enqueue(sseEvent('text', 'OLD_LOOP_ANSWER'));
    streams[0].close();
    await until(() => f.adapter.ends.length === 1);
    assert.match(f.adapter.ends[0].text, /当前聊天已解绑该会话/);
    assert(!f.adapter.sent.some(message => message.text.includes('OLD_LOOP_ANSWER')));
  } finally {
    for (const task of listThenTasks()) updateThenTask(task.id, { status: 'cancelled' });
    _testOnly.resetStateForTests();
    for (const stream of streams) { try { stream.close(); } catch {} }
  }
});

it('counts send failures toward /loop cooldown without submitting a model turn', { timeout: 30_000 }, async () => {
  const f = fixture();
  f.adapter.titleResult = { ok: false, error: 'title unavailable' };
  await f.send('/loop retry title');
  await until(() => Boolean(listThenTasks()[0]?.loop?.pausedUntil), 25_000);
  assert.equal(listThenTasks()[0].loop!.triggeredCount, 3);
  assert.equal(f.calls.length, 0);
  await f.send('/loop no 1');
  assert.equal(listThenTasks()[0].status, 'cancelled');
});

it('uses a rolling failure window, retains failures across success, and ignores duplicate settlement', () => {
  const task = createThenTask({ bridgeSessionId: 'loop-window', address, prompt: 'continue', loop: true });
  const now = Date.now();
  const settle = (outcome: 'failed' | 'completed', at: number) => {
    assert(claimNextPendingThenTaskForSession('loop-window', at));
    return finishLoopIteration(task.id, outcome, 'test', at)!;
  };
  settle('failed', now);
  settle('completed', now + 5_000);
  settle('failed', now + 10_000);
  assert.equal(finishLoopIteration(task.id, 'failed', 'duplicate', now + 10_001), null);
  const third = settle('failed', now + 60_001);
  assert.equal(third.loop!.failureTimes.length, 2);
  assert.equal(third.loop!.pausedUntil, undefined);
  const paused = settle('failed', now + 60_002);
  assert.equal(Date.parse(paused.loop!.pausedUntil!), now + 60_002 + 30 * 60_000);
  assert.equal(claimNextPendingThenTaskForSession('loop-window', now + 60_003), null);
  assert(claimNextPendingThenTaskForSession('loop-window', Date.parse(paused.loop!.pausedUntil!)));
});

it('does not turn a mistyped loop cancellation into a recurring prompt', async () => {
  const f = fixture(false);
  for (const command of ['/loop no typo', '/loop stop 0', '/loop cancel 1 extra']) await f.send(command);
  assert.equal(listThenTasks().length, 0);
  assert.equal(f.calls.length, 0);
  assert(f.adapter.sent.every(message => message.text.includes('用法')));
});

it('retains the loop outcome when a queued user message starts before the next loop', async () => {
  const streams: ReadableStreamDefaultController<string>[] = [];
  const f = fixture(false, address, () => new ReadableStream({ start(controller) { streams.push(controller); } }));
  await f.send('/loop automatic');
  await until(() => streams.length === 1);
  // Use the same session queue as the adapter's ordinary inbound lane.
  const manual = _testOnly.processWithSessionLock(f.binding.bridgeSessionId,
    () => f.send('user input', { messageId: 'om_user_during_loop' }));
  try {
    assert.equal(f.store.getSession(f.binding.bridgeSessionId)!.queued_count, 1);
    streams[0].error(new Error('automatic turn failed'));
    await until(() => streams.length === 2);
    assert.equal(f.calls[1].prompt, 'user input');
    await until(() => listThenTasks()[0].loop!.failureTimes.length === 1);
    await f.send('/loop no');
    streams[1].enqueue(sseEvent('text', 'user work is allowed to finish'));
    streams[1].close();
    await manual;
    assert.equal(f.calls.length, 2);
    assert(f.adapter.sent.some(message => message.text.includes('user work is allowed to finish')));
  } finally {
    _testOnly.resetStateForTests();
    for (const stream of streams) { try { stream.close(); } catch {} }
    await manual;
  }
});

for (const origin of ['om_topic_a', 'om_topic_b', undefined]) {
  it(`creates a fresh plain title for /then from ${origin || 'a root message'} and routes input and final output under it`, async () => {
    const f = fixture();
    await f.send('/then summarize the finished run', { threadRootMessageId: origin });
    await until(() => listThenTasks({ statuses: ['completed'] }).length === 1);
    assert(!Object.hasOwn(listThenTasks()[0], 'replyToMessageId'));
    assert.equal(f.calls[0].prompt, 'summarize the finished run');
    const title = f.adapter.sent.find(m => m.startNewThread)!;
    assert.equal(f.adapter.sent.filter(m => m.startNewThread).length, 1);
    assert.equal(title.platformMessage?.msgType, 'text');
    assert.equal(title.replyToMessageId, undefined); assert.equal(title.richCard, undefined);
    assert.deepEqual(f.adapter.starts.map(s => s.target), ['om_generated_title_1']);
    assert.match(f.adapter.starts[0].key!, /then:/);
    assert(f.adapter.histories.some(items => items.some(item => item.type === 'markdown' && item.role === 'user' && item.content === 'summarize the finished run')));
    assert.equal(f.adapter.sent.find(m => m.text.includes('result: summarize'))?.replyToMessageId, 'om_generated_title_1');
  });
}

for (const titleResult of [{ ok: false, error: 'send failed' }, { ok: true }] as SendResult[]) {
  it(`does not call the model when title creation ${titleResult.ok ? 'has no native ID' : 'fails'}`, async () => {
    const f = fixture(); f.adapter.titleResult = titleResult;
    f.store.updateSession(f.binding.bridgeSessionId, { runtime_status: 'running' });
    await f.send('/then cannot start');
    f.store.updateSession(f.binding.bridgeSessionId, { runtime_status: 'idle' });
    await until(() => listThenTasks({ statuses: ['failed'] }).length === 1);
    assert.equal(f.calls.length, 0); assert.equal(f.adapter.starts.length, 0);
    assert.match(listThenTasks()[0].lastError!, /无法创建任务话题/);
  });
}

it('creates a distinct title on every recurring trigger', async () => {
  const f = fixture(); await f.send('/every 1s recurring input', { threadRootMessageId: 'om_creation_topic' });
  await until(() => f.calls.length >= 1 && f.adapter.starts.length >= 1);
  await f.send('/status', { messageId: 'om_newer_outside_input' });
  await until(() => f.calls.length >= 2 && f.adapter.starts.length >= 2
    && f.adapter.sent.filter(m => m.text.includes('result: recurring')).length >= 2);
  assert.equal(f.adapter.sent.filter(m => m.startNewThread).length, 2);
  assert(!Object.hasOwn(listEveryTasks()[0], 'replyToMessageId'));
  assert.deepEqual(f.adapter.starts.map(s => s.target), ['om_generated_title_1', 'om_generated_title_2']);
  assert.deepEqual(f.adapter.sent.filter(m => m.text.includes('result: recurring')).map(m => m.replyToMessageId), ['om_generated_title_1', 'om_generated_title_2']);
  assert.notEqual(f.adapter.starts[0].key, f.adapter.starts[1].key);
});

it('keeps thread-mode off behavior even when the command came from a topic', async () => {
  const f = fixture(false); await f.send('/then ordinary output', { threadRootMessageId: 'om_old_topic' });
  await until(() => listThenTasks({ statuses: ['completed'] }).length === 1);
  assert.equal(f.adapter.sent.filter(m => m.startNewThread).length, 0);
  assert.equal(f.adapter.sent.find(m => m.text.includes('result: ordinary'))?.replyToMessageId, undefined);
});

it('gives monitor manual input a plain title when it has no reply target', async () => {
  const f = fixture();
  await f.send('monitor continuation', { messageId: 'manual:monitor-once', raw: { manualIngress: true } });
  assert.equal(f.calls.length, 1);
  assert.equal(f.adapter.sent.filter(m => m.startNewThread).length, 1);
  assert.equal(f.adapter.sent.find(m => m.startNewThread)?.platformMessage?.msgType, 'text');
  assert.equal(f.adapter.starts[0].target, 'om_generated_title_1');
  assert.match(f.adapter.starts[0].key!, /manual:monitor-once$/);
  assert.equal(f.adapter.sent.find(m => m.text.includes('result: monitor'))?.replyToMessageId, 'om_generated_title_1');
});

it('does not execute manual input if creating its topic fails', async () => {
  const f = fixture(); f.adapter.titleResult = { ok: false, error: 'denied' };
  await f.send('monitor continuation', { messageId: 'manual:monitor-failed', raw: { manualIngress: true } });
  assert.equal(f.calls.length, 0);
  assert.equal(f.adapter.starts.length, 0);
});

it('rejects automatic titles in isolated customer-service topics before sending a title or calling the model', async () => {
  const originalTopic = 'feishu-topic:oc_scheduled:om_original_topic';
  const f = fixture(true, { ...address, chatId: originalTopic });
  await f.send('isolated monitor continuation', { messageId: 'manual:isolated', raw: { manualIngress: true } });
  assert.equal(f.calls.length, 0);
  assert.equal(f.adapter.starts.length, 0);
  assert.equal(f.adapter.sent.filter(m => m.startNewThread).length, 0);
  assert.equal(f.store.getChannelChat(address.channelType, originalTopic)?.bridgeSessionId, f.binding.bridgeSessionId);
  assert(f.adapter.sent.some(m => m.text.includes('隔离客服话题暂不支持自动创建新话题')));
});

it('reuses one topic root across manual inputs sharing the same threadKey and supports custom threadTitle', async () => {
  const f = fixture();
  const concurrentTargets = await Promise.all([
    ensureScheduledTaskReplyTarget({
      adapter: f.adapter,
      address,
      bridgeSessionId: f.binding.bridgeSessionId,
      source: 'manual',
      prompt: '并发提醒 #1',
      threadKey: 'exp28-concurrent',
      threadTitle: 'EXP-28A/28B 并发守护',
    }),
    ensureScheduledTaskReplyTarget({
      adapter: f.adapter,
      address,
      bridgeSessionId: f.binding.bridgeSessionId,
      source: 'manual',
      prompt: '并发提醒 #2',
      threadKey: 'exp28-concurrent',
      threadTitle: 'EXP-28A/28B 并发守护',
    }),
  ]);
  assert.deepEqual(concurrentTargets, ['om_generated_title_1', 'om_generated_title_1']);
  assert.equal(f.adapter.sent.filter(m => m.startNewThread).length, 1);

  await f.send('【守护提醒 #1】首轮状态', {
    messageId: 'manual:guard-1',
    raw: { manualIngress: true, threadKey: 'exp28-guard', threadTitle: 'EXP-28A/28B 实验守护' },
  });
  await f.send('【守护提醒 #2】二轮状态', {
    messageId: 'manual:guard-2',
    raw: { manualIngress: true, threadKey: 'exp28-guard', threadTitle: 'EXP-28A/28B 实验守护' },
  });
  await f.send('【守护提醒 #3】后续刷新', {
    messageId: 'manual:guard-3',
    raw: { manualIngress: true, threadKey: 'exp28-guard' },
  });

  const roots = f.adapter.sent.filter(m => m.startNewThread);
  assert.equal(roots.length, 2);
  assert.equal(roots[1]?.text, 'Agent 消息：EXP-28A/28B 实验守护');
  assert.deepEqual(f.adapter.starts.map(s => s.target), ['om_generated_title_2', 'om_generated_title_2', 'om_generated_title_2']);
  assert.deepEqual(
    f.adapter.sent.filter(m => m.text.includes('result: ')).map(m => m.replyToMessageId),
    ['om_generated_title_2', 'om_generated_title_2', 'om_generated_title_2'],
  );

  // Transient verification errors preserve the existing topic root.
  f.adapter.verifyTargetResult = 'unknown';
  await f.send('【守护提醒 #4】瞬时校验未知', {
    messageId: 'manual:guard-4',
    raw: { manualIngress: true, threadKey: 'exp28-guard' },
  });
  assert.equal(f.adapter.sent.filter(m => m.startNewThread).length, 2);
  assert.equal(f.adapter.starts.at(-1)?.target, 'om_generated_title_2');

  // When the stored topic root was deleted, create and persist a fresh root.
  f.adapter.verifyTargetResult = 'missing';
  await f.send('【守护提醒 #5】原根消息已删重建', {
    messageId: 'manual:guard-5',
    raw: { manualIngress: true, threadKey: 'exp28-guard', threadTitle: 'EXP-28A/28B 实验守护' },
  });
  assert.equal(f.adapter.sent.filter(m => m.startNewThread).length, 3);
  assert.equal(f.adapter.starts.at(-1)?.target, 'om_generated_title_3');
});

it('keeps ordinary timeline delivery when threadKey is used with thread mode off', async () => {
  const f = fixture(false);
  await f.send('ordinary refresh #1', {
    messageId: 'manual:off-1',
    raw: { manualIngress: true, threadKey: 'exp28-guard', threadTitle: 'EXP-28 守护' },
  });
  await f.send('ordinary refresh #2', {
    messageId: 'manual:off-2',
    raw: { manualIngress: true, threadKey: 'exp28-guard' },
  });
  assert.equal(f.adapter.sent.filter(m => m.startNewThread).length, 0);
  assert.deepEqual(f.adapter.sent.filter(m => m.text.includes('result: ')).map(m => m.replyToMessageId), [undefined, undefined]);
});
