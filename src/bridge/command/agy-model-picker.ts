import { createConfigService } from '../../configuration/service.js';
import type { BridgeSession, ChannelAddress, OutboundRichCard } from '../../domain/index.js';
import type { AgyModelInfo } from '../../runtime/agy/models.js';
import { buildCommandCallbackData } from './callbacks.js';

export const AGY_MODEL_REFRESH_ARG = '--refresh';

export function sessionAgyModelOverride(sessionId: string): string | undefined {
  const resolved = createConfigService({ migrate: false }).resolve('runtime.agy.model', {
    kind: 'session',
    sessionId,
  });
  return resolved.source === 'session' && typeof resolved.value === 'string' && resolved.value.trim()
    ? resolved.value.trim()
    : undefined;
}

export function sessionAcpModelOverride(sessionId: string): string | undefined {
  const resolved = createConfigService({ migrate: false }).resolve('runtime.acp.model', {
    kind: 'session',
    sessionId,
  });
  return resolved.source === 'session' && typeof resolved.value === 'string' && resolved.value.trim()
    ? resolved.value.trim()
    : undefined;
}

export function formatAgyModelDisplay(
  modelId: string | undefined,
  models: readonly AgyModelInfo[],
): string {
  const normalized = modelId?.trim();
  if (!normalized) return '未设置覆盖（跟随默认）';
  const matched = models.find((model) => model.id.toLowerCase() === normalized.toLowerCase());
  return matched && matched.name !== matched.id
    ? `${matched.name} (${matched.id})`
    : normalized;
}

function agySelectionCommand(
  value: string,
  target: 'session' | 'global',
  targetRuntime?: 'agy',
): string {
  if (target === 'global') return `/set agyDefaultModel ${value}`;
  return targetRuntime === 'agy' ? `/model --runtime agy ${value}` : `/model ${value}`;
}

export function attachAgyModelPickerControls(options: {
  card: OutboundRichCard;
  models: readonly AgyModelInfo[];
  target: 'session' | 'global';
  selectedModelId?: string;
  scopeSessionId?: string;
  configuredLabel: string;
  controlIdPrefix: string;
  targetRuntime?: 'agy';
}): { card: OutboundRichCard; selectedModelId?: string } {
  const normalizedSelected = options.selectedModelId?.trim() || undefined;
  const matchedSelected = normalizedSelected
    ? options.models.find((model) => model.id.toLowerCase() === normalizedSelected.toLowerCase())
    : undefined;
  const callback = (command: string) => buildCommandCallbackData(command, options.scopeSessionId);
  const defaultCallbackData = callback(agySelectionCommand('default', options.target, options.targetRuntime));
  const selectedCallbackData = matchedSelected
    ? callback(agySelectionCommand(matchedSelected.id, options.target, options.targetRuntime))
    : !normalizedSelected
      ? defaultCallbackData
      : undefined;

  const modelSelect = options.models.length > 0
    ? {
        id: `${options.controlIdPrefix}_model`,
        placeholder: `选择 Antigravity 模型（共 ${options.models.length} 项）`,
        selectedCallbackData,
        options: [
          {
            text: '跟随默认（清除覆盖） · default',
            callbackData: defaultCallbackData,
          },
          ...options.models.map((model) => ({
            text: `${model.name}${model.isDefault ? '（默认）' : ''} · ${model.id}`,
            callbackData: callback(agySelectionCommand(model.id, options.target, options.targetRuntime)),
          })),
        ],
      }
    : undefined;

  const form = options.card.form && modelSelect
    ? {
        ...options.card.form,
        extraInputs: options.card.form.extraInputs?.filter((input) => input.elementId !== 'agyDefaultModel'),
      }
    : options.card.form;

  return {
    selectedModelId: matchedSelected?.id || normalizedSelected,
    card: {
      ...options.card,
      subtitle: `${options.card.subtitle || ''} · Antigravity 模型目录 ${options.models.length} 项`.replace(/^ · /u, ''),
      selects: [...(options.card.selects || []), ...(modelSelect ? [modelSelect] : [])],
      sections: [
        ...options.card.sections,
        {
          fields: [
            [options.configuredLabel, formatAgyModelDisplay(normalizedSelected, options.models)],
          ],
        },
      ],
      ...(form ? { form } : {}),
      footer: [
        ...(options.card.footer || []),
        '选择后写入配置；下一轮发消息时 Antigravity ACP 会通过 session/set_config_option 自动切换模型。',
      ],
    },
  };
}

