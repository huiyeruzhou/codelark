import { randomUUID } from 'node:crypto';
import type { TaskProgressInfo } from '../../domain/progress.js';
import type { LLMProvider, StreamChatParams } from '../contracts.js';
import { BRIDGE_SHUTDOWN_REASON } from '../contracts.js';
import type { PendingPermissions } from '../permission-gateway.js';
import { sseEvent } from '../sse.js';
import { AcpClient, type AcpConnection, type AcpMessage } from './client.js';
import {
  AcpHostTransportError,
  getSharedAcpHostClient,
  peekSharedAcpHostClient,
  tryConnectExistingAcpHost,
  type AcpHostClient,
} from './host-client.js';
import {
  hasAcpSessionCapability,
  makeAcpSessionKey,
  type AcpApprovalPolicy,
  type AcpPendingServerRequest,
  type AcpSessionEnsureParams,
  type AcpTurnSnapshot,
} from './host-protocol.js';
import { consumeHostedAcpTurn } from './hosted-session.js';
import { redactAcpDiagnostic } from './registry.js';
import {
  displayedModelFromAcpConfigOptions,
  type AcpEmitFn,
  type AcpPluginProviderContext,
  type AcpRuntimePlugin,
} from './plugin.js';
import {
  buildAcpCompletedPatchInput,
  buildAcpInitialToolInput,
  buildAcpToolDetail,
  extractAcpToolOutput,
  mapAcpToolName,
} from './tool-mapper.js';

function record(value: unknown): Record<string, any> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, any>)
    : {};
}

function mapPlanStatus(status: unknown): TaskProgressInfo['status'] {
  const s = typeof status === 'string' ? status.toLowerCase() : '';
  if (s === 'completed') return 'completed';
  if (s === 'in_progress') return 'in_progress';
  return 'pending';
}

interface DirectSession {
  nativeId?: string;
  cwd: string;
  fingerprintKey: string;
  configOptions: Array<Record<string, unknown>>;
  modes?: Record<string, unknown>;
  client?: AcpConnection;
  disposalError?: Error;
  ready: Promise<void>;
}

interface DirectTurn {
  cancel(): Promise<void>;
  setApprovalPolicy(policy: AcpApprovalPolicy): void;
  done: Promise<void>;
}

// Ownership survives registry edits; plugins and permission gateways are per caller.
export class AcpDirectSessionPool {
  readonly sessions = new Map<string, DirectSession>();
  readonly turns = new Map<string, DirectTurn>();
}

export interface AcpUnifiedProviderOptions extends AcpPluginProviderContext {
  useHost?: boolean;
}

/**
 * Unified ACP v1 execution provider parameterized by an `AcpRuntimePlugin`.
 * Supports both persistent `acp-host` execution (with hot-update detach &
 * `reattachAcpTurnId`) and direct child-process execution (for tests or
 * when `CODELARK_ACP_HOST_DISABLE=1`).
 */
export class AcpUnifiedProvider implements LLMProvider {
  constructor(
    private readonly plugin: AcpRuntimePlugin,
    private readonly pendingPerms?: PendingPermissions,
    private readonly options: AcpUnifiedProviderOptions = {},
    readonly direct = new AcpDirectSessionPool(),
  ) {}

  private shouldUseHost(): boolean {
    if (this.options.hostClient) return true;
    if (this.options.useHost === false || this.options.clientFactory) return false;
    if (this.options.useHost === true) return true;
    return process.env.CODELARK_ACP_HOST_DISABLE !== '1';
  }

  private sessionKey(bridgeSessionId: string): string {
    return makeAcpSessionKey(this.plugin.sessionRuntimeKey, bridgeSessionId);
  }

  async syncApprovalPolicy(sessionId: string, policy: AcpApprovalPolicy): Promise<'active' | 'idle'> {
    const directTurn = this.direct.turns.get(sessionId);
    if (directTurn) {
      directTurn.setApprovalPolicy(policy);
      return 'active';
    }
    if (!this.shouldUseHost()) return 'idle';
    const host = this.options.hostClient
      || peekSharedAcpHostClient()
      || (process.env.CODELARK_ACP_HOST_DISABLE !== '1' ? await tryConnectExistingAcpHost() : null);
    if (!host) return 'idle';
    const state = await host.getSessionStatus(this.sessionKey(sessionId)).catch(() => null);
    if (!state?.activeTurnId) return 'idle';
    await host.updateTurnMeta(state.activeTurnId, { metaPatch: { approvalPolicy: policy } });
    if (policy === 'auto_allow') {
      const turn = await host.getTurn(state.activeTurnId);
      for (const req of turn?.pendingRequests || []) {
        if (req.method !== 'session/request_permission') continue;
        const choices = Array.isArray(req.params.options) ? req.params.options : [];
        const allow = choices.find((c: any) => c.kind === 'allow_always')
          || choices.find((c: any) => c.kind === 'allow_once')
          || choices.find((c: any) => String(c.kind || '').startsWith('allow'));
        if (allow) {
          await host.respondTurnRequest({
            turnId: state.activeTurnId,
            requestId: req.requestId,
            result: { outcome: { outcome: 'selected', optionId: (allow as any).optionId } },
          });
        }
      }
    }
    return 'active';
  }

