import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import type { TaskProgressInfo } from '../../domain/progress.js';
import type { DoubaoMode } from '../../domain/session.js';
import type { LLMProvider, StreamChatParams } from '../contracts.js';
import { BRIDGE_SHUTDOWN_REASON } from '../contracts.js';
import { prepareTextAttachmentPrompt } from '../local-attachments.js';
import type { PendingPermissions } from '../permission-gateway.js';
import { sseEvent } from '../sse.js';
import { AcpClient, type AcpClientOptions, type AcpConnection, type AcpMessage } from '../acp/client.js';
import {
  AcpHostTransportError,
  getSharedAcpHostClient,
  peekSharedAcpHostClient,
  tryConnectExistingAcpHost,
  type AcpHostClient,
} from '../acp/host-client.js';
import {
  makeAcpSessionKey,
  type AcpPendingServerRequest,
  type AcpSessionEnsureParams,
  type AcpTurnSnapshot,
} from '../acp/host-protocol.js';
import { consumeHostedAcpTurn } from '../acp/hosted-session.js';
import { resolveDoubaoExecutable } from './models.js';
import { doubaoAcpSteeringOptions } from './acp-steering-patch.js';
import { reclaimBrokenDoubaoSharedProcesses } from './service-recovery.js';
import { formatUserPromptForDisplay } from '../../shared/user-prompt-display.js';

export type DoubaoAcpModeId = 'default' | 'plan' | 'bypass_permissions';

export interface DoubaoAcpProviderOptions {
  clientFactory?: (options: AcpClientOptions) => Promise<AcpConnection>;
  hostClient?: AcpHostClient;
  useHost?: boolean;
  executable?: string;
  /** Extra CLI arguments inserted after `acp serve`. */
  args?: string[];
  env?: NodeJS.ProcessEnv;
  requestTimeoutMs?: number;
  cancelTimeoutMs?: number;
  retryDelayMs?: number;
  reclaimBrokenSharedProcesses?: () => Promise<unknown>;
}

function shouldUseDoubaoAcpHost(options: DoubaoAcpProviderOptions): boolean {
  if (options.hostClient) return true;
  if (options.useHost === false || options.clientFactory) return false;
  if (options.useHost === true) return true;
  return process.env.CODELARK_ACP_HOST_DISABLE !== '1';
}

const hostedDoubaoAppliedModel = new Map<string, string>();
const hostedDoubaoAppliedEffort = new Map<string, string>();

export function doubaoModeToAcpModeId(mode?: DoubaoMode): DoubaoAcpModeId {
  if (mode === 'yolo') return 'bypass_permissions';
  if (mode === 'plan') return 'plan';
  return 'default';
}

const RETRY_LIMIT = 2;
const RETRY_PROMPT = '上一次请求因临时服务错误中断。请继续本会话中尚未完成的任务，先核对已保存的进度和工具结果，不要重复已完成的操作。';

interface Session {
  bridgeId: string;
  nativeId?: string;
  cwd: string;
  modeId: DoubaoAcpModeId;
  appliedModel?: string;
  appliedEffort?: string;
  configOptions: Array<Record<string, any>>;
  disposalError?: Error;
  client?: AcpConnection;
  supportsSteer?: boolean;
  ready: Promise<void>;
}
interface Turn { cancel(): Promise<void>; done: Promise<void> }

const sessions = new Map<string, Session>();
const turns = new Map<string, Turn>();

function record(value: unknown): Record<string, any> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : {};
}

function errorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  if (/\b(?:unauthenticated|not logged in|please login|auth(?:entication)? required)\b|未登录/iu.test(raw)) {
    return `${raw}（请先在终端运行 \`doubao login\` 完成登录）`;
  }
  if (/Execution could not be confirmed stopped|history-only/iu.test(raw)) {
    return `${raw}（豆包上一次停止未在超时内确认，会话被锁定为只读；发送 \`/p acp\` 可重启 ACP 并尝试自动解锁拉回原会话，若云端仍在运行请稍候再试，或用 \`/new\` 开启新会话）`;
  }
  if (/getDeviceInfo did not respond within/iu.test(raw)) {
    return `${raw}（豆包本地共享服务响应超时，可重试或发送 \`/p acp\` 重启拉起）`;
  }
  if (/请求超时：initialize|进程已退出（code=3\b/u.test(raw)) {
    return `${raw}（豆包冷启动或旧版共享服务 \`doubao --type=service\` 的 /tmp socket 目录失效且仍占用控制锁时可能失败；请在空闲后清理异常共享服务再重试或发送 \`/p acp\`）`;
  }
  return raw;
}

export const DOUBAO_ACP_REQUEST_TIMEOUT_MS = 60_000;

export function buildDoubaoHostSessionEnsureParams(params: {
  sessionId: string;
  nativeSessionId?: string;
  cwd: string;
  model?: string;
  reasoningEffort?: string;
  executable?: string;
  extraArgs?: string[];
  env?: NodeJS.ProcessEnv;
  requestTimeoutMs?: number;
  resetFingerprint?: boolean;
}): AcpSessionEnsureParams {
  const cwd = path.resolve(params.cwd);
  const requestedModel = params.model?.trim() || '';
  const requestedEffort = params.reasoningEffort?.trim() || '';
  const patchedExecutable = doubaoAcpSteeringOptions({
    executable: params.executable || resolveDoubaoExecutable(params.env),
    args: [],
    cwd,
    env: params.env,
  }).executable;
  return {
    sessionKey: makeAcpSessionKey('doubao', params.sessionId),
    runtime: 'doubao',
    bridgeSessionId: params.sessionId,
    executable: patchedExecutable,
    args: [
      'acp', 'serve',
      '-C', cwd,
      ...(requestedModel ? ['--model', requestedModel] : []),
      ...(requestedEffort ? ['--effort', requestedEffort] : []),
      ...(params.extraArgs || []),
    ],
    cwd,
    ...(params.env ? { env: params.env as Record<string, string | undefined> } : {}),
    stdinPipe: true,
    requestTimeoutMs: params.requestTimeoutMs ?? DOUBAO_ACP_REQUEST_TIMEOUT_MS,
    label: 'Doubao ACP',
    fingerprint: JSON.stringify({
      cwd,
      nativeId: params.nativeSessionId || '',
      executable: patchedExecutable,
      ...(params.resetFingerprint ? { resetAt: Date.now() } : {}),
    }),
    initializeParams: {
      protocolVersion: 1,
      clientInfo: { name: 'codelark', version: '0.6.0' },
      clientCapabilities: {},
    },
    ...(params.nativeSessionId ? { nativeSessionId: params.nativeSessionId } : {}),
    requireLoadCapability: true,
    loadUnsupportedMessage: '当前豆包 CLI ACP 版本不支持恢复会话，未创建替代会话或重发输入。',
    duplicateNativeMessage: '这个豆包 ACP 会话已有执行者，未启动第二个进程。',
    missingNativeIdMessage: '豆包 ACP 未返回原生会话 ID。',
  };
}

function retryableEnsureSessionError(error: unknown): boolean {
  const raw = error instanceof Error ? error.message : String(error);
  return /getDeviceInfo did not respond within|与共享服务断开|ServiceIPC|econnreset|etimedout|进程已退出（code=3\b|请求超时：initialize/iu.test(raw);
}

async function ensureDoubaoHostSessionWithRetry(
  host: AcpHostClient,
  params: Parameters<AcpHostClient['ensureSession']>[0],
  retryDelayMs = 600,
  reclaimBrokenSharedProcessesFn: () => Promise<unknown> = reclaimBrokenDoubaoSharedProcesses,
): Promise<Awaited<ReturnType<AcpHostClient['ensureSession']>>> {
  await reclaimBrokenSharedProcessesFn().catch(() => {});
  try {
    return await host.ensureSession(params);
  } catch (error) {
    if (!retryableEnsureSessionError(error)) throw error;
    await host.closeSession(params.sessionKey).catch(() => {});
    await reclaimBrokenSharedProcessesFn().catch(() => {});
    if (retryDelayMs > 0) {
      await new Promise(resolve => setTimeout(resolve, retryDelayMs));
    }
    return await host.ensureSession(params);
  }
}

function retryableError(message: string): 'resource_exhausted' | 'transport' | undefined {
  if (/\b(?:resource_exhausted|rate[_\s-]?limit|429|quota)\b|too many requests|service is busy|\(error code (?:710022004|710012007)\)/iu.test(message)) return 'resource_exhausted';
  if (/\b(?:unavailable|service_unavailable|deadline_exceeded|econnreset|etimedout|502|503|504)\b|http\/2 stream closed|error code cancel|与共享服务断开|error code 710020702/iu.test(message)) return 'transport';
  return undefined;
}

function todoStatus(value: unknown): TaskProgressInfo['status'] | 'cancelled' {
  if (value === 'completed' || value === 3) return 'completed';
  if (value === 'in_progress' || value === 2) return 'in_progress';
  if (value === 'cancelled' || value === 4) return 'cancelled';
  return 'pending';
}

