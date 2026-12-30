import { createHash } from 'node:crypto';
import type { BaseChannelAdapter } from '../../channels/contracts.js';
import { deliver } from '../../channels/delivery/deliver.js';
import type { ChannelChat } from '../../domain/index.js';
import { getBridgeContext } from '../context.js';
import {
  clearCompletionNotice,
  markCompletionNotified,
  readCompletionNotificationState,
  scheduleCompletionNotice,
} from './completion-notification-state.js';

export interface CompletionNoticeContext {
  /** Platform input IDs accepted by Bridge, never inferred from assistant prose. */
  inputMessageIds?: string[];
}

const notificationsInFlight = new Map<string, Promise<void>>();

/** Notify only accepted human inputs consumed in this turn, or a persisted goal transition. */
export async function notifyTurnCompleted(
  adapter: BaseChannelAdapter,
  target: Pick<ChannelChat, 'id' | 'bridgeSessionId' | 'channelType' | 'chatId'>,
  streamKey: string,
  replyToMessageId?: string,
  context: CompletionNoticeContext = {},
): Promise<void> {
  const key = `${target.bridgeSessionId}:${streamKey}`;
  const previous = notificationsInFlight.get(key);
  if (previous) return previous;
  const pending = sendCompletionNotice(adapter, target, streamKey, replyToMessageId, context);
  notificationsInFlight.set(key, pending);
  try { await pending; } finally { notificationsInFlight.delete(key); }
}

async function sendCompletionNotice(
  adapter: BaseChannelAdapter,
  target: Pick<ChannelChat, 'id' | 'bridgeSessionId' | 'channelType' | 'chatId'>,
  streamKey: string,
  replyToMessageId: string | undefined,
  context: CompletionNoticeContext,
): Promise<void> {
  if (adapter.provider !== 'feishu') return;
  const { store } = getBridgeContext();
  const binding = store.getChannelChat(target.channelType, target.chatId);
  if (!binding || binding.id !== target.id || binding.bridgeSessionId !== target.bridgeSessionId
    || binding.chatKind !== 'group' || binding.cloudDocumentChat) return;
  const state = readCompletionNotificationState(binding.bridgeSessionId);
  const inputIds = [...new Set(context.inputMessageIds || [])].filter(id => state.inputs[id]);
  const pendingInputs = inputIds.filter(id => !state.inputs[id].notified);
  const goals = Object.entries(state.goals)
    .filter(([, goal]) => goal.completion?.turnKey === streamKey && !goal.completion.notified)
    .map(([id]) => id);
  if (!pendingInputs.length && !goals.length) {
    clearCompletionNotice(binding.bridgeSessionId, streamKey);
    return;
  }
  const userIds = [...new Set(pendingInputs.length ? pendingInputs.map(id => state.inputs[id].userId) : [binding.chatUserId])];
  if (userIds.some(id => !id || !/^ou_[a-zA-Z0-9]+$/.test(id))) return;
  scheduleCompletionNotice(binding.bridgeSessionId, streamKey, inputIds, replyToMessageId);

  const key = `turn-completed:${binding.id}:${binding.bridgeSessionId}:${streamKey}`;
  const text = `${userIds.map(id => `<at user_id="${id}">用户</at>`).join(' ')} ${goals.length ? 'Goal 已完成' : '已完成'}`;
  const result = await deliver(adapter, {
    address: { channelType: binding.channelType, chatId: binding.chatId, chatKind: 'group' },
    text,
    replyToMessageId,
    platformMessage: {
      msgType: 'text',
      content: { text },
      uuid: createHash('sha256').update(key).digest('hex').slice(0, 32),
    },
  }, { sessionId: binding.bridgeSessionId, dedupKey: key });
  if (!result.ok) {
    console.error('[bridge] Completion mention failed:', { bindingId: binding.id, streamKey, error: result.error });
    return;
  }
  markCompletionNotified(binding.bridgeSessionId, inputIds, goals);
  clearCompletionNotice(binding.bridgeSessionId, streamKey);
}

export async function retryCompletionNotices(adapter: BaseChannelAdapter, target: ChannelChat): Promise<void> {
  const state = readCompletionNotificationState(target.bridgeSessionId);
  for (const [key, notice] of Object.entries(state.notices || {})) {
    if (notice.retryAt <= Date.now()) await notifyTurnCompleted(adapter, target, key, notice.replyToMessageId, notice);
  }
}
