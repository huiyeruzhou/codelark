import MarkdownIt from 'markdown-it';

import { createConfigService } from '../../configuration/service.js';
import type { ConfigPatch } from '../../configuration/schema.js';
import {
  SessionDisplayQuery,
  buildBridgeSessionDisplaySummary,
  buildCodexThreadDisplaySummary,
  findVisibleBridgeSessionByCodexThread,
  getBridgeSessionCodexThreadId,
  getBridgeSessionDisplayTitle,
  type SessionDisplayListPayload,
  type SessionDisplaySummary,
} from '../../bridge/session/display/session-display-query.js';
import { stripLegacySessionPrefix } from '../../bridge/session/display/session-title.js';
import type { ChannelChat } from '../../domain/channel.js';
import type { BridgeSession, BridgeSessionUpdate, RuntimeAgent } from '../../domain/session.js';
import type { ConfigPath } from '../../configuration/fields.js';
import {
  resolveSessionTranscriptFile,
  type SessionTranscriptHistoryEntry,
} from '../../bridge/session/transcript-source.js';
import {
  getSessionAcpAgentId,
  getSessionActiveRuntime,
  getSessionCodexTitle,
  getSessionCursorNativeProvider,
  getSessionSystemPrompt,
  getSessionWorkingDirectory,
  mergeSessionRuntimeUpdates,
  setSessionSystemPromptUpdate,
  setSessionCursorProviderUpdate,
} from '../../domain/session-runtime.js';
import { resolveCursorRuntimeConfig } from '../../bridge/session/support.js';
import { resolveCursorTransport } from '../../bridge/session/cursor-transport.js';
import { sessionLooksRunning } from '../../bridge/command/session-args.js';
import type { JsonFileStore } from '../../storage/json-store.js';
import {
  createUiSessionRegistry,
  createUiSessionRuntimeSource,
  defaultUiSessionCodexSource,
  defaultUiSessionClaudeSource,
  defaultUiSessionKimiSource,
  defaultUiSessionCursorSource,
  defaultUiSessionZcodeSource,
  defaultUiSessionDoubaoSource,
  defaultUiSessionAgySource,
  type UiSessionCodexSource,
  type UiSessionClaudeSource,
  type UiSessionKimiSource,
  type UiSessionCursorSource,
  type UiSessionZcodeSource,
  type UiSessionDoubaoSource,
  type UiSessionAgySource,
  type UiSessionRuntimeSource,
} from './session-source.js';

export type UiSessionSummary = SessionDisplaySummary;
export type UiSessionListPayload = SessionDisplayListPayload;

export interface UiSessionIdentity {
  bridgeSessionId?: string;
  codexThreadId?: string;
  claudeSessionId?: string;
  claudeCwd?: string;
  kimiSessionId?: string;
  kimiCwd?: string;
  cursorSessionId?: string;
  cursorCwd?: string;
  zcodeSessionId?: string;
  zcodeCwd?: string;
  doubaoSessionId?: string;
  doubaoCwd?: string;
  agySessionId?: string;
  agyCwd?: string;
}

export interface UiSessionHistoryMessage {
  role: string;
  kind: string;
  content: string;
  renderedContent: string;
  timestamp: string;
  rawJsonl: string;
}

const markdownRenderer = new MarkdownIt({
  html: false,
  linkify: true,
  breaks: true,
});

function renderHistoryMarkdown(content: string): string {
  return markdownRenderer.render(content || '');
}

function uiHistoryMessage(
  role: string,
  kind: string,
  content: string,
  timestamp: string,
  rawJsonl?: string,
): UiSessionHistoryMessage {
  const raw = typeof rawJsonl === 'string' && rawJsonl.length > 0
    ? rawJsonl
    : JSON.stringify({ role, kind, content, timestamp });
  return {
    role,
    kind,
    content,
    renderedContent: renderHistoryMarkdown(content),
    timestamp,
    rawJsonl: raw,
  };
}

function uiRuntimeHistoryMessages(runtimeSource: UiSessionRuntimeSource, runtime: RuntimeAgent, threadId: string, cwd?: string): UiSessionHistoryMessage[] {
  const entries = runtimeSource.readJsonlHistory(runtime, threadId, cwd);
  return entries.map((entry) => uiHistoryMessage(entry.role, entry.kind, entry.content, entry.timestamp, entry.rawJsonl));
}

function uiTranscriptHistoryMessages(entries: SessionTranscriptHistoryEntry[]): UiSessionHistoryMessage[] {
  return entries.map((entry) => uiHistoryMessage(entry.role, entry.kind, entry.content, entry.timestamp, entry.rawJsonl));
}

function filterUiMessagesForRuntime(
  messages: UiSessionHistoryMessage[],
  runtime: RuntimeAgent | undefined,
): UiSessionHistoryMessage[] {
  if (runtime !== 'claude' && runtime !== 'kimi' && runtime !== 'cursor' && runtime !== 'zcode' && runtime !== 'doubao') return messages;
  return messages.filter((message) => message.role !== 'user');
}

function getBridgeSessionTitle(session: BridgeSession): string {
  return getBridgeSessionDisplayTitle(session);
}

function getStoredCodexThreadId(session: BridgeSession): string {
  return getBridgeSessionCodexThreadId(session);
}

function bridgeSessionToSummary(session: BridgeSession): UiSessionSummary {
  return buildBridgeSessionDisplaySummary(session);
}

