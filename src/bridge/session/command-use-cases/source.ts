import {
  archiveCodexSession,
  getCodexSessionByThreadId,
  listCodexSessions,
  type CodexSessionSummary,
} from '../../../runtime/codex/session-index.js';
import { resolveCodexJsonlDisplayText } from '../../../runtime/codex/session-index/internal-control-events.js';
import {
  archiveClaudeSessionJsonl,
  getClaudeSessionJsonlById,
  listClaudeSessionJsonlSummaries,
} from '../../../runtime/claude/session-jsonl.js';
import {
  archiveKimiSessionFile,
  findKimiSessionFileById,
  listKimiSessionFileSummaries,
} from '../../../runtime/kimi/session-index.js';
import {
  archiveCursorSessionFile,
  findCursorSessionFileById,
  listCursorSessionFileSummaries,
} from '../../../runtime/cursor/session-index.js';
import {
  archiveZcodeSession,
  findZcodeSessionById,
  listZcodeSessionSummaries,
} from '../../../runtime/zcode/session-index.js';
import {
  archiveDoubaoSession,
  findCachedDoubaoSessionById,
  getCachedDoubaoSessions,
  listDoubaoSessions,
  type DoubaoSessionSummary,
} from '../../../runtime/doubao/session-index.js';
import {
  archiveAgySession,
  findCachedAgySessionById,
  getCachedAgySessions,
  listAgySessions,
  type AgySessionSummary,
} from '../../../runtime/agy/session-index.js';
import {
  getCachedGenericAcpSessions,
  listGenericAcpSessions,
  type GenericAcpSessionSummary,
} from '../../../runtime/acp/generic-provider.js';
import { getRegisteredAcpAgent, listRegisteredAcpAgents } from '../../../runtime/acp/registry.js';
import type { LocalRuntimeSessionSummary } from '../local-runtime-session.js';
import { validateSessionId } from '../../../shared/security/validators.js';
import { userInputTurnCountCache } from './user-input-turn-cache.js';

export type { CodexSessionSummary };
export type { LocalRuntimeSessionSummary };

export type LocalRuntimeFilter = 'codex' | 'claude' | 'kimi' | 'cursor' | 'zcode' | 'doubao' | 'agy' | 'acp';

function isSafeLocalRuntimeThreadId(id: string): boolean {
  const trimmed = id.trim();
  return validateSessionId(trimmed)
    || /^[A-Za-z0-9][A-Za-z0-9_-]{0,159}$/.test(trimmed);
}

function collectText(value: unknown, parts: string[], depth = 0): void {
  if (value == null || depth > 6) return;
  if (typeof value === 'string') {
    parts.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectText(item, parts, depth + 1);
    return;
  }
  if (typeof value !== 'object') return;
  const record = value as Record<string, unknown>;
  if (typeof record.text === 'string') parts.push(record.text);
  if (typeof record.content === 'string') parts.push(record.content);
  if ('content' in record) collectText(record.content, parts, depth + 1);
  if ('message' in record) collectText(record.message, parts, depth + 1);
}

function textOf(value: unknown): string {
  const parts: string[] = [];
  collectText(value, parts);
  return parts.join('\n').trim();
}

function isInternalUserInput(text: string): boolean {
  return resolveCodexJsonlDisplayText(text).kind !== 'text'
    || /<codex_internal_context\b|source="goal"|source='goal'|Codex context/i.test(text);
}

function isCodexUserInputLine(line: string): boolean {
  try {
    const parsed = JSON.parse(line) as any;
    const payload = parsed?.payload;
    const isUserMessage = payload?.type === 'user_message'
      || (payload?.type === 'message' && payload?.role === 'user');
    if (!isUserMessage) return false;
    const text = textOf(payload?.user_prompt ?? payload?.userPrompt ?? payload?.message ?? payload?.content);
    return Boolean(text && !isInternalUserInput(text));
  } catch {
    return false;
  }
}

function isClaudeUserInputLine(line: string): boolean {
  try {
    const parsed = JSON.parse(line) as any;
    if (parsed?.type !== 'user') return false;
    const blocks = Array.isArray(parsed?.message?.content)
      ? parsed.message.content
      : parsed?.message?.content == null
        ? []
        : [parsed.message.content];
    if (blocks.length > 0 && blocks.every((block: any) => block?.type === 'tool_result')) return false;
    const text = textOf(parsed?.message?.content);
    return Boolean(text && !isInternalUserInput(text));
  } catch {
    return false;
  }
}