  async syncMode(sessionId: string, modeId: string, approvalPolicy: AcpApprovalPolicy): Promise<'active' | 'idle'> {
    if (this.direct.turns.has(sessionId)) return this.syncApprovalPolicy(sessionId, approvalPolicy);
    if (!this.shouldUseHost()) return 'idle';
    const host = this.options.hostClient
      || peekSharedAcpHostClient()
      || (process.env.CODELARK_ACP_HOST_DISABLE !== '1' ? await tryConnectExistingAcpHost() : null);
    if (!host) return 'idle';
    const key = this.sessionKey(sessionId);
    const state = await host.getSessionStatus(key).catch(() => null);
    if (!state?.nativeSessionId) return 'idle';
    if (state.activeTurnId) {
      await this.syncApprovalPolicy(sessionId, approvalPolicy);
      return 'active';
    }
    await host.sessionRpc({
      sessionKey: key,
      method: 'session/set_mode',
      params: { sessionId: state.nativeSessionId, modeId },
      timeoutMs: 15_000,
    });
    return 'idle';
  }

  async interruptSession(sessionId: string): Promise<boolean> {
    const turn = this.direct.turns.get(sessionId);
    if (turn) {
      try { await turn.cancel(); }
      finally { await turn.done; }
      return true;
    }
    if (!this.shouldUseHost()) return false;
    const host = this.options.hostClient
      || peekSharedAcpHostClient()
      || (process.env.CODELARK_ACP_HOST_DISABLE !== '1' ? await tryConnectExistingAcpHost() : null);
    if (!host) return false;
    const res = await host.cancelTurn({ sessionKey: this.sessionKey(sessionId) });
    return res.cancelled;
  }

  async closeSession(sessionId: string): Promise<void> {
    const turn = this.direct.turns.get(sessionId);
    if (turn) {
      await turn.cancel().catch(() => {});
      await turn.done.catch(() => {});
    }
    const session = this.direct.sessions.get(sessionId);
    if (session) {
      await session.ready.catch(() => {});
      await Promise.resolve(session.client?.close()).catch(() => {});
      this.direct.sessions.delete(sessionId);
    }
    if (!this.shouldUseHost()) return;
    const host = this.options.hostClient
      || peekSharedAcpHostClient()
      || (process.env.CODELARK_ACP_HOST_DISABLE !== '1' ? await tryConnectExistingAcpHost() : null);
    if (host) {
      await host.closeSession(this.sessionKey(sessionId)).catch(() => {});
    }
  }

  async closeAllSessions(): Promise<void> {
    const ids = new Set<string>([
      ...this.direct.turns.keys(),
      ...this.direct.sessions.keys(),
    ]);
    const host = this.options.hostClient || peekSharedAcpHostClient();
    if (this.shouldUseHost() && host?.connected) {
      const prefix = this.sessionKey('');
      for (const cached of await host.listSessions().catch(() => [])) {
        if (cached.sessionKey.startsWith(prefix)) {
          ids.add(cached.sessionKey.slice(prefix.length));
        }
      }
    }
    await Promise.all([...ids].map((id) => this.closeSession(id)));
  }

  async detachHostSessions(): Promise<void> {
    await Promise.all([...this.direct.sessions.keys()].map(async (sessionId) => {
      const session = this.direct.sessions.get(sessionId);
      if (!session) return;
      await session.ready.catch(() => {});
      await Promise.resolve(session.client?.close()).catch(() => {});
      this.direct.sessions.delete(sessionId);
    }));
  }

  getSessionActivity(sessionId: string): 'idle' | 'active' | 'unknown' {
    const host = this.shouldUseHost() ? this.options.hostClient || peekSharedAcpHostClient() : undefined;
    const hosted = host?.getCachedSession(this.sessionKey(sessionId));
    if (hosted) {
      if (hosted.disposalError || hosted.state === 'failed') return 'unknown';
      if (hosted.state === 'running' || hosted.state === 'waiting_permission' || hosted.state === 'cancelling') return 'active';
      return 'idle';
    }
    const session = this.direct.sessions.get(sessionId);
    if (session?.disposalError) return 'unknown';
    if (!this.direct.turns.has(sessionId)) return 'idle';
    return session?.client?.connected ? 'active' : 'unknown';
  }

  async steer(sessionId: string, text: string, _messageId: string): Promise<boolean> {
    if (this.plugin.steerMode !== 'concurrent_prompt') return false;
    const direct = this.direct.sessions.get(sessionId);
    if (direct?.client?.connected && direct.nativeId && this.direct.turns.has(sessionId)) {
      await direct.client.request('session/prompt', {
        sessionId: direct.nativeId,
        prompt: [{ type: 'text', text }],
      }, 0);
      return true;
    }
    if (!this.shouldUseHost()) return false;
    const host = this.options.hostClient
      || peekSharedAcpHostClient()
      || (process.env.CODELARK_ACP_HOST_DISABLE !== '1' ? await tryConnectExistingAcpHost() : null);
    if (!host) return false;
    const key = this.sessionKey(sessionId);
    const state = await host.getSessionStatus(key).catch(() => null);
    if (!state?.nativeSessionId || !['running', 'waiting_permission'].includes(state.state)) {
      return false;
    }
    // Note: Only concurrent_prompt-capable servers (like agy acp) support overlapping session/prompt.
    void host.sessionRpc({
      sessionKey: key,
      method: 'session/prompt',
      params: { sessionId: state.nativeSessionId, prompt: [{ type: 'text', text }] },
      timeoutMs: 0,
    }).catch(() => {});
    return true;
  }

  streamChat(params: StreamChatParams): ReadableStream<string> {
    if (this.shouldUseHost()) {
      return this.streamHostedChat(params);
    }
    return this.streamDirectChat(params);
  }