function getSessionConfigTomlOverride<T>(session: BridgeSession, path: ConfigPath): T | undefined {
  try {
    const resolved = createConfigService({ migrate: false }).resolve(path, {
      kind: 'session',
      sessionId: session.id,
    });
    return resolved.source === 'session' ? resolved.value as T : undefined;
  } catch {
    return undefined;
  }
}

function setOrUnsetSessionConfig(
  sessionId: string,
  path: ConfigPath,
  value: unknown,
  patchForValue: (value: never) => ConfigPatch,
): void {
  const service = createConfigService({ migrate: false });
  if (value === undefined || value === '') {
    service.unset({ kind: 'session', sessionId }, path);
    return;
  }
  service.set({ kind: 'session', sessionId }, patchForValue(value as never));
}

function assertSupportedCodexProviderPayload(payload: Record<string, unknown>): void {
  if (Object.prototype.hasOwnProperty.call(payload, 'codexProvider')
    && payload.codexProvider !== 'tmux'
    && payload.codexProvider !== '') {
    throw new Error('Codex Provider 只支持 tmux。');
  }
}

function applySessionConfigToml(bridgeSessionId: string, payload: Record<string, unknown>): void {
  const activeRuntime = payload.activeRuntime === 'claude'
    ? 'claude'
    : payload.activeRuntime === 'kimi'
      ? 'kimi'
      : payload.activeRuntime === 'cursor'
        ? 'cursor'
        : payload.activeRuntime === 'zcode'
          ? 'zcode'
          : payload.activeRuntime === 'doubao'
            ? 'doubao'
            : payload.activeRuntime === 'agy'
              ? 'agy'
              : payload.activeRuntime === 'acp'
                ? 'acp'
          : 'codex';
  if (typeof payload.workingDirectory === 'string') {
    const workspace = payload.workingDirectory.trim() || process.cwd();
    createConfigService({ migrate: false }).set(
      { kind: 'session', sessionId: bridgeSessionId },
      { session: { workspace } },
    );
  }

  if (activeRuntime === 'claude') {
    if (typeof payload.claudeModel === 'string') {
      setOrUnsetSessionConfig(
        bridgeSessionId,
        'runtime.claude.model',
        payload.claudeModel.trim(),
        (model) => ({ runtime: { claude: { model } } }),
      );
    }
    if (
      payload.claudeReasoningEffort === 'low'
      || payload.claudeReasoningEffort === 'medium'
      || payload.claudeReasoningEffort === 'high'
      || payload.claudeReasoningEffort === 'xhigh'
      || payload.claudeReasoningEffort === 'max'
      || payload.claudeReasoningEffort === ''
    ) {
      setOrUnsetSessionConfig(
        bridgeSessionId,
        'runtime.claude.reasoningEffort',
        payload.claudeReasoningEffort,
        (reasoningEffort) => ({ runtime: { claude: { reasoningEffort } } }),
      );
    }
    return;
  }

  if (activeRuntime === 'kimi') {
    if (typeof payload.kimiModel === 'string') {
      setOrUnsetSessionConfig(
        bridgeSessionId,
        'runtime.kimi.model',
        payload.kimiModel.trim(),
        (model) => ({ runtime: { kimi: { model } } }),
      );
    }
    if (payload.kimiProvider === 'tmux' || payload.kimiProvider === '') {
      setOrUnsetSessionConfig(
        bridgeSessionId,
        'runtime.kimi.provider',
        payload.kimiProvider,
        (provider) => ({ runtime: { kimi: { provider } } }),
      );
    }
    if (
      payload.kimiThinkingMode === 'default'
      || payload.kimiThinkingMode === 'on'
      || payload.kimiThinkingMode === 'off'
      || payload.kimiThinkingMode === ''
    ) {
      setOrUnsetSessionConfig(
        bridgeSessionId,
        'runtime.kimi.thinkingMode',
        payload.kimiThinkingMode,
        (thinkingMode) => ({ runtime: { kimi: { thinkingMode } } }),
      );
    }
    return;
  }

  if (activeRuntime === 'cursor') {
    if (typeof payload.cursorModel === 'string') {
      setOrUnsetSessionConfig(
        bridgeSessionId,
        'runtime.cursor.model',
        payload.cursorModel.trim(),
        (model) => ({ runtime: { cursor: { model } } }),
      );
    }
    if (payload.cursorProvider === 'acp' || payload.cursorProvider === '') {
      setOrUnsetSessionConfig(
        bridgeSessionId,
        'runtime.cursor.provider',
        payload.cursorProvider,
        (provider) => ({ runtime: { cursor: { provider } } }),
      );
    }
    if (
      payload.cursorReasoningEffort === 'low'
      || payload.cursorReasoningEffort === 'medium'
      || payload.cursorReasoningEffort === 'high'
      || payload.cursorReasoningEffort === 'xhigh'
      || payload.cursorReasoningEffort === 'max'
      || payload.cursorReasoningEffort === ''
    ) {
      setOrUnsetSessionConfig(
        bridgeSessionId,
        'runtime.cursor.reasoningEffort',
        payload.cursorReasoningEffort,
        (reasoningEffort) => ({ runtime: { cursor: { reasoningEffort } } }),
      );
    }
    if (typeof payload.cursorForce === 'boolean' || payload.cursorForce === '') {
      setOrUnsetSessionConfig(bridgeSessionId, 'runtime.cursor.force', payload.cursorForce, (force) => ({
        runtime: { cursor: { force } },
      }));
    }
    return;
  }

  if (activeRuntime === 'zcode') {
    if (typeof payload.zcodeModel === 'string') {
      setOrUnsetSessionConfig(
        bridgeSessionId,
        'runtime.zcode.model',
        payload.zcodeModel.trim(),
        (model) => ({ runtime: { zcode: { model } } }),
      );
    }
    if (payload.zcodeProvider === 'tmux' || payload.zcodeProvider === '') {
      setOrUnsetSessionConfig(
        bridgeSessionId,
        'runtime.zcode.provider',
        payload.zcodeProvider,
        (provider) => ({ runtime: { zcode: { provider } } }),
      );
    }
    if (
      payload.zcodeMode === 'build'
      || payload.zcodeMode === 'edit'
      || payload.zcodeMode === 'plan'
      || payload.zcodeMode === 'yolo'
      || payload.zcodeMode === ''
    ) {
      setOrUnsetSessionConfig(
        bridgeSessionId,
        'runtime.zcode.mode',
        payload.zcodeMode,
        (mode) => ({ runtime: { zcode: { mode } } }),
      );
    }
    return;
  }

  if (activeRuntime === 'doubao') {
    if (typeof payload.doubaoModel === 'string') {
      setOrUnsetSessionConfig(
        bridgeSessionId,
        'runtime.doubao.model',
        payload.doubaoModel.trim(),
        (model) => ({ runtime: { doubao: { model } } }),
      );
    }
    if (payload.doubaoProvider === 'acp' || payload.doubaoProvider === '') {
      setOrUnsetSessionConfig(
        bridgeSessionId,
        'runtime.doubao.provider',
        payload.doubaoProvider,
        (provider) => ({ runtime: { doubao: { provider } } }),
      );
    }
    if (
      payload.doubaoMode === 'normal'
      || payload.doubaoMode === 'plan'
      || payload.doubaoMode === 'yolo'
      || payload.doubaoMode === ''
    ) {
      setOrUnsetSessionConfig(
        bridgeSessionId,
        'runtime.doubao.mode',
        payload.doubaoMode,
        (mode) => ({ runtime: { doubao: { mode } } }),
      );
    }
    if (
      payload.doubaoReasoningEffort === 'none'
      || payload.doubaoReasoningEffort === 'minimal'
      || payload.doubaoReasoningEffort === 'low'
      || payload.doubaoReasoningEffort === 'medium'
      || payload.doubaoReasoningEffort === 'high'
      || payload.doubaoReasoningEffort === 'xhigh'
      || payload.doubaoReasoningEffort === 'max'
      || payload.doubaoReasoningEffort === ''
    ) {
      setOrUnsetSessionConfig(
        bridgeSessionId,
        'runtime.doubao.reasoningEffort',
        payload.doubaoReasoningEffort,
        (reasoningEffort) => ({ runtime: { doubao: { reasoningEffort } } }),
      );
    }
    return;
  }

  if (activeRuntime === 'agy') {
    if (typeof payload.agyModel === 'string') {
      setOrUnsetSessionConfig(
        bridgeSessionId,
        'runtime.agy.model',
        payload.agyModel.trim(),
        (model) => ({ runtime: { agy: { model } } }),
      );
    }
    if (payload.agyProvider === 'acp' || payload.agyProvider === '') {
      setOrUnsetSessionConfig(
        bridgeSessionId,
        'runtime.agy.provider',
        payload.agyProvider,
        (provider) => ({ runtime: { agy: { provider } } }),
      );
    }
    if (
      payload.agyMode === 'normal'
      || payload.agyMode === 'accept-edits'
      || payload.agyMode === 'auto'
      || payload.agyMode === 'plan'
      || payload.agyMode === 'yolo'
      || payload.agyMode === ''
    ) {
      setOrUnsetSessionConfig(
        bridgeSessionId,
        'runtime.agy.mode',
        payload.agyMode,
        (mode) => ({ runtime: { agy: { mode } } }),
      );
    }
    if (
      payload.agyReasoningEffort === 'none'
      || payload.agyReasoningEffort === 'low'
      || payload.agyReasoningEffort === 'medium'
      || payload.agyReasoningEffort === 'high'
      || payload.agyReasoningEffort === 'xhigh'
      || payload.agyReasoningEffort === 'max'
      || payload.agyReasoningEffort === ''
    ) {
      setOrUnsetSessionConfig(
        bridgeSessionId,
        'runtime.agy.reasoningEffort',
        payload.agyReasoningEffort,
        (reasoningEffort) => ({ runtime: { agy: { reasoningEffort } } }),
      );
    }
    return;
  }

  if (activeRuntime === 'acp') {
    if (typeof payload.acpAgentId === 'string') {
      setOrUnsetSessionConfig(
        bridgeSessionId,
        'runtime.acp.agentId',
        payload.acpAgentId.trim(),
        (agentId) => ({ runtime: { acp: { agentId } } }),
      );
    }
    if (typeof payload.acpModel === 'string') {
      setOrUnsetSessionConfig(
        bridgeSessionId,
        'runtime.acp.model',
        payload.acpModel.trim(),
        (model) => ({ runtime: { acp: { model } } }),
      );
    }
    if (payload.acpProvider === 'acp' || payload.acpProvider === '') {
      setOrUnsetSessionConfig(
        bridgeSessionId,
        'runtime.acp.provider',
        payload.acpProvider,
        (provider) => ({ runtime: { acp: { provider } } }),
      );
    }
    if (typeof payload.acpMode === 'string') {
      setOrUnsetSessionConfig(
        bridgeSessionId,
        'runtime.acp.mode',
        payload.acpMode.trim(),
        (mode) => ({ runtime: { acp: { mode } } }),
      );
    }
    if (typeof payload.acpReasoningEffort === 'string') {
      setOrUnsetSessionConfig(
        bridgeSessionId,
        'runtime.acp.reasoningEffort',
        payload.acpReasoningEffort.trim(),
        (reasoningEffort) => ({ runtime: { acp: { reasoningEffort } } }),
      );
    }
    return;
  }

  if (typeof payload.model === 'string') {
    setOrUnsetSessionConfig(
      bridgeSessionId,
      'runtime.codex.model',
      payload.model.trim(),
      (model) => ({ runtime: { codex: { model } } }),
    );
  }
  if (payload.preferredMode === 'yolo' || payload.preferredMode === 'normal' || payload.preferredMode === 'code') {
    setOrUnsetSessionConfig(
      bridgeSessionId,
      'runtime.codex.yoloMode',
      payload.preferredMode === 'yolo' ? 'on' : 'off',
      (yoloMode) => ({ runtime: { codex: { yoloMode } } }),
    );
  }
  if (payload.codexProvider === 'tmux' || payload.codexProvider === '') {
    setOrUnsetSessionConfig(
      bridgeSessionId,
      'runtime.codex.provider',
      payload.codexProvider,
      (provider) => ({ runtime: { codex: { provider } } }),
    );
  }
  if (
    payload.reasoningEffort === 'minimal'
    || payload.reasoningEffort === 'low'
    || payload.reasoningEffort === 'medium'
    || payload.reasoningEffort === 'high'
    || payload.reasoningEffort === 'xhigh'
    || payload.reasoningEffort === 'max'
    || payload.reasoningEffort === 'ultra'
    || payload.reasoningEffort === ''
  ) {
    setOrUnsetSessionConfig(
      bridgeSessionId,
      'runtime.codex.reasoningEffort',
      payload.reasoningEffort,
      (reasoningEffort) => ({ runtime: { codex: { reasoningEffort } } }),
    );
  }
  if (
    payload.codexSandboxMode === 'read-only'
    || payload.codexSandboxMode === 'workspace-write'
    || payload.codexSandboxMode === 'danger-full-access'
    || payload.codexSandboxMode === ''
  ) {
    setOrUnsetSessionConfig(
      bridgeSessionId,
      'runtime.codex.sandboxMode',
      payload.codexSandboxMode,
      (sandboxMode) => ({ runtime: { codex: { sandboxMode } } }),
    );
  }
  if (payload.codexNetworkAccess === true || payload.codexNetworkAccess === false || payload.codexNetworkAccess === '') {
    setOrUnsetSessionConfig(bridgeSessionId, 'runtime.codex.networkAccess', payload.codexNetworkAccess, (networkAccess) => ({
      runtime: { codex: { networkAccess } },
    }));
  }
}