function isKimiUserInputLine(line: string): boolean {
  try {
    const parsed = JSON.parse(line) as any;
    if (parsed?.type !== 'context.append_message' || parsed?.message?.role !== 'user') return false;
    const text = textOf(parsed?.message?.content);
    return Boolean(text && !isInternalUserInput(text));
  } catch {
    return false;
  }
}

function isCursorUserInputLine(line: string): boolean {
  try {
    const parsed = JSON.parse(line) as any;
    if (parsed?.role !== 'user') return false;
    const text = textOf(parsed?.message?.content);
    return Boolean(text && !isInternalUserInput(text));
  } catch {
    return false;
  }
}

function toCodexRuntimeSession(session: CodexSessionSummary): LocalRuntimeSessionSummary {
  return {
    ...session,
    runtime: 'codex',
    userInputTurns: userInputTurnCountCache.get('codex', session.filePath, isCodexUserInputLine),
  };
}

function listCommandClaudeThreads(limit?: number): LocalRuntimeSessionSummary[] {
  return listClaudeSessionJsonlSummaries(undefined, limit).map(toClaudeRuntimeSession);
}

function toClaudeRuntimeSession(session: ReturnType<typeof listClaudeSessionJsonlSummaries>[number]): LocalRuntimeSessionSummary {
  return {
    runtime: 'claude',
    threadId: session.sessionId,
    filePath: session.filePath,
    cwd: session.cwd,
    originator: 'Claude Code',
    source: 'claude',
    firstSeenAt: session.firstSeenAt,
    lastEventAt: session.updatedAt,
    title: session.title || session.sessionId.slice(0, 8),
    activeEstimate: false,
    userInputTurns: userInputTurnCountCache.get('claude', session.filePath, isClaudeUserInputLine),
  };
}

function listCommandKimiThreads(limit?: number): LocalRuntimeSessionSummary[] {
  return listKimiSessionFileSummaries(undefined, limit).map(toKimiRuntimeSession);
}

function toKimiRuntimeSession(session: ReturnType<typeof listKimiSessionFileSummaries>[number]): LocalRuntimeSessionSummary {
  return {
    runtime: 'kimi',
    threadId: session.sessionId,
    filePath: session.filePath,
    cwd: session.cwd || '',
    originator: 'Kimi Code',
    source: 'kimi',
    firstSeenAt: session.firstSeenAt || session.updatedAt || new Date(0).toISOString(),
    lastEventAt: session.updatedAt || session.firstSeenAt || new Date(0).toISOString(),
    title: session.title || session.sessionId.slice(0, 8),
    activeEstimate: false,
    userInputTurns: userInputTurnCountCache.get('kimi', session.filePath, isKimiUserInputLine),
  };
}

function listCommandCursorThreads(limit?: number): LocalRuntimeSessionSummary[] {
  return listCursorSessionFileSummaries(undefined, limit).map(toCursorRuntimeSession);
}

function toCursorRuntimeSession(session: ReturnType<typeof listCursorSessionFileSummaries>[number]): LocalRuntimeSessionSummary {
  return {
    runtime: 'cursor',
    threadId: session.sessionId,
    filePath: session.filePath || session.storePath || session.sessionDir,
    cwd: session.cwd || '',
    originator: session.transport === 'desktop'
      ? (session.isProject ? 'Cursor Project' : session.desktopSource === 'cloud' ? 'Cursor Cloud' : 'Cursor Desktop')
      : 'Cursor Agent',
    source: session.transport === 'desktop' ? 'cursor-desktop' : 'cursor',
    firstSeenAt: session.createdAt || session.updatedAt || new Date(0).toISOString(),
    lastEventAt: session.updatedAt || session.createdAt || new Date(0).toISOString(),
    title: session.title || session.sessionId.slice(0, 8),
    activeEstimate: false,
    userInputTurns: session.filePath ? userInputTurnCountCache.get('cursor', session.filePath, isCursorUserInputLine) : undefined,
  };
}

function listCommandZcodeThreads(limit?: number): LocalRuntimeSessionSummary[] {
  const sessions = listZcodeSessionSummaries().map(toZcodeRuntimeSession);
  return typeof limit === 'number' ? sessions.slice(0, Math.max(1, Math.floor(limit))) : sessions;
}

function toZcodeRuntimeSession(session: ReturnType<typeof listZcodeSessionSummaries>[number]): LocalRuntimeSessionSummary {
  return {
    runtime: 'zcode',
    threadId: session.sessionId,
    filePath: session.dbPath,
    cwd: session.cwd,
    originator: 'ZCode',
    source: 'zcode',
    firstSeenAt: session.createdAt || new Date(0).toISOString(),
    lastEventAt: session.updatedAt || session.createdAt || new Date(0).toISOString(),
    title: session.title || session.sessionId.slice(0, 8),
    activeEstimate: false,
  };
}

