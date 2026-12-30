/**
 * SDK Conversation Engine — processes inbound IM messages through the configured LLM provider.
 *
 * Takes a ChannelChat + inbound message, calls the LLM provider,
 * consumes the SSE stream server-side, saves messages to DB,
 * and returns the response text for delivery.
 */

import type {
  ChannelChat,
  OutboundAttachment,
  OutboundManualInput,
  OutboundPlatformMessage,
  OutboundQuestion,
  StreamingHistoryItem,
  TaskProgressInfo,
} from '../../../domain/index.js';
import type {
  BridgeSession,
  BridgeStore,
  FileAttachment,
} from '../../../domain/index.js';
import type {
  BridgeApiProvider,
  BridgeMirrorRecord,
  LLMProvider,
  MessageContentBlock,
  SSEEvent,
  StreamChatParams,
  TokenUsage,
  RuntimeTurnOutcome,
} from '../../../runtime/contracts.js';
import { readInputReceipt } from '../../../shared/accepted-input.js';
import crypto from 'crypto';
import {
  collectFinalResponseArtifacts,
  dedupeOutboundAttachments,
} from '../response-assembler.js';
import {
  buildConversationPromptText,
  prepareMessageAttachments,
} from '../../../runtime/local-attachments.js';
import {
  appendStreamPreviewChunk,
  buildInlineToolBlock,
  buildReasoningPreviewNote,
} from './sdk-stream-preview.js';
import {
  parseContextUsageInfo,
  type ContextUsageInfo,
} from '../../../shared/progress/context-usage.js';
import { resolveAcpRuntimeConfig, resolveAgyRuntimeConfig, resolveClaudeRuntimeConfig, resolveCodexInvocationModel, resolveCursorInvocationModel, resolveCursorRuntimeConfig, resolveDoubaoRuntimeConfig, resolveKimiRuntimeConfig, resolveSessionRuntimeConfig, resolveZcodeRuntimeConfig } from '../../session/support.js';
import { migrateLegacyCursorCliSessionToAcp } from '../../../runtime/cursor/acp-session-policy.js';
import {
  getSessionActiveRuntime,
  getSessionAcpAgentId,
  getSessionAcpSessionId,
  getSessionAgySessionId,
  getSessionClaudeSessionId,
  getSessionCodexThreadId,
  getSessionKimiSessionId,
  getSessionCursorSessionId,
  getSessionCursorSessionIdForProvider,
  getSessionZcodeSessionId,
  getSessionDoubaoSessionId,
  getSessionSystemPrompt,
  getSessionWorkingDirectory,
  setSessionClaudeSessionIdUpdate,
  setSessionClaudeIdentityUpdate,
  setSessionKimiIdentityUpdate,
  setSessionCursorIdentityUpdate,
  setSessionZcodeIdentityUpdate,
  setSessionDoubaoIdentityUpdate,
  setSessionAgyIdentityUpdate,
  setSessionAcpIdentityUpdate,
} from '../../../domain/session-runtime.js';
import type { RuntimeAgent } from '../../../domain/session.js';

export interface PermissionRequestInfo {
  permissionRequestId: string;
  toolName: string;
  toolInput: Record<string, unknown>;
  suggestions?: unknown[];
}

/**
 * Callback invoked immediately when a permission_request SSE event arrives.
 * This breaks the deadlock: the stream blocks until the permission is resolved,
 * so we must forward the request to the IM *during* stream consumption,
 * not after it returns.
 */
export type OnPermissionRequest = (perm: PermissionRequestInfo) => Promise<void>;

/**
 * Callback invoked on each `text` SSE event with the full accumulated text so far.
 * Must return synchronously — the bridge-manager handles throttling and fire-and-forget.
 */
export type OnPartialText = (fullText: string) => void;

/**
 * Callback invoked when tool_use or tool_result SSE events arrive.
 * Used by bridge-manager to forward tool progress to adapters for real-time display.
 */
export type OnToolEvent = (
  toolId: string,
  toolName: string,
  status: 'running' | 'complete' | 'error',
  detail?: {
    input?: unknown;
    output?: string;
    isError?: boolean;
    showOutput?: boolean;
  },
) => void;
export type OnTaskEvent = (tasks: TaskProgressInfo[]) => void;
export type OnStatusNote = (note: string | null, activityAtMs?: number) => void;
export type OnThinkingNote = (note: string) => void;
export type OnHistoryItem = (item: Extract<StreamingHistoryItem, { type: 'markdown' }>) => void;
export type OnContextUsage = (contextUsage: ContextUsageInfo) => void;
export type OnRuntimeIdentity = (identity: {
  runtime: RuntimeAgent;
  sessionId: string;
  cwd?: string;
  transcriptPath?: string;
  model?: string;
}) => void | Promise<void>;

export interface ConversationResult {
  responseText: string;
  outboundAttachments: OutboundAttachment[];
  outboundQuestions?: OutboundQuestion[];
  outboundPlatformMessages?: OutboundPlatformMessage[];
  outboundManualInputs?: OutboundManualInput[];
  tokenUsage: TokenUsage | null;
  hasError: boolean;
  outcome?: RuntimeTurnOutcome;
  /** True when the observer detached from a persistent ACP turn for shutdown or connection recovery. */
  detached?: boolean;
  suppressEmptyCloudReplay?: boolean;
  /** Durable turn ID on persistent `acp-host` when this turn ran on or re-attached to `acp-host`. */
  hostedTurnId?: string;
  errorMessage: string;
  /** Permission request events that were forwarded during streaming */
  permissionRequests: PermissionRequestInfo[];
  /** Codex thread id captured from status/result events, for session resume */
  codexThreadId: string | null;
}

export type ConsumeSdkSseEvents = (
  stream: ReadableStream<string>,
  onEvent: (event: SSEEvent) => Promise<void>,
) => Promise<void>;

export interface SdkConversationRuntime {
  store: BridgeStore;
  llm: LLMProvider;
  consumeSseEvents: ConsumeSdkSseEvents;
  normalizeSandboxMode(value: unknown): NonNullable<StreamChatParams['sandboxMode']>;
  normalizeReasoningEffort(value: unknown): NonNullable<StreamChatParams['modelReasoningEffort']>;
}

/**
 * Process an inbound message: send to the LLM provider, consume the response stream,
 * save to DB, and return the result.
 */
