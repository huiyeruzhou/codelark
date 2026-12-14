import type { InboundMessage } from '../../../domain/index.js';
import {
  DEFAULT_LOCAL_SESSION_LIST_LIMIT,
  MAX_LOCAL_SESSION_LIST_LIMIT,
  parseLocalSessionListArgs,
} from '../../command/aliases.js';
import {
  buildLocalRuntimeSessionsCommandResponse,
  buildLocalRuntimeSessionLimitNotice,
} from '../../command/presentation.js';
import type { CommandThreadDisplay } from '../../command/thread-display.js';
import {
  listCommandLocalRuntimeSessions,
  refreshCommandAgySessions,
  refreshCommandDoubaoSessions,
  refreshCommandGenericAcpSessions,
  type LocalRuntimeSessionSummary,
} from './source.js';
import type { LocalRuntimeFilter } from './source.js';
import type { SessionCommandResult } from './types.js';

const LOCAL_RUNTIME_FALLBACK_ORDER: LocalRuntimeFilter[] = ['codex', 'claude', 'kimi', 'cursor', 'zcode', 'doubao', 'agy', 'acp'];

export function mergeAcpBridgeFallbackSessions(
  nativeSessions: LocalRuntimeSessionSummary[],
  threadDisplay: CommandThreadDisplay,
  acpAgentId: string | undefined,
  limit: number,
): LocalRuntimeSessionSummary[] {
  const bridgeSessions = threadDisplay.bridgeAcpLocalRuntimeSessions(acpAgentId);
  if (bridgeSessions.length === 0) return nativeSessions;
  const seen = new Set(nativeSessions.map((item) => `${item.acpAgentId || ''}\0${item.threadId}`));
  const merged = [...nativeSessions];
  for (const item of bridgeSessions) {
    const key = `${item.acpAgentId || ''}\0${item.threadId}`;
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(item);
    }
  }
  return merged
    .sort((a, b) => b.lastEventAt.localeCompare(a.lastEventAt))
    .slice(0, Math.max(1, Math.floor(limit)));
}

export async function handleLocalRuntimeSessionsCommand(options: {
  msg: InboundMessage;
  args: string;
  threadDisplay: CommandThreadDisplay;
  markdown: boolean;
}): Promise<SessionCommandResult> {
  const listArgs = parseLocalSessionListArgs(options.args);
  if (!listArgs) {
    return { response: `用法：/threads、/threads all、/threads n 100（最多 ${MAX_LOCAL_SESSION_LIST_LIMIT} 条）` };
  }
  const { showAll, limit } = listArgs;
  let runtime = listArgs.runtime || options.threadDisplay.activeRuntimeForChat(options.msg.address.channelType, options.msg.address.chatId);
  const chatAcpAgentId = listArgs.acpAgentId || options.threadDisplay.activeAcpAgentIdForChat(options.msg.address.channelType, options.msg.address.chatId);
  if (runtime === 'doubao') {
    await refreshCommandDoubaoSessions();
  } else if (runtime === 'agy') {
    await refreshCommandAgySessions();
  } else if (runtime === 'acp') {
    await refreshCommandGenericAcpSessions(chatAcpAgentId);
  }
  let textLocalSessions = listCommandLocalRuntimeSessions(limit, runtime, runtime === 'acp' ? chatAcpAgentId : undefined);
  if (runtime === 'acp' && textLocalSessions) {
    textLocalSessions = mergeAcpBridgeFallbackSessions(textLocalSessions, options.threadDisplay, chatAcpAgentId, limit);
  }
  if (!listArgs.runtime && textLocalSessions?.length === 0) {
    for (const fallbackRuntime of LOCAL_RUNTIME_FALLBACK_ORDER) {
      if (fallbackRuntime === runtime) continue;
      if (fallbackRuntime === 'doubao') {
        await refreshCommandDoubaoSessions();
      } else if (fallbackRuntime === 'agy') {
        await refreshCommandAgySessions();
      } else if (fallbackRuntime === 'acp') {
        await refreshCommandGenericAcpSessions();
      }
      let fallbackSessions = listCommandLocalRuntimeSessions(limit, fallbackRuntime);
      if (fallbackRuntime === 'acp' && fallbackSessions) {
        fallbackSessions = mergeAcpBridgeFallbackSessions(fallbackSessions, options.threadDisplay, undefined, limit);
      }
      if (fallbackSessions && fallbackSessions.length > 0) {
        runtime = fallbackRuntime;
        textLocalSessions = fallbackSessions;
        break;
      }
    }
  }
  if (!textLocalSessions) {
    return { response: '读取本地会话列表失败，请稍后重试。' };
  }
  const isDefaultListRequest = options.args.trim() === '';
  const cardShowAll = isDefaultListRequest || showAll;
  const cardLimit = isDefaultListRequest ? DEFAULT_LOCAL_SESSION_LIST_LIMIT : limit;
  let cardLocalSessions = cardLimit === limit
    ? textLocalSessions
    : listCommandLocalRuntimeSessions(cardLimit, runtime, runtime === 'acp' ? chatAcpAgentId : undefined);
  if (runtime === 'acp' && cardLocalSessions && cardLimit !== limit) {
    cardLocalSessions = mergeAcpBridgeFallbackSessions(cardLocalSessions, options.threadDisplay, chatAcpAgentId, cardLimit);
  }
  const bindingStates = options.threadDisplay.threadBindingStates(options.msg.address.channelType, options.msg.address.chatId);
  const decoratedTextSessions = options.threadDisplay.decorateLocalRuntimeSessions(textLocalSessions, options.msg.address.channelType, options.msg.address.chatId);
  const decoratedCardSessions = cardLocalSessions
    ? options.threadDisplay.decorateLocalRuntimeSessions(cardLocalSessions, options.msg.address.channelType, options.msg.address.chatId)
    : null;
  const cardLimitNotice = decoratedCardSessions && cardLimit !== limit
    ? buildLocalRuntimeSessionLimitNotice(decoratedCardSessions.length, cardLimit)
    : null;
  const richCard = options.threadDisplay.refreshedLocalRuntimeSessionsCard(
    decoratedCardSessions || [],
    cardShowAll,
    cardLimit,
    options.msg.address.channelType,
    options.msg.address.chatId,
    undefined,
    [],
    runtime,
  );
  return {
    response: buildLocalRuntimeSessionsCommandResponse(
      decoratedTextSessions,
      options.markdown,
      showAll,
      limit,
      bindingStates,
      [],
      cardLimitNotice ? [cardLimitNotice] : [],
    ),
    richCard,
    threadTableCardScope: richCard ? 'global' : undefined,
  };
}