function listCommandDoubaoThreads(limit?: number): LocalRuntimeSessionSummary[] {
  return getCachedDoubaoSessions(limit).map(toDoubaoRuntimeSession);
}

function toDoubaoRuntimeSession(session: DoubaoSessionSummary): LocalRuntimeSessionSummary {
  return {
    runtime: 'doubao',
    threadId: session.sessionId,
    filePath: '',
    cwd: session.cwd,
    originator: 'Doubao',
    source: 'doubao',
    firstSeenAt: session.firstSeenAt || new Date(0).toISOString(),
    lastEventAt: session.lastEventAt || session.firstSeenAt || new Date(0).toISOString(),
    title: session.title || session.sessionId.slice(0, 8),
    activeEstimate: false,
  };
}

export async function refreshCommandDoubaoSessions(forceRefresh = false): Promise<LocalRuntimeSessionSummary[]> {
  try {
    const sessions = await listDoubaoSessions({ forceRefresh });
    return sessions.map(toDoubaoRuntimeSession);
  } catch (error) {
    console.error('[command-session-source] Failed to refresh Doubao sessions:', error);
    return listCommandDoubaoThreads();
  }
}

function listCommandAgyThreads(limit?: number): LocalRuntimeSessionSummary[] {
  return getCachedAgySessions(limit).map(toAgyRuntimeSession);
}

function toAgyRuntimeSession(session: AgySessionSummary): LocalRuntimeSessionSummary {
  return {
    runtime: 'agy',
    threadId: session.sessionId,
    filePath: '',
    cwd: session.cwd,
    originator: 'Antigravity CLI',
    source: 'agy',
    firstSeenAt: session.firstSeenAt || new Date(0).toISOString(),
    lastEventAt: session.lastEventAt || session.firstSeenAt || new Date(0).toISOString(),
    title: session.title || session.sessionId.slice(0, 8),
    activeEstimate: false,
  };
}

export async function refreshCommandAgySessions(forceRefresh = false): Promise<LocalRuntimeSessionSummary[]> {
  try {
    const sessions = await listAgySessions({ forceRefresh });
    return sessions.map(toAgyRuntimeSession);
  } catch (error) {
    console.error('[command-session-source] Failed to refresh Antigravity sessions:', error);
    return listCommandAgyThreads();
  }
}

function toGenericAcpRuntimeSession(session: GenericAcpSessionSummary): LocalRuntimeSessionSummary {
  return {
    runtime: 'acp',
    acpAgentId: session.agentId,
    threadId: session.sessionId,
    filePath: '',
    cwd: session.cwd,
    originator: session.agentName || session.agentId,
    source: `acp:${session.agentId}`,
    firstSeenAt: session.firstSeenAt || new Date(0).toISOString(),
    lastEventAt: session.lastEventAt || session.firstSeenAt || new Date(0).toISOString(),
    title: session.title || session.sessionId.slice(0, 8),
    activeEstimate: false,
  };
}

function listCommandGenericAcpThreads(limit?: number, agentId?: string): LocalRuntimeSessionSummary[] {
  const agents = agentId
    ? [getRegisteredAcpAgent(agentId)].filter((a): a is NonNullable<typeof a> => Boolean(a))
    : listRegisteredAcpAgents().filter((a) => a.enabled);
  const items: LocalRuntimeSessionSummary[] = [];
  for (const agent of agents) {
    items.push(...getCachedGenericAcpSessions(agent.id, limit).map(toGenericAcpRuntimeSession));
  }
  return items;
}

export async function refreshCommandGenericAcpSessions(agentId?: string, forceRefresh = false): Promise<LocalRuntimeSessionSummary[]> {
  const agents = agentId
    ? [getRegisteredAcpAgent(agentId)].filter((a): a is NonNullable<typeof a> => Boolean(a))
    : listRegisteredAcpAgents().filter((a) => a.enabled);
  const results = await Promise.all(agents.map(async (agent) => {
    try {
      const sessions = await listGenericAcpSessions(agent.id, { forceRefresh });
      return sessions.map(toGenericAcpRuntimeSession);
    } catch {
      return [];
    }
  }));
  return results.flat();
}

function sortRuntimeSessionsByActivity(sessions: LocalRuntimeSessionSummary[]): LocalRuntimeSessionSummary[] {
  return sessions.sort((left, right) => right.lastEventAt.localeCompare(left.lastEventAt));
}

export function listCommandCodexThreads(limit?: number): CodexSessionSummary[] | null {
  try {
    return listCodexSessions(limit);
  } catch (error) {
    console.error('[command-session-source] Failed to list Codex sessions:', error);
    return null;
  }
}

