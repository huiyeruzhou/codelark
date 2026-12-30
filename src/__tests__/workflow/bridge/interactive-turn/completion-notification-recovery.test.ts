import '../../../setup/test-setup.js';
import { beforeEach, it } from 'node:test';
import assert from 'node:assert/strict';
import { CODELARK_HOME } from '../../../../configuration/paths.js';
import * as router from '../../../../bridge/session/channel-router.js';
import { notifyTurnCompleted, retryCompletionNotices } from '../../../../bridge/turn/completion-notice.js';
import {
  observeCompletionGoal,
  recordCompletionInput,
  readCompletionNotificationState,
} from '../../../../bridge/turn/completion-notification-state.js';
import { completionNotificationHooks, recoverCompletionNotifications } from '../../../../bridge/mirror/completion-notifications.js';
import { createMirrorSubscription } from '../../../../bridge/mirror/subscription-state.js';
import { consumeMirrorRecords } from '../../../../bridge/mirror/turns.js';
import { createMirrorFeedbackController } from '../../../../bridge/mirror/feedback-controller.js';
import { buildMirrorStreamKey } from '../../../../bridge/mirror/formatters.js';
import type { BridgeMirrorRecord } from '../../../../runtime/contracts.js';
import { formatAutomatedInput } from '../../../../shared/automated-input.js';
import { initBridgeTestContext, resetBridgeTestState, RecordingAdapter } from '../../../helpers/bridge/test-bridge-utils.js';

beforeEach(() => resetBridgeTestState());

function setup() {
  initBridgeTestContext();
  const binding = router.createBinding({ channelType: 'feishu', chatId: 'recovery', chatKind: 'group', userId: 'ou_owner' }, CODELARK_HOME);
  const adapter = new RecordingAdapter();
  const subscription = createMirrorSubscription({
    bindingId: binding.id,
    sessionId: binding.bridgeSessionId,
    channelType: binding.channelType,
    chatId: binding.chatId,
    threadId: 'native',
    filePath: 'unused',
    lastDeliveredAt: null,
  });
  let version = 0;
  function event(fields: Partial<BridgeMirrorRecord>): BridgeMirrorRecord {
    version++;
    return {
      type: 'message',
      content: '',
      timestamp: new Date(version * 1000).toISOString(),
      signature: `event-${version}`,
      turnId: 'turn',
      ...fields,
    };
  }
  return { binding, adapter, subscription, event };
}

it('runs the mirror event/card pipeline with silent automatic rounds and merged human/goal completion', async () => {
  const { binding, adapter, subscription, event } = setup();
  const controller = createMirrorFeedbackController({
    getAdapter: () => adapter,
    getThreadTitle: () => 'Notifications',
    nowIso: () => new Date().toISOString(),
    eventBatchLimit: 20,
    deliverResponse: async () => ({ ok: true }),
    onTurnSettled: async (_subscription, turn, messageId) => notifyTurnCompleted(adapter, binding, turn.streamKey, messageId, {
      inputMessageIds: turn.status === 'completed' ? turn.inputMessageIds : [],
    }),
  });
  const hooks = { ...controller.hooks, ...completionNotificationHooks };
  const mentions = () => adapter.sent.filter(message => message.text.includes('<at user_id='));
  for (const turnId of ['goal-auto', 'every', 'loop', 'then', 'human-plus-goal']) {
    const records: BridgeMirrorRecord[] = [
      event({ type: 'task_started', turnId }),
      event({ type: 'goal_status', goalId: 'g', goalStatus: 'active', turnId }),
    ];
    if (turnId === 'every' || turnId === 'loop' || turnId === 'then') {
      records.push(event({ role: 'user', content: formatAutomatedInput(turnId, 'scheduled check'), turnId }));
    }
    if (turnId === 'human-plus-goal') {
      for (const person of ['one', 'two']) {
        recordCompletionInput(binding.bridgeSessionId, `om_${person}`, `ou_${person}`);
        records.push(event({ role: 'user', content: `追加输入\n<codelark_input message_id="om_${person}" />`, turnId }));
      }
      records.push(event({ type: 'goal_status', goalId: 'g', goalStatus: 'complete', turnId }));
    }
    records.push(event({ type: 'task_complete', content: '本轮结果', turnId }));
    const turns = consumeMirrorRecords(subscription, records, hooks);
    const result = await controller.deliverMirrorTurns(subscription, turns);
    assert.equal(result.error, undefined);
    assert.equal(mentions().length, turnId === 'human-plus-goal' ? 1 : 0);
  }
  assert.match(mentions()[0]!.text, /ou_one.*ou_two.*Goal 已完成/);
  assert.ok(adapter.sent.some(message => message.text.includes('本轮结果')));
});