  private formatPluginError(error: unknown): string {
    const message = this.plugin.formatError
      ? this.plugin.formatError(error)
      : (error instanceof Error ? error.message : String(error));
    return redactAcpDiagnostic(message, this.options.env);
  }

  private emitSessionUpdate(
    updateParams: Record<string, unknown>,
    cwd: string,
    tools: Map<string, { name: string; kind?: string; complete: boolean }>,
    emit: AcpEmitFn,
  ): void {
    const payload = record(updateParams);
    const update = record(payload.update);
    const kind = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : '';
    if (!kind) return;

    if (this.plugin.handleSessionUpdate?.(update, emit)) {
      return;
    }

    if (kind === 'agent_message_chunk') {
      const content = record(update.content);
      if (content.type === 'text' && typeof content.text === 'string' && content.text) {
        emit('text', content.text);
      }
      return;
    }

    if (kind === 'agent_thought_chunk') {
      const content = record(update.content);
      const text = content.type === 'text' && typeof content.text === 'string' ? content.text.trim() : '';
      if (text) {
        emit('status', { reasoning: `${this.plugin.displayName} 正在思考…` });
      }
      return;
    }

    if (kind === 'plan') {
      const entries = Array.isArray(update.entries) ? update.entries : [];
      const tasks: TaskProgressInfo[] = entries
        .map(record)
        .filter((entry) => typeof entry.content === 'string' && entry.content.trim())
        .map((entry, index) => ({
          id: `plan:${index}`,
          text: String(entry.content).trim(),
          status: mapPlanStatus(entry.status),
        }));
      emit('task_update', { tasks });
      return;
    }

    if (kind === 'tool_call') {
      const id = typeof update.toolCallId === 'string' ? update.toolCallId : '';
      if (!id) return;
      const name = mapAcpToolName(update, `${this.plugin.displayName} Tool`);
      tools.set(id, { name, kind: typeof update.kind === 'string' ? update.kind : undefined, complete: false });
      const input = buildAcpInitialToolInput(update, cwd);
      const detail = buildAcpToolDetail(update, name, cwd);
      emit('tool_use', { id, name, input, ...(detail ? { detail } : {}) });
      return;
    }

    if (kind === 'tool_call_update') {
      const id = typeof update.toolCallId === 'string' ? update.toolCallId : '';
      if (!id) return;
      const prev = tools.get(id);
      const effectiveKind = typeof update.kind === 'string' ? update.kind : prev?.kind;
      const name = prev?.name || mapAcpToolName({ ...update, kind: effectiveKind }, `${this.plugin.displayName} Tool`);
      if (!prev) {
        tools.set(id, { name, kind: effectiveKind, complete: false });
        emit('tool_use', { id, name, input: buildAcpInitialToolInput(update, cwd) });
      }
      const status = typeof update.status === 'string' ? update.status : '';
      if (status === 'completed' || status === 'failed') {
        const entry = tools.get(id)!;
        entry.complete = true;
        const patchInput = buildAcpCompletedPatchInput({ ...update, kind: effectiveKind }, effectiveKind, cwd);
        if (patchInput) {
          emit('tool_use', {
            id,
            name: 'apply_patch',
            input: patchInput,
            detail: buildAcpToolDetail({ ...update, kind: effectiveKind }, 'apply_patch', cwd),
          });
        }
        const output = extractAcpToolOutput(update, name);
        const detail = buildAcpToolDetail({ ...update, kind: effectiveKind }, name, cwd, output);
        emit('tool_result', {
          tool_use_id: id,
          tool_name: name,
          output,
          is_error: status === 'failed',
          ...(detail ? { detail } : {}),
        });
      }
    }
  }

