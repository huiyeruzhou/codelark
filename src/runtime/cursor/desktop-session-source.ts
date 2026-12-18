import crypto from 'node:crypto';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type { BridgeMirrorRecord } from '../contracts.js';
import { listCursorDesktopThreads } from './desktop-bridge-client.js';

type ObjectValue = Record<string, any>;

function object(value: unknown): ObjectValue | null {
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return null; }
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? value as ObjectValue : null;
}

function digest(value: unknown): string {
  return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 20);
}

export function statCursorDesktopStore(filePath: string) {
  try {
    const main = fs.statSync(filePath);
    if (!main.isFile()) return null;
    const stats = [main];
    try { stats.push(fs.statSync(`${filePath}-wal`)); } catch { /* No WAL yet. */ }
    return {
      size: stats.reduce((total, stat) => total + stat.size, 0),
      mtimeMs: Math.max(...stats.map((stat) => stat.mtimeMs)),
      identity: stats.map((stat) => `${stat.dev}:${stat.ino}`).join('|'),
    };
  } catch { return null; }
}

const TOOL_NAMES: Record<string, string> = {
  run_terminal_command_v2: 'Shell', read_file_v2: 'Read', edit_file_v2: 'Write',
  ripgrep_raw_search: 'Grep', glob_file_search: 'Glob', web_search: 'WebSearch',
  web_fetch: 'WebFetch', todo_write: 'TodoWrite',
  list_tracked_tasks: 'ListTrackedTasks', create_tracked_tasks: 'CreateTrackedTasks',
  update_tracked_tasks: 'UpdateTrackedTasks', create_agent: 'CreateAgent',
  send_to_agent: 'SendToAgent', get_agent_status: 'GetAgentStatus',
  read_agent_transcript: 'ReadAgentTranscript', update_current_step: 'UpdateCurrentStep',
};

function toolInput(tool: ObjectValue): ObjectValue {
  const input = object(tool.rawArgs) || object(tool.params) || {};
  // Preserve all native arguments, with aliases understood by the shared renderer.
  return { ...input,
    ...(!input.path && (input.targetFile || input.relativeWorkspacePath)
      ? { path: input.targetFile || input.relativeWorkspacePath } : {}),
    ...(!input.query && input.searchTerm ? { query: input.searchTerm } : {}),
  };
}

export function cursorDesktopToolResult(tool: ObjectValue): { content: string; isError: boolean } {
  const result = object(tool.result);
  const isError = ['error', 'failed', 'cancelled', 'canceled', 'rejected'].includes(tool.status)
    || result?.rejected === true || result?.isError === true || result?.is_error === true
    || result?.notInterrupted === false
    || (typeof result?.exitCode === 'number' && result.exitCode !== 0);
  if (result) {
    for (const key of ['output', 'content', 'markdown', 'text']) {
      if (typeof result[key] === 'string') return { content: result[key], isError };
    }
  }
  if (typeof tool.result === 'string' && !result && tool.result.trim()) {
    return { content: tool.result, isError };
  }
  // Cursor prunes some completed Read/Grep bodies. Report what it retained;
  // never re-read the current file and pretend it was the historical output.
  const retained = result || object(tool.additionalData);
  const unavailable = !retained || Object.keys(retained).length === 0 || retained.isPruned
    || ('totalLinesInFile' in retained && !('content' in retained));
  return {
    content: [
      unavailable ? `Cursor 工具${isError ? '未成功完成' : '已完成'}，未保留完整原始输出。` : '',
      retained && Object.keys(retained).length > 0 ? JSON.stringify(retained, null, 2) : '',
    ].filter(Boolean).join('\n'),
    isError,
  };
}

interface ConversationState {
  bubbles: Map<string, { version: string; body: ObjectValue }>;
  rendered: Map<string, { body: ObjectValue; turnId: string; records: BridgeMirrorRecord[] }>;
  chunks?: Map<string, { raw: string; headers: Array<{ header: ObjectValue; version: string }> }>;
  signatures: Set<string>;
  records: BridgeMirrorRecord[];
  storeVersion?: string;
  rootDigest?: string;
  observationVersion?: string;
  contentVersion?: string;
  nextTurnId?: string | null;
  lastTurnId?: string | null;
  lastUpdatedAtMs?: number;
  rootStatus?: string;
}

