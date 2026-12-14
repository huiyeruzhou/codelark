import fs from 'node:fs';

import { isCliOnlyCodexModel, readConfiguredCodexModel } from '../../runtime/codex/models.js';
import {
  parseClaudeReasoningEffort,
  type ClaudeReasoningEffort,
  type CodexReasoningEffort,
} from '../../runtime/options.js';
import { createConfigService } from '../../configuration/service.js';
import { parseSandboxMode, type RuntimeSandboxMode } from '../../runtime/options.js';
import * as router from '../session/channel-router.js';
import {
  normalizeReasoningEffort,
} from './aliases.js';
import {
  buildCommandFields,
  formatReasoningEffort,
  minimalReasoningWebSearchWarning,
} from './presentation.js';
import {
  formatDisplayedModel,
  getAvailableModelChoicesText,
  getSelectableCodexModel,
  hasSessionCodexNetworkAccessOverride,
  hasSessionCodexSandboxOverride,
  resolveCodexInvocationModel,
  resolveDisplayedModel,
  resolveClaudeRuntimeConfig,
  resolveEffectiveCodexProvider,
  resolveEffectiveNetworkAccess,
  resolveEffectiveReasoningEffort,
  resolveEffectiveSandboxMode,
  resolveKimiRuntimeConfig,
  resolveCursorRuntimeConfig,
  resolveZcodeRuntimeConfig,
  resolveDoubaoRuntimeConfig,
  resolveAgyRuntimeConfig,
  resolveAcpRuntimeConfig,
  resolveSessionWorkingDirectoryPath,
} from '../session/support.js';
import type { BridgeSession, BridgeStore } from '../../domain/index.js';
import type { AgyMode, AgyReasoningEffort, CursorReasoningEffort, DoubaoMode, DoubaoReasoningEffort, KimiThinkingMode, ZcodeMode } from '../../domain/session.js';
import { listDoubaoModels, resolveDoubaoModelChoice, type DoubaoModelInfo } from '../../runtime/doubao/models.js';
import {
  buildDoubaoModelPickerCard,
  DOUBAO_MODEL_REFRESH_ARG,
  formatDoubaoModelDisplay,
} from './doubao-model-picker.js';
import { listAgyModels, resolveAgyModelChoice, type AgyModelInfo } from '../../runtime/agy/models.js';
import {
  AGY_MODEL_REFRESH_ARG,
  buildAgyModelPickerCard,
  buildGenericAcpModelPickerCard,
  formatAgyModelDisplay,
} from './agy-model-picker.js';
import { getRegisteredAcpAgent, listRegisteredAcpAgents } from '../../runtime/acp/registry.js';
import { findAcpConfigOption } from '../../runtime/acp/plugin.js';
import { switchChatToAcpAgent } from './acp.js';
import { parseMode } from '../../shared/security/validators.js';
import {
  getSessionActiveRuntime,
  getSessionAcpAgentId,
  getSessionClaudeModel,
  getSessionCodexThreadId,
  getSessionCursorSessionId,
  getSessionWorkingDirectory,
} from '../../domain/session-runtime.js';
import { getGlobalCodexModel } from '../session/global-config.js';
import type { ChannelChat, InboundMessage } from '../../domain/index.js';
import { requestDirectoryCreation } from './directory-confirmation.js';
import type { OutboundRichCard } from '../../domain/index.js';
import { listCursorAvailableModels, type CursorAvailableModel } from '../../runtime/cursor/models.js';
import { getCursorDesktopModels, setCursorDesktopModel, CursorDesktopModelControlUnavailable } from '../../runtime/cursor/desktop-bridge-client.js';
import {
  attachCursorDesktopModelNotice,
  buildCursorModelPickerCard,
  CURSOR_DESKTOP_MODEL_CONTROL_NOTICE,
  parseCursorModelPickerArgs,
} from './cursor-model-picker.js';
import { resolveCursorCapabilities } from '../session/cursor-transport.js';
import {
  buildRuntimeSwitchWhileRunningResponse,
  createRuntimeSessionForChat,
  formatSessionCodexProvider,
  formatSessionMode,
  formatSessionRuntimeMode,
  isTuiProviderSession,
  mappedRuntimeSessionId,
  scheduleMirrorSubscriptionsBestEffort,
  sessionHasActiveRuntimeTurn,
  type RuntimeName,
} from './runtime-session.js';
import type { RuntimeSettingsCommandDeps } from './runtime-bootstrap.js';

export {
  bootstrapCodexThreadLocally,
  bootstrapCodexThreadWithSdk,
  _testOnlyRuntimeSettings,
  type BootstrapCodexThreadParams,
  type RuntimeSettingsCommandDeps,
} from './runtime-bootstrap.js';
export { handleProviderCommand } from './provider-settings.js';
export {
  formatSessionCodexProvider,
  formatSessionClaudeProvider,
  formatSessionMode,
  resolveLocalCodexThreadId,
} from './runtime-session.js';

const MODE_OPTIONS_TEXT = '可选：`normal`（普通执行，默认） `yolo`（YOLO模式：允许 agent 无需审批绕过沙箱）。';
const RUNTIME_OPTIONS_TEXT = '可选：`codex`（OpenAI Codex，默认） `claude`（Claude Code） `kimi`（Kimi Code） `cursor`（Cursor Agent） `zcode`（ZCode） `doubao`（Doubao CLI） `agy`（Google Antigravity），以及通过 `/acp` 注册的自定义 ACP 框架 ID。`/provider` 选择使用何种方式运行 agent，不切换 runtime。';
const REASONING_OPTIONS_TEXT = '可选：`1=minimal` `2=low` `3=medium` `4=high` `5=xhigh` `6=max` `7=ultra`；`m=max`，`u=ultra`。';
const CLAUDE_REASONING_OPTIONS_TEXT = '可选：`1=low` `2=medium` `3=high` `4=xhigh` `5=max`；`m` 等同于 `max`，`minimal` 会映射为 Claude Code `low`。';
const KIMI_THINKING_OPTIONS_TEXT = 'Kimi Code 只支持 Thinking 开关：`on`、`off`、`default`；`high` 等同于 `on`。';
const CURSOR_REASONING_OPTIONS_TEXT = 'Cursor 的 effort 是模型参数，可选：`low`、`medium`、`high`、`xhigh`、`max`；实际可用值由所选模型和账号决定。';
const DOUBAO_REASONING_OPTIONS_TEXT = 'Doubao 思考级别可选：`none`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max` 或 `default`；ACP 会话会在下一轮自动热更新。';
const AGY_REASONING_OPTIONS_TEXT = 'Antigravity (agy) 思考强度可选：`minimal`、`low`、`medium`、`high` 或 `default`；ACP 会话会在下一轮自动热更新。';
const ACP_REASONING_OPTIONS_TEXT = '动态 ACP 思考强度可选：`minimal`、`low`、`medium`、`high`、`xhigh`、`max` 或 `default`（若目标框架暴露 `thought_level`/`effort` 将自动同步，否则在启动/执行时提示）。';
const SANDBOX_OPTIONS_TEXT = '可选：`read-only` `workspace-write` `danger-full-access` `default`（回到全局默认）';
const NETWORK_OPTIONS_TEXT = '可选：`on`/`true` 开启网络，`off`/`false` 关闭网络，`default` 回到全局默认。';
const CLAUDE_PTY_RUNTIME_UPDATE_NOTE = '已保存为当前会话的 Claude Code 启动配置；如果 Claude Code pty 已经启动，不会向运行中的 TUI 注入切换命令，下一条普通消息会按新参数启动或重启 Claude Code pty。';
const CODEX_RUNTIME_UPDATE_NOTE = '配置已保存；修改从下一轮 Codex 请求开始生效，当前任务继续使用原配置。';
const CODEX_APP_SERVER_UPDATE_NOTE = '修改从下一次由 IM 发起的新轮次（turn）开始生效；当前活动轮次及其运行中追加保持原设置。';

function hasBoundCodexAppServer(session: BridgeSession | null | undefined): boolean {
  return Boolean(session?.runtime?.codex?.appServerEndpoint);
}

function codexRuntimeUpdateNotes(
  session: BridgeSession | null | undefined,
  binding?: ChannelChat | null,
  notes: string[] = [],
): string[] {
  if (hasBoundCodexAppServer(session)) return [...notes, CODEX_APP_SERVER_UPDATE_NOTE];
  const result = [...notes, CODEX_RUNTIME_UPDATE_NOTE];
  if (!isTuiProviderSession(session, binding)) return result;
  result.push(
    '当前是 Codex TUI Provider：配置已保存到当前会话，但不会影响已经启动的 Codex TUI 终端。',
    '发送 `/p tmux`，确认“结束并重启”后，新设置会用于重启的 Codex TUI。',
  );
  return result;
}

function codexRuntimeUpdateTitle(
  session: BridgeSession | null | undefined,
  binding: ChannelChat | null | undefined,
  baseTitle: string,
): string {
  if (hasBoundCodexAppServer(session) || !isTuiProviderSession(session, binding)) return baseTitle;
  const provider = resolveEffectiveCodexProvider(session, binding);
  return `${baseTitle}，请输入/p ${provider}重启生效`;
}

function resolveCommandCodexModel(
  binding: ChannelChat | null | undefined,
  session: BridgeSession | null | undefined,
): string {
  const threadId = getSessionCodexThreadId(session);
  return resolveCodexInvocationModel(binding, session, { resuming: Boolean(threadId) })
    || (threadId
      ? 'thread'
      : resolveDisplayedModel(binding, session, getGlobalCodexModel(), readConfiguredCodexModel()));
}

function parseClaudeReasoningCommandArg(raw: string): ClaudeReasoningEffort | undefined {
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'minimal') return 'low';
  return parseClaudeReasoningEffort(normalized);
}

function parseKimiThinkingCommandArg(raw: string): Exclude<KimiThinkingMode, 'default'> | undefined {
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'on' || normalized === 'true' || normalized === '1' || normalized === 'high') return 'on';
  if (normalized === 'off' || normalized === 'false' || normalized === '0') return 'off';
  return undefined;
}

function parseCursorReasoningCommandArg(raw: string): CursorReasoningEffort | undefined {
  const normalized = raw.trim().toLowerCase();
  return ['low', 'medium', 'high', 'xhigh', 'max'].includes(normalized)
    ? normalized as CursorReasoningEffort
    : undefined;
}

function parseDoubaoReasoningCommandArg(raw: string): DoubaoReasoningEffort | undefined {
  const normalized = raw.trim().toLowerCase();
  return ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(normalized)
    ? normalized as DoubaoReasoningEffort
    : undefined;
}

function parseAgyReasoningCommandArg(raw: string): AgyReasoningEffort | undefined {
  const normalized = raw.trim().toLowerCase();
  return ['minimal', 'low', 'medium', 'high'].includes(normalized)
    ? normalized as AgyReasoningEffort
    : undefined;
}

function setSessionCodexReasoningToml(sessionId: string, reasoningEffort: CodexReasoningEffort): void {
  createConfigService({ migrate: false }).set(
    { kind: 'session', sessionId },
    { runtime: { codex: { reasoningEffort } } },
  );
}

