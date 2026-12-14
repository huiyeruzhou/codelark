import path from 'node:path';
import type { AgyMode } from '../../domain/session.js';
import type { StreamChatParams } from '../contracts.js';
import { prepareTextAttachmentPrompt } from '../local-attachments.js';
import type { AcpApprovalPolicy, AcpPendingServerRequest } from '../acp/host-protocol.js';
import {
  displayedModelFromAcpConfigOptions,
  findAcpConfigOption,
  resolveAcpConfigOptionValue,
  type AcpLaunchSpec,
  type AcpOptionSyncResult,
  type AcpPluginProviderContext,
  type AcpPluginRpcCaller,
  type AcpRuntimePlugin,
  type AcpServerRequestHelpers,
} from '../acp/plugin.js';
import { isAcpAuthRequiredError } from '../acp/probe.js';
import { resolveAgyExecutable } from './executable.js';

export type AgyAcpModeId = 'default' | 'accept-edits' | 'auto' | 'plan';

export function agyModeToAcpModeId(mode?: AgyMode): AgyAcpModeId {
  if (mode === 'accept-edits') return 'accept-edits';
  if (mode === 'auto') return 'auto';
  if (mode === 'plan') return 'plan';
  return 'default';
}

function asRecord(value: unknown): Record<string, any> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, any>)
    : {};
}

export class AgyAcpPlugin implements AcpRuntimePlugin {
  readonly id = 'agy';
  readonly sessionRuntimeKey = 'agy';
  readonly displayName = 'Antigravity (agy)';
  readonly steerMode = 'concurrent_prompt' as const;
  readonly hostProfile = 'generic';

  resolveNativeSessionId(params: StreamChatParams): string | undefined {
    return params.agySessionId?.trim() || undefined;
  }

  resolvePromptText(params: StreamChatParams): string {
    return prepareTextAttachmentPrompt(params);
  }

  resolveApprovalPolicy(params: StreamChatParams): AcpApprovalPolicy {
    return params.agyMode === 'yolo' ? 'auto_allow' : 'prompt';
  }

  buildLaunchSpec(params: StreamChatParams, ctx: AcpPluginProviderContext): AcpLaunchSpec {
    const cwd = path.resolve(params.workingDirectory || process.cwd());
    const model = params.model?.trim() || '';
    const effort = params.agyReasoningEffort?.trim() || '';
    const mode = params.agyMode?.trim() || 'normal';
    const isYolo = mode === 'yolo';
    return {
      executable: ctx.executable || resolveAgyExecutable(ctx.env),
      args: [
        'acp',
        '--process-per-session',
        ...(isYolo ? ['--dangerously-skip-permissions'] : []),
        ...(ctx.args || []),
      ],
      cwd,
      ...(ctx.env ? { env: ctx.env as Record<string, string | undefined> } : {}),
      requestTimeoutMs: ctx.requestTimeoutMs ?? 60_000,
      hostProfile: this.hostProfile,
      label: this.displayName,
      fingerprint: {
        cwd,
        nativeId: this.resolveNativeSessionId(params) || '',
        yolo: isYolo,
        model,
        effort,
      },
      initializeParams: {
        protocolVersion: 1,
        clientInfo: { name: 'codelark', version: '0.6.0' },
      },
      requireLoadCapability: true,
      loadUnsupportedMessage: '当前 Antigravity CLI (agy) 版本不支持恢复会话，未创建替代会话。',
      duplicateNativeMessage: '这个 Antigravity 会话已有执行者，未启动第二个进程。',
      missingNativeIdMessage: 'Antigravity (agy) 未返回原生会话 ID。',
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
        throw new Error(`当前 Antigravity 会话未提供模型列表，无法切换为 ${requestedModel}。`);
      }
      const targetModel = resolveAcpConfigOptionValue(modelOpt, requestedModel);
      if (!targetModel) {
        const available = Array.isArray(modelOpt.options)
          ? modelOpt.options.map((o) => String(asRecord(o).value || '')).filter(Boolean).join(' / ')
          : '';
        throw new Error(`当前 Antigravity 账号不支持模型 ${requestedModel}${available ? `（可选：${available}）` : ''}，未提交输入。`);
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

    const requestedEffort = params.agyReasoningEffort?.trim();
    let appliedEffort: string | undefined;
    if (requestedEffort) {
      const effortOpt = findAcpConfigOption(configOptions, ['thought_level', 'effort', 'reasoning', 'reasoning_effort']);
      if (!effortOpt) {
        throw new Error(`当前 Antigravity 模型不支持思考强度 ${requestedEffort}，未提交输入。`);
      }
      const targetEffort = resolveAcpConfigOptionValue(effortOpt, requestedEffort);
      if (!targetEffort) {
        const available = Array.isArray(effortOpt.options)
          ? effortOpt.options.map((o) => String(asRecord(o).value || '')).filter(Boolean).join(' / ')
          : '';
        throw new Error(`当前 Antigravity 模型不支持思考强度 ${requestedEffort}${available ? `（可选：${available}）` : ''}，未提交输入。`);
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

    const targetModeId = agyModeToAcpModeId(params.agyMode);
    if (params.agyMode && params.agyMode !== 'yolo') {
      const modeOpt = findAcpConfigOption(configOptions, ['mode']);
      if (modeOpt) {
        const resolvedMode = resolveAcpConfigOptionValue(modeOpt, targetModeId) || targetModeId;
        if (modeOpt.currentValue !== resolvedMode) {
          const updated = await rpc.request<Record<string, unknown>>('session/set_config_option', {
            sessionId: session.nativeSessionId,
            configId: modeOpt.id,
            value: resolvedMode,
          });
          if (Array.isArray(updated.configOptions)) {
            configOptions = updated.configOptions as Array<Record<string, unknown>>;
          }
        }
      } else if (modes?.currentModeId !== targetModeId) {
        await rpc.request('session/set_mode', {
          sessionId: session.nativeSessionId,
          modeId: targetModeId,
        });
        modes = { ...(modes || {}), currentModeId: targetModeId };
      }
    }

    return {
      appliedModel: appliedModel || displayedModelFromAcpConfigOptions(configOptions),
      appliedEffort,
      approvalPolicy,
      modeId: targetModeId,
      configOptions,
    };
  }

  async handleServerRequest(
    request: AcpPendingServerRequest,
    helpers: AcpServerRequestHelpers,
  ): Promise<boolean> {
    if (request.method !== 'elicitation/create' && request.method !== 'session/request_elicitation') {
      return false;
    }
    const payload = asRecord(request.params);
    helpers.markAccepted();
    const message = typeof payload.message === 'string' && payload.message.trim()
      ? payload.message.trim()
      : 'Antigravity 需要补充输入或确认';
    const resolution = await helpers.waitPermission(message, payload);
    if (resolution.behavior !== 'allow') {
      helpers.respond({ action: 'cancel' });
      return true;
    }
    helpers.respond({
      action: 'accept',
      ...(resolution.message ? { content: { text: resolution.message } } : {}),
    });
    return true;
  }

  formatError(error: unknown): string {
    const raw = error instanceof Error ? error.message : String(error);
    if (isAcpAuthRequiredError(error)) {
      return `${raw}（请先在终端运行 \`agy acp --login\` 或配置环境变量 \`GEMINI_API_KEY\` 完成 Google Antigravity 认证）`;
    }
    if (/ENOENT|spawn agy/i.test(raw)) {
      return `${raw}（未找到 \`agy\` 可执行文件；可安装 Antigravity CLI 至 ~/.local/bin/agy 或设置 CODELARK_AGY_EXECUTABLE）`;
    }
    return raw;
  }
}