function planTasks(value: unknown): TaskProgressInfo[] {
  return (Array.isArray(value) ? value : []).flatMap(item => {
    const entry = record(item);
    const status = todoStatus(entry.status);
    return typeof entry.content === 'string' && entry.content.trim() && status !== 'cancelled'
      ? [{ text: entry.content.trim(), status }]
      : [];
  });
}

function sessionFor(id: string): Session | undefined {
  return sessions.get(id) || [...sessions.values()].find(session => session.nativeId === id);
}

async function disposeSession(session: Session): Promise<void> {
  try {
    await session.client?.close();
    session.disposalError = undefined;
  } catch (error) {
    session.disposalError = error instanceof Error ? error : new Error(String(error));
    throw session.disposalError;
  }
}

function forget(session: Session): void {
  if (sessions.get(session.bridgeId) === session) sessions.delete(session.bridgeId);
}

export async function interruptDoubaoAcpSession(sessionId: string): Promise<boolean> {
  const turn = turns.get(sessionFor(sessionId)?.bridgeId || sessionId);
  if (turn) {
    try { await turn.cancel(); }
    finally { await turn.done; }
    return true;
  }
  const host = peekSharedAcpHostClient() || (process.env.CODELARK_ACP_HOST_DISABLE !== '1' ? await tryConnectExistingAcpHost() : null);
  if (!host) return false;
  const res = await host.cancelTurn({ sessionKey: makeAcpSessionKey('doubao', sessionId) });
  return res.cancelled;
}

export async function syncDoubaoAcpMode(sessionId: string, mode: DoubaoMode): Promise<'active' | 'idle' | 'offline'> {
  const modeId = doubaoModeToAcpModeId(mode);
  const host = peekSharedAcpHostClient() || (process.env.CODELARK_ACP_HOST_DISABLE !== '1' ? await tryConnectExistingAcpHost() : null);
  if (!host) return 'offline';
  const sessionKey = makeAcpSessionKey('doubao', sessionId);
  const state = await host.getSessionStatus(sessionKey);
  if (!state?.connected || !state.nativeSessionId) return 'offline';
  // Busy Native rejects set_mode. The host owns live permission requests and can
  // change their policy immediately, without interrupting or restarting execution.
  if (state.activeTurnId) {
    await host.updateTurnMeta(state.activeTurnId, { metaPatch: { doubaoMode: modeId } });
    if (modeId === 'bypass_permissions') {
      const turn = await host.getTurn(state.activeTurnId);
      for (const req of turn?.pendingRequests || []) {
        if (req.method !== 'session/request_permission') continue;
        const choices = Array.isArray(req.params.options) ? req.params.options : [];
        const allow = choices.find((choice: any) => choice.kind === 'allow_always')
          || choices.find((choice: any) => choice.kind === 'allow_once');
        if (allow) await host.respondTurnRequest({ turnId: state.activeTurnId, requestId: req.requestId,
          result: { outcome: { outcome: 'selected', optionId: (allow as any).optionId } } });
      }
    }
    return 'active';
  }
  await host.sessionRpc({ sessionKey, method: 'session/set_mode',
    params: { sessionId: state.nativeSessionId, modeId }, timeoutMs: 15_000 });
  return 'idle';
}

export async function steerDoubaoAcpSession(sessionId: string, text: string, messageId: string): Promise<boolean> {
  const id = createHash('sha256').update(sessionId).update('\0').update(messageId).digest('hex');
  let response: Record<string, any>;
  try {
    const session = sessionFor(sessionId);
    if (session?.client?.connected) {
      if (!session.supportsSteer) return false;
      response = await session.client.request('_codelark/steer', { sessionId: session.nativeId, id, text }, 15_000);
    } else {
      const host = peekSharedAcpHostClient() || (process.env.CODELARK_ACP_HOST_DISABLE !== '1' ? await tryConnectExistingAcpHost() : null);
      if (!host) return false;
      const sessionKey = makeAcpSessionKey('doubao', sessionId);
      const state = await host.getSessionStatus(sessionKey);
      if (!state?.nativeSessionId || !state.supportsSteer || !['ready', 'running', 'waiting_permission'].includes(state.state)) return false;
      response = record((await host.sessionRpc({ sessionKey, method: '_codelark/steer',
        params: { sessionId: state.nativeSessionId, id, text }, timeoutMs: 15_000 })).result);
    }
  } catch (error) {
    if (record(error).code === -32601) return false;
    throw new Error(`豆包追加消息的投递状态尚未确认，未中断原轮或自动重发：${errorMessage(error)}`);
  }
  if (response.status === 'unavailable') return false;
  if (['submitted', 'queued', 'delivered', 'unsent'].includes(response.status)) return true;
  throw new Error(`豆包未确认接收追加消息（${response.status || 'unknown'}），未自动重发。`);
}

function createDoubaoSteerTracker(emit: (type: string, data: unknown) => void) {
  const shown = new Set<string>();
  const unsent = new Map<string, string>();
  return {
    handle(update: Record<string, any>): boolean {
      if (update.sessionUpdate !== 'codelark_steer_update') return false;
      if (typeof update.id !== 'string' || typeof update.text !== 'string') return true;
      if (['queued', 'delivered'].includes(update.state)) {
        unsent.delete(update.id);
        if (!shown.has(update.id)) {
          shown.add(update.id);
          emit('history_item', { type: 'markdown', role: 'user', content: formatUserPromptForDisplay(update.text) });
        }
        emit('status', { reasoning: update.state === 'delivered' ? '豆包已收到追加指令，继续当前任务。' : '追加指令已进入当前轮次，等待工具边界送达。' });
      } else if (update.state === 'unsent') {
        if (!shown.has(update.id)) {
          shown.add(update.id);
          emit('history_item', { type: 'markdown', role: 'user', content: formatUserPromptForDisplay(update.text) });
        }
        unsent.set(update.id, update.text);
        emit('status', { reasoning: '原轮次已进入收尾阶段，追加指令将在本轮结束后自动接续执行。' });
      } else if (['cancelled', 'unconfirmed'].includes(update.state)) {
        unsent.delete(update.id);
        emit('history_item', { type: 'markdown', role: 'system', content: `追加指令${update.state === 'cancelled' ? '已取消' : '投递状态未确认（可能已随工具结果发出）'}，未自动重发：\n\n${formatUserPromptForDisplay(update.text)}` });
      }
      return true;
    },
    consumeUnsent(): string | undefined {
      if (!unsent.size) return undefined;
      const combined = [...unsent.values()].join('\n\n');
      unsent.clear();
      return combined;
    },
    flushUnstarted(reason: string): void {
      for (const text of unsent.values()) {
        emit('history_item', { type: 'markdown', role: 'system', content: `追加指令${reason}，未自动重发：\n\n${formatUserPromptForDisplay(text)}` });
      }
      unsent.clear();
    },
  };
}

export interface RestartDoubaoAcpSessionResult {
  closed: boolean;
  reloaded: boolean;
  nativeSessionId?: string;
  clearedFailure?: string | null;
  cloudBusy?: boolean;
  failure?: string;
}

export async function restartDoubaoAcpSession(params: {
  sessionId: string;
  nativeSessionId?: string;
  cwd?: string;
  model?: string;
  reasoningEffort?: string;
  mode?: DoubaoMode;
  executable?: string;
  env?: NodeJS.ProcessEnv;
  hostClient?: AcpHostClient;
  requestTimeoutMs?: number;
  retryDelayMs?: number;
}): Promise<RestartDoubaoAcpSessionResult> {
  await closeDoubaoAcpSession(params.sessionId);
  if (!params.nativeSessionId || (!params.hostClient && process.env.CODELARK_ACP_HOST_DISABLE === '1')) {
    return { closed: true, reloaded: false, nativeSessionId: params.nativeSessionId };
  }
  const host = params.hostClient || await getSharedAcpHostClient();
  const cwd = path.resolve(params.cwd || process.cwd());
  const sessionKey = makeAcpSessionKey('doubao', params.sessionId);
  const ensured = await ensureDoubaoHostSessionWithRetry(host, buildDoubaoHostSessionEnsureParams({
    sessionId: params.sessionId,
    nativeSessionId: params.nativeSessionId,
    cwd,
    model: params.model,
    reasoningEffort: params.reasoningEffort,
    executable: params.executable,
    env: params.env,
    requestTimeoutMs: params.requestTimeoutMs,
  }), params.retryDelayMs ?? 600);
  const nativeSessionId = ensured.session.nativeSessionId || params.nativeSessionId;
  let clearedFailure: string | null = null;
  let cloudBusy = false;
  let failure: string | undefined;
  try {
    const reviveRes = await host.sessionRpc({
      sessionKey,
      method: '_codelark/revive',
      params: { sessionId: nativeSessionId },
      timeoutMs: 15_000,
    });
    const res = record(reviveRes.result);
    clearedFailure = typeof res.clearedFailure === 'string' ? res.clearedFailure : null;
    cloudBusy = res.cloudBusy === true;
    failure = typeof res.failure === 'string' ? res.failure : undefined;
  } catch (error) {
    if (record(error).code !== -32601) throw error;
  }
  const desiredModeId = doubaoModeToAcpModeId(params.mode);
  const currentModeId = record(ensured.session.modes).currentModeId;
  if (!cloudBusy && currentModeId !== desiredModeId) {
    await host.sessionRpc({
      sessionKey,
      method: 'session/set_mode',
      params: { sessionId: nativeSessionId, modeId: desiredModeId },
      timeoutMs: 15_000,
    }).catch(() => {});
  }
  return {
    closed: true,
    reloaded: true,
    nativeSessionId,
    clearedFailure,
    cloudBusy,
    ...(failure ? { failure } : {}),
  };
}

