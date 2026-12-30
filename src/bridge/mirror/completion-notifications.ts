import type { BridgeMirrorRecord } from '../../runtime/contracts.js';
import { readInputReceipt } from '../../shared/accepted-input.js';
import {
  observeCompletionGoal,
  queueCompletionNotice,
  readCompletionNotificationState,
  scheduleCompletionNotice,
  seedCompletionGoals,
} from '../turn/completion-notification-state.js';
import { buildMirrorStreamKey } from './formatters.js';
import type { BridgeMirrorSubscription } from './subscription-state.js';
import type { MirrorTurnHooks } from './turns.js';

export const completionNotificationHooks: MirrorTurnHooks<BridgeMirrorSubscription> = {
  onTurnTerminal(subscription, record, turn) {
    queueCompletionNotice(
      subscription.sessionId,
      turn.streamKey,
      record.type === 'task_complete' && !record.isError
        ? turn.historyItems.flatMap(item => item.type === 'markdown' && item.role === 'user' && item.inputMessageId ? [item.inputMessageId] : [])
        : [],
    );
  },
  onGoalStatus(subscription, record, turn) {
    observeCompletionGoal(subscription.sessionId, subscription.threadId, turn.streamKey, record);
    // Defer standalone transitions so a same-batch native turn can still merge.
    if (!turn.turnId) queueCompletionNotice(subscription.sessionId, turn.streamKey, []);
  },
};

/** Recover notification obligations independently of the card delivery watermark. */
export function recoverCompletionNotifications(subscription: BridgeMirrorSubscription, records: BridgeMirrorRecord[]): void {
  const { sessionId, threadId, bindingId } = subscription;
  seedCompletionGoals(sessionId, threadId, records);
  let state = readCompletionNotificationState(sessionId);
  const inputs = new Map<string, string[]>();
  const terminals = new Map<string, BridgeMirrorRecord>();
  for (const record of records) {
    const key = buildMirrorStreamKey(sessionId, record.turnId || null, record.timestamp, bindingId);
    if (record.type === 'goal_status' && record.goalId) {
      observeCompletionGoal(sessionId, threadId, key, record);
    } else if (record.type === 'message' && record.role === 'user' && record.turnId) {
      const id = readInputReceipt(record.userPrompt || record.content).messageId;
      if (id && state.inputs[id] && !state.inputs[id].notified) {
        const consumed = inputs.get(record.turnId) || [];
        consumed.push(id);
        inputs.set(record.turnId, consumed);
      }
    } else if ((record.type === 'task_complete' || record.type === 'task_aborted') && record.turnId) {
      terminals.set(record.turnId, record);
    }
  }
  state = readCompletionNotificationState(sessionId);
  for (const [turnId, terminal] of terminals) {
    const humanIds = terminal.type === 'task_complete' && !terminal.isError ? inputs.get(turnId) || [] : [];
    const goals = Object.entries(state.goals).filter(([id, goal]) => id.startsWith(`${threadId}:`)
      && goal.completion?.turnId === turnId && !goal.completion.notified);
    const key = goals[0]?.[1].completion?.turnKey
      || buildMirrorStreamKey(sessionId, turnId, terminal.timestamp, bindingId);
    if ((humanIds.length || goals.length) && !state.notices?.[key]) {
      scheduleCompletionNotice(sessionId, key, humanIds);
    }
  }
  for (const [id, goal] of Object.entries(state.goals)) {
    if (id.startsWith(`${threadId}:`) && goal.completion && !goal.completion.turnId
      && !goal.completion.notified && !state.notices?.[goal.completion.turnKey]) {
      scheduleCompletionNotice(sessionId, goal.completion.turnKey, []);
    }
  }
}