export async function processMessage(
  binding: ChannelChat,
  text: string,
  onPermissionRequest?: OnPermissionRequest,
  abortSignal?: AbortSignal,
  files?: FileAttachment[],
  onPartialText?: OnPartialText,
  onToolEvent?: OnToolEvent,
  onTaskEvent?: OnTaskEvent,
  onStatusNote?: OnStatusNote,
  onPromptPrepared?: (promptText: string) => void,
  options?: {
    isCurrentTask?: () => boolean;
    expandToolCalls?: boolean;
    streamPreview?: {
      includeToolSnippets?: boolean;
    };
    onThinkingNote?: OnThinkingNote;
    onHistoryItem?: OnHistoryItem;
    onHistoryReplayComplete?: () => void;
    /** Full accumulated answer text only; excludes thinking, status, and tool previews. */
    onAnswerText?: OnPartialText;
    onContextUsage?: OnContextUsage;
    onRuntimeIdentity?: OnRuntimeIdentity;
    onGoalStatus?: (record: BridgeMirrorRecord & { threadId: string }) => void;
    onNativeTurn?: (threadId: string, turnId: string, completed: boolean) => Promise<void>;
    onInputAccepted?: () => void;
    acpTurnContext?: StreamChatParams['acpTurnContext'];
    reattachAcpTurnId?: string;
    onHostedAcpTurn?: (turnId: string) => void;
  },
  runtime?: SdkConversationRuntime,
): Promise<ConversationResult> {
  if (!runtime) {
    throw new Error('SDK conversation runtime port is not configured');
  }
  const { store, llm } = runtime;
  const sessionId = binding.bridgeSessionId;

  // Acquire session lock
  const lockId = crypto.randomBytes(8).toString('hex');
  const lockAcquired = store.acquireSessionLock(sessionId, lockId, `bridge-${binding.channelType}`, 600);
  if (!lockAcquired) {
    return {
      responseText: '',
      outboundAttachments: [],
      outboundQuestions: [],
      outboundPlatformMessages: [],
      outboundManualInputs: [],
      tokenUsage: null,
      hasError: true,
      errorMessage: 'Session is busy processing another request',
      permissionRequests: [],
      codexThreadId: null,
    };
  }

  store.setSessionRuntimeStatus(sessionId, 'running');
  const isCurrentTask = () => !abortSignal?.aborted && options?.isCurrentTask?.() !== false;
  // 这是 Bridge 内存里的请求锁，不是 Codex 的会话文件锁。取消后允许新任务接管，
  // 旧流的终态与状态回调必须同时失效，不能再覆盖新任务。
  const releaseAbortedLock = () => {
    store.releaseSessionLock(sessionId, lockId);
    if (options?.isCurrentTask?.() !== false) store.setSessionRuntimeStatus(sessionId, 'idle');
  };
  abortSignal?.addEventListener('abort', releaseAbortedLock, { once: true });
  if (abortSignal?.aborted) releaseAbortedLock();

  // Lock renewal interval
  const renewalInterval = setInterval(() => {
    try { store.renewSessionLock(sessionId, lockId, 600); } catch { /* best effort */ }
  }, 60_000);

  try {
    // Resolve session early — needed for workingDirectory and provider resolution
    let session = store.getSession(sessionId);
    const workDir = getSessionWorkingDirectory(session) || '';
    const activeRuntime = getSessionActiveRuntime(session) || 'codex';
    const runtimeConfig = resolveSessionRuntimeConfig(binding, session);
    const claudeRuntimeConfig = activeRuntime === 'claude' ? resolveClaudeRuntimeConfig(session, binding) : null;
    const kimiRuntimeConfig = activeRuntime === 'kimi' ? resolveKimiRuntimeConfig(session, binding) : null;
    const cursorRuntimeConfig = activeRuntime === 'cursor' ? resolveCursorRuntimeConfig(session, binding) : null;
    const zcodeRuntimeConfig = activeRuntime === 'zcode' ? resolveZcodeRuntimeConfig(session, binding) : null;
    const doubaoRuntimeConfig = activeRuntime === 'doubao' ? resolveDoubaoRuntimeConfig(session, binding) : null;
    const agyRuntimeConfig = activeRuntime === 'agy' ? resolveAgyRuntimeConfig(session, binding) : null;
    const acpRuntimeConfig = activeRuntime === 'acp' ? resolveAcpRuntimeConfig(session, binding) : null;

    if (cursorRuntimeConfig && cursorRuntimeConfig.transport !== 'desktop' && getSessionCursorSessionId(session)
      && !getSessionCursorSessionIdForProvider(session, cursorRuntimeConfig.provider)) {
      const legacySessionId = getSessionCursorSessionId(session)!;
      const legacyCwd = session?.runtime?.cursor?.cwd?.trim() || workDir || process.cwd();
      const migration = cursorRuntimeConfig.provider === 'acp'
        ? migrateLegacyCursorCliSessionToAcp(legacySessionId, legacyCwd)
        : { migrated: false };
      if (migration.migrated) {
        store.updateSession(sessionId, setSessionCursorIdentityUpdate(legacySessionId, legacyCwd, 'acp', 'cli'));
        session = store.getSession(sessionId) || session;
      } else {
        throw new Error(`当前 Cursor 历史属于旧版 CLI/tmux 会话，未能找到本地 CLI 历史库自动迁移到 ACP；请先用 /p ${cursorRuntimeConfig.provider} 切换到新 ACP 会话，尚未提交本条输入。`);
      }
    }
    const { savedContent, llmFiles, persistedFileMeta } = prepareMessageAttachments({ text, files, workDir });
    if (!options?.reattachAcpTurnId) {
      store.addMessage(sessionId, 'user', readInputReceipt(savedContent).text);
    }

    const promptText = buildConversationPromptText(text, persistedFileMeta);
    onPromptPrepared?.(promptText);
    // Resolve provider
    let resolvedProvider: BridgeApiProvider | undefined;
    const providerId = session?.provider_id || '';
    if (providerId && providerId !== 'env') {
      resolvedProvider = store.getProvider(providerId);
    }
    if (!resolvedProvider) {
      const defaultId = store.getDefaultProviderId();
      if (defaultId) resolvedProvider = store.getProvider(defaultId);
    }

    const codexThreadId = getSessionCodexThreadId(session);
    const claudeSessionId = getSessionClaudeSessionId(session);
    const kimiSessionId = getSessionKimiSessionId(session);
    const cursorSessionId = cursorRuntimeConfig
      ? (cursorRuntimeConfig.transport === 'desktop'
        ? getSessionCursorSessionId(session)
        : getSessionCursorSessionIdForProvider(session, cursorRuntimeConfig.provider))
      : undefined;
    const zcodeSessionId = getSessionZcodeSessionId(session);
    const doubaoSessionId = getSessionDoubaoSessionId(session);
    const agySessionId = getSessionAgySessionId(session);
    const acpAgentId = acpRuntimeConfig?.agentId || getSessionAcpAgentId(session);
    const acpSessionId = getSessionAcpSessionId(session);

    // Effective model
    const effectiveModel = activeRuntime === 'acp'
      ? acpRuntimeConfig?.model
      : activeRuntime === 'agy'
      ? agyRuntimeConfig?.model
      : activeRuntime === 'doubao'
      ? doubaoRuntimeConfig?.model
      : activeRuntime === 'zcode'
      ? zcodeRuntimeConfig?.model
      : activeRuntime === 'cursor'
      ? resolveCursorInvocationModel(binding, session, { resuming: Boolean(cursorSessionId) })
      : activeRuntime === 'kimi'
      ? kimiRuntimeConfig?.model
      : activeRuntime === 'claude'
        ? claudeRuntimeConfig?.model
        : resolveCodexInvocationModel(binding, session, { resuming: Boolean(codexThreadId) });
    const permissionMode = runtimeConfig.mode === 'yolo' ? 'never' : 'acceptEdits';

    // Load conversation history for context
    const { messages: recentMsgs } = store.getMessages(sessionId, { limit: 50 });
    const historyMsgs = (options?.reattachAcpTurnId ? recentMsgs : recentMsgs.slice(0, -1)).map(m => ({
      role: m.role as 'user' | 'assistant',
      content: m.content,
    }));

    const abortController = new AbortController();
    if (abortSignal) {
      if (abortSignal.aborted) {
        abortController.abort(abortSignal.reason);
      } else {
        abortSignal.addEventListener('abort', () => abortController.abort(abortSignal.reason), { once: true });
      }
    }

    const stream = llm.streamChat({
      prompt: promptText,
      sessionId,
      runtime: activeRuntime,
      codexThreadId: codexThreadId,
      claudeSessionId,
      kimiSessionId,
      kimiThinking: kimiRuntimeConfig?.thinking,
      cursorSessionId,
      cursorProvider: cursorRuntimeConfig?.provider,
      cursorTransport: cursorRuntimeConfig?.transport,
      cursorForce: cursorRuntimeConfig?.transport === 'cli' ? cursorRuntimeConfig.force : undefined,
      cursorDelivery: cursorRuntimeConfig?.transport === 'desktop' ? 'auto' : undefined,
      cursorReasoningEffort: cursorRuntimeConfig?.reasoningEffort,
      zcodeSessionId,
      zcodeMode: zcodeRuntimeConfig?.mode,
      doubaoSessionId,
      doubaoProvider: doubaoRuntimeConfig?.provider,
      doubaoMode: doubaoRuntimeConfig?.mode,
      doubaoReasoningEffort: doubaoRuntimeConfig?.reasoningEffort,
      doubaoDeliveredCloudMessages: session?.runtime?.doubao?.deliveredCloudMessages,
      onDoubaoCloudMessageDelivered: (nativeSessionId, messageId, delivery) => {
        const current = store.getSession(sessionId);
        if (current?.runtime?.activeRuntime !== 'doubao' || current.runtime.doubao?.sessionId !== nativeSessionId) return;
        const checkpoint = current.runtime.doubao.deliveredCloudMessages;
        const messages = { ...(checkpoint?.nativeSessionId === nativeSessionId ? checkpoint.messages : {}), [messageId]: delivery };
        const bounded = Object.fromEntries(Object.entries(messages).slice(-4096));
        store.updateSession(sessionId, { runtime: { doubao: { deliveredCloudMessages: { nativeSessionId, messages: bounded } } } }, { touch: false });
      },
      agySessionId,
      agyProvider: agyRuntimeConfig?.provider,
      agyMode: agyRuntimeConfig?.mode,
      agyReasoningEffort: agyRuntimeConfig?.reasoningEffort,
      acpAgentId,
      acpSessionId,
      acpProvider: acpRuntimeConfig?.provider,
      acpMode: acpRuntimeConfig?.mode,
      acpReasoningEffort: acpRuntimeConfig?.reasoningEffort,
      claudeExecutable: claudeRuntimeConfig?.executable,
      claudeProvider: claudeRuntimeConfig?.provider,
      model: effectiveModel,
      forceModel: Boolean(effectiveModel),
      sandboxMode: runtimeConfig.sandboxMode as StreamChatParams['sandboxMode'],
      networkAccessEnabled: runtimeConfig.networkAccessEnabled,
      modelReasoningEffort: runtimeConfig.reasoningEffort as StreamChatParams['modelReasoningEffort'],
      skipGitRepoCheck: runtimeConfig.skipGitRepoCheck,
      systemPrompt: getSessionSystemPrompt(session),
      workingDirectory: workDir || undefined,
      abortController,
      permissionMode,
      claudePermissionMode: claudeRuntimeConfig?.permissionMode,
      claudeReasoningEffort: claudeRuntimeConfig?.reasoningEffort,
      codexMode: runtimeConfig.mode,
      codexProvider: runtimeConfig.codexProvider,
      codexAppServerEndpoint: session?.runtime?.codex?.appServerEndpoint,
      provider: resolvedProvider,
      conversationHistory: historyMsgs,
      files: llmFiles,
      onInputAccepted: () => {
        if (isCurrentTask()) options?.onInputAccepted?.();
      },
      acpTurnContext: options?.acpTurnContext,
      reattachAcpTurnId: options?.reattachAcpTurnId,
      onHostedAcpTurn: options?.onHostedAcpTurn,
      onRuntimeStatusChange: (status: string) => {
        if (!isCurrentTask()) return;
        try { store.setSessionRuntimeStatus(sessionId, status); } catch { /* best effort */ }
      },
    });

    // Consume the stream server-side (replicate collectStreamResponse pattern).
    // Permission requests are forwarded immediately via the callback during streaming
    // because the stream blocks until permission is resolved — we can't wait until after.
    return await consumeStream(
      runtime,
      stream,
      sessionId,
      onPermissionRequest,
      onPartialText,
      onToolEvent,
      onTaskEvent,
      onStatusNote,
      {
        ...options,
        // ACP cancellation is a request, not the terminal event. Its owner must
        // drain the remaining text/tool results until session/prompt settles.
        // A genuinely superseded task still cannot write to the next turn.
        isCurrentTask: (
          (cursorRuntimeConfig?.provider === 'acp' && cursorRuntimeConfig.transport !== 'desktop')
          || doubaoRuntimeConfig?.provider === 'acp'
          || agyRuntimeConfig?.provider === 'acp'
          || acpRuntimeConfig?.provider === 'acp'
        )
          ? () => options?.isCurrentTask?.() !== false
          : isCurrentTask,
      },
      activeRuntime,
      cursorRuntimeConfig?.provider,
      cursorRuntimeConfig?.transport,
    );
  } finally {
    clearInterval(renewalInterval);
    abortSignal?.removeEventListener('abort', releaseAbortedLock);
    store.releaseSessionLock(sessionId, lockId);
    if (isCurrentTask()) store.setSessionRuntimeStatus(sessionId, 'idle');
  }
}