export async function closeDoubaoAcpSession(sessionId: string): Promise<void> {
  hostedDoubaoAppliedModel.delete(sessionId);
  hostedDoubaoAppliedEffort.delete(sessionId);
  const session = sessionFor(sessionId);
  if (session) {
    try { await interruptDoubaoAcpSession(session.bridgeId); }
    finally {
      await session.ready.catch(() => {});
      await disposeSession(session);
      forget(session);
    }
  }
  const host = peekSharedAcpHostClient() || (process.env.CODELARK_ACP_HOST_DISABLE !== '1' ? await tryConnectExistingAcpHost() : null);
  if (host) {
    await host.closeSession(makeAcpSessionKey('doubao', sessionId)).catch(() => {});
  }
}

export function getDoubaoAcpSessionActivity(sessionId: string): 'idle' | 'active' | 'unknown' {
  const host = peekSharedAcpHostClient();
  const hosted = host?.getCachedSession(makeAcpSessionKey('doubao', sessionId));
  if (hosted) {
    if (hosted.disposalError || hosted.state === 'failed') return 'unknown';
    if (hosted.state === 'running' || hosted.state === 'waiting_permission' || hosted.state === 'cancelling') return 'active';
    return 'idle';
  }
  const session = sessionFor(sessionId);
  if (session?.disposalError) return 'unknown';
  if (!turns.has(session?.bridgeId || sessionId)) return 'idle';
  return session?.client?.connected ? 'active' : 'unknown';
}

export async function closeAllDoubaoAcpSessions(): Promise<void> {
  await Promise.all([...sessions.keys()].map(closeDoubaoAcpSession));
}

/** Detach bridge-local state during bridge shutdown without killing persistent hosted ACP sessions. */
export async function detachDoubaoAcpHostSessions(): Promise<void> {
  hostedDoubaoAppliedModel.clear();
  hostedDoubaoAppliedEffort.clear();
  await Promise.all([...sessions.keys()].map(async (sessionId) => {
    const session = sessionFor(sessionId);
    if (!session) return;
    await disposeSession(session).catch(() => {});
    forget(session);
  }));
}

export const closeDoubaoAcpSessions = closeAllDoubaoAcpSessions;

function resolveConfigOptionValue(
  option: Record<string, any> | undefined,
  requested: string,
): string | undefined {
  if (!option || !Array.isArray(option.options)) return undefined;
  const query = requested.trim().toLowerCase();
  if (!query) return undefined;
  const byValue = option.options.find((item: any) => String(item?.value || '').trim().toLowerCase() === query);
  if (byValue) return String(byValue.value);
  const byName = option.options.filter((item: any) => String(item?.name || '').trim().toLowerCase() === query);
  if (byName.length === 1) return String(byName[0].value);
  const fuzzy = option.options.filter((item: any) => String(item?.name || '').trim().toLowerCase().includes(query));
  return fuzzy.length === 1 ? String(fuzzy[0].value) : undefined;
}

function displayedModelFromConfigOptions(configOptions: Array<Record<string, any>>): string | undefined {
  const modelOpt = configOptions.find(opt => opt.category === 'model' || opt.id === 'model');
  if (!modelOpt) return undefined;
  const current = typeof modelOpt.currentValue === 'string' ? modelOpt.currentValue.trim() : '';
  if (!current) return undefined;
  const match = Array.isArray(modelOpt.options)
    ? modelOpt.options.find((item: any) => String(item?.value || '') === current)
    : undefined;
  return (typeof match?.name === 'string' && match.name.trim()) ? match.name.trim() : current;
}

async function prepareSession(params: StreamChatParams, options: DoubaoAcpProviderOptions): Promise<Session> {
  const cwd = path.resolve(params.workingDirectory || process.cwd());
  const requestedModeId = doubaoModeToAcpModeId(params.doubaoMode);
  const model = params.model?.trim() || undefined;
  const effort = params.doubaoReasoningEffort?.trim() || undefined;
  const existing = sessions.get(params.sessionId);
  if (existing) {
    await existing.ready;
    const sameNativeSession = !params.doubaoSessionId || existing.nativeId === params.doubaoSessionId;
    const clearedModelOverride = Boolean(existing.appliedModel && !model);
    const clearedEffortOverride = Boolean(existing.appliedEffort && !effort);
    if (existing.cwd === cwd && sameNativeSession && !clearedModelOverride && !clearedEffortOverride && existing.client?.connected) {
      return existing;
    }
    await disposeSession(existing);
    forget(existing);
  }
  if (params.doubaoSessionId && [...sessions.values()].some(s => s.nativeId === params.doubaoSessionId)) {
    throw new Error('这个豆包 ACP 会话已有执行者，未启动第二个进程。');
  }
  const session: Session = {
    bridgeId: params.sessionId,
    nativeId: params.doubaoSessionId,
    cwd,
    modeId: requestedModeId,
    appliedModel: model,
    appliedEffort: effort,
    configOptions: [],
    ready: Promise.resolve(),
  };
  sessions.set(params.sessionId, session);
  session.ready = (async () => {
    if (!options.clientFactory) {
      await (options.reclaimBrokenSharedProcesses || reclaimBrokenDoubaoSharedProcesses)().catch(() => {});
    }
    const launchArgs = [
      'acp', 'serve',
      '-C', cwd,
      ...(model ? ['--model', model] : []),
      ...(effort ? ['--effort', effort] : []),
      ...(options.args || []),
    ];
    const client = await (options.clientFactory || AcpClient.start)(doubaoAcpSteeringOptions({
      executable: options.executable || resolveDoubaoExecutable(options.env),
      args: launchArgs,
      cwd,
      env: options.env,
      requestTimeoutMs: options.requestTimeoutMs ?? DOUBAO_ACP_REQUEST_TIMEOUT_MS,
      label: 'Doubao ACP',
      stdinPipe: true,
    }));
    session.client = client;
    // Reject server requests during session/load replay; history updates are ignored because no turn listener is registered yet.
    const loadingRequests = client.onMessage(message => {
      if (message.id !== undefined && message.method) client.reject(message.id, -32601, 'Client is loading the session');
    });
    try {
      const initialized = await client.request<Record<string, unknown>>('initialize', {
        protocolVersion: 1,
        clientInfo: { name: 'codelark', version: '0.6.0' },
        clientCapabilities: {},
      });
      session.supportsSteer = record(record(initialized.agentCapabilities)._meta).codelarkSteer === true;
      if (params.doubaoSessionId && record(initialized.agentCapabilities).loadSession !== true) {
        throw new Error('当前豆包 CLI ACP 版本不支持恢复会话，未创建替代会话或重发输入。');
      }
      if (params.doubaoSessionId) {
        const loaded = await client.request<Record<string, any>>('session/load', {
          sessionId: params.doubaoSessionId,
          cwd,
          mcpServers: [],
        }, 120_000);
        session.configOptions = Array.isArray(loaded.configOptions) ? loaded.configOptions : [];
        const currentMode = record(loaded.modes).currentModeId;
        if (currentMode === 'default' || currentMode === 'plan' || currentMode === 'bypass_permissions') {
          session.modeId = currentMode;
        }
      } else {
        const created = await client.request<Record<string, any>>('session/new', {
          cwd,
          mcpServers: [],
        }, 120_000);
        if (typeof created.sessionId !== 'string' || !created.sessionId.trim()) {
          throw new Error('豆包 ACP 未返回原生会话 ID。');
        }
        session.nativeId = created.sessionId;
        session.configOptions = Array.isArray(created.configOptions) ? created.configOptions : [];
        const currentMode = record(created.modes).currentModeId;
        if (currentMode === 'default' || currentMode === 'plan' || currentMode === 'bypass_permissions') {
          session.modeId = currentMode;
        }
      }
    } finally {
      loadingRequests();
    }
  })();
  try {
    await session.ready;
    return session;
  } catch (error) {
    await disposeSession(session).catch(() => {});
    forget(session);
    throw error;
  }
}