export function listCommandLocalRuntimeSessions(limit?: number, runtime?: LocalRuntimeFilter, acpAgentId?: string): LocalRuntimeSessionSummary[] | null {
  try {
    const codex = runtime && runtime !== 'codex' ? [] : listCodexSessions(limit).map(toCodexRuntimeSession);
    const claude = runtime && runtime !== 'claude' ? [] : listCommandClaudeThreads(limit);
    const kimi = runtime && runtime !== 'kimi' ? [] : listCommandKimiThreads(limit);
    const cursor = runtime && runtime !== 'cursor' ? [] : listCommandCursorThreads(limit);
    const zcode = runtime && runtime !== 'zcode' ? [] : listCommandZcodeThreads(limit);
    const doubao = runtime && runtime !== 'doubao' ? [] : listCommandDoubaoThreads(limit);
    const agy = runtime && runtime !== 'agy' ? [] : listCommandAgyThreads(limit);
    const acp = runtime && runtime !== 'acp' ? [] : listCommandGenericAcpThreads(limit, acpAgentId);
    return sortRuntimeSessionsByActivity([...codex, ...claude, ...kimi, ...cursor, ...zcode, ...doubao, ...agy, ...acp])
      .slice(0, typeof limit === 'number' && Number.isFinite(limit) && limit > 0 ? Math.max(1, Math.floor(limit)) : undefined);
  } catch (error) {
    console.error('[command-session-source] Failed to list local runtime sessions:', error);
    return null;
  }
}

export function archiveCommandCodexThread(threadId: string): CodexSessionSummary | null {
  try {
    return archiveCodexSession(threadId);
  } catch (error) {
    console.error(`[command-session-source] Failed to archive Codex thread ${threadId}:`, error);
    return null;
  }
}

export function archiveCommandClaudeThread(threadId: string, cwd: string | undefined): LocalRuntimeSessionSummary | null {
  if (!cwd) return null;
  try {
    const session = getClaudeSessionJsonlById(threadId, cwd);
    if (!session) return null;
    archiveClaudeSessionJsonl(session);
    return {
      runtime: 'claude',
      threadId: session.sessionId,
      filePath: session.filePath,
      cwd: session.cwd,
      originator: 'Claude Code',
      source: 'claude',
      firstSeenAt: session.firstSeenAt,
      lastEventAt: session.updatedAt,
      title: session.title || session.sessionId.slice(0, 8),
      activeEstimate: false,
      userInputTurns: userInputTurnCountCache.get('claude', session.filePath, isClaudeUserInputLine),
    };
  } catch (error) {
    console.error(`[command-session-source] Failed to archive Claude thread ${threadId}:`, error);
    return null;
  }
}

export function archiveCommandKimiThread(threadId: string, cwd: string | undefined): LocalRuntimeSessionSummary | null {
  if (!cwd) return null;
  try {
    const session = findKimiSessionFileById(threadId, cwd);
    if (!session) return null;
    archiveKimiSessionFile(session);
    return toKimiRuntimeSession(session);
  } catch (error) {
    console.error(`[command-session-source] Failed to archive Kimi thread ${threadId}:`, error);
    return null;
  }
}

export function archiveCommandCursorThread(threadId: string, cwd: string | undefined): LocalRuntimeSessionSummary | null {
  if (!cwd) return null;
  try {
    const session = findCursorSessionFileById(threadId, cwd);
    if (!session || !archiveCursorSessionFile(session)) return null;
    return toCursorRuntimeSession(session);
  } catch (error) {
    console.error(`[command-session-source] Failed to archive Cursor thread ${threadId}:`, error);
    return null;
  }
}

export function archiveCommandZcodeThread(threadId: string, cwd: string | undefined): LocalRuntimeSessionSummary | null {
  if (!cwd) return null;
  try {
    const session = findZcodeSessionById(threadId, cwd, { includeArchived: true });
    if (!session || !archiveZcodeSession(session)) return null;
    return toZcodeRuntimeSession(session);
  } catch (error) {
    console.error(`[command-session-source] Failed to archive ZCode thread ${threadId}:`, error);
    return null;
  }
}

export function archiveCommandDoubaoThread(threadId: string, cwd: string | undefined): LocalRuntimeSessionSummary | null {
  try {
    const cached = findCachedDoubaoSessionById(threadId, cwd);
    if (!archiveDoubaoSession(threadId)) return null;
    if (cached) return toDoubaoRuntimeSession(cached);
    const now = new Date().toISOString();
    return {
      runtime: 'doubao',
      threadId,
      filePath: '',
      cwd: cwd || '',
      originator: 'Doubao',
      source: 'doubao',
      firstSeenAt: now,
      lastEventAt: now,
      title: threadId.slice(0, 8),
      activeEstimate: false,
    };
  } catch (error) {
    console.error(`[command-session-source] Failed to archive Doubao thread ${threadId}:`, error);
    return null;
  }
}