function runtimeSessionToSummary(runtimeSource: UiSessionRuntimeSource, store: JsonFileStore, runtime: RuntimeAgent, threadId: string, cwd?: string): UiSessionSummary | null {
  const session = runtimeSource.getThread(runtime, threadId, cwd);
  if (!session) return null;
  return new SessionDisplayQuery(store).localRuntimeSession(session);
}

function codexSessionToSummary(runtimeSource: UiSessionRuntimeSource, store: JsonFileStore, threadId: string): UiSessionSummary | null {
  const session = runtimeSource.getThread('codex', threadId);
  if (!session) return null;
  const linked = findVisibleBridgeSessionByCodexThread(store, threadId);
  return buildCodexThreadDisplaySummary({
    threadId: session.threadId,
    filePath: session.filePath,
    cwd: session.cwd,
    originator: session.originator,
    source: session.source,
    cliVersion: session.cliVersion,
    firstSeenAt: session.firstSeenAt,
    lastEventAt: session.lastEventAt,
    title: session.title,
    activeEstimate: session.activeEstimate,
  }, linked);
}

function bindingForSessionHistory(store: JsonFileStore, session: BridgeSession): ChannelChat {
  return store.listChannelChats().find((binding) => binding.bridgeSessionId === session.id) || {
    id: `ui-session-${session.id}`,
    channelType: 'ui',
    chatId: session.id,
    bridgeSessionId: session.id,
    createdAt: session.created_at || '',
    updatedAt: session.updated_at || session.created_at || '',
  };
}

