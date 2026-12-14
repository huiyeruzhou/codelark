import { createHash } from 'node:crypto';
import path from 'node:path';
import type { StreamChatParams } from '../contracts.js';
import { prepareTextAttachmentPrompt } from '../local-attachments.js';
import type { AcpApprovalPolicy } from './host-protocol.js';
import { isAcpAuthRequiredError } from './probe.js';
import { getRegisteredAcpAgent, type AcpRegisteredAgent } from './registry.js';
import {
  displayedModelFromAcpConfigOptions,
  extractAcpModeChoices,
  findAcpConfigOption,
  resolveAcpConfigOptionValue,
  type AcpLaunchSpec,
  type AcpOptionSyncResult,
  type AcpPluginProviderContext,
  type AcpPluginRpcCaller,
  type AcpRuntimePlugin,
} from './plugin.js';

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export class GenericAcpPlugin implements AcpRuntimePlugin {
  readonly id: string;
  readonly sessionRuntimeKey: string;
  readonly displayName: string;
  readonly steerMode: 'none' | 'codelark_steer' | 'concurrent_prompt';
  readonly hostProfile?: string;

  constructor(private readonly agent: AcpRegisteredAgent) {
    this.id = agent.id;
    this.sessionRuntimeKey = `acp:${agent.id}`;
    this.displayName = agent.name || agent.id;
    this.steerMode = agent.steerStrategy === 'concurrent_prompt' ? 'concurrent_prompt' : 'none';
    this.hostProfile = agent.hostProfile || 'generic';
  }

  static fromRegistry(agentId: string, home?: string): GenericAcpPlugin {
    const agent = getRegisteredAcpAgent(agentId, { home });
    if (!agent) {
      throw new Error(`未找到已注册的 ACP 框架 "${agentId}"，请先通过 /acp add 或 Web 工作台注册。`);
    }
    if (!agent.enabled) {
      throw new Error(`ACP 框架 "${agent.name || agent.id}" 已被禁用，请先在 Web 工作台或 /acp 启用。`);
    }
    return new GenericAcpPlugin(agent);
  }

  resolveNativeSessionId(params: StreamChatParams): string | undefined {
    return params.acpSessionId?.trim() || undefined;
  }

  resolvePromptText(params: StreamChatParams): string {
    return prepareTextAttachmentPrompt(params);
  }

  resolveApprovalPolicy(params: StreamChatParams): AcpApprovalPolicy {
    const mode = params.acpMode?.trim().toLowerCase();
    if (mode === 'yolo' || mode === 'auto_allow' || mode === 'bypass_permissions' || mode === 'dangerously_skip_permissions') {
      return 'auto_allow';
    }
    if (mode === 'normal' || mode === 'prompt') {
      return 'prompt';
    }
    return this.agent.approvalPolicy;
  }

  buildLaunchSpec(params: StreamChatParams, ctx: AcpPluginProviderContext): AcpLaunchSpec {
    const cwd = path.resolve(params.workingDirectory || this.agent.cwd || process.cwd());
    const mergedEnv: Record<string, string | undefined> = {
      ...this.agent.env,
      ...(ctx.env as Record<string, string | undefined> | undefined),
    };
    const envDigest = createHash('sha256')
      .update(JSON.stringify(Object.entries(mergedEnv).filter(([, v]) => v !== undefined).sort(([a], [b]) => a.localeCompare(b))))
      .digest('hex')
      .slice(0, 16);
    const model = params.model?.trim() || '';
    const mode = params.acpMode?.trim() || '';
    const effort = params.acpReasoningEffort?.trim() || '';
    return {
      executable: ctx.executable || this.agent.command,
      args: [...(this.agent.args || []), ...(ctx.args || [])],
      cwd,
      ...(Object.keys(mergedEnv).length > 0 ? { env: mergedEnv } : {}),
      stdinPipe: this.agent.stdinPipe,
      requestTimeoutMs: ctx.requestTimeoutMs ?? this.agent.requestTimeoutMs ?? 60_000,
      hostProfile: this.hostProfile,
      label: this.displayName,
      fingerprint: {
        agentId: this.agent.id,
        command: ctx.executable || this.agent.command,
        args: [...(this.agent.args || []), ...(ctx.args || [])],
        cwd,
        envDigest,
        nativeId: this.resolveNativeSessionId(params) || '',
        model,
        mode,
        effort,
        stdinPipe: Boolean(this.agent.stdinPipe),
      },
      initializeParams: {
        protocolVersion: 1,
        clientInfo: { name: 'codelark', version: '0.6.0' },
      },
      ...(this.agent.authenticateMethodId
        ? { authenticateParams: { methodId: this.agent.authenticateMethodId } }
        : {}),
      requireLoadCapability: true,
      loadUnsupportedMessage: `${this.displayName} 未声明支持 loadSession，无法恢复旧原生会话；可发送 /clear 开启新会话继续。`,
      duplicateNativeMessage: `这个 ${this.displayName} 会话已有执行者，未启动第二个进程。`,
      missingNativeIdMessage: `${this.displayName} 未返回原生会话 ID。`,
    };
  }

  async syncSessionOptions(
    rpc: AcpPluginRpcCaller,
    session: {
      nativeSessionId: string;
      configOptions: Array<Record<string, unknown>>;
      modes?: Record<string, unknown>;
    },
    params: StreamChatParams,
  ): Promise<AcpOptionSyncResult> {
    let configOptions = [...session.configOptions];
    let modes = session.modes ? { ...session.modes } : undefined;
    const approvalPolicy = this.resolveApprovalPolicy(params);

    const requestedModel = params.model?.trim();
    let appliedModel: string | undefined;
    if (requestedModel) {
      const modelOpt = findAcpConfigOption(configOptions, ['model']);
      if (!modelOpt) {
        throw new Error(`${this.displayName} 未暴露模型 configOption，无法切换模型为 ${requestedModel}。`);
      }
      const targetModel = resolveAcpConfigOptionValue(modelOpt, requestedModel);
      if (!targetModel) {
        const available = Array.isArray(modelOpt.options)
          ? modelOpt.options.map((o) => String(asRecord(o).value || '')).filter(Boolean).join(' / ')
          : '';
        throw new Error(`${this.displayName} 不支持模型 ${requestedModel}${available ? `（可选：${available}）` : ''}。`);
      }
      if (modelOpt.currentValue !== targetModel) {
        const updated = await rpc.request<Record<string, unknown>>('session/set_config_option', {
          sessionId: session.nativeSessionId,
          configId: modelOpt.id,
          value: targetModel,
        });
        if (Array.isArray(updated.configOptions)) {
          configOptions = updated.configOptions as Array<Record<string, unknown>>;
        } else {
          modelOpt.currentValue = targetModel;
        }
      }
      appliedModel = displayedModelFromAcpConfigOptions(configOptions) || targetModel;
    }

    const requestedEffort = params.acpReasoningEffort?.trim();
    let appliedEffort: string | undefined;
    if (requestedEffort) {
      const effortOpt = findAcpConfigOption(configOptions, ['thought_level', 'effort', 'reasoning', 'reasoning_effort']);
      if (!effortOpt) {
        throw new Error(`${this.displayName} 未暴露思考强度配置项，无法设置 ${requestedEffort}。`);
      }
      const targetEffort = resolveAcpConfigOptionValue(effortOpt, requestedEffort);
      if (!targetEffort) {
        const available = Array.isArray(effortOpt.options)
          ? effortOpt.options.map((o) => String(asRecord(o).value || '')).filter(Boolean).join(' / ')
          : '';
        throw new Error(`${this.displayName} 不支持思考强度 ${requestedEffort}${available ? `（可选：${available}）` : ''}。`);
      }
      if (effortOpt.currentValue !== targetEffort) {
        const updated = await rpc.request<Record<string, unknown>>('session/set_config_option', {
          sessionId: session.nativeSessionId,
          configId: effortOpt.id,
          value: targetEffort,
        });
        if (Array.isArray(updated.configOptions)) {
          configOptions = updated.configOptions as Array<Record<string, unknown>>;
        } else {
          effortOpt.currentValue = targetEffort;
        }
      }
      appliedEffort = targetEffort;
    }

    const requestedMode = params.acpMode?.trim();
    let appliedModeId: string | undefined;
    if (requestedMode) {
      const lowered = requestedMode.toLowerCase();
      const isYolo = lowered === 'yolo' || lowered === 'auto_allow' || lowered === 'bypass_permissions' || lowered === 'dangerously_skip_permissions';
      const isNormal = lowered === 'normal' || lowered === 'prompt';
      const modeChoices = extractAcpModeChoices(configOptions, modes);
      const modeOpt = findAcpConfigOption(configOptions, ['mode']);
      const candidates = isYolo
        ? [requestedMode, 'yolo', 'bypassPermissions', 'bypass_permissions', 'dangerously_skip_permissions', 'dontAsk']
        : isNormal
          ? ['default', 'normal']
          : [requestedMode];
      let matched: { id: string; name?: string } | undefined;
      for (const candidate of candidates) {
        matched = modeChoices.find((m) => m.id.toLowerCase() === candidate.toLowerCase())
          || modeChoices.find((m) => (m.name || '').toLowerCase() === candidate.toLowerCase());
        if (matched) break;
      }
      if (matched) {
        if (modeOpt) {
          if (modeOpt.currentValue !== matched.id) {
            const updated = await rpc.request<Record<string, unknown>>('session/set_config_option', {
              sessionId: session.nativeSessionId,
              configId: modeOpt.id,
              value: matched.id,
            });
            if (Array.isArray(updated.configOptions)) {
              configOptions = updated.configOptions as Array<Record<string, unknown>>;
            }
          }
        } else {
          await rpc.request('session/set_mode', {
            sessionId: session.nativeSessionId,
            modeId: matched.id,
          });
          modes = { ...(modes || {}), currentModeId: matched.id };
        }
        appliedModeId = matched.id;
      } else if (!isYolo && !isNormal) {
        throw new Error(`${this.displayName} 不支持模式 ${requestedMode}${modeChoices.length ? `（可选：${modeChoices.map((m) => m.id).join(' / ')}）` : '（当前仅提供保底审批策略 normal/yolo）'}。`);
      }
    }

    return {
      appliedModel: appliedModel || displayedModelFromAcpConfigOptions(configOptions),
      appliedEffort,
      approvalPolicy,
      modeId: appliedModeId,
      configOptions,
    };
  }

  formatError(error: unknown): string {
    const raw = error instanceof Error ? error.message : String(error);
    if (isAcpAuthRequiredError(error)) {
      const methods = this.agent.probeSnapshot?.authMethods || [];
      const methodHint = methods.length
        ? `（可选认证方式：${methods.map((m) => m.name || m.id).join(' / ')}）`
        : '';
      return `${raw}${methodHint} — 请先在终端登录 ${this.displayName} 或通过 /acp env ${this.agent.id} KEY=VALUE 配置凭据后重试。`;
    }
    return raw;
  }
}
