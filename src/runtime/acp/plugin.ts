import type { StreamChatParams } from '../contracts.js';
import type { AcpClientOptions, AcpConnection } from './client.js';
import type { AcpHostClient } from './host-client.js';
import type {
  AcpApprovalPolicy,
  AcpPendingServerRequest,
  AcpSessionEnsureParams,
  AcpSessionSnapshot,
  AcpTurnMeta,
} from './host-protocol.js';

export type AcpEmitFn = (type: string, data: unknown) => void;

export interface AcpPluginRpcCaller {
  request<T = Record<string, unknown>>(method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<T>;
}

export interface AcpLaunchSpec {
  executable: string;
  args: string[];
  cwd: string;
  env?: Record<string, string | undefined>;
  stdinPipe?: boolean;
  requestTimeoutMs?: number;
  hostProfile?: string;
  label: string;
  fingerprint: Record<string, unknown>;
  initializeParams: Record<string, unknown>;
  authenticateParams?: Record<string, unknown>;
  requireLoadCapability?: boolean;
  loadUnsupportedMessage?: string;
  duplicateNativeMessage?: string;
  missingNativeIdMessage?: string;
}

export interface AcpOptionSyncResult {
  appliedModel?: string;
  appliedEffort?: string;
  approvalPolicy: AcpApprovalPolicy;
  modeId?: string;
  configOptions?: Array<Record<string, unknown>>;
}

export type AcpSteerMode = 'none' | 'codelark_steer' | 'concurrent_prompt';

export interface AcpServerRequestHelpers {
  respond(result: unknown): void;
  reject(code: number, message: string): void;
  waitPermission(toolName: string, toolInput: unknown): Promise<{ behavior: 'allow' | 'deny'; message?: string }>;
  markAccepted(): void;
  emit: AcpEmitFn;
}

export interface AcpPluginProviderContext {
  executable?: string;
  args?: string[];
  env?: NodeJS.ProcessEnv;
  requestTimeoutMs?: number;
  cancelTimeoutMs?: number;
  retryDelayMs?: number;
  hostClient?: AcpHostClient;
  clientFactory?: (options: AcpClientOptions) => Promise<AcpConnection>;
}

export interface AcpRuntimePlugin {
  readonly id: string;
  readonly sessionRuntimeKey: string;
  readonly displayName: string;
  readonly steerMode: AcpSteerMode;
  readonly hostProfile?: string;

  resolveNativeSessionId(params: StreamChatParams): string | undefined;
  resolvePromptText(params: StreamChatParams): string;
  resolveApprovalPolicy(params: StreamChatParams): AcpApprovalPolicy;
  buildLaunchSpec(params: StreamChatParams, ctx: AcpPluginProviderContext): AcpLaunchSpec;
  buildTurnMetaExtra?(params: StreamChatParams): Partial<AcpTurnMeta>;

  onSessionEnsured?(
    ensured: { reused: boolean; session: AcpSessionSnapshot },
    params: StreamChatParams,
    emit: AcpEmitFn,
  ): void;

  syncSessionOptions?(
    rpc: AcpPluginRpcCaller,
    session: {
      nativeSessionId: string;
      configOptions: Array<Record<string, unknown>>;
      modes?: Record<string, unknown>;
    },
    params: StreamChatParams,
    ctx: AcpPluginProviderContext,
  ): Promise<AcpOptionSyncResult>;

  handleSessionUpdate?(update: Record<string, unknown>, emit: AcpEmitFn): boolean;
  handleServerRequest?(request: AcpPendingServerRequest, helpers: AcpServerRequestHelpers): Promise<boolean>;

  formatError?(error: unknown): string;
  classifyRetryableError?(message: string): { kind: string; delayMs: number; prompt: string } | null;

  buildEnsureParamsFromSnapshot?(input: {
    sessionId: string;
    nativeSessionId?: string;
    cwd: string;
    model?: string;
    reasoningEffort?: string;
    mode?: string;
    executable?: string;
    env?: NodeJS.ProcessEnv;
    requestTimeoutMs?: number;
  }): AcpSessionEnsureParams;
}

function asRecord(value: unknown): Record<string, any> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, any>)
    : {};
}

export function resolveAcpConfigOptionValue(
  option: Record<string, unknown> | undefined,
  requested: string,
): string | undefined {
  if (!option || !Array.isArray(option.options)) return undefined;
  const target = requested.trim().toLowerCase();
  if (!target) return undefined;
  const entries = option.options.map(asRecord);
  const aliases = target === 'xhigh'
    ? ['xhigh', 'extra', 'extra-high', 'extra_high']
    : target === 'extra'
      ? ['extra', 'xhigh', 'extra-high']
      : target === 'normal'
        ? ['normal', 'default']
        : target === 'accept-edits'
          ? ['accept-edits', 'accept_edits', 'acceptedits']
          : [target];

  for (const candidate of aliases) {
    const byValue = entries.find((entry) => String(entry.value ?? '').trim().toLowerCase() === candidate);
    if (byValue && typeof byValue.value === 'string') return byValue.value;
    const byName = entries.find((entry) => String(entry.name ?? '').trim().toLowerCase() === candidate);
    if (byName && typeof byName.value === 'string') return byName.value;
  }
  return undefined;
}

export function findAcpConfigOption(
  configOptions: Array<Record<string, unknown>>,
  categoryOrIds: string[],
): Record<string, unknown> | undefined {
  const lowered = categoryOrIds.map((v) => v.toLowerCase());
  return configOptions.find((opt) => {
    const category = String(opt.category ?? '').toLowerCase();
    const id = String(opt.id ?? '').toLowerCase();
    return lowered.includes(category) || lowered.includes(id);
  });
}

export function displayedModelFromAcpConfigOptions(
  configOptions: Array<Record<string, unknown>>,
): string | undefined {
  const modelOpt = findAcpConfigOption(configOptions, ['model']);
  if (!modelOpt) return undefined;
  const current = typeof modelOpt.currentValue === 'string' ? modelOpt.currentValue.trim() : '';
  if (!current) return undefined;
  const entries = Array.isArray(modelOpt.options) ? modelOpt.options.map(asRecord) : [];
  const matched = entries.find((entry) => entry.value === current);
  if (matched && typeof matched.name === 'string' && matched.name.trim()) {
    return matched.name.trim();
  }
  return current;
}

export function extractAcpModeChoices(
  configOptions: Array<Record<string, unknown>>,
  modes?: Record<string, unknown>,
): Array<{ id: string; name?: string }> {
  const available = Array.isArray(modes?.availableModes) ? modes.availableModes.map(asRecord) : [];
  if (available.length > 0) {
    return available
      .filter((item) => typeof item.id === 'string' && item.id.trim())
      .map((item) => ({
        id: String(item.id).trim(),
        ...(typeof item.name === 'string' && item.name.trim() ? { name: item.name.trim() } : {}),
      }));
  }
  const modeOpt = findAcpConfigOption(configOptions, ['mode']);
  if (modeOpt && Array.isArray(modeOpt.options)) {
    return modeOpt.options
      .map(asRecord)
      .filter((item) => typeof item.value === 'string' && item.value.trim())
      .map((item) => ({
        id: String(item.value).trim(),
        ...(typeof item.name === 'string' && item.name.trim() ? { name: item.name.trim() } : {}),
      }));
  }
  return [];
}