function sanitizeSessionConfig(payload: Record<string, unknown>): BridgeSessionUpdate {
  const updates: BridgeSessionUpdate = {};
  const runtimeUpdates: BridgeSessionUpdate[] = [];
  const activeRuntime = payload.activeRuntime === 'claude'
    ? 'claude'
    : payload.activeRuntime === 'kimi'
      ? 'kimi'
      : payload.activeRuntime === 'cursor'
        ? 'cursor'
        : payload.activeRuntime === 'zcode'
          ? 'zcode'
          : payload.activeRuntime === 'doubao'
            ? 'doubao'
            : payload.activeRuntime === 'agy'
              ? 'agy'
              : payload.activeRuntime === 'acp'
                ? 'acp'
        : 'codex';
  if (typeof payload.name === 'string') {
    updates.name = payload.name.trim() || undefined;
  }
  runtimeUpdates.push({ runtime: { activeRuntime } });
  if (typeof payload.systemPrompt === 'string') {
    runtimeUpdates.push(setSessionSystemPromptUpdate(payload.systemPrompt.trim() || undefined));
  }
  return mergeSessionRuntimeUpdates(updates, ...runtimeUpdates);
}

function sessionConfigPayload(session: BridgeSession) {
  const activeRuntime = getSessionActiveRuntime(session) || 'codex';
  const codexYoloMode = getSessionConfigTomlOverride<'off' | 'on' | 'yolo'>(session, 'runtime.codex.yoloMode');
  return {
    id: session.id,
    bridgeSessionId: session.id,
    activeRuntime,
    name: session.name ? stripLegacySessionPrefix(session.name) : '',
    codexTitle: getSessionCodexTitle(session) || '',
    title: getBridgeSessionTitle(session),
    workingDirectory: getSessionWorkingDirectory(session) || '',
    model: getSessionConfigTomlOverride<string>(session, 'runtime.codex.model') || '',
    preferredMode: (codexYoloMode === 'on' || codexYoloMode === 'yolo') ? 'yolo' : 'normal',
    codexProvider: getSessionConfigTomlOverride<string>(session, 'runtime.codex.provider') ? 'tmux' : '',
    systemPrompt: getSessionSystemPrompt(session) || '',
    reasoningEffort: getSessionConfigTomlOverride<string>(session, 'runtime.codex.reasoningEffort') || '',
    codexSandboxMode: getSessionConfigTomlOverride<string>(session, 'runtime.codex.sandboxMode') || '',
    codexNetworkAccess: getSessionConfigTomlOverride<boolean>(session, 'runtime.codex.networkAccess'),
    claudeModel: getSessionConfigTomlOverride<string>(session, 'runtime.claude.model') || '',
    claudeReasoningEffort: getSessionConfigTomlOverride<string>(session, 'runtime.claude.reasoningEffort') || '',
    kimiModel: getSessionConfigTomlOverride<string>(session, 'runtime.kimi.model') || '',
    kimiProvider: getSessionConfigTomlOverride<string>(session, 'runtime.kimi.provider') || '',
    kimiThinkingMode: getSessionConfigTomlOverride<string>(session, 'runtime.kimi.thinkingMode') || '',
    cursorModel: getSessionConfigTomlOverride<string>(session, 'runtime.cursor.model') || '',
    cursorProvider: getSessionConfigTomlOverride<string>(session, 'runtime.cursor.provider') ? 'acp' : '',
    cursorReasoningEffort: getSessionConfigTomlOverride<string>(session, 'runtime.cursor.reasoningEffort') || '',
    cursorForce: getSessionConfigTomlOverride<boolean>(session, 'runtime.cursor.force'),
    zcodeModel: getSessionConfigTomlOverride<string>(session, 'runtime.zcode.model') || '',
    zcodeProvider: getSessionConfigTomlOverride<string>(session, 'runtime.zcode.provider') || '',
    zcodeMode: getSessionConfigTomlOverride<string>(session, 'runtime.zcode.mode') || '',
    doubaoModel: getSessionConfigTomlOverride<string>(session, 'runtime.doubao.model') || '',
    doubaoProvider: getSessionConfigTomlOverride<string>(session, 'runtime.doubao.provider') || '',
    doubaoMode: getSessionConfigTomlOverride<string>(session, 'runtime.doubao.mode') || '',
    doubaoReasoningEffort: getSessionConfigTomlOverride<string>(session, 'runtime.doubao.reasoningEffort') || '',
    agyModel: getSessionConfigTomlOverride<string>(session, 'runtime.agy.model') || '',
    agyProvider: getSessionConfigTomlOverride<string>(session, 'runtime.agy.provider') || '',
    agyMode: getSessionConfigTomlOverride<string>(session, 'runtime.agy.mode') || '',
    agyReasoningEffort: getSessionConfigTomlOverride<string>(session, 'runtime.agy.reasoningEffort') || '',
    acpAgentId: getSessionConfigTomlOverride<string>(session, 'runtime.acp.agentId') || getSessionAcpAgentId(session) || '',
    acpModel: getSessionConfigTomlOverride<string>(session, 'runtime.acp.model') || '',
    acpProvider: getSessionConfigTomlOverride<string>(session, 'runtime.acp.provider') || '',
    acpMode: getSessionConfigTomlOverride<string>(session, 'runtime.acp.mode') || '',
    acpReasoningEffort: getSessionConfigTomlOverride<string>(session, 'runtime.acp.reasoningEffort') || '',
  };
}