async function syncSessionRuntimeOptions(
  session: Session,
  params: StreamChatParams,
): Promise<void> {
  const client = session.client!;
  const desiredModeId = doubaoModeToAcpModeId(params.doubaoMode);
  if (session.modeId !== desiredModeId) {
    await client.request('session/set_mode', {
      sessionId: session.nativeId,
      modeId: desiredModeId,
    });
    session.modeId = desiredModeId;
  }
  const requestedModel = params.model?.trim();
  if (requestedModel) {
    const modelOpt = session.configOptions.find(opt => opt.category === 'model' || opt.id === 'model');
    if (modelOpt) {
      const targetValue = resolveConfigOptionValue(modelOpt, requestedModel);
      if (!targetValue) {
        const available = Array.isArray(modelOpt.options)
          ? modelOpt.options.map((item: any) => `${item.value}(${item.name})`).join(' / ')
          : '';
        throw new Error(`当前豆包账号不支持模型 ${requestedModel}${available ? `（可选：${available}）` : ''}，未提交输入。`);
      }
      if (modelOpt.currentValue !== targetValue) {
        const updated = await client.request<Record<string, any>>('session/set_config_option', {
          sessionId: session.nativeId,
          configId: modelOpt.id,
          value: targetValue,
        });
        if (Array.isArray(updated.configOptions)) session.configOptions = updated.configOptions;
        else modelOpt.currentValue = targetValue;
      }
      session.appliedModel = targetValue;
    }
  }
  const requestedEffort = params.doubaoReasoningEffort?.trim();
  if (requestedEffort) {
    const effortOpt = session.configOptions.find(opt => opt.category === 'thought_level' || opt.id === 'effort');
    if (!effortOpt) {
      throw new Error(`当前豆包 ACP 模型不支持设置思考强度 ${requestedEffort}，未提交输入。`);
    }
    const targetEffort = resolveConfigOptionValue(effortOpt, requestedEffort);
    if (!targetEffort) {
      const available = Array.isArray(effortOpt.options)
        ? effortOpt.options.map((item: any) => String(item.value)).join(' / ')
        : '';
      throw new Error(`当前豆包 ACP 模型不支持思考强度 ${requestedEffort}${available ? `（可选：${available}）` : ''}，未提交输入。`);
    }
    if (effortOpt.currentValue !== targetEffort) {
      const updated = await client.request<Record<string, any>>('session/set_config_option', {
        sessionId: session.nativeId,
        configId: effortOpt.id,
        value: targetEffort,
      });
      if (Array.isArray(updated.configOptions)) session.configOptions = updated.configOptions;
      else effortOpt.currentValue = targetEffort;
    }
    session.appliedEffort = targetEffort;
  }
}

function toolName(update: Record<string, any>): string {
  const byKind = ({
    execute: 'Shell',
    read: 'Read',
    edit: 'apply_patch',
    delete: 'apply_patch',
    search: 'Search',
    fetch: 'WebFetch',
  } as Record<string, string>)[update.kind];
  if (byKind) return byKind;
  if (typeof update.title === 'string' && update.title.trim()) return update.title.trim();
  return 'Doubao Tool';
}

function textLines(text: string): string[] {
  if (!text) return [];
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

function patchDiffLines(beforeText: string, afterText: string): string[] {
  if (beforeText === afterText) return [];
  const before = textLines(beforeText);
  const after = textLines(afterText);
  let prefix = 0;
  let suffix = 0;
  while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) prefix++;
  while (
    suffix < before.length - prefix
    && suffix < after.length - prefix
    && before[before.length - suffix - 1] === after[after.length - suffix - 1]
  ) suffix++;
  if (prefix === before.length && prefix === after.length) prefix = Math.max(0, prefix - 1);
  const start = Math.max(0, prefix - 3);
  const tail = Math.min(3, suffix);
  const removed = before.slice(prefix, before.length - suffix).map(line => `-${line}`);
  const added = after.slice(prefix, after.length - suffix).map(line => `+${line}`);
  return [
    `@@ -${start + 1},${before.length - suffix + tail - start} +${start + 1},${after.length - suffix + tail - start} @@`,
    ...before.slice(start, prefix).map(line => ` ${line}`),
    ...removed,
    ...added,
    ...before.slice(before.length - suffix, before.length - suffix + tail).map(line => ` ${line}`),
  ];
}

function completedPatchInput(update: Record<string, any>, kind: string | undefined, cwd: string): { patch: string; workdir: string } | undefined {
  const diffs = (Array.isArray(update.content) ? update.content : []).map(record).filter(block =>
    block.type === 'diff' && typeof block.path === 'string' && typeof block.newText === 'string'
    && (block.oldText === null || typeof block.oldText === 'string'));
  if (!diffs.length) return undefined;
  const lines = ['*** Begin Patch'];
  for (const diff of diffs) {
    const action = kind === 'delete' ? 'Delete' : diff.oldText === null ? 'Add' : 'Update';
    lines.push(`*** ${action} File: ${diff.path}`);
    if (action === 'Update') lines.push(...patchDiffLines(diff.oldText, diff.newText));
    else lines.push(...textLines(action === 'Delete' ? diff.oldText || '' : diff.newText).map(line => `${action === 'Delete' ? '-' : '+'}${line}`));
  }
  lines.push('*** End Patch');
  return { patch: lines.join('\n'), workdir: cwd };
}

function initialToolInput(update: Record<string, any>, cwd: string): unknown {
  const input = record(update.rawInput);
  if (['edit', 'delete'].includes(update.kind) && typeof input.path === 'string') {
    return { ...input, patch: `*** Begin Patch\n*** ${update.kind === 'delete' ? 'Delete' : 'Update'} File: ${input.path}\n*** End Patch`, workdir: cwd };
  }
  if (update.rawInput !== undefined) return update.rawInput;
  if (typeof update.title === 'string' && update.title.trim()) return { description: update.title.trim() };
  return {};
}

function toolOutput(update: Record<string, any>, name: string): string {
  const content = Array.isArray(update.content) ? update.content.map((item: unknown) => {
    const block = record(item);
    return block.type === 'content' ? record(block.content).text || '' : block.type === 'diff' ? block.newText || '' : '';
  }).filter(Boolean).join('\n') : '';
  const raw = record(update.rawOutput);
  if (name === 'Shell' && (typeof raw.stdout === 'string' || typeof raw.stderr === 'string' || Number.isInteger(raw.exitCode))) {
    const output = [raw.stdout, raw.stderr].filter(value => typeof value === 'string' && value.length > 0).join('\n') || content;
    return `${Number.isInteger(raw.exitCode) ? `Process exited with code ${raw.exitCode}\n` : ''}Output:\n${output}`;
  }
  if (content) return content;
  for (const key of ['output', 'content', 'markdown', 'text']) {
    if (typeof raw[key] === 'string') return raw[key];
  }
  if (typeof update.rawOutput === 'string') return update.rawOutput;
  return update.rawOutput === undefined ? '' : JSON.stringify(update.rawOutput, null, 2);
}

/** Direct ACP v1 provider for Doubao CLI (`doubao acp serve`). */
export class DoubaoAcpProvider implements LLMProvider {
  constructor(private pendingPerms?: PendingPermissions, private options: DoubaoAcpProviderOptions = {}) {}