function isInProgressToolBubble(body: ObjectValue | undefined): boolean {
  const tool = object(body?.toolFormerData);
  if (!tool) return false;
  return !['completed', 'error', 'failed', 'cancelled', 'canceled', 'rejected'].includes(String(tool.status || ''));
}

export interface CursorDesktopSnapshot {
  records: BridgeMirrorRecord[];
  nextTurnId: string | null;
}

function hasAttachedMedia(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function readComposerHeaders(
  root: ObjectValue,
  threadId: string,
  get: { get(key: string): unknown },
  chunkCache?: Map<string, { raw: string; headers: Array<{ header: ObjectValue; version: string }> }>,
): Array<{ header: ObjectValue; version?: string }> | null {
  if (Array.isArray(root.fullConversationHeadersOnly) && root.fullConversationHeadersOnly.length > 0) {
    return (root.fullConversationHeadersOnly as ObjectValue[]).map((header) => ({ header }));
  }
  const headerLog = object(root.headerLog);
  const chunkCount = typeof headerLog?.chunkCount === 'number' && Number.isInteger(headerLog.chunkCount)
    ? headerLog.chunkCount
    : 0;
  if (chunkCount > 0) {
    const merged: Array<{ header: ObjectValue; version?: string }> = [];
    for (let index = 0; index < chunkCount; index += 1) {
      const key = `composerConvHeaders:${threadId}:${String(index).padStart(6, '0')}`;
      const raw = (get.get(key) as { value?: unknown } | undefined)?.value;
      if (typeof raw !== 'string') continue;
      const cached = chunkCache?.get(key);
      if (cached && cached.raw === raw) {
        for (const item of cached.headers) merged.push(item);
        continue;
      }
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (Array.isArray(parsed)) {
          const parsedEntries: Array<{ header: ObjectValue; version: string }> = [];
          for (const item of parsed) {
            if (item && typeof item === 'object' && !Array.isArray(item)) {
              const entry = { header: item as ObjectValue, version: digest(item) };
              parsedEntries.push(entry);
              merged.push(entry);
            }
          }
          chunkCache?.set(key, { raw, headers: parsedEntries });
        }
      } catch {
        // Ignore a partial chunk write; next poll will re-read once committed.
      }
    }
    return merged;
  }
  return Array.isArray(root.fullConversationHeadersOnly)
    ? (root.fullConversationHeadersOnly as ObjectValue[]).map((header) => ({ header }))
    : null;
}

function isSyntheticSystemNotificationBubble(id: string, text: string): boolean {
  if (id.startsWith('coordinator-turn-notification-') || id.startsWith('background-task-completion-')) {
    return true;
  }
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('<system_notification')
    || /^<timestamp>[^<]+<\/timestamp>\s*<system_notification/u.test(trimmed)) {
    return true;
  }
  // Ignore metadata-only system wrapper bubbles (no user prompt text).
  const stripped = trimmed
    .replace(/<(?:timestamp|system_reminder|system_notification|user_info|attached_files)\b[^>]*>[\s\S]*?<\/(?:timestamp|system_reminder|system_notification|user_info|attached_files)>/gu, '')
    .trim();
  return stripped.length === 0;
}

function extractSendMessageToolText(tool: ObjectValue): string | null {
  const toolCall = object(tool.toolCall);
  const inner = object(toolCall?.tool);
  const isSendMessage = tool.name === 'SendMessage' || inner?.case === 'sendMessageToolCall';
  if (!isSendMessage) return null;
  const args = object(object(inner?.value)?.args);
  const message = object(args?.message);
  const rawArgs = object(tool.rawArgs);
  const parts: string[] = [];
  const mainText = typeof object(message?.value)?.content === 'string'
    ? String(object(message?.value)?.content).trim()
    : typeof object(rawArgs?.text)?.content === 'string'
      ? String(object(rawArgs?.text)?.content).trim()
      : '';
  if (mainText) parts.push(mainText);
  const questions = Array.isArray(args?.questions)
    ? args.questions
    : Array.isArray(rawArgs?.questions)
      ? rawArgs.questions
      : [];
  for (const item of questions) {
    const q = object(item);
    const prompt = typeof q?.prompt === 'string' ? q.prompt.trim() : '';
    if (prompt) parts.push(prompt);
  }
  return parts.length > 0 ? parts.join('\n\n') : null;
}

