import type { FileAttachment } from '../domain/message.js';
import type { ContextUsageInfo, TaskProgressInfo, ToolCallDetail } from '../domain/progress.js';
import type {
  AcpDynamicMode,
  AcpDynamicReasoningEffort,
  AgyMode,
  AgyReasoningEffort,
  BridgeSessionClaudeRuntimeState,
  ClaudeExecutable,
  ClaudeProviderChoice,
  CodexReasoningEffort,
  CodexSandboxMode,
  CursorTransport,
  DoubaoMode,
  DoubaoReasoningEffort,
  RuntimeProviderChoice,
} from '../domain/session.js';
import type { ClaudePermissionMode } from './options.js';

/** Bridge shutdown detaches observers from persistent native sessions. */
export const BRIDGE_SHUTDOWN_REASON = 'codelark:bridge-shutdown';
/** A native observer already finalized the turn; only detach the stream reader. */
export const RUNTIME_TURN_FINALIZED_REASON = 'codelark:runtime-turn-finalized';

export interface SSEEvent {
  type: SSEEventType;
  data: string;
}

/** 运行时确认的轮次终态；用户发出停止请求本身不代表已经中断。 */
export type RuntimeTurnOutcome = 'completed' | 'failed' | 'aborted';

export type SSEEventType =
  | 'text'
  | 'text_snapshot'
  | 'history_item'
  | 'history_replay_complete'
  | 'native_turn'
  | 'tool_use'
  | 'tool_use_update'
  | 'tool_result'
  | 'tool_output'
  | 'tool_timeout'
  | 'status'
  | 'context_usage'
  | 'goal_status'
  | 'result'
  | 'error'
  | 'permission_request'
  | 'mode_changed'
  | 'task_update'
  | 'keep_alive'
  | 'done';

export type MessageContentBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: unknown }
  | { type: 'tool_result'; tool_use_id: string; content: string; is_error?: boolean }
  | { type: 'code'; language: string; code: string };

export interface TokenUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  reasoning_output_tokens?: number;
  cost_usd?: number;
}

export interface BridgeApiProvider {
  id: string;
  [key: string]: unknown;
}

export interface StreamChatParams {
  prompt: string;
  sessionId: string;
  runtime?: 'codex' | 'claude' | 'kimi' | 'cursor' | 'zcode' | 'doubao' | 'agy' | 'acp';
  codexThreadId?: string;
  codexAppServerEndpoint?: string;
  claudeSessionId?: string;
  kimiSessionId?: string;
  kimiThinking?: boolean;
  cursorSessionId?: string;
  cursorProvider?: 'tmux' | 'acp';
  /** Internal connection selected from the bound conversation, not a provider preference. */
  cursorTransport?: CursorTransport;
  cursorForce?: boolean;
  /** Desktop follow-up delivery. Auto uses native queue or optional steer; independent of the CLI permission flag cursorForce. */
  cursorDelivery?: 'auto' | 'queue' | 'steer' | 'force';
  cursorReasoningEffort?: string;
  zcodeSessionId?: string;
  zcodeMode?: 'build' | 'edit' | 'plan' | 'yolo';
  doubaoSessionId?: string;
  doubaoProvider?: 'acp';
  doubaoMode?: DoubaoMode;
  doubaoReasoningEffort?: DoubaoReasoningEffort;
  doubaoDeliveredCloudMessages?: { nativeSessionId: string; messages: Record<string, { turnId: string; text?: string; terminal?: boolean }> };
  onDoubaoCloudMessageDelivered?: (nativeSessionId: string, messageId: string, delivery: { turnId: string; text?: string; terminal?: boolean }) => void;
  agySessionId?: string;
  agyProvider?: 'acp';
  agyMode?: AgyMode;
  agyReasoningEffort?: AgyReasoningEffort;
  acpAgentId?: string;
  acpSessionId?: string;
  acpProvider?: 'acp';
  acpMode?: AcpDynamicMode;
  acpReasoningEffort?: AcpDynamicReasoningEffort;
  claudeExecutable?: ClaudeExecutable;
  claudeProvider?: ClaudeProviderChoice;
  model?: string;
  forceModel?: boolean;
  sandboxMode?: CodexSandboxMode;
  networkAccessEnabled?: boolean;
  modelReasoningEffort?: CodexReasoningEffort;
  skipGitRepoCheck?: boolean;
  systemPrompt?: string;
  workingDirectory?: string;
  abortController?: AbortController;
  permissionMode?: string;
  claudePermissionMode?: ClaudePermissionMode;
  claudeReasoningEffort?: BridgeSessionClaudeRuntimeState['reasoningEffort'];
  codexMode?: 'normal' | 'yolo';
  codexProvider?: RuntimeProviderChoice;
  provider?: BridgeApiProvider;
  conversationHistory?: Array<{ role: 'user' | 'assistant'; content: string }>;
  files?: FileAttachment[];
  onRuntimeStatusChange?: (status: string) => void;
  /** Called after the runtime confirms that the submitted input left its editor. */
  onInputAccepted?: () => void;
  /** Optional channel/chat metadata persisted on durable ACP host turns for restart re-attach. */
  acpTurnContext?: {
    channelType?: string;
    chatId?: string;
    requestMessageId?: string;
    userText?: string;
  };
  /** When re-attaching an existing turn on `acp-host` after bridge restart, pass its durable turnId. */
  reattachAcpTurnId?: string;
  /** Called as soon as a durable ACP host turn is started or re-attached, so card checkpoints can be synced. */
  onHostedAcpTurn?: (turnId: string) => void;
}

