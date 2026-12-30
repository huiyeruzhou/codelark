import '../../../setup/test-setup.js';
import { beforeEach, it } from 'node:test';
import assert from 'node:assert/strict';
import { CODELARK_HOME } from '../../../../configuration/paths.js';
import * as router from '../../../../bridge/session/channel-router.js';
import { notifyTurnCompleted } from '../../../../bridge/turn/completion-notice.js';
import {
  observeCompletionGoal,
  recordCompletionInput,
  readCompletionNotificationState,
} from '../../../../bridge/turn/completion-notification-state.js';
import { initBridgeTestContext, resetBridgeTestState, RecordingAdapter } from '../../../helpers/bridge/test-bridge-utils.js';

beforeEach(() => resetBridgeTestState());
const address = { channelType: 'feishu', chatId: 'completion', chatKind: 'group' as const, userId: 'ou_first' };

function goal(sessionId: string, status: string, turnKey: string, version: number, id = 'goal-1') {
  observeCompletionGoal(sessionId, 'native-thread', turnKey, {
    type: 'goal_status',
    signature: `${id}:${version}:${status}`,
    goalId: id,
    goalStatus: status,
    goalObjective: 'same objective',
    goalUpdatedAt: version,
    timestamp: new Date(version * 1000).toISOString(),
    content: '',
  });
}

it('keeps automatic turns silent and notifies only the human input actually consumed', async () => {
  initBridgeTestContext();
  const binding = router.createBinding(address, CODELARK_HOME);
  const adapter = new RecordingAdapter();
  goal(binding.bridgeSessionId, 'active', 'goal-loop', 1);
  for (const turn of ['goal-loop', 'every:1', 'then:1', 'loop:1', 'manual:relay']) {
    await notifyTurnCompleted(adapter, binding, turn);
  }
  assert.equal(adapter.sent.length, 0);
  recordCompletionInput(binding.bridgeSessionId, 'om_queued', 'ou_queued');
  // Acceptance alone cannot attach a queued input to an earlier automatic turn.
  await notifyTurnCompleted(adapter, binding, 'goal-loop');
  assert.equal(adapter.sent.length, 0);
  await notifyTurnCompleted(adapter, binding, 'goal-loop-with-human', undefined, { inputMessageIds: ['om_queued'] });
  assert.equal(adapter.sent.length, 1);
  assert.match(adapter.sent[0]!.text, /ou_queued/);
  await notifyTurnCompleted(adapter, binding, 'replayed-with-another-key', undefined, { inputMessageIds: ['om_queued'] });
  assert.equal(adapter.sent.length, 1);
});

it('persists active-to-complete, merges with human completion, and allows another goal with identical text', async () => {
  initBridgeTestContext();
  const binding = router.createBinding(address, CODELARK_HOME);
  const adapter = new RecordingAdapter();
  goal(binding.bridgeSessionId, 'active', 'old-turn', 1);
  initBridgeTestContext();
  goal(binding.bridgeSessionId, 'complete', 'finish', 2);
  recordCompletionInput(binding.bridgeSessionId, 'om_finish', 'ou_human');
  await Promise.all([
    notifyTurnCompleted(adapter, binding, 'finish', undefined, { inputMessageIds: ['om_finish'] }),
    notifyTurnCompleted(adapter, binding, 'finish', undefined, { inputMessageIds: ['om_finish'] }),
  ]);
  assert.equal(adapter.sent.length, 1);
  assert.match(adapter.sent[0]!.text, /ou_human.*Goal 已完成/);
  initBridgeTestContext();
  goal(binding.bridgeSessionId, 'active', 'old-turn', 1);
  goal(binding.bridgeSessionId, 'complete', 'finish', 2);
  await notifyTurnCompleted(adapter, binding, 'finish');
  assert.equal(adapter.sent.length, 1);
  goal(binding.bridgeSessionId, 'active', 'second', 3, 'goal-2');
  goal(binding.bridgeSessionId, 'complete', 'second', 4, 'goal-2');
  await notifyTurnCompleted(adapter, binding, 'second');
  assert.equal(adapter.sent.length, 2);
});

it('does not treat complete snapshots, paused goals or stale states as active-to-complete', async () => {
  initBridgeTestContext();
  const binding = router.createBinding(address, CODELARK_HOME);
  const adapter = new RecordingAdapter();
  goal(binding.bridgeSessionId, 'complete', 'snapshot', 10);
  goal(binding.bridgeSessionId, 'active', 'stale-active', 9);
  goal(binding.bridgeSessionId, 'complete', 'snapshot', 11);
  await notifyTurnCompleted(adapter, binding, 'snapshot');
  goal(binding.bridgeSessionId, 'active', 'paused', 12, 'goal-2');
  goal(binding.bridgeSessionId, 'paused', 'paused', 13, 'goal-2');
  goal(binding.bridgeSessionId, 'complete', 'paused', 14, 'goal-2');
  await notifyTurnCompleted(adapter, binding, 'paused');
  assert.equal(adapter.sent.length, 0);
});