  streamChat(params: StreamChatParams): ReadableStream<string> {
    if (shouldUseDoubaoAcpHost(this.options)) {
      return this.streamHostedChat(params);
    }
    let readerCanceled = false;
    let cancel = async () => {};
    const pendingPerms = this.pendingPerms;
    const options = this.options;
    return new ReadableStream<string>({
      async start(controller) {
        const emit = (type: string, data: unknown) => { if (!readerCanceled) controller.enqueue(sseEvent(type, data)); };
        if (turns.has(params.sessionId)) {
          emit('error', '豆包 ACP 上一轮尚未确认结束，请等待中断确认后再提交。');
          emit('done', '');
          controller.close();
          return;
        }
        let resolveDone!: () => void;
        const done = new Promise<void>(resolve => { resolveDone = resolve; });
        let session: Session | undefined;
        let promptPromise: Promise<Record<string, any>> | undefined;
        let cancellation: Promise<void> | undefined;
        let cancelFailure: Error | undefined;
        let interrupted = false;
        let acceptingUpdates = false;
        let unsubscribe = () => {};
        let accepted = false;
        let retryWake: (() => void) | undefined;
        const waitingPermissions = new Set<string>();
        const cancelPermissions = () => {
          for (const id of waitingPermissions) pendingPerms?.resolve(id, { behavior: 'deny', message: '豆包请求已中断。' });
        };
        const cancelPrompt = async () => {
          if (!session?.client || !promptPromise) return;
          if (cancellation) return cancellation;
          const client = session.client;
          const pending = promptPromise;
          cancellation = (async () => {
            client.notify('session/cancel', { sessionId: session!.nativeId });
            cancelPermissions();
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
              await Promise.race([pending, new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error('豆包 ACP 尚未确认中断，已关闭本连接防止重叠执行。')), options.cancelTimeoutMs ?? 15_000);
              })]);
            } catch (error) {
              cancelFailure = error instanceof Error ? error : new Error(String(error));
              await disposeSession(session!);
              forget(session!);
              throw error;
            } finally {
              if (timer) clearTimeout(timer);
            }
          })();
          return cancellation;
        };
        cancel = async () => { interrupted = true; retryWake?.(); await cancelPrompt(); };
        const turn: Turn = { cancel, done };
        turns.set(params.sessionId, turn);
        const onAbort = () => { void cancel().catch(() => {}); };
        params.abortController?.signal.addEventListener('abort', onAbort, { once: true });
        const markAccepted = () => {
          if (accepted) return;
          accepted = true;
          params.onInputAccepted?.();
          params.onRuntimeStatusChange?.('running');
          emit('status', { reasoning: '豆包 ACP 已接收消息，正在执行。' });
        };
        const waitPermission = async (message: AcpMessage) => {
          const payload = record(message.params);
          const id = `doubao-acp:${params.sessionId}:${randomUUID()}`;
          if (!pendingPerms) throw new Error('豆包 ACP 需要工具审批，但当前没有权限通道。');
          waitingPermissions.add(id);
          const pending = pendingPerms.waitFor(id);
          emit('permission_request', {
            permissionRequestId: id,
            toolName: record(payload.toolCall).title || 'Doubao Tool Permission',
            toolInput: { ...record(payload.toolCall), options: payload.options },
            suggestions: [],
          });
          params.onRuntimeStatusChange?.('waiting');
          try { return await pending; }
          finally { waitingPermissions.delete(id); params.onRuntimeStatusChange?.(interrupted ? 'interrupted' : 'running'); }
        };

        try {
          if (params.abortController?.signal.aborted) interrupted = true;
          if (interrupted) return;
          session = await prepareSession(params, options);
          await syncSessionRuntimeOptions(session, params);
          const client = session.client!;
          const displayedModel = displayedModelFromConfigOptions(session.configOptions);
          emit('status', {
            session_id: session.nativeId,
            cwd: session.cwd,
            ...(displayedModel ? { model: displayedModel } : {}),
          });

          const steerTracker = createDoubaoSteerTracker(emit);
          const sentTurnPrompts = new Set<string>([prepareTextAttachmentPrompt(params)]);
          const tools = new Map<string, { name: string; kind?: string; complete: boolean; input?: unknown }>();
          const handleRequest = async (message: AcpMessage) => {
            if (message.id === undefined) return;
            const payload = record(message.params);
            if (payload.sessionId && payload.sessionId !== session!.nativeId) {
              client.reject(message.id, -32602, 'Session does not belong to this connection');
              return;
            }
            if (!acceptingUpdates || interrupted) {
              client.respond(message.id, { outcome: { outcome: 'cancelled' } });
              return;
            }
            if (message.method === 'session/request_permission') {
              markAccepted();
              const choices = Array.isArray(payload.options) ? payload.options : [];
              if (session!.modeId === 'bypass_permissions') {
                const autoAllow = choices.find((choice: any) => choice.kind === 'allow_always')
                  || choices.find((choice: any) => choice.kind === 'allow_once')
                  || choices.find((choice: any) => String(choice.kind || '').startsWith('allow'));
                client.respond(
                  message.id,
                  autoAllow
                    ? { outcome: { outcome: 'selected', optionId: autoAllow.optionId } }
                    : { outcome: { outcome: 'cancelled' } },
                );
                return;
              }
              const resolution = await waitPermission(message);
              const preferredKind = resolution.behavior === 'allow' ? 'allow_once' : 'reject_once';
              const option = choices.find((choice: any) => choice.kind === preferredKind)
                || choices.find((choice: any) => String(choice.kind || '').startsWith(resolution.behavior === 'allow' ? 'allow' : 'reject'));
              client.respond(
                message.id,
                interrupted || !option
                  ? { outcome: { outcome: 'cancelled' } }
                  : { outcome: { outcome: 'selected', optionId: option.optionId } },
              );
            } else {
              client.reject(message.id, -32601, `Unsupported client method: ${message.method}`);
            }
          };

          unsubscribe = client.onMessage(message => {
            if (message.id !== undefined && message.method) {
              void handleRequest(message).catch(error => {
                if (client.connected) client.reject(message.id!, -32603, errorMessage(error));
                emit('status', { reasoning: errorMessage(error) });
              });
              return;
            }
            const payload = record(message.params);
            if (!acceptingUpdates || message.method !== 'session/update' || payload.sessionId !== session!.nativeId) return;
            const update = record(payload.update);
            if (update.sessionUpdate === 'codelark_cloud_wait') {
              emit('status', { reasoning: update.reason });
              return;
            }
            if (update.sessionUpdate === 'user_message_chunk') {
              const text = record(update.content).text;
              if (typeof text === 'string' && !sentTurnPrompts.has(text)) {
                emit('history_item', { type: 'markdown', role: 'user', content: formatUserPromptForDisplay(text) });
              }
              return;
            }
            if (steerTracker.handle(update)) return;
            if (update.sessionUpdate === 'current_mode_update') {
              const modeId = update.currentModeId;
              if (modeId === 'default' || modeId === 'plan' || modeId === 'bypass_permissions') {
                session!.modeId = modeId;
              }
              return;
            }
            if (update.sessionUpdate === 'config_option_update' && Array.isArray(update.configOptions)) {
              session!.configOptions = update.configOptions;
              return;
            }
            if (update.sessionUpdate === 'plan') {
              const tasks = planTasks(update.entries);
              emit('task_update', { tasks, todos: tasks });
              return;
            }
            if (!['agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update'].includes(update.sessionUpdate)) return;
            markAccepted();
            if (update.sessionUpdate === 'agent_message_chunk') {
              const content = record(update.content);
              if (content.type === 'text' && typeof content.text === 'string') {
                emit('text', content.text);
              }
            } else if (update.sessionUpdate === 'agent_thought_chunk') {
              emit('status', { reasoning: '豆包正在思考。' });
            } else if (typeof update.toolCallId === 'string') {
              let tool = tools.get(update.toolCallId);
              if (!tool) {
                tool = { name: toolName(update), kind: update.kind, complete: false, input: initialToolInput(update, session!.cwd) };
                tools.set(update.toolCallId, tool);
                emit('tool_use', { id: update.toolCallId, name: tool.name, input: initialToolInput(update, session!.cwd) });
              } else if (update.rawInput !== undefined || typeof update.title === 'string' && update.title.trim()) {
                const nextInput = initialToolInput(update, session!.cwd);
                tool.input = { ...record(tool.input), ...record(nextInput) };
                emit('tool_use_update', { id: update.toolCallId, name: tool.name, input: tool.input });
              }
              if (!tool.complete && ['completed', 'failed', 'cancelled'].includes(update.status)) {
                tool.complete = true;
                const exitCode = record(update.rawOutput).exitCode;
                const patch = completedPatchInput(update, tool.kind || update.kind, session!.cwd);
                const output = toolOutput(
                  patch ? { ...update, content: update.content.filter((block: any) => block?.type !== 'diff') } : update,
                  tool.name,
                );
                emit('tool_result', {
                  tool_use_id: update.toolCallId,
                  content: output,
                  ...(patch ? { name: 'apply_patch', input: patch } : {}),
                  is_error: update.status !== 'completed' || (tool.name === 'Shell' && Number.isInteger(exitCode) && exitCode !== 0),
                  show_output: !patch || Boolean(output),
                });
              }
            }
          });

          let prompt = prepareTextAttachmentPrompt(params);
          if (!params.doubaoSessionId && params.systemPrompt) prompt = `${params.systemPrompt}\n\n${prompt}`;
          sentTurnPrompts.add(prompt);
          let stopReason = 'cancelled';
          let retries = 0;
          while (!interrupted) {
            acceptingUpdates = true;
            cancellation = undefined;
            promptPromise = client.request<Record<string, any>>('session/prompt', {
              sessionId: session.nativeId,
              prompt: [{ type: 'text', text: prompt }],
            }, 0);
            if (params.abortController?.signal.aborted) onAbort();
            let result: Record<string, any> | undefined;
            let failure: string | undefined;
            try { result = await promptPromise; }
            catch (error) { failure = errorMessage(error); }
            acceptingUpdates = false;
            if (cancellation) await cancellation;
            promptPromise = undefined;
            if (interrupted) break;
            if (failure) {
              const retryKind = retryableError(failure);
              if (!retryKind || retries >= RETRY_LIMIT || !client.connected
                || [...tools.values()].some(tool => !tool.complete) || waitingPermissions.size) {
                steerTracker.flushUnstarted('因上一轮执行失败未能接续');
                throw new Error(failure);
              }
              retries++;
              const resourceExhausted = retryKind === 'resource_exhausted';
              const delayMs = Math.max(0, options.retryDelayMs ?? (resourceExhausted ? 30_000 : 1000)) * retries;
              const reason = resourceExhausted ? '豆包上游资源或额度受限' : '豆包连接临时中断';
              emit('status', { reasoning: `${reason}，${Math.ceil(delayMs / 1000)} 秒后自动续接（${retries}/${RETRY_LIMIT}）。` });
              await new Promise<void>(resolve => {
                const timer = setTimeout(resolve, delayMs);
                retryWake = () => { clearTimeout(timer); resolve(); };
              });
              retryWake = undefined;
              if (interrupted) break;
              const unsent = steerTracker.consumeUnsent();
              prompt = unsent
                ? `${RETRY_PROMPT}\n\n另外，上一轮结束前尚未进入上下文的用户追加指令如下，请一并执行：\n\n${unsent}`
                : RETRY_PROMPT;
              sentTurnPrompts.add(prompt);
              continue;
            }
            stopReason = typeof result?.stopReason === 'string' ? result.stopReason : 'unknown';
            const unsent = stopReason === 'end_turn' ? steerTracker.consumeUnsent() : undefined;
            if (unsent && !interrupted) {
              prompt = unsent;
              sentTurnPrompts.add(prompt);
              tools.clear();
              emit('status', { reasoning: '上一轮已结束，正在自动接续执行追加指令。' });
              continue;
            }
            break;
          }
          if (interrupted) {
            stopReason = 'cancelled';
            steerTracker.flushUnstarted('已取消');
          } else if (stopReason !== 'end_turn') {
            steerTracker.flushUnstarted('因上一轮未正常结束未能接续');
          }
          if (stopReason !== 'cancelled') markAccepted();
          if (!['end_turn', 'cancelled'].includes(stopReason)) emit('error', `豆包 ACP 本轮未正常完成：${stopReason}`);
          const finalModel = displayedModelFromConfigOptions(session.configOptions);
          emit('result', {
            session_id: session.nativeId,
            ...(finalModel ? { model: finalModel } : {}),
            outcome: stopReason === 'cancelled' ? 'aborted' : stopReason === 'end_turn' ? 'completed' : 'failed',
            stop_reason: stopReason,
          });
        } catch (error) {
          let failure = cancelFailure || error;
          if (session?.client && !session.client.connected) {
            try { await disposeSession(session); } catch (closeError) { failure = closeError; }
          }
          emit('error', errorMessage(failure));
        } finally {
          unsubscribe();
          cancelPermissions();
          params.abortController?.signal.removeEventListener('abort', onAbort);
          if (params.abortController?.signal.reason === BRIDGE_SHUTDOWN_REASON && session) {
            await disposeSession(session).catch(() => {});
            forget(session);
          }
          if (turns.get(params.sessionId) === turn) turns.delete(params.sessionId);
          resolveDone();
          emit('done', '');
          if (!readerCanceled) controller.close();
        }
      },
      async cancel() {
        readerCanceled = true;
        await cancel().catch(() => {});
      },
    });
  }

  private streamHostedChat(params: StreamChatParams): ReadableStream<string> {
    let readerCanceled = false;
    const pendingPerms = this.pendingPerms;
    const options = this.options;
    let activeHost: AcpHostClient | undefined;
    let activeTurnId: string | undefined = params.reattachAcpTurnId;

    return new ReadableStream<string>({
      async start(controller) {
        let visibleCloudUpdates = 0;
        const passiveRecovery = Boolean(params.reattachAcpTurnId);
        const emit = (type: string, data: unknown) => {
          if (['text', 'tool_use', 'tool_result', 'history_item'].includes(type)) visibleCloudUpdates++;
          if (passiveRecovery && visibleCloudUpdates === 0 && type === 'task_update') return;
          if (!readerCanceled) controller.enqueue(sseEvent(type, data));
        };
        const waitingPermissions = new Map<string, string>();
        const cancelLocalPermissions = () => {
          for (const permId of waitingPermissions.values()) {
            pendingPerms?.resolve(permId, { behavior: 'deny', message: '豆包请求已中断。' });
          }
          waitingPermissions.clear();
        };

        let accepted = false;
        const markAccepted = () => {
          if (accepted) return;
          accepted = true;
          params.onInputAccepted?.();
          params.onRuntimeStatusChange?.('running');
          emit('status', { reasoning: '豆包 ACP 已接收消息，正在执行。' });
        };

        try {
          if (params.abortController?.signal.aborted) {
            if (params.abortController.signal.reason === BRIDGE_SHUTDOWN_REASON) {
              emit('result', { detached: true });
            } else {
              emit('result', { outcome: 'aborted', stop_reason: 'cancelled' });
            }
            return;
          }

          const host = options.hostClient || (params.reattachAcpTurnId
            ? await tryConnectExistingAcpHost()
            : await getSharedAcpHostClient());
          if (!host) throw new AcpHostTransportError('待续接的豆包 ACP 后台暂时无法连接。');
          activeHost = host;
          const sessionKey = makeAcpSessionKey('doubao', params.sessionId);
          const cwd = path.resolve(params.workingDirectory || process.cwd());
          const requestedModel = params.model?.trim() || undefined;
          const requestedEffort = params.doubaoReasoningEffort?.trim() || undefined;
          const desiredModeId = doubaoModeToAcpModeId(params.doubaoMode);

          let currentTurn: AcpTurnSnapshot;
          let nativeSessionId: string | undefined = params.doubaoSessionId;
          let effectiveCwd = cwd;
          let currentModeId: DoubaoAcpModeId = desiredModeId;
          let configOptions: Array<Record<string, any>> = [];
          const sentTurnPrompts = new Set<string>([prepareTextAttachmentPrompt(params)]);
          const steerTracker = createDoubaoSteerTracker(emit);

          if (params.reattachAcpTurnId) {
            const fetched = await host.getTurn(params.reattachAcpTurnId);
            if (!fetched) {
              throw new Error(`找不到待续接的豆包 ACP 轮次：${params.reattachAcpTurnId}`);
            }
            currentTurn = fetched;
            if (fetched.meta.requestMessageId?.startsWith('steer:') && fetched.meta.userText) {
              sentTurnPrompts.add(fetched.meta.userText);
            }
            nativeSessionId = fetched.nativeSessionId || params.doubaoSessionId;
            effectiveCwd = fetched.meta.cwd || cwd;
            const sessionStatus = await host.getSessionStatus(sessionKey).catch(() => null);
            if (sessionStatus) {
              configOptions = sessionStatus.configOptions as Array<Record<string, any>>;
              const mode = record(sessionStatus.modes).currentModeId;
              if (mode === 'default' || mode === 'plan' || mode === 'bypass_permissions') currentModeId = mode;
            }
            const displayedModel = displayedModelFromConfigOptions(configOptions);
            emit('status', {
              ...(nativeSessionId ? { session_id: nativeSessionId } : {}),
              cwd: effectiveCwd,
              ...(displayedModel ? { model: displayedModel } : {}),
            });
          } else {
            const clearedModelOverride = Boolean(hostedDoubaoAppliedModel.get(params.sessionId) && !requestedModel);
            const clearedEffortOverride = Boolean(hostedDoubaoAppliedEffort.get(params.sessionId) && !requestedEffort);
            const ensured = await ensureDoubaoHostSessionWithRetry(host, buildDoubaoHostSessionEnsureParams({
              sessionId: params.sessionId,
              nativeSessionId: params.doubaoSessionId,
              cwd,
              model: requestedModel,
              reasoningEffort: requestedEffort,
              executable: options.executable,
              extraArgs: options.args,
              env: options.env,
              requestTimeoutMs: options.requestTimeoutMs,
              resetFingerprint: clearedModelOverride || clearedEffortOverride,
            }), options.retryDelayMs ?? 600, options.reclaimBrokenSharedProcesses ?? (options.hostClient ? async () => [] : reclaimBrokenDoubaoSharedProcesses));
            if (clearedModelOverride) hostedDoubaoAppliedModel.delete(params.sessionId);
            if (clearedEffortOverride) hostedDoubaoAppliedEffort.delete(params.sessionId);

            nativeSessionId = ensured.session.nativeSessionId;
            configOptions = ensured.session.configOptions as Array<Record<string, any>>;
            const initialMode = record(ensured.session.modes).currentModeId;
            if (initialMode === 'default' || initialMode === 'plan' || initialMode === 'bypass_permissions') {
              currentModeId = initialMode;
            }
            if (currentModeId !== desiredModeId) {
              const modeRes = await host.sessionRpc({
                sessionKey,
                method: 'session/set_mode',
                params: { sessionId: nativeSessionId, modeId: desiredModeId },
              });
              currentModeId = desiredModeId;
              configOptions = modeRes.session.configOptions as Array<Record<string, any>>;
            }
            if (requestedModel) {
              const modelOpt = configOptions.find(opt => opt.category === 'model' || opt.id === 'model');
              if (modelOpt) {
                const targetValue = resolveConfigOptionValue(modelOpt, requestedModel);
                if (!targetValue) {
                  const available = Array.isArray(modelOpt.options)
                    ? modelOpt.options.map((item: any) => `${item.value}(${item.name})`).join(' / ')
                    : '';
                  throw new Error(`当前豆包账号不支持模型 ${requestedModel}${available ? `（可选：${available}）` : ''}，未提交输入。`);
                }
                if (modelOpt.currentValue !== targetValue) {
                  const updated = await host.sessionRpc({
                    sessionKey,
                    method: 'session/set_config_option',
                    params: { sessionId: nativeSessionId, configId: modelOpt.id, value: targetValue },
                  });
                  configOptions = updated.session.configOptions as Array<Record<string, any>>;
                  const freshOpt = configOptions.find(opt => opt.id === modelOpt.id);
                  if (freshOpt && freshOpt.currentValue !== targetValue) freshOpt.currentValue = targetValue;
                }
                hostedDoubaoAppliedModel.set(params.sessionId, targetValue);
              }
            }
            if (requestedEffort) {
              const effortOpt = configOptions.find(opt => opt.category === 'thought_level' || opt.id === 'effort');
              if (!effortOpt) {
                throw new Error(`当前豆包模型不支持思考强度 ${requestedEffort}，未提交输入。`);
              }
              const targetValue = resolveConfigOptionValue(effortOpt, requestedEffort);
              if (!targetValue) {
                const available = Array.isArray(effortOpt.options)
                  ? effortOpt.options.map((item: any) => item.value).filter(Boolean).join(' / ')
                  : '';
                throw new Error(`当前豆包模型不支持思考强度 ${requestedEffort}${available ? `（可选：${available}）` : ''}，未提交输入。`);
              }
              if (effortOpt.currentValue !== targetValue) {
                const updated = await host.sessionRpc({
                  sessionKey,
                  method: 'session/set_config_option',
                  params: { sessionId: nativeSessionId, configId: effortOpt.id, value: targetValue },
                });
                configOptions = updated.session.configOptions as Array<Record<string, any>>;
                const freshOpt = configOptions.find(opt => opt.id === effortOpt.id);
                if (freshOpt && freshOpt.currentValue !== targetValue) freshOpt.currentValue = targetValue;
              }
              hostedDoubaoAppliedEffort.set(params.sessionId, targetValue);
            }

            const displayedModel = displayedModelFromConfigOptions(configOptions);
            emit('status', {
              session_id: nativeSessionId,
              cwd,
              ...(displayedModel ? { model: displayedModel } : {}),
            });

            let prompt = prepareTextAttachmentPrompt(params);
            if (!params.doubaoSessionId && params.systemPrompt) prompt = `${params.systemPrompt}\n\n${prompt}`;
            sentTurnPrompts.add(prompt);
            const started = await host.startTurn({
              sessionKey,
              prompt: [{ type: 'text', text: prompt }],
              meta: {
                runtime: 'doubao',
                bridgeSessionId: params.sessionId,
                channelType: params.acpTurnContext?.channelType,
                chatId: params.acpTurnContext?.chatId,
                requestMessageId: params.acpTurnContext?.requestMessageId,
                userText: params.acpTurnContext?.userText,
                model: requestedModel,
                cwd,
                doubaoMode: currentModeId,
              },
            });
            currentTurn = started.turn;
          }

          let retries = 0;

          for (;;) {
            activeTurnId = currentTurn.turnId;
            params.onHostedAcpTurn?.(currentTurn.turnId);
            const tools = new Map<string, { name: string; kind?: string; complete: boolean; input?: unknown }>();
            const priorDelivered = params.doubaoDeliveredCloudMessages && params.doubaoDeliveredCloudMessages.nativeSessionId === nativeSessionId
              ? params.doubaoDeliveredCloudMessages.messages : {};
            const delivered = new Map(Object.entries(priorDelivered));
            const streamedTexts = new Map<string, string>();
            const oldAnswers = new Set<string>();
            for (const item of params.conversationHistory || []) {
              if (item.role !== 'assistant') continue;
              try {
                const blocks = JSON.parse(item.content);
                if (!Array.isArray(blocks)) continue;
                for (const block of blocks) {
                  if (block.type === 'text' && typeof block.text === 'string') oldAnswers.add(block.text);
                  if (block.type === 'tool_result' && typeof block.tool_use_id === 'string' && !delivered.has(block.tool_use_id)) {
                    delivered.set(block.tool_use_id, { turnId: 'stored-history', terminal: true });
                  }
                }
              } catch { oldAnswers.add(item.content); }
            }
            const remember = (id: string, delivery: { turnId: string; text?: string; terminal?: boolean }) => {
              delivered.set(id, delivery);
              if (nativeSessionId) params.onDoubaoCloudMessageDelivered?.(nativeSessionId, id, delivery);
            };

            const waitPermission = async (req: AcpPendingServerRequest) => {
              const payload = record(req.params);
              const reqKey = `${typeof req.requestId}:${String(req.requestId)}`;
              const id = `doubao-acp:${params.sessionId}:${randomUUID()}`;
              if (!pendingPerms) throw new Error('豆包 ACP 需要工具审批，但当前没有权限通道。');
              waitingPermissions.set(reqKey, id);
              const pending = pendingPerms.waitFor(id);
              emit('permission_request', {
                permissionRequestId: id,
                toolName: record(payload.toolCall).title || 'Doubao Tool Permission',
                toolInput: { ...record(payload.toolCall), options: payload.options },
                suggestions: [],
              });
              params.onRuntimeStatusChange?.('waiting');
              try {
                return await pending;
              } finally {
                waitingPermissions.delete(reqKey);
                if (params.abortController?.signal.reason !== BRIDGE_SHUTDOWN_REASON) {
                  params.onRuntimeStatusChange?.(params.abortController?.signal.aborted ? 'interrupted' : 'running');
                }
              }
            };

            const outcome = await consumeHostedAcpTurn(host, currentTurn, {
              onReplayComplete: () => emit('history_replay_complete', {}),
              abortSignal: params.abortController?.signal,
              cancelTimeoutMs: options.cancelTimeoutMs,
              onSessionUpdate: (payload) => {
                const update = record(payload.update);
                const cloudId = typeof update.toolCallId === 'string' ? update.toolCallId : typeof update.messageId === 'string' ? update.messageId : undefined;
                const previous = cloudId ? delivered.get(cloudId) : undefined;
                if (!currentTurn.meta?.requestMessageId && update.sessionUpdate === 'agent_message_chunk' && cloudId && !previous && oldAnswers.has(record(update.content).text)) {
                  remember(cloudId, { turnId: 'stored-history', text: record(update.content).text });
                  return;
                }
                if (cloudId && previous?.turnId !== currentTurn.turnId && previous) {
                  if (typeof update.toolCallId === 'string' && previous.terminal) return;
                  if (typeof update.messageId === 'string' && typeof previous.text === 'string') {
                    const content = record(update.content), text = content.text;
                    if (typeof text === 'string' && (text === previous.text || previous.text.startsWith(text))) return;
                    if (typeof text === 'string' && text.startsWith(previous.text)) update.content = { ...content, text: text.slice(previous.text.length) };
                  }
                }
                if (cloudId && typeof update.messageId === 'string' && typeof record(update.content).text === 'string') {
                  const currentText = streamedTexts.get(cloudId) || '';
                  const prefix = previous?.turnId !== currentTurn.turnId ? previous?.text || '' : '';
                  const text = currentText + record(update.content).text;
                  streamedTexts.set(cloudId, text);
                  remember(cloudId, { turnId: currentTurn.turnId, text: prefix + text });
                }
                if (update.sessionUpdate === 'codelark_cloud_wait') {
                  emit('status', { reasoning: update.reason });
                  return;
                }
                if (update.sessionUpdate === 'user_message_chunk') {
                  const text = record(update.content).text;
                  if (typeof text === 'string' && !sentTurnPrompts.has(text)) {
                    emit('history_item', { type: 'markdown', role: 'user', content: formatUserPromptForDisplay(text) });
                  }
                  return;
                }
                if (steerTracker.handle(update)) return;
                if (update.sessionUpdate === 'current_mode_update') {
                  const modeId = update.currentModeId;
                  if (modeId === 'default' || modeId === 'plan' || modeId === 'bypass_permissions') {
                    currentModeId = modeId;
                  }
                  return;
                }
                if (update.sessionUpdate === 'config_option_update' && Array.isArray(update.configOptions)) {
                  configOptions = update.configOptions;
                  return;
                }
                if (update.sessionUpdate === 'plan') {
                  const tasks = planTasks(update.entries);
                  emit('task_update', { tasks, todos: tasks });
                  return;
                }
                if (!['agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update'].includes(update.sessionUpdate)) return;
                markAccepted();
                if (update.sessionUpdate === 'agent_message_chunk') {
                  const content = record(update.content);
                  if (content.type === 'text' && typeof content.text === 'string') {
                    emit('text', content.text);
                  }
                } else if (update.sessionUpdate === 'agent_thought_chunk') {
                  emit('status', { reasoning: '豆包正在思考。' });
                } else if (typeof update.toolCallId === 'string') {
                  let tool = tools.get(update.toolCallId);
                  if (!tool) {
                    tool = { name: toolName(update), kind: update.kind, complete: false, input: initialToolInput(update, effectiveCwd) };
                    tools.set(update.toolCallId, tool);
                    emit('tool_use', { id: update.toolCallId, name: tool.name, input: initialToolInput(update, effectiveCwd) });
                  } else if (update.rawInput !== undefined || typeof update.title === 'string' && update.title.trim()) {
                    const nextInput = initialToolInput(update, effectiveCwd);
                    tool.input = { ...record(tool.input), ...record(nextInput) };
                    emit('tool_use_update', { id: update.toolCallId, name: tool.name, input: tool.input });
                  }
                  if (!tool.complete && ['completed', 'failed', 'cancelled'].includes(update.status)) {
                    tool.complete = true;
                    const exitCode = record(update.rawOutput).exitCode;
                    const patch = completedPatchInput(update, tool.kind || update.kind, effectiveCwd);
                    const output = toolOutput(
                      patch ? { ...update, content: update.content.filter((block: any) => block?.type !== 'diff') } : update,
                      tool.name,
                    );
                    emit('tool_result', {
                      tool_use_id: update.toolCallId,
                      content: output,
                      ...(patch ? { name: 'apply_patch', input: patch } : {}),
                      is_error: update.status !== 'completed' || (tool.name === 'Shell' && Number.isInteger(exitCode) && exitCode !== 0),
                      show_output: !patch || Boolean(output),
                    });
                    remember(update.toolCallId, { turnId: currentTurn.turnId, terminal: true });
                  }
                }
              },
              onServerRequest: async (req) => {
                const payload = record(req.params);
                if (req.method === 'session/request_permission') {
                  markAccepted();
                  const choices = Array.isArray(payload.options) ? payload.options : [];
                  const liveTurn = await host.getTurn(currentTurn.turnId);
                  const permissionMode = liveTurn?.meta.doubaoMode || currentModeId;
                  if (permissionMode === 'bypass_permissions') {
                    const autoAllow = choices.find((choice: any) => choice.kind === 'allow_always')
                      || choices.find((choice: any) => choice.kind === 'allow_once')
                      || choices.find((choice: any) => String(choice.kind || '').startsWith('allow'));
                    await host.respondTurnRequest({
                      turnId: currentTurn.turnId,
                      requestId: req.requestId,
                      result: autoAllow
                        ? { outcome: { outcome: 'selected', optionId: autoAllow.optionId } }
                        : { outcome: { outcome: 'cancelled' } },
                    });
                    return;
                  }
                  const resolution = await waitPermission(req);
                  if (params.abortController?.signal.reason === BRIDGE_SHUTDOWN_REASON) return;
                  const preferredKind = resolution.behavior === 'allow' ? 'allow_once' : 'reject_once';
                  const option = choices.find((choice: any) => choice.kind === preferredKind)
                    || choices.find((choice: any) => String(choice.kind || '').startsWith(resolution.behavior === 'allow' ? 'allow' : 'reject'));
                  await host.respondTurnRequest({
                    turnId: currentTurn.turnId,
                    requestId: req.requestId,
                    result: params.abortController?.signal.aborted || !option
                      ? { outcome: { outcome: 'cancelled' } }
                      : { outcome: { outcome: 'selected', optionId: option.optionId } },
                  });
                } else {
                  await host.respondTurnRequest({
                    turnId: currentTurn.turnId,
                    requestId: req.requestId,
                    error: { code: -32601, message: `Unsupported client method: ${req.method}` },
                  });
                }
              },
              onServerRequestResolved: (requestId) => {
                const reqKey = `${typeof requestId}:${String(requestId)}`;
                const permId = waitingPermissions.get(reqKey);
                if (permId) {
                  waitingPermissions.delete(reqKey);
                  pendingPerms?.resolve(permId, { behavior: 'deny', message: '豆包请求已结束。' });
                }
              },
            });

            if (outcome.status === 'detached') {
              cancelLocalPermissions();
              emit('result', {
                ...(nativeSessionId ? { session_id: nativeSessionId } : {}),
                detached: true,
                hosted_turn_id: currentTurn.turnId,
              });
              return;
            }

            if (outcome.error && outcome.status !== 'aborted') {
              const retryKind = retryableError(outcome.error);
              const sessionStatus = await host.getSessionStatus(sessionKey).catch(() => null);
              if (
                retryKind
                && retries < RETRY_LIMIT
                && sessionStatus?.connected
                && ![...tools.values()].some(tool => !tool.complete)
                && waitingPermissions.size === 0
                && !params.abortController?.signal.aborted
              ) {
                retries += 1;
                await host.ackTurn(currentTurn.turnId).catch(() => {});
                const resourceExhausted = retryKind === 'resource_exhausted';
                const delayMs = Math.max(0, options.retryDelayMs ?? (resourceExhausted ? 30_000 : 1000)) * retries;
                const reason = resourceExhausted ? '豆包上游资源或额度受限' : '豆包连接临时中断';
                emit('status', { reasoning: `${reason}，${Math.ceil(delayMs / 1000)} 秒后自动续接（${retries}/${RETRY_LIMIT}）。` });
                await new Promise<void>((resolve) => {
                  const timer = setTimeout(resolve, delayMs);
                  const wake = () => { clearTimeout(timer); resolve(); };
                  params.abortController?.signal.addEventListener('abort', wake, { once: true });
                });
                if (params.abortController?.signal.aborted) {
                  steerTracker.flushUnstarted('已取消');
                  emit('result', { ...(nativeSessionId ? { session_id: nativeSessionId } : {}), outcome: 'aborted', stop_reason: 'cancelled' });
                  return;
                }
                const unsent = steerTracker.consumeUnsent();
                const retryPrompt = unsent
                  ? `${RETRY_PROMPT}\n\n另外，上一轮结束前尚未进入上下文的用户追加指令如下，请一并执行：\n\n${unsent}`
                  : RETRY_PROMPT;
                sentTurnPrompts.add(retryPrompt);
                const started = await host.startTurn({
                  sessionKey,
                  prompt: [{ type: 'text', text: retryPrompt }],
                  meta: unsent ? { ...(currentTurn.meta || {}), userText: unsent } : (currentTurn.meta || {}),
                });
                currentTurn = started.turn;
                continue;
              }
              steerTracker.flushUnstarted('因上一轮执行失败未能接续');
              emit('error', outcome.error);
              emit('result', {
                ...(outcome.nativeSessionId || nativeSessionId ? { session_id: outcome.nativeSessionId || nativeSessionId } : {}),
                outcome: 'failed',
                ...(outcome.stopReason ? { stop_reason: outcome.stopReason } : {}),
                hosted_turn_id: currentTurn.turnId,
              });
              return;
            }

            if (outcome.status === 'completed' && !params.abortController?.signal.aborted) {
              const unsent = steerTracker.consumeUnsent();
              if (unsent) {
                await host.ackTurn(currentTurn.turnId).catch(() => {});
                emit('status', { reasoning: '上一轮已结束，正在自动接续执行追加指令。' });
                sentTurnPrompts.add(unsent);
                const started = await host.startTurn({
                  sessionKey,
                  prompt: [{ type: 'text', text: unsent }],
                  meta: {
                    ...(currentTurn.meta || {}),
                    requestMessageId: currentTurn.meta?.requestMessageId || `steer:${params.sessionId}:${Date.now()}`,
                    userText: unsent,
                  },
                });
                currentTurn = started.turn;
                continue;
              }
            } else {
              steerTracker.flushUnstarted(outcome.status === 'aborted' || params.abortController?.signal.aborted ? '已取消' : '因上一轮未正常结束未能接续');
            }

            const emptyCloudReplay = Boolean(params.reattachAcpTurnId && !currentTurn.meta?.requestMessageId && visibleCloudUpdates === 0);
            if (outcome.status !== 'aborted' && !emptyCloudReplay) markAccepted();
            const finalModel = displayedModelFromConfigOptions(configOptions);
            emit('result', {
              ...(outcome.nativeSessionId || nativeSessionId ? { session_id: outcome.nativeSessionId || nativeSessionId } : {}),
              ...(finalModel ? { model: finalModel } : {}),
              outcome: outcome.status,
              stop_reason: outcome.stopReason || (outcome.status === 'aborted' ? 'cancelled' : 'end_turn'),
              hosted_turn_id: currentTurn.turnId,
              ...(emptyCloudReplay ? { suppress_empty_cloud_replay: true } : {}),
            });
            return;
          }
        } catch (error) {
          if (activeTurnId && error instanceof AcpHostTransportError) {
            emit('result', { detached: true, hosted_turn_id: activeTurnId });
            return;
          }
          emit('error', errorMessage(error));
          emit('result', {
            ...(params.doubaoSessionId ? { session_id: params.doubaoSessionId } : {}),
            outcome: 'failed',
            ...(activeTurnId ? { hosted_turn_id: activeTurnId } : {}),
          });
        } finally {
          cancelLocalPermissions();
          emit('done', '');
          if (!readerCanceled) controller.close();
        }
      },
      async cancel() {
        readerCanceled = true;
        if (activeHost && activeTurnId && params.abortController?.signal.reason !== BRIDGE_SHUTDOWN_REASON) {
          await activeHost.cancelTurn({ turnId: activeTurnId, cancelTimeoutMs: options.cancelTimeoutMs }).catch(() => {});
        }
      },
    });
  }
}