function clearSessionCodexReasoningToml(sessionId: string): void {
  createConfigService({ migrate: false }).unset(
    { kind: 'session', sessionId },
    'runtime.codex.reasoningEffort',
  );
}

function setSessionClaudeReasoningToml(
  sessionId: string,
  reasoningEffort: ClaudeReasoningEffort,
): void {
  createConfigService({ migrate: false }).set(
    { kind: 'session', sessionId },
    { runtime: { claude: { reasoningEffort } } },
  );
}

function clearSessionClaudeReasoningToml(sessionId: string): void {
  createConfigService({ migrate: false }).unset(
    { kind: 'session', sessionId },
    'runtime.claude.reasoningEffort',
  );
}

function setSessionKimiThinkingToml(sessionId: string, thinkingMode: Exclude<KimiThinkingMode, 'default'>): void {
  createConfigService({ migrate: false }).set(
    { kind: 'session', sessionId },
    { runtime: { kimi: { thinkingMode } } },
  );
}

function clearSessionKimiThinkingToml(sessionId: string): void {
  createConfigService({ migrate: false }).unset(
    { kind: 'session', sessionId },
    'runtime.kimi.thinkingMode',
  );
}

function setSessionCursorReasoningToml(sessionId: string, reasoningEffort: CursorReasoningEffort): void {
  createConfigService({ migrate: false }).set(
    { kind: 'session', sessionId },
    { runtime: { cursor: { reasoningEffort } } },
  );
}

function clearSessionCursorReasoningToml(sessionId: string): void {
  createConfigService({ migrate: false }).unset(
    { kind: 'session', sessionId },
    'runtime.cursor.reasoningEffort',
  );
}

function setSessionCodexSandboxToml(sessionId: string, sandboxMode: RuntimeSandboxMode): void {
  createConfigService({ migrate: false }).set(
    { kind: 'session', sessionId },
    { runtime: { codex: { sandboxMode } } },
  );
}

function clearSessionCodexSandboxToml(sessionId: string): void {
  createConfigService({ migrate: false }).unset(
    { kind: 'session', sessionId },
    'runtime.codex.sandboxMode',
  );
}

function setSessionCodexNetworkAccessToml(sessionId: string, networkAccess: boolean): void {
  createConfigService({ migrate: false }).set(
    { kind: 'session', sessionId },
    { runtime: { codex: { networkAccess } } },
  );
}

function clearSessionCodexNetworkAccessToml(sessionId: string): void {
  createConfigService({ migrate: false }).unset(
    { kind: 'session', sessionId },
    'runtime.codex.networkAccess',
  );
}

function setSessionCodexYoloModeToml(sessionId: string, mode: 'normal' | 'yolo'): void {
  createConfigService({ migrate: false }).set(
    { kind: 'session', sessionId },
    { runtime: { codex: { yoloMode: mode === 'yolo' ? 'on' : 'off' } } },
  );
}

function setSessionClaudeYoloModeToml(sessionId: string, mode: 'normal' | 'yolo'): void {
  createConfigService({ migrate: false }).set(
    { kind: 'session', sessionId },
    { runtime: { claude: { yoloMode: mode === 'yolo' ? 'on' : 'off' } } },
  );
}

function setSessionCodexModelToml(sessionId: string, model: string): void {
  createConfigService({ migrate: false }).set(
    { kind: 'session', sessionId },
    { runtime: { codex: { model } } },
  );
}

function clearSessionCodexModelToml(sessionId: string): void {
  createConfigService({ migrate: false }).unset(
    { kind: 'session', sessionId },
    'runtime.codex.model',
  );
}

function setSessionClaudeModelToml(sessionId: string, model: string): void {
  createConfigService({ migrate: false }).set(
    { kind: 'session', sessionId },
    { runtime: { claude: { model } } },
  );
}

function clearSessionClaudeModelToml(sessionId: string): void {
  createConfigService({ migrate: false }).unset(
    { kind: 'session', sessionId },
    'runtime.claude.model',
  );
}

function setSessionKimiModelToml(sessionId: string, model: string): void {
  createConfigService({ migrate: false }).set(
    { kind: 'session', sessionId },
    { runtime: { kimi: { model } } },
  );
}

function setSessionCursorModelToml(sessionId: string, model: string): void {
  createConfigService({ migrate: false }).set(
    { kind: 'session', sessionId },
    { runtime: { cursor: { model } } },
  );
}

function clearSessionCursorModelToml(sessionId: string): void {
  createConfigService({ migrate: false }).unset(
    { kind: 'session', sessionId },
    'runtime.cursor.model',
  );
}

function setSessionCursorForceToml(sessionId: string, force: boolean): void {
  createConfigService({ migrate: false }).set(
    { kind: 'session', sessionId },
    { runtime: { cursor: { force } } },
  );
}

function setSessionZcodeModelToml(sessionId: string, model: string): void {
  createConfigService({ migrate: false }).set(
    { kind: 'session', sessionId },
    { runtime: { zcode: { model } } },
  );
}

function clearSessionZcodeModelToml(sessionId: string): void {
  createConfigService({ migrate: false }).unset(
    { kind: 'session', sessionId },
    'runtime.zcode.model',
  );
}

function setSessionZcodeModeToml(sessionId: string, mode: ZcodeMode): void {
  createConfigService({ migrate: false }).set(
    { kind: 'session', sessionId },
    { runtime: { zcode: { mode } } },
  );
}

function setSessionDoubaoModelToml(sessionId: string, model: string): void {
  createConfigService({ migrate: false }).set(
    { kind: 'session', sessionId },
    { runtime: { doubao: { model } } },
  );
}

function clearSessionDoubaoModelToml(sessionId: string): void {
  createConfigService({ migrate: false }).unset(
    { kind: 'session', sessionId },
    'runtime.doubao.model',
  );
}

function setSessionDoubaoModeToml(sessionId: string, mode: DoubaoMode): void {
  createConfigService({ migrate: false }).set(
    { kind: 'session', sessionId },
    { runtime: { doubao: { mode } } },
  );
}

function setSessionDoubaoReasoningToml(sessionId: string, reasoningEffort: DoubaoReasoningEffort): void {
  createConfigService({ migrate: false }).set(
    { kind: 'session', sessionId },
    { runtime: { doubao: { reasoningEffort } } },
  );
}

function clearSessionDoubaoReasoningToml(sessionId: string): void {
  createConfigService({ migrate: false }).unset(
    { kind: 'session', sessionId },
    'runtime.doubao.reasoningEffort',
  );
}

function setSessionAgyModelToml(sessionId: string, model: string): void {
  createConfigService({ migrate: false }).set(
    { kind: 'session', sessionId },
    { runtime: { agy: { model } } },
  );
}

function clearSessionAgyModelToml(sessionId: string): void {
  createConfigService({ migrate: false }).unset(
    { kind: 'session', sessionId },
    'runtime.agy.model',
  );
}

function setSessionAgyModeToml(sessionId: string, mode: AgyMode): void {
  createConfigService({ migrate: false }).set(
    { kind: 'session', sessionId },
    { runtime: { agy: { mode } } },
  );
}

function setSessionAgyReasoningToml(sessionId: string, reasoningEffort: AgyReasoningEffort): void {
  createConfigService({ migrate: false }).set(
    { kind: 'session', sessionId },
    { runtime: { agy: { reasoningEffort } } },
  );
}

function clearSessionAgyReasoningToml(sessionId: string): void {
  createConfigService({ migrate: false }).unset(
    { kind: 'session', sessionId },
    'runtime.agy.reasoningEffort',
  );
}

function setSessionAcpModelToml(sessionId: string, model: string): void {
  createConfigService({ migrate: false }).set(
    { kind: 'session', sessionId },
    { runtime: { acp: { model } } },
  );
}

function clearSessionAcpModelToml(sessionId: string): void {
  createConfigService({ migrate: false }).unset(
    { kind: 'session', sessionId },
    'runtime.acp.model',
  );
}

function setSessionAcpModeToml(sessionId: string, mode: string): void {
  createConfigService({ migrate: false }).set(
    { kind: 'session', sessionId },
    { runtime: { acp: { mode } } },
  );
}

function setSessionAcpReasoningToml(sessionId: string, reasoningEffort: string): void {
  createConfigService({ migrate: false }).set(
    { kind: 'session', sessionId },
    { runtime: { acp: { reasoningEffort } } },
  );
}

function clearSessionAcpReasoningToml(sessionId: string): void {
  createConfigService({ migrate: false }).unset(
    { kind: 'session', sessionId },
    'runtime.acp.reasoningEffort',
  );
}

function clearSessionKimiModelToml(sessionId: string): void {
  createConfigService({ migrate: false }).unset(
    { kind: 'session', sessionId },
    'runtime.kimi.model',
  );
}

function setSessionWorkspaceToml(sessionId: string, workspace: string): void {
  createConfigService({ migrate: false }).set(
    { kind: 'session', sessionId },
    { session: { workspace } },
  );
}

function parseNetworkAccessArg(raw: string): boolean | 'default' | null {
  const token = raw.trim().toLowerCase();
  if (!token) return null;
  if (token === 'default') return 'default';
  if (token === 'on' || token === 'true' || token === '1') {
    return true;
  }
  if (token === 'off' || token === 'false' || token === '0') {
    return false;
  }
  return null;
}

export function formatNetworkAccess(enabled: boolean): string {
  return enabled ? 'enabled' : 'disabled';
}