export function buildAgyModelPickerCard(options: {
  session: BridgeSession;
  address: ChannelAddress;
  models: readonly AgyModelInfo[];
  effectiveModel?: string;
  scopeSessionId?: string;
  targetRuntime?: 'agy';
}): { card: OutboundRichCard; selectedModelId?: string } {
  const override = sessionAgyModelOverride(options.session.id);
  const scopeSessionId = options.scopeSessionId || options.session.id;
  const refreshCommand = options.targetRuntime === 'agy'
    ? `/model --runtime agy ${AGY_MODEL_REFRESH_ARG}`
    : `/model ${AGY_MODEL_REFRESH_ARG}`;
  const effectiveLabel = formatAgyModelDisplay(override || options.effectiveModel, options.models);
  const lines = options.models.map((model) => (
    `- **${model.name}**${model.isDefault ? '（默认）' : ''} · \`${model.id}\`${model.description ? ` — ${model.description}` : ''}`
  ));

  const base: OutboundRichCard = {
    title: 'Antigravity 模型选择',
    template: 'blue',
    sections: [
      ...(override || !options.effectiveModel
        ? []
        : [{ fields: [['当前生效模型', effectiveLabel] as [string, string]] }]),
      ...(lines.length > 0 ? [{ markdown: `**可用模型**\n\n${lines.join('\n')}` }] : []),
    ],
    actions: [[{
      text: '刷新列表',
      callbackData: buildCommandCallbackData(refreshCommand, scopeSessionId),
    }]],
    updateKey: `agy-model-picker:${options.address.channelType}:${options.address.chatId}`,
    updateTtlMs: null,
  };

  return attachAgyModelPickerControls({
    card: base,
    models: options.models,
    target: 'session',
    selectedModelId: override,
    scopeSessionId,
    configuredLabel: '当前会话配置',
    controlIdPrefix: 'agy_model_command',
    targetRuntime: options.targetRuntime,
  });
}

export interface GenericAcpModelChoice {
  id: string;
  name: string;
  description?: string;
}

export function buildGenericAcpModelPickerCard(options: {
  agentId: string;
  agentName: string;
  session: BridgeSession;
  address: ChannelAddress;
  models: readonly GenericAcpModelChoice[];
  effectiveModel?: string;
  scopeSessionId?: string;
}): OutboundRichCard {
  const override = sessionAcpModelOverride(options.session.id);
  const scopeSessionId = options.scopeSessionId || options.session.id;
  const callback = (command: string) => buildCommandCallbackData(command, scopeSessionId);
  const defaultCallbackData = callback('/model default');
  const matched = override
    ? options.models.find((m) => m.id.toLowerCase() === override.toLowerCase())
    : undefined;
  return {
    title: `${options.agentName || options.agentId} 模型选择`,
    subtitle: `已探测模型目录 ${options.models.length} 项`,
    template: 'blue',
    sections: [
      {
        fields: [
          ['当前会话配置', override || '跟随默认'],
          ...(options.effectiveModel ? [['当前生效模型', options.effectiveModel] as [string, string]] : []),
        ],
      },
      {
        markdown: options.models.map((m) => `- **${m.name}** · \`${m.id}\`${m.description ? ` — ${m.description}` : ''}`).join('\n'),
      },
    ],
    selects: options.models.length > 0
      ? [{
          id: 'acp_model_command_model',
          placeholder: `选择 ${options.agentName || options.agentId} 模型`,
          selectedCallbackData: matched ? callback(`/model ${matched.id}`) : !override ? defaultCallbackData : undefined,
          options: [
            { text: '跟随默认（清除覆盖） · default', callbackData: defaultCallbackData },
            ...options.models.map((m) => ({
              text: `${m.name} · ${m.id}`,
              callbackData: callback(`/model ${m.id}`),
            })),
          ],
        }]
      : undefined,
    updateKey: `acp-model-picker:${options.address.channelType}:${options.address.chatId}`,
    updateTtlMs: null,
  };
}