function applyDesktopHeaders(
  threadId: string,
  state: ConversationState,
  headers: Array<{ header: ObjectValue; version?: string }>,
  resolveBody: (header: ObjectValue, index: number, id: string, version: string, stable: boolean) => ObjectValue | null,
  resolveLiveStatus: (contentVersion: string) => string | undefined,
  options: { skipSyntheticSystemNotifications?: boolean } = {},
): CursorDesktopSnapshot {
  const next: BridgeMirrorRecord[] = [];
  let turnId: string | null = headers.length > 0 && headers[0]?.header.type === 2
    ? (state.lastTurnId ?? null)
    : null;
  let pendingSyntheticTurn: { id: string; timestamp: string } | null = null;
  let turnTextParts: string[] = [];
  let turnHasSendMessage = false;
  let lastTimestamp = '';
  const push = (record: Omit<BridgeMirrorRecord, 'signature'>, identity: string) => {
    next.push({ ...record, signature: `cursor-desktop:${threadId}:${identity}:${digest(record)}` });
  };
  const finish = (timestamp: string, aborted = false) => {
    if (!turnId) return;
    // One terminal per turn, even if late persisted output changes its time.
    next.push({ type: aborted ? 'task_aborted' : 'task_complete', content: '', timestamp, turnId,
      signature: `${turnId}:end` });
  };
  const liveIds = new Set<string>();
  for (let index = 0; index < headers.length; index += 1) {
    const entry = headers[index]!;
    const header = entry.header;
    if (typeof header.bubbleId !== 'string') continue;
    const id = header.bubbleId;
    liveIds.add(id);
    const version = entry.version ?? digest(header);
    const cachedBubble = state.bubbles.get(id);
    const stable = index < headers.length - 80
      && (Boolean(header.completedAtMs) || (Boolean(cachedBubble) && !isInProgressToolBubble(cachedBubble?.body)));
    const body = resolveBody(header, index, id, version, stable);
    if (!body) continue;
    state.bubbles.set(id, { version, body });
    const timestamp = typeof body.createdAt === 'string' ? body.createdAt
      : typeof header.createdAt === 'string' ? header.createdAt : lastTimestamp;
    const completedAt = typeof body.completedAtMs === 'number'
      ? new Date(body.completedAtMs).toISOString() : timestamp;
    if (body.type === 1) {
      const text = typeof body.text === 'string' ? body.text : '';
      if (options.skipSyntheticSystemNotifications && isSyntheticSystemNotificationBubble(id, text)) {
        if (id.startsWith('background-task-completion-') || id.startsWith('coordinator-turn-notification-')) {
          pendingSyntheticTurn = { id, timestamp };
        }
        lastTimestamp = [lastTimestamp, completedAt, timestamp].sort().at(-1) || '';
        continue;
      }
      if (!text.trim() && !(hasAttachedMedia(body.images) || hasAttachedMedia(body.attachedCodeChunks))) continue;
      pendingSyntheticTurn = null;
      finish(lastTimestamp || timestamp);
      turnId = `cursor-desktop:${threadId}:turn:${id}`;
      state.lastTurnId = turnId;
      turnTextParts = [];
      turnHasSendMessage = false;
      push({ type: 'task_started', content: '', timestamp, turnId }, `${id}:start`);
      push({ type: 'message', role: 'user', content: text, timestamp, turnId }, `${id}:user`);
    } else {
      const tool = object(body.toolFormerData);
      const sendMessageText = tool ? extractSendMessageToolText(tool) : null;
      // Coordinator background wakeups only address the user via SendMessage;
      // plain body.text in those turns is internal coordinator logging.
      if (
        pendingSyntheticTurn
        && sendMessageText
        && (!turnId || id.startsWith(`${pendingSyntheticTurn.id}/`))
      ) {
        finish(lastTimestamp || pendingSyntheticTurn.timestamp);
        turnId = `cursor-desktop:${threadId}:turn:${pendingSyntheticTurn.id}`;
        state.lastTurnId = turnId;
        turnTextParts = [];
        turnHasSendMessage = false;
        push({ type: 'task_started', content: '', timestamp: pendingSyntheticTurn.timestamp, turnId }, `${pendingSyntheticTurn.id}:start`);
        pendingSyntheticTurn = null;
      } else if (pendingSyntheticTurn && id.startsWith(`${pendingSyntheticTurn.id}/`)) {
        lastTimestamp = [lastTimestamp, completedAt, timestamp].sort().at(-1) || '';
        continue;
      }
      if (turnId) {
        const cachedRecords = state.rendered.get(id);
        if (cachedRecords?.body === body && cachedRecords.turnId === turnId && tool && !sendMessageText) {
          next.push(...cachedRecords.records);
          lastTimestamp = [lastTimestamp, completedAt, timestamp].sort().at(-1) || '';
          continue;
        }
        const recordStart = next.length;
        if (tool && sendMessageText) {
          if (!turnHasSendMessage) {
            turnTextParts = [];
            turnHasSendMessage = true;
          }
          turnTextParts.push(sendMessageText);
          push({ type: 'message', role: 'assistant', content: turnTextParts.join('\n\n'), timestamp: completedAt || timestamp, turnId,
            replacementKey: `${turnId}:text` }, `${id}:send-message`);
        } else if (tool) {
          const toolId = `cursor-desktop:${threadId}:${id}`;
          const toolName = TOOL_NAMES[tool.name] || tool.name || 'tool';
          const input = toolInput(tool);
          push({ type: 'tool_started', content: '', timestamp, turnId, toolId, toolName, toolInput: input }, `${id}:tool`);
          if (['completed', 'error', 'failed', 'cancelled', 'canceled', 'rejected'].includes(tool.status)) {
            push({ type: 'tool_finished', timestamp: completedAt, turnId, toolId, toolName,
              showToolOutput: true,
              ...cursorDesktopToolResult(tool) }, `${id}:result`);
          }
        } else {
          const thinking = object(body.thinking)?.text;
          if (typeof thinking === 'string' && thinking.trim()) {
            push({ type: 'reasoning', reasoningKind: 'summary', content: thinking, timestamp, turnId }, `${id}:thinking`);
          }
          // When a Project coordinator speaks via SendMessage, trailing plain
          // body.text is internal coordinator monologue and must not leak.
          if (!turnHasSendMessage && !pendingSyntheticTurn && typeof body.text === 'string' && body.text.trim() && body.text.trim() !== '<|eos|>') {
            turnTextParts.push(body.text);
            push({ type: 'message', role: 'assistant', content: turnTextParts.join('\n\n'), timestamp, turnId,
              replacementKey: `${turnId}:text` }, `${id}:text`);
          }
        }
        state.rendered.set(id, { body, turnId, records: next.slice(recordStart) });
      }
    }
    lastTimestamp = [lastTimestamp, completedAt, timestamp].sort().at(-1) || '';
  }
  state.contentVersion = digest(next.map((record) => record.signature));
  const liveStatus = resolveLiveStatus(state.contentVersion);
  if (liveStatus === 'completed' || liveStatus === 'error') {
    finish(lastTimestamp, liveStatus === 'error');
    turnId = null;
  } else if (turnId && state.signatures.has(`${turnId}:end`)) {
    turnId = null;
  }
  for (const id of state.bubbles.keys()) if (!liveIds.has(id)) {
    state.bubbles.delete(id);
    state.rendered.delete(id);
  }
  for (const record of next) {
    if (state.signatures.has(record.signature)) continue;
    // Historical revisions after a confirmed terminal must not reopen the
    // same IM stream. New user bubbles get their own distinct turn ID.
    if (record.turnId && state.signatures.has(`${record.turnId}:end`)) continue;
    state.signatures.add(record.signature);
    state.records.push(record);
  }
  state.nextTurnId = turnId;
  return { records: state.records, nextTurnId: turnId };
}