  private streamHostedChat(params: StreamChatParams): ReadableStream<string> {
    let readerCanceled = false;
    const plugin = this.plugin;
    const pendingPerms = this.pendingPerms;
    const options = this.options;
    const sessionKey = this.sessionKey(params.sessionId);
    const formatError = (err: unknown) => this.formatPluginError(err);
    const emitUpdate = (
      updateParams: Record<string, unknown>,
      cwd: string,
      tools: Map<string, { name: string; kind?: string; complete: boolean }>,
      emit: AcpEmitFn,
    ) => this.emitSessionUpdate(updateParams, cwd, tools, emit);
    let activeHost: AcpHostClient | undefined;
    let activeTurnId: string | undefined = params.reattachAcpTurnId;

    return new ReadableStream<string>({
      async start(controller) {
        const emit: AcpEmitFn = (type, data) => {
          if (!readerCanceled) controller.enqueue(sseEvent(type, data));
        };
        const waitingPermissions = new Map<string, string>();
        let observing = true;
        const canRespond = () => observing && !readerCanceled && !params.abortController?.signal.aborted;
        const cancelLocalPermissions = () => {
          for (const permId of waitingPermissions.values()) {
            pendingPerms?.resolve(permId, { behavior: 'deny', message: `${plugin.displayName} 请求已中断。` });
          }
          waitingPermissions.clear();
        };

        let accepted = false;
        let nativeSessionId: string | undefined = plugin.resolveNativeSessionId(params);
        const markAccepted = () => {
          if (accepted) return;
          accepted = true;
          params.onInputAccepted?.();
          params.onRuntimeStatusChange?.('running');
          emit('status', { reasoning: `${plugin.displayName} 已接收消息，正在执行。` });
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
          if (!host) {
            throw new AcpHostTransportError(`待续接的 ${plugin.displayName} 后台暂时无法连接。`);
          }
          activeHost = host;

          const launchSpec = plugin.buildLaunchSpec(params, options);
          let currentTurn: AcpTurnSnapshot;
          let effectiveCwd = launchSpec.cwd;
          let configOptions: Array<Record<string, unknown>> = [];
          let displayedModel: string | undefined;

          if (params.reattachAcpTurnId) {
            const fetched = await host.getTurn(params.reattachAcpTurnId);
            if (!fetched) {
              throw new Error(`找不到待续接的 ${plugin.displayName} 轮次：${params.reattachAcpTurnId}`);
            }
            if (fetched.sessionKey !== sessionKey) {
              throw new Error(`待续接的 ${plugin.displayName} 轮次与当前会话不匹配。`);
            }
            currentTurn = fetched;
            nativeSessionId = fetched.nativeSessionId || nativeSessionId;
            effectiveCwd = fetched.meta.cwd || launchSpec.cwd;
            const sessionStatus = await host.getSessionStatus(sessionKey).catch(() => null);
            if (sessionStatus) {
              configOptions = sessionStatus.configOptions;
              displayedModel = displayedModelFromAcpConfigOptions(configOptions);
            }
            emit('status', {
              ...(nativeSessionId ? { session_id: nativeSessionId } : {}),
              cwd: effectiveCwd,
              ...(displayedModel ? { model: displayedModel } : {}),
            });
          } else {
            const ensureParams: AcpSessionEnsureParams = {
              sessionKey,
              runtime: plugin.sessionRuntimeKey,
              ...(launchSpec.hostProfile ? { hostProfile: launchSpec.hostProfile } : {}),
              bridgeSessionId: params.sessionId,
              executable: launchSpec.executable,
              args: launchSpec.args,
              cwd: launchSpec.cwd,
              ...(launchSpec.env ? { env: launchSpec.env } : {}),
              ...(launchSpec.stdinPipe !== undefined ? { stdinPipe: launchSpec.stdinPipe } : {}),
              ...(launchSpec.requestTimeoutMs !== undefined ? { requestTimeoutMs: launchSpec.requestTimeoutMs } : {}),
              label: launchSpec.label,
              fingerprint: JSON.stringify(launchSpec.fingerprint),
              initializeParams: launchSpec.initializeParams,
              ...(launchSpec.authenticateParams ? { authenticateParams: launchSpec.authenticateParams } : {}),
              ...(nativeSessionId ? { nativeSessionId } : {}),
              requireLoadCapability: launchSpec.requireLoadCapability,
              loadUnsupportedMessage: launchSpec.loadUnsupportedMessage,
              duplicateNativeMessage: launchSpec.duplicateNativeMessage,
              missingNativeIdMessage: launchSpec.missingNativeIdMessage,
            };

            const ensured = await host.ensureSession(ensureParams);
            nativeSessionId = ensured.session.nativeSessionId;
            configOptions = ensured.session.configOptions;
            let modes = ensured.session.modes;
            plugin.onSessionEnsured?.(ensured, params, emit);

            let approvalPolicy = plugin.resolveApprovalPolicy(params);
            if (plugin.syncSessionOptions && nativeSessionId) {
              const synced = await plugin.syncSessionOptions(
                {
                  request: async <T = Record<string, unknown>>(method: string, reqParams: Record<string, unknown>, timeoutMs = 15_000) => {
                    const res = await host.sessionRpc({ sessionKey, method, params: reqParams, timeoutMs });
                    configOptions = res.session.configOptions;
                    modes = res.session.modes;
                    return res.result as T;
                  },
                },
                { nativeSessionId, configOptions, modes },
                params,
                options,
              );
              approvalPolicy = synced.approvalPolicy;
              if (synced.configOptions) configOptions = synced.configOptions;
              displayedModel = synced.appliedModel;
            } else {
              displayedModel = displayedModelFromAcpConfigOptions(configOptions);
            }

            emit('status', {
              ...(nativeSessionId ? { session_id: nativeSessionId } : {}),
              cwd: effectiveCwd,
              ...(displayedModel ? { model: displayedModel } : {}),
            });

            if (readerCanceled || params.abortController?.signal.aborted) {
              emit('result', { outcome: 'aborted', stop_reason: 'cancelled' });
              return;
            }
            const promptText = plugin.resolvePromptText(params);
            const started = await host.startTurn({
              sessionKey,
              prompt: [{ type: 'text', text: promptText }],
              meta: {
                runtime: plugin.sessionRuntimeKey,
                bridgeSessionId: params.sessionId,
                ...(launchSpec.hostProfile ? { hostProfile: launchSpec.hostProfile } : {}),
                ...(params.acpAgentId ? { acpAgentId: params.acpAgentId } : {}),
                ...(params.acpTurnContext?.channelType ? { channelType: params.acpTurnContext.channelType } : {}),
                ...(params.acpTurnContext?.chatId ? { chatId: params.acpTurnContext.chatId } : {}),
                ...(params.acpTurnContext?.requestMessageId ? { requestMessageId: params.acpTurnContext.requestMessageId } : {}),
                userText: params.acpTurnContext?.userText ?? params.prompt,
                ...(displayedModel ? { model: displayedModel } : {}),
                cwd: effectiveCwd,
                approvalPolicy,
                ...(plugin.buildTurnMetaExtra ? plugin.buildTurnMetaExtra(params) : {}),
              },
            });
            currentTurn = started.turn;
          }

          activeTurnId = currentTurn.turnId;
          params.onHostedAcpTurn?.(activeTurnId);
          if (readerCanceled) {
            if (params.abortController?.signal.reason !== BRIDGE_SHUTDOWN_REASON) {
              await host.cancelTurn({ turnId: activeTurnId, cancelTimeoutMs: options.cancelTimeoutMs });
            }
            return;
          }
          markAccepted();

          const tools = new Map<string, { name: string; kind?: string; complete: boolean }>();

          const handleServerRequest = async (req: AcpPendingServerRequest): Promise<void> => {
            const payload = record(req.params);
            const rKey = `${typeof req.requestId}:${String(req.requestId)}`;
            const waitPermission = async (toolName: string, toolInput: unknown) => {
              const permId = `${plugin.id}:${params.sessionId}:${randomUUID()}`;
              if (!pendingPerms) {
                throw new Error(`${plugin.displayName} 需要交互确认，但当前没有可用权限通道。`);
              }
              waitingPermissions.set(rKey, permId);
              const pending = pendingPerms.waitFor(permId);
              emit('permission_request', {
                permissionRequestId: permId,
                toolName,
                toolInput,
                suggestions: [],
              });
              params.onRuntimeStatusChange?.('waiting');
              try {
                return await pending;
              } finally {
                waitingPermissions.delete(rKey);
                if (canRespond()) params.onRuntimeStatusChange?.('running');
              }
            };

            if (plugin.handleServerRequest) {
              const handled = await plugin.handleServerRequest(req, {
                respond: (result) => {
                  if (!canRespond()) return;
                  void host.respondTurnRequest({ turnId: currentTurn.turnId, requestId: req.requestId, result }).catch(() => {});
                },
                reject: (code, message) => {
                  if (!canRespond()) return;
                  void host.respondTurnRequest({ turnId: currentTurn.turnId, requestId: req.requestId, error: { code, message } }).catch(() => {});
                },
                waitPermission,
                markAccepted,
                emit,
              });
              if (handled) return;
            }

            if (req.method === 'session/request_permission') {
              const choices = Array.isArray(payload.options) ? payload.options : [];
              // The host applies the live policy before publishing a request. A
              // start-of-turn snapshot may still say yolo after `/yolo off`.
              if (!pendingPerms) {
                await host.respondTurnRequest({
                  turnId: currentTurn.turnId,
                  requestId: req.requestId,
                  result: { outcome: { outcome: 'cancelled' } },
                });
                return;
              }
              const resolution = await waitPermission(
                record(payload.toolCall).title || `${plugin.displayName} Tool Permission`,
                { ...record(payload.toolCall), options: payload.options },
              );
              if (!canRespond()) return;
              const preferredKind = resolution.behavior === 'allow' ? 'allow_once' : 'reject_once';
              const option = choices.find((c: any) => c.kind === preferredKind)
                || choices.find((c: any) => String(c.kind || '').startsWith(resolution.behavior === 'allow' ? 'allow' : 'reject'));
              await host.respondTurnRequest({
                turnId: currentTurn.turnId,
                requestId: req.requestId,
                result: option ? { outcome: { outcome: 'selected', optionId: option.optionId } } : { outcome: { outcome: 'cancelled' } },
              });
              return;
            }

            // Fallback: safely reject unsupported server requests so the ACP child process never stalls forever.
            await host.respondTurnRequest({
              turnId: currentTurn.turnId,
              requestId: req.requestId,
              error: { code: -32601, message: `Unsupported ACP server request: ${req.method}` },
            });
          };

          const turnResult = await consumeHostedAcpTurn(host, currentTurn, {
            abortSignal: params.abortController?.signal,
            cancelTimeoutMs: options.cancelTimeoutMs ?? 15_000,
            onSessionUpdate: (updateParams) => {
              const update = record(record(updateParams).update);
              if (update.sessionUpdate === 'config_option_update' && Array.isArray(update.configOptions)) {
                configOptions = update.configOptions as Array<Record<string, unknown>>;
                const nextModel = displayedModelFromAcpConfigOptions(configOptions);
                if (nextModel) displayedModel = nextModel;
              }
              emitUpdate(updateParams, effectiveCwd, tools, emit);
            },
            onServerRequest: handleServerRequest,
            onServerRequestResolved: (requestId) => {
              const rKey = `${typeof requestId}:${String(requestId)}`;
              const permId = waitingPermissions.get(rKey);
              if (permId) {
                waitingPermissions.delete(rKey);
                pendingPerms?.resolve(permId, { behavior: 'deny', message: '请求已由服务端结束。' });
              }
            },
            onReplayComplete: () => {
              if (params.reattachAcpTurnId) emit('history_replay_complete', {});
            },
          });

          if (turnResult.nativeSessionId) nativeSessionId = turnResult.nativeSessionId;
          if (turnResult.status === 'detached') {
            emit('result', {
              detached: true,
              hosted_turn_id: currentTurn.turnId,
              ...(nativeSessionId ? { session_id: nativeSessionId } : {}),
            });
            return;
          }

          if (turnResult.status === 'failed') {
            emit('error', formatError(turnResult.error || `${plugin.displayName} 本轮未正常完成。`));
          }

          emit('result', {
            hosted_turn_id: currentTurn.turnId,
            ...(nativeSessionId ? { session_id: nativeSessionId } : {}),
            ...(displayedModel ? { model: displayedModel } : {}),
            outcome: turnResult.status,
            ...(turnResult.stopReason ? { stop_reason: turnResult.stopReason } : {}),
          });
          // The bridge runner owns the ack after final card delivery. Standalone
          // consumers with no checkpoint callback still need to release the turn.
          if (!params.onHostedAcpTurn) await host.ackTurn(currentTurn.turnId).catch(() => {});
        } catch (error) {
          if (activeTurnId && error instanceof AcpHostTransportError) {
            emit('result', {
              detached: true,
              ...(activeTurnId ? { hosted_turn_id: activeTurnId } : {}),
              ...(nativeSessionId ? { session_id: nativeSessionId } : {}),
            });
          } else {
            emit('error', formatError(error));
            emit('result', {
              ...(nativeSessionId ? { session_id: nativeSessionId } : {}),
              outcome: 'failed',
            });
          }
        } finally {
          observing = false;
          cancelLocalPermissions();
          if (params.abortController?.signal.reason !== BRIDGE_SHUTDOWN_REASON) {
            emit('status', { clear_pending_questions: true });
          }
          emit('done', '');
          if (!readerCanceled) controller.close();
        }
      },
      async cancel() {
        readerCanceled = true;
        if (activeHost && activeTurnId && params.abortController?.signal.reason !== BRIDGE_SHUTDOWN_REASON) {
          await activeHost.cancelTurn({ turnId: activeTurnId, cancelTimeoutMs: options.cancelTimeoutMs ?? 15_000 }).catch(() => {});
        }
      },
    });
  }