it('retains a failed notification for retry without losing newly accepted inputs', async () => {
  initBridgeTestContext();
  const binding = router.createBinding(address, CODELARK_HOME);
  const adapter = new RecordingAdapter();
  goal(binding.bridgeSessionId, 'active', 'retry', 1);
  goal(binding.bridgeSessionId, 'complete', 'retry', 2);
  const send = adapter.send.bind(adapter);
  adapter.send = async () => ({ ok: false, error: 'permission denied', httpStatus: 403 });
  await notifyTurnCompleted(adapter, binding, 'retry');
  assert.equal(readCompletionNotificationState(binding.bridgeSessionId).goals['native-thread:goal-1'].completion?.notified, false);
  adapter.send = async (message) => {
    recordCompletionInput(binding.bridgeSessionId, 'om_later', 'ou_later');
    return send(message);
  };
  await notifyTurnCompleted(adapter, binding, 'retry');
  const state = readCompletionNotificationState(binding.bridgeSessionId);
  assert.equal(state.goals['native-thread:goal-1'].completion?.notified, true);
  assert.equal(state.inputs.om_later.userId, 'ou_later');
  assert.equal(state.inputs.om_later.notified, undefined);
});

it('mentions the sender, replies to the result, and deduplicates across restart', async () => {
  initBridgeTestContext();
  const binding = router.createBinding(address, CODELARK_HOME);
  const adapter = new RecordingAdapter();
  router.resolve({ ...address, userId: 'ou_latest' });
  recordCompletionInput(binding.bridgeSessionId, 'om_first', 'ou_latest');
  await notifyTurnCompleted(adapter, binding, 'turn-1', 'om_result', { inputMessageIds: ['om_first'] });
  assert.equal(adapter.sent.length, 1);
  assert.equal(adapter.sent[0]!.replyToMessageId, 'om_result');
  assert.equal(adapter.sent[0]!.platformMessage?.msgType, 'text');
  assert.match(adapter.sent[0]!.text, /<at user_id="ou_latest">用户<\/at> 已完成/);
  assert.match(adapter.sent[0]!.platformMessage!.uuid!, /^[a-f0-9]{32}$/);
  initBridgeTestContext();
  router.resolve({ ...address, userId: 'ou_next' });
  await notifyTurnCompleted(adapter, binding, 'turn-1', 'om_result', { inputMessageIds: ['om_first'] });
  assert.equal(adapter.sent.length, 1);
  recordCompletionInput(binding.bridgeSessionId, 'om_next', 'ou_next');
  await notifyTurnCompleted(adapter, binding, 'turn-2', 'om_next', { inputMessageIds: ['om_next'] });
  assert.equal(adapter.sent.length, 2);
  assert.match(adapter.sent[1]!.text, /ou_next/);
});

it('does not notify another session, direct chats, documents, invalid IDs or another provider', async () => {
  const store = initBridgeTestContext();
  const binding = router.createBinding(address, CODELARK_HOME);
  const adapter = new RecordingAdapter();
  recordCompletionInput(binding.bridgeSessionId, 'om_guard', 'ou_first');
  await notifyTurnCompleted(adapter, { ...binding, bridgeSessionId: 'stale-session' }, 'stale', undefined, { inputMessageIds: ['om_guard'] });
  for (const chatUserId of ['all', '', 'ou_bad"><at user_id="all']) {
    store.updateChannelChat(binding.id, { chatUserId });
    goal(binding.bridgeSessionId, 'active', `bad-${chatUserId}`, 1, `bad-${chatUserId}`);
    goal(binding.bridgeSessionId, 'complete', `bad-${chatUserId}`, 2, `bad-${chatUserId}`);
    await notifyTurnCompleted(adapter, binding, `bad-${chatUserId}`);
  }
  store.updateChannelChat(binding.id, { chatUserId: 'ou_first', chatKind: 'p2p' });
  await notifyTurnCompleted(adapter, binding, 'private', undefined, { inputMessageIds: ['om_guard'] });
  store.updateChannelChat(binding.id, { chatKind: 'group', cloudDocumentChat: { provider: 'feishu', fileToken: 'doc', fileType: 'docx' } });
  await notifyTurnCompleted(adapter, binding, 'document', undefined, { inputMessageIds: ['om_guard'] });
  store.updateChannelChat(binding.id, { cloudDocumentChat: undefined });
  const other = new RecordingAdapter({ provider: 'telegram' });
  await notifyTurnCompleted(other, binding, 'other', undefined, { inputMessageIds: ['om_guard'] });
  assert.equal(adapter.sent.length, 0);
  assert.equal(other.sent.length, 0);
});