export class CursorDesktopBridgeSessionSource {
  private readonly state: ConversationState = { bubbles: new Map(), rendered: new Map(), signatures: new Set(), records: [] };
  private readonly pinnedUserCreatedAt = new Map<string, string>();

  constructor(readonly threadId: string) {}

  applySnapshot(snapshot: unknown, terminalStatus?: 'completed' | 'error'): CursorDesktopSnapshot {
    const parsed = object(snapshot);
    const messages = Array.isArray(parsed?.messages) ? parsed.messages : [];
    const headers: ObjectValue[] = [];
    const bodies = new Map<string, ObjectValue>();
    for (const item of messages) {
      const entry = object(item);
      if (!entry) continue;
      const header = object(entry.header) || {};
      const bubbleId = typeof header.bubbleId === 'string'
        ? header.bubbleId
        : typeof entry.id === 'string' ? entry.id : undefined;
      if (!bubbleId) continue;
      const body = object(entry.body);
      const bubbleType = typeof body?.type === 'number' ? body.type : typeof header.type === 'number' ? header.type : undefined;
      if (bubbleType === 1) {
        const rawCreatedAt = typeof body?.createdAt === 'string'
          ? body.createdAt
          : typeof header.createdAt === 'string' ? header.createdAt : '';
        if (!this.pinnedUserCreatedAt.has(bubbleId)) {
          this.pinnedUserCreatedAt.set(bubbleId, rawCreatedAt);
        }
        const pinnedCreatedAt = this.pinnedUserCreatedAt.get(bubbleId) ?? rawCreatedAt;
        headers.push({ ...header, bubbleId, createdAt: pinnedCreatedAt });
        if (body) bodies.set(bubbleId, { ...body, createdAt: pinnedCreatedAt });
      } else {
        headers.push({ ...header, bubbleId });
        if (body) bodies.set(bubbleId, body);
      }
    }
    return applyDesktopHeaders(
      this.threadId,
      this.state,
      headers.map((header) => ({ header })),
      (_header, _index, id) => bodies.get(id) || null,
      () => terminalStatus,
      { skipSyntheticSystemNotifications: true },
    );
  }