export class UiSessionApplication {
  constructor(
    private readonly store: JsonFileStore,
    private readonly codexSource: UiSessionCodexSource = defaultUiSessionCodexSource,
    private readonly claudeSource: UiSessionClaudeSource = defaultUiSessionClaudeSource,
    private readonly kimiSource: UiSessionKimiSource = defaultUiSessionKimiSource,
    private readonly cursorSource: UiSessionCursorSource = defaultUiSessionCursorSource,
    private readonly zcodeSource: UiSessionZcodeSource = defaultUiSessionZcodeSource,
    private readonly doubaoSource: UiSessionDoubaoSource = defaultUiSessionDoubaoSource,
    private readonly agySource: UiSessionAgySource = defaultUiSessionAgySource,
  ) {}

  private createRuntimeSource(): UiSessionRuntimeSource {
    return createUiSessionRuntimeSource(this.codexSource, this.claudeSource, this.kimiSource, this.cursorSource, this.zcodeSource, this.doubaoSource, this.agySource);
  }

  private createSessionRegistry() {
    return createUiSessionRegistry(this.store, this.codexSource, this.claudeSource, this.kimiSource, this.cursorSource, this.zcodeSource, this.doubaoSource, this.agySource);
  }

  listSessions(limit?: number): UiSessionListPayload {
    const runtimeSource = this.createRuntimeSource();
    return new SessionDisplayQuery(this.store).listRuntimeSessions(runtimeSource.listSessions(), {
      root: runtimeSource.getSessionsRoot(),
      limit,
    });
  }