export function handleReasoningCommand(options: {
  args: string;
  binding: ChannelChat | null;
  store: BridgeStore;
  markdown: boolean;
}): string {
  if (!options.binding) {
    return '当前聊天还没有绑定会话。先发送消息创建会话，或先用 `/t 1` 接管本地会话。';
  }
  const session = options.store.getSession(options.binding.bridgeSessionId);
  if (!session) {
    return '当前会话不存在。';
  }
  const activeRuntime = getSessionActiveRuntime(session) || 'codex';
  if (activeRuntime === 'zcode') {
    return buildCommandFields(
      'ZCode 思考级别由模型管理',
      [['Runtime', 'zcode']],
      ['CodeLark 不映射 ZCode 的模型专属思考参数；可用 `//` 将 ZCode 原生 slash 命令原样发送到 TUI。'],
      options.markdown,
    );
  }
  if (activeRuntime === 'cursor' && resolveCursorCapabilities(session).modelConfiguration === 'external') {
    return CURSOR_DESKTOP_MODEL_CONTROL_NOTICE;
  }
  if (!options.args) {
    if (activeRuntime === 'agy') {
      const agyConfig = resolveAgyRuntimeConfig(session, options.binding);
      return buildCommandFields(
        '当前 Antigravity (agy) 思考级别',
        [['级别', agyConfig.reasoningEffort || 'default'], ['模型', agyConfig.model || 'default']],
        [AGY_REASONING_OPTIONS_TEXT],
        options.markdown,
      );
    }
    if (activeRuntime === 'acp') {
      const acpConfig = resolveAcpRuntimeConfig(session, options.binding);
      return buildCommandFields(
        '当前 ACP 思考级别',
        [['ACP ID', acpConfig.agentId || '-'], ['级别', acpConfig.reasoningEffort || 'default'], ['模型', acpConfig.model || 'default']],
        [ACP_REASONING_OPTIONS_TEXT],
        options.markdown,
      );
    }
    if (activeRuntime === 'doubao') {
      const doubaoConfig = resolveDoubaoRuntimeConfig(session, options.binding);
      return buildCommandFields(
        '当前 Doubao 思考级别',
        [['级别', doubaoConfig.reasoningEffort || 'default'], ['模型', doubaoConfig.model || 'default']],
        [DOUBAO_REASONING_OPTIONS_TEXT],
        options.markdown,
      );
    }
    if (activeRuntime === 'cursor') {
      const cursorConfig = resolveCursorRuntimeConfig(session, options.binding);
      return buildCommandFields(
        '当前 Cursor Agent 思考级别',
        [['级别', cursorConfig.reasoningEffort || 'default'], ['模型', cursorConfig.model || 'default']],
        [CURSOR_REASONING_OPTIONS_TEXT, 'CodeLark 会通过 Cursor ACP `session/set_config_option` 应用思考级别（`xhigh` 会自动兼容 `extra-high`）；部分模型已在模型名后缀自带档位。'],
        options.markdown,
      );
    }
    if (activeRuntime === 'kimi') {
      const kimiConfig = resolveKimiRuntimeConfig(session, options.binding);
      return buildCommandFields(
        '当前 Kimi Code Thinking 模式',
        [['模式', kimiConfig.thinkingMode]],
        [KIMI_THINKING_OPTIONS_TEXT, '发送 `/r on` 或 `/r off` 可覆盖 Kimi Code CLI 默认值。'],
        options.markdown,
      );
    }
    if (activeRuntime === 'claude') {
      const claudeConfig = resolveClaudeRuntimeConfig(session, options.binding);
      return buildCommandFields(
        '当前 Claude Code 思考级别',
        [['级别', claudeConfig.reasoningEffort || 'default']],
        [CLAUDE_REASONING_OPTIONS_TEXT, '发送 `/r max` 或 `/r high` 可保存给后续 Claude Code pty/tmux 启动。'],
        options.markdown,
      );
    }
    return buildCommandFields(
      '当前思考级别',
      [['级别', formatReasoningEffort(resolveEffectiveReasoningEffort(session, options.binding))]],
      [REASONING_OPTIONS_TEXT, '发送 `/r 6`、`/r max` 或 `/r ultra` 可切换。',
        ...(hasBoundCodexAppServer(session) ? [CODEX_APP_SERVER_UPDATE_NOTE] : [])],
      options.markdown,
    );
  }
  if (options.args.trim().toLowerCase() === 'default' || options.args.trim().toLowerCase() === 'reset') {
    if (activeRuntime === 'agy') {
      clearSessionAgyReasoningToml(session.id);
      return buildCommandFields(
        '已恢复默认 Antigravity 思考级别',
        [['级别', resolveAgyRuntimeConfig(options.store.getSession(session.id), options.binding).reasoningEffort || 'default']],
        ['当前会话已清除 Antigravity effort 覆盖值，后续将跟随全局或 CLI 默认值。'],
        options.markdown,
      );
    }
    if (activeRuntime === 'acp') {
      clearSessionAcpReasoningToml(session.id);
      return buildCommandFields(
        '已恢复默认 ACP 思考级别',
        [['级别', resolveAcpRuntimeConfig(options.store.getSession(session.id), options.binding).reasoningEffort || 'default']],
        ['当前会话已清除 ACP effort 覆盖值。'],
        options.markdown,
      );
    }
    if (activeRuntime === 'doubao') {
      clearSessionDoubaoReasoningToml(session.id);
      return buildCommandFields(
        '已恢复默认 Doubao 思考级别',
        [['级别', resolveDoubaoRuntimeConfig(options.store.getSession(session.id), options.binding).reasoningEffort || 'default']],
        ['当前会话已清除 Doubao effort 覆盖值，后续将跟随全局默认或 Doubao CLI 默认配置。'],
        options.markdown,
      );
    }
    if (activeRuntime === 'cursor') {
      clearSessionCursorReasoningToml(session.id);
      return buildCommandFields(
        '已恢复默认 Cursor Agent 思考级别',
        [['级别', resolveCursorRuntimeConfig(options.store.getSession(session.id), options.binding).reasoningEffort || 'default']],
        ['当前会话已清除 Cursor effort 覆盖值，下一轮发消息时 ACP 会恢复模型默认思考级别。'],
        options.markdown,
      );
    }
    if (activeRuntime === 'kimi') {
      clearSessionKimiThinkingToml(session.id);
      return buildCommandFields(
        '已恢复默认 Kimi Code Thinking 模式',
        [['模式', resolveKimiRuntimeConfig(options.store.getSession(session.id), options.binding).thinkingMode]],
        ['当前会话已清除 Kimi Thinking 覆盖值，后续启动会跟随全局 CodeLark 默认值；`default` 表示继续跟随 Kimi Code CLI 自身配置。'],
        options.markdown,
      );
    }
    if (activeRuntime === 'claude') {
      clearSessionClaudeReasoningToml(session.id);
      return buildCommandFields(
        '已恢复默认 Claude Code 思考级别',
        [['级别', 'default']],
        ['后续启动 Claude Code pty 时不再传 `--effort`，使用 Claude Code 默认值。', CLAUDE_PTY_RUNTIME_UPDATE_NOTE],
        options.markdown,
      );
    }
    clearSessionCodexReasoningToml(session.id);
    return buildCommandFields(
      '已恢复默认思考级别',
      [['级别', formatReasoningEffort(resolveEffectiveReasoningEffort(options.store.getSession(session.id)))]],
      ['当前 BridgeSession 已清除 Codex reasoning 覆盖值，后续请求会跟随全局 Codex 默认值。',
        hasBoundCodexAppServer(session) ? CODEX_APP_SERVER_UPDATE_NOTE : CODEX_RUNTIME_UPDATE_NOTE],
      options.markdown,
    );
  }
  if (activeRuntime === 'agy') {
    const agyReasoning = parseAgyReasoningCommandArg(options.args);
    if (!agyReasoning) {
      return buildCommandFields(
        'Antigravity 思考级别用法',
        [['命令', '`/reasoning minimal|low|medium|high|default`']],
        [AGY_REASONING_OPTIONS_TEXT],
        options.markdown,
      );
    }
    setSessionAgyReasoningToml(session.id, agyReasoning);
    return buildCommandFields(
      '已更新 Antigravity 思考级别',
      [['级别', agyReasoning], ['Provider', 'acp']],
      ['下一轮发消息时 Antigravity ACP 会通过 `session/set_config_option` 自动同步思考强度。'],
      options.markdown,
    );
  }
  if (activeRuntime === 'acp') {
    const requestedEffort = options.args.trim().toLowerCase();
    if (!['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(requestedEffort)) {
      return buildCommandFields(
        'ACP 思考级别用法',
        [['命令', '`/reasoning minimal|low|medium|high|xhigh|max|default`']],
        [ACP_REASONING_OPTIONS_TEXT],
        options.markdown,
      );
    }
    setSessionAcpReasoningToml(session.id, requestedEffort);
    return buildCommandFields(
      '已更新 ACP 思考级别',
      [['级别', requestedEffort], ['Provider', 'acp']],
      ['下一轮发消息时若目标 ACP 框架暴露思考强度配置项将自动同步；若未暴露则会给出明确提示。'],
      options.markdown,
    );
  }
  if (activeRuntime === 'doubao') {
    const doubaoReasoning = parseDoubaoReasoningCommandArg(options.args);
    if (!doubaoReasoning) {
      return buildCommandFields(
        'Doubao 思考级别用法',
        [['命令', '`/reasoning none|minimal|low|medium|high|xhigh|max|default`']],
        [DOUBAO_REASONING_OPTIONS_TEXT],
        options.markdown,
      );
    }
    setSessionDoubaoReasoningToml(session.id, doubaoReasoning);
    return buildCommandFields(
      '已更新 Doubao 思考级别',
      [['级别', doubaoReasoning], ['Provider', 'acp']],
      ['下一轮发消息时 Doubao ACP 会通过 `session/set_config_option` 自动热更新思考级别。'],
      options.markdown,
    );
  }
  if (activeRuntime === 'cursor') {
    const cursorReasoning = parseCursorReasoningCommandArg(options.args);
    if (!cursorReasoning) {
      return buildCommandFields(
        'Cursor Agent 思考级别用法',
        [['命令', '`/reasoning low|medium|high|xhigh|max|default`']],
        [CURSOR_REASONING_OPTIONS_TEXT],
        options.markdown,
      );
    }
    setSessionCursorReasoningToml(session.id, cursorReasoning);
    return buildCommandFields(
      '已更新 Cursor Agent 思考级别',
      [['级别', cursorReasoning]],
      [
        `下一轮发消息时 Cursor ACP 会通过 \`session/set_config_option\` 设置思考强度 \`${cursorReasoning}\`（\`xhigh\` 自动兼容 \`extra-high\`）；若所选模型不支持该档位（或仅支持思考开关）会明确报错。`,
      ],
      options.markdown,
    );
  }
  if (activeRuntime === 'kimi') {
    const thinkingMode = parseKimiThinkingCommandArg(options.args);
    if (!thinkingMode) {
      return buildCommandFields(
        'Kimi Code Thinking 模式用法',
        [['命令', '`/reasoning on|off|default`']],
        [KIMI_THINKING_OPTIONS_TEXT],
        options.markdown,
      );
    }
    setSessionKimiThinkingToml(session.id, thinkingMode);
    return buildCommandFields(
      '已更新 Kimi Code Thinking 模式',
      [['模式', thinkingMode]],
      [
        `后续启动 Kimi Code 时会传入 \`--${thinkingMode === 'on' ? '' : 'no-'}thinking\`。`,
        '如果 Kimi Code TUI 已启动，发送 `/p tmux`，确认“结束并重启”后生效。',
      ],
      options.markdown,
    );
  }
  if (activeRuntime === 'claude') {
    const claudeReasoning = parseClaudeReasoningCommandArg(options.args);
    if (!claudeReasoning) {
      return buildCommandFields(
        'Claude Code 思考级别用法',
        [['命令', '`/reasoning low|medium|high|xhigh|max|m`']],
        [CLAUDE_REASONING_OPTIONS_TEXT],
        options.markdown,
      );
    }
    setSessionClaudeReasoningToml(session.id, claudeReasoning);
    return buildCommandFields(
      '已更新 Claude Code 思考级别',
      [['级别', claudeReasoning]],
      [`后续启动 Claude Code pty 时会传入 \`--effort ${claudeReasoning}\`。`, CLAUDE_PTY_RUNTIME_UPDATE_NOTE],
      options.markdown,
    );
  }
  const reasoning = normalizeReasoningEffort(options.args);
  if (!reasoning) {
    return buildCommandFields(
      '思考级别用法',
      [['命令', '`/reasoning minimal|low|medium|high|xhigh|max|ultra`']],
      ['Codex 也支持：`/reasoning 1|2|3|4|5|6|7`、`m=max`、`u=ultra`。', REASONING_OPTIONS_TEXT],
      options.markdown,
    );
  }
  const codexReasoning = reasoning as CodexReasoningEffort;
  setSessionCodexReasoningToml(session.id, codexReasoning);
  const notes = [REASONING_OPTIONS_TEXT];
  const warning = minimalReasoningWebSearchWarning(codexReasoning);
  if (warning) notes.push(warning);
  const updateNotes = codexRuntimeUpdateNotes(session, options.binding, notes);
  return buildCommandFields(
    '已更新思考级别',
    [['级别', formatReasoningEffort(codexReasoning)]],
    updateNotes,
    options.markdown,
  );
}

export function handleModeCommand(options: {
  msg: InboundMessage;
  args: string;
  currentBinding: ChannelChat | null;
  store: BridgeStore;
  markdown: boolean;
}): string {
  const binding = options.currentBinding || router.resolve(options.msg.address);
  const session = options.store.getSession(binding.bridgeSessionId);
  const activeRuntime = getSessionActiveRuntime(session) || 'codex';
  const mode = formatSessionRuntimeMode(binding, session);
  if (activeRuntime === 'agy') {
    const current = resolveAgyRuntimeConfig(session, binding).mode;
    if (!options.args) {
      return buildCommandFields(
        '当前 Antigravity (agy) 模式',
        [['Runtime', 'agy'], ['模式', current], ['Provider', 'acp']],
        ['可选：`normal`（默认审批）、`accept-edits`（自动接受编辑）、`auto`、`plan`（只读规划）、`yolo`（`--dangerously-skip-permissions` 跳过权限审批）。'],
        options.markdown,
      );
    }
    const requested = options.args.trim().toLowerCase();
    if (requested !== 'normal' && requested !== 'plan' && requested !== 'accept-edits' && requested !== 'auto' && requested !== 'yolo') {
      return buildCommandFields('Antigravity 模式用法', [['命令', '`/mode normal|accept-edits|auto|plan|yolo`']], [], options.markdown);
    }
    setSessionAgyModeToml(session!.id, requested as AgyMode);
    return buildCommandFields(
      '已更新 Antigravity 模式',
      [['模式', requested], ['Provider', 'acp']],
      ['配置已保存；`normal`/`plan` 支持运行中热同步，`yolo` 会在当前轮放行审批并在下一轮以 `--dangerously-skip-permissions` 执行。'],
      options.markdown,
    );
  }
  if (activeRuntime === 'acp') {
    const acpConfig = resolveAcpRuntimeConfig(session, binding);
    const agent = acpConfig.agentId ? getRegisteredAcpAgent(acpConfig.agentId) : undefined;
    const current = acpConfig.mode || (agent?.approvalPolicy === 'auto_allow' ? 'yolo' : 'normal');
    if (!options.args) {
      return buildCommandFields(
        '当前 ACP 模式',
        [['Runtime', acpConfig.agentId ? `acp (${acpConfig.agentId})` : 'acp'], ['模式', current], ['Provider', 'acp']],
        ['保底支持：`normal`（按飞书审批卡片确认）与 `yolo`（`auto_allow` 自动放行）；若目标 ACP 框架暴露原生 mode（如 `plan`），也可直接传入原生模式 ID。'],
        options.markdown,
      );
    }
    const requested = options.args.trim();
    if (!requested) {
      return buildCommandFields('ACP 模式用法', [['命令', '`/mode normal|yolo|<native-mode>`']], [], options.markdown);
    }
    const lowered = requested.toLowerCase();
    const normalized = lowered === 'auto_allow' || lowered === 'yolo'
      ? 'yolo'
      : lowered === 'normal' || lowered === 'prompt'
        ? 'normal'
        : requested;
    setSessionAcpModeToml(session!.id, normalized);
    return buildCommandFields(
      '已更新 ACP 模式',
      [['模式', normalized], ['Provider', 'acp']],
      ['配置已保存；`yolo`/`normal` 审批策略可实时同步，原生模式会在下一轮通过 ACP `session/set_mode` / `session/set_config_option` 同步。'],
      options.markdown,
    );
  }
  if (activeRuntime === 'doubao') {
    const current = resolveDoubaoRuntimeConfig(session, binding).mode;
    if (!options.args) {
      return buildCommandFields(
        '当前 Doubao 模式',
        [['Runtime', 'doubao'], ['模式', current], ['Provider', 'acp']],
        ['可选：`normal`（默认审批）、`plan`（只读规划）、`yolo`（跳过权限审批）。Doubao ACP 支持运行期热切换，下一轮对话自动生效。'],
        options.markdown,
      );
    }
    const requested = options.args.trim().toLowerCase();
    if (requested !== 'normal' && requested !== 'plan' && requested !== 'yolo') {
      return buildCommandFields('Doubao 模式用法', [['命令', '`/mode normal|plan|yolo`']], [], options.markdown);
    }
    setSessionDoubaoModeToml(session!.id, requested);
    return buildCommandFields(
      '已更新 Doubao 模式',
      [['模式', requested], ['Provider', 'acp']],
      ['配置已保存；当前轮同步由命令处理器执行，离线时在下一轮通过 session/set_mode 生效。无需重启进程。'],
      options.markdown,
    );
  }
  if (activeRuntime === 'zcode') {
    const current = resolveZcodeRuntimeConfig(session, binding).mode;
    if (!options.args) {
      return buildCommandFields(
        '当前 ZCode 模式',
        [['Runtime', 'zcode'], ['模式', current], ['Provider', 'tmux']],
        ['发送 `/mode build|edit|plan|yolo` 修改下次 ZCode TUI 启动模式。'],
        options.markdown,
      );
    }
    const requested = options.args.trim().toLowerCase();
    if (requested !== 'build' && requested !== 'edit' && requested !== 'plan' && requested !== 'yolo') {
      return buildCommandFields('ZCode 模式用法', [['命令', '`/mode build|edit|plan|yolo`']], [], options.markdown);
    }
    setSessionZcodeModeToml(session!.id, requested);
    return buildCommandFields(
      '已更新 ZCode 模式',
      [['模式', requested], ['Provider', 'tmux']],
      ['发送 `/p tmux`，确认“结束并重启”后应用 ZCode TUI 配置。'],
      options.markdown,
    );
  }
  if (activeRuntime === 'kimi') {
    return buildCommandFields(
      'Kimi Code 模式固定',
      [['Runtime', 'kimi'], ['Provider', 'tmux']],
      ['Kimi Code 当前通过 `kimi -y` 的 tmux 路径运行，`/mode` 不会写入 Codex 或 Claude 配置。'],
      options.markdown,
    );
  }
  if (activeRuntime === 'cursor') {
    const cursorConfig = resolveCursorRuntimeConfig(session, binding);
    if (!options.args) {
      return buildCommandFields(
        '当前 Cursor Agent 模式',
        [['Runtime', 'cursor'], ['模式', cursorConfig.force ? 'yolo' : 'normal'], ['Provider', cursorConfig.provider]],
        [
          MODE_OPTIONS_TEXT,
          cursorConfig.provider === 'acp'
            ? '发送 `/mode normal` 或 `/mode yolo` 切换；ACP 会在下一次消息时按新权限模式启动或重建进程。'
            : '发送 `/mode normal` 或 `/mode yolo` 切换；修改从下一次 Cursor tmux 启动开始生效。',
        ],
        options.markdown,
      );
    }
    const requestedMode = parseMode(options.args);
    if (!requestedMode) {
      return buildCommandFields('模式用法', [['命令', '`/mode normal|yolo`']], [MODE_OPTIONS_TEXT], options.markdown);
    }
    setSessionCursorForceToml(session!.id, requestedMode === 'yolo');
    return buildCommandFields(
      '已切换 Cursor Agent 模式',
      [['模式', requestedMode], ['Provider', cursorConfig.provider]],
      [
        cursorConfig.provider === 'acp'
          ? requestedMode === 'yolo'
            ? '后续 Cursor ACP 启动会传入 `--force`（下一次发消息自动按新模式重建进程）。'
            : '后续 Cursor ACP 启动不再传入 `--force`（若当前原生会话已开启 yolo，需 `/clear` 新建会话才能降权）。'
          : '后续 Cursor tmux 启动会按此设置决定是否传 `--force`。',
      ],
      options.markdown,
    );
  }
  if (!options.args) {
    return buildCommandFields(
      '当前模式',
      [
        ['模式', mode],
        ['Runtime', activeRuntime],
        activeRuntime === 'claude'
          ? ['YOLO模式', mode]
          : ['Provider', formatSessionCodexProvider(session, binding)],
      ],
      [MODE_OPTIONS_TEXT, '发送 `/m normal` 或 `/m yolo` 切换；完整命令是 `/mode normal|yolo`。',
        ...(activeRuntime === 'codex' && hasBoundCodexAppServer(session) ? [CODEX_APP_SERVER_UPDATE_NOTE] : [])],
      options.markdown,
    );
  }
  const requestedMode = parseMode(options.args);
  if (!requestedMode) {
    return buildCommandFields(
      '模式用法',
      [['命令', '`/mode normal|yolo`']],
      [MODE_OPTIONS_TEXT],
      options.markdown,
    );
  }
  if (activeRuntime === 'claude') {
    if (session) {
      setSessionClaudeYoloModeToml(session.id, requestedMode);
    }
    return buildCommandFields(
      '已切换 Claude Code 模式',
      [
        ['模式', requestedMode],
        ['YOLO模式', requestedMode],
      ],
      [
        requestedMode === 'yolo'
          ? '后续启动 Claude Code 时允许 agent 无需审批绕过沙箱。'
          : '后续启动 Claude Code 时使用普通审批模式。',
        CLAUDE_PTY_RUNTIME_UPDATE_NOTE,
      ],
      options.markdown,
    );
  }
  if (session) {
    setSessionCodexYoloModeToml(session.id, requestedMode);
  }
  return buildCommandFields(
    codexRuntimeUpdateTitle(session, binding, '已切换模式'),
    [
      ['模式', requestedMode],
      ['Provider', formatSessionCodexProvider(session, binding)],
    ],
    codexRuntimeUpdateNotes(session, binding, [MODE_OPTIONS_TEXT]),
    options.markdown,
  );
}

export function handleYoloCommand(options: Parameters<typeof handleModeCommand>[0]): string {
  const requested = options.args.trim().toLowerCase();
  // 不做 toggle：重复投递或重试同一条命令不会意外关闭 YOLO。
  const value = requested === '' || requested === 'on' ? 'yolo'
    : requested === 'off' ? 'normal'
      : requested === 'status' ? '' : undefined;
  if (value === undefined) return '用法：`/yolo` 或 `/yolo on` 开启，`/yolo off` 关闭，`/yolo status` 查看当前会话的设置。';
  const binding = options.currentBinding || router.resolve(options.msg.address);
  const session = options.store.getSession(binding.bridgeSessionId);
  const runtime = getSessionActiveRuntime(session) || 'codex';
  if (runtime === 'kimi') {
    return 'Kimi Code 当前固定使用 `kimi -y`；无法通过 `/yolo off` 关闭，未修改其他 runtime 的配置。';
  }
  return handleModeCommand({ ...options, currentBinding: binding,
    args: runtime === 'zcode' && value === 'normal' ? 'build' : value });
}

export function handleChangeDirectoryCommand(options: {
  msg: InboundMessage;
  args: string;
  currentBinding: ChannelChat | null;
  store: BridgeStore;
  markdown: boolean;
  richCard?: (card: OutboundRichCard) => void;
}): string {
  const binding = options.currentBinding || router.resolve(options.msg.address);
  const session = options.store.getSession(binding.bridgeSessionId);
  if (!session) {
    return '当前会话不存在，无法切换工作目录。';
  }
  const currentDirectory = getSessionWorkingDirectory(session);
  if (!options.args.trim()) {
    return buildCommandFields(
      '当前工作目录',
      [['目录', currentDirectory || '-']],
      ['发送 `/cd <path>` 可替换当前会话工作目录；支持绝对路径、相对路径和 `~`。'],
      options.markdown,
    );
  }
  const resolved = resolveSessionWorkingDirectoryPath(options.args, currentDirectory);
  if (!resolved.ok) {
    return buildCommandFields(
      '切换目录失败',
      [
        ['输入', options.args],
        ['当前目录', currentDirectory || '-'],
      ],
      [resolved.message],
      options.markdown,
    );
  }
  try {
    const stat = fs.statSync(resolved.workDir);
    if (!stat.isDirectory()) {
      return `切换目录失败：目标不是目录：${resolved.workDir}`;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      const result = requestDirectoryCreation({ address: options.msg.address, binding, session, directory: resolved.workDir, command: `/cd ${resolved.workDir}` });
      options.richCard?.(result.richCard);
      return result.response;
    }
    return `切换目录失败：${error instanceof Error ? error.message : String(error)}`;
  }
  setSessionWorkspaceToml(session.id, resolved.workDir);
  return buildCommandFields(
    '已切换工作目录',
    [
      ['原目录', currentDirectory || '-'],
      ['新目录', resolved.workDir],
    ],
    ['后续 `/shell`、`/cat`、`/file` 和模型执行会使用新的工作目录。'],
    options.markdown,
  );
}

export function handleRuntimeCommand(options: {
  richCard?: (card: OutboundRichCard) => void;
  msg: InboundMessage;
  args: string;
  currentBinding: ChannelChat | null;
  store: BridgeStore;
  deps?: RuntimeSettingsCommandDeps;
  markdown: boolean;
  prepareSwitch?: (target: BridgeSession) => void;
}): string {
  const binding = options.currentBinding || router.resolve(options.msg.address);
  const session = options.store.getSession(binding.bridgeSessionId);
  if (!session) {
    return '当前会话不存在，无法切换 runtime。';
  }
  const requested = options.args.trim().toLowerCase();
  const currentRuntime = getSessionActiveRuntime(session) || 'codex';
  const currentAcpAgentId = currentRuntime === 'acp' ? getSessionAcpAgentId(session) : undefined;
  if (!requested) {
    const registeredAcp = listRegisteredAcpAgents({ includeDisabled: false });
    return buildCommandFields(
      '当前 Runtime',
      [
        ['Runtime', currentRuntime === 'acp' && currentAcpAgentId ? `acp (${currentAcpAgentId})` : currentRuntime],
        ...(registeredAcp.length > 0 ? [['已注册 ACP', registeredAcp.map((a) => a.id).join(' / ')] as [string, string]] : []),
      ],
      [RUNTIME_OPTIONS_TEXT],
      options.markdown,
    );
  }
  const acpParts = requested.split(/\s+/);
  if (acpParts[0] === 'acp' && acpParts[1]) {
    return switchChatToAcpAgent({
      agentId: acpParts[1]!,
      msg: options.msg,
      currentBinding: binding,
      store: options.store,
      deps: options.deps,
      markdown: options.markdown,
      richCard: options.richCard,
      prepareSwitch: options.prepareSwitch,
    });
  }
  if (requested === 'acp') {
    const configuredAgentId = resolveAcpRuntimeConfig(session, binding).agentId?.trim();
    const enabledAgents = listRegisteredAcpAgents({ includeDisabled: false });
    const targetAgentId = configuredAgentId || (enabledAgents.length === 1 ? enabledAgents[0]!.id : undefined);
    if (!targetAgentId) {
      return buildCommandFields(
        '请选择具体 ACP 框架',
        [['已注册 ACP', enabledAgents.length > 0 ? enabledAgents.map((a) => a.id).join(' / ') : '暂无']],
        ['发送 `/runtime <acp-id>` 切换，或发送 `/acp` 查看和新增 ACP 框架。'],
        options.markdown,
      );
    }
    return switchChatToAcpAgent({
      agentId: targetAgentId,
      msg: options.msg,
      currentBinding: binding,
      store: options.store,
      deps: options.deps,
      markdown: options.markdown,
      richCard: options.richCard,
      prepareSwitch: options.prepareSwitch,
    });
  }
  if (requested !== 'codex' && requested !== 'claude' && requested !== 'kimi' && requested !== 'cursor' && requested !== 'zcode' && requested !== 'doubao' && requested !== 'agy') {
    const registered = getRegisteredAcpAgent(requested);
    if (registered) {
      return switchChatToAcpAgent({
        agentId: registered.id,
        msg: options.msg,
        currentBinding: binding,
        store: options.store,
        deps: options.deps,
        markdown: options.markdown,
        richCard: options.richCard,
        prepareSwitch: options.prepareSwitch,
      });
    }
    const registeredAcp = listRegisteredAcpAgents({ includeDisabled: false });
    return buildCommandFields(
      'Runtime 用法',
      [
        ['命令', '`/runtime codex|claude|kimi|cursor|zcode|doubao|agy|<acp-id>`'],
        ...(registeredAcp.length > 0 ? [['已注册 ACP', registeredAcp.map((a) => a.id).join(' / ')] as [string, string]] : []),
      ],
      [RUNTIME_OPTIONS_TEXT],
      options.markdown,
    );
  }
  if (requested === currentRuntime) {
    const label = requested === 'claude' ? 'Claude Code' : requested === 'kimi' ? 'Kimi Code' : requested === 'cursor' ? 'Cursor Agent' : requested === 'zcode' ? 'ZCode' : requested === 'doubao' ? 'Doubao' : requested === 'agy' ? 'Antigravity (agy)' : 'Codex';
    return buildCommandFields(
      'Runtime 未变化',
      [['Runtime', currentRuntime]],
      [`当前聊天已经绑定 ${label} BridgeSession。`],
      options.markdown,
    );
  }
  if (sessionHasActiveRuntimeTurn(options.deps, session)) {
    return buildRuntimeSwitchWhileRunningResponse({
      sessionId: session.id, richCard: options.richCard,
      commandLabel: `\`/runtime ${requested}\``,
      runtime: currentRuntime,
      markdown: options.markdown,
    });
  }

  const targetRuntime = requested as RuntimeName;
  let nextSession = mappedRuntimeSessionId(options.store, binding, targetRuntime)
    ? options.store.getSession(mappedRuntimeSessionId(options.store, binding, targetRuntime)!)
    : null;
  let createdNewSession = false;
  if (!nextSession) {
    nextSession = createRuntimeSessionForChat({
      store: options.store,
      runtime: targetRuntime,
      baseSession: session,
      chatId: options.msg.address.chatId,
      binding,
    });
    createdNewSession = true;
  }
  const previousIds = binding.runtimeBridgeSessionIds || {};
  const previousAcpAgents = { ...(previousIds.acpAgents || {}) };
  if (currentRuntime === 'acp' && currentAcpAgentId) {
    previousAcpAgents[currentAcpAgentId] = session.id;
  }
  const runtimeBridgeSessionIds = {
    ...previousIds,
    ...(currentRuntime !== 'acp' ? { [currentRuntime]: session.id } : {}),
    ...(Object.keys(previousAcpAgents).length > 0 ? { acpAgents: previousAcpAgents } : {}),
    [targetRuntime]: nextSession.id,
  };
  options.prepareSwitch?.(nextSession);
  options.store.updateChannelChat(binding.id, {
    bridgeSessionId: nextSession.id,
    runtimeBridgeSessionIds,
  });
  scheduleMirrorSubscriptionsBestEffort(options.deps || {}, `runtime ${requested} switch`);
  const targetLabel = requested === 'claude' ? 'Claude Code' : requested === 'kimi' ? 'Kimi Code' : requested === 'cursor' ? 'Cursor Agent' : requested === 'zcode' ? 'ZCode' : requested === 'doubao' ? 'Doubao' : requested === 'agy' ? 'Antigravity (agy)' : 'Codex';
  return buildCommandFields(
    createdNewSession ? '已创建并切换 Runtime' : '已切换 Runtime',
    [
      ['Runtime', requested],
      ['原 BridgeSession', session.id],
      ['新 BridgeSession', nextSession.id],
      ['目录', getSessionWorkingDirectory(nextSession) || '-'],
    ],
    [`当前聊天已切到独立 ${targetLabel} BridgeSession；其它 runtime 会话不会参与后续 turn。再次使用 \`/runtime codex|claude|kimi|cursor|zcode|doubao|agy\` 会切回本聊天记住的对应 BridgeSession。`],
    options.markdown,
  );
}

export function handleSandboxCommand(options: {
  msg: InboundMessage;
  args: string;
  currentBinding: ChannelChat | null;
  store: BridgeStore;
  markdown: boolean;
}): string {
  const binding = options.currentBinding || router.resolve(options.msg.address);
  const session = options.store.getSession(binding.bridgeSessionId);
  if (!session) {
    return '当前会话不存在。';
  }
  const activeRuntime = getSessionActiveRuntime(session);
  if (activeRuntime === 'claude' || activeRuntime === 'kimi' || activeRuntime === 'cursor' || activeRuntime === 'zcode' || activeRuntime === 'doubao' || activeRuntime === 'agy' || activeRuntime === 'acp') {
    const label = activeRuntime === 'kimi' ? 'Kimi Code' : activeRuntime === 'cursor' ? 'Cursor Agent' : activeRuntime === 'zcode' ? 'ZCode' : activeRuntime === 'doubao' ? 'Doubao' : activeRuntime === 'agy' ? 'Antigravity (agy)' : activeRuntime === 'acp' ? 'ACP' : 'Claude Code';
    return buildCommandFields(
      `${label} 不支持 Bridge 沙箱设置`,
      [['Runtime', activeRuntime]],
      ['`/sandbox` 只适用于 Codex runtime。'],
      options.markdown,
    );
  }
  if (!options.args) {
    return buildCommandFields(
      '当前 Codex 沙箱',
      [
        ['沙箱', resolveEffectiveSandboxMode(session, binding)],
        ['来源', hasSessionCodexSandboxOverride(session) ? '当前会话' : '全局默认'],
      ],
      [SANDBOX_OPTIONS_TEXT, '发送 `/sandbox workspace-write` 可切换；修改从下一轮 Codex 请求开始生效。',
        ...(hasBoundCodexAppServer(session) ? [CODEX_APP_SERVER_UPDATE_NOTE] : [])],
      options.markdown,
    );
  }
  const requestedSandbox = options.args.trim().toLowerCase();
  if (requestedSandbox === 'default' || requestedSandbox === 'reset') {
    clearSessionCodexSandboxToml(session.id);
    return buildCommandFields(
      '已恢复默认 Codex 沙箱',
      [['沙箱', resolveEffectiveSandboxMode(options.store.getSession(session.id), binding)]],
      codexRuntimeUpdateNotes(options.store.getSession(session.id), binding, ['当前会话将继续使用 Web 配置里的全局默认值。']),
      options.markdown,
    );
  }
  const sandboxMode = parseSandboxMode(requestedSandbox);
  if (!sandboxMode) {
    return buildCommandFields(
      'Codex 沙箱用法',
      [['命令', '`/sandbox read-only|workspace-write|danger-full-access|default`']],
      [SANDBOX_OPTIONS_TEXT],
      options.markdown,
    );
  }
  setSessionCodexSandboxToml(session.id, sandboxMode);
  return buildCommandFields(
    '已更新 Codex 沙箱',
    [['沙箱', sandboxMode]],
    codexRuntimeUpdateNotes(options.store.getSession(session.id), binding),
    options.markdown,
  );
}

export function handleNetworkCommand(options: {
  msg: InboundMessage;
  args: string;
  currentBinding: ChannelChat | null;
  store: BridgeStore;
  markdown: boolean;
}): string {
  const binding = options.currentBinding || router.resolve(options.msg.address);
  const session = options.store.getSession(binding.bridgeSessionId);
  if (!session) {
    return '当前会话不存在。';
  }
  const activeRuntime = getSessionActiveRuntime(session);
  if (activeRuntime === 'claude' || activeRuntime === 'kimi' || activeRuntime === 'cursor' || activeRuntime === 'zcode' || activeRuntime === 'doubao' || activeRuntime === 'agy' || activeRuntime === 'acp') {
    const label = activeRuntime === 'kimi' ? 'Kimi Code' : activeRuntime === 'cursor' ? 'Cursor Agent' : activeRuntime === 'zcode' ? 'ZCode' : activeRuntime === 'doubao' ? 'Doubao' : activeRuntime === 'agy' ? 'Antigravity (agy)' : activeRuntime === 'acp' ? 'ACP' : 'Claude Code';
    return buildCommandFields(
      `${label} 不支持 Bridge 网络开关`,
      [['Runtime', activeRuntime]],
      ['`/network` 只适用于 Codex runtime 的 sandbox network_access。'],
      options.markdown,
    );
  }
  if (!options.args) {
    return buildCommandFields(
      '当前 Codex 网络',
      [
        ['网络', formatNetworkAccess(resolveEffectiveNetworkAccess(session, binding))],
        ['来源', hasSessionCodexNetworkAccessOverride(session) ? '当前会话' : '全局默认'],
      ],
      [NETWORK_OPTIONS_TEXT, '这个开关会传给 `sandbox_workspace_write.network_access`；下一轮 Codex 请求生效。'],
      options.markdown,
    );
  }
  const networkAccess = parseNetworkAccessArg(options.args);
  if (networkAccess === null) {
    return buildCommandFields(
      'Codex 网络用法',
      [['命令', '`/network on|off|default`']],
      [NETWORK_OPTIONS_TEXT],
      options.markdown,
    );
  }
  if (networkAccess === 'default') {
    clearSessionCodexNetworkAccessToml(session.id);
    return buildCommandFields(
      '已恢复默认 Codex 网络',
      [['网络', formatNetworkAccess(resolveEffectiveNetworkAccess(options.store.getSession(session.id), binding))]],
      codexRuntimeUpdateNotes(options.store.getSession(session.id), binding, ['当前会话将继续使用 Web 配置里的全局默认值。']),
      options.markdown,
    );
  }
  setSessionCodexNetworkAccessToml(session.id, networkAccess);
  return buildCommandFields(
    '已更新 Codex 网络',
    [['网络', formatNetworkAccess(networkAccess)]],
    codexRuntimeUpdateNotes(options.store.getSession(session.id), binding),
    options.markdown,
  );
}

export function handleUiCommand(options: {
  args: string;
  markdown: boolean;
}): string {
  return buildCommandFields(
    options.args.trim() ? 'UI 显示设置已简化' : 'UI 显示设置',
    [['工具详情', '始终显示']],
    ['工具输入输出显示开关已移除；SDK、mirror 和卡片渲染会统一保留工具详情。'],
    options.markdown,
  );
}

const MODEL_COMMAND_RUNTIMES = new Set<RuntimeName>(['codex', 'claude', 'kimi', 'cursor', 'zcode', 'doubao', 'agy', 'acp']);

function parseModelRuntimeArg(rawArgs: string): {
  runtime?: RuntimeName;
  args: string;
  invalid: boolean;
} {
  const tokens = rawArgs.trim().split(/\s+/u).filter(Boolean);
  let runtime: RuntimeName | undefined;
  let invalid = false;
  const remaining: string[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    const inline = token.match(/^--runtime=(.*)$/u);
    if (inline) {
      const candidate = inline[1]!.trim().toLowerCase() as RuntimeName;
      if (runtime !== undefined || !MODEL_COMMAND_RUNTIMES.has(candidate)) invalid = true;
      else runtime = candidate;
      continue;
    }
    if (token === '--runtime') {
      const candidate = (tokens[index + 1] || '').trim().toLowerCase() as RuntimeName;
      if (runtime !== undefined || !MODEL_COMMAND_RUNTIMES.has(candidate)) invalid = true;
      else runtime = candidate;
      index += 1;
      continue;
    }
    remaining.push(token);
  }
  return { ...(runtime ? { runtime } : {}), args: remaining.join(' '), invalid };
}

function resolveModelCommandTarget(options: {
  store: BridgeStore;
  binding: ChannelChat;
  session: BridgeSession;
  requestedRuntime?: RuntimeName;
}): {
  activeRuntime: RuntimeName;
  targetRuntime: RuntimeName;
  targetSession: BridgeSession;
  crossRuntimeNote?: string;
} {
  const activeRuntime = (getSessionActiveRuntime(options.session) || 'codex') as RuntimeName;
  const targetRuntime = options.requestedRuntime || activeRuntime;
  if (targetRuntime === activeRuntime) {
    return { activeRuntime, targetRuntime, targetSession: options.session };
  }
  const mappedId = mappedRuntimeSessionId(options.store, options.binding, targetRuntime);
  const targetSession = (mappedId ? options.store.getSession(mappedId) : undefined) || options.session;
  return {
    activeRuntime,
    targetRuntime,
    targetSession,
    crossRuntimeNote: `当前聊天仍在使用 \`${activeRuntime}\`，未修改 \`${activeRuntime}\` 的模型配置。`,
  };
}

export function handleModelCommand(options: {
  msg: InboundMessage;
  args: string;
  currentBinding: ChannelChat | null;
  store: BridgeStore;
  markdown: boolean;
}): string {
  const binding = options.currentBinding || router.resolve(options.msg.address);
  const session = options.store.getSession(binding.bridgeSessionId);
  if (!session) {
    return '当前会话不存在。';
  }
  const parsedRuntime = parseModelRuntimeArg(options.args);
  if (parsedRuntime.invalid) {
    return buildCommandFields(
      '模型命令参数无效',
      [['用法', '`/model [--runtime codex|claude|kimi|cursor|zcode|doubao|agy|acp] <model|default>`']],
      ['请检查 `--runtime` 参数后重试；未修改任何模型配置。'],
      options.markdown,
    );
  }
  const effectiveArgs = parsedRuntime.args;
  const { targetRuntime, targetSession, crossRuntimeNote } = resolveModelCommandTarget({
    store: options.store,
    binding,
    session,
    requestedRuntime: parsedRuntime.runtime,
  });
  const withCrossNote = (notes: string[]): string[] => crossRuntimeNote ? [...notes, crossRuntimeNote] : notes;
  if (targetRuntime === 'agy') {
    const currentModel = resolveAgyRuntimeConfig(targetSession, binding).model || targetSession.runtime?.agy?.model || 'default';
    if (!effectiveArgs) {
      return buildCommandFields(
        '当前 Antigravity (agy) 模型',
        [['模型', currentModel], ['Provider', 'acp']],
        withCrossNote(['发送 `/model <model-id|名称>` 可切换；发送 `/model default` 回到 Antigravity 默认模型。']),
        options.markdown,
      );
    }
    const requestedModel = effectiveArgs.trim();
    if (requestedModel === 'default') {
      clearSessionAgyModelToml(targetSession.id);
      return buildCommandFields(
        '已恢复默认 Antigravity 模型',
        [['模型', resolveAgyRuntimeConfig(options.store.getSession(targetSession.id), binding).model || 'default'], ['Provider', 'acp']],
        withCrossNote(['当前会话已清除 Antigravity 模型覆盖值，后续将跟随全局默认或 CLI 默认配置。']),
        options.markdown,
      );
    }
    setSessionAgyModelToml(targetSession.id, requestedModel);
    return buildCommandFields(
      '已更新 Antigravity 模型',
      [['模型', requestedModel], ['Provider', 'acp']],
      withCrossNote(['下一轮发消息时 Antigravity ACP 会通过 `session/set_config_option` 自动切换模型。']),
      options.markdown,
    );
  }
  if (targetRuntime === 'acp') {
    const acpConfig = resolveAcpRuntimeConfig(targetSession, binding);
    const currentModel = acpConfig.model || targetSession.runtime?.acp?.model || 'default';
    if (!effectiveArgs) {
      return buildCommandFields(
        '当前 ACP 模型',
        [['ACP ID', acpConfig.agentId || '-'], ['模型', currentModel], ['Provider', 'acp']],
        withCrossNote(['发送 `/model <model-id>` 可切换；发送 `/model default` 回到默认模型（若目标框架暴露模型列表将自动同步）。']),
        options.markdown,
      );
    }
    const requestedModel = effectiveArgs.trim();
    if (requestedModel === 'default') {
      clearSessionAcpModelToml(targetSession.id);
      return buildCommandFields(
        '已恢复默认 ACP 模型',
        [['模型', resolveAcpRuntimeConfig(options.store.getSession(targetSession.id), binding).model || 'default'], ['Provider', 'acp']],
        withCrossNote(['当前会话已清除 ACP 模型覆盖值。']),
        options.markdown,
      );
    }
    setSessionAcpModelToml(targetSession.id, requestedModel);
    return buildCommandFields(
      '已更新 ACP 模型',
      [['模型', requestedModel], ['Provider', 'acp']],
      withCrossNote(['下一轮发消息时若目标 ACP 框架暴露模型 `configOption` 将自动同步；未暴露则会提示不支持动态切换。']),
      options.markdown,
    );
  }
  if (targetRuntime === 'doubao') {
    const currentModel = resolveDoubaoRuntimeConfig(targetSession, binding).model || targetSession.runtime?.doubao?.model || 'default';
    if (!effectiveArgs) {
      return buildCommandFields(
        '当前 Doubao 模型',
        [['模型', currentModel], ['Provider', 'acp']],
        withCrossNote(['发送 `/model <model-id|名称>` 可切换；发送 `/model default` 回到 Doubao 默认模型。Doubao ACP 支持下一轮热切换。']),
        options.markdown,
      );
    }
    const requestedModel = effectiveArgs.trim();
    if (requestedModel === 'default') {
      clearSessionDoubaoModelToml(targetSession.id);
      return buildCommandFields(
        '已恢复默认 Doubao 模型',
        [['模型', resolveDoubaoRuntimeConfig(options.store.getSession(targetSession.id), binding).model || 'default'], ['Provider', 'acp']],
        withCrossNote(['当前会话已清除 Doubao 模型覆盖值，后续将跟随全局默认或 Doubao CLI 默认配置。']),
        options.markdown,
      );
    }
    setSessionDoubaoModelToml(targetSession.id, requestedModel);
    return buildCommandFields(
      '已更新 Doubao 模型',
      [['模型', requestedModel], ['Provider', 'acp']],
      withCrossNote(['下一轮发消息时 Doubao ACP 会通过 `session/set_config_option` 自动热切换模型。']),
      options.markdown,
    );
  }
  if (targetRuntime === 'zcode') {
    const currentModel = resolveZcodeRuntimeConfig(targetSession, binding).model || 'default';
    if (!effectiveArgs) {
      return buildCommandFields(
        '当前 ZCode 模型',
        [['模型', currentModel]],
        withCrossNote(['发送 `/model <provider/model>` 可切换；发送 `/model default` 回到 ZCode 默认模型。']),
        options.markdown,
      );
    }
    const requestedModel = effectiveArgs.trim();
    if (requestedModel === 'default') {
      clearSessionZcodeModelToml(targetSession.id);
      return buildCommandFields(
        '已恢复默认 ZCode 模型',
        [['模型', resolveZcodeRuntimeConfig(options.store.getSession(targetSession.id), binding).model || 'default']],
        withCrossNote(['发送 `/p tmux`，确认“结束并重启”后应用 ZCode TUI 配置。']),
        options.markdown,
      );
    }
    setSessionZcodeModelToml(targetSession.id, requestedModel);
    return buildCommandFields(
      '已更新 ZCode 模型',
      [['模型', requestedModel]],
      withCrossNote([`后续 ZCode tmux 启动会传入 \`--model ${requestedModel}\`；请用 \`/p tmux\` 重启后生效。`]),
      options.markdown,
    );
  }
  if (targetRuntime === 'claude') {
    if (!effectiveArgs) {
      const currentModel = getSessionClaudeModel(targetSession) || resolveClaudeRuntimeConfig(targetSession, binding).model || 'default';
      return buildCommandFields(
        '当前 Claude Code 模型',
        [['模型', currentModel]],
        withCrossNote([
          '发送 `/model sonnet`、`/model opus` 或完整 Claude 模型名可切换；发送 `/model default` 可回退到全局 Claude 默认模型。',
          '模型切换保存为后续 Claude Code pty 启动参数；不会向运行中的 TUI 注入模型切换命令。',
        ]),
        options.markdown,
      );
    }

    const requestedModel = effectiveArgs.trim();
    if (!requestedModel) {
      return buildCommandFields(
        'Claude Code 模型用法',
        [['命令', '`/model sonnet|opus|<claude-model>`']],
        ['发送 `/model default` 可回退到全局 Claude 默认模型。'],
        options.markdown,
      );
    }
    if (requestedModel === 'default') {
      clearSessionClaudeModelToml(targetSession.id);
      const updated = options.store.getSession(targetSession.id);
      return buildCommandFields(
        '已恢复默认 Claude Code 模型',
        [['模型', resolveClaudeRuntimeConfig(updated, binding).model || 'default']],
        withCrossNote(['后续启动 Claude Code pty 时会跟随全局 Claude 默认模型。', CLAUDE_PTY_RUNTIME_UPDATE_NOTE]),
        options.markdown,
      );
    }

    setSessionClaudeModelToml(targetSession.id, requestedModel);
    return buildCommandFields(
      '已更新 Claude Code 模型',
      [['模型', requestedModel]],
      withCrossNote([`后续启动 Claude Code pty 时会传入 \`--model ${requestedModel}\`。`, CLAUDE_PTY_RUNTIME_UPDATE_NOTE]),
      options.markdown,
    );
  }
  if (targetRuntime === 'kimi') {
    if (!effectiveArgs) {
      const currentModel = resolveKimiRuntimeConfig(targetSession, binding).model || 'default';
      return buildCommandFields(
        '当前 Kimi Code 模型',
        [['模型', currentModel]],
        withCrossNote([
          '发送 `/model <kimi-model>` 可切换；发送 `/model default` 可回退到全局 Kimi 默认模型。',
          '模型切换保存为后续 Kimi Code tmux 启动参数；不会向运行中的 TUI 注入模型切换命令。',
        ]),
        options.markdown,
      );
    }

    const requestedModel = effectiveArgs.trim();
    if (!requestedModel) {
      return buildCommandFields(
        'Kimi Code 模型用法',
        [['命令', '`/model <kimi-model>`']],
        ['发送 `/model default` 可回退到全局 Kimi 默认模型。'],
        options.markdown,
      );
    }
    if (requestedModel === 'default') {
      clearSessionKimiModelToml(targetSession.id);
      const updated = options.store.getSession(targetSession.id);
      return buildCommandFields(
        '已恢复默认 Kimi Code 模型',
        [['模型', resolveKimiRuntimeConfig(updated, binding).model || 'default']],
        withCrossNote(['后续启动 Kimi Code tmux 时会跟随全局 Kimi 默认模型。']),
        options.markdown,
      );
    }

    setSessionKimiModelToml(targetSession.id, requestedModel);
    return buildCommandFields(
      '已更新 Kimi Code 模型',
      [['模型', requestedModel]],
      withCrossNote([`后续启动 Kimi Code tmux 时会传入 \`--model ${requestedModel}\`。`]),
      options.markdown,
    );
  }
  if (targetRuntime === 'cursor') {
    if (resolveCursorCapabilities(targetSession).modelConfiguration === 'external') {
      return CURSOR_DESKTOP_MODEL_CONTROL_NOTICE;
    }
    if (!effectiveArgs) {
      const currentModel = resolveCursorRuntimeConfig(targetSession, binding).model || 'default';
      return buildCommandFields(
        '当前 Cursor Agent 模型',
        [['模型', currentModel]],
        withCrossNote(['发送 `/model <cursor-model>` 可切换；发送 `/model default` 可回退到 Cursor 默认模型。']),
        options.markdown,
      );
    }
    const requestedModel = effectiveArgs.trim();
    const cursorProvider = resolveCursorRuntimeConfig(targetSession, binding).provider;
    if (requestedModel === 'default') {
      clearSessionCursorModelToml(targetSession.id);
      return buildCommandFields(
        '已恢复默认 Cursor Agent 模型',
        [['模型', resolveCursorRuntimeConfig(options.store.getSession(targetSession.id), binding).model || 'default']],
        withCrossNote([
          cursorProvider === 'acp'
            ? '后续 Cursor ACP 启动不再显式传 `--model`（下一次发消息生效）。'
            : '后续 Cursor tmux 启动不再显式传 `--model`。',
        ]),
        options.markdown,
      );
    }
    setSessionCursorModelToml(targetSession.id, requestedModel);
    return buildCommandFields(
      '已更新 Cursor Agent 模型',
      [['模型', requestedModel]],
      withCrossNote([
        cursorProvider === 'acp'
          ? `后续 Cursor ACP 启动会传入 \`--model ${requestedModel}\`（下一次发消息生效）。`
          : `后续 Cursor tmux 启动会传入 \`--model ${requestedModel}\`。`,
      ]),
      options.markdown,
    );
  }

  if (!effectiveArgs) {
    const currentModel = resolveCommandCodexModel(binding, targetSession);
    return buildCommandFields(
      '当前模型',
      [['模型', formatDisplayedModel(currentModel)]],
      withCrossNote([
        getAvailableModelChoicesText(),
        '发送 `/model <slug>` 可显式切换；发送 `/model default` 可让已有 thread 恢复使用自己的模型。',
        hasBoundCodexAppServer(targetSession) ? CODEX_APP_SERVER_UPDATE_NOTE : '模型切换只影响后续从 IM 发起的 Codex CLI 请求。',
      ]),
      options.markdown,
    );
  }

  const requestedModel = effectiveArgs.trim();
  if (requestedModel === 'default') {
    clearSessionCodexModelToml(targetSession.id);
    const updatedBinding = router.resolve(options.msg.address);
    const updatedSession = options.store.getSession(targetSession.id) || options.store.getSession(updatedBinding.bridgeSessionId);
    const currentModel = resolveCommandCodexModel(updatedBinding, updatedSession);
    const hasExistingThread = Boolean(getSessionCodexThreadId(updatedSession));
    return buildCommandFields(
      '已恢复默认模型',
      [['模型', formatDisplayedModel(currentModel)]],
      withCrossNote(codexRuntimeUpdateNotes(updatedSession, updatedBinding, [hasExistingThread
        ? '后续从 IM 发起的 Codex 请求不再覆盖模型，由已有 thread 恢复自己的模型。'
        : '后续新建 Codex thread 会跟随默认模型。'])),
      options.markdown,
    );
  }

  const selectedModel = getSelectableCodexModel(requestedModel);
  const selectedSlug = selectedModel?.slug || requestedModel;
  setSessionCodexModelToml(targetSession.id, selectedSlug);
  return buildCommandFields(
    '已更新模型',
    [['模型', formatDisplayedModel(selectedSlug)]],
    withCrossNote([
      '后续从 IM 发起的 Codex CLI 请求会使用这个模型。',
      ...codexRuntimeUpdateNotes(options.store.getSession(targetSession.id), binding),
      ...(selectedModel && isCliOnlyCodexModel(selectedModel)
        ? ['这是仅 IM/CLI 模型，只能在 IM -> Codex CLI 调用中使用，Codex Native 不支持。']
        : []),
    ]),
    options.markdown,
  );
}

export async function handleModelCommandRequest(options: {
  msg: InboundMessage;
  args: string;
  currentBinding: ChannelChat | null;
  store: BridgeStore;
  markdown: boolean;
  listCursorModels?: () => Promise<CursorAvailableModel[]>;
  listDoubaoModels?: (opts?: { forceRefresh?: boolean }) => Promise<DoubaoModelInfo[]>;
  listAgyModels?: (opts?: { forceRefresh?: boolean }) => Promise<AgyModelInfo[]>;
  desktopModels?: { get: typeof getCursorDesktopModels; set: typeof setCursorDesktopModel };
}): Promise<{ response: string; richCard?: OutboundRichCard }> {
  const binding = options.currentBinding || router.resolve(options.msg.address);
  const session = options.store.getSession(binding.bridgeSessionId);
  const parsedRuntime = parseModelRuntimeArg(options.args);
  if (parsedRuntime.invalid) {
    return { response: handleModelCommand(options) };
  }
  const effectiveArgs = parsedRuntime.args;
  if (!session) {
    return { response: handleModelCommand(options) };
  }
  const { activeRuntime, targetRuntime, targetSession, crossRuntimeNote } = resolveModelCommandTarget({
    store: options.store,
    binding,
    session,
    requestedRuntime: parsedRuntime.runtime,
  });
  const crossRuntime = targetRuntime !== activeRuntime;
  if (targetRuntime === 'agy') {
    const trimmed = effectiveArgs.trim();
    const isPickerRequest = !trimmed || trimmed === AGY_MODEL_REFRESH_ARG;
    if (isPickerRequest) {
      const currentModel = resolveAgyRuntimeConfig(targetSession, binding).model || targetSession.runtime?.agy?.model || 'default';
      try {
        const models = await (options.listAgyModels || listAgyModels)(
          trimmed === AGY_MODEL_REFRESH_ARG ? { forceRefresh: true } : undefined,
        );
        const modelSummary = models.length > 0
          ? `可用模型（${models.length}）：${models.map((m) => `\`${m.id}\` (${m.name})`).join('、')}`
          : '未能获取到模型列表；仍可发送 `/model <model-id>` 直接指定模型。';
        const response = buildCommandFields(
          '当前 Antigravity (agy) 模型',
          [['模型', formatAgyModelDisplay(currentModel === 'default' ? undefined : currentModel, models)], ['Provider', 'acp']],
          [
            modelSummary,
            '发送 `/model <model-id|名称>` 可切换，发送 `/model default` 恢复默认；Antigravity ACP 下一轮自动热更新。',
            ...(crossRuntimeNote ? [crossRuntimeNote] : []),
          ],
          options.markdown,
        );
        if (models.length > 0) {
          const picker = buildAgyModelPickerCard({
            session: targetSession,
            address: options.msg.address,
            models,
            effectiveModel: currentModel === 'default' ? undefined : currentModel,
            scopeSessionId: session.id,
            ...(crossRuntime ? { targetRuntime: 'agy' as const } : {}),
          });
          return { response, richCard: picker.card };
        }
        return { response };
      } catch {
        return { response: handleModelCommand({ ...options, args: parsedRuntime.runtime ? `--runtime ${parsedRuntime.runtime}` : '' }) };
      }
    }
    if (trimmed !== 'default') {
      try {
        const models = await (options.listAgyModels || listAgyModels)();
        const matched = resolveAgyModelChoice(trimmed, models);
        if (matched) {
          setSessionAgyModelToml(targetSession.id, matched.id);
          return {
            response: buildCommandFields(
              '已更新 Antigravity 模型',
              [['模型', formatAgyModelDisplay(matched.id, models)], ['Provider', 'acp']],
              [
                '下一轮发消息时 Antigravity ACP 会通过 `session/set_config_option` 自动切换模型。',
                ...(crossRuntimeNote ? [crossRuntimeNote] : []),
              ],
              options.markdown,
            ),
          };
        }
      } catch {
        // Fallback to raw requested model ID.
      }
    }
    return { response: handleModelCommand(options) };
  }
  if (targetRuntime === 'acp') {
    const trimmed = effectiveArgs.trim();
    const acpConfig = resolveAcpRuntimeConfig(targetSession, binding);
    const agent = acpConfig.agentId ? getRegisteredAcpAgent(acpConfig.agentId) : undefined;
    if (!trimmed && agent?.probeSnapshot?.configOptions?.length) {
      const modelOpt = findAcpConfigOption(agent.probeSnapshot.configOptions, ['model']);
      const rawChoices = Array.isArray(modelOpt?.options) ? modelOpt.options : [];
      const choices = rawChoices
        .map((entry) => {
          const rec = entry && typeof entry === 'object' ? (entry as Record<string, unknown>) : {};
          const id = typeof rec.value === 'string' ? rec.value.trim() : '';
          const name = typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : id;
          const description = typeof rec.description === 'string' ? rec.description : undefined;
          return id ? { id, name, description } : null;
        })
        .filter((item): item is { id: string; name: string; description: string | undefined } => Boolean(item));
      if (choices.length > 0) {
        return {
          response: buildCommandFields(
            `当前 ${agent.name || agent.id} 模型`,
            [['模型', acpConfig.model || 'default'], ['Provider', 'acp']],
            [`已从最近一次探测获取 ${choices.length} 个模型选项；发送 \`/model <id>\` 切换，或 \`/acp probe ${agent.id}\` 重新探测。`],
            options.markdown,
          ),
          richCard: buildGenericAcpModelPickerCard({
            agentId: agent.id,
            agentName: agent.name || agent.id,
            session: targetSession,
            address: options.msg.address,
            models: choices,
            effectiveModel: acpConfig.model,
            scopeSessionId: session.id,
          }),
        };
      }
    }
    return { response: handleModelCommand(options) };
  }
  if (targetRuntime === 'doubao') {
    const trimmed = effectiveArgs.trim();
    const isPickerRequest = !trimmed || trimmed === DOUBAO_MODEL_REFRESH_ARG;
    if (isPickerRequest) {
      const currentModel = resolveDoubaoRuntimeConfig(targetSession, binding).model || targetSession.runtime?.doubao?.model || 'default';
      try {
        const models = await (options.listDoubaoModels || listDoubaoModels)(
          trimmed === DOUBAO_MODEL_REFRESH_ARG ? { forceRefresh: true } : undefined,
        );
        const modelSummary = models.length > 0
          ? `可用模型（${models.length}）：${models.map((m) => `\`${m.id}\` (${m.name})`).join('、')}`
          : '未能获取到模型列表；仍可发送 `/model <model-id>` 直接指定模型。';
        const response = buildCommandFields(
          '当前 Doubao 模型',
          [['模型', formatDoubaoModelDisplay(currentModel === 'default' ? undefined : currentModel, models)], ['Provider', 'acp']],
          [
            modelSummary,
            '发送 `/model <model-id|名称>` 可切换，发送 `/model default` 恢复默认；Doubao ACP 下一轮自动热更新。',
            ...(crossRuntimeNote ? [crossRuntimeNote] : []),
          ],
          options.markdown,
        );
        if (models.length > 0) {
          const picker = buildDoubaoModelPickerCard({
            session: targetSession,
            address: options.msg.address,
            models,
            effectiveModel: currentModel === 'default' ? undefined : currentModel,
            scopeSessionId: session.id,
            ...(crossRuntime ? { targetRuntime: 'doubao' as const } : {}),
          });
          return { response, richCard: picker.card };
        }
        return { response };
      } catch {
        return { response: handleModelCommand({ ...options, args: parsedRuntime.runtime ? `--runtime ${parsedRuntime.runtime}` : '' }) };
      }
    }
    if (trimmed !== 'default') {
      try {
        const models = await (options.listDoubaoModels || listDoubaoModels)();
        const matched = resolveDoubaoModelChoice(trimmed, models);
        if (matched) {
          setSessionDoubaoModelToml(targetSession.id, matched.id);
          return {
            response: buildCommandFields(
              '已更新 Doubao 模型',
              [['模型', formatDoubaoModelDisplay(matched.id, models)], ['Provider', 'acp']],
              [
                '下一轮发消息时 Doubao ACP 会通过 `session/set_config_option` 自动热切换模型。',
                ...(crossRuntimeNote ? [crossRuntimeNote] : []),
              ],
              options.markdown,
            ),
          };
        }
      } catch {
        // Fallback to raw requested model ID.
      }
    }
    return { response: handleModelCommand(options) };
  }
  const pickerRequest = parseCursorModelPickerArgs(effectiveArgs);
  if (targetRuntime !== 'cursor') {
    return { response: handleModelCommand(options) };
  }
  if (pickerRequest.invalid) {
    return {
      response: buildCommandFields(
        'Cursor 模型选择器参数无效',
        [['命令', '`/model`']],
        ['请重新发送 `/model` 打开模型选择器。'],
        options.markdown,
      ),
    };
  }
  if (resolveCursorCapabilities(targetSession).modelConfiguration === 'external') {
    const threadId = getSessionCursorSessionId(targetSession);
    const originalRoute = options.store.getChannelChat(options.msg.address.channelType, options.msg.address.chatId)?.bridgeSessionId;
    const isCurrentTarget = () => {
      const latest = options.store.getSession(targetSession.id);
      return options.store.getChannelChat(options.msg.address.channelType, options.msg.address.chatId)?.bridgeSessionId === originalRoute
        && getSessionActiveRuntime(latest) === 'cursor'
        && getSessionCursorSessionId(latest) === threadId
        && resolveCursorCapabilities(latest).transport === 'desktop';
    };
    try {
      if (!threadId) throw new CursorDesktopModelControlUnavailable('当前没有绑定 Desktop 对话。');
      const api = options.desktopModels || { get: getCursorDesktopModels, set: setCursorDesktopModel };
      const desktop = pickerRequest.requested
        ? await api.get(threadId, isCurrentTarget)
        : await api.set(threadId, effectiveArgs.trim(), isCurrentTarget);
      if (!isCurrentTarget()) throw new Error('Desktop 绑定已变化，请重新读取目标对话模型。');
      const picker = buildCursorModelPickerCard({
        session: targetSession, address: options.msg.address, desktop,
        models: desktop.models.map((model) => ({ slug: model.id, name: model.name, current: false, default: false })),
        requestedPage: pickerRequest.page,
        scopeSessionId: session.id,
        ...(crossRuntime ? { targetRuntime: 'cursor' as const } : {}),
      });
      return {
        response: pickerRequest.requested
          ? `Desktop 当前选择：${desktop.selectedModels.join(', ') || '未返回'}。列表来自目标对话的原生模型选择器。`
          : `Cursor Desktop 已确认模型选择：${desktop.selectedModels.join(', ')}。用于后续新轮次；正在生成的轮次不会据此标记为已切换。`,
        richCard: pickerRequest.requested ? picker.card : { ...picker.card, title: 'Cursor Desktop 已确认模型选择' },
      };
    } catch (error) {
      return {
        response: error instanceof CursorDesktopModelControlUnavailable
          ? `${error.message}\n${CURSOR_DESKTOP_MODEL_CONTROL_NOTICE}`
          : `Desktop 模型请求未获确认：${(error instanceof Error ? error.message : String(error)).slice(0, 1_000)}`,
        ...(pickerRequest.requested ? { richCard: attachCursorDesktopModelNotice({ title: 'Cursor Desktop 模型', sections: [
          { fields: [['读取状态', (error instanceof Error ? error.message : String(error)).slice(0, 1_000)]] },
        ] }) } : {}),
      };
    }
  }
  if (!pickerRequest.requested) {
    return { response: handleModelCommand(options) };
  }
  try {
    const models = await (options.listCursorModels || listCursorAvailableModels)();
    const picker = buildCursorModelPickerCard({
      session: targetSession,
      address: options.msg.address,
      models,
      requestedPage: pickerRequest.page,
      scopeSessionId: session.id,
      ...(crossRuntime ? { targetRuntime: 'cursor' as const } : {}),
    });
    return {
      response: `Cursor Agent 模型目录包含 ${models.length} 项；当前显示第 ${picker.page}/${picker.pageCount} 页。目录不代表管理员已允许使用。`,
      richCard: picker.card,
    };
  } catch (error) {
    return {
      response: buildCommandFields(
        '无法读取 Cursor 模型列表',
        [['命令', '`cursor agent models`']],
        [(error instanceof Error ? error.message : String(error)).slice(0, 1_000)],
        options.markdown,
      ),
    };
  }
}