  getContentVersion(): string | undefined {
    return this.state.contentVersion;
  }

  finish(aborted = false): CursorDesktopSnapshot {
    const turnId = this.state.nextTurnId;
    if (turnId && !this.state.signatures.has(`${turnId}:end`)) {
      const lastTimestamp = this.state.records.at(-1)?.timestamp || new Date().toISOString();
      const record: BridgeMirrorRecord = {
        type: aborted ? 'task_aborted' : 'task_complete',
        content: '',
        timestamp: lastTimestamp,
        turnId,
        signature: `${turnId}:end`,
      };
      this.state.signatures.add(record.signature);
      this.state.records.push(record);
      this.state.nextTurnId = null;
    }
    return { records: this.state.records, nextTurnId: this.state.nextTurnId ?? null };
  }
}

/** Read Cursor's persisted conversation, without requiring an app patch.
 * A revision ledger keeps late tool completions after the previously observed
 * cursor even when Cursor updates a bubble earlier in the conversation.
 */
export class CursorDesktopSessionSource {
  private conversations = new Map<string, ConversationState>();
  private lifecycle = new Map<string, { status?: string; contentVersion?: string; probedAt: number; confirmed: boolean }>();

  constructor(readonly filePath: string, private readonly options: {
    readStatus?: (threadId: string) => Promise<string | undefined>;
    pollIntervalMs?: number;
  } = {}) {}

  /** Persisted composer.status can belong to an earlier generation. Only a
   * fresh Desktop observation may end the current turn; failures leave it open.
   * Bind the observation to the thread revision BEFORE the request, so a new
   * prompt/tool written during or after that request invalidates its terminal.
   */
  async refresh(threadId: string): Promise<boolean> {
    const previous = this.lifecycle.get(threadId);
    if (previous && Date.now() - previous.probedAt < (this.options.pollIntervalMs ?? 1000)) return false;
    this.read(threadId);
    const contentVersion = this.conversations.get(threadId)?.contentVersion;
    let status: string | undefined;
    try {
      status = this.options.readStatus
        ? await this.options.readStatus(threadId)
        : (await listCursorDesktopThreads()).find((thread) => thread.id === threadId)?.status;
    } catch { /* Unavailable live state must never fall back to stale root.status. */ }
    // Let Cursor persist the final bubbles before closing the card. A terminal
    // must survive two probes with unchanged thread content, not just one UI
    // event. Other threads writing the shared SQLite store must not delay it.
    const confirmed = previous?.status === status && previous?.contentVersion === contentVersion;
    this.lifecycle.set(threadId, { status, contentVersion, probedAt: Date.now(), confirmed });
    return previous?.status !== status || previous?.contentVersion !== contentVersion || previous?.confirmed !== confirmed;
  }

