/**
 * Feishu (Lark) Adapter — implements BaseChannelAdapter for Feishu Bot API.
 *
 * Uses the official @larksuiteoapi/node-sdk WSClient for real-time event
 * subscription and REST Client for message sending / resource downloading.
 * Routes messages through an internal async queue consumed by the bridge runtime.
 *
 * Rendering strategy (aligned with Openclaw):
 * - Code blocks / tables → interactive card (schema 2.0 markdown)
 * - Other text → post (msg_type: 'post') with md tag
 * - Permission prompts → interactive card with action buttons
 *
 * card.action.trigger events are handled via EventDispatcher and forwarded as
 * structured callbacks.
 */

import { attachmentPromptReference } from '../../domain/message.js';
import { describeDeferredFeishuAttachment, feishuResourceReference } from './attachment-context.js';
import crypto from 'crypto';
import { canControlCustomerService, isCustomerServiceChat, parseTopicConversationId, resolveTopicAddress, topicConversationId, type TopicMessage } from './customer-service.js';
import { isBridgeCommandText } from '../../bridge/command/aliases.js';
import { editCustomerServiceMode, editCustomerServiceWhitelist, isCustomerServiceManagementCommand } from './customer-service-admin.js';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import * as lark from '@larksuiteoapi/node-sdk';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { StructuredStreamDeliveryError } from '../delivery/stream-feedback-error.js';
import type {
  ChannelAddress,
  ChannelChatKind,
  ChannelType,
  CloudDocumentAddress,
  InboundMessage,
  OutboundAttachment,
  OutboundMessage,
  AgentMessageSentInfo,
  RuntimeNoticeInfo,
  SendResult,
  StreamingHistoryItem,
  TaskProgressInfo,
} from '../../domain/index.js';
import type { FileAttachment } from '../../domain/index.js';
import type { ToolCallInfo } from '../../domain/index.js';
import type { FeishuChannelConfig } from '../types.js';
import {
  feishuSiteToApiBaseUrl,
  normalizeFeishuSite,
} from './site.js';
import { fetchFeishuBotIdentity, readFeishuAppCreator, buildFeishuChatOpenLink } from './bot-identity.js';
import groupAuthorizationImageDataUrl from './assets/group-authorization-image.js';
import { FeishuCardMath, findMarkdownFormulas, findMarkdownMathTables, formulaInlineMarkdown, mathTableNeedsImage, renderedElementHasFormula } from './math.js';
import {
  BaseChannelAdapter,
  registerAdapterFactory,
  type AdapterRuntimeInstance,
  type CreateGroupChatOptions,
  type CreatedGroupChat,
  type GroupChatInfo,
  type StructuredStreamingUiMetadata,
  type StructuredStreamingUiSnapshot,
  type StreamingCardHandle,
} from '../contracts.js';
import { enqueueDelivery } from '../delivery/deliver.js';
import { getBridgeContext } from '../../bridge/host/context.js';
import { sessionRequiresMention } from '../../bridge/session/require-mention.js';
import { createConfigService } from '../../configuration/service.js';
import {
  htmlToFeishuMarkdown,
  preprocessFeishuMarkdown,
  hasComplexMarkdown,
  buildCardContent,
  buildCardTitleHeader,
  buildRichCardContent,
  buildPostContent,
  buildStreamingTaskContent,
  buildStreamingTextContent,
  buildStreamingTextLayoutSignature,
  buildStreamingHistoryElements,
  buildStreamingHistoryElementsFromItems,
  buildCardActionElements,
  buildMetadataTagElements,
  buildFinalCardJson,
  buildPermissionButtonCard,
  formatElapsed,
  type FeishuCardActionButton,
} from './markdown.js';
import { buildHistoryPage, historyTextCursorMatches, type HistoryPageCursor } from './streaming-history-page.js';
import { saveCardForkCheckpoint } from '../../storage/card-fork-checkpoints.js';
import type { HistoryForkSource } from '../../domain/progress.js';
import { buildFencedCodeBlock } from '../../shared/markdown/fence.js';
import {
  formatFooterClockTime,
  formatFooterDuration,
  joinFooterParts,
} from '../../shared/progress/footer.js';
import {
  buildLargeFileUploadConfirmationCard,
  formatLargeFileUploadSize,
  LARGE_FILE_UPLOAD_THRESHOLD_BYTES,
  registerPendingLargeFileUpload,
} from '../../bridge/command/file-upload-confirmations.js';

/** Max number of message_ids to keep for dedup. */
const DEDUP_MAX = 1000;

/** Messages older than this at arrival are treated as Feishu redeliveries. */
const FEISHU_REDELIVERY_AGE_MS = 5 * 60_000;

function isFeishuMessageRedelivery(createTime: string | undefined, now = Date.now()): boolean {
  const sentAt = Number(createTime);
  return Number.isFinite(sentAt)
    && sentAt > 0
    && now - sentAt > FEISHU_REDELIVERY_AGE_MS;
}

/** Max file download size (20 MB). */
const MAX_FILE_SIZE = 20 * 1024 * 1024;

const DRIVE_MULTIPART_DEFAULT_BLOCK_SIZE = 4 * 1024 * 1024;

/** Feishu emoji type for completed tasks. */
const COMPLETED_EMOJI = 'DONE';
/** Feishu emoji type for failed tasks. */
const ERROR_EMOJI = 'WAIL';
export const FEISHU_GROUP_AUTHORIZED_CALLBACK_DATA = 'clk-feishu-group-authorized';
const FEISHU_GROUP_MESSAGE_SCOPE = 'im:message.group_msg';
const GROUP_AUTHORIZATION_IMAGE_FILE_NAME = 'codelark-group-authorization.png';

/** State for an active CardKit v2 streaming card. */
interface FeishuCardState {
  /** Fence late streaming writes once terminal delivery owns the last page. */
  terminalWriteStarted?: boolean;
  /** Hold remote writes until the durable turn's history has been reconstructed. */
  restoringHistory?: boolean;
  chatId: string;
  cardId: string;
  messageId: string;
  replyToMessageId?: string;
  replyInThread?: boolean;
  sequence: number;
  /** CardKit streaming lifetime ended; keep updating this message as a normal card. */
  streamingModeExpired?: boolean;
  continuationIndex: number;
  startTime: number;
  taskItems: TaskProgressInfo[];
  toolCalls: ToolCallInfo[];
  historyItems: StreamingHistoryItem[];
  /** Adapter-owned events retained when the provider replaces its canonical history snapshot. */
  injectedHistoryItems: InjectedStreamingHistoryItem[];
  historyItemOffset: number;
  historyToolCallOffset: number;
  historyTextOffset?: number;
  historyPayloadBytesLimit?: number;
  toolCallOffset: number;
  historyDriven: boolean;
  thinking: boolean;
  pendingText: string | null;
  pendingTasksText: string | null;
  pendingStatusText: string | null;
  terminalContextUsageText: string;
  terminalLastResponseText: string;
  terminalLastIoText: string;
  renderedText: string | null;
  renderedTextLayoutSignature: string;
  renderedTasksText: string | null;
  renderedHistoryElementIds: string[];
  /** Number of canonical history items represented by the current card shadow. */
  renderedHistoryItemCount: number;
  renderedHistoryElementJson: Record<string, string>;
  renderedToolSnapshots: Record<string, string>;
  renderedToolEventCounts: Record<string, number>;
  renderedStatusText: string | null;
  renderedHistorySignature: string;
  actionRows: FeishuCardActionButton[][];
  renderedActionSignature: string;
  metadata: StructuredStreamingUiMetadata;
  renderedMetadataSignature: string;
  renderedComponentCount: number;
  renderedPageNext?: HistoryPageCursor;
  renderedPageHasMore?: boolean;
  renderedForkSource?: HistoryForkSource;
  desiredRevision: number;
  shadowRevision: number;
  shadowTrust: StreamingRemoteShadowTrust;
  lastUpdateAt: number;
  throttleTimer: ReturnType<typeof setTimeout> | null;
  flushInFlight: Promise<void> | null;
  backgroundFlushInFlight: Promise<void> | null;
  flushQueued: boolean;
  lastFlushStartedAt: number | null;
  nextFlushEarliestAt: number | null;
  lastSuccessfulFlushAt: number | null;
  lastFlushErrorAt: number | null;
  lastFlushError: string | null;
  consecutiveFlushFailures: number;
  lastFullRefreshAttemptAt: number;
  lastSuccessfulFullRefreshAt: number | null;
  perf: FeishuCardPerfStats;
}

interface FeishuAdapterRuntimeHandoff {
  kind: 'feishu-streaming-ui-v1';
  activeCards: Map<string, FeishuCardState>;
  streamActionRows: Map<string, FeishuCardActionButton[][]>;
  pendingStreamMetadata: Map<string, StructuredStreamingUiMetadata>;
}

type StreamingCardFlushCarry = Pick<FeishuCardState, 'flushInFlight' | 'backgroundFlushInFlight' | 'flushQueued' | 'lastFlushStartedAt'>;

interface FeishuCardApiPerfStats {
  count: number;
  timeoutCount: number;
  errorCount: number;
  totalMs: number;
  maxMs: number;
}

interface FeishuCardPerfStats {
  startedAt: number;
  createCardMs: number | null;
  sendMessageMs: number | null;
  initialPayloadBytes: number;
  initialComponentCount: number;
  flushAttempts: number;
  flushSuccesses: number;
  flushFailures: number;
  flushTimeouts: number;
  flushQueuedCount: number;
  noopCount: number;
  batchUpdateCount: number;
  fullRefreshCount: number;
  fullRefreshReasons: Record<string, number>;
  api: Record<string, FeishuCardApiPerfStats>;
  maxPayloadBytes: number;
  maxComponentCount: number;
  finalPayloadBytes: number | null;
  finalComponentCount: number | null;
  finalizeWaitMs: number | null;
  settingsMs: number | null;
  finalUpdateMs: number | null;
  backgroundFinalize: boolean;
}

interface StreamingHistoryRenderState {
  elementIds: string[];
  elementJson: Record<string, string>;
  elementsById: Record<string, Record<string, unknown>>;
  toolSnapshots: Record<string, string>;
  toolEventCounts: Record<string, number>;
}

interface StreamingHistoryAppendOperation {
  kind: 'content' | 'create' | 'patch';
  elementId: string;
  targetElementId?: string;
  element: Record<string, unknown>;
  elementJson: string;
  content?: string;
  partialElement?: Record<string, unknown>;
  snapshot?: string;
  eventCount?: number;
  historyElementId?: string;
  preservesPanelState?: boolean;
}

interface StreamingHistoryAppendPlan {
  operations: StreamingHistoryAppendOperation[];
  requiresFullRefresh: boolean;
}

type StreamingRemoteShadowTrust = 'trusted' | 'weak' | 'unknown';

interface StreamingDesiredSnapshot {
  revision: number;
  rawContent: string;
  content: string;
  contentLayoutSignature: string;
  tasksText: string;
  statusText: string;
  actionRows: FeishuCardActionButton[][];
  actionSignature: string;
  metadata: StructuredStreamingUiMetadata;
  metadataSignature: string;
}

interface StreamingDesiredRenderSnapshot {
  desired: StreamingDesiredSnapshot;
  render: StreamingCardRenderResult;
  history: StreamingHistoryRenderState;
  historySignature: string;
}

interface StreamingUpdateOperation {
  kind: 'content' | 'create' | 'patch';
  elementId: string;
  targetElementId?: string;
  content?: string;
  element?: Record<string, unknown>;
  elementJson?: string;
  partialElement?: Record<string, unknown>;
  snapshot?: string;
  eventCount?: number;
  preservesPanelState?: boolean;
  onSuccess: () => void;
}

interface StreamingFullRefreshPlan {
  kind: 'fullRefresh';
  reason: string;
  snapshot: StreamingDesiredSnapshot;
  diagnostics: StreamingSyncPlanDiagnostics;
}

interface StreamingBatchUpdatePlan {
  kind: 'batchUpdate';
  reason: string;
  snapshot: StreamingDesiredSnapshot;
  actions: StreamingUpdateOperation[];
  desiredHistory: StreamingHistoryRenderState;
  historySignature: string;
  trustAfterSuccess: StreamingRemoteShadowTrust;
  diagnostics: StreamingSyncPlanDiagnostics;
}

interface StreamingNoopPlan {
  kind: 'noop';
  reason: string;
  snapshot: StreamingDesiredSnapshot;
  diagnostics: StreamingSyncPlanDiagnostics;
}

type StreamingSyncPlan = StreamingFullRefreshPlan | StreamingBatchUpdatePlan | StreamingNoopPlan;

interface StreamingSyncPlanDiagnostics {
  desiredComponentCount: number;
  directRefreshThreshold: number;
  incrementalActionCount: number;
  incrementalActionKinds: string[];
  incrementalElementIds: string[];
  containsUserTextUpdate: boolean;
  directRefreshRule?: 'small_card' | 'user_text';
}

interface StreamingCardRenderResult {
  body: Record<string, unknown>;
  componentCount: number;
  historyItemOffset: number;
  historyToolCallOffset: number;
  historyTextOffset?: number;
  toolCallOffset: number;
  historyItems?: StreamingHistoryItem[];
  tools: ToolCallInfo[];
  next?: HistoryPageCursor;
  hasMore?: boolean;
}

interface StreamingCardPayloadStats {
  payloadBytes: number;
  payloadChars: number;
  markdownCount: number;
}

interface StreamingCardRolloverOffsets {
  historyItemOffset: number;
  historyToolCallOffset: number;
  historyTextOffset?: number;
  toolCallOffset: number;
  reason: string;
  componentCount?: number;
  payload?: StreamingCardPayloadStats;
}

interface StreamingCardInitialState {
  replyInThread?: boolean;
  content: string;
  tasksText: string;
  statusText: string;
  taskItems: TaskProgressInfo[];
  toolCalls: ToolCallInfo[];
  historyItems: StreamingHistoryItem[];
  injectedHistoryItems: InjectedStreamingHistoryItem[];
  historyDriven: boolean;
  metadata: StructuredStreamingUiMetadata;
  actionRows: FeishuCardActionButton[][];
  terminalContextUsageText: string;
  terminalLastResponseText: string;
  terminalLastIoText: string;
  historyItemOffset: number;
  historyToolCallOffset: number;
  historyTextOffset?: number;
  historyPayloadBytesLimit?: number;
  toolCallOffset: number;
  continuationIndex: number;
  startTime: number;
}

interface InjectedStreamingHistoryItem {
  item: Extract<StreamingHistoryItem, { type: 'agent_message_sent' }>;
  afterCanonicalItemCount: number;
}

interface PendingStreamingCardCreateState {
  replyTarget?: { messageId?: string; inThread: boolean };
  text?: string;
  statusText?: string;
  tasks?: TaskProgressInfo[];
  tools?: ToolCallInfo[];
  historyItems?: StreamingHistoryItem[];
  historyDriven?: boolean;
  metadata?: StructuredStreamingUiMetadata;
  historyItemOffset?: number;
  historyToolCallOffset?: number;
  historyTextOffset?: number;
  historyPayloadBytesLimit?: number;
}

interface RichCardUpdateState {
  cardId: string;
  messageId: string;
  lastInteractionAt: number;
  sequence: number;
}

/** Streaming card congestion control intervals (ms). */
const CARD_FLUSH_BASE_INTERVAL_MS = 2_000;
const CARD_FLUSH_FIRST_FAILURE_INTERVAL_MS = 5_000;
const CARD_FLUSH_MAX_FAILURE_INTERVAL_MS = 10_000;
const CARD_REQUEST_TIMEOUT_MS = 60_000;
const CARD_ACTION_RESPONSE_BUDGET_MS = 2_000;
const CARD_API_REQUEST_TIMEOUT_MS = 10_000;
const RICH_CARD_ID_CONVERT_TIMEOUT_MS = 2_000;
const CARD_FINALIZE_FLUSH_WAIT_EXTRA_MS = 1_000;
const CARD_FINALIZE_BLOCKING_BUDGET_MS = 10_000;
const CARD_FULL_REFRESH_INTERVAL_MS = 5 * 60_000;
const CARD_SLOW_BATCH_REFRESH_THRESHOLD_MS = 5_000;
const STREAMING_CARD_COMPONENT_LIMIT = 160;
const STREAMING_CARD_DIRECT_REFRESH_COMPONENT_THRESHOLD = 20;
// CardKit documents a 30 KB content limit; keep room for serialization and final metadata.
const STREAMING_CARD_PAYLOAD_BYTES_LIMIT = 28_000;
const STREAMING_CARD_FOOTER_RESERVE_BYTES = 1_024;
const STREAMING_CARD_MARKDOWN_COUNT_LIMIT = 150;
const RICH_CARD_DEFAULT_UPDATE_TTL_MS = 60_000;
const INITIAL_STREAMING_STATUS = '处理中';
const EMPTY_STREAMING_TASKS = '';
const CARD_LOG_PREVIEW_MAX = 800;
const CARD_LOG_MARKDOWN_PREVIEW_MAX = 500;
const CARD_LOG_MARKDOWN_PREVIEW_LIMIT = 12;

type EnvLike = Record<string, string | undefined>;
type FeishuProxyTarget = {
  url: string;
  label: 'REST' | 'WS';
};
type FeishuWsClientOptions = {
  appId: string;
  appSecret: string;
  domain: string | lark.Domain;
  httpInstance?: lark.HttpInstance;
  agent?: unknown;
};

type FeishuResourceInfo = {
  fileKey: string | null;
  name?: string;
  size?: number;
};

function normalizeFeishuChatKind(value: unknown): ChannelChatKind | null {
  if (value === 'p2p') return 'p2p';
  if (value === 'group' || value === 'topic') return 'group';
  return null;
}

function isFeishuChatMissingResponse(response: { code?: number; msg?: string }): boolean {
  const detail = `${response.code ?? ''} ${response.msg ?? ''}`.toLowerCase();
  return [
    'chat not found',
    'chat_id not found',
    'chat id not found',
    'chat does not exist',
    'chat_id does not exist',
    'chat id does not exist',
    'chat not exist',
    'chat_id not exist',
    'invalid chat_id',
    'invalid chat id',
    'chat disband',
    'chat has been disband',
    'bot removed',
    'bot has been removed',
    'bot is not in',
    'bot not in',
    'not in the chat',
    'not in chat',
  ].some((pattern) => detail.includes(pattern));
}

function sanitizeInboundResourceName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;

  const basename = trimmed.replace(/\\/g, '/').split('/').filter(Boolean).pop() || trimmed;
  const cleaned = basename.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return cleaned || undefined;
}

function extractFeishuResourceInfo(content: string): FeishuResourceInfo {
  try {
    const parsed = JSON.parse(content);
    return {
      fileKey: parsed.image_key || parsed.file_key || parsed.imageKey || parsed.fileKey || null,
      ...(Number.isFinite(Number(parsed.file_size ?? parsed.size)) && Number(parsed.file_size ?? parsed.size) >= 0 ? { size: Number(parsed.file_size ?? parsed.size) } : {}),
      name: sanitizeInboundResourceName(
        parsed.file_name
        || parsed.fileName
        || parsed.filename
        || parsed.name
        || parsed.file?.name
        || parsed.file?.file_name
        || parsed.file?.fileName,
      ),
    };
  } catch {
    return { fileKey: null };
  }
}

function firstEnvValue(env: EnvLike, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = env[key]?.trim();
    if (value) return value;
  }
  return undefined;
}

function noProxyTokenMatchesHost(token: string, host: string, port?: string): boolean {
  const normalizedToken = token.trim().toLowerCase().replace(/^\*\./, '').replace(/^\./, '');
  if (!normalizedToken) return false;
  if (normalizedToken === '*') return true;

  const [tokenHost, tokenPort] = normalizedToken.split(':');
  if (tokenPort && tokenPort !== port) return false;

  const normalizedHost = host.toLowerCase();
  return normalizedHost === tokenHost || normalizedHost.endsWith(`.${tokenHost}`);
}

function shouldBypassProxy(targetUrl: string, env: EnvLike = process.env): boolean {
  const raw = firstEnvValue(env, ['NO_PROXY', 'no_proxy']);
  if (!raw) return false;

  let parsed: URL;
  try {
    parsed = new URL(targetUrl);
  } catch {
    return false;
  }

  const tokens = raw.split(',').map((token) => token.trim()).filter(Boolean);
  return tokens.some((token) => noProxyTokenMatchesHost(token, parsed.hostname, parsed.port));
}

function feishuApiBaseUrl(site: 'feishu' | 'lark'): string {
  return site === 'lark'
    ? 'https://open.larksuite.com'
    : 'https://open.feishu.cn';
}

function feishuWsBaseUrl(site: 'feishu' | 'lark'): string {
  return site === 'lark'
    ? 'wss://pbbot-ws.larksuite.com'
    : 'wss://pbbot-ws.feishu.cn';
}

function createWsClient(options: ConstructorParameters<typeof lark.WSClient>[0]): lark.WSClient {
  const originalSetInterval = globalThis.setInterval;
  const unrefingSetInterval = ((handler: Parameters<typeof originalSetInterval>[0], timeout?: Parameters<typeof originalSetInterval>[1], ...args: any[]) => {
    const timer = originalSetInterval(handler, timeout, ...args);
    (timer as { unref?: () => void }).unref?.();
    return timer;
  }) as typeof originalSetInterval;

  globalThis.setInterval = unrefingSetInterval;
  try {
    return new lark.WSClient(options);
  } finally {
    globalThis.setInterval = originalSetInterval;
  }
}

function feishuProxyTargets(site: 'feishu' | 'lark'): FeishuProxyTarget[] {
  return [
    { label: 'REST', url: feishuApiBaseUrl(site) },
    { label: 'WS', url: feishuWsBaseUrl(site) },
  ];
}

function getProxyUrlForUrl(targetUrl: string, env: EnvLike = process.env): string | undefined {
  if (shouldBypassProxy(targetUrl, env)) return undefined;

  let parsed: URL;
  try {
    parsed = new URL(targetUrl);
  } catch {
    return undefined;
  }

  const protocol = parsed.protocol.toLowerCase();
  const keys = protocol === 'ws:'
    ? ['WS_PROXY', 'ws_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']
    : protocol === 'wss:'
      ? ['WSS_PROXY', 'wss_proxy', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy', 'HTTP_PROXY', 'http_proxy']
      : protocol === 'http:'
        ? ['HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']
        : ['HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy', 'HTTP_PROXY', 'http_proxy'];

  const proxyUrl = firstEnvValue(env, keys);
  if (!proxyUrl) return undefined;

  try {
    new URL(proxyUrl);
    return proxyUrl;
  } catch {
    console.warn('[feishu-adapter] Ignoring invalid proxy URL');
    return undefined;
  }
}

function getWsProxyUrl(site: 'feishu' | 'lark', env: EnvLike = process.env): string | undefined {
  return getProxyUrlForUrl(feishuWsBaseUrl(site), env);
}

function maskProxyUrl(proxyUrl: string): string {
  try {
    const parsed = new URL(proxyUrl);
    if (parsed.username) parsed.username = '***';
    if (parsed.password) parsed.password = '***';
    return parsed.toString();
  } catch {
    return '<invalid-proxy-url>';
  }
}

function createProxyAgent(proxyUrl: string): HttpsProxyAgent<string> {
  return new HttpsProxyAgent(proxyUrl);
}

function withHttpProxyOptions<D>(
  options: lark.HttpRequestOptions<D>,
  site: 'feishu' | 'lark',
  env: EnvLike,
): lark.HttpRequestOptions<D> {
  const targetUrl = options.url?.startsWith('http')
    ? options.url
    : `${feishuApiBaseUrl(site)}${options.url?.startsWith('/') ? '' : '/'}${options.url || ''}`;
  const proxyUrl = getProxyUrlForUrl(targetUrl, env);

  if (!proxyUrl) return options;

  const agent = createProxyAgent(proxyUrl);
  return {
    ...options,
    // Axios otherwise applies its own env proxy resolution on top of the agent.
    proxy: false,
    httpAgent: agent,
    httpsAgent: agent,
  } as lark.HttpRequestOptions<D>;
}

function buildHttpInstanceWithEnvProxy(
  site: 'feishu' | 'lark',
  env: EnvLike = process.env,
  baseHttpInstance: lark.HttpInstance = lark.defaultHttpInstance,
): lark.HttpInstance {
  const withProxy = <D>(options: lark.HttpRequestOptions<D>): lark.HttpRequestOptions<D> =>
    withHttpProxyOptions(options, site, env);

  return {
    request: (options: lark.HttpRequestOptions<unknown>) =>
      baseHttpInstance.request(withProxy(options)),
    get: (url: string, options: lark.HttpRequestOptions<unknown> = {}) =>
      baseHttpInstance.get(url, withProxy({ ...options, url, method: options.method || 'GET' })),
    delete: (url: string, options: lark.HttpRequestOptions<unknown> = {}) =>
      baseHttpInstance.delete(url, withProxy({ ...options, url, method: options.method || 'DELETE' })),
    head: (url: string, options: lark.HttpRequestOptions<unknown> = {}) =>
      baseHttpInstance.head(url, withProxy({ ...options, url, method: options.method || 'HEAD' })),
    options: (url: string, options: lark.HttpRequestOptions<unknown> = {}) =>
      baseHttpInstance.options(url, withProxy({ ...options, url, method: options.method || 'OPTIONS' })),
    post: (url: string, data?: unknown, options: lark.HttpRequestOptions<unknown> = {}) =>
      baseHttpInstance.post(url, data, withProxy({ ...options, url, data, method: options.method || 'POST' })),
    put: (url: string, data?: unknown, options: lark.HttpRequestOptions<unknown> = {}) =>
      baseHttpInstance.put(url, data, withProxy({ ...options, url, data, method: options.method || 'PUT' })),
    patch: (url: string, data?: unknown, options: lark.HttpRequestOptions<unknown> = {}) =>
      baseHttpInstance.patch(url, data, withProxy({ ...options, url, data, method: options.method || 'PATCH' })),
  } as lark.HttpInstance;
}

function buildWsClientOptions(
  appId: string,
  appSecret: string,
  domain: string | lark.Domain,
  site: 'feishu' | 'lark',
  env: EnvLike = process.env,
  httpInstance?: lark.HttpInstance,
): FeishuWsClientOptions {
  const options: FeishuWsClientOptions = {
    appId,
    appSecret,
    domain,
    httpInstance,
  };

  const proxyUrl = getWsProxyUrl(site, env);
  if (proxyUrl) {
    options.agent = new HttpsProxyAgent(proxyUrl);
  }

  return options;
}

function describeEnabledProxies(site: 'feishu' | 'lark', env: EnvLike = process.env): string[] {
  const descriptions: string[] = [];
  for (const target of feishuProxyTargets(site)) {
    const proxyUrl = getProxyUrlForUrl(target.url, env);
    if (proxyUrl) descriptions.push(`${target.label}=${maskProxyUrl(proxyUrl)}`);
  }
  return descriptions;
}

function truncateForCardLog(value: string, max = CARD_LOG_PREVIEW_MAX): string {
  const normalized = value.replace(/\s+/g, ' ').trim();
  if (normalized.length <= max) return normalized;
  return `${normalized.slice(0, Math.max(0, max - 1))}…`;
}

function shortHash(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex').slice(0, 12);
}

function summarizeTextForCardLog(value: string): Record<string, unknown> {
  return {
    payload_chars: value.length,
    payload_bytes: Buffer.byteLength(value, 'utf8'),
    payload_lines: value ? value.split(/\r\n|\r|\n/).length : 0,
    payload_hash: shortHash(value),
    payload_preview: truncateForCardLog(value),
  };
}

function collectCardJsonDiagnostics(value: unknown, stats: {
  elementIds: string[];
  names: string[];
  markdownPreviews: Array<{ elementId?: string; preview: string }>;
  callbackCount: number;
  markdownCount: number;
  buttonCount: number;
  formSubmitButtonCount: number;
}): void {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) collectCardJsonDiagnostics(item, stats);
    return;
  }

  const record = value as Record<string, unknown>;
  if (typeof record.element_id === 'string') stats.elementIds.push(record.element_id);
  if (typeof record.name === 'string') stats.names.push(record.name);
  if (record.tag === 'markdown') {
    stats.markdownCount += 1;
    if (typeof record.content === 'string' && stats.markdownPreviews.length < CARD_LOG_MARKDOWN_PREVIEW_LIMIT) {
      stats.markdownPreviews.push({
        elementId: typeof record.element_id === 'string' ? record.element_id : undefined,
        preview: truncateForCardLog(record.content, CARD_LOG_MARKDOWN_PREVIEW_MAX),
      });
    }
  }
  if (record.tag === 'button') stats.buttonCount += 1;
  if (record.tag === 'button' && record.form_action_type === 'submit') stats.formSubmitButtonCount += 1;
  if (typeof record.callback_data === 'string') stats.callbackCount += 1;
  for (const child of Object.values(record)) collectCardJsonDiagnostics(child, stats);
}

function summarizeCardJsonForLog(cardJson: string): Record<string, unknown> {
  const summary: Record<string, unknown> = summarizeTextForCardLog(cardJson);
  try {
    const parsed = JSON.parse(cardJson) as unknown;
    const stats = {
      elementIds: [] as string[],
      names: [] as string[],
      markdownPreviews: [] as Array<{ elementId?: string; preview: string }>,
      callbackCount: 0,
      markdownCount: 0,
      buttonCount: 0,
      formSubmitButtonCount: 0,
    };
    collectCardJsonDiagnostics(parsed, stats);
    summary.element_ids = [...new Set(stats.elementIds)];
    summary.element_names = [...new Set(stats.names)];
    summary.markdown_previews = stats.markdownPreviews.map((item) => ({
      element_id: item.elementId,
      preview: item.preview,
    }));
    summary.markdown_count = stats.markdownCount;
    summary.button_count = stats.buttonCount;
    summary.callback_count = stats.callbackCount;
    summary.form_submit_button_count = stats.formSubmitButtonCount;
  } catch (err) {
    summary.parse_error = err instanceof Error ? err.message : String(err);
  }
  return summary;
}

function summarizeCardJsonForCheckpoint(cardJson: string): Record<string, unknown> {
  const summary = summarizeCardJsonForLog(cardJson);
  const markdownPreviews = Array.isArray(summary.markdown_previews)
    ? summary.markdown_previews.map((item) => {
        const record = item as Record<string, unknown>;
        return {
          elementId: typeof record.element_id === 'string' ? record.element_id : undefined,
          preview: String(record.preview || ''),
        };
      })
    : [];
  return {
    chars: summary.payload_chars,
    bytes: summary.payload_bytes,
    lines: summary.payload_lines,
    sha256: summary.payload_hash,
    preview: summary.payload_preview,
    elementIds: summary.element_ids,
    names: summary.element_names,
    markdownPreviews,
    markdownCount: summary.markdown_count,
    buttonCount: summary.button_count,
    callbackCount: summary.callback_count,
    formSubmitButtonCount: summary.form_submit_button_count,
    ...(summary.parse_error ? { parseError: summary.parse_error } : {}),
  };
}

function createFeishuCardPerfStats(params: {
  now: number;
  createCardMs?: number | null;
  sendMessageMs?: number | null;
  initialPayloadBytes: number;
  initialComponentCount: number;
}): FeishuCardPerfStats {
  return {
    startedAt: params.now,
    createCardMs: params.createCardMs ?? null,
    sendMessageMs: params.sendMessageMs ?? null,
    initialPayloadBytes: params.initialPayloadBytes,
    initialComponentCount: params.initialComponentCount,
    flushAttempts: 0,
    flushSuccesses: 0,
    flushFailures: 0,
    flushTimeouts: 0,
    flushQueuedCount: 0,
    noopCount: 0,
    batchUpdateCount: 0,
    fullRefreshCount: 0,
    fullRefreshReasons: {},
    api: {},
    maxPayloadBytes: params.initialPayloadBytes,
    maxComponentCount: params.initialComponentCount,
    finalPayloadBytes: null,
    finalComponentCount: null,
    finalizeWaitMs: null,
    settingsMs: null,
    finalUpdateMs: null,
    backgroundFinalize: false,
  };
}

function recordFeishuCardApiPerf(
  perf: FeishuCardPerfStats,
  target: string,
  durationMs: number,
  phase: 'success' | 'timeout' | 'error',
): void {
  const stats = perf.api[target] || {
    count: 0,
    timeoutCount: 0,
    errorCount: 0,
    totalMs: 0,
    maxMs: 0,
  };
  stats.count += 1;
  stats.totalMs += durationMs;
  stats.maxMs = Math.max(stats.maxMs, durationMs);
  if (phase === 'timeout') {
    stats.timeoutCount += 1;
    perf.flushTimeouts += 1;
  } else if (phase === 'error') {
    stats.errorCount += 1;
  }
  perf.api[target] = stats;
}

function recordFeishuCardPayloadPerf(
  perf: FeishuCardPerfStats,
  payloadBytes: number,
  componentCount: number,
): void {
  perf.maxPayloadBytes = Math.max(perf.maxPayloadBytes, payloadBytes);
  perf.maxComponentCount = Math.max(perf.maxComponentCount, componentCount);
}

function summarizeFeishuCardPerfApi(perf: FeishuCardPerfStats): Array<{
  operation: string;
  count: number;
  timeout_count: number;
  error_count: number;
  total_ms: number;
  max_ms: number;
  avg_ms: number;
}> {
  return Object.entries(perf.api)
    .map(([operation, stats]) => ({
      operation,
      count: stats.count,
      timeout_count: stats.timeoutCount,
      error_count: stats.errorCount,
      total_ms: stats.totalMs,
      max_ms: stats.maxMs,
      avg_ms: stats.count > 0 ? Math.round(stats.totalMs / stats.count) : 0,
    }))
    .sort((left, right) => right.total_ms - left.total_ms)
    .slice(0, 12);
}

const REAL_E2E_STREAM_CARD_CHECKPOINT_ENV = 'CODELARK_REAL_FEISHU_E2E_STREAM_CARD_CHECKPOINTS';
const REAL_E2E_STREAM_CARD_CHECKPOINT_PREFIX = '[real-feishu-e2e:stream-card-checkpoint] ';
const LOG_FEISHU_REQUEST_START_ENV = 'CODELARK_LOG_FEISHU_REQUEST_START';

function collectCardJsonMarkdownTexts(value: unknown, texts: string[] = []): string[] {
  if (!value || typeof value !== 'object') return texts;
  if (Array.isArray(value)) {
    for (const item of value) collectCardJsonMarkdownTexts(item, texts);
    return texts;
  }
  const record = value as Record<string, unknown>;
  if (record.tag === 'markdown' && typeof record.content === 'string') {
    texts.push(record.content);
  }
  for (const child of Object.values(record)) collectCardJsonMarkdownTexts(child, texts);
  return texts;
}

interface RealE2eToolPanelFenceSummary {
  language: string;
  chars: number;
  lines: number;
  closed: boolean;
}

interface RealE2eToolPanelSummary {
  elementId: string;
  title: string;
  detailChars: number;
  detailLines: number;
  nestedPanelCount: number;
  fences: RealE2eToolPanelFenceSummary[];
  forbiddenEnvelopeTexts: string[];
}

interface RealE2eToolGroupSummary {
  elementId: string;
  title: string;
  innerPanelCount: number;
}

function collectFencedBlockSummaries(markdown: string): RealE2eToolPanelFenceSummary[] {
  const summaries: RealE2eToolPanelFenceSummary[] = [];
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  let active: { language: string; content: string[] } | null = null;
  for (const line of lines) {
    const opener: RegExpMatchArray | null = active === null ? line.match(/^```([^`]*)$/) : null;
    if (opener) {
      active = { language: opener[1]!.trim(), content: [] };
      continue;
    }
    if (active && /^```\s*$/.test(line)) {
      const content = active.content.join('\n');
      summaries.push({
        language: active.language,
        chars: Array.from(content).length,
        lines: active.content.length,
        closed: true,
      });
      active = null;
      continue;
    }
    if (active) active.content.push(line);
  }
  if (active) {
    const content = active.content.join('\n');
    summaries.push({
      language: active.language,
      chars: Array.from(content).length,
      lines: active.content.length,
      closed: false,
    });
  }
  return summaries;
}

function countNestedCollapsiblePanels(value: unknown): number {
  if (!value || typeof value !== 'object') return 0;
  if (Array.isArray(value)) {
    let count = 0;
    for (const child of value) count += countNestedCollapsiblePanels(child);
    return count;
  }
  const record = value as Record<string, unknown>;
  let count = record.tag === 'collapsible_panel' ? 1 : 0;
  for (const child of Object.values(record)) count += countNestedCollapsiblePanels(child);
  return count;
}

function collectRealE2eToolPanelSummaries(value: unknown, summaries: RealE2eToolPanelSummary[] = []): RealE2eToolPanelSummary[] {
  if (!value || typeof value !== 'object') return summaries;
  if (Array.isArray(value)) {
    for (const child of value) collectRealE2eToolPanelSummaries(child, summaries);
    return summaries;
  }
  const record = value as Record<string, unknown>;
  const elementId = typeof record.element_id === 'string' ? record.element_id : '';
  if (record.tag === 'collapsible_panel' && /^(?:stream_tool_\d+|st_\d+_t_\d+)$/.test(elementId)) {
    const header = record.header && typeof record.header === 'object'
      ? record.header as Record<string, unknown>
      : {};
    const titleValue = header.title && typeof header.title === 'object'
      ? (header.title as Record<string, unknown>).content
      : '';
    const title = typeof titleValue === 'string' ? titleValue : '';
    const isToolGroup = /^stream_tool_\d+$/.test(elementId) && /^工具调用\s*·/u.test(title);
    if (!isToolGroup) {
      const detailMarkdown = collectCardJsonMarkdownTexts(record.elements).join('\n\n');
      const envelopeCandidates = ['Script completed', 'Script running', 'Script failed', 'Wall time', 'Chunk ID', 'Original token count', 'Success', 'Completed', '长输出'];
      summaries.push({
        elementId,
        title,
        detailChars: Array.from(detailMarkdown).length,
        detailLines: detailMarkdown ? detailMarkdown.split('\n').length : 0,
        nestedPanelCount: countNestedCollapsiblePanels(record.elements),
        fences: collectFencedBlockSummaries(detailMarkdown),
        forbiddenEnvelopeTexts: envelopeCandidates.filter((candidate) => detailMarkdown.includes(candidate)),
      });
    }
  }
  for (const child of Object.values(record)) collectRealE2eToolPanelSummaries(child, summaries);
  return summaries;
}

function collectRealE2eToolGroupSummaries(value: unknown, summaries: RealE2eToolGroupSummary[] = []): RealE2eToolGroupSummary[] {
  if (!value || typeof value !== 'object') return summaries;
  if (Array.isArray(value)) {
    for (const child of value) collectRealE2eToolGroupSummaries(child, summaries);
    return summaries;
  }
  const record = value as Record<string, unknown>;
  const elementId = typeof record.element_id === 'string' ? record.element_id : '';
  if (record.tag === 'collapsible_panel' && /^stream_tool_\d+$/.test(elementId)) {
    const header = record.header && typeof record.header === 'object'
      ? record.header as Record<string, unknown>
      : {};
    const titleValue = header.title && typeof header.title === 'object'
      ? (header.title as Record<string, unknown>).content
      : '';
    const title = typeof titleValue === 'string' ? titleValue : '';
    if (/^工具调用\s*·/u.test(title)) {
      const children = Array.isArray(record.elements) ? record.elements : [];
      summaries.push({
        elementId,
        title,
        innerPanelCount: children.filter((child) => (
          child && typeof child === 'object' && /^st_\d+_t_\d+$/.test(String((child as Record<string, unknown>).element_id || ''))
        )).length,
      });
    }
  }
  for (const child of Object.values(record)) collectRealE2eToolGroupSummaries(child, summaries);
  return summaries;
}

function emitRealE2eStreamCardCheckpoint(params: {
  kind: 'create' | 'refresh' | 'element' | 'final';
  streamKey: string;
  chatId?: string;
  cardId?: string;
  elementId?: string;
  status?: string;
  sequence?: number;
  cardJson?: string;
  markdownTexts?: string[];
}): void {
  if (process.env[REAL_E2E_STREAM_CARD_CHECKPOINT_ENV] !== '1') return;
  try {
    const parsed = params.cardJson ? JSON.parse(params.cardJson) as unknown : null;
    const parsedCard = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
    const parsedHeader = parsedCard.header && typeof parsedCard.header === 'object' && !Array.isArray(parsedCard.header)
      ? parsedCard.header as Record<string, unknown>
      : {};
    const parsedHeaderTitle = parsedHeader.title && typeof parsedHeader.title === 'object' && !Array.isArray(parsedHeader.title)
      ? (parsedHeader.title as Record<string, unknown>).content
      : undefined;
    const headerTags = Array.isArray(parsedHeader.text_tag_list)
      ? parsedHeader.text_tag_list.flatMap((item) => {
          if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
          const text = (item as Record<string, unknown>).text;
          if (!text || typeof text !== 'object' || Array.isArray(text)) return [];
          const content = (text as Record<string, unknown>).content;
          return typeof content === 'string' ? [content] : [];
        })
      : [];
    const markdownTexts = (params.markdownTexts || (parsed ? collectCardJsonMarkdownTexts(parsed) : []))
      .map((text) => truncateForCardLog(text, 1000));
    const cardSummary = params.cardJson ? summarizeCardJsonForCheckpoint(params.cardJson) : {};
    const toolPanels = parsed ? collectRealE2eToolPanelSummaries(parsed) : [];
    const toolGroups = parsed ? collectRealE2eToolGroupSummaries(parsed) : [];
    console.log(`${REAL_E2E_STREAM_CARD_CHECKPOINT_PREFIX}${JSON.stringify({
      kind: params.kind,
      streamKey: params.streamKey,
      ...(params.chatId ? { chatId: params.chatId } : {}),
      ...(params.cardId ? { cardId: params.cardId } : {}),
      ...(params.elementId ? { elementId: params.elementId } : {}),
      ...(params.status ? { status: params.status } : {}),
      ...(typeof params.sequence === 'number' ? { sequence: params.sequence } : {}),
      ...(typeof parsedHeaderTitle === 'string' ? { headerTitle: parsedHeaderTitle } : {}),
      headerTags,
      ...cardSummary,
      markdownTexts,
      toolGroups,
      toolPanels,
    })}`);
  } catch (err) {
    console.warn('[feishu-adapter] Failed to emit real E2E stream card checkpoint:', err instanceof Error ? err.message : err);
  }
}

function summarizeFeishuResponseForLog(result: unknown): string | undefined {
  if (!result || typeof result !== 'object') return undefined;
  const record = result as Record<string, unknown>;
  const parts: string[] = [];

  if (typeof record.code !== 'undefined') parts.push(`code=${String(record.code)}`);
  if (typeof record.msg !== 'undefined') parts.push(`msg=${truncateForCardLog(String(record.msg), 120)}`);
  if (typeof record.request_id !== 'undefined') parts.push(`request_id=${String(record.request_id)}`);

  const data = record.data;
  if (data && typeof data === 'object') {
    const dataRecord = data as Record<string, unknown>;
    for (const key of ['message_id', 'card_id', 'reaction_id', 'image_key', 'file_key']) {
      if (typeof dataRecord[key] !== 'undefined') parts.push(`${key}=${String(dataRecord[key])}`);
    }
  }

  return parts.length > 0 ? parts.join(', ') : undefined;
}

function summarizeFeishuResponseFields(result: unknown): Record<string, unknown> {
  if (!result || typeof result !== 'object') return {};
  const record = result as Record<string, unknown>;
  const fields: Record<string, unknown> = {};

  if (typeof record.code !== 'undefined') fields.code = record.code;
  if (typeof record.msg !== 'undefined') fields.response_msg = truncateForCardLog(String(record.msg), 120);
  if (typeof record.request_id !== 'undefined') fields.request_id = String(record.request_id);

  const data = record.data;
  if (data && typeof data === 'object') {
    const dataRecord = data as Record<string, unknown>;
    for (const key of ['message_id', 'card_id', 'reaction_id', 'image_key', 'file_key']) {
      if (typeof dataRecord[key] !== 'undefined') fields[key] = String(dataRecord[key]);
    }
  }

  return fields;
}

function feishuApiErrorFromResponse(result: unknown, target: string): Error | null {
  if (!result || typeof result !== 'object') return null;
  const record = result as Record<string, unknown>;
  if (typeof record.code === 'undefined' || record.code === 0) return null;
  const msg = typeof record.msg === 'string' && record.msg.trim() ? `, msg=${record.msg.trim()}` : '';
  return new Error(`Feishu API error for ${target}: code=${String(record.code)}${msg}`);
}

function assertFeishuApiOk(result: unknown, target: string): void {
  const error = feishuApiErrorFromResponse(result, target);
  if (error) throw error;
}

function isFeishuCardElementLimitError(error: unknown): boolean {
  const code = error && typeof error === 'object'
    ? (error as Record<string, unknown>).code
    : undefined;
  if (code === 300305 || code === 300315 || code === '300305' || code === '300315') {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error || '');
  return /(?:code=|code:\s*)3003(?:05|15)\b/.test(message)
    || /\belement exceeds the limit\b/i.test(message);
}

function isFeishuCardStreamingExpiredError(error: unknown): boolean {
  const code = error && typeof error === 'object' ? (error as Record<string, unknown>).code : undefined;
  const message = error instanceof Error ? error.message : String((error as { msg?: string })?.msg || error || '');
  return code === 300309 || code === '300309'
    || /(?:code=|code:\s*)300309\b|card streaming timeout|streaming mode is closed/i.test(message);
}

function isFeishuCardPayloadLimitError(error: unknown): boolean {
  if (isFeishuCardStreamingExpiredError(error)) return false;
  const code = error && typeof error === 'object'
    ? (error as Record<string, unknown>).code
    : undefined;
  if ([200850, 200860, '200850', '200860'].includes(code as number | string)) return true;
  const message = error instanceof Error ? error.message : String(error || '');
  return /(?:code=|code:\s*)2008(?:50|60)\b/.test(message);
}

function isFeishuCardInvalidError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error || '');
  return /\bcardid is invalid\b/i.test(message)
    || /\bcard[_\s-]?id\b.*\binvalid\b/i.test(message)
    || /\binvalid\b.*\bcard[_\s-]?id\b/i.test(message);
}

function countCardMarkdownElements(value: unknown): number {
  if (!value || typeof value !== 'object') return 0;
  if (Array.isArray(value)) {
    return value.reduce<number>((count, item) => count + countCardMarkdownElements(item), 0);
  }
  const record = value as Record<string, unknown>;
  const selfCount = record.tag === 'markdown' ? 1 : 0;
  return Object.values(record).reduce<number>((count, child) => count + countCardMarkdownElements(child), selfCount);
}

function measureStreamingCardPayload(body: Record<string, unknown>): StreamingCardPayloadStats {
  const json = JSON.stringify(body);
  return {
    payloadBytes: Buffer.byteLength(json, 'utf8'),
    payloadChars: json.length,
    markdownCount: countCardMarkdownElements(body),
  };
}

function describeStreamingCardPayloadPressure(payload: StreamingCardPayloadStats): string | null {
  if (payload.payloadBytes >= STREAMING_CARD_PAYLOAD_BYTES_LIMIT) return 'payload_bytes';
  if (payload.markdownCount >= STREAMING_CARD_MARKDOWN_COUNT_LIMIT) return 'markdown_count';
  return null;
}

function buildStreamingCardBody(
  content: string,
  tasksText: string,
  statusText: string,
  tools: ToolCallInfo[] = [],
  actionRows: FeishuCardActionButton[][] = [],
  chatId?: string,
  metadata: StructuredStreamingUiMetadata = {},
  historyItems?: StreamingHistoryItem[],
): Record<string, unknown> {
  const normalizedMetadata = normalizeStreamMetadata(metadata);
  const elements: Array<Record<string, unknown>> = [];
  elements.push(...buildMetadataTagElements(normalizedMetadata));
  elements.push(
    ...(historyItems
      ? buildStreamingHistoryElementsFromItems(content, historyItems, 'streaming_content')
      : buildStreamingRunningHistoryElements(content, tools, 'streaming_content')),
    {
      tag: 'markdown',
      content: tasksText,
      text_align: 'left',
      text_size: 'normal',
      element_id: 'streaming_tasks',
    },
    {
      tag: 'markdown',
      content: statusText,
      text_align: 'left',
      text_size: 'notation',
      element_id: 'streaming_status',
    },
  );
  const actionElements = buildCardActionElements(actionRows, chatId);
  if (actionElements.length > 0) {
    elements.push({ tag: 'hr' }, ...actionElements);
  }

  const header = buildCardTitleHeader(normalizedMetadata, { tagElementPrefix: 'streaming_tag' });
  return {
    schema: '2.0',
    config: {
      streaming_mode: true,
      wide_screen_mode: true,
      summary: { content: '思考中...' },
    },
    ...(header ? { header } : {}),
    body: {
      elements,
    },
  };
}

function countFeishuCardComponents(value: unknown): number {
  if (!value || typeof value !== 'object') return 0;
  if (Array.isArray(value)) {
    return value.reduce((count, item) => count + countFeishuCardComponents(item), 0);
  }
  const record = value as Record<string, unknown>;
  let count = typeof record.tag === 'string' && record.tag.trim() ? 1 : 0;
  if (record.tag === 'markdown' && typeof record.content === 'string') {
    const tables = findMarkdownMathTables(record.content).filter(mathTableNeedsImage);
    const formulas = findMarkdownFormulas(record.content).filter(formula => formulaInlineMarkdown(formula) === null
      && !tables.some(table => formula.start >= table.start && formula.end <= table.end)).length;
    if (formulas || tables.length) count += 3 * (formulas + tables.length) + 2; // Each table becomes one image, not one image per cell formula.
  }
  for (const child of Object.values(record)) {
    count += countFeishuCardComponents(child);
  }
  return count;
}

function countStreamingUpdateComponentDelta(update: { kind: 'content' | 'create' | 'patch'; element?: Record<string, unknown> }): number {
  return update.kind === 'create' && update.element ? countFeishuCardComponents(update.element) : 0;
}

function buildStreamingCardRender(params: {
  content: string;
  tasksText: string;
  statusText: string;
  tools: ToolCallInfo[];
  actionRows: FeishuCardActionButton[][];
  chatId?: string;
  metadata?: StructuredStreamingUiMetadata;
  historyItems?: StreamingHistoryItem[];
  historyItemOffset?: number;
  historyToolCallOffset?: number;
  historyTextOffset?: number;
  toolCallOffset?: number;
  maxComponents?: number;
  payloadBytesLimit?: number;
  splitOnUserInput?: boolean;
}): StreamingCardRenderResult {
  const historyItemOffset = Math.max(0, params.historyItemOffset || 0);
  const historyToolCallOffset = Math.max(0, params.historyToolCallOffset || 0);
  let toolCallOffset = Math.max(0, params.toolCallOffset || 0);
  const maxComponents = Math.max(1, params.maxComponents || STREAMING_CARD_COMPONENT_LIMIT);

  const render = (historyItems: StreamingHistoryItem[] | undefined, tools = params.tools.slice(toolCallOffset)) => {
    const body = buildStreamingCardBody(params.content, params.tasksText, params.statusText,
      tools, params.actionRows, params.chatId, params.metadata, historyItems);
    return { body, componentCount: countFeishuCardComponents(body), historyItems, tools };
  };
  // 容量探测与实际渲染使用相同的分页规则。
  if (params.historyItems) {
    const page = buildHistoryPage(params.historyItems, {
      historyItemOffset, historyToolCallOffset, historyTextOffset: params.historyTextOffset,
    }, (items) => {
      if (maxComponents === Number.MAX_SAFE_INTEGER) return true;
      const candidate = render(items);
      // 为最终状态、任务标签和续接提示预留容量。
      const payload = measureStreamingCardPayload(candidate.body);
      return candidate.componentCount <= maxComponents
        && payload.payloadBytes < (params.payloadBytesLimit || STREAMING_CARD_PAYLOAD_BYTES_LIMIT) - STREAMING_CARD_FOOTER_RESERVE_BYTES
        && payload.markdownCount < STREAMING_CARD_MARKDOWN_COUNT_LIMIT;
    }, params.splitOnUserInput);
    return { ...render(page.items), historyItemOffset, historyToolCallOffset,
      historyTextOffset: params.historyTextOffset || 0, toolCallOffset, next: page.next, hasMore: page.hasMore };
  }
  let result = render(undefined);
  // 无结构化历史的旧调用方仍使用原有工具列表裁剪规则。
  while (!params.historyItems && result.componentCount > maxComponents && toolCallOffset < params.tools.length) {
    toolCallOffset += 1;
    result = render(undefined);
  }
  return { ...result, historyItemOffset, historyToolCallOffset, toolCallOffset };
}

function renderedForkSource(render: StreamingCardRenderResult): HistoryForkSource | undefined {
  // A partial native record cannot be resumed without importing undisplayed content.
  if (render.next?.historyTextOffset || render.next?.historyToolCallOffset) return undefined;
  return render.historyItems?.findLast((item) => item.forkSource)?.forkSource;
}

function extractTerminalContextUsage(statusText: string | null | undefined): string {
  const parts = (statusText || '').split(/\s*·\s*|[，,\n]/).map((part) => part.trim()).filter(Boolean);
  const current = parts.find((part) => /^Context\s+\d+(?:\.\d+)?k\(\d+%\)$/u.test(part));
  if (current) return current;
  const legacy = parts.find((part) => /^\d+(?:\.\d+)?k\(\d+%\)$/u.test(part));
  return legacy ? `Context ${legacy}` : '';
}

function extractTerminalLastResponse(statusText: string | null | undefined): string {
  const parts = (statusText || '').split(/\s*·\s*|[\n]/).map((part) => part.trim()).filter(Boolean);
  const value = parts.find((part) => /^上次响应(?:距今)?\s+/u.test(part));
  return value?.replace(/^上次响应距今\s+/u, '上次响应 ') || '';
}

function extractTerminalLastIo(statusText: string | null | undefined): string {
  const parts = (statusText || '').split(/\s*·\s*|[，,\n]/).map((part) => part.trim()).filter(Boolean);
  return parts.find((part) => /^[↑↓]\d+(?:\.\d+)?k(?:\s+[↑↓]\d+(?:\.\d+)?k)?$/u.test(part)) || '';
}

function resolveTerminalContextUsage(state: Pick<FeishuCardState, 'terminalContextUsageText' | 'pendingStatusText'>): string {
  return state.terminalContextUsageText || extractTerminalContextUsage(state.pendingStatusText);
}

function resolveTerminalLastResponse(state: Pick<FeishuCardState, 'terminalLastResponseText' | 'pendingStatusText'>): string {
  return state.terminalLastResponseText || extractTerminalLastResponse(state.pendingStatusText);
}

function resolveTerminalLastIo(state: Pick<FeishuCardState, 'terminalLastIoText' | 'pendingStatusText'>): string {
  return state.terminalLastIoText || extractTerminalLastIo(state.pendingStatusText);
}

function extractTerminalErrorStatus(statusText: string | null | undefined): string {
  for (const line of (statusText || '').split(/\r?\n/)) {
    const match = line.trim().match(/^(?:当前步骤：)?(❌\s*.+)$/u);
    if (match?.[1]) return match[1].trim();
  }
  return '';
}

function toolGroupSnapshotSignature(tools: ToolCallInfo[]): string {
  return JSON.stringify(tools);
}

function buildRenderedToolSnapshots(tools: ToolCallInfo[]): Record<string, string> {
  return tools.length > 0 ? { stream_tool_1: toolGroupSnapshotSignature(tools) } : {};
}

function buildRenderedToolEventCounts(tools: ToolCallInfo[]): Record<string, number> {
  return tools.length > 0 ? { stream_tool_1: tools.length } : {};
}

function buildRenderedHistoryToolSnapshots(items: StreamingHistoryItem[] | undefined): Record<string, string> {
  const snapshots: Record<string, string> = {};
  let panelIndex = 0;
  for (const item of items || []) {
    if (item.type !== 'tool_panel') continue;
    panelIndex += 1;
    snapshots[`stream_tool_${panelIndex}`] = toolGroupSnapshotSignature(item.tools);
  }
  return snapshots;
}

function buildRenderedHistoryToolEventCounts(items: StreamingHistoryItem[] | undefined): Record<string, number> {
  const counts: Record<string, number> = {};
  let panelIndex = 0;
  for (const item of items || []) {
    if (item.type !== 'tool_panel') continue;
    panelIndex += 1;
    counts[`stream_tool_${panelIndex}`] = item.tools.length;
  }
  return counts;
}

function renderedStreamingToolCount(state: FeishuCardState): number {
  return state.renderedToolEventCounts.stream_tool_1 || 0;
}

function renderedHistoryContinuationCursor(
  state: FeishuCardState,
): HistoryPageCursor {
  if (state.renderedPageHasMore && state.renderedPageNext) return state.renderedPageNext;
  if (state.renderedHistoryItemCount === 0) return { historyItemOffset: state.historyItemOffset, historyToolCallOffset: state.historyToolCallOffset };
  const lastItemOffset = Math.max(0, state.historyItems.length - 1);
  const renderedItemCount = Math.max(1, state.renderedHistoryItemCount);
  const lastRenderedItemOffset = Math.min(
    state.historyItemOffset + renderedItemCount - 1,
    lastItemOffset,
  );
  const nextItemOffset = Math.min(
    state.historyItemOffset + renderedItemCount,
    lastItemOffset,
  );
  const nextItem = state.historyItems[nextItemOffset];
  if (nextItemOffset !== lastRenderedItemOffset || nextItem?.type !== 'tool_panel') {
    return { historyItemOffset: nextItemOffset, historyToolCallOffset: 0 };
  }

  const panelIndex = state.historyItems
    .slice(state.historyItemOffset, nextItemOffset + 1)
    .filter((item) => item.type === 'tool_panel')
    .length;
  const renderedVisibleToolCount = state.renderedToolEventCounts[`stream_tool_${panelIndex}`] || 0;
  const currentToolOffset = nextItemOffset === state.historyItemOffset
    ? state.historyToolCallOffset
    : 0;
  const nextToolOffset = Math.min(
    currentToolOffset + Math.max(1, renderedVisibleToolCount),
    Math.max(0, nextItem.tools.length - 1),
  );
  return {
    historyItemOffset: nextItemOffset,
    historyToolCallOffset: nextToolOffset,
  };
}

function historyCursorAdvanced(
  state: FeishuCardState,
  cursor: HistoryPageCursor,
): boolean {
  return cursor.historyItemOffset > state.historyItemOffset
    || (
      cursor.historyItemOffset === state.historyItemOffset
      && (cursor.historyToolCallOffset > state.historyToolCallOffset
        || (cursor.historyToolCallOffset === state.historyToolCallOffset
          && (cursor.historyTextOffset || 0) > (state.historyTextOffset || 0)))
    );
}

function visibleStreamingToolCalls(state: FeishuCardState): ToolCallInfo[] {
  return state.toolCalls.slice(state.toolCallOffset);
}

function buildStreamingRunningHistoryElements(
  content: string,
  tools: ToolCallInfo[] = [],
  elementId = 'streaming_content',
): Array<Record<string, unknown>> {
  return buildStreamingHistoryElements(content, tools, elementId);
}

function buildStreamingHistoryRenderState(
  content: string,
  tools: ToolCallInfo[] = [],
  elementId = 'streaming_content',
  historyItems?: StreamingHistoryItem[],
): StreamingHistoryRenderState {
  const elements = historyItems
    ? buildStreamingHistoryElementsFromItems(content, historyItems, elementId)
    : buildStreamingRunningHistoryElements(content, tools, elementId);
  const historyPanel = elements.find((element) => element.element_id === 'stream_history');
  const historyChildren = Array.isArray(historyPanel?.elements)
    ? historyPanel.elements as Array<Record<string, unknown>>
    : [];
  const elementIds: string[] = [];
  const elementJson: Record<string, string> = {};
  const elementsById: Record<string, Record<string, unknown>> = {};
  for (const element of historyChildren) {
    const elementIdValue = typeof element.element_id === 'string' ? element.element_id.trim() : '';
    if (!elementIdValue) continue;
    elementIds.push(elementIdValue);
    elementJson[elementIdValue] = JSON.stringify(element);
    elementsById[elementIdValue] = element;
  }
  return {
    elementIds,
    elementJson,
    elementsById,
    toolSnapshots: historyItems ? buildRenderedHistoryToolSnapshots(historyItems) : {},
    toolEventCounts: historyItems ? buildRenderedHistoryToolEventCounts(historyItems) : {},
  };
}

function buildStreamingToolAppendOperations(
  state: FeishuCardState,
  desired: StreamingHistoryRenderState,
  tools: ToolCallInfo[],
): StreamingHistoryAppendPlan {
  if (tools.length === 0) return { operations: [], requiresFullRefresh: false };
  const elementId = 'stream_tool_1';
  const element = desired.elementsById[elementId];
  const elementJson = desired.elementJson[elementId];
  if (!element || !elementJson) return { operations: [], requiresFullRefresh: true };
  const snapshot = toolGroupSnapshotSignature(tools);
  if (!state.renderedToolSnapshots[elementId]) {
    return {
      operations: [{
        kind: 'create',
        elementId,
        targetElementId: 'stream_history',
        element,
        elementJson,
        snapshot,
        eventCount: tools.length,
      }],
      requiresFullRefresh: false,
    };
  }
  return {
    operations: [],
    requiresFullRefresh: state.renderedToolSnapshots[elementId] !== snapshot,
  };
}

/** Only patch panel decoration and markdown contents. Never send `expanded`
 * or replace an existing panel's children, so an open panel stays open. Each
 * operation records its own intermediate shadow for retries after partial success.
 */
function buildPanelUpdateOperations(
  previousJson: string,
  desired: Record<string, any>,
  snapshot?: string,
): StreamingHistoryAppendOperation[] | null {
  const current = JSON.parse(previousJson) as Record<string, any>;
  const operations: StreamingHistoryAppendOperation[] = [];
  const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);
  const omit = (element: Record<string, any>, keys: string[]) => Object.fromEntries(Object.entries(element).filter(([key]) => !keys.includes(key)));
  const groupId = desired.element_id as string;
  const push = (operation: Omit<StreamingHistoryAppendOperation, 'elementJson'>) => {
    operations.push({ ...operation, historyElementId: groupId, preservesPanelState: true,
      elementJson: JSON.stringify(current), eventCount: current.elements.length });
  };
  const patchDecoration = (before: Record<string, any>, after: Record<string, any>) => {
    if (!same(omit(before, ['header', 'border', 'elements']), omit(after, ['header', 'border', 'elements']))) return false;
    const partialElement: Record<string, unknown> = {};
    for (const key of ['header', 'border']) {
      if (same(before[key], after[key])) continue;
      if (!(key in after)) return false; // Deletion needs an explicit schema-aware operation.
      partialElement[key] = after[key];
    }
    if (Object.keys(partialElement).length) {
      Object.assign(before, partialElement);
      push({ kind: 'patch', elementId: before.element_id, targetElementId: before.element_id,
        element: after, partialElement });
    }
    return true;
  };
  if (current.tag !== 'collapsible_panel' || desired.tag !== current.tag
    || !Array.isArray(current.elements) || !Array.isArray(desired.elements)
    || current.elements.length > desired.elements.length) return null;
  for (let i = 0; i < desired.elements.length; i++) {
    const after = desired.elements[i];
    const before = current.elements[i];
    if (after?.tag === 'markdown') {
      if (!after.element_id || !before || !same(omit(before, ['content']), omit(after, ['content']))) return null;
      if (!same(before, after)) {
        current.elements[i] = after;
        push({ kind: 'content', elementId: after.element_id, targetElementId: after.element_id,
          element: after, content: after.content });
      }
      continue;
    }
    if (!after?.element_id || after.tag !== 'collapsible_panel') return null;
    if (!before) {
      current.elements.push(after);
      push({ kind: 'create', elementId: after.element_id, targetElementId: groupId, element: after });
      continue;
    }
    if (before.element_id !== after.element_id || !Array.isArray(before.elements)
      || !Array.isArray(after.elements) || before.elements.length !== after.elements.length) return null;
    if (!patchDecoration(before, after)) return null;
    for (let j = 0; j < after.elements.length; j++) {
      const previousDetail = before.elements[j];
      const detail = after.elements[j];
      if (!detail?.element_id || detail.tag !== 'markdown'
        || !same(omit(previousDetail, ['content']), omit(detail, ['content']))) return null;
      if (same(previousDetail, detail)) continue;
      before.elements[j] = detail;
      push({ kind: 'content', elementId: detail.element_id, targetElementId: detail.element_id,
        element: detail, content: detail.content });
    }
  }
  // Update the group header count only after new child panels exist, so a mid-batch rollover
  // never freezes a source card whose header claims more tools than it rendered.
  if (!patchDecoration(current, desired)) return null;
  if (!same(current, desired)) return null;
  if (operations.length && snapshot) operations.at(-1)!.snapshot = snapshot;
  return operations;
}

function buildStreamingHistoryAppendOperations(
  state: FeishuCardState,
  desired: StreamingHistoryRenderState,
  canPatchPanels: boolean,
): StreamingHistoryAppendPlan {
  const operations: StreamingHistoryAppendOperation[] = [];
  const existingIds = state.renderedHistoryElementIds;
  if (
    existingIds.length > desired.elementIds.length
    || existingIds.some((elementId, index) => desired.elementIds[index] !== elementId)
  ) {
    return { operations: [], requiresFullRefresh: true };
  }

  for (const elementId of desired.elementIds) {
    const element = desired.elementsById[elementId];
    const elementJson = desired.elementJson[elementId];
    if (!element || !elementJson) continue;

    if (!state.renderedHistoryElementJson[elementId]) {
      const snapshot = desired.toolSnapshots[elementId];
      const eventCount = desired.toolEventCounts[elementId];
      operations.push({
        kind: 'create',
        elementId,
        targetElementId: 'stream_history',
        element,
        elementJson,
        ...(snapshot ? { snapshot } : {}),
        ...(eventCount ? { eventCount } : {}),
        ...(element.tag === 'collapsible_panel' ? { preservesPanelState: true } : {}),
      });
      continue;
    }

    if (state.renderedHistoryElementJson[elementId] === elementJson) continue;
    const markdownContent = markdownElementContent(element);
    if (markdownContent !== null) {
      operations.push({
        kind: 'content',
        elementId,
        targetElementId: elementId,
        element,
        elementJson,
        content: markdownContent,
      });
      continue;
    }

    if (element.tag !== 'collapsible_panel') {
      return { operations: [], requiresFullRefresh: true };
    }

    const panelUpdates = canPatchPanels
      ? buildPanelUpdateOperations(state.renderedHistoryElementJson[elementId]!, element, desired.toolSnapshots[elementId])
      : null;
    if (!panelUpdates) return { operations: [], requiresFullRefresh: true };
    operations.push(...panelUpdates);
  }
  return { operations, requiresFullRefresh: false };
}

function markdownElementContent(element: Record<string, unknown> | undefined): string | null {
  if (element?.tag !== 'markdown') return null;
  return typeof element.content === 'string' ? element.content : '';
}

function streamingUpdateTouchesUserText(update: Pick<StreamingUpdateOperation, 'content' | 'element'>): boolean {
  const content = typeof update.content === 'string'
    ? update.content
    : markdownElementContent(update.element);
  return typeof content === 'string' && /^\s*\*\*用户\*\*：/.test(content);
}

function streamingUpdatesHaveBatchUpdateCandidate(updates: Array<Pick<StreamingUpdateOperation, 'kind'>>): boolean {
  for (let index = 0; index < updates.length; index += 1) {
    const update = updates[index]!;
    if (update.kind !== 'create' && update.kind !== 'patch') continue;
    const batchableUpdates: Array<Pick<StreamingUpdateOperation, 'kind'>> = [];
    for (let batchIndex = index; batchIndex < updates.length; batchIndex += 1) {
      const item = updates[batchIndex]!;
      if (item.kind !== 'create' && item.kind !== 'patch') break;
      batchableUpdates.push(item);
    }
    if (
      batchableUpdates.length > 1
      || batchableUpdates.some((item) => item.kind === 'patch')
    ) {
      return true;
    }
    index += batchableUpdates.length - 1;
  }
  return false;
}

function streamingHistorySignature(items: StreamingHistoryItem[]): string {
  return JSON.stringify(items.map((item) => {
    if (item.type === 'markdown') {
      return ['markdown', item.role, item.content, item.elementId || '', item.collapseTitle || ''];
    }
    if (item.type === 'runtime_notice') {
      return [
        'runtime_notice',
        item.notice.level,
        item.notice.title,
        item.notice.message,
        item.notice.source || '',
        item.elementId || '',
      ];
    }
    if (item.type === 'agent_message_sent') {
      return [
        'agent_message_sent',
        item.event.targetChatName,
        item.event.messageText,
        item.elementId || '',
      ];
    }
    return ['tool_panel', item.tools.map((tool) => [
      tool.id,
      tool.name,
      tool.status,
      tool.input || '',
      tool.output || '',
      JSON.stringify(tool.detail || null),
    ])];
  }));
}

function mergeInjectedStreamingHistoryItems(
  canonicalItems: StreamingHistoryItem[],
  injectedItems: InjectedStreamingHistoryItem[],
): StreamingHistoryItem[] {
  const canonical = canonicalItems.filter((item) => item.type !== 'agent_message_sent');
  if (injectedItems.length === 0) return canonical;

  const buckets = new Map<number, StreamingHistoryItem[]>();
  for (const injected of injectedItems) {
    const anchor = Math.max(0, Math.min(injected.afterCanonicalItemCount, canonical.length));
    const bucket = buckets.get(anchor) || [];
    bucket.push(injected.item);
    buckets.set(anchor, bucket);
  }

  const merged: StreamingHistoryItem[] = [...(buckets.get(0) || [])];
  canonical.forEach((item, index) => {
    merged.push(item, ...(buckets.get(index + 1) || []));
  });
  return merged;
}

function renderedHistoryMatchesDesired(
  state: FeishuCardState,
  desired: StreamingHistoryRenderState,
): boolean {
  if (state.renderedHistoryElementIds.length !== desired.elementIds.length) return false;
  return desired.elementIds.every((elementId, index) =>
    state.renderedHistoryElementIds[index] === elementId
    && state.renderedHistoryElementJson[elementId] === desired.elementJson[elementId]);
}

function createInitialCardHistoryItems(): StreamingHistoryItem[] {
  return [
    { type: 'markdown', role: 'thinking', content: '💭 Thinking...' },
  ];
}

function normalizeCardActionRows(actionRows: FeishuCardActionButton[][]): FeishuCardActionButton[][] {
  return actionRows
    .map((row) => row
      .filter((button) => button.text && button.callbackData)
      .map((button) => ({
        text: button.text,
        callbackData: button.callbackData,
        type: button.type || 'default',
        disabled: Boolean(button.disabled),
      })))
    .filter((row) => row.length > 0);
}

function cardActionRowsSignature(actionRows: FeishuCardActionButton[][]): string {
  return JSON.stringify(normalizeCardActionRows(actionRows));
}

function normalizeStreamMetadata(metadata: StructuredStreamingUiMetadata = {}): StructuredStreamingUiMetadata {
  return {
    title: metadata.title?.trim() || undefined,
    tags: (metadata.tags || []).map((tag) => tag.trim()).filter(Boolean).slice(0, 6),
    template: metadata.template || 'blue',
    tagColor: metadata.tagColor || 'blue',
  };
}

function streamMetadataSignature(metadata: StructuredStreamingUiMetadata = {}): string {
  return JSON.stringify(normalizeStreamMetadata(metadata));
}

function summarizeCardActionRows(actionRows: FeishuCardActionButton[][]): {
  rowCount: number;
  buttonCount: number;
  labels: string[];
  callbackPrefixes: string[];
  disabledCount: number;
} {
  const normalized = normalizeCardActionRows(actionRows);
  const buttons = normalized.flat();
  return {
    rowCount: normalized.length,
    buttonCount: buttons.length,
    labels: buttons.map((button) => button.text),
    callbackPrefixes: buttons.map((button) => button.callbackData.split(':').slice(0, 2).join(':')),
    disabledCount: buttons.filter((button) => button.disabled).length,
  };
}

function extractSelectStaticOptionValue(option: unknown): string {
  if (typeof option === 'string') return option;
  if (!option || typeof option !== 'object') return '';
  const record = option as Record<string, unknown>;
  if (typeof record.value === 'string') return record.value;
  if (record.value && typeof record.value === 'object') {
    const nested = record.value as Record<string, unknown>;
    if (typeof nested.value === 'string') return nested.value;
    if (typeof nested.callback_data === 'string') return nested.callback_data;
  }
  if (typeof record.callback_data === 'string') return record.callback_data;
  return '';
}

function extractFeishuCardActionCallbackData(event: any): string {
  const value = event?.action?.value ?? {};
  const actionTag = event?.action?.tag;
  const optionValue = extractSelectStaticOptionValue(event?.action?.option);
  return actionTag === 'select_static' && optionValue
    ? optionValue
    : value.callback_data || '';
}

/** Shape of the SDK's im.message.receive_v1 event data. */
type FeishuMessageEventData = {
  sender: {
    sender_id?: {
      open_id?: string;
      union_id?: string;
      user_id?: string;
    };
    sender_type: string;
    tenant_key?: string;
  };
  message: {
    message_id: string;
    root_id?: string;
    parent_id?: string;
    chat_id: string;
    thread_id?: string;
    chat_type: string;
    message_type: string;
    content: string;
    create_time: string;
    mentions?: Array<{
      key: string;
      id: { open_id?: string; union_id?: string; user_id?: string };
      name: string;
    }>;
  };
};

type FeishuDocumentFileType = CloudDocumentAddress['fileType'];
type FeishuChatRemovedReason = 'bot_removed' | 'chat_disbanded';

interface FeishuCommentReplyElement {
  type?: string;
  text_run?: { text?: string };
  docs_link?: { url?: string };
  person?: { user_id?: string };
}

interface FeishuCommentReply {
  reply_id?: string;
  content?: { elements?: FeishuCommentReplyElement[] };
}

interface FeishuCommentItem {
  comment_id?: string;
  quote?: string;
  is_whole?: boolean;
  reply_list?: { replies?: FeishuCommentReply[] };
}

interface FeishuCommentContext {
  question: string;
  quote?: string;
  isWhole: boolean;
  targetReplyId?: string;
  mentionedBotInContent: boolean;
  contentMentionDiagnostics: FeishuCommentContentMentionDiagnostics;
}

interface FeishuCommentTarget {
  fileToken: string;
  fileType: FeishuDocumentFileType;
  commentId: string;
  documentTitle?: string;
  replyId?: string;
  eventId?: string;
  operatorId?: string;
  mentioned: boolean;
  mentionDiagnostics?: FeishuCommentMentionDiagnostics;
}

interface FeishuCommentMentionDiagnostics {
  mentionedBotFlag: unknown;
  mentionedBotSnakeFlag: unknown;
  mentionListSource: string | null;
  mentionListLength: number;
  mentionCandidates: Array<{
    index: number;
    keys: string[];
    candidates: Array<{
      path: string;
      sha256: string;
      matchedBotId: boolean;
    }>;
  }>;
  toUserId?: {
    sha256: string;
    matchedBotId: boolean;
  };
  botIdsKnown: number;
  botIdHashes: string[];
}

interface FeishuCommentContentMentionDiagnostics {
  targetReplyId?: string;
  elementCount: number;
  personCandidates: Array<{
    path: string;
    sha256: string;
    matchedBotId: boolean;
  }>;
}

const SUPPORTED_DOCUMENT_COMMENT_TYPES = new Set<string>(['doc', 'docx', 'sheet', 'file']);

function normalizeDocumentFileType(value: unknown): FeishuDocumentFileType | null {
  return typeof value === 'string' && SUPPORTED_DOCUMENT_COMMENT_TYPES.has(value)
    ? value as FeishuDocumentFileType
    : null;
}

function firstString(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

function isLikelyFeishuIdKey(key: string): boolean {
  return /^(?:open_id|openId|union_id|unionId|user_id|userId|bot_id|botId|member_id|memberId|id)$/.test(key);
}

function collectFeishuIdCandidates(
  value: unknown,
  pathLabel: string,
  depth = 0,
): Array<{ path: string; value: string }> {
  if (depth > 4 || value == null) return [];
  if (Array.isArray(value)) {
    return value.flatMap((item, index) => collectFeishuIdCandidates(item, `${pathLabel}[${index}]`, depth + 1));
  }
  if (typeof value !== 'object') return [];

  const candidates: Array<{ path: string; value: string }> = [];
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const childPath = `${pathLabel}.${key}`;
    if (typeof child === 'string' && child.trim() && isLikelyFeishuIdKey(key)) {
      candidates.push({ path: childPath, value: child.trim() });
    } else if (child && typeof child === 'object') {
      candidates.push(...collectFeishuIdCandidates(child, childPath, depth + 1));
    }
    if (candidates.length >= 30) break;
  }
  return candidates;
}

function decodeFeishuCommentTextEntities(text: string): string {
  let decoded = text;
  for (let pass = 0; pass < 2; pass += 1) {
    const next = decoded
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&nbsp;/g, ' ')
      .replace(/&#(x[0-9a-fA-F]+|\d+);/g, (match, rawCode: string) => {
        const codePoint = rawCode.toLowerCase().startsWith('x')
          ? Number.parseInt(rawCode.slice(1), 16)
          : Number.parseInt(rawCode, 10);
        if (!Number.isFinite(codePoint) || codePoint < 0 || codePoint > 0x10ffff) return match;
        if (codePoint >= 0xd800 && codePoint <= 0xdfff) return match;
        return String.fromCodePoint(codePoint);
      });
    if (next === decoded) break;
    decoded = next;
  }
  return decoded;
}

function commentTextFromElements(elements: FeishuCommentReplyElement[] | undefined): string {
  if (!elements) return '';
  return elements
    .map((element) => {
      if (element.type === 'text_run') return decodeFeishuCommentTextEntities(element.text_run?.text || '');
      if (element.type === 'docs_link') return decodeFeishuCommentTextEntities(element.docs_link?.url || '');
      return '';
    })
    .join('')
    .trim();
}

function stripMarkdownForDocumentComment(text: string): string {
  return text
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^[-*]\s+/gm, '')
    .replace(/^>\s?/gm, '')
    .replace(/```[a-zA-Z]*\n?/g, '')
    .replace(/```/g, '')
    .trim();
}

type FeishuErrorData = {
  code?: number;
  msg?: string;
  log_id?: string;
  troubleshooter?: string;
  error?: {
    log_id?: string;
    troubleshooter?: string;
  };
};

function findFeishuErrorData(value: unknown, depth = 0): FeishuErrorData | undefined {
  if (!value || depth > 4) return undefined;
  if (Array.isArray(value)) {
    for (const item of value) {
      const data = findFeishuErrorData(item, depth + 1);
      if (data) return data;
    }
    return undefined;
  }
  if (typeof value !== 'object') return undefined;

  const record = value as Record<string, unknown>;
  const directCode = record.code;
  const directMsg = record.msg;
  if (typeof directCode === 'number' || typeof directMsg === 'string') {
    return record as FeishuErrorData;
  }

  return findFeishuErrorData(record.response, depth + 1)
    || findFeishuErrorData(record.data, depth + 1)
    || findFeishuErrorData(record.error, depth + 1);
}

function feishuErrorCode(err: unknown): number | undefined {
  return findFeishuErrorData(err)?.code;
}

function feishuErrorHttpStatus(err: unknown): number | undefined {
  const response = (err as { response?: { status?: number } })?.response;
  return typeof response?.status === 'number' ? response.status : undefined;
}

function feishuErrorSummary(err: unknown, fallback: string): string {
  const data = findFeishuErrorData(err);
  const parts: string[] = [];
  if (typeof data?.code === 'number') parts.push(`code=${data.code}`);
  if (data?.msg) parts.push(`msg=${data.msg}`);
  const logId = data?.error?.log_id || data?.log_id;
  if (logId) parts.push(`log_id=${logId}`);
  if (data?.error?.troubleshooter) parts.push(`troubleshooter=${data.error.troubleshooter}`);
  if (parts.length > 0) return parts.join('; ');
  return err instanceof Error ? err.message : fallback;
}

function feishuTroubleshooterUrl(value: string | undefined): string | undefined {
  const candidate = value?.match(/https:\/\/[^\s<>()]+/u)?.[0];
  if (!candidate) return undefined;
  try {
    const url = new URL(candidate);
    if (url.hostname !== 'open.feishu.cn' && url.hostname !== 'open.larksuite.com') return undefined;
    return url.toString();
  } catch {
    return undefined;
  }
}

function feishuUserFacingErrorMessage(err: unknown, fallback: string): string {
  const data = findFeishuErrorData(err);
  const httpStatus = feishuErrorHttpStatus(err);
  const logId = data?.error?.log_id || data?.log_id;
  const troubleshooter = data?.error?.troubleshooter || data?.troubleshooter;
  const troubleshooterUrl = feishuTroubleshooterUrl(troubleshooter);
  const hasStructuredDiagnostics = typeof httpStatus === 'number'
    || typeof data?.code === 'number'
    || Boolean(logId)
    || Boolean(troubleshooterUrl);
  if (!hasStructuredDiagnostics) {
    return err instanceof Error ? err.message : fallback;
  }

  const lines: string[] = [];
  if (typeof httpStatus === 'number') lines.push(`HTTP 状态：${httpStatus}`);
  if (typeof data?.code === 'number') lines.push(`飞书错误码：${data.code}`);
  if (data?.msg) {
    lines.push(`原因：${data.msg}`);
  } else if (err instanceof Error && err.message) {
    lines.push(`原因：${err.message}`);
  }
  if (logId) lines.push(`日志 ID：${logId}`);
  if (troubleshooterUrl) {
    lines.push(`[打开飞书排查建议](${troubleshooterUrl})`);
  }
  return lines.join('\n');
}

function normalizePostCodeLanguage(value: unknown): string {
  const language = typeof value === 'string' ? value.trim() : '';
  if (!language) return 'text';
  return /^[A-Za-z0-9_+#.-]+$/.test(language) ? language : 'text';
}

function appendPostBlock(parts: string[], block: string): void {
  if (!block) return;
  const previous = parts.at(-1) || '';
  if (previous && !previous.endsWith('\n')) {
    parts.push('\n');
  }
  parts.push(block);
  parts.push('\n');
}

interface FeishuPostParseResult {
  extractedText: string;
  imageKeys: string[];
  warnings: string[];
}

interface FeishuFetchedMessageItem {
  message_id?: string;
  upper_message_id?: string;
  chat_id?: string;
  deleted?: boolean;
  updated?: boolean;
  create_time?: string;
  sender?: { id?: string };
  root_id?: string;
  parent_id?: string;
  thread_id?: string;
  msg_type?: string;
  body?: {
    content?: string;
  };
}

const POST_ELEMENT_FIELDS: Record<string, Set<string>> = {
  a: new Set(['tag', 'text', 'href', 'style']),
  at: new Set(['tag', 'user_id', 'user_name', 'style']),
  code_block: new Set(['tag', 'language', 'text']),
  img: new Set(['tag', 'image_key', 'file_key', 'imageKey', 'width', 'height']),
  text: new Set(['tag', 'text', 'style', 'un_escape']),
};

const FEISHU_FULL_CARD_MESSAGE_CONTENT_TYPE = 'user_card_content';

function describeUnsupportedPostElementFields(element: Record<string, unknown>, index: number): string[] {
  const tag = typeof element.tag === 'string' ? element.tag : '';
  const knownFields = tag ? POST_ELEMENT_FIELDS[tag] : undefined;
  if (!knownFields) return [];
  const unsupported = Object.keys(element).filter((key) => !knownFields.has(key));
  if (unsupported.length === 0) return [];
  return [`第 ${index + 1} 个 ${tag} 元素包含暂未支持的字段：${unsupported.join(', ')}`];
}

function parseFeishuPostContent(content: string, renderImage?: (key: string) => string): FeishuPostParseResult {
  const imageKeys: string[] = [];
  const textParts: string[] = [];
  const warnings: string[] = [];

  try {
    const parsed = JSON.parse(content);
    // Post content structure: { title, content: [[{tag, text/image_key}]] }
    const title = typeof parsed.title === 'string'
      ? parsed.title.replace(/\s+/g, ' ').trim()
      : '';
    if (title) textParts.push(`# ${title}\n\n`);

    const paragraphs = parsed.content;
    if (Array.isArray(paragraphs)) {
      for (const paragraph of paragraphs) {
        if (!Array.isArray(paragraph)) continue;
        for (const [index, element] of paragraph.entries()) {
          if (!element || typeof element !== 'object') {
            warnings.push(`第 ${index + 1} 个富文本元素结构暂不支持`);
            appendPostBlock(textParts, '[unsupported Feishu post element]');
            continue;
          }
          warnings.push(...describeUnsupportedPostElementFields(element as Record<string, unknown>, index));
          if (element.tag === 'text' && element.text) {
            textParts.push(element.text);
          } else if (element.tag === 'a' && element.text) {
            textParts.push(element.text);
          } else if (element.tag === 'at' && element.user_id) {
            // Mention in post — handled by isBotMentioned for group policy
          } else if (element.tag === 'img') {
            const key = element.image_key || element.file_key || element.imageKey;
            if (key) { imageKeys.push(key); if (renderImage) textParts.push(renderImage(key)); }
          } else if (element.tag === 'code_block' && typeof element.text === 'string') {
            appendPostBlock(
              textParts,
              buildFencedCodeBlock(element.text, normalizePostCodeLanguage(element.language)),
            );
          } else {
            const tag = typeof element.tag === 'string' && element.tag ? element.tag : 'unknown';
            warnings.push(`暂不支持飞书富文本元素：${tag}`);
            appendPostBlock(textParts, `[unsupported Feishu post element: ${tag}]`);
          }
        }
        textParts.push('\n');
      }
    } else if (parsed.content !== undefined) {
      warnings.push('飞书富文本 content 字段结构暂不支持');
    }
  } catch {
    warnings.push('飞书富文本 JSON 解析失败');
  }

  return {
    extractedText: textParts.join('').replace(/[ \t]+\n/g, '\n').trim(),
    imageKeys,
    warnings,
  };
}

function safeJsonStringify(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function parseJsonObject(content: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(content);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

function extractInteractiveCardJson(content: string): unknown {
  const parsed = parseJsonObject(content);
  if (!parsed) return content;

  const data = parsed.data && typeof parsed.data === 'object' && !Array.isArray(parsed.data)
    ? parsed.data as Record<string, unknown>
    : null;
  const card = parsed.card && typeof parsed.card === 'object' && !Array.isArray(parsed.card)
    ? parsed.card as Record<string, unknown>
    : null;

  return data?.user_dsl
    || data?.card
    || data?.card_json
    || parsed.user_dsl
    || card
    || parsed;
}

function formatInteractiveCardPromptBlock(content: string): string {
  return [
    '<interactive_card>',
    safeJsonStringify(extractInteractiveCardJson(content)),
    '</interactive_card>',
  ].join('\n');
}

function escapeXmlAttribute(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function formatQuotedMessageContext(messageId: string, messageType: string, body: string, hydrated?: string): string {
  const typeLabel = messageType || 'unknown';
  let rendered = '';

  if (messageType === 'text') {
    const parsed = parseJsonObject(body);
    rendered = typeof parsed?.text === 'string' ? parsed.text : body;
  } else if (messageType === 'post') {
    rendered = parseFeishuPostContent(body).extractedText;
  } else if (messageType === 'interactive') {
    rendered = formatInteractiveCardPromptBlock(body);
  } else {
    const resource = extractFeishuResourceInfo(body);
    rendered = [resource.name ? `文件名：${resource.name}` : `消息类型：${typeLabel}`, body].filter(Boolean).join('\n');
  }
  if (hydrated !== undefined) rendered = hydrated;

  return [
    `<quoted_message platform="feishu" message_id="${escapeXmlAttribute(messageId)}" message_type="${escapeXmlAttribute(typeLabel)}">`,
    rendered.trim() || '[被引用消息为空]',
    '</quoted_message>',
  ].join('\n');
}


/** MIME type guesses by message_type. */
const MIME_BY_TYPE: Record<string, string> = {
  image: 'image/png',
  file: 'application/octet-stream',
  audio: 'audio/ogg',
  video: 'video/mp4',
  media: 'application/octet-stream',
};

function inferImageFileName(url: string, contentType: string): string {
  try {
    const pathname = new URL(url).pathname;
    const baseName = path.basename(pathname);
    if (/\.(?:jpe?g|png|webp|gif|tiff?|bmp|ico)$/i.test(baseName)) {
      return baseName;
    }
  } catch {
    // fall through to content-type based fallback
  }

  const normalized = contentType.split(';', 1)[0]?.trim().toLowerCase();
  const ext = normalized === 'image/jpeg'
    ? 'jpg'
    : normalized === 'image/webp'
      ? 'webp'
      : normalized === 'image/gif'
        ? 'gif'
        : normalized === 'image/tiff'
          ? 'tiff'
          : normalized === 'image/bmp'
            ? 'bmp'
            : normalized === 'image/x-icon' || normalized === 'image/vnd.microsoft.icon'
              ? 'ico'
              : 'png';
  return `avatar.${ext}`;
}

function dataUrlToImageBlob(dataUrl: string): Blob {
  const match = /^data:([^;,]+);base64,(.*)$/s.exec(dataUrl);
  if (!match) throw new Error('Invalid embedded group authorization image data URL.');
  const [, contentType, base64] = match;
  const data = Buffer.from(base64, 'base64');
  if (data.length === 0) throw new Error('Embedded group authorization image is empty.');
  return new Blob([data], { type: contentType || 'image/png' });
}

interface DriveMultipartUploadResult {
  fileToken: string;
  fileName: string;
  size: number;
  url?: string;
  warnings: string[];
}

export class FeishuAdapter extends BaseChannelAdapter {
  readonly channelType: ChannelType;
  readonly provider = 'feishu';
  readonly alias?: string;
  private readonly channelConfig: FeishuChannelConfig;

  private running = false;
  private wsClient: lark.WSClient | null = null;
  private restClient: lark.Client | null = null;
  private readonly cardMath = new FeishuCardMath(async (png) => {
    const response = await this.withFeishuRequestTimeout<any>('formula', 'im.image.create:formula',
      () => this.restClient!.im.image.create({ data: { image_type: 'message', image: png } }));
    assertFeishuApiOk(response, 'im.image.create:formula');
    const key = response?.data?.image_key || response?.image_key;
    if (!key) throw new Error('Formula image upload returned no image key');
    return String(key);
  });
  private seenMessageIds = new Map<string, boolean>();
  private botOpenId: string | null = null;
  private botId: string | null = null;
  private botName: string | null = null;
  private botAvatarUrl: string | null = null;
  private botCreatorOpenId: string | null = null;
  private botCreatorLookup: Promise<void> | null = null;
  private botCreatorRetryAt = 0;
  /** All known bot IDs (open_id, user_id, union_id) for mention matching. */
  private botIds = new Set<string>();
  /** Track last incoming message ID per chat for replying with streaming cards. */
  private lastIncomingMessageId = new Map<string, string>();
  /** Track last bot outbound message ID per chat for urgent notifications. */
  private lastOutboundMessageIdByChat = new Map<string, string>();
  /** Background Typing reaction additions, awaited only by the outbound cleanup worker. */
  private cloudDocumentTypingReactionAdds = new Map<string, Promise<boolean>>();
  /** Active streaming card state per stream key. */
  private activeCards = new Map<string, FeishuCardState>();
  /** In-flight card creation promises per stream key — prevents duplicate creation. */
  private cardCreatePromises = new Map<string, Promise<boolean>>();
  /** In-flight card finalization promises per stream key — prevents sequence races. */
  private cardFinalizePromises = new Map<string, Promise<boolean>>();
  /** Desired stream state that arrives while the first CardKit card is still being created. */
  private pendingCardCreateStates = new Map<string, PendingStreamingCardCreateState>();
  // Input-owned routing survives card creation failures and card replacements.
  private streamReplyTargets = new Map<string, { chatId: string; messageId?: string; rootId?: string; threadId?: string; inThread: boolean }>();
  private streamReplyChanges = new Map<string, Promise<boolean>>();

  private rememberStreamReplyTarget(chatId: string, streamKey: string, messageId?: string): void {
    // 无平台来源也是明确的路由，后续刷新不能借用群里最后一条输入。
    if (!this.streamReplyTargets.has(streamKey)) {
      if (messageId && /^(?:manual|every|then):/.test(messageId)) messageId = undefined;
      // Feishu replies to a thread member stay in that thread even when
      // reply_in_thread=false. Ordinary timeline streams must use message.create.
      if (!parseTopicConversationId(chatId) && !this.isThreadReplyChat(chatId)) messageId = undefined;
      this.streamReplyTargets.set(streamKey, { chatId, messageId, inThread: Boolean(messageId) && this.isThreadReplyChat(chatId) });
    }
  }

  /** Scheduled card creation promises per stream key — coalesces retries while congested. */
  private scheduledCardCreatePromises = new Map<string, Promise<boolean>>();
  private cardCreateRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private cardCreateNextEarliestAt = new Map<string, number>();
  private cardCreateConsecutiveFailures = new Map<string, number>();
  /** Action rows to apply when a streaming card is created or refreshed. */
  private streamActionRows = new Map<string, FeishuCardActionButton[][]>();
  /** Metadata to apply when a streaming card is created or refreshed. */
  private pendingStreamMetadata = new Map<string, StructuredStreamingUiMetadata>();
  /** Recently sent rich command cards that can be updated in-place. */
  private richCardUpdates = new Map<string, RichCardUpdateState>();
  private groupAuthorizationImageKeyPromise: Promise<string | null> | null = null;
  /** Group avatar uploads are reusable for this adapter process; URL changes invalidate the cached key. */
  private groupAvatarImageKeyCache: { avatarUrl: string; imageKey: string } | null = null;
  private groupAvatarImageKeyRequest: { avatarUrl: string; promise: Promise<string | null> } | null = null;
  /** Cached tenant token for upload APIs. */
  private tenantTokenCache:
    | { token: string; expiresAt: number; appId: string; appSecret: string; domain: string }
    | null = null;
  private tenantTokenRequest: Promise<string> | null = null;
  private cardRequestTimeoutMs = CARD_REQUEST_TIMEOUT_MS;
  private cardApiRequestTimeoutMs = CARD_API_REQUEST_TIMEOUT_MS;
  private richCardIdConvertTimeoutMs = RICH_CARD_ID_CONVERT_TIMEOUT_MS;
  private cardFinalizeFlushWaitExtraMs = CARD_FINALIZE_FLUSH_WAIT_EXTRA_MS;
  private cardFinalizeBlockingBudgetMs = CARD_FINALIZE_BLOCKING_BUDGET_MS;
  private cardFullRefreshIntervalMs = CARD_FULL_REFRESH_INTERVAL_MS;
  private cardFlushBaseIntervalMs = CARD_FLUSH_BASE_INTERVAL_MS;
  private cardFlushFirstFailureIntervalMs = CARD_FLUSH_FIRST_FAILURE_INTERVAL_MS;
  private cardFlushMaxFailureIntervalMs = CARD_FLUSH_MAX_FAILURE_INTERVAL_MS;
  private runtimeHandoffInProgress = false;

  constructor(instance?: AdapterRuntimeInstance) {
    super();
    this.channelType = instance?.id || 'feishu';
    this.alias = instance?.alias;
    this.channelConfig = (instance?.config || {}) as FeishuChannelConfig;
  }

  private get appId(): string {
    return this.channelConfig.appId?.trim() || '';
  }

  private get appSecret(): string {
    return this.channelConfig.appSecret?.trim() || '';
  }

  private get site(): 'feishu' | 'lark' {
    return normalizeFeishuSite(this.channelConfig.site);
  }

  private get displayBotName(): string {
    return this.botName?.trim() || this.alias?.trim() || this.channelType;
  }

  override getBotDisplayName(): string {
    return this.displayBotName;
  }

  private formatBotPrefixedGroupName(name: string): string {
    const requestedName = name.trim();
    const prefix = `[${this.displayBotName}]`;
    return requestedName.startsWith(prefix) ? requestedName : `${prefix}${requestedName}`;
  }

  private isStreamingEnabled(): boolean {
    return this.channelConfig.streamingEnabled !== false;
  }

  private shouldRequireMentionForGroup(chatId: string): boolean {
    return sessionRequiresMention(getBridgeContext().store, { channelType: this.channelType, chatId });
  }

  private isGroupAuthorized(): boolean {
    return this.channelConfig.groupAuthorized === true;
  }

  private developerAuthUrl(): string {
    const appId = this.appId || this.botOpenId || '';
    return appId
      ? `https://open.feishu.cn/app/${encodeURIComponent(appId)}/auth`
      : 'https://open.feishu.cn/app/';
  }

  private async getGroupAuthorizationImageKey(): Promise<string | null> {
    if (!this.groupAuthorizationImageKeyPromise) {
      this.groupAuthorizationImageKeyPromise = (async () => {
        try {
          const image = dataUrlToImageBlob(groupAuthorizationImageDataUrl);
          return await this.uploadImageBlob('message', image, GROUP_AUTHORIZATION_IMAGE_FILE_NAME);
        } catch (error) {
          this.groupAuthorizationImageKeyPromise = null;
          console.warn(
            '[feishu-adapter] Failed to upload group authorization reference image:',
            error instanceof Error ? error.message : error,
          );
          return null;
        }
      })();
    }
    return this.groupAuthorizationImageKeyPromise;
  }

  private async buildGroupAuthorizationCard(): Promise<NonNullable<OutboundMessage['richCard']>> {
    const scopeJson = JSON.stringify({ scopes: { tenant: [FEISHU_GROUP_MESSAGE_SCOPE] } }, null, 2);
    const imageKey = await this.getGroupAuthorizationImageKey();
    return {
      title: '群聊消息权限确认',
      template: 'orange',
      sections: [
        {
          markdown: [
            '如果您从默认向导中新建机器人，该机器人可能没有权限获取群聊中的所有消息（只能收到 @ 机器人的消息）。',
            '',
            `请**复制下方的代码块**并参考图片在[开发者后台](${this.developerAuthUrl()})中授予机器人该权限，如您已经授权，请点击下方按钮。`,
          ].join('\n'),
        },
        {
          title: '需要授予的权限',
          code: {
            language: 'json',
            text: scopeJson,
          },
        },
        ...(imageKey
          ? [{
              image: {
                imageKey,
                alt: '飞书群聊消息权限授权参考图',
                mode: 'fit_horizontal' as const,
              },
            }]
          : []),
      ],
      actions: [[{
        text: '我已授权',
        callbackData: FEISHU_GROUP_AUTHORIZED_CALLBACK_DATA,
        type: 'primary',
      }]],
    };
  }

  private persistGroupAuthorized(): void {
    this.channelConfig.groupAuthorized = true;
    setImmediate(() => {
      try {
        createConfigService({ migrate: false }).set(
          { kind: 'home' },
          {
            channels: [{
              id: this.channelType,
              provider: 'feishu',
              config: { groupAuthorized: true },
            }],
          },
        );
      } catch (error) {
        console.error(
          '[feishu-adapter] Failed to persist group authorization state:',
          error instanceof Error ? error.message : error,
        );
      }
    });
  }

  supportsStructuredStreamingUi(chatId: string): boolean {
    return this.isStreamingEnabled() && !this.isCloudDocumentChatId(chatId);
  }

  private isCloudDocumentChatId(chatId: string): boolean {
    return chatId.startsWith('doc:');
  }

  private resolveStreamKey(chatId: string, streamKey?: string): string {
    return streamKey?.trim() || chatId;
  }

  private previewLogValue(value: unknown, maxLength = 240): string {
    let raw = '';
    if (typeof value === 'string') {
      raw = value;
    } else {
      try {
        raw = JSON.stringify(value);
      } catch {
        raw = String(value);
      }
    }
    const normalized = raw.replace(/\s+/g, ' ').trim();
    if (normalized.length <= maxLength) return normalized;
    return `${normalized.slice(0, maxLength)}...`;
  }

  private summarizeSenderIds(sender: FeishuMessageEventData['sender']): string[] {
    return [
      sender.sender_id?.open_id,
      sender.sender_id?.user_id,
      sender.sender_id?.union_id,
    ].filter((value): value is string => Boolean(value));
  }

  private logIncomingMessageEvent(data: FeishuMessageEventData): void {
    const mentions = Array.isArray(data.message.mentions)
      ? data.message.mentions.map((mention) =>
        mention.id?.open_id || mention.id?.user_id || mention.id?.union_id || mention.name || mention.key)
      : [];
    console.log('[feishu-adapter] Incoming message event:', {
      messageId: data.message.message_id,
      chatId: data.message.chat_id,
      chatType: data.message.chat_type,
      messageType: data.message.message_type,
      senderType: data.sender.sender_type,
      senderIds: this.summarizeSenderIds(data.sender),
      mentionCount: mentions.length,
      mentions,
      createTime: data.message.create_time,
      rawContentPreview: this.previewLogValue(data.message.content),
    });
  }

  private logQueuedInboundMessage(params: {
    messageId: string;
    chatId: string;
    messageType: string;
    text: string;
    attachmentCount: number;
    callbackData?: string;
  }): void {
    console.log('[feishu-adapter] Enqueued inbound message:', {
      messageId: params.messageId,
      chatId: params.chatId,
      messageType: params.messageType,
      attachmentCount: params.attachmentCount,
      callbackData: params.callbackData || '',
      textPreview: this.previewLogValue(params.text),
    });
  }

  private runDetachedEventTask(label: string, task: () => Promise<void>): void {
    try {
      void task().catch((err) => {
        console.error(
          `[feishu-adapter] Detached ${label} task failed:`,
          err instanceof Error ? err.stack || err.message : err,
        );
      });
    } catch (err) {
      console.error(
        `[feishu-adapter] Detached ${label} task failed:`,
        err instanceof Error ? err.stack || err.message : err,
      );
    }
  }

  private async fetchMessagesById(messageId: string): Promise<FeishuFetchedMessageItem[]> {
    if (!this.restClient || !messageId.trim()) return [];
    const getter = (this.restClient as any).im?.message?.get;
    if (typeof getter !== 'function') return [];
    try {
      const res = await this.withFeishuRequestTimeout<{
        data?: { items?: FeishuFetchedMessageItem[] };
      }>(messageId, 'im.message.get:quoted-message', () => getter({
        path: { message_id: messageId },
        params: {
          user_id_type: 'open_id',
          card_msg_content_type: FEISHU_FULL_CARD_MESSAGE_CONTENT_TYPE,
        },
      }));
      return res?.data?.items || [];
    } catch (error) {
      console.warn('[feishu-adapter] Failed to fetch quoted message:', messageId, error instanceof Error ? error.message : error);
      return [];
    }
  }

  private async buildQuotedMessageContext(parentMessageId?: string, attachments: FileAttachment[] = [], expectedChatId?: string, downloadAttachments = true): Promise<string | undefined> {
    const messageId = parentMessageId?.trim();
    if (!messageId) return undefined;
    const items = await this.fetchMessagesById(messageId);
    const root = items.find((item) => item.message_id === messageId) || items[0];
    if (!root || (expectedChatId && root.chat_id && root.chat_id !== expectedChatId)) {
      return `<quoted_message platform="feishu" message_id="${escapeXmlAttribute(messageId)}" message_type="unknown" read_error="true">\n[无法读取被引用消息内容]\n</quoted_message>`;
    }
    const children = new Map<string, FeishuFetchedMessageItem[]>();
    for (const item of items) {
      if (!item.upper_message_id) continue;
      const siblings = children.get(item.upper_message_id) || [];
      siblings.push(item); children.set(item.upper_message_id, siblings);
    }
    const seen = new Set<string>();
    const resources = new Map<string, string>();
    let remainingChars = 64_000;
    let count = 0;
    let bytes = attachments.reduce((total, file) => total + file.size, 0);
    const render = async (item: FeishuFetchedMessageItem, depth: number): Promise<string> => {
      const id = item.message_id || messageId;
      if (seen.has(id)) return '[重复或循环的合并消息已跳过]';
      if (depth > 8 || count >= 50 || remainingChars <= 0) return '[合并消息过长，其余内容未展开]';
      seen.add(id); count++;
      const type = item.msg_type || 'unknown';
      const body = item.body?.content || '';
      let content: string | undefined;
      if (item.deleted) content = '[消息已撤回或删除]';
      else if (type === 'merge_forward') {
        const entries = children.get(id) || [];
        const rendered: string[] = [];
        for (const child of entries) {
          if (count >= 50 || remainingChars <= 0) { rendered.push('[合并消息过长，其余内容未展开]'); break; }
          rendered.push(await render(child, depth + 1));
        }
        content = rendered.length ? `<merged_messages>\n${rendered.join('\n')}\n</merged_messages>` : '[合并消息未返回可读取的子消息]';
      } else {
        const resourceRefs = (value: string): Array<{ key: string; kind: string; name?: string; size?: number }> => {
          if (type === 'post') return parseFeishuPostContent(value).imageKeys.map((key) => ({ key, kind: 'image' }));
          if (!['image', 'file', 'audio', 'video', 'media'].includes(type)) return [];
          const resource = extractFeishuResourceInfo(value);
          return resource.fileKey ? [{ key: resource.fileKey, kind: type, name: resource.name, size: resource.size }] : [];
        };
        const keys = resourceRefs(body);
        let originalKeys: ReturnType<typeof resourceRefs> | undefined;
        if (item.upper_message_id && keys.length && downloadAttachments) {
          // Merged children retain original message IDs but contain different resource keys.
          // The user forwarded this exact original message. Resolve its key across chats when the bot can read it; never guess by filename.
          const original = (await this.fetchMessagesById(id)).find((candidate) => candidate.message_id === id
            && !candidate.upper_message_id && !candidate.deleted && !candidate.updated && candidate.msg_type === type);
          if (original) {
            const refs = resourceRefs(original.body?.content || '');
            if (refs.length === keys.length) originalKeys = refs;
          }
        }
        const notes = new Map<string, string>();
        for (const [index, resource] of keys.entries()) {
          const key = `${id}:${resource.key}`;
          const cached = resources.get(key);
          if (cached) { notes.set(resource.key, cached); continue; }
          let note: string;
          const merged = Boolean(item.upper_message_id && !originalKeys);
          const download = originalKeys?.[index] || resource;
          const describe = (reason: string) => describeDeferredFeishuAttachment({ messageId: id,
            fileKey: download.key, type: download.kind, name: download.name, size: download.size,
            appId: this.appId, reason, merged });
          if (!downloadAttachments) note = describe('当前消息为控制命令，未自动下载引用附件。');
          else if (attachments.length >= 20 || resources.size >= 20 || bytes >= MAX_FILE_SIZE) note = describe('附件总量超限，未继续自动下载。');
          else if (merged) note = describe('飞书资源接口不支持下载合并转发子消息，尚未取得可访问的原始附件。');
          else {
            const result = await this.readInboundAttachment(id, download.key, download.kind, download.name, download.size, MAX_FILE_SIZE - bytes);
            note = result.content;
            if (result.file) { attachments.push(result.file); bytes += result.file.size; }
          }
          resources.set(key, note); notes.set(resource.key, note);
        }
        if (keys.length) {
          content = type === 'post'
            ? parseFeishuPostContent(body, (key) => notes.get(key) || '').extractedText
            : [...notes.values()].join('\n');
        }
      }
      if (type !== 'merge_forward') {
        const full = formatQuotedMessageContext(id, type, body, content);
        const suffix = '\n[引用内容过长，已截断]\n</quoted_message>';
        const clipped = full.length > remainingChars ? full.slice(0, Math.max(0, remainingChars - suffix.length)) + suffix : full;
        remainingChars -= full.length;
        return clipped;
      }
      return formatQuotedMessageContext(id, type, body, content);
    };
    return render(root, 0);
  }

  // ── Lifecycle ───────────────────────────────────────────────

  async start(): Promise<void> {
    if (this.running) return;

    const configError = this.validateConfig();
    if (configError) {
      console.warn('[feishu-adapter] Cannot start:', configError);
      return;
    }

    const appId = this.appId;
    const appSecret = this.appSecret;
    const site = this.site;
    const domain = site === 'lark'
      ? lark.Domain.Lark
      : lark.Domain.Feishu;
    const httpInstance = buildHttpInstanceWithEnvProxy(site);
    const enabledProxies = describeEnabledProxies(site);
    if (enabledProxies.length > 0) {
      console.log('[feishu-adapter] Env proxy enabled:', enabledProxies.join(', '));
    }

    // Create REST client
    this.restClient = new lark.Client({
      appId,
      appSecret,
      domain,
      httpInstance,
    });

    // Resolve bot identity for @mention detection
    await this.resolveBotIdentity(appId, appSecret, domain);
    const serviceChat = this.channelConfig.customerServiceChats?.[0];
    if (serviceChat) await this.prepareControlAuthorization({ channelType: this.channelType, chatId: serviceChat });

    this.running = true;

    // Create EventDispatcher and register event handlers.
    const dispatcher = new lark.EventDispatcher({}).register({
      'im.message.receive_v1': (data) => {
        this.runDetachedEventTask('incoming message', () =>
          this.handleIncomingEvent(data as FeishuMessageEventData),
        );
      },
      'card.action.trigger': (async (data: unknown) => {
        return await this.handleCardActionWithTelemetry(data);
      }) as any,
      'drive.notice.comment_add_v1': (data: unknown) => {
        this.runDetachedEventTask('cloud document comment', () =>
          this.handleCloudDocumentCommentEvent(data),
        );
      },
      'im.chat.member.bot.deleted_v1': (data: unknown) => {
        this.runDetachedEventTask('chat removed', () =>
          this.handleChatRemovedEvent(data, 'bot_removed', 'im.chat.member.bot.deleted_v1'),
        );
      },
      'im.chat.disbanded_v1': (data: unknown) => {
        this.runDetachedEventTask('chat removed', () =>
          this.handleChatRemovedEvent(data, 'chat_disbanded', 'im.chat.disbanded_v1'),
        );
      },
    });

    // Create and start WSClient. `httpInstance` covers endpoint discovery,
    // while `agent` covers the final WSS socket.
    const wsClientOptions = buildWsClientOptions(appId, appSecret, domain, site, process.env, httpInstance);
    this.wsClient = createWsClient(wsClientOptions as ConstructorParameters<typeof lark.WSClient>[0]);

    // Monkey-patch WSClient.handleEventData to support card action events (type: "card").
    // The SDK's WSClient only processes type="event" messages. Card action callbacks
    // arrive as type="card" and would be silently dropped without this patch.
    const wsClientAny = this.wsClient as any;
    if (typeof wsClientAny.handleEventData === 'function') {
      const origHandleEventData = wsClientAny.handleEventData.bind(wsClientAny);
      wsClientAny.handleEventData = (data: any) => {
        const msgType = data.headers?.find?.((h: any) => h.key === 'type')?.value;
        if (msgType === 'card') {
          console.log('[feishu-adapter] handleEventData type: card (patched → event)');
          const patchedData = {
            ...data,
            headers: data.headers.map((h: any) =>
              h.key === 'type' ? { ...h, value: 'event' } : h,
            ),
          };
          return origHandleEventData(patchedData);
        }
        return origHandleEventData(data);
      };
    }

    this.wsClient.start({ eventDispatcher: dispatcher });

    console.log('[feishu-adapter] Started (botOpenId:', this.botOpenId || 'unknown', ')');
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;

    // Close WebSocket connection (SDK exposes close())
    if (this.wsClient) {
      try {
        this.wsClient.close({ force: true });
      } catch (err) {
        console.warn('[feishu-adapter] WSClient close error:', err instanceof Error ? err.message : err);
      }
      this.wsClient = null;
    }
    this.restClient = null;

    // Reject all waiting consumers
    this.rejectPendingInboundConsumers();

    // Clean up active cards
    for (const [, state] of this.activeCards) {
      if (state.throttleTimer) clearTimeout(state.throttleTimer);
    }
    this.activeCards.clear();
    this.cardCreatePromises.clear();
    this.scheduledCardCreatePromises.clear();
    this.clearAllCardCreateRetryTimers();
    this.cardCreateNextEarliestAt.clear();
    this.cardCreateConsecutiveFailures.clear();
    this.streamActionRows.clear();
    this.pendingStreamMetadata.clear();
    this.richCardUpdates.clear();

    // Clear state
    this.seenMessageIds.clear();
    this.lastIncomingMessageId.clear();
    this.lastOutboundMessageIdByChat.clear();

    console.log('[feishu-adapter] Stopped');
  }

  async takeRuntimeHandoff(): Promise<FeishuAdapterRuntimeHandoff> {
    this.runtimeHandoffInProgress = true;
    this.clearAllCardCreateRetryTimers();
    this.scheduledCardCreatePromises = new Map();

    try {
      const pendingCreates = [...this.cardCreatePromises.values()];
      if (pendingCreates.length > 0) {
        await Promise.allSettled(pendingCreates);
      }

      for (const [streamKey, state] of this.activeCards) {
        if (state.throttleTimer) {
          clearTimeout(state.throttleTimer);
          state.throttleTimer = null;
        }
        state.flushQueued = false;
        const settled = await this.awaitCardFlushCompletion(streamKey);
        if (!settled) {
          throw new Error(`timed out waiting for streaming card ${streamKey} before adapter restart`);
        }
        state.flushInFlight = null;
        state.backgroundFlushInFlight = null;
        state.lastFlushStartedAt = null;
        state.nextFlushEarliestAt = null;
        state.shadowTrust = 'unknown';
      }

      const handoff: FeishuAdapterRuntimeHandoff = {
        kind: 'feishu-streaming-ui-v1',
        activeCards: this.activeCards,
        streamActionRows: this.streamActionRows,
        pendingStreamMetadata: this.pendingStreamMetadata,
      };
      this.activeCards = new Map();
      this.streamActionRows = new Map();
      this.pendingStreamMetadata = new Map();
      return handoff;
    } catch (error) {
      this.runtimeHandoffInProgress = false;
      for (const streamKey of this.activeCards.keys()) {
        this.scheduleCardFlush(streamKey);
      }
      throw error;
    }
  }

  restoreRuntimeHandoff(handoff: unknown): void {
    if (!handoff || typeof handoff !== 'object' || (handoff as { kind?: unknown }).kind !== 'feishu-streaming-ui-v1') {
      throw new Error('invalid Feishu adapter runtime handoff');
    }
    const state = handoff as FeishuAdapterRuntimeHandoff;
    this.activeCards = state.activeCards;
    this.streamActionRows = state.streamActionRows;
    this.pendingStreamMetadata = state.pendingStreamMetadata;
    for (const [streamKey, card] of this.activeCards) {
      card.injectedHistoryItems ||= [];
      card.shadowTrust = 'unknown';
      card.flushInFlight = null;
      card.backgroundFlushInFlight = null;
      card.flushQueued = false;
      card.throttleTimer = null;
      card.nextFlushEarliestAt = null;
      this.markStreamingDesiredDirty(card);
      this.scheduleCardFlush(streamKey);
    }
  }

  isRunning(): boolean {
    return this.running;
  }

  // ── Queue ───────────────────────────────────────────────────

  async consumeOne(): Promise<InboundMessage | null> {
    const message = await this.consumeInboundMessage(this.running);
    // Feishu callbacks must return within 3s: resolve network-dependent topic
    // identity here, after the callback response and before bridge dispatch.
    if (message?.callbackData && message.callbackMessageId
      && !parseTopicConversationId(message.address.chatId)
      && isCustomerServiceChat(this.customerServiceConfig(), message.address.chatId)) {
      const topic = await this.resolveCustomerServiceTopic(message.address.chatId, await this.getTopicMessage(message.callbackMessageId));
      const conversationId = topicConversationId(topic);
      // Group-level command cards have no topic session; retain their group scope.
      if (getBridgeContext().store.getChannelChat(this.channelType, conversationId)) {
        message.address = { ...message.address, chatId: conversationId, feishuTopic: topic };
      }
    }
    return message;
  }

  async listChatMessageIdsThrough(chatId: string, messageId: string, precedingLimit: number): Promise<string[]> {
    if (!this.restClient) throw new Error('Feishu client is not initialized');
    if (!Number.isSafeInteger(precedingLimit) || precedingLimit < 0) throw new Error('Invalid preceding message limit');
    const boundaryResponse = await this.restClient.im.message.get({ path: { message_id: messageId } });
    assertFeishuApiOk(boundaryResponse, 'im.message.get:fork');
    const boundary = boundaryResponse.data?.items?.find(item => item.message_id === messageId);
    if (!boundary || boundary.chat_id !== chatId) throw new Error('飞书历史中找不到分叉卡片');
    if (boundary.deleted || boundary.msg_type === 'system') throw new Error('分叉卡片已删除或无法转发');
    const createdAt = Number(boundary.create_time);
    if (!Number.isSafeInteger(createdAt) || createdAt <= 0) throw new Error('分叉卡片缺少有效创建时间');
    // Feishu filters by seconds; retain the boundary's entire second, then find its exact ID.
    const endTime = String(Math.floor(createdAt / 1000) + 1);
    const ids: string[] = [];
    const seen = new Set<string>();
    const tokens = new Set<string>();
    let pageToken: string | undefined;
    let foundBoundary = false;
    do {
      const response = await this.restClient.im.message.list({ params: {
        container_id_type: 'chat', container_id: chatId, page_size: 50,
        sort_type: 'ByCreateTimeDesc', end_time: endTime, page_token: pageToken,
      } });
      assertFeishuApiOk(response, 'im.message.list:fork');
      if (!response.data?.items) throw new Error('飞书未返回历史消息列表');
      for (const item of response.data.items) {
        if (!item.message_id) throw new Error('飞书历史消息缺少 message_id');
        if (item.message_id === messageId) {
          if (item.deleted || item.msg_type === 'system') throw new Error('分叉卡片已删除或无法转发');
          foundBoundary = true;
        }
        if (!foundBoundary) continue;
        if (!item.deleted && item.msg_type !== 'system' && !seen.has(item.message_id)) {
          ids.push(item.message_id);
          seen.add(item.message_id);
        }
        if (ids.length === precedingLimit + 1) return ids.reverse();
      }
      if (!response.data.has_more) break;
      pageToken = response.data.page_token;
      if (!pageToken || tokens.has(pageToken)) throw new Error('飞书历史消息分页未前进');
      tokens.add(pageToken);
    } while (pageToken);
    if (foundBoundary) return ids.reverse();
    throw new Error('飞书历史中找不到分叉卡片，未转发其他历史替代');
  }

  async forwardChatMessage(messageId: string, targetChatId: string): Promise<string> {
    if (!this.restClient) throw new Error('Feishu client is not initialized');
    const response = await this.restClient.im.message.forward({
      path: { message_id: messageId }, data: { receive_id: targetChatId },
      params: { receive_id_type: 'chat_id',
        uuid: createHash('sha256').update(JSON.stringify([targetChatId, messageId])).digest('hex').slice(0, 32) },
    });
    assertFeishuApiOk(response, 'im.message.forward:fork');
    if (!response.data?.message_id) throw new Error('飞书转发成功响应缺少 message_id');
    return response.data.message_id;
  }

  async createGroupChat(options: CreateGroupChatOptions): Promise<CreatedGroupChat> {
    const configError = this.validateConfig();
    if (configError) throw new Error(configError);

    const restClient = this.restClient || new lark.Client({
      appId: this.appId,
      appSecret: this.appSecret,
      domain: this.site === 'lark' ? lark.Domain.Lark : lark.Domain.Feishu,
      httpInstance: buildHttpInstanceWithEnvProxy(this.site),
    });

    const requestedName = options.name.trim();
    if (!requestedName) throw new Error('Group name is required.');
    const groupName = this.formatBotPrefixedGroupName(requestedName);
    const userIds = Array.from(new Set([
      ...(options.ownerUserId ? [options.ownerUserId] : []),
      ...(options.userIds || []),
    ].map((value) => value.trim()).filter(Boolean)));

    const data: {
      name: string;
      avatar?: string;
      owner_id?: string;
      user_id_list?: string[];
      bot_id_list?: string[];
      group_message_type: 'chat';
    } = {
      name: groupName,
      group_message_type: 'chat',
    };
    const avatarImageKey = await this.tryUploadGroupAvatarImageKey();
    if (avatarImageKey) data.avatar = avatarImageKey;
    if (options.ownerUserId) data.owner_id = options.ownerUserId;
    if (userIds.length > 0) data.user_id_list = userIds;
    if (this.botId) data.bot_id_list = [this.botId];

    let res: {
      code?: number;
      msg?: string;
      data?: { chat_id?: string; name?: string };
      log_id?: string;
      troubleshooter?: string;
      error?: { log_id?: string; troubleshooter?: string };
    };
    try {
      res = await this.withFeishuRequestTimeout('create-group', 'im.chat.create', () => restClient.im.chat.create({
        params: {
          user_id_type: 'open_id',
          set_bot_manager: true,
          uuid: crypto.randomUUID(),
        },
        data,
      }));
    } catch (error) {
      throw new Error(
        feishuUserFacingErrorMessage(error, '飞书创建群聊请求失败'),
        { cause: error },
      );
    }

    if (res?.code && res.code !== 0) {
      throw new Error(
        feishuUserFacingErrorMessage(res, '飞书创建群聊失败'),
        { cause: res },
      );
    }
    const chatId = res?.data?.chat_id;
    if (!chatId) {
      throw new Error('Feishu create group returned no chat_id.');
    }

    return {
      chatId,
      chatKind: 'group',
      name: res.data?.name || groupName,
    };
  }

  buildChatOpenLink(chatId: string): string | null {
    return buildFeishuChatOpenLink(this.site, chatId);
  }

  async notifyGroupChatCreated(address: ChannelAddress, _group: CreatedGroupChat): Promise<void> {
    if (this.isGroupAuthorized()) return;
    const result = await this.send({
      address,
      text: '群聊消息权限确认',
      richCard: await this.buildGroupAuthorizationCard(),
    });
    if (!result.ok) {      console.warn('[feishu-adapter] Failed to send group authorization card:', result.error || result.httpStatus);
    }
  }

  async getGroupChatInfo(chatId: string): Promise<GroupChatInfo | null> {
    const configError = this.validateConfig();
    if (configError) throw new Error(configError);

    const restClient = this.restClient || new lark.Client({
      appId: this.appId,
      appSecret: this.appSecret,
      domain: this.site === 'lark' ? lark.Domain.Lark : lark.Domain.Feishu,
      httpInstance: buildHttpInstanceWithEnvProxy(this.site),
    });

    const res = await this.withFeishuRequestTimeout<{
      code?: number;
      msg?: string;
      data?: { chat_id?: string; chat_mode?: string; name?: string };
    }>(chatId, 'im.chat.get', () => restClient.im.chat.get({
      path: { chat_id: parseTopicConversationId(chatId)?.chatId || chatId },
      params: { user_id_type: 'open_id' },
    }));

    if (res?.code && res.code !== 0) {
      if (isFeishuChatMissingResponse(res)) return null;
      throw new Error(res.msg || `Feishu get chat failed: code=${res.code}`);
    }
    const resolvedChatId = res?.data?.chat_id || chatId;
    const chatKind = normalizeFeishuChatKind(res?.data?.chat_mode);
    if (!chatKind) {
      console.warn(`[feishu-adapter] Feishu chat ${chatId} returned no usable chat_mode; treating it as unavailable for startup reconciliation.`);
      return null;
    }
    return {
      chatId: resolvedChatId,
      chatKind,
      name: res?.data?.name,
    };
  }

  async renameGroupChat(chatId: string, name: string): Promise<GroupChatInfo> {
    const configError = this.validateConfig();
    if (configError) throw new Error(configError);

    const requestedName = name.trim();
    if (!requestedName) throw new Error('Group name is required.');
    const groupName = this.formatBotPrefixedGroupName(requestedName);

    const restClient = this.restClient || new lark.Client({
      appId: this.appId,
      appSecret: this.appSecret,
      domain: this.site === 'lark' ? lark.Domain.Lark : lark.Domain.Feishu,
      httpInstance: buildHttpInstanceWithEnvProxy(this.site),
    });

    const res = await this.withFeishuRequestTimeout<{
      code?: number;
      msg?: string;
      data?: { chat_id?: string; name?: string };
    }>(chatId, 'im.chat.update', () => restClient.im.chat.update({
      path: { chat_id: parseTopicConversationId(chatId)?.chatId || chatId },
      params: { user_id_type: 'open_id' },
      data: { name: groupName },
    }));

    if (res?.code && res.code !== 0) {
      throw new Error(res.msg || `Feishu update group failed: code=${res.code}`);
    }

    return {
      chatId: res?.data?.chat_id || chatId,
      chatKind: 'group',
      name: res?.data?.name || groupName,
    };
  }

  async sendCloudDocumentReply(target: CloudDocumentAddress, text: string): Promise<SendResult> {
    const configError = this.validateConfig();
    if (configError) return { ok: false, error: configError };

    const restClient = this.restClient || new lark.Client({
      appId: this.appId,
      appSecret: this.appSecret,
      domain: this.site === 'lark' ? lark.Domain.Lark : lark.Domain.Feishu,
      httpInstance: buildHttpInstanceWithEnvProxy(this.site),
    });
    const safeText = stripMarkdownForDocumentComment(text).slice(0, 2000) || '（无回复内容）';
    const content: {
      elements: FeishuCommentReplyElement[];
    } = {
      elements: [
        {
          type: 'text_run',
          text_run: { text: safeText },
        },
      ],
    };

    try {
      try {
        await this.withFeishuRequestTimeout(target.fileToken, 'drive.fileCommentReply.create', () => (restClient as any).request({
          method: 'POST',
          url: `/open-apis/drive/v1/files/${encodeURIComponent(target.fileToken)}/comments/${encodeURIComponent(target.commentId)}/replies?file_type=${encodeURIComponent(target.fileType)}`,
          data: { content },
        }));
        return { ok: true };
      } catch (err) {
        const code = feishuErrorCode(err);
        if (code !== 1069302) {
          return {
            ok: false,
            error: feishuErrorSummary(err, '飞书文档评论回复失败'),
            httpStatus: feishuErrorHttpStatus(err),
          };
        }
        if (!target.isWhole) {
          return {
            ok: false,
            error: feishuErrorSummary(err, '飞书文档评论回复失败'),
            httpStatus: feishuErrorHttpStatus(err),
          };
        }
      }

      if (target.fileType !== 'doc' && target.fileType !== 'docx') {
        return {
          ok: false,
          error: `飞书 ${target.fileType} 类型评论不支持创建 fallback 顶层评论。`,
        };
      }
      const fallbackFileType: 'doc' | 'docx' = target.fileType;

      try {
        const fallbackElements: Array<
          | { type: 'mention_user'; mention_user: string }
          | { type: 'text'; text: string }
        > = [
          ...(target.operatorId
            ? [{ type: 'mention_user' as const, mention_user: target.operatorId }]
            : []),
          { type: 'text', text: `${target.operatorId ? ' ' : ''}${safeText}` },
        ];
        await this.withFeishuRequestTimeout(target.fileToken, 'drive.fileComment.create:fallback', () => (restClient as any).request({
          method: 'POST',
          url: `/open-apis/drive/v1/files/${encodeURIComponent(target.fileToken)}/new_comments`,
          data: {
            file_type: fallbackFileType,
            reply_elements: fallbackElements,
          },
        }));
        return { ok: true };
      } catch (err) {
        return {
          ok: false,
          error: feishuErrorSummary(err, '飞书文档评论创建失败'),
          httpStatus: feishuErrorHttpStatus(err),
        };
      }
    } finally {
      if (target.typingReactionReplyId) {
        await this.removeCloudDocumentTypingReaction(target, target.typingReactionReplyId);
      }
    }
  }

  // ── Streaming lifecycle hooks ──────────────────────────────

  /**
   * Create the streaming card as early as possible.
   * Called by bridge-manager via onMessageStart().
   */
  onMessageStart(chatId: string, streamKey?: string, requestMessageId?: string): void {
    if (this.isCloudDocumentChatId(chatId)) return;
    const cardKey = this.resolveStreamKey(chatId, streamKey);
    const messageId = requestMessageId ?? this.lastIncomingMessageId.get(chatId);
    this.rememberStreamReplyTarget(chatId, cardKey, messageId);

    // If this stream adopted an existing card across a bridge restart, reuse it directly.
    if (this.activeCards.has(cardKey)) return;

    // Create streaming card (fire-and-forget — fallback to traditional if fails)
    if (messageId && this.isStreamingEnabled()) {
      this.createStreamingCard(chatId, messageId, streamKey).catch(() => {});
    }
  }

  getStreamingCardHandle(chatId: string, streamKey?: string) {
    const cardKey = this.resolveStreamKey(chatId, streamKey);
    const state = this.activeCards.get(cardKey);
    if (!state || state.restoringHistory) return null;
    return {
      cardId: state.cardId,
      messageId: state.messageId,
      sequence: state.sequence,
      ...(state.replyToMessageId ? { replyToMessageId: state.replyToMessageId } : {}),
      ...(state.replyInThread !== undefined ? { replyInThread: state.replyInThread } : {}),
      startTime: state.startTime,
      page: {
        continuationIndex: state.continuationIndex,
        historyItemOffset: state.historyItemOffset,
        historyToolCallOffset: state.historyToolCallOffset,
        historyTextOffset: state.historyTextOffset || 0,
        toolCallOffset: state.toolCallOffset,
        historyPayloadBytesLimit: state.historyPayloadBytesLimit,
      },
    };
  }

  adoptStreamingCardHandle(
    chatId: string,
    streamKey: string,
    handle: StreamingCardHandle,
  ): boolean {
    if (!handle.cardId || !handle.messageId || !this.restClient) return false;
    const cardKey = this.resolveStreamKey(chatId, streamKey);
    const now = Date.now();
    const metadata = normalizeStreamMetadata(this.pendingStreamMetadata.get(cardKey));
    const actionRows = this.streamActionRows.get(cardKey) || [];
    const perf = createFeishuCardPerfStats({
      now,
      createCardMs: 0,
      sendMessageMs: 0,
      initialPayloadBytes: 0,
      initialComponentCount: 0,
    });
    const state: FeishuCardState = {
      chatId,
      cardId: handle.cardId,
      messageId: handle.messageId,
      replyToMessageId: handle.replyToMessageId,
      replyInThread: handle.replyInThread,
      // Advance sequence safely past any pre-restart in-flight CardKit request.
      sequence: Math.max(0, handle.sequence) + 20,
      continuationIndex: handle.page?.continuationIndex || 1,
      restoringHistory: true,
      startTime: handle.startTime || now,
      taskItems: [],
      toolCalls: [],
      historyItems: [],
      injectedHistoryItems: [],
      historyItemOffset: handle.page?.historyItemOffset || 0,
      historyToolCallOffset: handle.page?.historyToolCallOffset || 0,
      historyTextOffset: handle.page?.historyTextOffset || 0,
      historyPayloadBytesLimit: handle.page?.historyPayloadBytesLimit,
      toolCallOffset: handle.page?.toolCallOffset || 0,
      historyDriven: false,
      thinking: false,
      pendingText: '',
      pendingTasksText: '',
      pendingStatusText: INITIAL_STREAMING_STATUS,
      terminalContextUsageText: '',
      terminalLastResponseText: '',
      terminalLastIoText: '',
      renderedText: '',
      renderedTextLayoutSignature: '',
      renderedTasksText: '',
      renderedHistoryElementIds: [],
      renderedHistoryItemCount: 0,
      renderedHistoryElementJson: {},
      renderedToolSnapshots: {},
      renderedToolEventCounts: {},
      renderedStatusText: '',
      renderedHistorySignature: '',
      actionRows,
      renderedActionSignature: '',
      metadata,
      renderedMetadataSignature: '',
      renderedComponentCount: 0,
      desiredRevision: 1,
      shadowRevision: 0,
      // Force full card.update on first post-restart flush since remote DOM shadow is unknown.
      shadowTrust: 'unknown',
      lastUpdateAt: 0,
      throttleTimer: null,
      flushInFlight: null,
      backgroundFlushInFlight: null,
      flushQueued: false,
      lastFlushStartedAt: null,
      nextFlushEarliestAt: null,
      lastSuccessfulFlushAt: null,
      lastFlushErrorAt: null,
      lastFlushError: null,
      consecutiveFlushFailures: 0,
      lastFullRefreshAttemptAt: now,
      lastSuccessfulFullRefreshAt: null,
      perf,
    };
    this.activeCards.set(cardKey, state);
    if (handle.replyToMessageId) {
      this.streamReplyTargets.set(cardKey, {
        chatId,
        messageId: handle.replyInThread || parseTopicConversationId(chatId) ? handle.replyToMessageId : undefined,
        inThread: Boolean(handle.replyInThread),
      });
    }
    return true;
  }

  onStreamHistoryReplayComplete(chatId: string, streamKey: string): void {
    const cardKey = this.resolveStreamKey(chatId, streamKey);
    const state = this.activeCards.get(cardKey);
    if (!state?.restoringHistory) return;
    // Older checkpoints have no page cursor. Rebuild pages locally and refresh
    // the latest page once; never publish a backlog as a burst of new messages.
    if (state.historyItemOffset >= state.historyItems.length) {
      state.historyItemOffset = 0;
      state.historyToolCallOffset = 0;
      state.historyTextOffset = 0;
    }
    if (state.historyDriven) {
      while (true) {
        const page = this.currentStreamingCardRender(state, state.pendingText || '',
          state.pendingTasksText || '', state.pendingStatusText || '', state.actionRows, state.metadata);
        if (!page.hasMore || !page.next) break;
        Object.assign(state, page.next);
      }
    }
    state.restoringHistory = false;
    this.markStreamingDesiredDirty(state);
    this.scheduleCardFlush(cardKey);
  }

  /**
   * Clean up card state.
   * Called by bridge-manager via onMessageEnd().
   */
  onMessageEnd(chatId: string, streamKey?: string): void {
    if (this.isCloudDocumentChatId(chatId)) return;
    const key = this.resolveStreamKey(chatId, streamKey);
    const state = this.activeCards.get(key);
    const target = this.streamReplyTargets.get(key);
    const cleanup = () => {
      // A background finalizer still owns its card and may create continuation
      // pages. Never release that state just because the model turn has ended.
      if (this.activeCards.get(key) === state) this.cleanupCard(chatId, key);
      if (this.streamReplyTargets.get(key) === target) {
        this.streamReplyTargets.delete(key);
        this.streamReplyChanges.delete(key);
      }
    };
    const finalizing = this.cardFinalizePromises.get(key);
    if (finalizing) void finalizing.then(cleanup, cleanup);
    else cleanup();
  }

  // ── Card Action Handler ─────────────────────────────────────

  private async handleCardActionWithTelemetry(data: unknown): Promise<unknown> {
    const startedAt = Date.now();
    try {
      return await this.handleCardAction(data);
    } finally {
      const durationMs = Math.max(0, Date.now() - startedAt);
      const fields = {
        event: 'perf.feishu.card_action_response',
        duration_ms: durationMs,
        budget_ms: CARD_ACTION_RESPONSE_BUDGET_MS,
        within_budget: durationMs < CARD_ACTION_RESPONSE_BUDGET_MS,
      };
      if (durationMs >= CARD_ACTION_RESPONSE_BUDGET_MS) {
        console.warn('[feishu-adapter] Card action response exceeded budget:', fields);
      } else {
        console.log('[feishu-adapter] Card action response prepared:', fields);
      }
    }
  }

  /**
   * Handle card.action.trigger events (button clicks on permission cards).
   * Converts button clicks to synthetic InboundMessage with callbackData.
   * Feishu requires a prompt HTTP response. This method only enqueues the
   * internal message and returns the toast; command execution and card updates
   * happen later in the adapter loop.
   */
  private async handleCardAction(data: unknown): Promise<unknown> {
    const FALLBACK_TOAST = { toast: { type: 'info' as const, content: '已收到' } };

    try {
      const event = data as any;
      const value = event?.action?.value ?? {};
      const actionTag = event?.action?.tag;
      const callbackData = extractFeishuCardActionCallbackData(event);

      // Extract chat/user context
      const chatId = event?.context?.open_chat_id || event?.context?.chat_id || value.chatId || '';
      const messageId = event?.context?.open_message_id
        || event?.context?.message_id
        || event?.open_message_id
        || event?.message_id
        || event?.action?.open_message_id
        || event?.action?.message_id
        || value.open_message_id
        || value.message_id
        || '';
      const userId = event?.operator?.open_id || event?.open_id || '';

      console.log('[feishu-adapter] Card action trigger received:', {
        chatId,
        messageId,
        userId,
        actionValueKeys: Object.keys(value),
        actionTag,
        hasCallbackData: Boolean(callbackData),
      });

      if (!callbackData) {
        console.warn('[feishu-adapter] Card action missing callback_data:', {
          chatId,
          messageId,
          actionValuePreview: this.previewLogValue(value),
          rawPreview: this.previewLogValue(event),
        });
        return FALLBACK_TOAST;
      }

      console.log('[feishu-adapter] Incoming card action event:', {
        chatId,
        messageId,
        userId,
        callbackData: this.previewLogValue(callbackData),
      });

      if (!chatId) return FALLBACK_TOAST;
      if (!this.isControlAuthorized({ channelType: this.channelType, chatId, userId })) {
        // Never wait for an API call inside Feishu's 3s callback response window.
        this.runDetachedEventTask('resolve bot creator', () => this.prepareControlAuthorization({ channelType: this.channelType, chatId }));
        return { toast: { type: 'error' as const, content: '只有控制白名单用户（留空时为 bot 创始人）可以操作客服群的卡片。' } };
      }

      if (String(callbackData).trim() === FEISHU_GROUP_AUTHORIZED_CALLBACK_DATA) {
        this.persistGroupAuthorized();
        return {
          toast: {
            type: 'success' as const,
            content: '已收到授权状态',
          },
        };
      }

      const callbackMsg: import('../../domain/index.js').InboundMessage = {
        messageId: messageId || `card_action_${Date.now()}`,
        address: {
          channelType: this.channelType,
          channelProvider: this.provider,
          channelAlias: this.alias,
          chatId,
          userId,
        },
        text: '',
        timestamp: Date.now(),
        callbackData,
        callbackMessageId: messageId,
        raw: data,
      };
      this.enqueueInboundMessage(callbackMsg);
      this.logQueuedInboundMessage({
        messageId: callbackMsg.messageId,
        chatId,
        messageType: 'card.action.trigger',
        text: callbackMsg.text,
        attachmentCount: 0,
        callbackData,
      });

      return {
        toast: {
          type: 'info' as const,
          content: String(callbackData).startsWith('clk-thread-select:') ? '已选择' : '已收到，正在处理...',
        },
      };
    } catch (err) {
      console.error('[feishu-adapter] Card action handler error:', err instanceof Error ? err.message : err);
      return FALLBACK_TOAST;
    }
  }

  // ── Streaming Card (CardKit v2) ────────────────────────────────

  /**
   * Create a new streaming card and send it as a message.
   * Returns true if card was created successfully.
   */
  private createStreamingCard(chatId: string, replyToMessageId?: string, streamKey?: string): Promise<boolean> {
    const cardKey = this.resolveStreamKey(chatId, streamKey);
    if (!this.restClient || this.activeCards.has(cardKey)) return Promise.resolve(false);

    // Only acknowledged input can change the logical destination; never the latest chat message.
    this.rememberStreamReplyTarget(chatId, cardKey, replyToMessageId);
    const pending = this.pendingCardCreateState(cardKey);
    pending.replyTarget = this.streamReplyTargets.get(cardKey) || pending.replyTarget
      || { messageId: replyToMessageId, inThread: this.isThreadReplyChat(chatId) };
    replyToMessageId = pending.replyTarget.messageId;

    // In-flight guard: if creation is already in progress, return the existing promise
    const existing = this.cardCreatePromises.get(cardKey);
    if (existing) return existing;
    if (this.runtimeHandoffInProgress) return Promise.resolve(false);

    const waitMs = this.getCardCreateWaitMs(cardKey);
    if (waitMs > 0) {
      const scheduled = this.scheduledCardCreatePromises.get(cardKey);
      if (scheduled) return scheduled;

      const promise = new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => {
          this.cardCreateRetryTimers.delete(cardKey);
          this.scheduledCardCreatePromises.delete(cardKey);
          this.createStreamingCard(chatId, replyToMessageId, cardKey).then(resolve, () => resolve(false));
        }, waitMs);
        timer.unref?.();
        this.cardCreateRetryTimers.set(cardKey, timer);
      });
      this.scheduledCardCreatePromises.set(cardKey, promise);
      return promise;
    }

    const promise = this._doCreateStreamingCard(chatId, replyToMessageId, cardKey)
      .then((ok) => {
        this.markCardCreateResult(cardKey, ok);
        return ok;
      })
      .catch((err) => {
        this.markCardCreateResult(cardKey, false);
        console.warn('[feishu-adapter] Streaming card create promise failed:', err instanceof Error ? err.message : err);
        return false;
      })
      .finally(() => this.cardCreatePromises.delete(cardKey));
    this.cardCreatePromises.set(cardKey, promise);
    return promise;
  }

  private getCongestedCardIntervalMs(consecutiveFailures: number): number {
    const maxIntervalMs = Math.max(1, this.cardFlushMaxFailureIntervalMs);
    if (consecutiveFailures >= 2) return maxIntervalMs;
    if (consecutiveFailures >= 1) return Math.min(maxIntervalMs, Math.max(1, this.cardFlushFirstFailureIntervalMs));
    return Math.min(maxIntervalMs, Math.max(1, this.cardFlushBaseIntervalMs));
  }

  private getCardCreateWaitMs(cardKey: string): number {
    const nextEarliestAt = this.cardCreateNextEarliestAt.get(cardKey) || 0;
    return Math.max(0, nextEarliestAt - Date.now());
  }

  private clearCardCreateRetryTimer(cardKey: string): void {
    const timer = this.cardCreateRetryTimers.get(cardKey);
    if (timer) clearTimeout(timer);
    this.cardCreateRetryTimers.delete(cardKey);
    this.scheduledCardCreatePromises.delete(cardKey);
  }

  private clearAllCardCreateRetryTimers(): void {
    this.cardCreateRetryTimers.forEach((timer) => clearTimeout(timer));
    this.cardCreateRetryTimers.clear();
  }

  private pendingCardCreateState(cardKey: string): PendingStreamingCardCreateState {
    const existing = this.pendingCardCreateStates.get(cardKey);
    if (existing) return existing;
    const next: PendingStreamingCardCreateState = {};
    this.pendingCardCreateStates.set(cardKey, next);
    return next;
  }

  private applyPendingCardCreateState(cardKey: string, state: FeishuCardState): void {
    const pending = this.pendingCardCreateStates.get(cardKey);
    if (!pending) return;
    this.pendingCardCreateStates.delete(cardKey);

    let dirty = false;
    if (typeof pending.text === 'string') {
      state.pendingText = pending.text;
      if (pending.text.trim()) state.thinking = false;
      dirty = true;
    }
    if (typeof pending.statusText === 'string') {
      state.pendingStatusText = pending.statusText || INITIAL_STREAMING_STATUS;
      const contextUsage = extractTerminalContextUsage(state.pendingStatusText);
      if (contextUsage) state.terminalContextUsageText = contextUsage;
      const lastResponse = extractTerminalLastResponse(state.pendingStatusText);
      if (lastResponse) state.terminalLastResponseText = lastResponse;
      const lastIo = extractTerminalLastIo(state.pendingStatusText);
      if (lastIo) state.terminalLastIoText = lastIo;
      dirty = true;
    }
    if (pending.tasks) {
      state.taskItems = pending.tasks;
      state.pendingTasksText = buildStreamingTaskContent(pending.tasks) || EMPTY_STREAMING_TASKS;
      dirty = true;
    }
    if (pending.tools) {
      state.toolCalls = pending.tools;
      dirty = true;
    }
    if (pending.historyItems) {
      state.historyItems = pending.historyItems;
      state.historyDriven = pending.historyDriven ?? true;
      dirty = true;
    }
    if (pending.metadata) {
      state.metadata = normalizeStreamMetadata(pending.metadata);
      dirty = true;
    }
    if (!dirty) return;

    this.markStreamingDesiredDirty(state);
    this.scheduleCardFlush(cardKey);
  }

  private markCardCreateResult(cardKey: string, ok: boolean): void {
    const now = Date.now();
    if (ok) {
      this.cardCreateConsecutiveFailures.delete(cardKey);
      this.cardCreateNextEarliestAt.set(cardKey, now + this.getCongestedCardIntervalMs(0));
      return;
    }
    const failures = (this.cardCreateConsecutiveFailures.get(cardKey) || 0) + 1;
    this.cardCreateConsecutiveFailures.set(cardKey, failures);
    this.cardCreateNextEarliestAt.set(cardKey, now + this.getCongestedCardIntervalMs(failures));
  }

  private async _doCreateStreamingCard(
    chatId: string,
    replyToMessageId?: string,
    streamKey?: string,
    initialState?: StreamingCardInitialState,
    flushCarry?: StreamingCardFlushCarry,
  ): Promise<boolean> {
    if (!this.restClient) return false;
    const cardKey = this.resolveStreamKey(chatId, streamKey);
    const replyInThread = initialState?.replyInThread
      ?? this.pendingCardCreateStates.get(cardKey)?.replyTarget?.inThread
      ?? this.isThreadReplyChat(chatId);
    const cardkit = (this.restClient as any).cardkit?.v1;
    if (!cardkit?.card) {
      console.warn('[feishu-adapter] CardKit v1 API is unavailable in the current Feishu SDK client');
      return false;
    }

    try {
      // Step 1: Create card via CardKit v1
      const actionRows = this.streamActionRows.get(cardKey) || [];
      const actionSummary = summarizeCardActionRows(actionRows);
      if (actionSummary.buttonCount > 0) {
        console.log('[feishu-adapter] Creating streaming card with actions:', {
          streamKey: cardKey,
          chatId,
          ...actionSummary,
        });
      }
      const initialRenderedHistoryItems = createInitialCardHistoryItems();
      const initialContent = initialState?.content ?? '💭 Thinking...';
      const initialTasksText = initialState?.tasksText ?? EMPTY_STREAMING_TASKS;
      const initialStatusText = initialState?.statusText ?? INITIAL_STREAMING_STATUS;
      const initialTools = initialState?.toolCalls ?? [];
      const initialHistoryItems = initialState
        ? initialState.historyDriven ? initialState.historyItems : undefined
        : initialRenderedHistoryItems;
      const initialMetadata = initialState?.metadata ?? this.pendingStreamMetadata.get(cardKey);
      const initialActionRows = initialState?.actionRows ?? actionRows;
      const render = buildStreamingCardRender({
        content: initialContent,
        tasksText: initialTasksText,
        statusText: initialStatusText,
        tools: initialTools,
        actionRows: initialActionRows,
        chatId,
        metadata: initialMetadata,
        historyItems: initialHistoryItems,
        splitOnUserInput: !replyInThread,
        historyItemOffset: initialState?.historyItemOffset,
        historyToolCallOffset: initialState?.historyToolCallOffset,
        historyTextOffset: initialState?.historyTextOffset,
        payloadBytesLimit: initialState?.historyPayloadBytesLimit,
        toolCallOffset: initialState?.toolCallOffset,
      });
      const cardBody = render.body;
      const initialCardJson = await this.cardMath.json(JSON.stringify(cardBody));
      const initialPayloadBytes = Buffer.byteLength(initialCardJson, 'utf8');
      console.log('[feishu-adapter] Streaming card create payload:', {
        stream_key: cardKey,
        chat: chatId,
        component_count: render.componentCount,
        ...summarizeCardJsonForLog(initialCardJson),
      });
      emitRealE2eStreamCardCheckpoint({
        kind: 'create',
        streamKey: cardKey,
        chatId,
        status: 'thinking',
        cardJson: initialCardJson,
      });

      const createStartedAt = Date.now();
      const createResp = await this.withFeishuRequestTimeout<{ data?: { card_id?: string } }>(cardKey, 'card.create', () => cardkit.card.create({
        data: { type: 'card_json', data: initialCardJson },
      }));
      const createCardMs = Date.now() - createStartedAt;
      const cardId = createResp?.data?.card_id;
      if (!cardId) {
        console.warn('[feishu-adapter] Card create returned no card_id');
        return false;
      }

      // Step 2: Send card as IM message
      const cardContent = JSON.stringify({ type: 'card', data: { card_id: cardId } });
      const sendStartedAt = Date.now();
      const msgResp = await this.createImMessage(chatId, 'interactive', cardContent, replyToMessageId, undefined, replyInThread);
      const sendMessageMs = Date.now() - sendStartedAt;

      const messageId = msgResp?.data?.message_id;
      if (!messageId) {
        console.warn('[feishu-adapter] Card message send returned no message_id');
        return false;
      }

      // Store card state
      const now = Date.now();
      const metadata = normalizeStreamMetadata(initialMetadata);
      const renderedHistory = buildStreamingHistoryRenderState(
        initialContent,
        render.tools,
        'streaming_content',
        render.historyItems,
      );
      const perf = createFeishuCardPerfStats({
        now,
        createCardMs,
        sendMessageMs,
        initialPayloadBytes,
        initialComponentCount: render.componentCount,
      });
      recordFeishuCardApiPerf(perf, 'card.create', createCardMs, 'success');
      recordFeishuCardApiPerf(
        perf,
        replyToMessageId ? 'im.message.reply:interactive' : 'im.message.create:interactive',
        sendMessageMs,
        'success',
      );
      const state: FeishuCardState = {
        chatId,
        cardId,
        messageId,
        replyToMessageId,
        replyInThread,
        sequence: 0,
        continuationIndex: initialState?.continuationIndex ?? 1,
        startTime: initialState?.startTime ?? now,
        taskItems: initialState?.taskItems ?? [],
        toolCalls: initialTools,
        historyItems: initialState?.historyItems ?? [],
        injectedHistoryItems: initialState?.injectedHistoryItems ?? [],
        historyItemOffset: render.historyItemOffset,
        historyToolCallOffset: render.historyToolCallOffset,
        historyTextOffset: render.historyTextOffset,
        historyPayloadBytesLimit: initialState?.historyPayloadBytesLimit,
        renderedPageNext: render.next,
        renderedPageHasMore: render.hasMore,
        renderedForkSource: renderedForkSource(render),
        toolCallOffset: render.toolCallOffset,
        historyDriven: initialState?.historyDriven ?? false,
        thinking: initialState ? false : true,
        pendingText: initialState ? initialContent : null,
        pendingTasksText: initialTasksText,
        pendingStatusText: initialStatusText,
        terminalContextUsageText: initialState?.terminalContextUsageText ?? '',
        terminalLastResponseText: initialState?.terminalLastResponseText ?? '',
        terminalLastIoText: initialState?.terminalLastIoText ?? '',
        renderedText: buildStreamingTextContent(initialContent),
        renderedTextLayoutSignature: buildStreamingTextLayoutSignature(initialContent),
        renderedTasksText: initialTasksText,
        renderedHistoryElementIds: renderedHistory.elementIds,
        renderedHistoryItemCount: initialState?.historyDriven ? render.historyItems?.length || 0 : 0,
        renderedHistoryElementJson: renderedHistory.elementJson,
        renderedToolSnapshots: initialState?.historyDriven
          ? buildRenderedHistoryToolSnapshots(render.historyItems)
          : buildRenderedToolSnapshots(render.tools),
        renderedToolEventCounts: initialState?.historyDriven
          ? buildRenderedHistoryToolEventCounts(render.historyItems)
          : buildRenderedToolEventCounts(render.tools),
        renderedStatusText: initialStatusText,
        renderedHistorySignature: streamingHistorySignature(initialState?.historyDriven ? render.historyItems || [] : []),
        actionRows: initialActionRows,
        renderedActionSignature: cardActionRowsSignature(initialActionRows),
        metadata,
        renderedMetadataSignature: streamMetadataSignature(metadata),
        renderedComponentCount: render.componentCount,
        desiredRevision: 0,
        shadowRevision: 0,
        shadowTrust: 'trusted',
        lastUpdateAt: 0,
        throttleTimer: null,
        flushInFlight: flushCarry?.flushInFlight ?? null,
        backgroundFlushInFlight: flushCarry?.backgroundFlushInFlight ?? null,
        flushQueued: Boolean(render.hasMore || flushCarry?.flushQueued),
        lastFlushStartedAt: flushCarry?.lastFlushStartedAt ?? null,
        nextFlushEarliestAt: null,
        lastSuccessfulFlushAt: null,
        lastFlushErrorAt: null,
        lastFlushError: null,
        consecutiveFlushFailures: 0,
        lastFullRefreshAttemptAt: now,
        lastSuccessfulFullRefreshAt: null,
        perf,
      };
      this.activeCards.set(cardKey, state);
      const desiredTarget = this.streamReplyTargets.get(cardKey);
      if (desiredTarget && (desiredTarget.messageId !== state.replyToMessageId || desiredTarget.inThread !== state.replyInThread)) {
        this.markStreamingDesiredDirty(state);
        this.scheduleCardFlush(cardKey);
      }


      const latestActionRows = this.streamActionRows.get(cardKey) || [];
      if (!initialState && cardActionRowsSignature(latestActionRows) !== cardActionRowsSignature(actionRows)) {
        state.actionRows = latestActionRows;
        this.scheduleCardFlush(cardKey);
      }
      if (!initialState) {
        this.applyPendingCardCreateState(cardKey, state);
      }

      console.log(`[feishu-adapter] Streaming card created: streamKey=${cardKey}, cardId=${cardId}, msgId=${messageId}`);
      return true;
    } catch (err) {
      console.warn('[feishu-adapter] Failed to create streaming card:', err instanceof Error ? err.message : err);
      return false;
    }
  }

  /**
   * Update streaming card content with throttling.
   */
  private updateCardContent(chatId: string, text: string, streamKey?: string): void {
    const cardKey = this.resolveStreamKey(chatId, streamKey);
    const state = this.activeCards.get(cardKey);
    if (!state || !this.restClient) return;

    // Clear thinking state once text arrives
    if (state.thinking && text.trim()) {
      state.thinking = false;
    }
    state.pendingText = text;
    this.markStreamingDesiredDirty(state);

    this.scheduleCardFlush(cardKey);
  }

  private updateCardStatus(chatId: string, statusText: string, streamKey?: string): void {
    const cardKey = this.resolveStreamKey(chatId, streamKey);
    const state = this.activeCards.get(cardKey);
    if (!state || !this.restClient) return;
    state.pendingStatusText = statusText || INITIAL_STREAMING_STATUS;
    const contextUsage = extractTerminalContextUsage(state.pendingStatusText);
    if (contextUsage) {
      state.terminalContextUsageText = contextUsage;
    }
    const lastResponse = extractTerminalLastResponse(state.pendingStatusText);
    if (lastResponse) state.terminalLastResponseText = lastResponse;
    const lastIo = extractTerminalLastIo(state.pendingStatusText);
    if (lastIo) state.terminalLastIoText = lastIo;
    this.markStreamingDesiredDirty(state);
    this.scheduleCardFlush(cardKey);
  }

  private updateCardActions(chatId: string, actionRows: FeishuCardActionButton[][], streamKey?: string): void {
    const cardKey = this.resolveStreamKey(chatId, streamKey);
    const normalized = normalizeCardActionRows(actionRows);
    this.streamActionRows.set(cardKey, normalized);
    console.log('[feishu-adapter] Streaming card actions updated:', {
      streamKey: cardKey,
      chatId,
      ...summarizeCardActionRows(normalized),
      activeCard: this.activeCards.has(cardKey),
    });
    const state = this.activeCards.get(cardKey);
    if (!state || !this.restClient) return;
    state.actionRows = normalized;
    this.markStreamingDesiredDirty(state);
    this.scheduleCardFlush(cardKey);
  }

  private updateCardMetadata(chatId: string, metadata: StructuredStreamingUiMetadata, streamKey?: string): void {
    const cardKey = this.resolveStreamKey(chatId, streamKey);
    const normalized = normalizeStreamMetadata(metadata);
    this.pendingStreamMetadata.set(cardKey, normalized);
    const state = this.activeCards.get(cardKey);
    if (!state) {
      this.pendingCardCreateState(cardKey).metadata = normalized;
      return;
    }
    if (!this.restClient) return;
    state.metadata = normalized;
    this.markStreamingDesiredDirty(state);
    this.scheduleCardFlush(cardKey);
  }

  private updateTaskProgress(chatId: string, tasks: TaskProgressInfo[], streamKey?: string): void {
    const cardKey = this.resolveStreamKey(chatId, streamKey);
    const state = this.activeCards.get(cardKey);
    if (!state) return;
    state.taskItems = tasks;
    state.pendingTasksText = buildStreamingTaskContent(tasks) || EMPTY_STREAMING_TASKS;
    this.markStreamingDesiredDirty(state);
    this.scheduleCardFlush(cardKey);
  }

  private enqueueCardFlush(streamKey: string): void {
    const state = this.activeCards.get(streamKey);
    if (!state || state.restoringHistory || state.terminalWriteStarted) return;
    if (state.flushInFlight || state.backgroundFlushInFlight) {
      this.markCardFlushQueued(state);
      return;
    }

    state.lastFlushStartedAt = Date.now();
    // 先登记请求，再开始渲染；同步进入续卡时也必须继承同一个 in-flight promise。
    const flushPromise = Promise.resolve().then(() => this.flushCardUpdate(streamKey))
      .catch((err: unknown) => {
        const current = this.activeCards.get(streamKey);
        if (current) this.markCardFlushFailure(current, err);
        console.warn('[feishu-adapter] cardElement.content failed:', err instanceof Error ? err.message : err);
      })
      .finally(() => {
        const current = this.activeCards.get(streamKey);
        if (!current) return;
        if (current.flushInFlight !== flushPromise) return;
        current.flushInFlight = null;
        if (current.flushQueued) {
          current.flushQueued = false;
          this.scheduleCardFlush(streamKey);
        }
      });
    state.flushInFlight = flushPromise;
  }

  private scheduleCardFlush(streamKey: string): void {
    if (this.runtimeHandoffInProgress) return;
    const state = this.activeCards.get(streamKey);
    if (!state || state.restoringHistory || state.terminalWriteStarted) return;
    if (state.flushInFlight || state.backgroundFlushInFlight) {
      this.markCardFlushQueued(state);
      return;
    }

    const waitMs = Math.max(0, (state.nextFlushEarliestAt || 0) - Date.now());
    if (waitMs > 0) {
      if (!state.throttleTimer) {
        state.throttleTimer = setTimeout(() => {
          const current = this.activeCards.get(streamKey);
          if (current) current.throttleTimer = null;
          this.scheduleCardFlush(streamKey);
        }, waitMs);
        state.throttleTimer.unref?.();
      }
      return;
    }

    if (state.throttleTimer) {
      clearTimeout(state.throttleTimer);
      state.throttleTimer = null;
    }
    this.enqueueCardFlush(streamKey);
  }

  private currentStreamingCardRender(
    state: FeishuCardState,
    content: string,
    tasksText: string,
    statusText: string,
    actionRows: FeishuCardActionButton[][],
    metadata: StructuredStreamingUiMetadata,
    maxComponents = STREAMING_CARD_COMPONENT_LIMIT,
  ): StreamingCardRenderResult {
    return buildStreamingCardRender({
      content,
      tasksText,
      statusText,
      tools: state.toolCalls,
      actionRows,
      chatId: state.chatId,
      metadata,
      historyItems: state.historyDriven ? state.historyItems : undefined,
      splitOnUserInput: !state.replyInThread,
      historyItemOffset: state.historyItemOffset,
      historyToolCallOffset: state.historyToolCallOffset,
      historyTextOffset: state.historyTextOffset,
      payloadBytesLimit: state.historyPayloadBytesLimit,
      toolCallOffset: state.toolCallOffset,
      maxComponents,
    });
  }

  private shouldRolloverStreamingCard(
    state: FeishuCardState,
    content: string,
    tasksText: string,
    statusText: string,
    actionRows: FeishuCardActionButton[][],
    metadata: StructuredStreamingUiMetadata,
  ): StreamingCardRolloverOffsets | null {
    const fullRender = this.currentStreamingCardRender(
      state,
      content,
      tasksText,
      statusText,
      actionRows,
      metadata,
      Number.MAX_SAFE_INTEGER,
    );
    const payload = measureStreamingCardPayload(fullRender.body);
    const payloadReason = describeStreamingCardPayloadPressure(payload);
    if (!state.renderedPageHasMore && fullRender.componentCount < STREAMING_CARD_COMPONENT_LIMIT && !payloadReason) return null;

    const reason = fullRender.componentCount >= STREAMING_CARD_COMPONENT_LIMIT
      ? 'component_count'
      : payloadReason!;
    if (state.historyDriven && state.historyItems.length > 0) {
      const cursor = renderedHistoryContinuationCursor(state);
      if (historyCursorAdvanced(state, cursor)) {
        return {
          ...cursor,
          toolCallOffset: state.toolCallOffset,
          reason,
          componentCount: fullRender.componentCount,
          payload,
        };
      }
    }

    if (!state.historyDriven && state.toolCalls.length > 0) {
      const renderedToolCount = renderedStreamingToolCount(state);
      const nextOffset = renderedToolCount < state.toolCalls.length
        ? Math.min(state.toolCallOffset + renderedToolCount, Math.max(0, state.toolCalls.length - 1))
        : state.toolCallOffset;
      return {
        historyItemOffset: state.historyItemOffset,
        historyToolCallOffset: state.historyToolCallOffset,
        toolCallOffset: nextOffset,
        reason,
        componentCount: fullRender.componentCount,
        payload,
      };
    }

    return null;
  }

  private streamingCardContinuationOffsets(
    state: FeishuCardState,
  ): { historyItemOffset: number; historyToolCallOffset: number; toolCallOffset: number } {
    if (state.historyDriven && state.historyItems.length > 0) {
      return {
        ...renderedHistoryContinuationCursor(state),
        toolCallOffset: state.toolCallOffset,
      };
    }
    if (!state.historyDriven && state.toolCalls.length > 0) {
      const renderedToolCount = renderedStreamingToolCount(state);
      return {
        historyItemOffset: state.historyItemOffset,
        historyToolCallOffset: state.historyToolCallOffset,
        toolCallOffset: renderedToolCount < state.toolCalls.length
          ? Math.min(state.toolCallOffset + renderedToolCount, Math.max(0, state.toolCalls.length - 1))
          : state.toolCallOffset,
      };
    }
    return {
      historyItemOffset: state.historyItemOffset,
      historyToolCallOffset: state.historyToolCallOffset,
      toolCallOffset: state.toolCallOffset,
    };
  }

  private async rolloverStreamingCard(
    streamKey: string,
    state: FeishuCardState,
    offsets: HistoryPageCursor & { toolCallOffset: number },
    content: string,
    tasksText: string,
    statusText: string,
    actionRows: FeishuCardActionButton[][],
    metadata: StructuredStreamingUiMetadata,
    reason = 'component_count',
    replyTarget?: { messageId?: string; inThread: boolean },
  ): Promise<boolean> {
    const cardkit = (this.restClient as any)?.cardkit?.v1;
    if (!cardkit?.card?.settings) return false;

    const initialRevision = state.desiredRevision;
    const nextInitialState: StreamingCardInitialState = {
      replyInThread: replyTarget?.inThread ?? state.replyInThread,
      content,
      tasksText,
      statusText,
      taskItems: state.taskItems,
      toolCalls: state.toolCalls,
      historyItems: state.historyItems,
      injectedHistoryItems: state.injectedHistoryItems,
      historyDriven: state.historyDriven,
      metadata,
      actionRows,
      terminalContextUsageText: state.terminalContextUsageText,
      terminalLastResponseText: state.terminalLastResponseText,
      terminalLastIoText: state.terminalLastIoText,
      historyItemOffset: offsets.historyItemOffset,
      historyToolCallOffset: offsets.historyToolCallOffset,
      historyTextOffset: offsets.historyTextOffset,
      historyPayloadBytesLimit: state.historyPayloadBytesLimit,
      toolCallOffset: offsets.toolCallOffset,
      continuationIndex: state.continuationIndex + 1,
      startTime: state.startTime,
    };

    const flushCarry: StreamingCardFlushCarry = {
      flushInFlight: state.flushInFlight,
      backgroundFlushInFlight: state.backgroundFlushInFlight,
      flushQueued: state.flushQueued,
      lastFlushStartedAt: state.lastFlushStartedAt,
    };
    const created = await this._doCreateStreamingCard(
      state.chatId,
      replyTarget ? replyTarget.messageId : state.replyToMessageId,
      streamKey,
      nextInitialState,
      flushCarry,
    );
    if (created) {
      const next = this.activeCards.get(streamKey)!;
      // 创建请求期间仍可能接收新事件，不能用创建时的快照覆盖它们。
      next.desiredRevision = initialRevision;
      next.shadowRevision = initialRevision;
      if (state.desiredRevision !== initialRevision) {
        this.rebaseStreamingHistoryPage(next, state.historyItems);
        next.historyItems = state.historyItems;
        next.toolCalls = state.toolCalls;
        next.pendingText = state.pendingText;
        next.pendingTasksText = state.pendingTasksText;
        next.pendingStatusText = state.pendingStatusText;
        next.taskItems = state.taskItems;
        next.injectedHistoryItems = state.injectedHistoryItems;
        next.actionRows = state.actionRows;
        next.metadata = state.metadata;
        next.terminalContextUsageText = state.terminalContextUsageText;
        next.terminalLastResponseText = state.terminalLastResponseText;
        next.terminalLastIoText = state.terminalLastIoText;
        next.desiredRevision = state.desiredRevision;
        next.flushQueued = true;
      }
      try {
        await this.finalizeRolloverSourceCard(streamKey, state, reason === 'input_topic_changed' ? next.messageId : undefined);
      } catch (error) {
        // 新卡已发送，不能回滚到旧卡继续输出。
        console.warn('[feishu-adapter] Continuation sent but previous card finalization failed:', error);
      }
      console.log('[feishu-adapter] Streaming card rolled over after threshold:', {
        streamKey,
        previousCardId: state.cardId,
        nextIndex: nextInitialState.continuationIndex,
        historyItemOffset: offsets.historyItemOffset,
        historyToolCallOffset: offsets.historyToolCallOffset,
        toolCallOffset: offsets.toolCallOffset,
        reason,
      });
      return true;
    }

    this.markCardFlushFailure(state, new Error('Continuation card creation or delivery failed'));
    this.markCardFlushQueued(state);
    return false;
  }

  private async forceStreamingCardContinuationRollover(
    streamKey: string,
    state: FeishuCardState,
    content: string,
    tasksText: string,
    statusText: string,
    actionRows: FeishuCardActionButton[][],
    metadata: StructuredStreamingUiMetadata,
    reason: string,
  ): Promise<boolean> {
    // 真正的 payload 限制从“上一个已渲染 group”后续接，保留当前正在更新的 group。
    const offsets = this.streamingCardContinuationOffsets(state);
    console.log('[feishu-adapter] Streaming card forcing continuation rollover:', {
      streamKey,
      cardId: state.cardId,
      reason,
      historyItemOffset: offsets.historyItemOffset,
      historyToolCallOffset: offsets.historyToolCallOffset,
      toolCallOffset: offsets.toolCallOffset,
    });
    return this.rolloverStreamingCard(
      streamKey,
      state,
      offsets,
      content,
      tasksText,
      statusText,
      actionRows,
      metadata,
      reason,
    );
  }

  private async finalizeRolloverSourceCard(
    streamKey: string,
    state: FeishuCardState,
    nextTopicMessageId?: string,
  ): Promise<void> {
    const cardkit = (this.restClient as any)?.cardkit?.v1;
    const nowMs = Date.now();
    const statusText = joinFooterParts([
      nextTopicMessageId ? `回复已转到[新话题](https://${this.site === 'lark' ? 'applink.larksuite.com' : 'applink.feishu.cn'}/client/message/open?message_id=${encodeURIComponent(nextTopicMessageId)})` : '已续接到下一条',
      formatFooterClockTime(nowMs),
      `已运行 ${formatFooterDuration(nowMs - state.startTime)}`,
      resolveTerminalLastResponse(state),
      resolveTerminalContextUsage(state),
      resolveTerminalLastIo(state),
    ]);
    if (typeof cardkit?.cardElement?.content === 'function') {
      try {
        state.sequence += 1;
        const result = await this.withFeishuRequestTimeout(streamKey, 'cardElement.content:streaming_status:rollover', () => cardkit.cardElement.content({
          path: { card_id: state.cardId, element_id: 'streaming_status' },
          data: { content: statusText, sequence: state.sequence },
        }));
        assertFeishuApiOk(result, 'cardElement.content:streaming_status:rollover');
        state.renderedStatusText = statusText;
        this.markCardFlushSuccess(state);
      } catch (error) {
        this.markCardFlushFailure(state, error);
        console.warn('[feishu-adapter] Failed to update saturated streaming card status before rollover:', error instanceof Error ? error.message : error);
      }
    }

    if (typeof cardkit?.card?.settings !== 'function' || typeof cardkit?.card?.update !== 'function') {
      throw new Error('card.settings or card.update is unavailable');
    }
    try {
      state.sequence += 1;
      const settingsResult = await this.withFeishuRequestTimeout(streamKey, 'card.settings:rollover', () => cardkit.card.settings({
        path: { card_id: state.cardId },
        data: {
          settings: JSON.stringify({ streaming_mode: false }),
          sequence: state.sequence,
        },
      }));
      assertFeishuApiOk(settingsResult, 'card.settings:rollover');
      this.markCardFlushSuccess(state);

      // CardKit settings stop server-side streaming, but the Feishu client keeps the
      // original streaming card non-selectable until it receives static card JSON.
      // Rebuild only the last successfully rendered shadow so pending continuation
      // content remains exclusively on the next card.
      const renderedHistoryItems = state.historyDriven ? [] : undefined;
      const renderedToolCount = renderedStreamingToolCount(state);
      const renderedTools = state.historyDriven
        ? []
        : state.toolCalls.slice(state.toolCallOffset, state.toolCallOffset + renderedToolCount);
      const staticCard = buildStreamingCardBody(
        state.historyDriven ? state.pendingText || '' : state.renderedText || '',
        // The successfully delivered continuation now owns the live todo list.
        EMPTY_STREAMING_TASKS,
        statusText,
        renderedTools,
        [],
        state.chatId,
        state.metadata,
        renderedHistoryItems,
      );
      if (state.historyDriven) {
        const history = (staticCard.body as { elements: Array<Record<string, unknown>> }).elements
          .find((element) => element.element_id === 'stream_history');
        if (history) history.elements = state.renderedHistoryElementIds
          .map((id) => JSON.parse(state.renderedHistoryElementJson[id]!));
      }
      staticCard.config = { wide_screen_mode: true };
      const staticCardJson = await this.cardMath.json(JSON.stringify(staticCard));
      if (describeStreamingCardPayloadPressure(measureStreamingCardPayload(staticCard))) {
        throw new Error('Rollover source card exceeds payload budget');
      }

      state.sequence += 1;
      const updateResult = await this.withFeishuRequestTimeout(streamKey, 'card.update:rollover_static', () => cardkit.card.update({
        path: { card_id: state.cardId },
        data: {
          card: { type: 'card_json', data: staticCardJson },
          sequence: state.sequence,
        },
      }));
      assertFeishuApiOk(updateResult, 'card.update:rollover_static');
      this.saveForkCheckpoint(state, state.renderedForkSource, 'continued');
      this.markCardFlushSuccess(state);
    } catch (error) {
      this.markCardFlushFailure(state, error);
      console.warn('[feishu-adapter] Failed to finalize saturated streaming card before rollover:', error instanceof Error ? error.message : error);
      throw error;
    }
  }

  private async resetSaturatedStreamingCard(
    streamKey: string,
    state: FeishuCardState,
    content: string,
    tasksText: string,
    statusText: string,
    actionRows: FeishuCardActionButton[][],
    metadata: StructuredStreamingUiMetadata,
    desiredRevision = state.desiredRevision,
  ): Promise<boolean> {
    const offsets = this.streamingCardContinuationOffsets(state);
    const rolled = await this.rolloverStreamingCard(
      streamKey,
      state,
      offsets,
      content,
      tasksText,
      statusText,
      actionRows,
      metadata,
      'saturated_card',
    );
    if (rolled) return true;
    return this.flushFullCardRefresh(streamKey, state, content, tasksText, statusText, actionRows, metadata, desiredRevision);
  }

  private markStreamingDesiredDirty(state: FeishuCardState): void {
    state.desiredRevision += 1;
  }

  private snapshotStreamingDesiredState(state: FeishuCardState): StreamingDesiredSnapshot {
    const rawContent = state.pendingText || '';
    const actionRows = state.actionRows || [];
    const metadata = normalizeStreamMetadata(state.metadata);
    return {
      revision: state.desiredRevision,
      rawContent,
      content: buildStreamingTextContent(rawContent),
      contentLayoutSignature: buildStreamingTextLayoutSignature(rawContent),
      tasksText: state.pendingTasksText || EMPTY_STREAMING_TASKS,
      statusText: state.pendingStatusText || INITIAL_STREAMING_STATUS,
      actionRows,
      actionSignature: cardActionRowsSignature(actionRows),
      metadata,
      metadataSignature: streamMetadataSignature(metadata),
    };
  }

  private buildDesiredRenderSnapshot(
    state: FeishuCardState,
    snapshot: StreamingDesiredSnapshot,
  ): StreamingDesiredRenderSnapshot {
    const render = this.currentStreamingCardRender(
      state,
      snapshot.rawContent,
      snapshot.tasksText,
      snapshot.statusText,
      snapshot.actionRows,
      snapshot.metadata,
    );
    return {
      desired: snapshot,
      render,
      history: buildStreamingHistoryRenderState(
        snapshot.rawContent,
        render.tools,
        'streaming_content',
        render.historyItems,
      ),
      historySignature: streamingHistorySignature(render.historyItems || []),
    };
  }

  private logStreamingSyncPlan(streamKey: string, state: FeishuCardState, plan: StreamingSyncPlan): void {
    const importantElementIds = plan.diagnostics.incrementalElementIds.filter((elementId) => (
      elementId !== 'streaming_status'
      && elementId !== 'streaming_tasks'
    ));
    const shouldLog = plan.kind === 'fullRefresh'
      || plan.diagnostics.containsUserTextUpdate
      || importantElementIds.length > 0
      || plan.diagnostics.incrementalActionKinds.some((kind) => kind !== 'content');
    if (!shouldLog) return;
    console.log('[feishu-adapter] Streaming sync plan:', {
      event: 'perf.card.sync_plan',
      stream_key: streamKey,
      card_id: state.cardId,
      desired_revision: plan.snapshot.revision,
      shadow_revision: state.shadowRevision,
      shadow_trust: state.shadowTrust,
      operation: plan.kind,
      reason: plan.reason,
      action_count: plan.kind === 'batchUpdate' ? plan.actions.length : 0,
      incremental_action_count: plan.diagnostics.incrementalActionCount,
      incremental_action_kinds: plan.diagnostics.incrementalActionKinds,
      incremental_element_ids: plan.diagnostics.incrementalElementIds,
      important_element_ids: importantElementIds,
      desired_component_count: plan.diagnostics.desiredComponentCount,
      direct_refresh_threshold: plan.diagnostics.directRefreshThreshold,
      direct_refresh_rule: plan.diagnostics.directRefreshRule,
      contains_user_text_update: plan.diagnostics.containsUserTextUpdate,
      trust_after_success: plan.kind === 'batchUpdate' ? plan.trustAfterSuccess : undefined,
    });
  }

  private planStreamingSync(
    state: FeishuCardState,
    desiredRender: StreamingDesiredRenderSnapshot,
  ): StreamingSyncPlan {
    const snapshot = desiredRender.desired;
    const desiredHistory = desiredRender.history;
    const historySignature = desiredRender.historySignature;
    const historyAppendPlan = state.historyDriven
      ? buildStreamingHistoryAppendOperations(state, desiredHistory, typeof (this.restClient as any)?.cardkit?.v1?.cardElement?.patch === 'function')
      : { operations: [], requiresFullRefresh: false };
    const toolAppendPlan = state.historyDriven
      ? { operations: [], requiresFullRefresh: false }
      : buildStreamingToolAppendOperations(state, desiredHistory, desiredRender.render.tools);
    const diagnosticsFor = (
      updates: StreamingUpdateOperation[] = [],
      directRefreshRule?: StreamingSyncPlanDiagnostics['directRefreshRule'],
    ): StreamingSyncPlanDiagnostics => ({
      desiredComponentCount: desiredRender.render.componentCount,
      directRefreshThreshold: STREAMING_CARD_DIRECT_REFRESH_COMPONENT_THRESHOLD,
      incrementalActionCount: updates.length,
      incrementalActionKinds: updates.map((update) => update.kind),
      incrementalElementIds: updates.map((update) => update.elementId),
      containsUserTextUpdate: updates.some(streamingUpdateTouchesUserText),
      ...(directRefreshRule ? { directRefreshRule } : {}),
    });

    let fullRefreshReason: string | null = null;
    if (state.streamingModeExpired && (state.shadowTrust !== 'trusted' || snapshot.revision !== state.shadowRevision)) {
      fullRefreshReason = 'streaming_mode_expired';
    } else if (desiredRender.render.hasMore || state.historyTextOffset) {
      fullRefreshReason = 'history_page';
    } else if (state.shadowTrust !== 'trusted') {
      fullRefreshReason = `shadow_${state.shadowTrust}`;
    } else if (snapshot.actionSignature !== state.renderedActionSignature) {
      fullRefreshReason = 'action_signature_changed';
    } else if (snapshot.metadataSignature !== state.renderedMetadataSignature) {
      fullRefreshReason = 'metadata_signature_changed';
    } else if (snapshot.contentLayoutSignature !== state.renderedTextLayoutSignature) {
      fullRefreshReason = 'content_layout_signature_changed';
    } else if (historyAppendPlan.requiresFullRefresh) {
      fullRefreshReason = 'history_append_requires_full_refresh';
    } else if (toolAppendPlan.requiresFullRefresh) {
      fullRefreshReason = 'tool_append_requires_full_refresh';
    } else if (!state.historyDriven && historySignature !== state.renderedHistorySignature) {
      fullRefreshReason = 'history_signature_changed';
    } else if (!state.historyDriven && this.shouldFullRefreshCard(state, Date.now())) {
      fullRefreshReason = 'periodic_refresh';
    }

    if (fullRefreshReason) {
      return {
        kind: 'fullRefresh',
        reason: fullRefreshReason,
        snapshot,
        diagnostics: diagnosticsFor(),
      };
    }

    const updates: StreamingUpdateOperation[] = [];
    if (!state.historyDriven && snapshot.content !== state.renderedText) {
      updates.push({
        kind: 'content',
        elementId: 'streaming_content',
        content: snapshot.content,
        onSuccess: () => {
          state.renderedText = snapshot.content;
          state.renderedHistoryElementJson.streaming_content = desiredHistory.elementJson.streaming_content || state.renderedHistoryElementJson.streaming_content;
        },
      });
    }

    for (const operation of [...historyAppendPlan.operations, ...toolAppendPlan.operations]) {
      updates.push({
        kind: operation.kind,
        elementId: operation.elementId,
        targetElementId: operation.targetElementId,
        element: operation.element,
        elementJson: operation.elementJson,
        content: operation.content,
        partialElement: operation.partialElement,
        snapshot: operation.snapshot,
        eventCount: operation.eventCount,
        preservesPanelState: operation.preservesPanelState,
        onSuccess: () => {
          if (!state.renderedHistoryElementIds.includes(operation.elementId) && operation.targetElementId === 'stream_history') {
            state.renderedHistoryElementIds.push(operation.elementId);
          }
          const historyElementId = operation.historyElementId || (operation.targetElementId === 'stream_history'
            ? operation.elementId
            : operation.kind === 'content'
              ? operation.elementId
              : operation.kind === 'patch'
                ? operation.elementId
                : operation.targetElementId);
          if (historyElementId) {
            state.renderedHistoryElementJson[historyElementId] = operation.elementJson;
          }
          const toolElementId = operation.historyElementId || (operation.targetElementId === 'stream_history' ? operation.elementId : operation.targetElementId);
          if (toolElementId && operation.snapshot) {
            state.renderedToolSnapshots[toolElementId] = operation.snapshot;
          }
          if (toolElementId && operation.eventCount) {
            state.renderedToolEventCounts[toolElementId] = operation.eventCount;
          }
          if (renderedHistoryMatchesDesired(state, desiredHistory)) {
            state.renderedHistorySignature = historySignature;
            state.renderedHistoryItemCount = desiredRender.render.historyItems?.length || 0;
            state.renderedForkSource = renderedForkSource(desiredRender.render);
          }
        },
      });
    }

    if (snapshot.tasksText !== state.renderedTasksText) {
      updates.push({
        kind: 'content',
        elementId: 'streaming_tasks',
        content: snapshot.tasksText,
        onSuccess: () => {
          state.renderedTasksText = snapshot.tasksText;
        },
      });
    }
    if (snapshot.statusText !== state.renderedStatusText) {
      updates.push({
        kind: 'content',
        elementId: 'streaming_status',
        content: snapshot.statusText,
        onSuccess: () => {
          state.renderedStatusText = snapshot.statusText;
        },
      });
    }

    if (updates.length === 0) {
      return { kind: 'noop', reason: 'desired_matches_shadow', snapshot, diagnostics: diagnosticsFor(updates) };
    }

    const containsUserTextUpdate = updates.some(streamingUpdateTouchesUserText);
    const hasBatchUpdateCandidate = streamingUpdatesHaveBatchUpdateCandidate(updates);
    const directRefreshRule = containsUserTextUpdate
      ? 'user_text'
      : hasBatchUpdateCandidate && !updates.some((update) => update.preservesPanelState)
        && desiredRender.render.componentCount <= STREAMING_CARD_DIRECT_REFRESH_COMPONENT_THRESHOLD
        ? 'small_card'
        : null;
    if (directRefreshRule) {
      return {
        kind: 'fullRefresh',
        reason: directRefreshRule === 'user_text'
          ? 'direct_refresh_user_text'
          : 'direct_refresh_small_card',
        snapshot,
        diagnostics: diagnosticsFor(updates, directRefreshRule),
      };
    }

    return {
      kind: 'batchUpdate',
      reason: 'incremental_diff',
      snapshot,
      actions: updates,
      desiredHistory,
      historySignature,
      trustAfterSuccess: updates.some((update) => update.kind === 'patch' && !update.preservesPanelState) ? 'weak' : 'trusted',
      diagnostics: diagnosticsFor(updates),
    };
  }

  /**
   * Flush pending card update to Feishu API.
   */
  private async flushCardUpdate(streamKey: string): Promise<void> {
    const state = this.activeCards.get(streamKey);
    if (!state || state.restoringHistory || state.terminalWriteStarted || !this.restClient) return;
    const cardkit = (this.restClient as any).cardkit?.v1;
    if (!cardkit?.cardElement?.content) return;

    const snapshot = this.snapshotStreamingDesiredState(state);
    const replyTarget = this.streamReplyTargets.get(streamKey);
    if (replyTarget && (replyTarget.messageId !== state.replyToMessageId || replyTarget.inThread !== state.replyInThread)) {
      await this.rolloverStreamingCard(streamKey, state, {
        historyItemOffset: state.historyItemOffset, historyToolCallOffset: state.historyToolCallOffset,
        historyTextOffset: state.historyTextOffset, toolCallOffset: state.toolCallOffset,
      }, snapshot.rawContent, snapshot.tasksText, snapshot.statusText, snapshot.actionRows, snapshot.metadata,
      'input_topic_changed', replyTarget);
      return;
    }
    const rolloverOffsets = this.shouldRolloverStreamingCard(
      state,
      snapshot.rawContent,
      snapshot.tasksText,
      snapshot.statusText,
      snapshot.actionRows,
      snapshot.metadata,
    );
    if (rolloverOffsets) {
      console.log('[feishu-adapter] Streaming card threshold reached; opening continuation card:', {
        stream_key: streamKey,
        card_id: state.cardId,
        reason: rolloverOffsets.reason,
        component_count: rolloverOffsets.componentCount,
        payload_bytes: rolloverOffsets.payload?.payloadBytes,
        payload_chars: rolloverOffsets.payload?.payloadChars,
        markdown_count: rolloverOffsets.payload?.markdownCount,
        limit: STREAMING_CARD_COMPONENT_LIMIT,
        payload_bytes_limit: STREAMING_CARD_PAYLOAD_BYTES_LIMIT,
        markdown_count_limit: STREAMING_CARD_MARKDOWN_COUNT_LIMIT,
      });
      await this.rolloverStreamingCard(
        streamKey,
        state,
        rolloverOffsets,
        snapshot.rawContent,
        snapshot.tasksText,
        snapshot.statusText,
        snapshot.actionRows,
        snapshot.metadata,
        rolloverOffsets.reason,
      );
      return;
    }
    const projectedRender = this.currentStreamingCardRender(
      state,
      snapshot.rawContent,
      snapshot.tasksText,
      snapshot.statusText,
      snapshot.actionRows,
      snapshot.metadata,
      Number.MAX_SAFE_INTEGER,
    );
    const observedComponentCount = Math.max(state.renderedComponentCount, projectedRender.componentCount);
    if (observedComponentCount >= STREAMING_CARD_COMPONENT_LIMIT - 10) {
      console.log('[feishu-adapter] Streaming card component count approaching rollover threshold:', {
        streamKey,
        cardId: state.cardId,
        componentCount: observedComponentCount,
        limit: STREAMING_CARD_COMPONENT_LIMIT,
      });
    }

    const desiredRender = this.buildDesiredRenderSnapshot(state, snapshot);
    const plan = this.planStreamingSync(state, desiredRender);
    this.logStreamingSyncPlan(streamKey, state, plan);
    if (plan.kind === 'noop') {
      state.renderedForkSource = renderedForkSource(desiredRender.render);
      state.perf.noopCount += 1;
      return;
    }
    state.perf.flushAttempts += 1;
    if (plan.kind === 'fullRefresh') {
      state.perf.fullRefreshCount += 1;
      state.perf.fullRefreshReasons[plan.reason] = (state.perf.fullRefreshReasons[plan.reason] || 0) + 1;
      const refreshed = await this.flushFullCardRefresh(
        streamKey,
        state,
        plan.snapshot.rawContent,
        plan.snapshot.tasksText,
        plan.snapshot.statusText,
        plan.snapshot.actionRows,
        plan.snapshot.metadata,
        plan.snapshot.revision,
      );
      if (refreshed) {
        state.perf.flushSuccesses += 1;
        if (state.desiredRevision !== snapshot.revision) {
          this.markCardFlushQueued(state);
        }
        return;
      }
      state.perf.flushFailures += 1;
      if (state.desiredRevision !== snapshot.revision) {
        this.markCardFlushQueued(state);
      }
      return;
    }

    state.perf.batchUpdateCount += 1;
    const failuresBefore = state.consecutiveFlushFailures;
    await this.executeStreamingSyncPlan(streamKey, state, cardkit, plan);
    if (state.desiredRevision !== snapshot.revision) {
      this.markCardFlushQueued(state);
    }
    if (state.consecutiveFlushFailures > failuresBefore) {
      state.perf.flushFailures += 1;
    } else {
      state.perf.flushSuccesses += 1;
    }
  }

  private async executeStreamingSyncPlan(
    streamKey: string,
    state: FeishuCardState,
    cardkit: any,
    plan: StreamingBatchUpdatePlan,
  ): Promise<void> {
    const updates = plan.actions;
    const projectedComponentCount = updates.reduce(
      (count, update) => count + countStreamingUpdateComponentDelta(update),
      state.renderedComponentCount,
    );
    if (projectedComponentCount >= STREAMING_CARD_COMPONENT_LIMIT) {
      console.log('[feishu-adapter] Streaming card component threshold reached; opening continuation card:', {
        streamKey,
        cardId: state.cardId,
        currentComponentCount: state.renderedComponentCount,
        projectedComponentCount,
        limit: STREAMING_CARD_COMPONENT_LIMIT,
      });
      const reset = await this.resetSaturatedStreamingCard(
        streamKey,
        state,
        plan.snapshot.rawContent,
        plan.snapshot.tasksText,
        plan.snapshot.statusText,
        plan.snapshot.actionRows,
        plan.snapshot.metadata,
        plan.snapshot.revision,
      );
      if (reset) return;
      console.warn('[feishu-adapter] Skipping streaming card update because it would exceed the component limit:', {
        streamKey,
        cardId: state.cardId,
        currentComponentCount: state.renderedComponentCount,
        projectedComponentCount,
        limit: STREAMING_CARD_COMPONENT_LIMIT,
      });
      return;
    }

    const cardId = state.cardId;
    for (let index = 0; index < updates.length; index += 1) {
      const update = updates[index]!;
      state.sequence++;
      try {
        const batchableUpdates: typeof updates = [];
        // CardKit batch add_elements can acknowledge a nested panel before its
        // children are addressable (real API: 300313 on the following content
        // update). Tool operations use the explicit element endpoints in order.
        if (!update.preservesPanelState && (update.kind === 'create' || update.kind === 'patch')) {
          for (let batchIndex = index; batchIndex < updates.length; batchIndex += 1) {
            const item = updates[batchIndex]!;
            if (item.preservesPanelState || (item.kind !== 'create' && item.kind !== 'patch')) break;
            batchableUpdates.push(item);
          }
        }
        if (
          batchableUpdates.length > 0
          && (batchableUpdates.length > 1 || batchableUpdates.some((item) => item.kind === 'patch'))
          && typeof cardkit.card?.batchUpdate === 'function'
        ) {
          const actions = await Promise.all(batchableUpdates.map(async (item) => {
            if (item.kind === 'patch') {
              if (!item.partialElement) throw new Error('batch patch partialElement is unavailable');
              return {
                action: 'partial_update_element',
                element_id: item.elementId,
                partial_element: await this.cardMath.json(JSON.stringify(item.partialElement)),
              };
            }
            if (!item.element) throw new Error('batch create element is unavailable');
            const action: Record<string, unknown> = {
              action: 'add_elements',
              type: 'append',
              elements: await this.cardMath.json(JSON.stringify([item.element])),
            };
            if (item.targetElementId) action.target_element_id = item.targetElementId;
            return action;
          }));
          const batchStartedAt = Date.now();
          if (this.activeCards.get(streamKey) !== state || state.terminalWriteStarted) return;
          const result = await this.withFeishuRequestTimeout(streamKey, `card.batchUpdate:${batchableUpdates.map((item) => item.elementId).join(',')}`, () => cardkit.card.batchUpdate({
            path: { card_id: cardId },
            data: {
              actions: JSON.stringify(actions),
              sequence: state.sequence,
            },
          }));
          const batchDurationMs = Date.now() - batchStartedAt;
          assertFeishuApiOk(result, 'card.batchUpdate');
          for (const item of batchableUpdates) {
            emitRealE2eStreamCardCheckpoint({
              kind: 'element',
              streamKey,
              cardId,
              elementId: item.elementId,
              status: 'streaming',
              sequence: state.sequence,
              markdownTexts: item.content ? [item.content] : undefined,
            });
            item.onSuccess();
            state.renderedComponentCount += countStreamingUpdateComponentDelta(item);
          }
          this.markCardFlushSuccess(state);
          const hasHighRiskAction = batchableUpdates.some((item) => item.kind === 'patch' && !item.preservesPanelState);
          state.shadowTrust = batchDurationMs >= CARD_SLOW_BATCH_REFRESH_THRESHOLD_MS || hasHighRiskAction
            ? 'weak'
            : plan.trustAfterSuccess;
          if (state.shadowTrust === 'weak') {
            console.log('[feishu-adapter] Streaming batch shadow downgraded:', {
              streamKey,
              cardId,
              durationMs: batchDurationMs,
              hasHighRiskAction,
              thresholdMs: CARD_SLOW_BATCH_REFRESH_THRESHOLD_MS,
            });
          }
          if (index >= updates.length - 1) {
            state.shadowRevision = plan.snapshot.revision;
          }
          index += batchableUpdates.length - 1;
          if (state.desiredRevision !== plan.snapshot.revision) {
            this.markCardFlushQueued(state);
            break;
          }
          if (index < updates.length - 1) {
            this.markCardFlushQueued(state);
            break;
          }
          continue;
        }

        if (update.kind === 'content') {
          const sequence = state.sequence;
          const previousJson = Object.values(state.renderedHistoryElementJson).find(json => json.includes(`"${update.elementId}"`));
          const replaceMathElement = findMarkdownFormulas(update.content || '').length > 0
            || (previousJson && renderedElementHasFormula(JSON.parse(previousJson), update.elementId));
          // Rendering is local work. Start the API timeout only when the
          // payload is ready, so a slow image cannot launch overlapping retries.
          const element = replaceMathElement ? JSON.stringify(await this.cardMath.element({ tag: 'markdown',
            element_id: update.elementId, content: update.content || '', text_align: 'left', text_size: 'normal' })) : undefined;
          if (this.activeCards.get(streamKey) !== state || state.terminalWriteStarted) return;
          const backgroundPromise = this.dispatchFeishuRequestInBackground(
            streamKey,
            `cardElement.${replaceMathElement ? 'update' : 'content'}:${update.elementId}`,
            () => replaceMathElement
              ? cardkit.cardElement.update({
                path: { card_id: cardId, element_id: update.elementId },
                data: { element, sequence },
              })
              : cardkit.cardElement.content({
                path: { card_id: cardId, element_id: update.elementId },
                data: { content: update.content || '', sequence },
              }),
            {
              onSuccess: () => {
                const current = this.activeCards.get(streamKey);
                if (!current || current.cardId !== cardId) return;
                emitRealE2eStreamCardCheckpoint({
                  kind: 'element',
                  streamKey,
                  cardId,
                  elementId: update.elementId,
                  status: 'streaming',
                  sequence,
                  markdownTexts: update.content ? [update.content] : undefined,
                });
                update.onSuccess();
                current.renderedComponentCount += countStreamingUpdateComponentDelta(update);
                this.markCardFlushSuccess(current);
                current.shadowTrust = 'trusted';
                if (index >= updates.length - 1) {
                  current.shadowRevision = plan.snapshot.revision;
                }
                if (current.desiredRevision !== plan.snapshot.revision || index < updates.length - 1) {
                  this.markCardFlushQueued(current);
                }
              },
              onError: async (err) => {
                const current = this.activeCards.get(streamKey);
                if (!current || current.cardId !== cardId) return;
                if (isFeishuCardStreamingExpiredError(err)) {
                  current.streamingModeExpired = true;
                  this.markCardFlushQueued(current);
                  return;
                }
                if (isFeishuCardPayloadLimitError(err)) {
                  // Keep this request in flight through the state handoff. Otherwise
                  // its cleanup runs on the source card before the continuation
                  // installs the copied promise, permanently blocking future flushes.
                  const rolled = await this.forceStreamingCardContinuationRollover(
                    streamKey,
                    current,
                    plan.snapshot.rawContent,
                    plan.snapshot.tasksText,
                    plan.snapshot.statusText,
                    plan.snapshot.actionRows,
                    plan.snapshot.metadata,
                    'feishu_payload_limit',
                  );
                  if (rolled) return;
                  const latest = this.activeCards.get(streamKey);
                  if (!latest || latest.cardId !== cardId) return;
                  this.markCardFlushFailure(latest, err);
                  this.markCardFlushQueued(latest);
                  return;
                }
                this.markCardFlushFailure(current, err);
                console.warn(
                  `[feishu-adapter] cardElement.${update.kind} failed for ${update.elementId}:`,
                  err instanceof Error ? err.message : err,
                );
                this.markCardFlushQueued(current);
              },
            },
          );
          state.backgroundFlushInFlight = backgroundPromise;
          backgroundPromise.finally(() => {
            const current = this.activeCards.get(streamKey);
            if (!current || current.backgroundFlushInFlight !== backgroundPromise) return;
            current.backgroundFlushInFlight = null;
            if (current.flushQueued) {
              current.flushQueued = false;
              this.scheduleCardFlush(streamKey);
            }
          });
          break;
        }

        if (update.kind === 'create') {
          if (!cardkit.cardElement?.create || !update.element) {
            throw new Error('cardElement.create is unavailable');
          }
          const elements = await this.cardMath.json(JSON.stringify([update.element]));
          if (this.activeCards.get(streamKey) !== state || state.terminalWriteStarted) return;
          const result = await this.withFeishuRequestTimeout(streamKey, `cardElement.create:${update.elementId}`, () => cardkit.cardElement.create({
            path: { card_id: cardId },
            data: {
              type: 'append',
              ...(update.targetElementId ? { target_element_id: update.targetElementId } : {}),
              elements,
              sequence: state.sequence,
            },
          }));
          assertFeishuApiOk(result, `cardElement.create:${update.elementId}`);
        } else if (update.kind === 'patch') {
          if (!cardkit.cardElement?.patch || !update.partialElement) {
            throw new Error('cardElement.patch is unavailable');
          }
          const partialElement = await this.cardMath.json(JSON.stringify(update.partialElement));
          if (this.activeCards.get(streamKey) !== state || state.terminalWriteStarted) return;
          const result = await this.withFeishuRequestTimeout(streamKey, `cardElement.patch:${update.elementId}`, () => cardkit.cardElement.patch({
            path: { card_id: cardId, element_id: update.elementId },
            data: {
              partial_element: partialElement,
              sequence: state.sequence,
            },
          }));
          assertFeishuApiOk(result, `cardElement.patch:${update.elementId}`);
        }
        emitRealE2eStreamCardCheckpoint({
          kind: 'element',
          streamKey,
          cardId,
          elementId: update.elementId,
          status: 'streaming',
          sequence: state.sequence,
          markdownTexts: update.content ? [update.content] : undefined,
        });
        update.onSuccess();
        state.renderedComponentCount += countStreamingUpdateComponentDelta(update);
        this.markCardFlushSuccess(state);
        state.shadowTrust = update.kind === 'patch' && !update.preservesPanelState ? 'weak' : 'trusted';
        if (index >= updates.length - 1) {
          state.shadowRevision = plan.snapshot.revision;
        }
        if (state.desiredRevision !== plan.snapshot.revision) {
          this.markCardFlushQueued(state);
          break;
        }
        if (index < updates.length - 1) {
          this.markCardFlushQueued(state);
          break;
        }
      } catch (err) {
        if (isFeishuCardStreamingExpiredError(err)) {
          state.streamingModeExpired = true;
          this.markCardFlushQueued(state);
          break;
        } else if (isFeishuCardPayloadLimitError(err)) {
          const rolled = await this.forceStreamingCardContinuationRollover(
            streamKey,
            state,
            plan.snapshot.rawContent,
            plan.snapshot.tasksText,
            plan.snapshot.statusText,
            plan.snapshot.actionRows,
            plan.snapshot.metadata,
            'feishu_payload_limit',
          );
          if (rolled) return;
        } else if (isFeishuCardElementLimitError(err)) {
          const reset = await this.resetSaturatedStreamingCard(
            streamKey,
            state,
            plan.snapshot.rawContent,
            plan.snapshot.tasksText,
            plan.snapshot.statusText,
            plan.snapshot.actionRows,
            plan.snapshot.metadata,
            plan.snapshot.revision,
          );
          if (reset) return;
        } else if (update.kind === 'create') {
          const refreshed = await this.flushFullCardRefresh(
            streamKey,
            state,
            plan.snapshot.rawContent,
            plan.snapshot.tasksText,
            plan.snapshot.statusText,
            plan.snapshot.actionRows,
            plan.snapshot.metadata,
            plan.snapshot.revision,
          );
          if (refreshed) return;
        }
        this.markCardFlushFailure(state, err);
        console.warn(
          `[feishu-adapter] cardElement.${update.kind} failed for ${update.elementId}:`,
          err instanceof Error ? err.message : err,
        );
        this.markCardFlushQueued(state);
        break;
      }
    }
  }

  /**
   * Update tool progress in the streaming card.
   */
  private updateToolProgress(chatId: string, tools: ToolCallInfo[], streamKey?: string): void {
    const cardKey = this.resolveStreamKey(chatId, streamKey);
    const state = this.activeCards.get(cardKey);
    if (!state) return;
    state.toolCalls = tools;
    this.markStreamingDesiredDirty(state);
    this.scheduleCardFlush(cardKey);
  }

  private updateStreamingHistory(chatId: string, items: StreamingHistoryItem[], streamKey?: string): void {
    const cardKey = this.resolveStreamKey(chatId, streamKey);
    const state = this.activeCards.get(cardKey);
    if (!state) return;
    this.rebaseStreamingHistoryPage(state, items);
    state.historyItems = items;
    state.historyDriven = true;
    this.markStreamingDesiredDirty(state);
    this.scheduleCardFlush(cardKey);
  }

  private rebaseStreamingHistoryPage(state: FeishuCardState, items: StreamingHistoryItem[]): void {
    // A partial replay is not a replacement of the text underlying the saved cursor.
    if (state.restoringHistory) return;
    const startChanged = !historyTextCursorMatches(state.historyItems, items, state);
    const endChanged = state.renderedPageNext
      && !historyTextCursorMatches(state.historyItems, items, state.renderedPageNext);
    if (!startChanged && !endChanged) return;
    if (startChanged) state.historyTextOffset = 0;
    // 旧页的确认位置属于旧文本；先原地重绘新版，再计算是否继续分页。
    state.renderedPageNext = undefined;
    state.renderedPageHasMore = false;
    state.renderedHistoryItemCount = 0;
    state.shadowTrust = 'unknown';
  }

  private async awaitCardFlushCompletion(
    streamKey: string,
    timeoutMs = this.getCardRequestTimeoutMs() + Math.max(0, this.cardFinalizeFlushWaitExtraMs),
  ): Promise<boolean> {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    while (true) {
      const state = this.activeCards.get(streamKey);
      if (!state) return true;
      const inFlight = state.flushInFlight;
      if (inFlight) {
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) return false;
        if (!await this.waitForCardFlushPromise(inFlight, remainingMs)) return false;
        continue;
      }
      const backgroundInFlight = state.backgroundFlushInFlight;
      if (backgroundInFlight) {
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) return false;
        if (!await this.waitForCardFlushPromise(backgroundInFlight, remainingMs)) return false;
        continue;
      }
      if (Date.now() >= deadline) return false;
      if (state.flushQueued) {
        state.flushQueued = false;
        this.scheduleCardFlush(streamKey);
        continue;
      }
      return true;
    }
  }

  private async waitForCardFlushPromise(promise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise.then(() => true, () => true),
        new Promise<boolean>((resolve) => {
          timeoutHandle = setTimeout(() => resolve(false), timeoutMs);
        }),
      ]);
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
    }
  }

  /**
   * Finalize the streaming card: close streaming mode, update with final content + footer.
   */
  private async finalizeCard(
    chatId: string,
    status: 'completed' | 'interrupted' | 'error',
    responseText: string,
    streamKey?: string,
  ): Promise<boolean> {
    const cardKey = this.resolveStreamKey(chatId, streamKey);
    // Wait for in-flight card creation to complete before finalizing
    const pending = this.cardCreatePromises.get(cardKey) || this.scheduledCardCreatePromises.get(cardKey);
    if (pending) {
      try { await pending; } catch { /* creation failed — no card to finalize */ }
    }

    const initialState = this.activeCards.get(cardKey);
    if (!initialState || !this.restClient) return false;
    this.onStreamHistoryReplayComplete(chatId, cardKey);
    let state: FeishuCardState = initialState;
    const cardkit = (this.restClient as any).cardkit?.v1;
    if (!cardkit?.card?.settings || !cardkit?.card?.update) return false;

    // Clear any pending throttle timer
    if (state.throttleTimer) {
      clearTimeout(state.throttleTimer);
      state.throttleTimer = null;
    }
    const target = this.streamReplyTargets.get(cardKey);
    if (target && (target.messageId !== state.replyToMessageId || target.inThread !== state.replyInThread)) this.enqueueCardFlush(cardKey);
    const finalizeWaitStartedAt = Date.now();
    const stateBeforeFlushWait = state;
    const flushed = await this.awaitCardFlushCompletion(cardKey);
    const activeState = this.activeCards.get(cardKey);
    if (!activeState) return false;
    state = activeState;
    const finalTarget = this.streamReplyTargets.get(cardKey);
    if (flushed && finalTarget && (finalTarget.messageId !== state.replyToMessageId || finalTarget.inThread !== state.replyInThread)) return false;
    if (state !== stateBeforeFlushWait) {
      console.log('[feishu-adapter] Card finalization adopted continuation card after flush handoff:', {
        stream_key: cardKey,
        previous_card_id: stateBeforeFlushWait.cardId,
        card_id: state.cardId,
      });
    }
    if (state.throttleTimer) {
      clearTimeout(state.throttleTimer);
      state.throttleTimer = null;
    }
    state.perf.finalizeWaitMs = Date.now() - finalizeWaitStartedAt;
    if (!flushed) {
      console.warn(`[feishu-adapter] Card finalize proceeding after flush wait timeout: streamKey=${cardKey}`);
      state.flushInFlight = null;
      state.flushQueued = false;
    }

    let terminalReactionEmoji: string | null = null;
    let streamingModeClosed = false;
    let historyDrained = false;
    try {
      let finalCardJson: string;
      let finalRender: StreamingCardRenderResult;
      let finalBody: Record<string, unknown>;
      let finalComponentCount: number;
      let elapsedMs: number;
      // 公式出站转换会增加真实字节数。关闭流式模式前验证最终页，
      // 超限时缩小同一分页器的预算，再排空剩余页，不能只写完成状态。
      for (;;) {
        state.terminalWriteStarted = false;
        historyDrained = false;
        // 批量恢复可能仍有多页。逐页确认发送，最后才写终态；失败从未完成页恢复。
        while (state.historyDriven) {
          const remaining = this.currentStreamingCardRender(state, state.pendingText || '',
            state.pendingTasksText || '', state.pendingStatusText || '', state.actionRows, state.metadata);
          if (!remaining.hasMore && !state.renderedPageHasMore) break;
          const previousCardId = state.cardId;
          const previousRevision = state.shadowRevision;
          this.enqueueCardFlush(cardKey);
          if (!await this.awaitCardFlushCompletion(cardKey)) return false;
          state = this.activeCards.get(cardKey)!;
          if (state.cardId === previousCardId && (state.consecutiveFlushFailures > 0
            || (state.shadowRevision === previousRevision && !state.renderedPageHasMore))) return false;
        }
        historyDrained = true;
        state.terminalWriteStarted = true;

        // 先构造并检查最终卡，避免关闭流式模式后才发现超限。
        const statusLabels: Record<string, string> = {
          completed: '',
          interrupted: '⚠️ 已停止',
          error: extractTerminalErrorStatus(state.pendingStatusText) || '❌ 异常',
        };
        const finalizedAtMs = Date.now();
        elapsedMs = finalizedAtMs - state.startTime;
        const footer = {
          status: statusLabels[status] ?? status,
          currentTime: formatFooterClockTime(finalizedAtMs),
          elapsed: `已运行 ${formatFooterDuration(elapsedMs)}`,
          lastResponse: resolveTerminalLastResponse(state),
          context: resolveTerminalContextUsage(state),
          lastIo: resolveTerminalLastIo(state),
        };

        const existingText = state.pendingText || '';
        const trimmedExisting = existingText.trim();
        const trimmedResponse = responseText.trim();
        let finalText = trimmedResponse || trimmedExisting;
        // Structured history already owns the answer. A terminal reason belongs
        // in its own row; merging the answer into it would render that text twice.
        if (!state.historyDriven && trimmedExisting && trimmedResponse && trimmedResponse !== trimmedExisting && !trimmedExisting.includes(trimmedResponse)) {
          finalText = `${trimmedExisting}\n\n${trimmedResponse}`;
        }

        finalRender = this.currentStreamingCardRender(state, finalText,
          state.pendingTasksText || '', state.pendingStatusText || '', state.actionRows, state.metadata);
        finalCardJson = await this.cardMath.json(buildFinalCardJson(finalText, state.taskItems, finalRender.tools,
          footer, status, state.actionRows, state.chatId, state.metadata, finalRender.historyItems));
        finalBody = JSON.parse(finalCardJson);
        finalComponentCount = countFeishuCardComponents(finalBody);
        if (finalComponentCount > STREAMING_CARD_COMPONENT_LIMIT
          || describeStreamingCardPayloadPressure(measureStreamingCardPayload(finalBody))) {
          const budget = Math.floor((state.historyPayloadBytesLimit || STREAMING_CARD_PAYLOAD_BYTES_LIMIT) * 0.75);
          if (!state.historyDriven || budget <= STREAMING_CARD_FOOTER_RESERVE_BYTES) {
            throw new Error('Final card exceeds payload budget');
          }
          state.historyPayloadBytesLimit = budget;
          this.markStreamingDesiredDirty(state);
          continue;
        }
        break;
      }

      // 最终页已满足预算，此时关闭流式模式。
      state.sequence++;
      const settingsStartedAt = Date.now();
      const settingsResult = await this.withFeishuRequestTimeout(cardKey, 'card.settings', () => cardkit.card.settings({
        path: { card_id: state.cardId },
        data: {
          settings: JSON.stringify({ streaming_mode: false }),
          sequence: state.sequence,
        },
      }));
      state.perf.settingsMs = Date.now() - settingsStartedAt;
      assertFeishuApiOk(settingsResult, 'card.settings');
      streamingModeClosed = true;

      state.perf.finalPayloadBytes = Buffer.byteLength(finalCardJson, 'utf8');
      state.perf.finalComponentCount = finalComponentCount;
      recordFeishuCardPayloadPerf(state.perf, state.perf.finalPayloadBytes, finalComponentCount);
      terminalReactionEmoji = status === 'completed'
        ? COMPLETED_EMOJI
        : status === 'error'
          ? ERROR_EMOJI
          : null;

      state.sequence++;
      console.log('[feishu-adapter] Final card update payload:', {
        stream_key: cardKey,
        card_id: state.cardId,
        status,
        sequence: state.sequence,
        component_count: finalComponentCount,
        ...summarizeCardJsonForLog(finalCardJson),
      });
      emitRealE2eStreamCardCheckpoint({
        kind: 'final',
        streamKey: cardKey,
        cardId: state.cardId,
        status,
        sequence: state.sequence,
        cardJson: finalCardJson,
      });
      const updateStartedAt = Date.now();
      const updateResult = await this.withFeishuRequestTimeout(cardKey, 'card.update', () => cardkit.card.update({
        path: { card_id: state.cardId },
        data: {
          card: { type: 'card_json', data: finalCardJson },
          sequence: state.sequence,
        },
      }));
      state.perf.finalUpdateMs = Date.now() - updateStartedAt;
      assertFeishuApiOk(updateResult, 'card.update');

      this.saveForkCheckpoint(state, renderedForkSource(finalRender), status);

      if (terminalReactionEmoji) {
        await this.addTerminalReaction(cardKey, state.messageId, terminalReactionEmoji);
      }

      console.log(`[feishu-adapter] Card finalized: streamKey=${cardKey}, cardId=${state.cardId}, status=${status}, elapsed=${formatElapsed(elapsedMs)}`);
      return true;
    } catch (err) {
      if (!historyDrained) {
        console.warn('[feishu-adapter] History pagination failed during finalization; recovering undelivered history:', err instanceof Error ? err.message : err);
        return false;
      }
      if (isFeishuCardInvalidError(err)) {
        console.warn('[feishu-adapter] Final card update failed because the card id is invalid; allowing message fallback:', err instanceof Error ? err.message : err);
        return false;
      }
      // 状态修复只适用于正文已经确认送达的卡片；否则交给结构化恢复。
      if (state.historyDriven && state.shadowRevision !== state.desiredRevision) return false;
      if (state.historyDriven) {
        const fallbackFinalizedAtMs = Date.now();
        const footerText = joinFooterParts([
          status === 'completed'
            ? ''
            : status === 'error'
              ? extractTerminalErrorStatus(state.pendingStatusText) || '❌ 异常'
              : '⚠️ 已停止',
          formatFooterClockTime(fallbackFinalizedAtMs),
          `已运行 ${formatFooterDuration(fallbackFinalizedAtMs - state.startTime)}`,
          resolveTerminalLastResponse(state),
          resolveTerminalContextUsage(state),
          resolveTerminalLastIo(state),
        ]);
        const statusUpdated = await this.updateFinalStatusElement(cardKey, state, footerText);
        const statusRecovered = statusUpdated || await this.appendFinalStatusElement(cardKey, state, footerText);
        if (statusRecovered) {
          if (terminalReactionEmoji) {
            await this.addTerminalReaction(cardKey, state.messageId, terminalReactionEmoji);
          }
          console.warn(`[feishu-adapter] Final card update failed; ${statusUpdated ? 'updated existing' : 'appended'} terminal status instead:`, err instanceof Error ? err.message : err);
          console.log(`[feishu-adapter] Card finalized with recovered status: streamKey=${cardKey}, cardId=${state.cardId}, status=${status}`);
          return true;
        }
      }
      console.warn('[feishu-adapter] Card finalize failed:', err instanceof Error ? err.message : err);
      if (streamingModeClosed && ((state.pendingText || '').trim() || state.historyItems.length > 0 || state.toolCalls.length > 0)) {
        if (terminalReactionEmoji) {
          await this.addTerminalReaction(cardKey, state.messageId, terminalReactionEmoji);
        }
        console.warn('[feishu-adapter] Final card update failed after streaming mode closed; keeping existing card instead of falling back to text:', err instanceof Error ? err.message : err);
        return true;
      }
      return false;
    } finally {
      // 排空过程中可能已成功续页；恢复只能从当前未完成页开始。
      const recovery = this.pendingCardCreateStates.get(cardKey);
      if (recovery) Object.assign(recovery, {
        replyTarget: { messageId: state.replyToMessageId, inThread: state.replyInThread === true },
        historyItems: state.historyItems,
        historyItemOffset: state.historyItemOffset,
        historyToolCallOffset: state.historyToolCallOffset,
        historyTextOffset: state.historyTextOffset,
        historyPayloadBytesLimit: state.historyPayloadBytesLimit,
      });
      this.logStreamingCardPerfSummary(cardKey, state, status);
      this.activeCards.delete(cardKey);
      this.streamActionRows.delete(cardKey);
      this.pendingStreamMetadata.delete(cardKey);
      this.clearCardCreateRetryTimer(cardKey);
      this.cardCreateNextEarliestAt.delete(cardKey);
      this.cardCreateConsecutiveFailures.delete(cardKey);
    }
  }

  private async updateFinalStatusElement(
    streamKey: string,
    state: FeishuCardState,
    footerText: string,
  ): Promise<boolean> {
    const cardElement = (this.restClient as any)?.cardkit?.v1?.cardElement;
    if (typeof cardElement?.content !== 'function') return false;
    state.sequence++;
    try {
      const content = preprocessFeishuMarkdown(footerText);
      const result = await this.withFeishuRequestTimeout(streamKey, 'cardElement.content:streaming_status:final', () => cardElement.content({
        path: { card_id: state.cardId, element_id: 'streaming_status' },
        data: { content, sequence: state.sequence },
      }));
      assertFeishuApiOk(result, 'cardElement.content:streaming_status:final');
      state.renderedStatusText = footerText;
      emitRealE2eStreamCardCheckpoint({
        kind: 'element',
        streamKey,
        cardId: state.cardId,
        elementId: 'streaming_status',
        status: 'completed',
        sequence: state.sequence,
        markdownTexts: [footerText],
      });
      this.markCardFlushSuccess(state);
      return true;
    } catch (error) {
      this.markCardFlushFailure(state, error);
      console.warn('[feishu-adapter] Final status update failed:', error instanceof Error ? error.message : error);
      return false;
    }
  }

  private async appendFinalStatusElement(
    streamKey: string,
    state: FeishuCardState,
    footerText: string,
  ): Promise<boolean> {
    const cardElement = (this.restClient as any)?.cardkit?.v1?.cardElement;
    if (typeof cardElement?.create !== 'function') return false;
    state.sequence++;
    const element = {
      tag: 'markdown',
      content: preprocessFeishuMarkdown(footerText),
      text_align: 'left',
      text_size: 'notation',
      element_id: 'stream_done',
    };
    const projectedComponentCount = state.renderedComponentCount + countFeishuCardComponents(element);
    if (projectedComponentCount >= STREAMING_CARD_COMPONENT_LIMIT) {
      console.warn('[feishu-adapter] Final status append skipped because it would exceed the component limit:', {
        streamKey,
        cardId: state.cardId,
        currentComponentCount: state.renderedComponentCount,
        projectedComponentCount,
        limit: STREAMING_CARD_COMPONENT_LIMIT,
      });
      return false;
    }
    try {
      const result = await this.withFeishuRequestTimeout(streamKey, 'cardElement.create:stream_done', () => cardElement.create({
        path: { card_id: state.cardId },
        data: {
          type: 'append',
          elements: JSON.stringify([element]),
          sequence: state.sequence,
        },
      }));
      assertFeishuApiOk(result, 'cardElement.create:stream_done');
      emitRealE2eStreamCardCheckpoint({
        kind: 'element',
        streamKey,
        cardId: state.cardId,
        elementId: 'stream_done',
        status: 'completed',
        sequence: state.sequence,
        markdownTexts: [footerText],
      });
      this.markCardFlushSuccess(state);
      return true;
    } catch (error) {
      this.markCardFlushFailure(state, error);
      console.warn('[feishu-adapter] Final status append failed:', error instanceof Error ? error.message : error);
      return false;
    }
  }

  private async addTerminalReaction(streamKey: string, messageId: string, emojiType: string): Promise<void> {
    const messageReaction = (this.restClient as any)?.im?.messageReaction;
    if (typeof messageReaction?.create !== 'function') return;

    try {
      await this.withFeishuRequestTimeout(streamKey, `im.messageReaction.create:${emojiType}`, () => messageReaction.create({
        path: { message_id: messageId },
        data: { reaction_type: { emoji_type: emojiType } },
      }));
    } catch (err) {
      const code = (err as { code?: number })?.code;
      if (code !== 99991400 && code !== 99991403) {
        console.warn('[feishu-adapter] Terminal reaction failed:', err instanceof Error ? err.message : err);
      }
    }
  }

  private async finalizeActiveCardWithoutBlocking(
    chatId: string,
    status: 'completed' | 'interrupted' | 'error',
    responseText: string,
    streamKey?: string,
  ): Promise<boolean> {
    const cardKey = this.resolveStreamKey(chatId, streamKey);

    // Wait for any pending card creation to complete before finalizing
    const createPromise = this.cardCreatePromises.get(cardKey) || this.scheduledCardCreatePromises.get(cardKey);
    if (createPromise) {
      console.log('[feishu-adapter] Waiting for pending card creation before finalization:', {
        streamKey: cardKey,
        chatId,
        hasActiveCard: this.activeCards.has(cardKey),
      });
      try {
        await createPromise;
      } catch (err) {
        console.warn('[feishu-adapter] Card creation failed before finalization; falling back to text delivery:', {
          streamKey: cardKey,
          chatId,
          error: err instanceof Error ? err.message : String(err),
        });
        return false;
      }
    }

    let finalizePromise = this.cardFinalizePromises.get(cardKey);
    if (!finalizePromise) {
      let trackedPromise: Promise<boolean>;
      trackedPromise = this.finalizeCard(chatId, status, responseText, cardKey)
        .catch((error: unknown) => {
          console.warn('[feishu-adapter] Card finalization failed; allowing structured recovery:', error instanceof Error ? error.message : error);
          return false;
        })
        // Recovery belongs to the same delivery operation, even after the
        // foreground budget expires. Keep its history snapshot until it settles.
        .then(ok => ok || this.recoverStructuredStream(chatId, cardKey, status, responseText))
        .finally(() => {
          if (this.cardFinalizePromises.get(cardKey) === trackedPromise) {
            this.cardFinalizePromises.delete(cardKey);
          }
        });
      this.cardFinalizePromises.set(cardKey, trackedPromise);
      finalizePromise = trackedPromise;
    }

    const timeoutMs = Math.max(1, this.cardFinalizeBlockingBudgetMs);
    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
    const timedOut = Symbol('card-finalize-timeout');
    try {
      const result = await Promise.race([
        finalizePromise,
        new Promise<typeof timedOut>((resolve) => {
          timeoutHandle = setTimeout(() => resolve(timedOut), timeoutMs);
        }),
      ]);
      if (result !== timedOut) return result;

      const state = this.activeCards.get(cardKey);
      if (state) state.perf.backgroundFinalize = true;

      finalizePromise.then((ok) => {
        if (!ok) {
          console.error('[feishu-adapter] Background streaming card finalize finished without updating the card:', {
            streamKey: cardKey,
            chatId,
            status,
          });
        }
      }).catch((error) => {
        console.error('[feishu-adapter] Background streaming card finalize failed:', error instanceof Error ? error.message : error);
      });
      console.error('[feishu-adapter] Streaming card finalize exceeded blocking budget; continuing in background:', {
        streamKey: cardKey,
        chatId,
        status,
        timeoutMs,
      });
      return true;
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
    }
  }

  async addMessageReaction(messageId: string, emojiType: string): Promise<string | null> {
    const messageReaction = (this.restClient as any)?.im?.messageReaction;
    if (!messageId || typeof messageReaction?.create !== 'function') return null;
    try {
      const result = await this.withFeishuRequestTimeout(`reaction:${messageId}`, `im.messageReaction.create:${emojiType}`, () => messageReaction.create({
        path: { message_id: messageId },
        data: { reaction_type: { emoji_type: emojiType } },
      }));
      const reactionId = (result as any)?.data?.reaction_id;
      return typeof reactionId === 'string' && reactionId ? reactionId : null;
    } catch (err) {
      const code = (err as { code?: number })?.code;
      if (code !== 99991400 && code !== 99991403) {
        console.warn('[feishu-adapter] Message reaction failed:', err instanceof Error ? err.message : err);
      }
      return null;
    }
  }

  async removeMessageReaction(messageId: string, reactionId: string, emojiType?: string): Promise<void> {
    const messageReaction = (this.restClient as any)?.im?.messageReaction;
    if (!messageId || !reactionId || typeof messageReaction?.delete !== 'function') return;
    try {
      await this.withFeishuRequestTimeout(`reaction:${messageId}`, `im.messageReaction.delete:${emojiType || reactionId}`, () => messageReaction.delete({
        path: { message_id: messageId, reaction_id: reactionId },
      }));
    } catch (err) {
      const code = (err as { code?: number })?.code;
      if (code !== 99991400 && code !== 99991403) {
        console.warn('[feishu-adapter] Message reaction cleanup failed:', err instanceof Error ? err.message : err);
      }
    }
  }

  /**
   * Clean up card state without finalizing (e.g. on unexpected errors).
   */
  private cleanupCard(chatId: string, streamKey?: string): void {
    const cardKey = this.resolveStreamKey(chatId, streamKey);
    this.cardCreatePromises.delete(cardKey);
    this.clearCardCreateRetryTimer(cardKey);
    this.cardCreateNextEarliestAt.delete(cardKey);
    this.cardCreateConsecutiveFailures.delete(cardKey);
    const state = this.activeCards.get(cardKey);
    if (!state) return;
    if (state.throttleTimer) {
      clearTimeout(state.throttleTimer);
    }
    this.logStreamingCardPerfSummary(cardKey, state, 'cleanup');
    this.activeCards.delete(cardKey);
    this.streamActionRows.delete(cardKey);
    this.pendingStreamMetadata.delete(cardKey);
  }

  private logStreamingCardPerfSummary(
    streamKey: string,
    state: FeishuCardState,
    terminalStatus: 'completed' | 'interrupted' | 'error' | 'cleanup',
  ): void {
    const perf = state.perf;
    const elapsedMs = Date.now() - perf.startedAt;
    const apiTop = summarizeFeishuCardPerfApi(perf);
    console.log('[feishu-adapter] Streaming card perf summary:', {
      event: 'perf.card.lifecycle',
      stream_key: streamKey,
      chat: state.chatId,
      card_id: state.cardId,
      message_id: state.messageId,
      terminal_status: terminalStatus,
      duration_ms: elapsedMs,
      create_card_ms: perf.createCardMs,
      send_message_ms: perf.sendMessageMs,
      initial_payload_bytes: perf.initialPayloadBytes,
      initial_component_count: perf.initialComponentCount,
      flush_attempts: perf.flushAttempts,
      flush_successes: perf.flushSuccesses,
      flush_failures: perf.flushFailures,
      flush_timeouts: perf.flushTimeouts,
      flush_queued_count: perf.flushQueuedCount,
      noop_count: perf.noopCount,
      batch_update_count: perf.batchUpdateCount,
      full_refresh_count: perf.fullRefreshCount,
      full_refresh_reasons: perf.fullRefreshReasons,
      max_payload_bytes: perf.maxPayloadBytes,
      max_component_count: perf.maxComponentCount,
      final_payload_bytes: perf.finalPayloadBytes,
      final_component_count: perf.finalComponentCount,
      finalize_wait_ms: perf.finalizeWaitMs,
      settings_ms: perf.settingsMs,
      final_update_ms: perf.finalUpdateMs,
      background_finalize: perf.backgroundFinalize,
      api_top: apiTop,
    });
  }

  /**
   * Check if there is an active streaming card for a given chat.
   */
  hasActiveCard(chatId: string, streamKey?: string): boolean {
    return this.activeCards.has(this.resolveStreamKey(chatId, streamKey));
  }

  hasActiveStreamingUi(chatId: string, streamKey?: string): boolean {
    return this.hasActiveCard(chatId, streamKey);
  }

  getStructuredStreamingUiSnapshot(chatId: string, streamKey?: string): StructuredStreamingUiSnapshot | null {
    const state = this.activeCards.get(this.resolveStreamKey(chatId, streamKey));
    if (!state) return null;
    return {
      active: true,
      lastAttemptAt: state.lastFlushStartedAt,
      lastUpdateAt: state.lastSuccessfulFlushAt ?? (state.lastUpdateAt > 0 ? state.lastUpdateAt : null),
      lastErrorAt: state.lastFlushErrorAt,
      lastError: state.lastFlushError,
      flushInFlight: Boolean(state.flushInFlight),
      flushInFlightSince: state.flushInFlight ? state.lastFlushStartedAt : null,
      consecutiveFailures: state.consecutiveFlushFailures,
    };
  }

  getStructuredStreamingUiMessageId(chatId: string, streamKey?: string): string | null {
    return this.activeCards.get(this.resolveStreamKey(chatId, streamKey))?.messageId || null;
  }

  async waitForStructuredStreamingUiMessageId(chatId: string, streamKey?: string): Promise<string | null> {
    const cardKey = this.resolveStreamKey(chatId, streamKey);
    const pending = this.cardCreatePromises.get(cardKey) || this.scheduledCardCreatePromises.get(cardKey);
    if (pending) await pending;
    return this.activeCards.get(cardKey)?.messageId || null;
  }

  private shouldFullRefreshCard(state: FeishuCardState, now: number): boolean {
    const interval = Math.max(0, this.cardFullRefreshIntervalMs);
    if (interval <= 0) return false;
    if (!Number.isFinite(now)) return false;
    return now - state.lastFullRefreshAttemptAt >= interval;
  }

  private async flushFullCardRefresh(
    streamKey: string,
    state: FeishuCardState,
    content: string,
    tasksText: string,
    statusText: string,
    actionRows: FeishuCardActionButton[][] = [],
    metadata: StructuredStreamingUiMetadata = {},
    desiredRevision = state.desiredRevision,
  ): Promise<boolean> {
    state.lastFullRefreshAttemptAt = Date.now();
    const cardkit = (this.restClient as any)?.cardkit?.v1;
    if (!cardkit?.card?.update) return false;

    try {
      state.sequence++;
      const normalizedMetadata = normalizeStreamMetadata(metadata);
      const renderedContent = buildStreamingTextContent(content);
      const contentLayoutSignature = buildStreamingTextLayoutSignature(content);
      const render = this.currentStreamingCardRender(
        state,
        content,
        tasksText,
        statusText,
        actionRows,
        normalizedMetadata,
      );
      const renderedHistory = buildStreamingHistoryRenderState(
        content,
        render.tools,
        'streaming_content',
        render.historyItems,
      );
      if (state.streamingModeExpired) (render.body.config as Record<string, unknown>).streaming_mode = false;
      const refreshCardJson = await this.cardMath.json(JSON.stringify(render.body));
      if (this.activeCards.get(streamKey) !== state || state.terminalWriteStarted) return false;
      const payloadBytes = Buffer.byteLength(refreshCardJson, 'utf8');
      recordFeishuCardPayloadPerf(state.perf, payloadBytes, render.componentCount);
      console.log('[feishu-adapter] Streaming card full refresh payload:', {
        event: 'perf.card.full_refresh_payload',
        stream_key: streamKey,
        card_id: state.cardId,
        sequence: state.sequence,
        operation: 'fullRefresh',
        component_count: render.componentCount,
        ...summarizeCardJsonForLog(refreshCardJson),
      });
      emitRealE2eStreamCardCheckpoint({
        kind: 'refresh',
        streamKey,
        cardId: state.cardId,
        status: 'streaming',
        sequence: state.sequence,
        cardJson: refreshCardJson,
      });
      const refreshResult = await this.withFeishuRequestTimeout(streamKey, 'card.update:streaming_refresh', () => cardkit.card.update({
        path: { card_id: state.cardId },
        data: {
          card: {
            type: 'card_json',
            data: refreshCardJson,
          },
          sequence: state.sequence,
        },
      }));
      assertFeishuApiOk(refreshResult, 'card.update:streaming_refresh');
      const actionSummary = summarizeCardActionRows(actionRows);
      if (actionSummary.buttonCount > 0) {
        console.log('[feishu-adapter] Streaming card full refresh included actions:', {
          streamKey,
          cardId: state.cardId,
          ...actionSummary,
        });
      }
      state.renderedText = renderedContent;
      state.renderedTextLayoutSignature = contentLayoutSignature;
      state.renderedTasksText = tasksText;
      state.renderedHistoryElementIds = renderedHistory.elementIds;
      state.renderedHistoryItemCount = state.historyDriven ? render.historyItems?.length || 0 : 0;
      state.renderedHistoryElementJson = renderedHistory.elementJson;
      state.historyItemOffset = render.historyItemOffset;
      state.historyToolCallOffset = render.historyToolCallOffset;
      state.historyTextOffset = render.historyTextOffset;
      state.renderedPageNext = render.next;
      state.renderedPageHasMore = render.hasMore;
      state.renderedForkSource = renderedForkSource(render);
      if (render.hasMore) this.markCardFlushQueued(state);
      state.toolCallOffset = render.toolCallOffset;
      state.renderedToolSnapshots = state.historyDriven
        ? buildRenderedHistoryToolSnapshots(render.historyItems)
        : buildRenderedToolSnapshots(render.tools);
      state.renderedToolEventCounts = state.historyDriven
        ? buildRenderedHistoryToolEventCounts(render.historyItems)
        : buildRenderedToolEventCounts(render.tools);
      state.renderedStatusText = statusText;
      state.renderedHistorySignature = streamingHistorySignature(render.historyItems || []);
      state.renderedActionSignature = cardActionRowsSignature(actionRows);
      state.renderedMetadataSignature = streamMetadataSignature(normalizedMetadata);
      state.renderedComponentCount = render.componentCount;
      state.shadowTrust = 'trusted';
      state.shadowRevision = desiredRevision;
      state.lastSuccessfulFullRefreshAt = Date.now();
      this.markCardFlushSuccess(state);
      return true;
    } catch (err) {
      if (isFeishuCardStreamingExpiredError(err) && !state.streamingModeExpired) {
        state.streamingModeExpired = true;
        this.markCardFlushQueued(state);
        return false;
      }
      if (isFeishuCardPayloadLimitError(err) || isFeishuCardElementLimitError(err)) {
        const rolled = await this.forceStreamingCardContinuationRollover(
          streamKey,
          state,
          content,
          tasksText,
          statusText,
          actionRows,
          metadata,
          isFeishuCardPayloadLimitError(err) ? 'feishu_payload_limit' : 'feishu_element_limit',
        );
        if (rolled) return true;
      }
      this.markCardFlushFailure(state, err);
      console.warn(
        '[feishu-adapter] card.update streaming refresh failed:',
        err instanceof Error ? err.message : err,
      );
      return false;
    }
  }

  private getCardRequestTimeoutMs(): number {
    return Math.max(1, this.cardRequestTimeoutMs);
  }

  private logRequestOperation(
    phase: 'start' | 'success' | 'timeout' | 'error',
    scope: string,
    target: string,
    startedAt: number,
    detail?: string,
    response?: unknown,
  ): void {
    const durationMs = Math.max(0, Date.now() - startedAt);
    const activeCard = this.activeCards.get(scope);
    const responseFields = summarizeFeishuResponseFields(response);
    const responseCardId = responseFields.card_id;
    delete responseFields.card_id;
    const fields = {
      event: 'perf.feishu.request',
      status: phase,
      scope,
      operation: target,
      duration_ms: durationMs,
      ...(activeCard ? {
        stream_key: scope,
        chat: activeCard.chatId,
        card_id: activeCard.cardId,
      } : {}),
      ...(typeof responseCardId !== 'undefined' ? { response_card_id: responseCardId } : {}),
      ...(detail ? { detail } : {}),
      ...responseFields,
    };
    const message = `Request ${phase}:`;
    if (phase === 'start' || phase === 'success') {
      console.log(`[feishu-adapter] ${message}`, fields);
      return;
    }
    if (phase === 'timeout') {
      console.error(`[feishu-adapter] ${message}`, fields);
      return;
    }
    console.warn(`[feishu-adapter] ${message}`, fields);
  }

  private async withFeishuRequestTimeout<T>(
    scope: string,
    target: string,
    operation: () => Promise<T>,
    timeoutOverrideMs?: number,
  ): Promise<T> {
    const startedAt = Date.now();
    const isCardOperation = target.startsWith('card.')
      || target.startsWith('cardElement.')
      || /:(?:interactive(?:-card)?|rich-command-card|permission-button-card)$/.test(target);
    const defaultTimeoutMs = isCardOperation
      ? Math.min(this.getCardRequestTimeoutMs(), this.cardApiRequestTimeoutMs)
      : this.getCardRequestTimeoutMs();
    const timeoutMs = Math.max(1, timeoutOverrideMs ?? defaultTimeoutMs);
    if (process.env[LOG_FEISHU_REQUEST_START_ENV] === '1') {
      this.logRequestOperation('start', scope, target, startedAt);
    }

    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutHandle = setTimeout(() => {
        reject(new Error(`timeout after ${timeoutMs}ms`));
      }, timeoutMs);
    });
    const operationPromise = Promise.resolve().then(operation);
    operationPromise.catch(() => {
      // Promise.race may already reject on timeout; keep late failures handled.
    });

    try {
      const result = await Promise.race([operationPromise, timeoutPromise]);
      const apiError = feishuApiErrorFromResponse(result, target);
      const phase = apiError ? 'error' : 'success';
      this.recordActiveCardRequestPerf(scope, target, startedAt, phase);
      this.logRequestOperation(phase, scope, target, startedAt, summarizeFeishuResponseForLog(result), result);
      return result;
    } catch (error) {
      const detail = feishuErrorSummary(error, 'Feishu request failed');
      const phase = detail.startsWith('timeout after ') ? 'timeout' : 'error';
      this.recordActiveCardRequestPerf(scope, target, startedAt, phase);
      this.logRequestOperation(
        phase,
        scope,
        target,
        startedAt,
        detail,
      );
      throw error;
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
    }
  }

  private dispatchFeishuRequestInBackground<T>(
    scope: string,
    target: string,
    operation: () => Promise<T>,
    handlers: {
      onSuccess?: (result: T) => void;
      onError?: (error: unknown) => void | Promise<void>;
    } = {},
  ): Promise<void> {
    const promise = this.withFeishuRequestTimeout(scope, target, operation)
      .then((result) => {
        assertFeishuApiOk(result, target);
        handlers.onSuccess?.(result);
      })
      .catch((error) => {
        return handlers.onError?.(error);
      });
    return promise.catch((error) => {
      console.warn(
        `[feishu-adapter] Background Feishu request handler failed for ${target}:`,
        error instanceof Error ? error.message : error,
      );
    });
  }

  private recordActiveCardRequestPerf(
    streamKey: string,
    target: string,
    startedAt: number,
    phase: 'success' | 'timeout' | 'error',
  ): void {
    const state = this.activeCards.get(streamKey);
    if (!state) return;
    recordFeishuCardApiPerf(state.perf, target, Math.max(0, Date.now() - startedAt), phase);
  }

  private markCardFlushQueued(state: FeishuCardState): void {
    if (!state.flushQueued) {
      state.perf.flushQueuedCount += 1;
    }
    state.flushQueued = true;
  }

  private markCardFlushFailure(state: FeishuCardState, error: unknown): void {
    const now = Date.now();
    state.lastFlushErrorAt = now;
    state.lastFlushError = error instanceof Error ? error.message : String(error);
    state.consecutiveFlushFailures += 1;
    state.shadowTrust = 'unknown';
    state.nextFlushEarliestAt = now + this.getCongestedCardIntervalMs(state.consecutiveFlushFailures);
  }

  private saveForkCheckpoint(state: FeishuCardState, source: HistoryForkSource | undefined,
    status: 'completed' | 'interrupted' | 'error' | 'continued'): void {
    if (!source) return;
    saveCardForkCheckpoint({ ...source, channelType: this.channelType, chatId: state.chatId, messageId: state.messageId,
      status, sealedAt: Date.now() });
  }

  private markCardFlushSuccess(state: FeishuCardState): void {
    const now = Date.now();
    state.lastUpdateAt = now;
    state.lastSuccessfulFlushAt = now;
    state.lastFlushError = null;
    state.consecutiveFlushFailures = 0;
    state.nextFlushEarliestAt = now + this.getCongestedCardIntervalMs(0);
  }

  // ── Streaming adapter interface ────────────────────────────────

  /**
   * Called by bridge-manager on each text SSE event.
   * Creates streaming card on first call, then updates content.
   */
  onStreamText(chatId: string, fullText: string, streamKey?: string): void {
    if (!this.supportsStructuredStreamingUi(chatId)) return;
    const cardKey = this.resolveStreamKey(chatId, streamKey);
    if (!this.activeCards.has(cardKey)) {
      // Card should have been created by onMessageStart, but create lazily if not
      this.pendingCardCreateState(cardKey).text = fullText;
      const messageId = this.lastIncomingMessageId.get(chatId);
      this.createStreamingCard(chatId, messageId, cardKey).catch(() => {});
      return;
    }
    this.updateCardContent(chatId, fullText, cardKey);
  }

  onMirrorStreamStart(chatId: string, streamKey?: string, requestMessageId?: string): void {
    if (!this.supportsStructuredStreamingUi(chatId)) return;
    const cardKey = this.resolveStreamKey(chatId, streamKey);
    if (this.activeCards.has(cardKey)) return;
    this.createStreamingCard(chatId, requestMessageId, cardKey).catch(() => {});
  }

  onToolEvent(chatId: string, tools: ToolCallInfo[], streamKey?: string): void {
    if (!this.supportsStructuredStreamingUi(chatId)) return;
    const cardKey = this.resolveStreamKey(chatId, streamKey);
    if (!this.activeCards.has(cardKey)) {
      this.pendingCardCreateState(cardKey).tools = tools;
      const messageId = this.lastIncomingMessageId.get(chatId);
      this.createStreamingCard(chatId, messageId, cardKey).catch(() => {});
      return;
    }
    this.updateToolProgress(chatId, tools, streamKey);
  }

  onStreamHistory(chatId: string, items: StreamingHistoryItem[], streamKey?: string): void {
    if (!this.supportsStructuredStreamingUi(chatId)) return;
    const cardKey = this.resolveStreamKey(chatId, streamKey);
    if (!this.activeCards.has(cardKey)) {
      const pending = this.pendingCardCreateState(cardKey);
      pending.historyItems = items;
      pending.historyDriven = true;
      const messageId = this.lastIncomingMessageId.get(chatId);
      this.createStreamingCard(chatId, messageId, cardKey).catch(() => {});
      return;
    }
    const state = this.activeCards.get(cardKey)!;
    state.injectedHistoryItems ||= [];
    this.updateStreamingHistory(
      chatId,
      mergeInjectedStreamingHistoryItems(items, state.injectedHistoryItems),
      streamKey,
    );
  }

  onAgentMessageSent(chatId: string, event: AgentMessageSentInfo): boolean {
    if (!this.supportsStructuredStreamingUi(chatId)) return false;

    let selected: { streamKey: string; state: FeishuCardState } | undefined;
    for (const [streamKey, state] of this.activeCards) {
      if (state.chatId !== chatId) continue;
      if (!selected || state.startTime >= selected.state.startTime) selected = { streamKey, state };
    }
    if (!selected) return false;

    const { streamKey, state } = selected;
    state.injectedHistoryItems ||= [];
    const canonicalItems = state.historyItems.filter((item) => item.type !== 'agent_message_sent');
    const item: Extract<StreamingHistoryItem, { type: 'agent_message_sent' }> = {
      type: 'agent_message_sent',
      event,
      elementId: `stream_agent_sent_${state.injectedHistoryItems.length + 1}`,
    };
    state.injectedHistoryItems.push({
      item,
      afterCanonicalItemCount: canonicalItems.length,
    });
    state.historyItems = mergeInjectedStreamingHistoryItems(canonicalItems, state.injectedHistoryItems);
    state.historyDriven = true;
    this.markStreamingDesiredDirty(state);
    this.scheduleCardFlush(streamKey);
    return true;
  }

  onRuntimeNotice(chatId: string, notice: RuntimeNoticeInfo, streamKey?: string): void {
    if (!this.supportsStructuredStreamingUi(chatId)) return;
    const cardKey = this.resolveStreamKey(chatId, streamKey);
    const noticeItem: StreamingHistoryItem = { type: 'runtime_notice', notice };
    const appendNotice = (items: StreamingHistoryItem[]): StreamingHistoryItem[] => (
      items.some((item) => (
        item.type === 'runtime_notice'
        && item.notice.level === notice.level
        && item.notice.title === notice.title
        && item.notice.message === notice.message
        && item.notice.source === notice.source
      )) ? items : [...items, noticeItem]
    );
    const state = this.activeCards.get(cardKey);
    if (!state) {
      const pending = this.pendingCardCreateState(cardKey);
      pending.historyItems = appendNotice(pending.historyItems || []);
      pending.historyDriven = true;
      const messageId = this.lastIncomingMessageId.get(chatId);
      this.createStreamingCard(chatId, messageId, cardKey).catch(() => {});
      return;
    }
    this.updateStreamingHistory(chatId, appendNotice(state.historyItems), streamKey);
  }

  onTaskEvent(chatId: string, tasks: TaskProgressInfo[], streamKey?: string): void {
    if (!this.supportsStructuredStreamingUi(chatId)) return;
    const cardKey = this.resolveStreamKey(chatId, streamKey);
    if (!this.activeCards.has(cardKey)) {
      this.pendingCardCreateState(cardKey).tasks = tasks;
      const messageId = this.lastIncomingMessageId.get(chatId);
      this.createStreamingCard(chatId, messageId, cardKey).catch(() => {});
      return;
    }
    this.updateTaskProgress(chatId, tasks, streamKey);
  }

  onStreamStatus(chatId: string, statusText: string, streamKey?: string): void {
    if (!this.supportsStructuredStreamingUi(chatId)) return;
    const cardKey = this.resolveStreamKey(chatId, streamKey);
    if (!this.activeCards.has(cardKey)) {
      this.pendingCardCreateState(cardKey).statusText = statusText;
      const messageId = this.lastIncomingMessageId.get(chatId);
      this.createStreamingCard(chatId, messageId, cardKey).catch(() => {});
      return;
    }
    this.updateCardStatus(chatId, statusText, cardKey);
  }

  onStreamMetadata(chatId: string, metadata: StructuredStreamingUiMetadata, streamKey?: string): void {
    if (!this.supportsStructuredStreamingUi(chatId)) return;
    this.updateCardMetadata(chatId, metadata, streamKey);
  }

  onStreamActions(chatId: string, actionRows: FeishuCardActionButton[][], streamKey?: string): void {
    if (!this.supportsStructuredStreamingUi(chatId)) return;
    this.updateCardActions(chatId, actionRows, streamKey);
  }

  async onStreamEnd(
    chatId: string,
    status: 'completed' | 'interrupted' | 'error',
    responseText: string,
    streamKey?: string,
  ): Promise<boolean> {
    if (!this.supportsStructuredStreamingUi(chatId)) return false;
    const cardKey = this.resolveStreamKey(chatId, streamKey);
    await this.streamReplyChanges.get(cardKey)?.catch(() => false);
    const targetAtEnd = this.streamReplyTargets.get(cardKey);
    const releaseReplyTarget = () => {
      if (this.streamReplyTargets.get(cardKey) !== targetAtEnd) return;
      this.streamReplyTargets.delete(cardKey);
      this.streamReplyChanges.delete(cardKey);
    };
    const active = this.activeCards.get(cardKey);
    if (active) {
      // Keep a recovery snapshot before finalizeCard releases its live state.
      Object.assign(this.pendingCardCreateState(cardKey), {
        text: active.pendingText || responseText, tools: active.toolCalls,
        historyItems: active.historyItems, historyDriven: active.historyDriven,
        tasks: active.taskItems, metadata: active.metadata,
        historyItemOffset: active.historyItemOffset,
        historyToolCallOffset: active.historyToolCallOffset,
        historyTextOffset: active.historyTextOffset,
        historyPayloadBytesLimit: active.historyPayloadBytesLimit,
      });
    }
    if (await this.finalizeActiveCardWithoutBlocking(chatId, status, responseText, cardKey)) {
      const finalizing = this.cardFinalizePromises.get(cardKey);
      const release = (ok: boolean) => {
        if (ok) {
          this.pendingCardCreateStates.delete(cardKey);
          releaseReplyTarget();
        }
      };
      if (finalizing) void finalizing.then(release, () => {});
      else release(true);
      return true;
    }
    const recovered = await this.recoverStructuredStream(chatId, cardKey, status, responseText);
    if (recovered) releaseReplyTarget();
    return recovered;
  }

  private readonly staticStreamRecoveries = new Map<string, {
    history: StreamingHistoryItem[];
    cursor: { historyItemOffset: number; historyToolCallOffset: number; historyTextOffset?: number };
    page: number;
    pending: PendingStreamingCardCreateState;
  }>();

  /** CardKit outages can still use IM schema-2 cards. Preserve the same history
   * panels and pagination; never silently convert a structured turn to post/md.
   */
  private async recoverStructuredStream(
    chatId: string, cardKey: string, status: 'completed' | 'interrupted' | 'error', responseText: string,
  ): Promise<boolean> {
    let recovery = this.staticStreamRecoveries.get(cardKey);
    if (!recovery) {
      const pending = this.pendingCardCreateStates.get(cardKey) || {};
      pending.replyTarget = this.streamReplyTargets.get(cardKey) || pending.replyTarget;
      const text = responseText || pending.text || '';
      const history: StreamingHistoryItem[] = pending.historyDriven && pending.historyItems?.length
        ? pending.historyItems
        : [
          ...(pending.tools?.length ? [{ type: 'tool_panel' as const, tools: pending.tools }] : []),
          ...(text ? [{ type: 'markdown' as const, role: 'assistant' as const, content: text }] : []),
        ];
      if (!history.length) return false;
      recovery = { history, pending, page: 0, cursor: {
        historyItemOffset: pending.historyItemOffset || 0,
        historyToolCallOffset: pending.historyToolCallOffset || 0,
        historyTextOffset: pending.historyTextOffset || 0,
      } };
      this.staticStreamRecoveries.set(cardKey, recovery);
    }
    try {
      do {
        const render = buildStreamingCardRender({
          content: '', tasksText: buildStreamingTaskContent(recovery.pending.tasks || []) || EMPTY_STREAMING_TASKS,
          statusText: status === 'completed' ? '已完成' : status === 'error' ? '❌ 异常' : '⚠️ 已停止',
          tools: [], actionRows: [], chatId, metadata: recovery.pending.metadata,
          historyItems: recovery.history, ...recovery.cursor,
          payloadBytesLimit: recovery.pending.historyPayloadBytesLimit,
          splitOnUserInput: !recovery.pending.replyTarget?.inThread,
        });
        render.body.config = { wide_screen_mode: true };
        const json = await this.cardMath.json(JSON.stringify(render.body));
        const body = JSON.parse(json);
        if (countFeishuCardComponents(body) > STREAMING_CARD_COMPONENT_LIMIT
          || describeStreamingCardPayloadPressure(measureStreamingCardPayload(body))) {
          const budget = Math.floor((recovery.pending.historyPayloadBytesLimit || STREAMING_CARD_PAYLOAD_BYTES_LIMIT) * 0.75);
          if (budget <= STREAMING_CARD_FOOTER_RESERVE_BYTES) throw new Error('Recovery card exceeds payload budget');
          recovery.pending.historyPayloadBytesLimit = budget;
          continue;
        }
        const result = await this.sendStructuredMessage(chatId, 'interactive', json, recovery.pending.replyTarget?.messageId,
          crypto.createHash('sha256').update(`stream-recovery:${cardKey}:${recovery.page}`).digest('hex').slice(0, 32),
          recovery.pending.replyTarget?.inThread);
        if (!result.ok) throw new Error(result.error || 'Structured stream recovery failed');
        recovery.page += 1;
        if (!render.hasMore || !render.next) break;
        recovery.cursor = render.next;
      } while (true);
      this.staticStreamRecoveries.delete(cardKey);
      this.pendingCardCreateStates.delete(cardKey);
      this.cleanupCard(chatId, cardKey);
      return true;
    } catch (error) {
      throw new StructuredStreamDeliveryError(error instanceof Error ? error.message : String(error));
    }
  }

  // ── Send ────────────────────────────────────────────────────

  async send(message: OutboundMessage): Promise<SendResult> {
    if (!message.startNewThread && !message.replyToMessageId && this.isThreadReplyChat(message.address.chatId)) {
      const cards = [...this.activeCards.values()].filter(card => card.chatId === message.address.chatId && card.replyInThread);
      if (cards.length === 1) message = { ...message, replyToMessageId: cards[0]!.messageId };
    }
    if (message.address.cloudDocument) {
      const attachmentCount = message.attachments?.length || 0;
      const text = [
        message.text.trim(),
        attachmentCount > 0
          ? `暂不支持在云文档评论中发送本地附件，已省略 ${attachmentCount} 个附件。`
          : '',
      ].filter(Boolean).join('\n\n');
      if (!text) return { ok: true };
      return this.sendCloudDocumentReply(message.address.cloudDocument, text);
    }

    if (!this.restClient) {
      return { ok: false, error: 'Feishu client not initialized' };
    }

    if (this.isCloudDocumentChatId(message.address.chatId)) {
      console.error('[feishu-adapter] Refusing to send Feishu IM message to cloud document virtual chat:', {
        chatId: message.address.chatId,
        hasCloudDocument: Boolean(message.address.cloudDocument),
        textPreview: message.text.slice(0, 120),
      });
      return {
        ok: false,
        error: `Refusing to send Feishu IM message to cloud document virtual chat: ${message.address.chatId}`,
      };
    }

    if (message.attachments && message.attachments.length > 0) {
      return this.sendAttachments(message.address, message.attachments, message.replyToMessageId);
    }

    if (message.platformMessage) {
      const content = typeof message.platformMessage.content === 'string'
        ? message.platformMessage.content
        : JSON.stringify(message.platformMessage.content);
      return this.sendStructuredMessage(
        message.address.chatId,
        message.platformMessage.msgType,
        content,
        message.replyToMessageId,
        message.platformMessage.uuid,
      );
    }

    let text = message.text;

    // Convert HTML to markdown for Feishu rendering (e.g. command responses)
    if (message.parseMode === 'HTML') {
      text = htmlToFeishuMarkdown(text);
    }

    // Preprocess markdown before converting it to Feishu post content.
    if (message.parseMode === 'Markdown') {
      text = preprocessFeishuMarkdown(text);
    }

    // If there are inline buttons (permission prompts), send card with action buttons
    if (message.inlineButtons && message.inlineButtons.length > 0) {
      return this.sendPermissionCard(message.address.chatId, text, message.inlineButtons);
    }

    if (message.richCard) {
      return this.sendRichCard(
        message.address.chatId,
        message.richCard,
        message.replyToMessageId,
        message.richCardUpdateMessageId,
      );
    }

    if (message.parseMode === 'plain') {
      return this.sendAsPlainText(message.address.chatId, text, message.replyToMessageId);
    }

    // Rendering strategy (aligned with Openclaw):
    // - Code blocks / tables → interactive card (schema 2.0 markdown)
    // - Other text → post (md tag)
    if (hasComplexMarkdown(text)) {
      return this.sendAsCard(message.address.chatId, text, message.replyToMessageId);
    }
    return this.sendAsPost(message.address.chatId, text, message.replyToMessageId);
  }

  async pinMessage(chatId: string, messageId: string): Promise<SendResult> {
    const pinApi = (this.restClient as any)?.im?.pin;
    if (!pinApi?.create) {
      return { ok: false, messageId, error: 'Feishu pin API is not available' };
    }
    try {
      const res = await this.withFeishuRequestTimeout<{ code?: number; msg?: string }>(chatId, 'im.pin.create', () => pinApi.create({
        data: { message_id: messageId },
      }));
      if (res?.code && res.code !== 0) {
        return { ok: false, messageId, error: res.msg || 'Pin message failed' };
      }
      return { ok: true, messageId };
    } catch (err) {
      return { ok: false, messageId, error: err instanceof Error ? err.message : 'Pin message failed' };
    }
  }

  async unpinMessage(chatId: string, messageId: string): Promise<SendResult> {
    const pinApi = (this.restClient as any)?.im?.pin;
    if (!pinApi?.delete) {
      return { ok: false, messageId, error: 'Feishu unpin API is not available' };
    }
    try {
      const res = await this.withFeishuRequestTimeout<{ code?: number; msg?: string }>(chatId, 'im.pin.delete', () => pinApi.delete({
        path: { message_id: messageId },
      }));
      if (res?.code && res.code !== 0) {
        return { ok: false, messageId, error: res.msg || 'Unpin message failed' };
      }
      return { ok: true, messageId };
    } catch (err) {
      return { ok: false, messageId, error: err instanceof Error ? err.message : 'Unpin message failed' };
    }
  }

  override getLatestOutboundMessageId(chatId: string): string | null {
    const tracked = this.lastOutboundMessageIdByChat.get(chatId);
    if (tracked) return tracked;
    let fallback: string | null = null;
    for (const card of this.activeCards.values()) {
      if (card.chatId === chatId && card.messageId) {
        fallback = card.messageId;
      }
    }
    return fallback;
  }

  override async resolveUrgentUserIds(chatId: string): Promise<string[]> {
    const config = this.customerServiceConfig();
    const configuredUsers = (config.allowedUsers || []).map((id) => id.trim()).filter(Boolean);
    if (configuredUsers.length > 0) return Array.from(new Set(configuredUsers));

    const controlUsers = (config.customerServiceControlUsers || []).map((id) => id.trim()).filter(Boolean);
    if (controlUsers.length > 0) return Array.from(new Set(controlUsers));

    if (!this.botCreatorOpenId && this.restClient?.application?.application?.get && Date.now() >= this.botCreatorRetryAt) {
      this.botCreatorRetryAt = Date.now() + 60_000;
      try {
        const payload = await this.withFeishuRequestTimeout(this.channelType, 'application.get:creator-for-urgent', async () => {
          const result = await this.restClient!.application.application.get({
            path: { app_id: 'me' },
            params: { lang: 'zh_cn', user_id_type: 'open_id' },
          });
          return { code: result.code, data: { app: { app_id: result.data?.app?.app_id, creator_id: result.data?.app?.creator_id } } };
        }, 10_000);
        this.botCreatorOpenId = readFeishuAppCreator(payload, this.appId);
      } catch { /* best effort */ }
    }
    if (this.botCreatorOpenId) return [this.botCreatorOpenId];

    const physicalChatId = parseTopicConversationId(chatId)?.chatId || chatId;
    if (this.restClient?.im?.chat?.get && physicalChatId.startsWith('oc_')) {
      try {
        const res = await this.withFeishuRequestTimeout<{ code?: number; data?: { owner_id?: string } }>(
          chatId,
          'im.chat.get:urgent-owner',
          () => this.restClient!.im.chat.get({
            path: { chat_id: physicalChatId },
            params: { user_id_type: 'open_id' },
          }),
          10_000,
        );
        const ownerId = typeof res?.data?.owner_id === 'string' ? res.data.owner_id.trim() : '';
        if (ownerId) return [ownerId];
      } catch { /* best effort */ }
    }
    return [];
  }

  private urgentPermissionAuthUrl(): string {
    const appId = this.appId || this.botOpenId || '';
    const host = this.site === 'lark' ? 'https://open.larksuite.com' : 'https://open.feishu.cn';
    return appId
      ? `${host}/app/${encodeURIComponent(appId)}/auth?q=im%3Amessage.urgent&op_from=openapi&token_type=tenant`
      : `${host}/app/`;
  }

  override async urgentMessage(chatId: string, messageId: string, userIds: string[]): Promise<SendResult> {
    const urgentApi = (this.restClient as any)?.im?.message?.urgentApp;
    if (!urgentApi) {
      return { ok: false, messageId, error: 'Feishu urgentApp API is not available' };
    }
    const cleanUserIds = Array.from(new Set(userIds.map((id) => id.trim()).filter(Boolean)));
    if (!messageId.trim()) {
      return { ok: false, error: '加急失败：缺少目标消息 ID (message_id)。' };
    }
    if (cleanUserIds.length === 0) {
      return { ok: false, messageId, error: '加急失败：缺少接收人 open_id。' };
    }
    try {
      const res = await this.withFeishuRequestTimeout<{
        code?: number;
        msg?: string;
        data?: { invalid_user_id_list?: string[] };
      }>(chatId, 'im.message.urgentApp', () => urgentApi({
        path: { message_id: messageId },
        params: { user_id_type: 'open_id' },
        data: { user_id_list: cleanUserIds },
      }));
      const apiError = feishuApiErrorFromResponse(res, 'im.message.urgentApp');
      if (apiError) {
        const code = feishuErrorCode(res);
        const summary = feishuErrorSummary(res, apiError.message);
        if (code === 99991672) {
          return {
            ok: false,
            messageId,
            error: `飞书应用缺少加急权限 im:message.urgent（code=99991672）。请开通并发布版本：${this.urgentPermissionAuthUrl()}；原始错误：${summary}`,
          };
        }
        return { ok: false, messageId, error: summary };
      }
      const invalidUsers = Array.isArray(res?.data?.invalid_user_id_list)
        ? res.data.invalid_user_id_list.filter(Boolean)
        : [];
      if (invalidUsers.length >= cleanUserIds.length) {
        return {
          ok: false,
          messageId,
          error: `飞书加急未送达：接收人不在当前会话或 ID 无效（invalid_user_id_list: ${invalidUsers.join(', ')}）`,
        };
      }
      return { ok: true, messageId };
    } catch (err) {
      const code = feishuErrorCode(err);
      const summary = feishuErrorSummary(err, 'Urgent message failed');
      if (code === 99991672) {
        return {
          ok: false,
          messageId,
          error: `飞书应用缺少加急权限 im:message.urgent（code=99991672）。请开通并发布版本：${this.urgentPermissionAuthUrl()}；原始错误：${summary}`,
        };
      }
      return { ok: false, messageId, error: summary };
    }
  }

  private getOpenApiBaseUrl(): string {
    return feishuSiteToApiBaseUrl(this.site);
  }

  private async getTenantAccessToken(): Promise<string> {
    const appId = this.appId;
    const appSecret = this.appSecret;
    const domain = this.getOpenApiBaseUrl();
    if (!appId || !appSecret) {
      throw new Error('Feishu App ID / App Secret not configured');
    }

    const now = Date.now();
    if (
      this.tenantTokenCache
      && this.tenantTokenCache.appId === appId
      && this.tenantTokenCache.appSecret === appSecret
      && this.tenantTokenCache.domain === domain
      && this.tenantTokenCache.expiresAt > now + 60_000
    ) {
      return this.tenantTokenCache.token;
    }

    if (this.tenantTokenRequest) return this.tenantTokenRequest;

    const request = (async () => {
      const response = await fetch(`${domain}/open-apis/auth/v3/tenant_access_token/internal`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          app_id: appId,
          app_secret: appSecret,
        }),
      });
      const data = await response.json() as {
        code?: number;
        msg?: string;
        tenant_access_token?: string;
        expire?: number;
      };
      if (!response.ok || data.code !== 0 || !data.tenant_access_token) {
        throw new Error(data.msg || `tenant_access_token failed: HTTP ${response.status}`);
      }

      this.tenantTokenCache = {
        token: data.tenant_access_token,
        expiresAt: now + Math.max(60, Number(data.expire || 7200)) * 1000,
        appId,
        appSecret,
        domain,
      };
      return data.tenant_access_token;
    })();
    this.tenantTokenRequest = request;
    try {
      return await request;
    } finally {
      if (this.tenantTokenRequest === request) {
        this.tenantTokenRequest = null;
      }
    }
  }

  startLargeFileUpload(
    address: ChannelAddress,
    attachment: OutboundAttachment,
    options: { replyToMessageId?: string } = {},
  ): SendResult {
    if (!this.restClient) {
      return { ok: false, error: 'Feishu client not initialized' };
    }
    if (!fs.existsSync(attachment.path)) {
      return { ok: false, error: `Attachment not found: ${attachment.path}` };
    }

    void this.runLargeFileUpload(address, attachment, options).catch((error: unknown) => {
      console.warn(
        '[feishu-adapter] Large file background upload failed:',
        error instanceof Error ? error.message : error,
      );
    });

    return { ok: true };
  }

  private async sendAttachments(
    address: ChannelAddress,
    attachments: OutboundAttachment[],
    replyToMessageId?: string,
  ): Promise<SendResult> {
    let lastMessageId: string | undefined;

    for (const attachment of attachments) {
      const result = await this.sendAttachment(address, attachment, replyToMessageId);
      if (!result.ok) return result;
      lastMessageId = result.messageId;
    }

    return { ok: true, messageId: lastMessageId };
  }

  private async sendAttachment(
    address: ChannelAddress,
    attachment: OutboundAttachment,
    replyToMessageId?: string,
  ): Promise<SendResult> {
    if (!fs.existsSync(attachment.path)) {
      return { ok: false, error: `Attachment not found: ${attachment.path}` };
    }

    try {
      const stat = await fs.promises.stat(attachment.path);
      if (attachment.kind === 'file' && stat.size > LARGE_FILE_UPLOAD_THRESHOLD_BYTES) {
        const id = registerPendingLargeFileUpload(address, attachment, stat.size);
        return await this.sendRichCard(
          address.chatId,
          buildLargeFileUploadConfirmationCard({ id, attachment, size: stat.size }),
          replyToMessageId,
        );
      }

      if (attachment.kind === 'image') {
        const imageKey = await this.uploadImage(attachment);
        return await this.sendStructuredMessage(
          address.chatId,
          'image',
          JSON.stringify({ image_key: imageKey }),
          replyToMessageId,
        );
      }

      const fileKey = await this.uploadFile(attachment);
      return await this.sendStructuredMessage(
        address.chatId,
        'file',
        JSON.stringify({ file_key: fileKey }),
        replyToMessageId,
      );
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Attachment send failed' };
    }
  }

  private async uploadImage(attachment: OutboundAttachment): Promise<string> {
    const response = await this.withFeishuRequestTimeout<Record<string, any> | null>(
      attachment.name || path.basename(attachment.path) || 'image.png',
      'im.image.create',
      () => this.restClient!.im.image.create({
        data: {
          image_type: 'message',
          image: fs.createReadStream(attachment.path),
        },
      }),
    );
    assertFeishuApiOk(response, 'im.image.create');
    const imageKey = response?.image_key || response?.data?.image_key;
    if (!imageKey) throw new Error('image upload failed: missing image_key');
    return String(imageKey);
  }

  private async uploadImageBlob(
    imageType: 'message' | 'avatar',
    image: Blob,
    fileName: string,
  ): Promise<string> {
    const token = await this.getTenantAccessToken();
    const form = new FormData();
    form.set('image_type', imageType);
    form.set('image', image, fileName);
    const response = await fetch(`${this.getOpenApiBaseUrl()}/open-apis/im/v1/images`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: form,
    });
    const data = await response.json() as {
      code?: number;
      msg?: string;
      data?: { image_key?: string };
    };
    if (!response.ok || data.code !== 0 || !data.data?.image_key) {
      throw new Error(data.msg || `image upload failed: HTTP ${response.status}`);
    }
    return data.data.image_key;
  }

  private async tryUploadGroupAvatarImageKey(): Promise<string | null> {
    const avatarUrl = this.botAvatarUrl?.trim();
    if (!avatarUrl) return null;

    if (this.groupAvatarImageKeyCache?.avatarUrl === avatarUrl) {
      return this.groupAvatarImageKeyCache.imageKey;
    }
    if (this.groupAvatarImageKeyRequest?.avatarUrl === avatarUrl) {
      return this.groupAvatarImageKeyRequest.promise;
    }

    const promise = (async (): Promise<string | null> => {
      try {
        const response = await fetch(avatarUrl, {
          signal: AbortSignal.timeout(10_000),
        });
        if (!response.ok) {
          throw new Error(`avatar download failed: HTTP ${response.status}`);
        }
        const contentType = response.headers.get('content-type') || 'image/png';
        const image = new Blob([await response.arrayBuffer()], { type: contentType });
        if (image.size === 0) {
          throw new Error('avatar download returned an empty image');
        }
        const fileName = inferImageFileName(avatarUrl, contentType);
        return await this.uploadImageBlob('avatar', image, fileName);
      } catch (error) {
        console.warn(
          '[feishu-adapter] Failed to upload bot avatar as group avatar; creating group with default avatar:',
          error instanceof Error ? error.message : error,
        );
        return null;
      }
    })();
    this.groupAvatarImageKeyRequest = { avatarUrl, promise };

    try {
      const imageKey = await promise;
      if (imageKey && this.botAvatarUrl?.trim() === avatarUrl) {
        this.groupAvatarImageKeyCache = { avatarUrl, imageKey };
      }
      return imageKey;
    } finally {
      if (this.groupAvatarImageKeyRequest?.promise === promise) {
        this.groupAvatarImageKeyRequest = null;
      }
    }
  }

  private async uploadFile(attachment: OutboundAttachment): Promise<string> {
    const fileName = attachment.name || path.basename(attachment.path) || 'attachment.bin';
    const response = await this.withFeishuRequestTimeout<Record<string, any> | null>(
      fileName,
      'im.file.create',
      () => this.restClient!.im.file.create({
        data: {
          file_type: 'stream',
          file_name: fileName,
          file: fs.createReadStream(attachment.path),
        },
      }),
    );
    assertFeishuApiOk(response, 'im.file.create');
    const fileKey = response?.file_key || response?.data?.file_key;
    if (!fileKey) throw new Error('file upload failed: missing file_key');
    return String(fileKey);
  }

  private async runLargeFileUpload(
    address: ChannelAddress,
    attachment: OutboundAttachment,
    options: { replyToMessageId?: string },
  ): Promise<void> {
    const fileName = attachment.name || path.basename(attachment.path) || 'attachment.bin';
    try {
      const uploaded = await this.uploadFileToDriveMultipart(address, attachment);
      const warningSuffix = uploaded.warnings.length > 0
        ? `\n\n权限提示：${uploaded.warnings.join('；')}`
        : '';
      const linkText = uploaded.url
        ? `[${uploaded.fileName}](${uploaded.url})`
        : `${uploaded.fileName}\nfile_token: ${uploaded.fileToken}`;
      const result = await this.sendAsPost(
        address.chatId,
        [
          `大文件已上传：${linkText}`,
          `大小：${formatLargeFileUploadSize(uploaded.size)}`,
          warningSuffix.trim(),
        ].filter(Boolean).join('\n'),
        options.replyToMessageId,
      );
      if (!result.ok) {
        console.warn('[feishu-adapter] Failed to send large file upload result:', result.error || 'unknown error');
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn('[feishu-adapter] Large file upload failed:', message);
      await this.sendAsPlainText(
        address.chatId,
        `大文件上传失败：${fileName}\n${message}`,
        options.replyToMessageId,
      );
    }
  }

  private async uploadFileToDriveMultipart(
    address: ChannelAddress,
    attachment: OutboundAttachment,
  ): Promise<DriveMultipartUploadResult> {
    const stat = await fs.promises.stat(attachment.path);
    if (!stat.isFile()) throw new Error('目标不是文件。');
    const fileName = attachment.name || path.basename(attachment.path) || 'attachment.bin';
    const driveFile = (this.restClient as any)?.drive?.v1?.file;
    if (!driveFile?.uploadPrepare || !driveFile?.uploadPart || !driveFile?.uploadFinish) {
      throw new Error('Feishu Drive multipart upload API is not available');
    }

    const prepare = await this.withFeishuRequestTimeout<Record<string, any>>(
      fileName,
      'drive.file.uploadPrepare',
      () => driveFile.uploadPrepare({
        data: {
          file_name: fileName,
          parent_type: 'explorer',
          parent_node: '',
          size: stat.size,
        },
      }),
    );
    assertFeishuApiOk(prepare, 'drive.file.uploadPrepare');

    const uploadId = prepare?.data?.upload_id;
    if (!uploadId) throw new Error('drive multipart upload_prepare failed: missing upload_id');
    const blockSize = Number(prepare?.data?.block_size || DRIVE_MULTIPART_DEFAULT_BLOCK_SIZE);
    const blockNum = Number(prepare?.data?.block_num || Math.ceil(stat.size / blockSize));
    if (!Number.isFinite(blockSize) || blockSize <= 0) {
      throw new Error(`drive multipart upload_prepare returned invalid block_size: ${String(prepare?.data?.block_size)}`);
    }
    if (!Number.isInteger(blockNum) || blockNum <= 0) {
      throw new Error(`drive multipart upload_prepare returned invalid block_num: ${String(prepare?.data?.block_num)}`);
    }

    for (let seq = 0; seq < blockNum; seq += 1) {
      const start = seq * blockSize;
      const end = Math.min(start + blockSize, stat.size) - 1;
      const size = end - start + 1;
      if (size <= 0) break;
      const part = await this.withFeishuRequestTimeout<Record<string, any> | null>(
        fileName,
        `drive.file.uploadPart:${seq + 1}/${blockNum}`,
        () => driveFile.uploadPart({
          data: {
            upload_id: uploadId,
            seq,
            size,
            file: fs.createReadStream(attachment.path, { start, end }),
          },
        }),
      );
      assertFeishuApiOk(part, `drive.file.uploadPart:${seq + 1}/${blockNum}`);
    }

    const finish = await this.withFeishuRequestTimeout<Record<string, any>>(
      fileName,
      'drive.file.uploadFinish',
      () => driveFile.uploadFinish({
        data: {
          upload_id: uploadId,
          block_num: blockNum,
        },
      }),
    );
    assertFeishuApiOk(finish, 'drive.file.uploadFinish');
    const fileToken = finish?.data?.file_token;
    if (!fileToken) throw new Error('drive multipart upload_finish failed: missing file_token');

    const warnings = await this.makeDriveFileVisibleToChat(String(fileToken), address);
    const url = await this.fetchDriveFileUrl(String(fileToken));
    return {
      fileToken: String(fileToken),
      fileName,
      size: stat.size,
      url,
      warnings,
    };
  }

  private async fetchDriveFileUrl(fileToken: string): Promise<string | undefined> {
    const metaApi = (this.restClient as any)?.drive?.v1?.meta;
    if (!metaApi?.batchQuery) return undefined;
    const response = await this.withFeishuRequestTimeout<Record<string, any>>(
      fileToken,
      'drive.meta.batchQuery',
      () => metaApi.batchQuery({
        data: {
          request_docs: [{ doc_token: fileToken, doc_type: 'file' }],
          with_url: true,
        },
      }),
    );
    assertFeishuApiOk(response, 'drive.meta.batchQuery');
    const url = response?.data?.metas?.[0]?.url;
    return typeof url === 'string' && url.trim() ? url : undefined;
  }

  private async makeDriveFileVisibleToChat(fileToken: string, address: ChannelAddress): Promise<string[]> {
    const warnings: string[] = [];
    const permissionPublic = (this.restClient as any)?.drive?.v1?.permissionPublic;
    if (permissionPublic?.patch) {
      try {
        const response = await this.withFeishuRequestTimeout<Record<string, any>>(
          fileToken,
          'drive.permissionPublic.patch:file',
          () => permissionPublic.patch({
            path: { token: fileToken },
            params: { type: 'file' },
            data: { link_share_entity: 'tenant_readable' },
          }),
        );
        assertFeishuApiOk(response, 'drive.permissionPublic.patch:file');
      } catch (error) {
        warnings.push(`链接权限设置失败，可能需要手动分享权限（${error instanceof Error ? error.message : String(error)}）`);
      }
    }

    if (address.chatKind === 'group') {
      const permissionMember = (this.restClient as any)?.drive?.v1?.permissionMember;
      if (permissionMember?.create) {
        try {
          const response = await this.withFeishuRequestTimeout<Record<string, any>>(
            fileToken,
            'drive.permissionMember.create:openchat',
            () => permissionMember.create({
              path: { token: fileToken },
              params: { type: 'file', need_notification: false },
              data: {
                member_type: 'openchat',
                member_id: parseTopicConversationId(address.chatId)?.chatId || address.chatId,
                perm: 'view',
              },
            }),
          );
          assertFeishuApiOk(response, 'drive.permissionMember.create:openchat');
        } catch (error) {
          warnings.push(`群权限授权失败，群成员可能需要申请访问（${error instanceof Error ? error.message : String(error)}）`);
        }
      }
    }
    return warnings;
  }

  /** All IM output (including streaming and permission cards) shares topic routing. */
  private async createImMessage(chatId: string, msgType: string, content: string, replyToMessageId?: string, uuid?: string, replyInThread?: boolean) {
    if (msgType === 'interactive') content = await this.cardMath.json(content);
    const topic = parseTopicConversationId(chatId);
    const targetMessageId = topic?.rootMessageId || replyToMessageId;
    const data = { msg_type: msgType, content, ...(uuid ? { uuid } : {}) };
    const res = targetMessageId
      ? await this.withFeishuRequestTimeout(chatId, `im.message.reply:${msgType}`, () => this.restClient!.im.message.reply({
          path: { message_id: targetMessageId },
          data: { ...data, ...(topic || (replyInThread ?? this.isThreadReplyChat(chatId)) ? { reply_in_thread: true } : {}) },
        }))
      : await this.withFeishuRequestTimeout(chatId, `im.message.create:${msgType}`, () => this.restClient!.im.message.create({
          params: { receive_id_type: 'chat_id' },
          data: { ...data, receive_id: chatId },
        }));
    const sentMessageId = (res as { data?: { message_id?: unknown } } | undefined)?.data?.message_id;
    if (typeof sentMessageId === 'string' && sentMessageId.trim()) {
      this.lastOutboundMessageIdByChat.set(chatId, sentMessageId.trim());
    }
    return res;
  }

  private async sendStructuredMessage(
    chatId: string,
    msgType: string,
    content: string,
    replyToMessageId?: string,
    uuid?: string,
    replyInThread?: boolean,
  ): Promise<SendResult> {
    try {
      const res = await this.createImMessage(chatId, msgType, content, replyToMessageId, uuid, replyInThread);

      const target = replyToMessageId ? `im.message.reply:${msgType}` : `im.message.create:${msgType}`;
      const apiError = feishuApiErrorFromResponse(res, target);
      if (apiError) return { ok: false, error: feishuErrorSummary(res, apiError.message) };
      if (res?.data?.message_id) {
        return { ok: true, messageId: res.data.message_id };
      }
      return { ok: false, error: res?.msg || `${msgType} send failed` };
    } catch (err) {
      return { ok: false, error: feishuErrorSummary(err, `${msgType} send failed`) };
    }
  }

  /**
   * Send a bridge command result as an interactive rich card.
   * Rich card failures are surfaced instead of sending a plain-text fallback.
   */
  private async sendRichCard(
    chatId: string,
    card: NonNullable<OutboundMessage['richCard']>,
    replyToMessageId?: string,
    updateMessageId?: string,
  ): Promise<SendResult> {
    const cardContent = await this.cardMath.json(buildRichCardContent(card, chatId));
    console.log('[feishu-adapter] Rich card payload:', {
      chat: chatId,
      title: card.title,
      update_key: card.updateKey,
      reply_to_message_id: replyToMessageId,
      update_message_id: updateMessageId,
      has_form: Boolean(card.form),
      form_option_element_id: card.form?.optionElementId,
      form_input_element_id: card.form?.inputElementId,
      form_option_count: card.form?.options.length || 0,
      action_count: card.actions?.flat().length || 0,
      ...summarizeCardJsonForLog(cardContent),
    });
    const updateKey = card.updateKey?.trim();
    const updateTtlMs = card.updateTtlMs === null
      ? null
      : Math.max(0, card.updateTtlMs ?? RICH_CARD_DEFAULT_UPDATE_TTL_MS);
    const cardkit = (this.restClient as any)?.cardkit?.v1;

    if (updateKey && cardkit?.card?.update) {
      const now = Date.now();
      const existing = this.richCardUpdates.get(updateKey);
      let updateState: RichCardUpdateState | null = null;

      if (
        updateMessageId
        && existing
        && existing.messageId === updateMessageId
        && (updateTtlMs === null || now - existing.lastInteractionAt <= updateTtlMs)
      ) {
        updateState = existing;
      } else if (updateMessageId && cardkit.card.idConvert) {
        try {
          const converted = await this.withFeishuRequestTimeout<{ data?: { card_id?: string } }>(
            updateKey,
            'card.idConvert:rich-command-card',
            () => cardkit.card.idConvert({
              data: { message_id: updateMessageId },
            }),
            this.richCardIdConvertTimeoutMs,
          );
          const recoveredCardId = converted?.data?.card_id;
          if (recoveredCardId) {
            updateState = {
              cardId: recoveredCardId,
              messageId: updateMessageId,
              lastInteractionAt: now,
              sequence: Math.floor(now / 1000),
            };
          }
        } catch (err) {
          console.warn('[feishu-adapter] Rich command card idConvert failed:', err instanceof Error ? err.message : err);
        }
      }

      if (updateState) {
        try {
          updateState.sequence += 1;
          await this.withFeishuRequestTimeout(updateKey, 'card.update:rich-command-card', () => cardkit.card.update({
            path: { card_id: updateState.cardId },
            data: {
              card: { type: 'card_json', data: cardContent },
              sequence: updateState.sequence,
            },
          }));
          updateState.lastInteractionAt = now;
          this.richCardUpdates.set(updateKey, updateState);
          return { ok: true, messageId: updateState.messageId };
        } catch (err) {
          console.warn('[feishu-adapter] Rich command card update failed:', err instanceof Error ? err.message : err);
          if (this.richCardUpdates.get(updateKey)?.messageId === updateState.messageId) {
            this.richCardUpdates.delete(updateKey);
          }
        }
      }
    }

    let lastError = 'rich card send failed';
    if (updateKey && cardkit?.card?.create) {
      try {
        const createResp = await this.withFeishuRequestTimeout<{ data?: { card_id?: string } }>(updateKey, 'card.create:rich-command-card', () => cardkit.card.create({
          data: { type: 'card_json', data: cardContent },
        }));
        const cardId = createResp?.data?.card_id;
        if (cardId) {
          const linkedCardContent = JSON.stringify({ type: 'card', data: { card_id: cardId } });
          const res = await this.createImMessage(chatId, 'interactive', linkedCardContent, replyToMessageId);
          if (res?.data?.message_id) {
            this.richCardUpdates.set(updateKey, {
              cardId,
              messageId: res.data.message_id,
              lastInteractionAt: Date.now(),
              sequence: 0,
            });
            return { ok: true, messageId: res.data.message_id };
          }
          lastError = res?.msg || 'rich command card message send failed';
        }
      } catch (err) {
        lastError = err instanceof Error ? err.message : 'rich command card create/send failed';
        console.warn('[feishu-adapter] Rich command card create/send error; retrying direct card send:', lastError);
      }
    }

    try {
      const res = await this.createImMessage(chatId, 'interactive', cardContent, replyToMessageId);

      if (res?.data?.message_id) {
        return { ok: true, messageId: res.data.message_id };
      }
      lastError = res?.msg || 'rich command card send failed';
      console.warn('[feishu-adapter] Rich command card send failed:', res?.msg, res?.code);
    } catch (err) {
      lastError = err instanceof Error ? err.message : 'rich command card send failed';
      console.warn('[feishu-adapter] Rich command card send error:', lastError);
    }

    return { ok: false, error: lastError };
  }

  /**
   * Send text as an interactive card (schema 2.0 markdown).
   * Used for code blocks and tables — card renders them properly.
   * Card failures are surfaced instead of falling back to post/plain text.
   */
  private async sendAsCard(chatId: string, text: string, replyToMessageId?: string): Promise<SendResult> {
    const cardContent = buildCardContent(text);

    try {
      const res = await this.createImMessage(chatId, 'interactive', cardContent, replyToMessageId);

      if (res?.data?.message_id) {
        return { ok: true, messageId: res.data.message_id };
      }
      const error = res?.msg || 'interactive card send failed';
      console.warn('[feishu-adapter] Card send failed:', res?.msg, res?.code);
      return { ok: false, error };
    } catch (err) {
      const error = err instanceof Error ? err.message : 'interactive card send failed';
      console.warn('[feishu-adapter] Card send error:', error);
      return { ok: false, error };
    }
  }

  /**
   * Send text as a post message (msg_type: 'post') with md tag.
   * Used for simple text — renders bold, italic, inline code, links.
   */
  private async sendAsPost(chatId: string, text: string, replyToMessageId?: string): Promise<SendResult> {
    const postContent = buildPostContent(text);

    try {
      const res = await this.createImMessage(chatId, 'post', postContent, replyToMessageId);

      if (res?.data?.message_id) {
        return { ok: true, messageId: res.data.message_id };
      }
      console.warn('[feishu-adapter] Post send failed:', res?.msg, res?.code);
    } catch (err) {
      console.warn('[feishu-adapter] Post send error, falling back to text:', err instanceof Error ? err.message : err);
    }

    // Final fallback: plain text
    return this.sendAsPlainText(chatId, text, replyToMessageId);
  }

  private async sendAsPlainText(chatId: string, text: string, replyToMessageId?: string): Promise<SendResult> {
    try {
      const content = JSON.stringify({ text });
      const res = await this.createImMessage(chatId, 'text', content, replyToMessageId);
      if (res?.data?.message_id) {
        return { ok: true, messageId: res.data.message_id };
      }
      return { ok: false, error: res?.msg || 'Send failed' };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Send failed' };
    }
  }

  // ── Permission card (with real action buttons) ─────────────

  /**
   * Send a permission card with real Feishu card action buttons.
   * Button clicks trigger card.action.trigger events handled by handleCardAction().
   */
  private async sendPermissionCard(
    chatId: string,
    text: string,
    inlineButtons: import('../../domain/index.js').InlineButton[][],
  ): Promise<SendResult> {
    if (!this.restClient) {
      return { ok: false, error: 'Feishu client not initialized' };
    }

    // Convert HTML text from permission-broker to Feishu markdown.
    // permission-broker sends HTML (<b>, <code>, <pre>, &amp; entities)
    // but Feishu card markdown elements don't understand HTML.
    const mdText = text
      .replace(/<b>(.*?)<\/b>/gi, '**$1**')
      .replace(/<code>(.*?)<\/code>/gi, '`$1`')
      .replace(/<pre>([\s\S]*?)<\/pre>/gi, '```\n$1\n```')
      .replace(/<[^>]+>/g, '')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&')
      .replace(/&quot;/g, '"');

    // Extract permissionRequestId from the first button's callback data
    const firstBtn = inlineButtons.flat()[0];
    const permId = firstBtn?.callbackData?.startsWith('perm:')
      ? firstBtn.callbackData.split(':').slice(2).join(':')
      : '';

    if (permId) {
      // Use real card action buttons
      const cardJson = buildPermissionButtonCard(mdText, permId, chatId);

      try {
        const res = await this.createImMessage(chatId, 'interactive', cardJson);
        if (res?.data?.message_id) {
          return { ok: true, messageId: res.data.message_id };
        }
        console.warn('[feishu-adapter] Permission button card send failed:', JSON.stringify({ code: (res as any)?.code, msg: res?.msg }));
      } catch (err) {
        console.warn('[feishu-adapter] Permission button card error:', err instanceof Error ? err.message : err);
      }
    }

    return { ok: false, error: 'Failed to send permission button card' };
  }

  // ── Config & Auth ───────────────────────────────────────────

  validateConfig(): string | null {
    const appId = this.appId;
    if (!appId) return 'Feishu App ID 未配置';

    const appSecret = this.appSecret;
    if (!appSecret) return 'Feishu App Secret 未配置';

    return null;
  }

  private customerServiceConfig(): FeishuChannelConfig {
    // Read the exact channel each time: queued controls and old adapter instances
    // must see revocations before the periodic adapter restart.
    return createConfigService({ migrate: false }).snapshot().config.channels
      .find((channel) => channel.id === this.channelType)?.config || this.channelConfig;
  }

  async prepareControlAuthorization(address: ChannelAddress, commandText = ''): Promise<void> {
    const config = this.customerServiceConfig();
    if (config.customerServiceControlUsers?.length || this.botCreatorOpenId
      || (!isCustomerServiceChat(config, address.chatId) && !isCustomerServiceManagementCommand(commandText))) return;
    if (this.botCreatorLookup) return this.botCreatorLookup;
    if (Date.now() < this.botCreatorRetryAt || !this.restClient?.application?.application?.get) return;
    this.botCreatorRetryAt = Date.now() + 60_000;
    this.botCreatorLookup = (async () => {
      try {
        const payload = await this.withFeishuRequestTimeout(this.channelType, 'application.get:creator', async () => {
          const result = await this.restClient!.application.application.get({ path: { app_id: 'me' },
            params: { lang: 'zh_cn', user_id_type: 'open_id' } });
          // The full app response can contain secrets; retain only identity fields.
          return { code: result.code, data: { app: { app_id: result.data?.app?.app_id, creator_id: result.data?.app?.creator_id } } };
        }, 10_000);
        this.botCreatorOpenId = readFeishuAppCreator(payload, this.appId);
      } catch (error) {
        console.warn('[feishu-adapter] Cannot resolve bot creator; application:application:self_manage is required:',
          error instanceof Error ? error.message : 'lookup failed');
      } finally {
        this.botCreatorLookup = null;
      }
    })();
    return this.botCreatorLookup;
  }

  isControlAuthorized(address: ChannelAddress, commandText = ''): boolean {
    const config = this.customerServiceConfig();
    const userId = address.userId || '';
    if (isCustomerServiceManagementCommand(commandText)) {
      return canControlCustomerService(config, userId, this.botCreatorOpenId);
    }
    return !isCustomerServiceChat(config, address.chatId) || canControlCustomerService(config, userId, this.botCreatorOpenId);
  }

  async onInputDelivery(msg: InboundMessage, status: 'submitted' | 'accepted' | 'queued', _detail?: string,
    stream?: { streamKey: string; requestMessageId?: string }): Promise<boolean> {
    if (!stream || msg.messageId.startsWith('manual:') || status === 'queued' || !this.isThreadReplyChat(msg.address.chatId)) return false;
    const key = stream.streamKey;
    this.rememberStreamReplyTarget(msg.address.chatId, key, stream.requestMessageId || msg.messageId);
    const change = (this.streamReplyChanges.get(key) || Promise.resolve(false)).catch(() => false).then(async () => {
      const previous = this.streamReplyTargets.get(key);
      if (!previous || previous.chatId !== msg.address.chatId) return false;
      // A delayed receipt for the original input cannot undo an already accepted steer.
      if (msg.messageId === stream.requestMessageId && previous.messageId !== msg.messageId) return false;
      if (previous.messageId === msg.messageId) {
        previous.rootId = msg.threadRootMessageId || msg.messageId;
        previous.threadId = msg.threadId;
        return false;
      }
      if (!previous.rootId && previous.messageId) {
        const anchor = await this.getTopicMessage(previous.messageId);
        if (anchor.chat_id !== msg.address.chatId) throw new Error('输出话题不属于当前群');
        previous.rootId = anchor.root_id || anchor.message_id;
        previous.threadId = anchor.thread_id;
      }
      if ((previous.rootId && (msg.messageId === previous.rootId || msg.threadRootMessageId === previous.rootId || msg.replyToMessageId === previous.rootId))
        || (msg.threadId && msg.threadId === previous.threadId)) return false;
      const target = { chatId: msg.address.chatId, messageId: msg.messageId,
        rootId: msg.threadRootMessageId || msg.messageId, threadId: msg.threadId, inThread: true };
      this.streamReplyTargets.set(key, target);
      this.pendingCardCreateState(key).replyTarget = target;
      const recovery = this.staticStreamRecoveries.get(key);
      if (recovery) recovery.pending.replyTarget = target;
      const card = this.activeCards.get(key);
      if (card) {
        this.markStreamingDesiredDirty(card);
        this.scheduleCardFlush(key);
      }
      return true;
    });
    this.streamReplyChanges.set(key, change);
    return change;
  }

  private isThreadReplyChat(chatId: string): boolean {
    return this.customerServiceConfig().threadReplyChats?.includes(chatId) === true;
  }

  manageThreadReplyMode(msg: InboundMessage, args: string): string {
    if (msg.address.chatKind !== 'group' || !/^oc_[a-zA-Z0-9]+$/.test(msg.address.chatId)) {
      return '请在普通飞书群中使用 /thread-mode on|off|status。';
    }
    const action = args.trim().toLowerCase() || 'status';
    if (!['on', 'off', 'status'].includes(action)) return '用法：/thread-mode on|off|status';
    if (!this.isControlAuthorized(msg.address, '/thread-mode')) return '你没有此群的配置权限。';
    const chats = new Set(this.customerServiceConfig().threadReplyChats || []);
    if (action !== 'status') {
      if (action === 'on') chats.add(msg.address.chatId); else chats.delete(msg.address.chatId);
      const threadReplyChats = [...chats];
      createConfigService({ migrate: false }).set({ kind: 'home' }, {
        channels: [{ id: this.channelType, config: { threadReplyChats } }],
      });
      this.channelConfig.threadReplyChats = threadReplyChats;
    }
    return chats.has(msg.address.chatId)
      ? '话题回复已开启：沿用当前群会话，卡片回复到发起消息的话题；话题内补充继续原卡，话题外补充会在新消息下续接卡片。'
      : '话题回复已关闭：新一轮卡片显示在群主时间线。';
  }

  manageCustomerServiceMode(msg: InboundMessage, args: string): string {
    const result = editCustomerServiceMode({ config: this.customerServiceConfig(),
      address: msg.address, args, creatorId: this.botCreatorOpenId });
    if (result.chats) {
      createConfigService({ migrate: false }).set({ kind: 'home' }, {
        channels: [{ id: this.channelType, config: { customerServiceChats: result.chats } }],
      });
      this.channelConfig.customerServiceChats = result.chats;
      getBridgeContext().store.insertAuditLog({ channelType: this.channelType, channelProvider: this.provider,
        chatId: msg.address.chatId, direction: 'inbound', messageId: msg.messageId,
        summary: `[CUSTOMER_SERVICE_MODE] actor=${msg.address.userId} action=${args.trim().toLowerCase()} chats=${result.chats.join(',')}` });
    }
    return result.text;
  }

  manageCustomerServiceWhitelist(msg: InboundMessage, args: string): string {
    const result = editCustomerServiceWhitelist({ config: this.customerServiceConfig(),
      userId: msg.address.userId || '', args, mentionedUserIds: msg.mentionedUserIds, creatorId: this.botCreatorOpenId });
    if (result.users) {
      createConfigService({ migrate: false }).set({ kind: 'home' }, {
        channels: [{ id: this.channelType, config: { customerServiceControlUsers: result.users } }],
      });
      this.channelConfig.customerServiceControlUsers = result.users;
      getBridgeContext().store.insertAuditLog({ channelType: this.channelType, channelProvider: this.provider,
        chatId: msg.address.chatId, direction: 'inbound', messageId: msg.messageId,
        summary: `[CUSTOMER_SERVICE_WHITELIST] actor=${msg.address.userId} users=${result.users.join(',')}` });
    }
    return result.text;
  }

  private async getTopicMessage(messageId: string): Promise<TopicMessage> {
    const response = await this.restClient!.im.message.get({ path: { message_id: messageId } });
    const message = response.data?.items?.[0];
    if (response.code || !message?.message_id) throw new Error('Cannot resolve Feishu topic message');
    return { ...message, message_id: message.message_id };
  }

  async verifyThreadReplyTarget(chatId: string, messageId: string): Promise<'valid' | 'missing' | 'unknown'> {
    if (!this.restClient) return 'unknown';
    const physicalChatId = parseTopicConversationId(chatId)?.chatId || chatId;
    try {
      const response = await this.withFeishuRequestTimeout(
        physicalChatId,
        'im.message.get:verifyThreadReplyTarget',
        () => this.restClient!.im.message.get({ path: { message_id: messageId } }),
      );
      if (response.code === 230001 || response.code === 230011) return 'missing';
      if (response.code) return 'unknown';
      const item = response.data?.items?.[0] as (TopicMessage & { deleted?: boolean }) | undefined;
      if (!item?.message_id || item.deleted) return 'missing';
      if (item.chat_id && item.chat_id !== physicalChatId) return 'missing';
      return 'valid';
    } catch (error) {
      const code = (error as { code?: unknown; response?: { data?: { code?: unknown } } } | undefined)?.response?.data?.code
        ?? (error as { code?: unknown } | undefined)?.code;
      if (code === 230001 || code === 230011) return 'missing';
      return 'unknown';
    }
  }

  private resolveCustomerServiceTopic(chatId: string, message: TopicMessage) {
    return resolveTopicAddress(chatId, message, (id) => this.getTopicMessage(id), async (threadId) => {
      const response = await this.restClient!.im.message.list({ params: {
        container_id_type: 'thread', container_id: threadId, page_size: 1, sort_type: 'ByCreateTimeAsc',
      } });
      const root = response.data?.items?.[0];
      if (response.code || !root?.message_id) throw new Error('Cannot resolve Feishu thread root');
      return { ...root, message_id: root.message_id };
    });
  }

  isAuthorized(userId: string, chatId: string): boolean {
    const allowedUsers = (this.channelConfig.allowedUsers || []).join(',');
    if (!allowedUsers) {
      // No restriction configured — allow all
      return true;
    }

    const allowed = allowedUsers
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    if (allowed.length === 0) return true;

    return allowed.includes(userId) || allowed.includes(chatId);
  }

  // ── Incoming event handler ──────────────────────────────────

  private async handleIncomingEvent(data: FeishuMessageEventData): Promise<void> {
    this.logIncomingMessageEvent(data);
    try {
      await this.processIncomingEvent(data);
    } catch (err) {
      console.error(
        '[feishu-adapter] Unhandled error in event handler:',
        err instanceof Error ? err.stack || err.message : err,
      );
    }
  }

  private async processIncomingEvent(data: FeishuMessageEventData): Promise<void> {
    const msg = data.message;
    const sender = data.sender;

    // [P1] Filter out bot messages to prevent self-triggering loops
    if (sender.sender_type !== 'user') return;

    // Dedup by message_id
    if (this.seenMessageIds.has(msg.message_id)) return;
    this.addToDedup(msg.message_id);

    const chatId = msg.chat_id;
    // [P2] Complete sender ID fallback chain: open_id > user_id > union_id
    const userId = sender.sender_id?.open_id
      || sender.sender_id?.user_id
      || sender.sender_id?.union_id
      || '';
    const isGroup = msg.chat_type === 'group';

    // Authorization check
    const customerService = msg.chat_type === 'group' && isCustomerServiceChat(this.customerServiceConfig(), chatId);
    if (!customerService && !this.isAuthorized(userId, chatId)) {
      console.warn('[feishu-adapter] Unauthorized message from userId:', userId, 'chatId:', chatId);
      return;
    }

    // Group chat policy
    if (isGroup) {
      const policy = getBridgeContext().store.getSetting('bridge_feishu_group_policy') || 'open';

      if (policy === 'disabled') {
        console.log('[feishu-adapter] Group message ignored (policy=disabled), chatId:', chatId);
        return;
      }

      if (policy === 'allowlist') {
        const allowedGroups = (getBridgeContext().store.getSetting('bridge_feishu_group_allow_from') || '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        if (!allowedGroups.includes(chatId)) {
          console.log('[feishu-adapter] Group message ignored (not in allowlist), chatId:', chatId);
          return;
        }
      }

      // Require @mention check
      const requireMention = this.shouldRequireMentionForGroup(chatId);
      if (requireMention && !this.isBotMentioned(msg.mentions)) {
        console.log('[feishu-adapter] Group message ignored (bot not @mentioned), chatId:', chatId, 'msgId:', msg.message_id);
        try {
          getBridgeContext().store.insertAuditLog({
            channelType: this.channelType,
            channelProvider: this.provider,
            channelAlias: this.alias,
            chatId,
            direction: 'inbound',
            messageId: msg.message_id,
            summary: '[FILTERED] Group message dropped: bot not @mentioned (session.require_mention=true)',
          });
        } catch { /* best effort */ }
        return;
      }
    }

    const receivedAt = Date.now();
    if (isFeishuMessageRedelivery(msg.create_time, receivedAt)) {
      const ageMs = receivedAt - Number(msg.create_time);
      console.warn('[feishu-adapter] Suppressed stale redelivered message:', {
        event: 'feishu.message.redelivery_suppressed',
        messageId: msg.message_id,
        chatId,
        createTime: msg.create_time,
        ageMs,
        thresholdMs: FEISHU_REDELIVERY_AGE_MS,
      });
      try {
        getBridgeContext().store.insertAuditLog({
          channelType: this.channelType,
          channelProvider: this.provider,
          channelAlias: this.alias,
          chatId,
          direction: 'inbound',
          messageId: msg.message_id,
          summary: `[FILTERED] Feishu redelivery suppressed after ${ageMs}ms`,
        });
      } catch { /* best effort */ }
      if (!customerService) this.notifyRedeliveredInboundMessage(chatId, msg.message_id);
      return;
    }

    // Track last message ID per chat for typing indicator
    const commandText = this.stripMentionMarkers(msg.message_type === 'text' ? this.parseTextContent(msg.content)
      : msg.message_type === 'post' ? this.parsePostContent(msg.content).extractedText : '');
    if (isBridgeCommandText(commandText) || commandText.trim().toLowerCase() === '//clear') {
      await this.prepareControlAuthorization({ channelType: this.channelType, chatId }, commandText);
    }
    const groupControl = customerService && !msg.root_id && !msg.parent_id
      && this.isControlAuthorized({ channelType: this.channelType, chatId, userId }, commandText)
      && (isBridgeCommandText(commandText) || commandText.trim().toLowerCase() === '//clear');
    // A mode command inside an existing reply chain keeps its reply destination,
    // even when that group has not enabled customer service yet.
    const modeCommandInReply = isGroup && /^\/customer(?:\s|$)/i.test(commandText.trim())
      && Boolean(msg.root_id || msg.parent_id || msg.thread_id);
    const topic = (customerService && !groupControl) || modeCommandInReply ? await this.resolveCustomerServiceTopic(chatId, msg) : undefined;
    const conversationId = topic ? topicConversationId(topic) : chatId;
    if (topic) this.lastIncomingMessageId.set(conversationId, msg.message_id);
    this.lastIncomingMessageId.set(chatId, msg.message_id);

    // Extract content based on message type
    const messageType = msg.message_type;
    let text = '';
    const attachments: FileAttachment[] = [];

    if (messageType === 'text') {
      text = this.parseTextContent(msg.content);
    } else if (['image', 'file', 'audio', 'video', 'media'].includes(messageType)) {
      const { fileKey, name, size } = extractFeishuResourceInfo(msg.content);
      if (fileKey) {
        const result = await this.readInboundAttachment(msg.message_id, fileKey, messageType, name, size);
        text = result.content;
        if (result.file) attachments.push(result.file);
      }
    } else if (messageType === 'post') {
      const { extractedText, imageKeys, warnings } = parseFeishuPostContent(msg.content, feishuResourceReference);
      text = extractedText;
      if (warnings.length > 0) this.notifyUnsupportedInboundContent(conversationId, msg.message_id, warnings);
      let bytes = 0;
      for (const [index, key] of [...new Set(imageKeys)].entries()) {
        const result = await this.readInboundAttachment(msg.message_id, key, 'image', undefined, undefined, index >= 20 ? 0 : MAX_FILE_SIZE - bytes);
        text = text.split(feishuResourceReference(key)).join(result.content);
        if (result.file) { attachments.push(result.file); bytes += result.file.size; }
      }
    } else if (messageType === 'merge_forward') {
      text = await this.buildQuotedMessageContext(msg.message_id, attachments, chatId) || '[合并消息读取失败]';
    } else if (messageType === 'interactive') {
      text = [
        '用户发送了一张飞书交互卡片。',
        formatInteractiveCardPromptBlock(msg.content),
      ].join('\n');
    } else {
      // Unsupported type — log and skip
      console.log(`[feishu-adapter] Unsupported message type: ${messageType}, msgId: ${msg.message_id}`);
      this.notifyUnsupportedInboundContent(chatId, msg.message_id, [
        `暂不支持直接转发飞书消息类型：${messageType}`,
        '请引用这条消息，并告诉模型要如何处理。',
      ]);
      return;
    }

    // Strip @mention markers from text
    text = this.stripMentionMarkers(text);
    // In shared-session thread mode, replying to the root is ordinary continuation.
    // A different parent identifies a specific quoted reply; preserve that context.
    const isThreadContinuation = isGroup && this.isThreadReplyChat(chatId)
      && Boolean(msg.thread_id && msg.root_id && msg.parent_id === msg.root_id);
    // Quote downloads share the remaining budget with the message itself.
    const contextText = isThreadContinuation ? undefined
      : await this.buildQuotedMessageContext(msg.parent_id, attachments, chatId, !isBridgeCommandText(commandText));

    if (!text.trim() && attachments.length === 0) return;

    const timestamp = parseInt(msg.create_time, 10) || Date.now();
    const address = {
      channelType: this.channelType,
      channelProvider: this.provider,
      channelAlias: this.alias,
      feishuTopic: topic,
      chatId: conversationId,
      chatKind: isGroup ? 'group' as const : 'p2p' as const,
      userId,
    };

    if (!this.isControlAuthorized(address, text) && (isBridgeCommandText(text) || text.trim().toLowerCase() === '//clear')) {
      await this.sendAsPlainText(conversationId, '客服模式：只有控制白名单用户（留空时为 bot 创始人）可以执行控制指令。');
      return;
    }

    const inbound: InboundMessage = {
      messageId: msg.message_id,
      replyToMessageId: msg.parent_id,
      threadRootMessageId: msg.root_id,
      threadId: msg.thread_id,
      address,
      text: text.trim(),
      timestamp,
      ...(/^\/(?:whitelist|service-admin)(?:\s|$)/i.test(text.trim()) ? {
        mentionedUserIds: (msg.mentions || []).filter((mention) =>
          ![mention.id.open_id, mention.id.user_id, mention.id.union_id].some((id) => id && this.botIds.has(id)))
          .map((mention) => mention.id.open_id || ''),
      } : {}),
      attachments: attachments.length > 0 ? attachments : undefined,
      contextText,
    };

    // Audit log
    try {
      const summary = attachments.length > 0
        ? `[${attachments.length} attachment(s)] ${text.slice(0, 150)}`
        : text.slice(0, 200);
      getBridgeContext().store.insertAuditLog({
        channelType: this.channelType,
        channelProvider: this.provider,
        channelAlias: this.alias,
        chatId,
        direction: 'inbound',
        messageId: msg.message_id,
        summary,
      });
    } catch { /* best effort */ }

    this.enqueueInboundMessage(inbound);
    this.logQueuedInboundMessage({
      messageId: inbound.messageId,
      chatId,
      messageType,
      text: inbound.text,
      attachmentCount: attachments.length,
    });
  }

  private async handleCloudDocumentCommentEvent(data: unknown): Promise<void> {
    try {
      await this.processCloudDocumentCommentEvent(data);
    } catch (err) {
      console.error(
        '[feishu-adapter] Cloud document comment event failed:',
        err instanceof Error ? err.stack || err.message : err,
      );
    }
  }

  private async handleChatRemovedEvent(
    data: unknown,
    reason: FeishuChatRemovedReason,
    eventType: string,
  ): Promise<void> {
    try {
      this.processChatRemovedEvent(data, reason, eventType);
    } catch (err) {
      console.error(
        `[feishu-adapter] ${eventType} event failed:`,
        err instanceof Error ? err.stack || err.message : err,
      );
    }
  }

  private processChatRemovedEvent(
    data: unknown,
    reason: FeishuChatRemovedReason,
    eventType: string,
  ): void {
    const root = (data && typeof data === 'object') ? data as Record<string, any> : {};
    const event = (root.event && typeof root.event === 'object') ? root.event as Record<string, any> : root;
    const header = (root.header && typeof root.header === 'object') ? root.header as Record<string, any> : {};
    const chatId = firstString(
      event.chat_id,
      event.chatId,
      event.chat?.chat_id,
      event.chat?.chatId,
      root.chat_id,
      root.chatId,
    );
    if (!chatId) {
      console.warn(`[feishu-adapter] ${eventType} ignored: missing chat_id`);
      return;
    }

    const eventId = firstString(header.event_id, root.event_id, root.eventId, event.event_id, event.eventId);
    const timestamp = Number(firstString(header.create_time, root.create_time, event.create_time)) || Date.now();
    const messageId = eventId ? `${eventType}:${eventId}` : `${eventType}:${chatId}:${timestamp}`;
    const inbound: InboundMessage = {
      messageId,
      address: {
        channelType: this.channelType,
        channelProvider: this.provider,
        channelAlias: this.alias,
        chatId,
        chatKind: 'group',
      },
      text: '',
      timestamp,
      raw: data,
      channelEvent: {
        type: 'chat_removed',
        reason,
        eventType,
      },
    };

    this.enqueueInboundMessage(inbound);
    this.logQueuedInboundMessage({
      messageId,
      chatId,
      messageType: eventType,
      text: reason,
      attachmentCount: 0,
    });
  }

  private async processCloudDocumentCommentEvent(data: unknown): Promise<void> {
    const target = this.extractCloudDocumentCommentTarget(data);
    if (!target) {
      console.log('[feishu-adapter] Cloud document comment ignored: missing target');
      return;
    }
    if (target.operatorId && this.botIds.has(target.operatorId)) {
      console.log('[feishu-adapter] Cloud document comment ignored: bot authored comment', {
        fileToken: target.fileToken,
        fileType: target.fileType,
        commentId: target.commentId,
      });
      return;
    }

    const resolvedTarget = await this.resolveCloudDocumentCommentTarget(target);
    if (!resolvedTarget.eventId) {
      console.error('[feishu-adapter] Cloud document comment event rejected: missing event_id', {
        fileToken: resolvedTarget.fileToken,
        fileType: resolvedTarget.fileType,
        commentId: resolvedTarget.commentId,
        replyId: resolvedTarget.replyId,
      });
      return;
    }
    const dedupKey = this.buildCloudDocumentCommentDedupKey(resolvedTarget.eventId);
    if (this.seenMessageIds.has(dedupKey)) {
      console.log('[feishu-adapter] Cloud document comment ignored: duplicate event', {
        fileToken: resolvedTarget.fileToken,
        fileType: resolvedTarget.fileType,
        commentId: resolvedTarget.commentId,
        replyId: resolvedTarget.replyId,
        eventId: resolvedTarget.eventId,
      });
      return;
    }
    this.addToDedup(dedupKey);

    const docChatId = this.buildCloudDocumentChatId(resolvedTarget);
    const documentChatBinding = this.findCloudDocumentChatBinding(resolvedTarget);
    if (documentChatBinding) {
      const resolvedContext = await this.fetchCloudDocumentCommentContext(resolvedTarget);
      if (!resolvedContext.question) {
        console.log('[feishu-adapter] Cloud document comment ignored: empty question', {
          fileToken: resolvedTarget.fileToken,
          commentId: resolvedTarget.commentId,
        });
        return;
      }

      const timestamp = Date.now();
      const messageId = `doc-forward:${resolvedTarget.fileToken}:${resolvedTarget.commentId}:${resolvedTarget.replyId || timestamp}`;
      const groupAddress: ChannelAddress = {
        channelType: this.channelType,
        channelProvider: this.provider,
        channelAlias: this.alias,
        chatId: documentChatBinding.chatId,
        chatKind: documentChatBinding.chatKind || 'group',
        userId: resolvedTarget.operatorId,
        displayName: '飞书云文档评论',
      };
      this.sendCloudDocumentForwardNotice(groupAddress, resolvedTarget, resolvedContext);
      this.enqueueInboundMessage({
        messageId,
        address: groupAddress,
        text: this.buildCloudDocumentPrompt(resolvedTarget, resolvedContext),
        timestamp,
        raw: data,
      });
      this.logQueuedInboundMessage({
        messageId,
        chatId: documentChatBinding.chatId,
        messageType: 'drive.notice.comment_add_v1',
        text: resolvedContext.question,
        attachmentCount: 0,
      });
      return;
    }

    const shouldInspectCommentContent = !target.mentioned
      && this.shouldInspectCloudDocumentCommentContentForMention(target);
    if (!target.mentioned && !shouldInspectCommentContent) {
      console.log('[feishu-adapter] Cloud document comment ignored: bot not mentioned', {
        fileToken: target.fileToken,
        fileType: target.fileType,
        commentId: target.commentId,
        mentionDiagnostics: target.mentionDiagnostics,
      });
      return;
    }

    const resolvedContext = await this.fetchCloudDocumentCommentContext(resolvedTarget);
    const mentioned = target.mentioned || Boolean(resolvedContext.mentionedBotInContent);
    if (!mentioned) {
      console.log('[feishu-adapter] Cloud document comment ignored: bot not mentioned', {
        fileToken: resolvedTarget.fileToken,
        fileType: resolvedTarget.fileType,
        commentId: resolvedTarget.commentId,
        mentionDiagnostics: resolvedTarget.mentionDiagnostics,
        contentMentionDiagnostics: resolvedContext.contentMentionDiagnostics,
      });
      return;
    }

    if (!resolvedContext.question) {
      console.log('[feishu-adapter] Cloud document comment ignored: empty question', {
        fileToken: resolvedTarget.fileToken,
        commentId: resolvedTarget.commentId,
      });
      return;
    }

    const timestamp = Date.now();
    const typingReactionReplyId = resolvedContext.targetReplyId;
    if (typingReactionReplyId) {
      this.startCloudDocumentTypingReaction(resolvedTarget, typingReactionReplyId);
    }
    const messageId = `doc-comment:${resolvedTarget.fileToken}:${resolvedTarget.commentId}:${resolvedTarget.replyId || timestamp}`;
    const inbound: InboundMessage = {
      messageId,
      address: {
        channelType: this.channelType,
        channelProvider: this.provider,
        channelAlias: this.alias,
        chatId: docChatId,
        userId: resolvedTarget.operatorId,
        displayName: '飞书云文档评论',
        cloudDocument: {
          provider: 'feishu',
          fileToken: resolvedTarget.fileToken,
          fileType: resolvedTarget.fileType,
          commentId: resolvedTarget.commentId,
          initialPrompt: this.buildCloudDocumentPrompt(resolvedTarget, resolvedContext),
          title: resolvedTarget.documentTitle,
          operatorId: resolvedTarget.operatorId,
          replyId: resolvedTarget.replyId,
          typingReactionReplyId,
          isWhole: resolvedContext.isWhole,
          quote: resolvedContext.quote,
        },
      },
      text: '/new',
      timestamp,
      raw: data,
    };

    try {
      getBridgeContext().store.insertAuditLog({
        channelType: this.channelType,
        channelProvider: this.provider,
        channelAlias: this.alias,
        chatId: docChatId,
        direction: 'inbound',
        messageId,
        summary: `[飞书云文档评论] ${resolvedContext.question.slice(0, 180)}`,
      });
    } catch { /* best effort */ }

    this.enqueueInboundMessage(inbound);
    this.logQueuedInboundMessage({
      messageId,
      chatId: docChatId,
      messageType: 'drive.notice.comment_add_v1',
      text: '/new',
      attachmentCount: 0,
    });
  }

  private extractCloudDocumentCommentTarget(data: unknown): FeishuCommentTarget | null {
    const root = (data && typeof data === 'object') ? data as Record<string, any> : {};
    const event = (root.event && typeof root.event === 'object') ? root.event as Record<string, any> : root;
    const header = (root.header && typeof root.header === 'object') ? root.header as Record<string, any> : {};
    const meta = (event.notice_meta && typeof event.notice_meta === 'object') ? event.notice_meta as Record<string, any> : {};
    const fileToken = firstString(
      event.file_token,
      event.fileToken,
      event.obj_token,
      meta.file_token,
      meta.fileToken,
      event.file?.file_token,
    );
    const fileType = normalizeDocumentFileType(firstString(
      event.file_type,
      event.fileType,
      event.obj_type,
      meta.file_type,
      meta.fileType,
      event.file?.file_type,
    ));
    const commentId = firstString(event.comment_id, event.commentId, meta.comment_id, meta.commentId);
    const documentTitle = firstString(
      event.file?.name,
      event.file?.title,
      event.file?.file_name,
      event.file?.fileName,
      event.file_name,
      event.fileName,
      event.title,
      event.name,
      event.obj_name,
      event.objName,
      meta.file_name,
      meta.fileName,
      meta.title,
      meta.name,
      root.file_name,
      root.fileName,
      root.title,
      root.name,
    ) || undefined;
    const replyId = firstString(event.reply_id, event.replyId, meta.reply_id, meta.replyId) || undefined;
    const eventId = firstString(header.event_id, root.event_id, root.eventId, event.event_id, event.eventId) || undefined;
    const operatorId = firstString(
      event.operator_id?.open_id,
      event.operator?.open_id,
      event.operator?.operator_id?.open_id,
      event.user_id,
      event.from_user_id,
      event.sender?.sender_id?.open_id,
    ) || undefined;

    if (!fileToken || !fileType || !commentId) return null;
    const mentionSources = [
      { name: 'event.mention_list', value: event.mention_list },
      { name: 'event.mentions', value: event.mentions },
      { name: 'event.mentioned_users', value: event.mentioned_users },
      { name: 'meta.mention_list', value: meta.mention_list },
      { name: 'meta.mentions', value: meta.mentions },
    ];
    const mentionSource = mentionSources.find((source) => Array.isArray(source.value));
    const mentionList = mentionSource?.value as any[] | undefined;
    const toUserId = firstString(event.to_user_id?.open_id, event.to_user_id, meta.to_user_id);
    const mentioned = event.mentionedBot === true
      || event.mentioned_bot === true
      || this.isCloudDocumentMentionListTargetingBot(mentionList)
      || this.botIds.has(toUserId);

    return {
      fileToken,
      fileType,
      commentId,
      documentTitle,
      replyId,
      eventId,
      operatorId,
      mentioned,
      mentionDiagnostics: this.buildCloudDocumentMentionDiagnostics(
        event,
        mentionSource?.name || null,
        mentionList,
        toUserId,
      ),
    };
  }

  private buildCloudDocumentCommentDedupKey(eventId: string): string {
    return `doc-comment-event:${eventId}`;
  }

  private isCloudDocumentMentionListTargetingBot(mentions: any[] | undefined): boolean {
    if (!mentions || mentions.length === 0 || this.botIds.size === 0) return false;
    return mentions.some((mention) => {
      const candidates = collectFeishuIdCandidates(mention, 'mention')
        .map((candidate) => candidate.value);
      return candidates.some((candidate) => this.botIds.has(candidate));
    });
  }

  private buildCloudDocumentMentionDiagnostics(
    event: Record<string, any>,
    mentionListSource: string | null,
    mentionList: any[] | undefined,
    toUserId: string,
  ): FeishuCommentMentionDiagnostics {
    const mentionCandidates = (mentionList || []).slice(0, 20).map((mention, index) => {
      const keys = mention && typeof mention === 'object'
        ? Object.keys(mention).slice(0, 20)
        : [];
      const candidates = collectFeishuIdCandidates(mention, `mention[${index}]`)
        .slice(0, 30)
        .map((candidate) => ({
          path: candidate.path,
          sha256: shortHash(candidate.value),
          matchedBotId: this.botIds.has(candidate.value),
        }));
      return { index, keys, candidates };
    });

    return {
      mentionedBotFlag: event.mentionedBot,
      mentionedBotSnakeFlag: event.mentioned_bot,
      mentionListSource,
      mentionListLength: mentionList?.length || 0,
      mentionCandidates,
      ...(toUserId
        ? {
            toUserId: {
              sha256: shortHash(toUserId),
              matchedBotId: this.botIds.has(toUserId),
            },
          }
        : {}),
      botIdsKnown: this.botIds.size,
      botIdHashes: [...this.botIds].map((id) => shortHash(id)).sort(),
    };
  }

  private shouldInspectCloudDocumentCommentContentForMention(target: FeishuCommentTarget): boolean {
    const diagnostics = target.mentionDiagnostics;
    return this.botIds.size > 0
      && diagnostics?.mentionListSource === null
      && diagnostics.mentionListLength === 0
      && diagnostics.mentionCandidates.length === 0
      && !diagnostics.toUserId;
  }

  private async resolveCloudDocumentCommentTarget(target: FeishuCommentTarget): Promise<FeishuCommentTarget> {
    if (!this.restClient) return target;
    try {
      const response = await this.withFeishuRequestTimeout<{
        data?: { node?: { obj_token?: string; obj_type?: string; title?: string; name?: string } };
      }>(target.fileToken, 'wiki.space.getNode', () => this.restClient!.wiki.v2.space.getNode({
        params: { token: target.fileToken },
      }));
      const node = response?.data?.node;
      const fileType = normalizeDocumentFileType(node?.obj_type);
      if (node?.obj_token && fileType) {
        return {
          ...target,
          fileToken: node.obj_token,
          fileType,
          documentTitle: target.documentTitle || firstString(node.title, node.name) || undefined,
        };
      }
    } catch {
      // 不是 wiki node 时会失败，直接使用原始 file token。
    }
    return target;
  }

  private async fetchCloudDocumentCommentContext(target: FeishuCommentTarget): Promise<FeishuCommentContext> {
    if (!this.restClient) {
      return {
        question: '',
        isWhole: false,
        mentionedBotInContent: false,
        contentMentionDiagnostics: {
          elementCount: 0,
          personCandidates: [],
        },
      };
    }

    let comment: FeishuCommentItem | null = null;
    try {
      const response = await this.withFeishuRequestTimeout<{
        data?: FeishuCommentItem;
      }>(target.fileToken, 'drive.fileComment.get', () => this.restClient!.drive.v1.fileComment.get({
        params: {
          file_type: target.fileType,
          user_id_type: 'open_id',
        },
        path: {
          file_token: target.fileToken,
          comment_id: target.commentId,
        },
      }));
      comment = response?.data || null;
    } catch {
      comment = await this.findCloudDocumentCommentViaList(target);
    }

    const replies = comment?.reply_list?.replies || [];
    const targetReply = (
      target.replyId
        ? replies.find((reply) => reply.reply_id === target.replyId)
        : null
    ) || replies.at(-1);
    const elements = targetReply?.content?.elements;
    const contentMentionDiagnostics = this.buildCloudDocumentContentMentionDiagnostics(
      elements,
      targetReply?.reply_id,
    );
    return {
      question: commentTextFromElements(elements),
      quote: comment?.quote || undefined,
      isWhole: Boolean(comment?.is_whole),
      targetReplyId: targetReply?.reply_id,
      mentionedBotInContent: contentMentionDiagnostics.personCandidates.some((candidate) => candidate.matchedBotId),
      contentMentionDiagnostics,
    };
  }

  private buildCloudDocumentContentMentionDiagnostics(
    elements: FeishuCommentReplyElement[] | undefined,
    targetReplyId?: string,
  ): FeishuCommentContentMentionDiagnostics {
    const personCandidates = (elements || [])
      .flatMap((element, index) => {
        if (element.type !== 'person') return [];
        return collectFeishuIdCandidates(element.person, `reply.content.elements[${index}].person`);
      })
      .slice(0, 30)
      .map((candidate) => ({
        path: candidate.path,
        sha256: shortHash(candidate.value),
        matchedBotId: this.botIds.has(candidate.value),
      }));

    return {
      ...(targetReplyId ? { targetReplyId } : {}),
      elementCount: elements?.length || 0,
      personCandidates,
    };
  }

  private async addCloudDocumentTypingReaction(target: FeishuCommentTarget, replyId: string): Promise<boolean> {
    return await this.updateCloudDocumentTypingReaction(target.fileToken, target.fileType, replyId, 'add');
  }

  private async removeCloudDocumentTypingReaction(target: CloudDocumentAddress, replyId: string): Promise<void> {
    const key = this.cloudDocumentTypingReactionKey(target.fileToken, target.fileType, replyId);
    const pendingAdd = this.cloudDocumentTypingReactionAdds.get(key);
    if (pendingAdd) {
      this.cloudDocumentTypingReactionAdds.delete(key);
      if (!await pendingAdd) return;
    }
    await this.updateCloudDocumentTypingReaction(target.fileToken, target.fileType, replyId, 'delete');
  }

  private cloudDocumentTypingReactionKey(
    fileToken: string,
    fileType: FeishuDocumentFileType,
    replyId: string,
  ): string {
    return `${fileType}:${fileToken}:${replyId}`;
  }

  private startCloudDocumentTypingReaction(target: FeishuCommentTarget, replyId: string): void {
    const key = this.cloudDocumentTypingReactionKey(target.fileToken, target.fileType, replyId);
    const addition = this.addCloudDocumentTypingReaction(target, replyId);
    this.cloudDocumentTypingReactionAdds.set(key, addition);
    const cleanup = setTimeout(() => {
      if (this.cloudDocumentTypingReactionAdds.get(key) === addition) {
        this.cloudDocumentTypingReactionAdds.delete(key);
      }
    }, 30 * 60_000);
    cleanup.unref?.();
  }

  private async updateCloudDocumentTypingReaction(
    fileToken: string,
    fileType: FeishuDocumentFileType,
    replyId: string,
    action: 'add' | 'delete',
  ): Promise<boolean> {
    if (!this.restClient) return false;
    try {
      await this.withFeishuRequestTimeout(fileToken, `drive.commentReaction.${action}`, () => (this.restClient as any).request({
        method: 'POST',
        url: `/open-apis/drive/v2/files/${encodeURIComponent(fileToken)}/comments/reaction?file_type=${encodeURIComponent(fileType)}`,
        data: {
          action,
          reply_id: replyId,
          reaction_type: 'Typing',
        },
      }));
      return true;
    } catch (err) {
      console.warn('[feishu-adapter] Cloud document Typing reaction failed:', {
        action,
        fileToken,
        replyId,
        error: feishuErrorSummary(err, '飞书云文档评论表情操作失败'),
      });
      return false;
    }
  }

  private async findCloudDocumentCommentViaList(target: FeishuCommentTarget): Promise<FeishuCommentItem | null> {
    if (!this.restClient) return null;
    let pageToken: string | undefined;
    for (let page = 0; page < 10; page++) {
      const response = await this.withFeishuRequestTimeout<{
        data?: { items?: FeishuCommentItem[]; has_more?: boolean; page_token?: string };
      }>(target.fileToken, 'drive.fileComment.list', () => this.restClient!.drive.v1.fileComment.list({
        params: {
          file_type: target.fileType,
          page_size: 100,
          user_id_type: 'open_id',
          ...(pageToken ? { page_token: pageToken } : {}),
        },
        path: { file_token: target.fileToken },
      }));
      const hit = response?.data?.items?.find((item) => item.comment_id === target.commentId);
      if (hit) return hit;
      if (!response?.data?.has_more || !response.data.page_token) break;
      pageToken = response.data.page_token;
    }
    return null;
  }

  private buildCloudDocumentChatId(target: Pick<FeishuCommentTarget, 'fileType' | 'fileToken' | 'commentId'>): string {
    return `doc:${target.fileType}:${target.fileToken}:comment:${target.commentId}`;
  }

  private findCloudDocumentChatBinding(target: Pick<FeishuCommentTarget, 'fileType' | 'fileToken' | 'commentId'>) {
    return getBridgeContext().store.listChannelChats(this.channelType)
      .find((binding) => (
        binding.cloudDocumentChat?.provider === 'feishu'
        && binding.cloudDocumentChat.fileToken === target.fileToken
        && binding.cloudDocumentChat.fileType === target.fileType
      )) || null;
  }

  private buildCloudDocumentPrompt(target: FeishuCommentTarget, context: {
    question: string;
    quote?: string;
    isWhole: boolean;
  }): string {
    const docHost = this.site === 'lark' ? 'https://larksuite.com' : 'https://feishu.cn';
    const docUrl = `${docHost}/${target.fileType}/${target.fileToken}`;
    const parts = [
      '这是一条从已绑定云文档评论转发到群聊的用户消息。请在当前群聊中响应，不要尝试回写云文档评论。',
      '',
      '文档信息：',
      target.documentTitle ? `- 标题：${target.documentTitle}` : '',
      `- 链接：${docUrl}`,
      `- file_token：${target.fileToken}`,
      `- file_type：${target.fileType}`,
      `- comment_id：${target.commentId}`,
      target.replyId ? `- reply_id：${target.replyId}` : '',
      `- 评论范围：${context.isWhole ? '全文评论' : '局部评论'}`,
      context.quote ? `\n用户选中的原文：\n> ${context.quote.replace(/\n/g, '\n> ')}` : '',
      '',
      `用户的问题：${context.question}`,
      '',
      'bridge 已提供评论正文、选区原文和文档标识；如果缺少完整正文上下文，请直接说明需要用户补充或让系统侧补充文档读取能力，不要要求用户手动运行命令。',
      '',
      '回复要求：直接回答用户问题；不要输出 XML 标签。',
    ].filter(Boolean);
    return parts.join('\n');
  }

  private sendCloudDocumentForwardNotice(
    address: ChannelAddress,
    target: FeishuCommentTarget,
    context: { question: string; quote?: string; isWhole: boolean },
  ): void {
    const docHost = this.site === 'lark' ? 'https://larksuite.com' : 'https://feishu.cn';
    const preview = context.question.trim().replace(/\s+/g, ' ').slice(0, 180);
    const delivery = enqueueDelivery(this, address, () => this.send({
      address,
      text: [
        '收到一条云文档评论，已转发到本群处理。',
        target.documentTitle ? `标题：${target.documentTitle}` : '',
        `文档：${docHost}/${target.fileType}/${target.fileToken}`,
        `comment_id：${target.commentId}`,
        target.replyId ? `reply_id：${target.replyId}` : '',
        preview ? `内容：${preview}` : '',
      ].filter(Boolean).join('\n'),
      parseMode: 'plain',
    }));
    void delivery.completion.then((result) => {
      if (result.ok) return;
      console.warn('[feishu-adapter] Cloud document group forward notice failed:', {
        chatId: address.chatId,
        fileToken: target.fileToken,
        commentId: target.commentId,
        error: result.error,
      });
    });
  }

  // ── Content parsing ─────────────────────────────────────────

  private parseTextContent(content: string): string {
    try {
      const parsed = JSON.parse(content);
      return parsed.text || '';
    } catch {
      return content;
    }
  }

  /**
   * Parse rich text (post) content.
   * Extracts plain text from text elements and image keys from img elements.
   */
  private notifyUnsupportedInboundContent(chatId: string, messageId: string, warnings: string[]): void {
    const uniqueWarnings = Array.from(new Set(warnings.map((warning) => warning.trim()).filter(Boolean))).slice(0, 5);
    if (uniqueWarnings.length === 0) return;
    const omitted = warnings.length > uniqueWarnings.length
      ? `\n- 另外还有 ${warnings.length - uniqueWarnings.length} 条同类提示已省略。`
      : '';
    const text = [
      '这条飞书消息包含当前暂不支持的内容：',
      ...uniqueWarnings.map((warning) => `- ${warning}`),
      omitted,
    ].join('\n').trim();

    const delivery = enqueueDelivery(
      this,
      { channelType: this.channelType, chatId },
      () => this.sendAsPlainText(chatId, text, messageId),
    );
    void delivery.completion.then((result) => {
      if (!result.ok) {
        console.warn('[feishu-adapter] Unsupported content notice failed:', result.error || 'unknown error');
      }
    });
  }

  private notifyRedeliveredInboundMessage(chatId: string, messageId: string): void {
    const text = '检测到飞书重新投递了一条发送时间已超过 5 分钟的历史消息。为避免重复执行，本次不会交给模型处理。';
    const delivery = enqueueDelivery(
      this,
      { channelType: this.channelType, chatId },
      () => this.sendAsPlainText(chatId, text, messageId),
    );
    void delivery.completion.then((result) => {
      if (!result.ok) {
        console.warn('[feishu-adapter] Redelivery suppression notice failed:', result.error || 'unknown error');
      }
    });
  }

  private parsePostContent(content: string): FeishuPostParseResult {
    return parseFeishuPostContent(content);
  }

  // ── Bot identity ────────────────────────────────────────────

  /**
   * Resolve bot identity via the Feishu REST API /bot/v3/info/.
   * Collects all available bot IDs for comprehensive mention matching.
   */
  private async resolveBotIdentity(
    appId: string,
    appSecret: string,
    domain: lark.Domain,
  ): Promise<void> {
    try {
      const bot = await fetchFeishuBotIdentity({
        appId,
        appSecret,
        site: domain === lark.Domain.Lark ? 'lark' : 'feishu',
      });
      this.botOpenId = bot.openId;
      this.botIds.add(bot.openId);
      if (bot.botId) {
        this.botId = bot.botId;
        this.botIds.add(bot.botId);
      }
      this.botName = bot.name || this.botName;
      this.botAvatarUrl = bot.avatarUrl || this.botAvatarUrl;
    } catch (err) {
      console.warn(
        '[feishu-adapter] Failed to resolve bot identity:',
        err instanceof Error ? err.message : err,
      );
    }
  }

  // ── @Mention detection ──────────────────────────────────────

  /**
   * [P2] Check if bot is mentioned — matches against open_id, user_id, union_id.
   */
  private isBotMentioned(
    mentions?: FeishuMessageEventData['message']['mentions'],
  ): boolean {
    if (!mentions || this.botIds.size === 0) return false;
    return mentions.some((m) => {
      const ids = [m.id.open_id, m.id.user_id, m.id.union_id].filter(Boolean) as string[];
      return ids.some((id) => this.botIds.has(id));
    });
  }

  private stripMentionMarkers(text: string): string {
    // Feishu uses @_user_N placeholders for mentions
    return text.replace(/@_user_\d+/g, '').trim();
  }

  private async readInboundAttachment(messageId: string, fileKey: string, type: string, name?: string, size?: number, maxBytes = MAX_FILE_SIZE): Promise<{ file: FileAttachment | null; content: string }> {
    let reason = `附件下载失败：${name || fileKey}；请按以下信息按需下载。`;
    const file = maxBytes <= 0 ? null : await this.downloadResource(messageId, fileKey, type, name, { size, maxBytes, onFailure: (message) => { reason = message; } });
    if (maxBytes <= 0) reason = '附件总量超限，未继续自动下载。';
    return { file, content: file ? attachmentPromptReference(file.id)
      : describeDeferredFeishuAttachment({ messageId, fileKey, type, name, size, appId: this.appId, reason }) };
  }

  // ── Resource download ───────────────────────────────────────

  /**
   * Download a message resource (image/file/audio/video) via SDK.
   * Returns null on failure (caller decides fallback behavior).
   */
  private async downloadResource(
    messageId: string,
    fileKey: string,
    resourceType: string,
    originalName?: string,
    options: { size?: number; maxBytes?: number; onFailure?: (reason: string) => void } = {},
  ): Promise<FileAttachment | null> {
    if (!this.restClient) return null;
    const limit = options.maxBytes ?? MAX_FILE_SIZE;
    const tooLarge = () => { options.onFailure?.('附件超过自动下载上限（单个或本条消息累计 20 MiB），未自动下载；可按需下载。'); return null; };
    if (options.size !== undefined && options.size > limit) return tooLarge();

    try {
      console.log(`[feishu-adapter] Downloading resource: type=${resourceType}, key=${fileKey}, msgId=${messageId}`);

      const res = await this.restClient.im.messageResource.get({
        path: {
          message_id: messageId,
          file_key: fileKey,
        },
        params: {
          type: resourceType === 'image' ? 'image' : 'file',
        },
      });

      if (!res) {
        console.warn('[feishu-adapter] messageResource.get returned null/undefined');
        return null;
      }

      // Inspect response metadata before consuming bytes. Never fall back to an unbounded writeFile.
      const readable = res.getReadableStream();
      const declaredSize = Number(res.headers?.['content-length'] ?? res.headers?.['Content-Length']);
      if (Number.isFinite(declaredSize) && declaredSize > limit) {
        readable.destroy();
        return tooLarge();
      }
      const chunks: Buffer[] = [];
      let totalSize = 0;
      for await (const chunk of readable) {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalSize += bytes.length;
        if (totalSize > limit) { readable.destroy(); return tooLarge(); }
        chunks.push(bytes);
      }
      const buffer = Buffer.concat(chunks);

      if (!buffer || buffer.length === 0) {
        console.warn('[feishu-adapter] Downloaded resource is empty, key:', fileKey);
        return null;
      }

      const base64 = buffer.toString('base64');
      const id = crypto.randomUUID();
      const imageType = buffer.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])) ? 'jpeg'
        : buffer.subarray(0, 4).toString() === 'GIF8' ? 'gif'
        : buffer.subarray(0, 4).toString() === 'RIFF' && buffer.subarray(8, 12).toString() === 'WEBP' ? 'webp' : 'png';
      const mimeType = resourceType === 'image' ? `image/${imageType}` : MIME_BY_TYPE[resourceType] || 'application/octet-stream';
      const ext = resourceType === 'image' ? imageType
        : resourceType === 'audio' ? 'ogg'
        : resourceType === 'video' ? 'mp4'
        : 'bin';

      console.log(`[feishu-adapter] Resource downloaded: ${buffer.length} bytes, key=${fileKey}`);

      return {
        id,
        name: originalName || `${fileKey}.${ext}`,
        type: mimeType,
        size: buffer.length,
        data: base64,
      };
    } catch (err) {
      console.error(
        `[feishu-adapter] Resource download failed (type=${resourceType}, key=${fileKey}):`,
        err instanceof Error ? err.stack || err.message : err,
      );
      return null;
    }
  }

  // ── Utilities ───────────────────────────────────────────────

  private addToDedup(messageId: string): void {
    this.seenMessageIds.set(messageId, true);

    // LRU eviction: remove oldest entries when exceeding limit
    if (this.seenMessageIds.size > DEDUP_MAX) {
      const excess = this.seenMessageIds.size - DEDUP_MAX;
      let removed = 0;
      for (const key of this.seenMessageIds.keys()) {
        if (removed >= excess) break;
        this.seenMessageIds.delete(key);
        removed++;
      }
    }
  }
}

// Self-register so bridge-manager can create FeishuAdapter via the registry.
registerAdapterFactory('feishu', (instance) => new FeishuAdapter(instance));

export const _testOnly = {
  buildWsClientOptions,
  buildHttpInstanceWithEnvProxy,
  countFeishuCardComponents,
  extractFeishuResourceInfo,
  getProxyUrlForUrl,
  getWsProxyUrl,
  maskProxyUrl,
  formatInteractiveCardPromptBlock,
  formatQuotedMessageContext,
  extractFeishuCardActionCallbackData,
  extractSelectStaticOptionValue,
  parseFeishuPostContent,
  isFeishuMessageRedelivery,
  shouldBypassProxy,
  withHttpProxyOptions,
};
