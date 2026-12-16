import type { ChannelAddress } from '../../domain/index.js';
import type { BaseChannelAdapter } from '../../channels/contracts.js';
import { getConfiguredChannelInstance } from '../../channels/adapter-runtime/channel-runtime.js';
import { parseTopicConversationId } from '../../channels/feishu/customer-service.js';
import { deliver } from '../../channels/delivery/deliver.js';
import {
  deleteManualThread,
  getManualThread,
  upsertManualThread,
  withManualThreadLock,
} from './manual-threads.js';

export function scheduledTaskUsesThread(address: ChannelAddress): boolean {
  if (parseTopicConversationId(address.chatId)) return true;
  const channel = getConfiguredChannelInstance(address.channelType);
  return channel?.provider === 'feishu'
    && Array.isArray(channel.config.threadReplyChats)
    && channel.config.threadReplyChats.includes(address.chatId);
}

function buildScheduledTaskThreadTitle(options: {
  source: 'every' | 'then' | 'loop' | 'manual';
  prompt: string;
  threadTitle?: string;
}): string {
  const customTitle = options.threadTitle?.trim();
  if (customTitle && options.source === 'manual') {
    const normalized = customTitle.replace(/\s+/g, ' ').slice(0, 120);
    return /^Agent 消息[：:]/.test(normalized) ? normalized : `Agent 消息：${normalized}`;
  }
  const label = options.prompt.trim().split('\n')[0]?.slice(0, 60) || '继续当前会话';
  return `${options.source === 'every' ? '定时任务' : options.source === 'loop' ? '循环任务' : options.source === 'then' ? '后续任务' : 'Agent 消息'}：${label}`;
}

export async function ensureScheduledTaskReplyTarget(options: {
  adapter: BaseChannelAdapter;
  address: ChannelAddress;
  bridgeSessionId: string;
  source: 'every' | 'then' | 'loop' | 'manual';
  prompt: string;
  threadKey?: string;
  threadTitle?: string;
}): Promise<string | undefined> {
  if (parseTopicConversationId(options.address.chatId)) {
    throw new Error('隔离客服话题暂不支持自动创建新话题；本次输入尚未提交。请在普通群的 thread 模式下创建自动任务。');
  }
  if (!scheduledTaskUsesThread(options.address)) return undefined;

  const threadKey = options.source === 'manual' ? options.threadKey?.trim() || '' : '';
  const createTopicRoot = async (): Promise<string> => {
    const title = buildScheduledTaskThreadTitle(options);
    const result = await deliver(options.adapter, {
      address: options.address,
      text: title,
      parseMode: 'plain',
      platformMessage: { msgType: 'text', content: { text: title } },
      startNewThread: true,
    }, { sessionId: options.bridgeSessionId, audit: true });
    if (!result.ok || !result.messageId?.trim()) {
      throw new Error(`无法创建任务话题：${result.error || '平台未返回消息 ID'}，本次输入尚未提交。`);
    }
    return result.messageId;
  };

  if (!threadKey) {
    return createTopicRoot();
  }

  return withManualThreadLock(
    options.address.channelType,
    options.address.chatId,
    threadKey,
    async () => {
      const existing = getManualThread(options.address.channelType, options.address.chatId, threadKey);
      if (existing?.rootMessageId) {
        const status = options.adapter.verifyThreadReplyTarget
          ? await options.adapter.verifyThreadReplyTarget(options.address.chatId, existing.rootMessageId)
          : 'valid';
        if (status !== 'missing') {
          upsertManualThread({
            channelType: options.address.channelType,
            chatId: options.address.chatId,
            threadKey,
            rootMessageId: existing.rootMessageId,
            bridgeSessionId: options.bridgeSessionId,
            title: options.threadTitle,
          });
          return existing.rootMessageId;
        }
        deleteManualThread(options.address.channelType, options.address.chatId, threadKey);
      }

      const rootMessageId = await createTopicRoot();
      upsertManualThread({
        channelType: options.address.channelType,
        chatId: options.address.chatId,
        threadKey,
        rootMessageId,
        bridgeSessionId: options.bridgeSessionId,
        title: options.threadTitle,
      });
      return rootMessageId;
    },
  );
}