  getHistory(identity: UiSessionIdentity): {
    session: UiSessionSummary;
    source: string;
    messages: UiSessionHistoryMessage[];
  } {
    if (identity.bridgeSessionId) {
      const session = this.store.getSession(identity.bridgeSessionId);
      if (!session || session.hidden === true || session.session_type === 'draft') {
        throw new Error('指定的 Bridge 会话不存在。');
      }

      const codexThreadId = getStoredCodexThreadId(session);
      if (codexThreadId) {
        const runtimeSource = this.createRuntimeSource();
        const codexSummary = codexSessionToSummary(runtimeSource, this.store, codexThreadId);
        return {
          session: codexSummary || bridgeSessionToSummary(session),
          source: 'codex',
          messages: uiRuntimeHistoryMessages(runtimeSource, 'codex', codexThreadId),
        };
      }

      const transcript = resolveSessionTranscriptFile(session, bindingForSessionHistory(this.store, session));
      if (transcript) {
        return {
          session: bridgeSessionToSummary(session),
          source: transcript.transcript.runtime,
          messages: uiTranscriptHistoryMessages(transcript.source.readHistory(transcript.transcript)),
        };
      }

      const { messages } = this.store.getMessages(session.id);
      const activeRuntime = getSessionActiveRuntime(session);
      return {
        session: bridgeSessionToSummary(session),
        source: 'bridge',
        messages: filterUiMessagesForRuntime(
          messages.map((message) => uiHistoryMessage(message.role, 'bridge:message', message.content, message.timestamp || '')),
          activeRuntime,
        ),
      };
    }

    if (identity.codexThreadId) {
      const runtimeSource = this.createRuntimeSource();
      const summary = codexSessionToSummary(runtimeSource, this.store, identity.codexThreadId);
      if (!summary) {
        throw new Error('指定的 Codex 会话不存在。');
      }

      return {
        session: summary,
        source: 'codex',
        messages: uiRuntimeHistoryMessages(runtimeSource, 'codex', identity.codexThreadId),
      };
    }

    if (identity.claudeSessionId && identity.claudeCwd) {
      const runtimeSource = this.createRuntimeSource();
      const summary = runtimeSessionToSummary(runtimeSource, this.store, 'claude', identity.claudeSessionId, identity.claudeCwd);
      if (!summary) {
        throw new Error('指定的 Claude Code 会话不存在。');
      }

      return {
        session: summary,
        source: 'claude',
        messages: uiRuntimeHistoryMessages(runtimeSource, 'claude', identity.claudeSessionId, identity.claudeCwd),
      };
    }

    if (identity.kimiSessionId && identity.kimiCwd) {
      const runtimeSource = this.createRuntimeSource();
      const summary = runtimeSessionToSummary(runtimeSource, this.store, 'kimi', identity.kimiSessionId, identity.kimiCwd);
      if (!summary) {
        throw new Error('指定的 Kimi Code 会话不存在。');
      }

      return {
        session: summary,
        source: 'kimi',
        messages: uiRuntimeHistoryMessages(runtimeSource, 'kimi', identity.kimiSessionId, identity.kimiCwd),
      };
    }

    if (identity.cursorSessionId && identity.cursorCwd) {
      const runtimeSource = this.createRuntimeSource();
      const summary = runtimeSessionToSummary(runtimeSource, this.store, 'cursor', identity.cursorSessionId, identity.cursorCwd);
      if (!summary) throw new Error('指定的 Cursor Agent 会话不存在。');
      return {
        session: summary,
        source: 'cursor',
        messages: uiRuntimeHistoryMessages(runtimeSource, 'cursor', identity.cursorSessionId, identity.cursorCwd),
      };
    }

    if (identity.zcodeSessionId && identity.zcodeCwd) {
      const runtimeSource = this.createRuntimeSource();
      const summary = runtimeSessionToSummary(runtimeSource, this.store, 'zcode', identity.zcodeSessionId, identity.zcodeCwd);
      if (!summary) throw new Error('指定的 ZCode 会话不存在。');
      return {
        session: summary,
        source: 'zcode',
        messages: uiRuntimeHistoryMessages(runtimeSource, 'zcode', identity.zcodeSessionId, identity.zcodeCwd),
      };
    }

    if (identity.doubaoSessionId && identity.doubaoCwd) {
      const runtimeSource = this.createRuntimeSource();
      const summary = runtimeSessionToSummary(runtimeSource, this.store, 'doubao', identity.doubaoSessionId, identity.doubaoCwd);
      if (!summary) throw new Error('指定的 Doubao 会话不存在。');
      return {
        session: summary,
        source: 'doubao',
        messages: uiRuntimeHistoryMessages(runtimeSource, 'doubao', identity.doubaoSessionId, identity.doubaoCwd),
      };
    }

    if (identity.agySessionId && identity.agyCwd) {
      const runtimeSource = this.createRuntimeSource();
      const summary = runtimeSessionToSummary(runtimeSource, this.store, 'agy', identity.agySessionId, identity.agyCwd);
      if (!summary) throw new Error('指定的 Antigravity 会话不存在。');
      return {
        session: summary,
        source: 'agy',
        messages: uiRuntimeHistoryMessages(runtimeSource, 'agy', identity.agySessionId, identity.agyCwd),
      };
    }

    throw new Error('不支持的会话目标。');
  }

