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
  makeAcpSessionKey,
  type AcpApprovalPolicy,
  type AcpPendingServerRequest,
  type AcpSessionEnsureParams,
  type AcpTurnSnapshot,
} from './host-protocol.js';
import { consumeHostedAcpTurn } from './hosted-session.js';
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
  bridgeId: string;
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
  allowWaitingPermissions(): void;
  done: Promise<void>;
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
  private readonly directSessions = new Map<string, DirectSession>();
  private readonly directTurns = new Map<string, DirectTurn>();
  private readonly activeApprovalPolicies = new Map<string, AcpApprovalPolicy>();

  constructor(
    private readonly plugin: AcpRuntimePlugin,
    private readonly pendingPerms?: PendingPermissions,
    private readonly options: AcpUnifiedProviderOptions = {},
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
    this.activeApprovalPolicies.set(sessionId, policy);
    const directTurn = this.directTurns.get(sessionId);
    if (directTurn) {
      if (policy === 'auto_allow') {
        directTurn.allowWaitingPermissions();
      }
      return 'active';
    }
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
    this.activeApprovalPolicies.set(sessionId, approvalPolicy);
    const directTurn = this.directTurns.get(sessionId);
    if (directTurn) {
      if (approvalPolicy === 'auto_allow') {
        directTurn.allowWaitingPermissions();
      }
      return 'active';
    }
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
    const turn = this.directTurns.get(sessionId);
    if (turn) {
      try { await turn.cancel(); }
      finally { await turn.done; }
      return true;
    }
    const host = this.options.hostClient
      || peekSharedAcpHostClient()
      || (process.env.CODELARK_ACP_HOST_DISABLE !== '1' ? await tryConnectExistingAcpHost() : null);
    if (!host) return false;
    const res = await host.cancelTurn({ sessionKey: this.sessionKey(sessionId) });
    return res.cancelled;
  }

  async closeSession(sessionId: string): Promise<void> {
    this.activeApprovalPolicies.delete(sessionId);
    const turn = this.directTurns.get(sessionId);
    if (turn) {
      await turn.cancel().catch(() => {});
      await turn.done.catch(() => {});
    }
    const session = this.directSessions.get(sessionId);
    if (session) {
      await session.ready.catch(() => {});
      await Promise.resolve(session.client?.close()).catch(() => {});
      this.directSessions.delete(sessionId);
    }
    const host = this.options.hostClient
      || peekSharedAcpHostClient()
      || (process.env.CODELARK_ACP_HOST_DISABLE !== '1' ? await tryConnectExistingAcpHost() : null);
    if (host) {
      await host.closeSession(this.sessionKey(sessionId)).catch(() => {});
    }
  }

  async closeAllSessions(): Promise<void> {
    const ids = new Set<string>([
      ...this.directTurns.keys(),
      ...this.directSessions.keys(),
    ]);
    const host = this.options.hostClient || peekSharedAcpHostClient();
    if (host && host.connected) {
      const prefix = `${this.plugin.id}:`;
      for (const cached of await host.listSessions().catch(() => [])) {
        if (cached.sessionKey.startsWith(prefix)) {
          ids.add(cached.sessionKey.slice(prefix.length));
        }
      }
    }
    await Promise.all([...ids].map((id) => this.closeSession(id)));
  }

  async detachHostSessions(): Promise<void> {
    this.activeApprovalPolicies.clear();
    await Promise.all([...this.directSessions.keys()].map(async (sessionId) => {
      const session = this.directSessions.get(sessionId);
      if (!session) return;
      await Promise.resolve(session.client?.close()).catch(() => {});
      this.directSessions.delete(sessionId);
    }));
  }

  getSessionActivity(sessionId: string): 'idle' | 'active' | 'unknown' {
    const host = peekSharedAcpHostClient();
    const hosted = host?.getCachedSession(this.sessionKey(sessionId));
    if (hosted) {
      if (hosted.disposalError || hosted.state === 'failed') return 'unknown';
      if (hosted.state === 'running' || hosted.state === 'waiting_permission' || hosted.state === 'cancelling') return 'active';
      return 'idle';
    }
    const session = this.directSessions.get(sessionId);
    if (session?.disposalError) return 'unknown';
    if (!this.directTurns.has(session?.bridgeId || sessionId)) return 'idle';
    return session?.client?.connected ? 'active' : 'unknown';
  }

  async steer(sessionId: string, text: string, _messageId: string): Promise<boolean> {
    if (this.plugin.steerMode !== 'concurrent_prompt') return false;
    const direct = this.directSessions.get(sessionId);
    if (direct?.client?.connected && direct.nativeId && this.directTurns.has(sessionId)) {
      await direct.client.request('session/prompt', {
        sessionId: direct.nativeId,
        prompt: [{ type: 'text', text }],
      }, 0);
      return true;
    }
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
    return this.plugin.formatError
      ? this.plugin.formatError(error)
      : (error instanceof Error ? error.message : String(error));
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
    const approvalMap = this.activeApprovalPolicies;

    let activeHost: AcpHostClient | undefined;
    let activeTurnId: string | undefined = params.reattachAcpTurnId;

    return new ReadableStream<string>({
      async start(controller) {
        const emit: AcpEmitFn = (type, data) => {
          if (!readerCanceled) controller.enqueue(sseEvent(type, data));
        };
        const waitingPermissions = new Map<string, string>();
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

            let approvalPolicy = approvalMap.get(params.sessionId) ?? plugin.resolveApprovalPolicy(params);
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
                userText: params.prompt,
                ...(displayedModel ? { model: displayedModel } : {}),
                cwd: effectiveCwd,
                approvalPolicy,
                ...(plugin.buildTurnMetaExtra ? plugin.buildTurnMetaExtra(params) : {}),
              },
            });
            currentTurn = started.turn;
          }

          activeTurnId = currentTurn.turnId;
          emit('result', {
            hosted_turn_id: currentTurn.turnId,
            ...(nativeSessionId ? { session_id: nativeSessionId } : {}),
          });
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
                params.onRuntimeStatusChange?.('running');
              }
            };

            if (plugin.handleServerRequest) {
              const handled = await plugin.handleServerRequest(req, {
                respond: (result) => {
                  void host.respondTurnRequest({ turnId: currentTurn.turnId, requestId: req.requestId, result }).catch(() => {});
                },
                reject: (code, message) => {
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
              const livePolicy = approvalMap.get(params.sessionId) ?? currentTurn.meta.approvalPolicy ?? 'prompt';
              if (livePolicy === 'auto_allow') {
                const allow = choices.find((c: any) => c.kind === 'allow_always')
                  || choices.find((c: any) => c.kind === 'allow_once')
                  || choices.find((c: any) => String(c.kind || '').startsWith('allow'));
                await host.respondTurnRequest({
                  turnId: currentTurn.turnId,
                  requestId: req.requestId,
                  result: allow ? { outcome: { outcome: 'selected', optionId: allow.optionId } } : { outcome: { outcome: 'cancelled' } },
                });
                return;
              }
              const resolution = await waitPermission(
                record(payload.toolCall).title || `${plugin.displayName} Tool Permission`,
                { ...record(payload.toolCall), options: payload.options },
              );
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
          await host.ackTurn(currentTurn.turnId).catch(() => {});
        } catch (error) {
          if (error instanceof AcpHostTransportError) {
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
          cancelLocalPermissions();
          emit('status', { clear_pending_questions: true });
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
    const directSessions = this.directSessions;
    const directTurns = this.directTurns;
    const approvalMap = this.activeApprovalPolicies;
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
        const waitingPermissions = new Set<string>();
        const cancelPermissions = () => {
          for (const id of waitingPermissions) {
            pendingPerms?.resolve(id, { behavior: 'deny', message: `${plugin.displayName} 请求已中断。` });
          }
          waitingPermissions.clear();
        };
        const allowWaitingPermissions = () => {
          for (const id of [...waitingPermissions]) {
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
        directTurns.set(params.sessionId, { cancel, allowWaitingPermissions, done });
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
          if (interrupted) return;

          const launchSpec = plugin.buildLaunchSpec(params, options);
          const fingerprintKey = JSON.stringify(launchSpec.fingerprint);
          const requestedNativeId = plugin.resolveNativeSessionId(params);
          const existing = directSessions.get(params.sessionId);

          if (existing) {
            await existing.ready.catch(() => {});
            if (existing.fingerprintKey === fingerprintKey && existing.client?.connected) {
              session = existing;
            } else {
              await Promise.resolve(existing.client?.close()).catch(() => {});
              directSessions.delete(params.sessionId);
            }
          }

          if (!session) {
            const createdSession: DirectSession = {
              bridgeId: params.sessionId,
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
                const sc = record(caps.sessionCapabilities);
                const scSnake = record(caps.session_capabilities);
                const canLoad = caps.loadSession === true
                  || caps.load_session === true
                  || sc.load !== undefined
                  || scSnake.load !== undefined;
                if (requestedNativeId && launchSpec.requireLoadCapability !== false && !canLoad) {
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
          let approvalPolicy = approvalMap.get(params.sessionId) ?? plugin.resolveApprovalPolicy(params);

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
              if (msg.method === 'session/request_permission') {
                markAccepted();
                const choices = Array.isArray(payload.options) ? payload.options : [];
                const livePolicy = approvalMap.get(params.sessionId) ?? approvalPolicy;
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
                const permId = `${plugin.id}:${params.sessionId}:${randomUUID()}`;
                if (!pendingPerms) {
                  client.respond(msg.id, { outcome: { outcome: 'cancelled' } });
                  return;
                }
                waitingPermissions.add(permId);
                emit('permission_request', {
                  permissionRequestId: permId,
                  toolName: record(payload.toolCall).title || `${plugin.displayName} Tool Permission`,
                  toolInput: { ...record(payload.toolCall), options: payload.options },
                  suggestions: [],
                });
                params.onRuntimeStatusChange?.('waiting');
                void pendingPerms.waitFor(permId).then(
                  (resolution) => {
                    waitingPermissions.delete(permId);
                    params.onRuntimeStatusChange?.(interrupted ? 'interrupted' : 'running');
                    const preferredKind = resolution.behavior === 'allow' ? 'allow_once' : 'reject_once';
                    const option = choices.find((c: any) => c.kind === preferredKind)
                      || choices.find((c: any) => String(c.kind || '').startsWith(resolution.behavior === 'allow' ? 'allow' : 'reject'));
                    client.respond(
                      msg.id!,
                      interrupted || !option
                        ? { outcome: { outcome: 'cancelled' } }
                        : { outcome: { outcome: 'selected', optionId: option.optionId } },
                    );
                  },
                  () => {
                    waitingPermissions.delete(permId);
                    client.respond(msg.id!, { outcome: { outcome: 'cancelled' } });
                  },
                );
                return;
              }
              client.reject(msg.id, -32601, `Unsupported ACP server request: ${msg.method}`);
            }
          });

          acceptingUpdates = true;
          markAccepted();
          const promptText = plugin.resolvePromptText(params);
          promptPromise = client.request<Record<string, any>>('session/prompt', {
            sessionId: session.nativeId,
            prompt: [{ type: 'text', text: promptText }],
          }, 0);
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