  private streamDirectChat(params: StreamChatParams): ReadableStream<string> {
    let readerCanceled = false;
    const plugin = this.plugin;
    const pendingPerms = this.pendingPerms;
    const options = this.options;
    const { sessions: directSessions, turns: directTurns } = this.direct;
    const formatError = (err: unknown) => this.formatPluginError(err);
    const emitUpdate = (
      updateParams: Record<string, unknown>,
      cwd: string,
      tools: Map<string, { name: string; kind?: string; complete: boolean }>,
      emit: AcpEmitFn,
    ) => this.emitSessionUpdate(updateParams, cwd, tools, emit);

    let cancel = async () => {};

    return new ReadableStream<string>({
      async start(controller) {
        const emit: AcpEmitFn = (type, data) => {
          if (!readerCanceled) controller.enqueue(sseEvent(type, data));
        };
        if (directTurns.has(params.sessionId)) {
          emit('error', `${plugin.displayName} 上一轮尚未确认结束，请等待中断确认后再提交。`);
          emit('done', '');
          controller.close();
          return;
        }
        let resolveDone!: () => void;
        const done = new Promise<void>((resolve) => { resolveDone = resolve; });
        let session: DirectSession | undefined;
        let promptPromise: Promise<Record<string, any>> | undefined;
        let cancellation: Promise<void> | undefined;
        let cancelFailure: Error | undefined;
        let interrupted = false;
        let acceptingUpdates = false;
        let unsubscribe = () => {};
        let accepted = false;
        const waitingPermissions = new Map<string, 'tool' | 'question'>();
        const cancelPermissions = () => {
          for (const id of waitingPermissions.keys()) {
            pendingPerms?.resolve(id, { behavior: 'deny', message: `${plugin.displayName} 请求已中断。` });
          }
          waitingPermissions.clear();
        };
        let liveApprovalPolicy: AcpApprovalPolicy | undefined;
        const setApprovalPolicy = (policy: AcpApprovalPolicy) => {
          liveApprovalPolicy = policy;
          if (policy !== 'auto_allow') return;
          for (const [id, kind] of waitingPermissions) {
            if (kind !== 'tool') continue;
            pendingPerms?.resolve(id, { behavior: 'allow' });
            waitingPermissions.delete(id);
          }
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
              await Promise.race([
                pending,
                new Promise<never>((_, reject) => {
                  timer = setTimeout(
                    () => reject(new Error(`${plugin.displayName} 尚未确认中断，已关闭本连接防止重叠执行。`)),
                    options.cancelTimeoutMs ?? 15_000,
                  );
                }),
              ]);
            } catch (error) {
              cancelFailure = error instanceof Error ? error : new Error(String(error));
              await Promise.resolve(session!.client?.close()).catch(() => {});
              directSessions.delete(params.sessionId);
              throw error;
            } finally {
              if (timer) clearTimeout(timer);
            }
          })();
          return cancellation;
        };
        cancel = async () => {
          interrupted = true;
          await cancelPrompt();
        };
        directTurns.set(params.sessionId, { cancel, setApprovalPolicy, done });
        const onAbort = () => { void cancel().catch(() => {}); };
        params.abortController?.signal.addEventListener('abort', onAbort, { once: true });

        const markAccepted = () => {
          if (accepted) return;
          accepted = true;
          params.onInputAccepted?.();
          params.onRuntimeStatusChange?.('running');
          emit('status', { reasoning: `${plugin.displayName} 已接收消息，正在执行。` });
        };

        try {
          if (params.abortController?.signal.aborted) interrupted = true;
          if (interrupted) {
            emit('result', { outcome: 'aborted', stop_reason: 'cancelled' });
            return;
          }

          const launchSpec = plugin.buildLaunchSpec(params, options);
          const fingerprintKey = JSON.stringify(launchSpec.fingerprint);
          const requestedNativeId = plugin.resolveNativeSessionId(params);
          const existing = directSessions.get(params.sessionId);

          if (existing) {
            await existing.ready.catch(() => {});
            if (existing.fingerprintKey === fingerprintKey && existing.client?.connected
              && (!requestedNativeId || existing.nativeId === requestedNativeId)) {
              session = existing;
            } else {
              await Promise.resolve(existing.client?.close()).catch(() => {});
              directSessions.delete(params.sessionId);
            }
          }

          if (!session) {
            const createdSession: DirectSession = {
              nativeId: requestedNativeId,
              cwd: launchSpec.cwd,
              fingerprintKey,
              configOptions: [],
              ready: Promise.resolve(),
            };
            directSessions.set(params.sessionId, createdSession);
            createdSession.ready = (async () => {
              const mergedEnv: NodeJS.ProcessEnv = { ...process.env };
              if (launchSpec.env) {
                for (const [k, v] of Object.entries(launchSpec.env)) {
                  if (v === undefined) delete mergedEnv[k];
                  else mergedEnv[k] = v;
                }
              }
              const clientOpts = {
                executable: launchSpec.executable,
                args: launchSpec.args,
                cwd: launchSpec.cwd,
                env: mergedEnv,
                requestTimeoutMs: launchSpec.requestTimeoutMs ?? 60_000,
                label: launchSpec.label,
                stdinPipe: launchSpec.stdinPipe,
              };
              const client = await (options.clientFactory ? options.clientFactory(clientOpts) : AcpClient.start(clientOpts));
              createdSession.client = client;
              const loadingRejector = client.onMessage((msg: AcpMessage) => {
                if (msg.id !== undefined && msg.method) {
                  client.reject(msg.id, -32601, 'Client is loading the session');
                }
              });
              try {
                const initialized = await client.request<Record<string, any>>('initialize', launchSpec.initializeParams);
                const caps = record(initialized.agentCapabilities);
                if (requestedNativeId && launchSpec.requireLoadCapability !== false && !hasAcpSessionCapability(caps, 'load')) {
                  throw new Error(launchSpec.loadUnsupportedMessage || `${plugin.displayName} 不支持恢复会话。`);
                }
                if (launchSpec.authenticateParams) {
                  await client.request('authenticate', launchSpec.authenticateParams);
                }
                if (requestedNativeId) {
                  const loaded = await client.request<Record<string, any>>('session/load', {
                    sessionId: requestedNativeId,
                    cwd: launchSpec.cwd,
                    mcpServers: [],
                  }, 120_000);
                  createdSession.configOptions = Array.isArray(loaded.configOptions) ? loaded.configOptions : [];
                  if (loaded.modes && typeof loaded.modes === 'object') createdSession.modes = record(loaded.modes);
                } else {
                  const created = await client.request<Record<string, any>>('session/new', {
                    cwd: launchSpec.cwd,
                    mcpServers: [],
                  }, 120_000);
                  const createdId = typeof created.sessionId === 'string' ? created.sessionId.trim() : '';
                  if (!createdId) {
                    throw new Error(launchSpec.missingNativeIdMessage || `${plugin.displayName} 未返回原生会话 ID。`);
                  }
                  createdSession.nativeId = createdId;
                  createdSession.configOptions = Array.isArray(created.configOptions) ? created.configOptions : [];
                  if (created.modes && typeof created.modes === 'object') createdSession.modes = record(created.modes);
                }
              } finally {
                loadingRejector();
              }
            })();
            try {
              await createdSession.ready;
              session = createdSession;
            } catch (err) {
              await Promise.resolve(createdSession.client?.close()).catch(() => {});
              if (directSessions.get(params.sessionId) === createdSession) {
                directSessions.delete(params.sessionId);
              }
              throw err;
            }
          }

          const client = session.client!;
          let displayedModel = displayedModelFromAcpConfigOptions(session.configOptions);
          let approvalPolicy = plugin.resolveApprovalPolicy(params);

          if (plugin.syncSessionOptions && session.nativeId) {
            const synced = await plugin.syncSessionOptions(
              {
                request: async <T = Record<string, unknown>>(method: string, reqParams: Record<string, unknown>, timeoutMs = 15_000) => {
                  const res = await client.request<Record<string, any>>(method, reqParams, timeoutMs);
                  if (Array.isArray(res.configOptions)) session!.configOptions = res.configOptions;
                  if (method === 'session/set_mode' && typeof reqParams.modeId === 'string') {
                    session!.modes = { ...(session!.modes || {}), currentModeId: reqParams.modeId };
                  }
                  return res as T;
                },
              },
              {
                nativeSessionId: session.nativeId,
                configOptions: session.configOptions,
                modes: session.modes,
              },
              params,
              options,
            );
            approvalPolicy = synced.approvalPolicy;
            if (synced.configOptions) session.configOptions = synced.configOptions;
            if (synced.appliedModel) displayedModel = synced.appliedModel;
          }

          emit('status', {
            ...(session.nativeId ? { session_id: session.nativeId } : {}),
            cwd: session.cwd,
            ...(displayedModel ? { model: displayedModel } : {}),
          });

          const waitPermission = async (toolName: string, toolInput: unknown, kind: 'tool' | 'question' = 'question') => {
            if (!pendingPerms || interrupted) return { behavior: 'deny' as const };
            const id = `${plugin.id}:${params.sessionId}:${randomUUID()}`;
            waitingPermissions.set(id, kind);
            const pending = pendingPerms.waitFor(id);
            emit('permission_request', { permissionRequestId: id, toolName, toolInput, suggestions: [] });
            params.onRuntimeStatusChange?.('waiting');
            try {
              return await pending;
            } finally {
              waitingPermissions.delete(id);
              if (acceptingUpdates && !waitingPermissions.size) {
                params.onRuntimeStatusChange?.(interrupted ? 'interrupted' : 'running');
              }
            }
          };
          const tools = new Map<string, { name: string; kind?: string; complete: boolean }>();
          unsubscribe = client.onMessage((msg: AcpMessage) => {
            if (!acceptingUpdates) return;
            if (msg.method === 'session/update') {
              const p = record(msg.params);
              const u = record(p.update);
              if (u.sessionUpdate === 'config_option_update' && Array.isArray(u.configOptions)) {
                session!.configOptions = u.configOptions;
                const nextModel = displayedModelFromAcpConfigOptions(session!.configOptions);
                if (nextModel) displayedModel = nextModel;
              }
              emitUpdate(p, session!.cwd, tools, emit);
              return;
            }
            if (msg.id !== undefined && msg.method) {
              const payload = record(msg.params);
              const { id, method } = msg;
              const respond = (result: unknown) => {
                if (acceptingUpdates && client.connected) client.respond(id, result);
              };
              const reject = (code: number, message: string) => {
                if (acceptingUpdates && client.connected) client.reject(id, code, message);
              };
              if (msg.method === 'session/request_permission') {
                markAccepted();
                const choices = Array.isArray(payload.options) ? payload.options : [];
                const livePolicy = liveApprovalPolicy ?? approvalPolicy;
                if (livePolicy === 'auto_allow') {
                  const allow = choices.find((c: any) => c.kind === 'allow_always')
                    || choices.find((c: any) => c.kind === 'allow_once')
                    || choices.find((c: any) => String(c.kind || '').startsWith('allow'));
                  client.respond(
                    msg.id,
                    interrupted || !allow ? { outcome: { outcome: 'cancelled' } } : { outcome: { outcome: 'selected', optionId: allow.optionId } },
                  );
                  return;
                }
                if (!pendingPerms || interrupted) {
                  client.respond(msg.id, { outcome: { outcome: 'cancelled' } });
                  return;
                }
                void waitPermission(
                  record(payload.toolCall).title || `${plugin.displayName} Tool Permission`,
                  { ...record(payload.toolCall), options: payload.options },
                  'tool',
                ).then(
                  (resolution) => {
                    const preferredKind = resolution.behavior === 'allow' ? 'allow_once' : 'reject_once';
                    const option = choices.find((c: any) => c.kind === preferredKind)
                      || choices.find((c: any) => String(c.kind || '').startsWith(resolution.behavior === 'allow' ? 'allow' : 'reject'));
                    respond(interrupted || !option
                      ? { outcome: { outcome: 'cancelled' } }
                      : { outcome: { outcome: 'selected', optionId: option.optionId } });
                  },
                  () => respond({ outcome: { outcome: 'cancelled' } }),
                );
                return;
              }
              const unsupported = () => reject(-32601, `Unsupported ACP server request: ${method}`);
              if (!plugin.handleServerRequest) return unsupported();
              void plugin.handleServerRequest(
                { requestId: id, method, params: payload, seq: 0 },
                { respond, reject, waitPermission, markAccepted, emit },
              ).then(handled => { if (!handled) unsupported(); }, error => reject(-32603, formatError(error)));
            }
          });

          if (interrupted) {
            emit('result', { outcome: 'aborted', stop_reason: 'cancelled' });
            return;
          }
          acceptingUpdates = true;
          const promptText = plugin.resolvePromptText(params);
          promptPromise = client.request<Record<string, any>>('session/prompt', {
            sessionId: session.nativeId,
            prompt: [{ type: 'text', text: promptText }],
          }, 0);
          markAccepted();
          if (params.abortController?.signal.aborted) onAbort();
          const result = await promptPromise;
          acceptingUpdates = false;
          if (cancellation) await cancellation;
          const stopReason = interrupted
            ? 'cancelled'
            : (typeof result?.stopReason === 'string' ? result.stopReason : 'end_turn');
          if (!['end_turn', 'cancelled'].includes(stopReason)) {
            emit('error', `${plugin.displayName} 本轮未正常完成：${stopReason}`);
          }
          emit('result', {
            ...(session.nativeId ? { session_id: session.nativeId } : {}),
            ...(displayedModel ? { model: displayedModel } : {}),
            outcome: stopReason === 'cancelled' ? 'aborted' : stopReason === 'end_turn' ? 'completed' : 'failed',
            stop_reason: stopReason,
          });
        } catch (error) {
          const failure = cancelFailure || error;
          if (session?.client && !session.client.connected) {
            await Promise.resolve(session.client.close()).catch(() => {});
            directSessions.delete(params.sessionId);
          }
          emit('error', formatError(failure));
          emit('result', {
            ...(session?.nativeId ? { session_id: session.nativeId } : {}),
            outcome: 'failed',
          });
        } finally {
          acceptingUpdates = false;
          unsubscribe();
          cancelPermissions();
          emit('status', { clear_pending_questions: true });
          params.abortController?.signal.removeEventListener('abort', onAbort);
          if (directTurns.get(params.sessionId) && directTurns.get(params.sessionId)!.done === done) {
            directTurns.delete(params.sessionId);
          }
          if (params.abortController?.signal.reason === BRIDGE_SHUTDOWN_REASON && session) {
            await Promise.resolve(session.client?.close()).catch(() => {});
            directSessions.delete(params.sessionId);
          }
          emit('done', '');
          if (!readerCanceled) controller.close();
          resolveDone();
        }
      },
      async cancel() {
        readerCanceled = true;
        await cancel().catch(() => {});
      },
    });
  }
}