  getConfig(bridgeSessionId: string) {
    const session = this.createSessionRegistry().getVisibleBridgeSession(bridgeSessionId);
    return sessionConfigPayload(session);
  }

  importCodexThread(codexThreadId: string) {
    const session = this.createSessionRegistry().materializeCodexThread(codexThreadId);
    return {
      bridgeSessionId: session.id,
      session: bridgeSessionToSummary(session),
      config: sessionConfigPayload(session),
    };
  }

  importClaudeThread(claudeSessionId: string, cwd: string) {
    const session = this.createSessionRegistry().materializeClaudeThread(claudeSessionId, cwd);
    return {
      bridgeSessionId: session.id,
      session: bridgeSessionToSummary(session),
      config: sessionConfigPayload(session),
    };
  }

  importKimiThread(kimiSessionId: string, cwd: string) {
    const session = this.createSessionRegistry().materializeKimiThread(kimiSessionId, cwd);
    return {
      bridgeSessionId: session.id,
      session: bridgeSessionToSummary(session),
      config: sessionConfigPayload(session),
    };
  }

  importCursorThread(cursorSessionId: string, cwd: string) {
    const session = this.createSessionRegistry().materializeCursorThread(cursorSessionId, cwd);
    return {
      bridgeSessionId: session.id,
      session: bridgeSessionToSummary(session),
      config: sessionConfigPayload(session),
    };
  }

  importZcodeThread(zcodeSessionId: string, cwd: string) {
    const session = this.createSessionRegistry().materializeZcodeThread(zcodeSessionId, cwd);
    return {
      bridgeSessionId: session.id,
      session: bridgeSessionToSummary(session),
      config: sessionConfigPayload(session),
    };
  }

  importDoubaoThread(doubaoSessionId: string, cwd: string) {
    const session = this.createSessionRegistry().materializeDoubaoThread(doubaoSessionId, cwd);
    return {
      bridgeSessionId: session.id,
      session: bridgeSessionToSummary(session),
      config: sessionConfigPayload(session),
    };
  }

  importAgyThread(agySessionId: string, cwd: string) {
    const session = this.createSessionRegistry().materializeAgyThread(agySessionId, cwd);
    return {
      bridgeSessionId: session.id,
      session: bridgeSessionToSummary(session),
      config: sessionConfigPayload(session),
    };
  }

  renameSession(identity: UiSessionIdentity, name: string | undefined) {
    const registry = this.createSessionRegistry();
    const updated = identity.bridgeSessionId
      ? registry.renameBridgeSession(identity.bridgeSessionId, name)
      : identity.codexThreadId
        ? registry.renameCodexThread(identity.codexThreadId, name)
        : identity.claudeSessionId && identity.claudeCwd
          ? registry.renameClaudeThread(identity.claudeSessionId, identity.claudeCwd, name)
          : identity.kimiSessionId && identity.kimiCwd
            ? registry.renameKimiThread(identity.kimiSessionId, identity.kimiCwd, name)
            : identity.cursorSessionId && identity.cursorCwd
              ? registry.renameCursorThread(identity.cursorSessionId, identity.cursorCwd, name)
              : identity.doubaoSessionId && identity.doubaoCwd
                ? registry.renameDoubaoThread(identity.doubaoSessionId, identity.doubaoCwd, name)
                : identity.agySessionId && identity.agyCwd
                  ? registry.renameAgyThread(identity.agySessionId, identity.agyCwd, name)
              : registry.renameZcodeThread(identity.zcodeSessionId!, identity.zcodeCwd!, name);
    return sessionConfigPayload(updated);
  }