export interface LLMProvider {
  streamChat(params: StreamChatParams): ReadableStream<string>;
}

export interface BridgeMirrorRecord {
  /** Actual observation time for independently persisted runtime activity. */
  activityAt?: string;
  signature: string;
  type: 'message' | 'reasoning' | 'plan_update' | 'task_started' | 'task_complete' | 'task_aborted' | 'tool_started' | 'tool_finished' | 'context_usage' | 'goal_status';
  role?: 'user' | 'assistant' | 'commentary' | 'system';
  content: string;
  reasoningKind?: 'status' | 'thinking' | 'summary' | 'history';
  reasoningLabel?: string;
  userPrompt?: string;
  timestamp: string;
  turnId?: string;
  /** Input turn that initiated a runtime-generated background continuation. */
  inputTurnId?: string;
  /** Stable identity for content that supersedes an earlier revision in the same turn. */
  replacementKey?: string;
  toolId?: string;
  toolName?: string;
  toolInput?: unknown;
  toolDetail?: ToolCallDetail;
  showToolOutput?: boolean;
  isError?: boolean;
  errorText?: string;
  tasks?: TaskProgressInfo[];
  contextUsage?: ContextUsageInfo;
  goalStatus?: string;
  goalObjective?: string;
  /** Native goal identity (or its creation timestamp), independent of its text. */
  goalId?: string;
  goalUpdatedAt?: number;
}

export interface BridgeMirrorRecordDelta {
  /** Stable in-memory revision ledger: late records remain after the previous cursor,
   * even when their native timestamps predate the persisted delivery watermark. */
  revisionLedger?: boolean;
  records: BridgeMirrorRecord[];
  nextOffset: number;
  trailingText: string;
  nextTurnId: string | null;
  nextSpecialCallIds: string[];
  unknownKinds: string[];
}

export interface BridgeMirrorSupplementalDelta {
  records: BridgeMirrorRecord[];
  nextOffset: number;
  trailingText: string;
}

export interface MirrorJsonlSourceSummary {
  threadId: string;
  filePath: string;
  cwd?: string;
  updatedAt?: string;
}

export interface MirrorJsonlSource {
  readonly runtime: 'codex' | 'claude' | 'kimi' | 'cursor' | 'zcode';
  /** Append-only logs can be read by byte offset; mutable stores must be reconciled as snapshots. */
  readonly readMode?: 'append' | 'snapshot';
  /** A runtime may mix CLI logs and Desktop mutable stores. */
  readModeForPath?(filePath: string): 'append' | 'snapshot';
  /** Mutable stores may keep live writes beside the canonical file (for example SQLite WAL). */
  statSnapshot?(filePath: string): { size: number; mtimeMs: number; identity: string } | null;
  /** A stable directory watch can observe sidecar creation/removal without changing the read path. */
  watchPath?(filePath: string): string;
  findByThreadId(threadId: string, cwd?: string): MirrorJsonlSourceSummary | null;
  /** Promote a temporary fallback when the authoritative source becomes available. */
  refreshSource?(threadId: string, filePath: string, cwd?: string): MirrorJsonlSourceSummary | null;
  /** Refresh live metadata; true requires reconciliation even without file writes. */
  refresh?(threadId: string, filePath: string): Promise<boolean>;
  readDelta(
    filePath: string,
    startOffset: number,
    endOffset: number,
    trailingText: string,
    currentTurnId: string | null,
    currentSpecialCallIds: Iterable<string>,
    threadId?: string,
  ): BridgeMirrorRecordDelta;
  readSupplementalDelta?(
    filePath: string,
    startOffset: number,
    trailingText: string,
    afterTimestamp: string | null,
    currentTurnId: string | null,
  ): BridgeMirrorSupplementalDelta;
}

export interface LifecycleHooks {
  onBridgeStart?(): void;
  onBridgeAdaptersChanged?(channels: string[]): void;
  onBridgeStop?(): void;
}