it('recovers an unsent merged notification after the card watermark has passed the terminal event', async () => {
  const { binding, adapter, subscription, event } = setup();
  const active = event({ type: 'goal_status', goalId: 'g', goalStatus: 'active' });
  const complete = event({ type: 'goal_status', goalId: 'g', goalStatus: 'complete' });
  const key = buildMirrorStreamKey(binding.bridgeSessionId, 'turn', active.timestamp, binding.id);
  observeCompletionGoal(binding.bridgeSessionId, 'native', key, active);
  recordCompletionInput(binding.bridgeSessionId, 'om_one', 'ou_one');
  const user = event({ role: 'user', content: 'input\n<codelark_input message_id="om_one" />' });
  const terminal = event({ type: 'task_complete', content: 'done' });
  subscription.lastDeliveredAt = terminal.timestamp;
  initBridgeTestContext();
  recoverCompletionNotifications(subscription, [active, user, complete, terminal]);
  const pending = readCompletionNotificationState(binding.bridgeSessionId);
  assert.deepEqual(pending.notices?.[key].inputMessageIds, ['om_one']);
  const realNow = Date.now;
  Date.now = () => realNow() + 61_000;
  try { await retryCompletionNotices(adapter, binding); } finally { Date.now = realNow; }
  assert.equal(adapter.sent.length, 1);
  assert.match(adapter.sent[0]!.text, /ou_one.*Goal 已完成/);
  initBridgeTestContext();
  recoverCompletionNotifications(subscription, [active, user, complete, terminal]);
  await retryCompletionNotices(adapter, binding);
  assert.equal(adapter.sent.length, 1);
  assert.equal(Object.keys(readCompletionNotificationState(binding.bridgeSessionId).notices || {}).length, 0);
});

it('seeds historical goals without alerts, while preserving active goals for later completion', async () => {
  const { binding, adapter, subscription, event } = setup();
  const records = [
    event({ type: 'goal_status', goalId: 'past', goalStatus: 'active' }),
    event({ type: 'goal_status', goalId: 'past', goalStatus: 'complete' }),
    event({ type: 'task_complete' }),
    event({ type: 'goal_status', goalId: 'current', goalStatus: 'active', turnId: 'next' }),
  ];
  recoverCompletionNotifications(subscription, records);
  assert.equal(Object.keys(readCompletionNotificationState(binding.bridgeSessionId).notices || {}).length, 0);
  const complete = event({ type: 'goal_status', goalId: 'current', goalStatus: 'complete', turnId: 'next' });
  observeCompletionGoal(binding.bridgeSessionId, 'native', 'next-key', complete);
  await notifyTurnCompleted(adapter, binding, 'next-key');
  assert.equal(adapter.sent.length, 1);
});

it('does not invent goal identities or convert an aborted human turn into a completion alert', async () => {
  const { binding, adapter, subscription, event } = setup();
  recordCompletionInput(binding.bridgeSessionId, 'om_one', 'ou_one');
  recoverCompletionNotifications(subscription, [
    event({ role: 'user', content: 'input\n<codelark_input message_id="om_one" />' }),
    event({ type: 'goal_status', goalStatus: 'active' }),
    event({ type: 'goal_status', goalStatus: 'complete' }),
    event({ type: 'task_aborted' }),
  ]);
  await retryCompletionNotices(adapter, binding);
  assert.equal(adapter.sent.length, 0);
  assert.deepEqual(readCompletionNotificationState(binding.bridgeSessionId).goals, {});
});