  updateConfig(bridgeSessionId: string, payload: Record<string, unknown>) {
    assertSupportedCodexProviderPayload(payload);
    if (Object.prototype.hasOwnProperty.call(payload, 'cursorProvider')
      && payload.cursorProvider !== 'acp'
      && payload.cursorProvider !== '') {
      throw new Error('Cursor Provider 只支持 acp。');
    }
    const registry = this.createSessionRegistry();
    const before = registry.getVisibleBridgeSession(bridgeSessionId);
    const cursorProvider = payload.cursorProvider === 'acp'
      ? 'acp' as const
      : payload.cursorProvider === '' && resolveCursorTransport(before) !== 'desktop'
        ? 'acp' as const
        : undefined;
    const beforeCursorProvider = resolveCursorRuntimeConfig(before).provider;
    if (getSessionActiveRuntime(before) === 'cursor' && cursorProvider
      && (cursorProvider !== beforeCursorProvider || cursorProvider !== getSessionCursorNativeProvider(before, beforeCursorProvider))
      && sessionLooksRunning(before)) {
      throw new Error('当前 Cursor 会话仍在运行或排队，请先停止后再切换 Provider。');
    }
    const updates = sanitizeSessionConfig(payload);
    registry.updateBridgeSessionConfig(bridgeSessionId, updates);
    applySessionConfigToml(bridgeSessionId, payload);
    const saved = this.store.getSession(bridgeSessionId)!;
    if (getSessionActiveRuntime(saved) === 'cursor' && cursorProvider) {
      this.store.updateSession(bridgeSessionId, setSessionCursorProviderUpdate(saved, cursorProvider));
    }
    return sessionConfigPayload(this.store.getSession(bridgeSessionId)!);
  }

  deleteSession(identity: UiSessionIdentity): { deleted: UiSessionSummary; deletedBridgeSessionIds: string[] } {
    if (identity.bridgeSessionId) {
      const registry = this.createSessionRegistry();
      const session = registry.getVisibleBridgeSession(identity.bridgeSessionId);
      const summary = bridgeSessionToSummary(session);
      registry.deleteBridgeSession(session.id);
      return { deleted: summary, deletedBridgeSessionIds: [session.id] };
    }

    if (identity.codexThreadId) {
      const runtimeSource = this.createRuntimeSource();
      const summary = codexSessionToSummary(runtimeSource, this.store, identity.codexThreadId);
      if (!summary) {
        throw new Error('指定的 Codex 会话不存在。');
      }

      const result = this.createSessionRegistry().archiveCodexThread(identity.codexThreadId);
      return { deleted: summary, deletedBridgeSessionIds: result.deletedBridgeSessionIds };
    }

    if (identity.claudeSessionId && identity.claudeCwd) {
      const runtimeSource = this.createRuntimeSource();
      const summary = runtimeSessionToSummary(runtimeSource, this.store, 'claude', identity.claudeSessionId, identity.claudeCwd);
      if (!summary) {
        throw new Error('指定的 Claude Code 会话不存在。');
      }

      const result = this.createSessionRegistry().archiveClaudeThread(identity.claudeSessionId, identity.claudeCwd);
      return { deleted: summary, deletedBridgeSessionIds: result.deletedBridgeSessionIds };
    }

    if (identity.kimiSessionId && identity.kimiCwd) {
      const runtimeSource = this.createRuntimeSource();
      const summary = runtimeSessionToSummary(runtimeSource, this.store, 'kimi', identity.kimiSessionId, identity.kimiCwd);
      if (!summary) {
        throw new Error('指定的 Kimi Code 会话不存在。');
      }

      const result = this.createSessionRegistry().archiveKimiThread(identity.kimiSessionId, identity.kimiCwd);
      return { deleted: summary, deletedBridgeSessionIds: result.deletedBridgeSessionIds };
    }

    if (identity.cursorSessionId && identity.cursorCwd) {
      const runtimeSource = this.createRuntimeSource();
      const summary = runtimeSessionToSummary(runtimeSource, this.store, 'cursor', identity.cursorSessionId, identity.cursorCwd);
      if (!summary) throw new Error('指定的 Cursor Agent 会话不存在。');
      const result = this.createSessionRegistry().archiveCursorThread(identity.cursorSessionId, identity.cursorCwd);
      return { deleted: summary, deletedBridgeSessionIds: result.deletedBridgeSessionIds };
    }


    if (identity.zcodeSessionId && identity.zcodeCwd) {
      const runtimeSource = this.createRuntimeSource();
      const summary = runtimeSessionToSummary(runtimeSource, this.store, 'zcode', identity.zcodeSessionId, identity.zcodeCwd);
      if (!summary) throw new Error('指定的 ZCode 会话不存在。');
      const result = this.createSessionRegistry().archiveZcodeThread(identity.zcodeSessionId, identity.zcodeCwd);
      return { deleted: summary, deletedBridgeSessionIds: result.deletedBridgeSessionIds };
    }

    if (identity.doubaoSessionId && identity.doubaoCwd) {
      const runtimeSource = this.createRuntimeSource();
      const summary = runtimeSessionToSummary(runtimeSource, this.store, 'doubao', identity.doubaoSessionId, identity.doubaoCwd);
      if (!summary) throw new Error('指定的 Doubao 会话不存在。');
      const result = this.createSessionRegistry().archiveDoubaoThread(identity.doubaoSessionId, identity.doubaoCwd);
      return { deleted: summary, deletedBridgeSessionIds: result.deletedBridgeSessionIds };
    }

    if (identity.agySessionId && identity.agyCwd) {
      const runtimeSource = this.createRuntimeSource();
      const summary = runtimeSessionToSummary(runtimeSource, this.store, 'agy', identity.agySessionId, identity.agyCwd);
      if (!summary) throw new Error('指定的 Antigravity 会话不存在。');
      const result = this.createSessionRegistry().archiveAgyThread(identity.agySessionId, identity.agyCwd);
      return { deleted: summary, deletedBridgeSessionIds: result.deletedBridgeSessionIds };
    }

    throw new Error('不支持的会话目标。');
  }
}
