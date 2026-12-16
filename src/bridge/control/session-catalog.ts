import path from 'node:path';

import { listConfiguredChannelInstances } from '../../channels/adapter-runtime/channel-runtime.js';
import type { BaseChannelAdapter } from '../../channels/contracts.js';
import { parseTopicConversationId } from '../../channels/feishu/customer-service.js';
import type { BridgeStore, ChannelChat } from '../../domain/index.js';
import { getSessionActiveRuntime, getSessionWorkingDirectory } from '../../domain/session-runtime.js';
import type { AgentMessageSource, DiscoveredBridgeSession } from './contracts.js';

function sessionName(binding: ChannelChat, storedName?: string): string {
  return storedName?.trim() || binding.chatId;
}

function buildThreadModeChatLookup(): Map<string, Set<string>> {
  const byChannel = new Map<string, Set<string>>();
  for (const instance of listConfiguredChannelInstances()) {
    if (instance.provider !== 'feishu' || !Array.isArray(instance.config.threadReplyChats)) continue;
    const chatIds = new Set(instance.config.threadReplyChats);
    byChannel.set(instance.id, chatIds);
    if (!byChannel.has(instance.provider)) {
      byChannel.set(instance.provider, chatIds);
    }
  }
  return byChannel;
}

export function listDiscoveredBridgeSessions(options: {
  store: BridgeStore;
  codelarkHome: string;
  getAdapter(channelType: string): BaseChannelAdapter | null | undefined;
  query?: string;
}): DiscoveredBridgeSession[] {
  const query = options.query?.trim().toLocaleLowerCase() || '';
  const codelarkHome = path.resolve(options.codelarkHome);
  const sessions = new Map(options.store.listSessions().map(session => [session.id, session]));
  const threadReplyChatsByChannel = buildThreadModeChatLookup();
  return options.store.listChannelChats().flatMap((binding) => {
    const adapter = options.getAdapter(binding.channelType);
    const session = sessions.get(binding.bridgeSessionId);
    if (!adapter?.isRunning() || !session) return [];
    const chatName = sessionName(binding, session.name);
    const threadMode = !parseTopicConversationId(binding.chatId)
      && (threadReplyChatsByChannel.get(binding.channelType)?.has(binding.chatId)
        || threadReplyChatsByChannel.get(adapter.provider)?.has(binding.chatId)
        || false);
    const item: DiscoveredBridgeSession = {
      codelarkHome,
      internalChatId: binding.id,
      platformChatId: binding.chatId,
      bridgeSessionId: binding.bridgeSessionId,
      chatName,
      agentName: adapter.getBotDisplayName(),
      channelType: binding.channelType,
      runtime: getSessionActiveRuntime(session) || 'codex',
      runtimeStatus: session.runtime_status || 'idle',
      ...(threadMode ? { threadMode: true } : {}),
      cwd: getSessionWorkingDirectory(session),
      updatedAt: binding.lastActivityAt || binding.updatedAt,
    };
    if (!query) return [item];
    const haystack = Object.values(item).filter((value) => value !== undefined).join('\n').toLocaleLowerCase();
    return haystack.includes(query) ? [item] : [];
  }).sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
}

export function sourceMetadataForBinding(options: {
  store: BridgeStore;
  codelarkHome: string;
  binding: ChannelChat;
  botName: string;
}): AgentMessageSource {
  const session = options.store.getSession(options.binding.bridgeSessionId);
  const chatName = sessionName(options.binding, session?.name);
  return {
    codelarkHome: path.resolve(options.codelarkHome),
    internalChatId: options.binding.id,
    platformChatId: options.binding.chatId,
    bridgeSessionId: options.binding.bridgeSessionId,
    chatName,
    botName: options.botName,
  };
}

function quoteContextValue(value: string): string {
  return JSON.stringify(value)
    .replace(/</gu, '\\u003c')
    .replace(/>/gu, '\\u003e');
}

export function formatAgentSourceXml(source: AgentMessageSource, currentBridgeSessionId: string): string {
  return [
    '<codelark_source>',
    `来源群聊：${quoteContextValue(source.chatName)}`,
    `来源 Bot：${quoteContextValue(source.botName)}`,
    `来源会话 ID：${quoteContextValue(source.bridgeSessionId)}`,
    `当前会话 ID：${quoteContextValue(currentBridgeSessionId)}`,
    '</codelark_source>',
  ].join('\n');
}