/**
 * Consume an SSE stream and extract response data.
 * Mirrors the collectStreamResponse() logic from chat/route.ts.
 */
async function consumeStream(
  runtime: SdkConversationRuntime,
  stream: ReadableStream<string>,
  sessionId: string,
  onPermissionRequest?: OnPermissionRequest,
  onPartialText?: OnPartialText,
  onToolEvent?: OnToolEvent,
  onTaskEvent?: OnTaskEvent,
  onStatusNote?: OnStatusNote,
  options?: {
    isCurrentTask?: () => boolean;
    expandToolCalls?: boolean;
    streamPreview?: {
      includeToolSnippets?: boolean;
    };
    onThinkingNote?: OnThinkingNote;
    onHistoryItem?: OnHistoryItem;
    onHistoryReplayComplete?: () => void;
    /** Full accumulated answer text only; excludes thinking, status, and tool previews. */
    onAnswerText?: OnPartialText;
    onContextUsage?: OnContextUsage;
    onRuntimeIdentity?: OnRuntimeIdentity;
    onGoalStatus?: (record: BridgeMirrorRecord & { threadId: string }) => void;
    onNativeTurn?: (threadId: string, turnId: string, completed: boolean) => Promise<void>;
  },
  activeRuntime: RuntimeAgent = 'codex',
  cursorProvider: 'tmux' | 'acp' = 'acp',
  cursorTransport?: 'cli' | 'desktop',
): Promise<ConversationResult> {
  const { store } = runtime;
  const contentBlocks: MessageContentBlock[] = [];
  let currentText = '';
  let answerText = '';
  /** Monotonically accumulated text for streaming preview — never resets on tool_use. */
  let previewText = '';
  let separateNextPreviewText = false;
  let tokenUsage: TokenUsage | null = null;
  let hasError = false;
  let outcome: RuntimeTurnOutcome | undefined;
  let detached = false;
  let suppressEmptyCloudReplay = false;
  let hostedTurnId: string | undefined;
  let errorMessage = '';
  const seenToolResultIds = new Set<string>();
  const permissionRequests: PermissionRequestInfo[] = [];
  let capturedCodexThreadId: string | null = null;
  let capturedCursorSessionId = getSessionCursorSessionId(store.getSession(sessionId)) || null;
  let capturedDoubaoSessionId = getSessionDoubaoSessionId(store.getSession(sessionId)) || null;
  let capturedAgySessionId = getSessionAgySessionId(store.getSession(sessionId)) || null;
  let capturedAcpSessionId = getSessionAcpSessionId(store.getSession(sessionId)) || null;
  const capturedAcpAgentId = activeRuntime === 'acp'
    ? getSessionAcpAgentId(store.getSession(sessionId)) || resolveAcpRuntimeConfig(store.getSession(sessionId)).agentId || ''
    : '';
  const outboundAttachments: OutboundAttachment[] = [];
  const outboundQuestions: OutboundQuestion[] = [];
  const outboundPlatformMessages: OutboundPlatformMessage[] = [];
  const outboundManualInputs: OutboundManualInput[] = [];
  const toolPreview = new Map<string, { name: string; input: unknown }>();
  let lastReasoningNote: string | null = null;
  const expandToolCalls = options?.expandToolCalls !== false;
  const includeToolSnippets = expandToolCalls && options?.streamPreview?.includeToolSnippets !== false;
  const onContextUsage = options?.onContextUsage;

  const formatSseErrorPayload = (raw: string): string => {
    const trimmed = (raw || '').trim();
    if (!trimmed) return 'Unknown error';
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (typeof parsed === 'string') return parsed.trim() || 'Unknown error';
      if (!parsed || typeof parsed !== 'object') return trimmed;
      const record = parsed as Record<string, unknown>;
      const name = typeof record.name === 'string' ? record.name.trim() : '';
      const message = typeof record.message === 'string'
        ? record.message.trim()
        : typeof record.error === 'string'
          ? record.error.trim()
          : '';
      const stack = typeof record.stack === 'string' ? record.stack.trim() : '';
      const code = typeof record.code === 'string' ? record.code.trim() : '';
      const pieces = [
        name && message ? `${name}: ${message}` : (name || message),
        code ? `code: ${code}` : '',
        stack,
      ].filter(Boolean);
      return pieces.length > 0 ? pieces.join('\n') : trimmed;
    } catch {
      return trimmed;
    }
  };

  try {
    await runtime.consumeSseEvents(stream, async (event: SSEEvent) => {
      if (options?.isCurrentTask?.() === false) return;
      switch (event.type) {
        case 'text':
          currentText += event.data;
          answerText += event.data;
          if (options?.onAnswerText) {
            try { options.onAnswerText(answerText); } catch { /* non-critical */ }
          }
          if (onPartialText) {
            previewText = appendStreamPreviewChunk(previewText, event.data, separateNextPreviewText);
            separateNextPreviewText = false;
            try { onPartialText(previewText); } catch { /* non-critical */ }
          }
          break;

        case 'text_snapshot':
          currentText = event.data;
          answerText = event.data;
          for (let index = contentBlocks.length - 1; index >= 0; index -= 1) {
            if (contentBlocks[index]?.type === 'text') contentBlocks.splice(index, 1);
          }
          if (options?.onAnswerText) {
            try { options.onAnswerText(answerText); } catch { /* non-critical */ }
          }
          if (onPartialText) {
            previewText = event.data;
            separateNextPreviewText = false;
            try { onPartialText(previewText); } catch { /* non-critical */ }
          }
          break;

        case 'tool_use_update':
        case 'tool_use': {
          if (expandToolCalls && currentText.trim()) {
            contentBlocks.push({ type: 'text', text: currentText });
            currentText = '';
          }
          try {
            const toolData = JSON.parse(event.data);
            if (expandToolCalls && event.type !== 'tool_use_update') {
              contentBlocks.push({
                type: 'tool_use',
                id: toolData.id,
                name: toolData.name,
                input: toolData.input,
              });
            }
            if (event.type === 'tool_use_update') {
              const block = contentBlocks.find(block => block.type === 'tool_use' && block.id === toolData.id);
              if (block?.type === 'tool_use') block.input = toolData.input;
            }
            toolPreview.set(toolData.id, { name: toolData.name, input: toolData.input });
            if (onToolEvent) {
              try {
                onToolEvent(toolData.id, toolData.name, 'running', { input: toolData.input });
              } catch { /* non-critical */ }
            }
            if (onPartialText && includeToolSnippets && event.type !== 'tool_use_update') {
              const snippet = buildInlineToolBlock({ name: toolData.name, status: 'running', input: toolData.input });
              previewText = appendStreamPreviewChunk(previewText, snippet, true);
              separateNextPreviewText = false;
              try { onPartialText(previewText); } catch { /* non-critical */ }
            }
            separateNextPreviewText = true;
          } catch { /* skip */ }
          break;
        }

        case 'tool_result': {
          try {
            const resultData = JSON.parse(event.data);
            // ACP receives file paths first and the actual diff only at completion.
            // Enrich the existing call instead of emitting a second tool_use.
            const priorTool = toolPreview.get(resultData.tool_use_id);
            const completedName = typeof resultData.name === 'string' && resultData.name ? resultData.name : undefined;
            const hasCompletedInput = typeof resultData.input !== 'undefined';
            if (completedName || hasCompletedInput) {
              toolPreview.set(resultData.tool_use_id, {
                name: completedName || priorTool?.name || 'tool',
                input: hasCompletedInput ? resultData.input : priorTool?.input,
              });
              const startBlock = contentBlocks.find(block => block.type === 'tool_use' && block.id === resultData.tool_use_id);
              if (startBlock?.type === 'tool_use') {
                if (completedName) startBlock.name = completedName;
                if (hasCompletedInput) startBlock.input = resultData.input;
              }
            }
            const newBlock = {
              type: 'tool_result' as const,
              tool_use_id: resultData.tool_use_id,
              content: resultData.content,
              is_error: resultData.is_error || false,
            };
            if (expandToolCalls) {
              if (seenToolResultIds.has(resultData.tool_use_id)) {
                const idx = contentBlocks.findIndex(
                  (b) => b.type === 'tool_result' && 'tool_use_id' in b && b.tool_use_id === resultData.tool_use_id
                );
                if (idx >= 0) contentBlocks[idx] = newBlock;
              } else {
                seenToolResultIds.add(resultData.tool_use_id);
                contentBlocks.push(newBlock);
              }
            }
            if (onToolEvent) {
              try {
                onToolEvent(
                  resultData.tool_use_id,
                  completedName || '',
                  resultData.is_error ? 'error' : 'complete',
                  { output: resultData.content, isError: resultData.is_error || false,
                    ...(hasCompletedInput ? { input: resultData.input } : {}),
                    ...(typeof resultData.show_output === 'boolean' ? { showOutput: resultData.show_output } : {}) },
                );
              } catch { /* non-critical */ }
            }
            if (onPartialText && includeToolSnippets) {
              const prior = toolPreview.get(resultData.tool_use_id);
              const snippet = buildInlineToolBlock({
                name: prior?.name || 'tool',
                input: prior?.input,
                output: String(resultData.content || ''),
                isError: Boolean(resultData.is_error),
                status: resultData.is_error ? 'error' : 'complete',
              });
              previewText = appendStreamPreviewChunk(previewText, snippet, true);
              separateNextPreviewText = false;
              try { onPartialText(previewText); } catch { /* non-critical */ }
            }
            separateNextPreviewText = true;
          } catch { /* skip */ }
          break;
        }

        case 'permission_request': {
          try {
            const permData = JSON.parse(event.data);
            const perm: PermissionRequestInfo = {
              permissionRequestId: permData.permissionRequestId,
              toolName: permData.toolName,
              toolInput: permData.toolInput,
              suggestions: permData.suggestions,
            };
            permissionRequests.push(perm);
            if (onPermissionRequest) {
              onPermissionRequest(perm).catch((err) => {
                console.error('[sdk-conversation-engine] Failed to forward permission request:', err);
              });
            }
          } catch { /* skip */ }
          break;
        }

        case 'history_replay_complete': {
          options?.onHistoryReplayComplete?.();
          break;
        }

        case 'status': {
          try {
            const statusData = JSON.parse(event.data);
            if (statusData.session_id) {
              if (activeRuntime === 'acp') {
                capturedAcpSessionId = statusData.session_id;
                const agentId = (typeof statusData.acp_agent_id === 'string' && statusData.acp_agent_id.trim()) || capturedAcpAgentId;
                store.updateSession(sessionId, setSessionAcpIdentityUpdate(
                  agentId,
                  statusData.session_id,
                  typeof statusData.cwd === 'string' ? statusData.cwd : undefined,
                  typeof statusData.model === 'string' ? statusData.model : undefined,
                ));
                await options?.onRuntimeIdentity?.({
                  runtime: 'acp',
                  sessionId: statusData.session_id,
                  ...(typeof statusData.cwd === 'string' ? { cwd: statusData.cwd } : {}),
                  ...(typeof statusData.model === 'string' ? { model: statusData.model } : {}),
                });
              } else if (activeRuntime === 'agy') {
                capturedAgySessionId = statusData.session_id;
                store.updateSession(sessionId, setSessionAgyIdentityUpdate(
                  statusData.session_id,
                  typeof statusData.cwd === 'string' ? statusData.cwd : undefined,
                  typeof statusData.model === 'string' ? statusData.model : undefined,
                ));
                await options?.onRuntimeIdentity?.({
                  runtime: 'agy',
                  sessionId: statusData.session_id,
                  ...(typeof statusData.cwd === 'string' ? { cwd: statusData.cwd } : {}),
                  ...(typeof statusData.model === 'string' ? { model: statusData.model } : {}),
                });
              } else if (activeRuntime === 'doubao') {
                capturedDoubaoSessionId = statusData.session_id;
                store.updateSession(sessionId, setSessionDoubaoIdentityUpdate(
                  statusData.session_id,
                  typeof statusData.cwd === 'string' ? statusData.cwd : undefined,
                  typeof statusData.model === 'string' ? statusData.model : undefined,
                ));
                await options?.onRuntimeIdentity?.({
                  runtime: 'doubao',
                  sessionId: statusData.session_id,
                  ...(typeof statusData.cwd === 'string' ? { cwd: statusData.cwd } : {}),
                  ...(typeof statusData.model === 'string' ? { model: statusData.model } : {}),
                });
              } else if (activeRuntime === 'zcode') {
                store.updateSession(sessionId, setSessionZcodeIdentityUpdate(
                  statusData.session_id,
                  typeof statusData.cwd === 'string' ? statusData.cwd : undefined,
                ));
                await options?.onRuntimeIdentity?.({
                  runtime: 'zcode',
                  sessionId: statusData.session_id,
                  ...(typeof statusData.cwd === 'string' ? { cwd: statusData.cwd } : {}),
                });
              } else if (activeRuntime === 'cursor') {
                capturedCursorSessionId = statusData.session_id;
                store.updateSession(sessionId, setSessionCursorIdentityUpdate(
                  statusData.session_id,
                  typeof statusData.cwd === 'string' ? statusData.cwd : undefined,
                  cursorProvider,
                  cursorTransport,
                ));
                await options?.onRuntimeIdentity?.({
                  runtime: 'cursor',
                  sessionId: statusData.session_id,
                  ...(typeof statusData.cwd === 'string' ? { cwd: statusData.cwd } : {}),
                });
              } else if (activeRuntime === 'kimi') {
                store.updateSession(sessionId, setSessionKimiIdentityUpdate(
                  statusData.session_id,
                  typeof statusData.cwd === 'string' ? statusData.cwd : undefined,
                ));
                await options?.onRuntimeIdentity?.({
                  runtime: 'kimi',
                  sessionId: statusData.session_id,
                  ...(typeof statusData.cwd === 'string' ? { cwd: statusData.cwd } : {}),
                });
              } else if (activeRuntime === 'claude') {
                if (typeof statusData.cwd === 'string') {
                  store.updateSession(sessionId, setSessionClaudeIdentityUpdate(statusData.session_id, statusData.cwd));
                } else {
                  store.updateSession(sessionId, setSessionClaudeSessionIdUpdate(statusData.session_id));
                }
                await options?.onRuntimeIdentity?.({
                  runtime: 'claude',
                  sessionId: statusData.session_id,
                  ...(typeof statusData.cwd === 'string' ? { cwd: statusData.cwd } : {}),
                  ...(typeof statusData.transcript_path === 'string' ? { transcriptPath: statusData.transcript_path } : {}),
                });
              } else {
                capturedCodexThreadId = statusData.session_id;
                store.updateSessionCodexThreadId(sessionId, statusData.session_id);
                if (typeof statusData.app_server_endpoint === 'string') {
                  store.updateSession(sessionId, { runtime: { codex: { appServerEndpoint: statusData.app_server_endpoint } } });
                }
                await options?.onRuntimeIdentity?.({
                  runtime: 'codex',
                  sessionId: statusData.session_id,
                });
              }
            }
            if (statusData.model && activeRuntime === 'codex') {
              store.updateSessionModel(sessionId, statusData.model);
            }
            if (typeof statusData.model === 'string' && activeRuntime === 'cursor' && capturedCursorSessionId) {
              await options?.onRuntimeIdentity?.({
                runtime: 'cursor',
                sessionId: capturedCursorSessionId,
                model: statusData.model,
              });
            }
            if (typeof statusData.model === 'string' && activeRuntime === 'doubao' && capturedDoubaoSessionId) {
              store.updateSession(sessionId, {
                runtime: { activeRuntime: 'doubao', doubao: { model: statusData.model } },
              });
              await options?.onRuntimeIdentity?.({
                runtime: 'doubao',
                sessionId: capturedDoubaoSessionId,
                model: statusData.model,
              });
            }
            if (typeof statusData.model === 'string' && activeRuntime === 'agy' && capturedAgySessionId) {
              store.updateSession(sessionId, {
                runtime: { activeRuntime: 'agy', agy: { model: statusData.model } },
              });
              await options?.onRuntimeIdentity?.({
                runtime: 'agy',
                sessionId: capturedAgySessionId,
                model: statusData.model,
              });
            }
            if (typeof statusData.model === 'string' && activeRuntime === 'acp' && capturedAcpSessionId) {
              store.updateSession(sessionId, {
                runtime: { activeRuntime: 'acp', acp: { model: statusData.model } },
              });
              await options?.onRuntimeIdentity?.({
                runtime: 'acp',
                sessionId: capturedAcpSessionId,
                model: statusData.model,
              });
            }
            if (typeof statusData.reasoning === 'string' && onStatusNote) {
              const activityAtMs = typeof statusData.activity_at === 'string' ? Date.parse(statusData.activity_at) : undefined;
              try { onStatusNote(statusData.reasoning, activityAtMs); } catch { /* non-critical */ }
            }
            if (typeof statusData.thinking === 'string') {
              const thinking = statusData.thinking.trim();
              if (thinking) {
                if (options?.onThinkingNote) {
                  try { options.onThinkingNote(thinking); } catch { /* non-critical */ }
                }
              }
            } else if (typeof statusData.reasoning === 'string' && onPartialText && !onStatusNote) {
              const note = statusData.reasoning.trim();
              if (note && note !== lastReasoningNote) {
                lastReasoningNote = note;
                const snippet = buildReasoningPreviewNote(note);
                if (snippet) {
                  previewText = appendStreamPreviewChunk(previewText, snippet, true);
                  separateNextPreviewText = false;
                  try { onPartialText(previewText); } catch { /* non-critical */ }
                }
              }
            }
          } catch { /* skip */ }
          break;
        }

        case 'native_turn': {
          const identity = JSON.parse(event.data) as { session_id?: string; turn_id?: string; completed?: boolean };
          if (identity.session_id && identity.turn_id) await options?.onNativeTurn?.(identity.session_id, identity.turn_id, identity.completed === true);
          break;
        }
        case 'history_item': {
          try {
            const item = JSON.parse(event.data) as Partial<Extract<StreamingHistoryItem, { type: 'markdown' }>>;
            if (
              item.type === 'markdown'
              && typeof item.content === 'string'
              && item.content.trim()
              && (item.role === 'assistant' || item.role === 'system' || item.role === 'user' || item.role === 'thinking')
            ) {
              options?.onHistoryItem?.({
                type: 'markdown',
                role: item.role,
                content: item.content,
                ...(item.variant === 'thinking_summary' ? { variant: item.variant } : {}),
                ...(typeof item.collapseTitle === 'string' && item.collapseTitle.trim()
                  ? { collapseTitle: item.collapseTitle.trim() }
                  : {}),
              });
            }
          } catch { /* skip */ }
          break;
        }

        case 'goal_status': {
          const record = JSON.parse(event.data) as BridgeMirrorRecord & { threadId: string };
          if (record.type !== 'goal_status' || !record.threadId || !record.signature) {
            throw new Error('Invalid structured goal status event');
          }
          options?.onGoalStatus?.(record);
          break;
        }

        case 'context_usage': {
          try {
            const contextUsage = parseContextUsageInfo(JSON.parse(event.data));
            if (contextUsage && onContextUsage) {
              try { onContextUsage(contextUsage); } catch { /* non-critical */ }
            }
          } catch { /* skip */ }
          break;
        }

        case 'task_update': {
          try {
            const taskData = JSON.parse(event.data);
            const tasks = Array.isArray(taskData.tasks)
              ? taskData.tasks
              : (Array.isArray(taskData.todos) ? taskData.todos : null);
            if (tasks) {
              store.syncSdkTasks(sessionId, tasks);
              if (onTaskEvent) {
                try { onTaskEvent(tasks as TaskProgressInfo[]); } catch { /* non-critical */ }
              }
            }
          } catch { /* skip */ }
          break;
        }

        case 'error':
          hasError = true;
          errorMessage = formatSseErrorPayload(event.data);
          break;

        case 'result': {
          try {
            const resultData = JSON.parse(event.data);
            if (resultData.detached === true) detached = true;
            if (resultData.suppress_empty_cloud_replay === true) suppressEmptyCloudReplay = true;
            if (typeof resultData.hosted_turn_id === 'string' && resultData.hosted_turn_id) {
              hostedTurnId = resultData.hosted_turn_id;
            }
            if (['completed', 'failed', 'aborted'].includes(resultData.outcome)) outcome = resultData.outcome;
            if (resultData.usage) tokenUsage = resultData.usage;
            if (resultData.model && activeRuntime === 'codex') {
              store.updateSessionModel(sessionId, resultData.model);
            }
            if (resultData.usage && onContextUsage) {
              const contextUsage = parseContextUsageInfo({ last_token_usage: resultData.usage });
              if (contextUsage) {
                try { onContextUsage(contextUsage); } catch { /* non-critical */ }
              }
            }
            if (resultData.is_error) hasError = true;
            if (resultData.session_id) {
              if (activeRuntime === 'acp') {
                capturedAcpSessionId = resultData.session_id;
                const agentId = (typeof resultData.acp_agent_id === 'string' && resultData.acp_agent_id.trim()) || capturedAcpAgentId;
                store.updateSession(sessionId, setSessionAcpIdentityUpdate(
                  agentId,
                  resultData.session_id,
                  typeof resultData.cwd === 'string' ? resultData.cwd : undefined,
                  typeof resultData.model === 'string' ? resultData.model : undefined,
                ));
                await options?.onRuntimeIdentity?.({
                  runtime: 'acp',
                  sessionId: resultData.session_id,
                  ...(typeof resultData.cwd === 'string' ? { cwd: resultData.cwd } : {}),
                  ...(typeof resultData.model === 'string' ? { model: resultData.model } : {}),
                });
              } else if (activeRuntime === 'agy') {
                capturedAgySessionId = resultData.session_id;
                store.updateSession(sessionId, setSessionAgyIdentityUpdate(
                  resultData.session_id,
                  typeof resultData.cwd === 'string' ? resultData.cwd : undefined,
                  typeof resultData.model === 'string' ? resultData.model : undefined,
                ));
                await options?.onRuntimeIdentity?.({
                  runtime: 'agy',
                  sessionId: resultData.session_id,
                  ...(typeof resultData.cwd === 'string' ? { cwd: resultData.cwd } : {}),
                  ...(typeof resultData.model === 'string' ? { model: resultData.model } : {}),
                });
              } else if (activeRuntime === 'doubao') {
                capturedDoubaoSessionId = resultData.session_id;
                store.updateSession(sessionId, setSessionDoubaoIdentityUpdate(
                  resultData.session_id,
                  typeof resultData.cwd === 'string' ? resultData.cwd : undefined,
                  typeof resultData.model === 'string' ? resultData.model : undefined,
                ));
                await options?.onRuntimeIdentity?.({
                  runtime: 'doubao',
                  sessionId: resultData.session_id,
                  ...(typeof resultData.cwd === 'string' ? { cwd: resultData.cwd } : {}),
                  ...(typeof resultData.model === 'string' ? { model: resultData.model } : {}),
                });
              } else if (activeRuntime === 'zcode') {
                store.updateSession(sessionId, setSessionZcodeIdentityUpdate(
                  resultData.session_id,
                  typeof resultData.cwd === 'string' ? resultData.cwd : undefined,
                ));
                await options?.onRuntimeIdentity?.({
                  runtime: 'zcode',
                  sessionId: resultData.session_id,
                  ...(typeof resultData.cwd === 'string' ? { cwd: resultData.cwd } : {}),
                });
              } else if (activeRuntime === 'cursor') {
                store.updateSession(sessionId, setSessionCursorIdentityUpdate(
                  resultData.session_id,
                  typeof resultData.cwd === 'string' ? resultData.cwd : undefined,
                  cursorProvider,
                  cursorTransport,
                ));
                await options?.onRuntimeIdentity?.({
                  runtime: 'cursor',
                  sessionId: resultData.session_id,
                  ...(typeof resultData.cwd === 'string' ? { cwd: resultData.cwd } : {}),
                });
              } else if (activeRuntime === 'kimi') {
                store.updateSession(sessionId, setSessionKimiIdentityUpdate(
                  resultData.session_id,
                  typeof resultData.cwd === 'string' ? resultData.cwd : undefined,
                ));
                await options?.onRuntimeIdentity?.({
                  runtime: 'kimi',
                  sessionId: resultData.session_id,
                  ...(typeof resultData.cwd === 'string' ? { cwd: resultData.cwd } : {}),
                });
              } else if (activeRuntime === 'claude') {
                store.updateSession(sessionId, setSessionClaudeIdentityUpdate(
                  resultData.session_id,
                  typeof resultData.cwd === 'string' ? resultData.cwd : undefined,
                ));
                await options?.onRuntimeIdentity?.({
                  runtime: 'claude',
                  sessionId: resultData.session_id,
                  ...(typeof resultData.cwd === 'string' ? { cwd: resultData.cwd } : {}),
                  ...(typeof resultData.transcript_path === 'string' ? { transcriptPath: resultData.transcript_path } : {}),
                });
              } else {
                capturedCodexThreadId = resultData.session_id;
                store.updateSessionCodexThreadId(sessionId, resultData.session_id);
                if (typeof resultData.app_server_endpoint === 'string') {
                  store.updateSession(sessionId, { runtime: { codex: { appServerEndpoint: resultData.app_server_endpoint } } });
                }
                await options?.onRuntimeIdentity?.({
                  runtime: 'codex',
                  sessionId: resultData.session_id,
                });
              }
            }
          } catch { /* skip */ }
          break;
        }

        // tool_output, tool_timeout, mode_changed, done — ignored for bridge
      }
    });

    if (detached) {
      return {
        responseText: '',
        outboundAttachments: [],
        outboundQuestions: [],
        outboundPlatformMessages: [],
        outboundManualInputs: [],
        tokenUsage,
        hasError: false,
        detached: true,
        ...(hostedTurnId ? { hostedTurnId } : {}),
        errorMessage: '',
        permissionRequests,
        codexThreadId: capturedCodexThreadId,
      };
    }

    if (options?.isCurrentTask?.() === false) throw new DOMException('Task no longer owns this session', 'AbortError');
    // Flush remaining text
    if (currentText.trim()) {
      contentBlocks.push({ type: 'text', text: currentText });
    }

    // Save assistant message
    if (contentBlocks.length > 0) {
      for (const block of contentBlocks) {
        if (block.type !== 'text') continue;
        const parsed = collectFinalResponseArtifacts(block.text);
        block.text = parsed.text;
        outboundAttachments.push(...parsed.attachments);
        outboundQuestions.push(...parsed.questions);
        outboundPlatformMessages.push(...parsed.platformMessages);
        outboundManualInputs.push(...parsed.manualInputs);
      }

      const hasToolBlocks = contentBlocks.some(
        (b) => b.type === 'tool_use' || b.type === 'tool_result'
      );
      const content = hasToolBlocks
        ? JSON.stringify(contentBlocks)
        : contentBlocks
            .filter((b): b is Extract<MessageContentBlock, { type: 'text' }> => b.type === 'text')
            .map((b) => b.text)
            .join('\n\n')
            .trim();

      if (content) {
        store.addMessage(sessionId, 'assistant', content, tokenUsage ? JSON.stringify(tokenUsage) : null);
      }
    }

    // Extract text-only response for IM delivery
    const responseText = contentBlocks
      .filter((b): b is Extract<MessageContentBlock, { type: 'text' }> => b.type === 'text')
      .map((b) => b.text)
      .join('\n\n')
      .trim();

    return {
      responseText,
      outboundAttachments: dedupeOutboundAttachments(outboundAttachments),
      outboundQuestions,
      outboundPlatformMessages,
      outboundManualInputs,
      tokenUsage,
      hasError,
      ...(outcome ? { outcome } : {}),
      ...(hostedTurnId ? { hostedTurnId } : {}),
      ...(suppressEmptyCloudReplay ? { suppressEmptyCloudReplay: true } : {}),
      errorMessage,
      permissionRequests,
      codexThreadId: capturedCodexThreadId,
    };
  } catch (e) {
    // Best-effort save on stream error
    if (currentText.trim()) {
      contentBlocks.push({ type: 'text', text: currentText });
    }
    if (contentBlocks.length > 0) {
      const hasToolBlocks = contentBlocks.some(
        (b) => b.type === 'tool_use' || b.type === 'tool_result'
      );
      const content = hasToolBlocks
        ? JSON.stringify(contentBlocks)
        : contentBlocks
            .filter((b): b is Extract<MessageContentBlock, { type: 'text' }> => b.type === 'text')
            .map((b) => b.text)
            .join('\n\n')
            .trim();
      if (content && options?.isCurrentTask?.() !== false) {
        store.addMessage(sessionId, 'assistant', content);
      }
    }

    const isAbort = e instanceof DOMException && e.name === 'AbortError'
      || e instanceof Error && e.name === 'AbortError';

    return {
      responseText: '',
      outboundAttachments: [],
      outboundQuestions: [],
      outboundPlatformMessages: [],
      outboundManualInputs: [],
      tokenUsage,
      hasError: true,
      outcome: isAbort ? 'aborted' : 'failed',
      errorMessage: isAbort
        ? 'Task stopped by user'
        : (e instanceof Error ? (e.stack || e.message) : 'Stream consumption error'),
      permissionRequests,
      codexThreadId: capturedCodexThreadId,
    };
  }
}