  read(threadId: string): CursorDesktopSnapshot | null {
    let db: DatabaseSync | undefined;
    try {
      const diskVersion = JSON.stringify(statCursorDesktopStore(this.filePath));
      const observation = this.lifecycle.get(threadId);
      const observationVersion = `${observation?.status}:${observation?.confirmed}:${observation?.contentVersion}`;
      const storeVersion = `${diskVersion}:${observationVersion}`;
      const previous = this.conversations.get(threadId);
      if (previous?.storeVersion === storeVersion) return { records: previous.records, nextTurnId: previous.nextTurnId ?? null };
      db = new DatabaseSync(this.filePath, { readOnly: true });
      db.exec('BEGIN');
      const get = db.prepare('SELECT value FROM cursorDiskKV WHERE key = ?');
      const rawRoot = (get.get(`composerData:${threadId}`) as { value?: unknown } | undefined)?.value;
      if (typeof rawRoot !== 'string' && (!rawRoot || typeof rawRoot !== 'object')) return null;
      const rootDigest = typeof rawRoot === 'string'
        ? crypto.createHash('sha256').update(rawRoot).digest('hex').slice(0, 20)
        : digest(rawRoot);
      const root = object(rawRoot);
      if (!root) return null;
      let state = this.conversations.get(threadId);
      if (!state) {
        if (this.conversations.size >= 16) this.conversations.delete(this.conversations.keys().next().value!);
        state = { bubbles: new Map(), rendered: new Map(), chunks: new Map(), signatures: new Set(), records: [] };
        this.conversations.set(threadId, state);
      }
      if (!state.chunks) state.chunks = new Map();
      const headers = readComposerHeaders(root, threadId, get, state.chunks);
      if (!headers) return null;
      const bubbleFields = `json_object(
        'type', json_extract(value, '$.type'), 'text', json_extract(value, '$.text'),
        'createdAt', json_extract(value, '$.createdAt'), 'completedAtMs', json_extract(value, '$.completedAtMs'),
        'toolFormerData', json_extract(value, '$.toolFormerData'), 'thinking', json_extract(value, '$.thinking'),
        'images', json_extract(value, '$.images'), 'attachedCodeChunks', json_extract(value, '$.attachedCodeChunks')
      )`;
      const getBubble = db.prepare(`SELECT ${bubbleFields} AS value FROM cursorDiskKV WHERE key = ?`);
      let prefetchedBubbles: Map<string, ObjectValue> | undefined;
      if (state.bubbles.size === 0 && headers.length > 80) {
        const prefix = `bubbleId:${threadId}:`;
        const rows = db.prepare(
          `SELECT key, ${bubbleFields} AS value FROM cursorDiskKV WHERE key >= ? AND key < ?`,
        ).all(prefix, `bubbleId:${threadId};`) as Array<{ key?: unknown; value?: unknown }>;
        prefetchedBubbles = new Map();
        for (const row of rows) {
          if (typeof row.key !== 'string' || !row.key.startsWith(prefix)) continue;
          const parsed = object(row.value);
          if (parsed) prefetchedBubbles.set(row.key.slice(prefix.length), parsed);
        }
      }
      state.lastUpdatedAtMs = typeof root.lastUpdatedAt === 'number' && Number.isFinite(root.lastUpdatedAt)
        ? root.lastUpdatedAt
        : undefined;
      state.rootStatus = typeof root.status === 'string' ? root.status : undefined;
      const snapshot = applyDesktopHeaders(
        threadId,
        state,
        headers,
        (_header, _index, id, version, stable) => {
          const cached = state!.bubbles.get(id);
          if (cached?.version === version && stable) return cached.body;
          if (prefetchedBubbles?.has(id)) return prefetchedBubbles.get(id)!;
          return object((getBubble.get(`bubbleId:${threadId}:${id}`) as { value?: unknown } | undefined)?.value)
            || object(root.conversationMap?.[id]);
        },
        (contentVersion) => observation?.confirmed && observation.contentVersion === contentVersion ? observation.status : undefined,
      );
      state.rootDigest = rootDigest;
      state.observationVersion = observationVersion;
      state.storeVersion = storeVersion;
      return snapshot;
    } finally {
      db?.close();
    }
  }
}