export function archiveCommandAgyThread(threadId: string, cwd: string | undefined): LocalRuntimeSessionSummary | null {
  try {
    const cached = findCachedAgySessionById(threadId, cwd);
    if (!archiveAgySession(threadId)) return null;
    if (cached) return toAgyRuntimeSession(cached);
    const now = new Date().toISOString();
    return {
      runtime: 'agy',
      threadId,
      filePath: '',
      cwd: cwd || '',
      originator: 'Antigravity CLI',
      source: 'agy',
      firstSeenAt: now,
      lastEventAt: now,
      title: threadId.slice(0, 8),
      activeEstimate: false,
    };
  } catch (error) {
    console.error(`[command-session-source] Failed to archive Antigravity thread ${threadId}:`, error);
    return null;
  }
}

export function getCommandCodexThreadByIdSafe(
  rawThreadId: string,
  context: string,
): { threadId?: string; thread?: CodexSessionSummary } {
  const threadId = rawThreadId.trim();
  if (!validateSessionId(threadId)) return {};

  try {
    return {
      threadId,
      thread: getCodexSessionByThreadId(threadId) || undefined,
    };
  } catch (error) {
    console.error(
      `[command-session-source] Failed to load Codex thread ${threadId} during ${context}:`,
      error,
    );
    return { threadId };
  }
}

export function getCommandLocalRuntimeThreadByIdSafe(
  rawThreadId: string,
  cwd: string | undefined,
  context: string,
): { threadId?: string; thread?: LocalRuntimeSessionSummary } {
  const threadId = rawThreadId.trim();
  if (!isSafeLocalRuntimeThreadId(threadId)) return {};

  try {
    const codex = getCodexSessionByThreadId(threadId);
    if (codex) return { threadId, thread: toCodexRuntimeSession(codex) };
    if (cwd) {
      const claude = getClaudeSessionJsonlById(threadId, cwd);
      if (claude) {
        return { threadId, thread: toClaudeRuntimeSession(claude) };
      }
      const kimi = findKimiSessionFileById(threadId, cwd);
      if (kimi) {
        return { threadId, thread: toKimiRuntimeSession(kimi) };
      }
      const cursor = findCursorSessionFileById(threadId, cwd);
      if (cursor) {
        return { threadId, thread: toCursorRuntimeSession(cursor) };
      }
      const zcode = findZcodeSessionById(threadId, cwd);
      if (zcode) return { threadId, thread: toZcodeRuntimeSession(zcode) };
      const doubao = findCachedDoubaoSessionById(threadId, cwd);
      if (doubao) return { threadId, thread: toDoubaoRuntimeSession(doubao) };
      const agy = findCachedAgySessionById(threadId, cwd);
      if (agy) return { threadId, thread: toAgyRuntimeSession(agy) };
    }
    const claudeMatches = listClaudeSessionJsonlSummaries()
      .filter((session) => session.sessionId === threadId);
    if (claudeMatches.length === 1) {
      return { threadId, thread: toClaudeRuntimeSession(claudeMatches[0]) };
    }
    const kimi = findKimiSessionFileById(threadId);
    if (kimi) {
      return { threadId, thread: toKimiRuntimeSession(kimi) };
    }
    const cursor = findCursorSessionFileById(threadId);
    if (cursor) {
      return { threadId, thread: toCursorRuntimeSession(cursor) };
    }
    const zcode = findZcodeSessionById(threadId);
    if (zcode) return { threadId, thread: toZcodeRuntimeSession(zcode) };
    const doubao = findCachedDoubaoSessionById(threadId);
    if (doubao) return { threadId, thread: toDoubaoRuntimeSession(doubao) };
    const agy = findCachedAgySessionById(threadId);
    if (agy) return { threadId, thread: toAgyRuntimeSession(agy) };
    for (const agent of listRegisteredAcpAgents()) {
      const match = getCachedGenericAcpSessions(agent.id).find((s) => s.sessionId === threadId && (!cwd || s.cwd === cwd));
      if (match) return { threadId, thread: toGenericAcpRuntimeSession(match) };
    }
    return { threadId };
  } catch (error) {
    console.error(
      `[command-session-source] Failed to load runtime session ${threadId} during ${context}:`,
      error,
    );
    return { threadId };
  }
}
