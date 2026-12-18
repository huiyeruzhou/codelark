import { resolveCursorTransport } from '../session/cursor-transport.js';
import type { BridgeSession, BridgeStore } from '../../domain/index.js';
import type { ChannelChat, OutboundRichCard } from '../../domain/index.js';
import type { StructuredStreamingUiActionButton } from '../../channels/contracts.js';
import { createConfigService } from '../../configuration/service.js';
import { buildCommandCallbackData } from './callbacks.js';
import { buildCommandFields } from './presentation.js';
import { buildFencedCodeBlock } from '../../shared/markdown/fence.js';
import { formatLocalClockTime } from '../../shared/date-time.js';
import { sanitizeInput } from '../../shared/security/validators.js';
import { prepareCodexAppServerSession, releaseCodexAppServerSession, type CodexAppServerSession } from '../../runtime/codex/app-server-registry.js';
import { isCodexThreadNotFoundError } from '../../runtime/codex/app-server-client.js';
import { appServerTurnOptions } from '../../runtime/codex/app-server-provider.js';
import {
  claudeTmuxSessionName,
  readClaudeTmuxSessionId,
  ClaudeTmuxSessionIdentityError,
  cleanupRuntimeTmuxSession,
  codexTmuxSessionName,
  attachTmuxSession,
  CodexResumeTmuxLaunchError,
  createOrAttachTmuxSession,
  hasTmuxSession,
  inspectRuntimeTmuxSession,
  listTmuxSessions,
  sendTmuxActions,
  sendTmuxActionsAndCapture,
  startRuntimeTmuxSession,
  startCodexAppServerView,
  waitForRuntimeTmuxReady,
  waitForCodexResumeTmuxReady,
  type RuntimeTmuxKind,
  type RuntimeTmuxReadinessResult,
  type RuntimeTmuxSelectionPrompt,
  type StartCodexResumeTmuxSessionParams,
  type TmuxSendAction,
  type TmuxSessionInfo,
} from '../../runtime/tmux/runtime.js';
import {
  resolveClaudeRuntimeConfig,
  resolveEffectiveRuntimeProvider,
  resolveKimiRuntimeConfig,
  resolveCursorRuntimeConfig,
  resolveCursorInvocationModel,
  resolveDisplayedCursorModel,
  resolveZcodeRuntimeConfig,
  resolveCodexInvocationModel,
  resolveSessionRuntimeConfig,
} from '../session/support.js';
import { getCodexThreadId } from '../turn/turn-classifier.js';
import { projectCodexBackendStatus } from '../session/display/codex-backend-status.js';
import { getClaudeSessionJsonlById } from '../../runtime/claude/session-jsonl.js';
import { hasClaudePtyInputPrompt } from '../../runtime/claude/pty-provider.js';
import { compactTerminalScreenText } from '../../runtime/tui-screen.js';
import { tmuxCore } from '../../runtime/tmux/core.js';
import {
  getSessionActiveRuntime,
  getSessionClaudeSessionId,
  getSessionCursorSessionId,
  getSessionTmuxCaptureLines,
  getSessionTmuxEchoInput,
  getSessionRuntimeTmuxSessionName,
  getSessionTmuxSessionName,
  getSessionWorkingDirectory,
  getSessionSystemPrompt,
  clearSessionTmuxBindingUpdate,
  setSessionKimiIdentityUpdate,
  setSessionCursorIdentityUpdate,
  setSessionZcodeIdentityUpdate,
  setSessionClaudeTmuxProviderUpdate,
  setSessionCodexTmuxProviderUpdate,
} from '../../domain/session-runtime.js';
import {
  ensureKimiTmuxInputSession,
  kimiTmuxSessionName,
  resolveKimiDeferredSession,
  retryKimiSubmitIfNoActivity,
  sendKimiTmuxExplicitSteer,
  syncKimiTmuxTurnStateFromSession,
} from '../../runtime/kimi/tmux-provider.js';
import {
  ensureCursorTmuxInputSession,
  prepareCursorInputConfirmation,
  pasteCursorPromptAndSubmit,
  waitForCursorInputSubmitted,
} from '../../runtime/cursor/tmux-provider.js';
import { getCursorDesktopModels, listCursorDesktopThreads } from '../../runtime/cursor/desktop-bridge-client.js';
import { inspectCursorDesktopHookActivity } from '../../runtime/cursor/desktop-diagnostics.js';
import {
  findCursorSessionFileById,
  inspectCursorTranscriptTail,
} from '../../runtime/cursor/session-index.js';
import {
  ensureZcodeTmuxInputSession,
} from '../../runtime/zcode/tmux-provider.js';
import {
  bootstrapCodexThreadLocally,
  type BootstrapCodexThreadParams,
} from './runtime-settings.js';
import {
  DEFAULT_CAPTURE_LINES,
  classifyCodexThreadKeyInput,
  CODEX_THREAD_UNSUPPORTED_KEYS,
  isPureSpecialKeySyntax,
  normalizeCaptureLines,
  parseTmuxKeySequence,
  parseTmuxScreenArgs,
  parseTmuxSendActions,
  parseTmuxSetArgs,
  validateTmuxSessionName,
} from './tmux-args.js';
import type { CodexTuiSelectionPromptChoice } from '../../runtime/codex/tmux-provider.js';
import {
  inspectRuntimeTmuxInput,
  transitionRuntimeTmuxInputState,
  resolveRuntimeTmuxSteerOperation,
  sendRuntimeTmuxInput,
} from '../../runtime/tmux/input-state-machine.js';
export {
  buildCodexResumeTmuxCommand,
  captureTmuxScreen,
  codexTmuxSessionName,
  createOrAttachTmuxSession,
  hasTmuxSession,
  listTmuxSessions,
  sendTmuxActions,
  sendTmuxActionsAndCapture,
  sendTmuxInterrupt,
  startCodexResumeTmuxSession,
  type StartCodexResumeTmuxSessionParams,
} from '../../runtime/tmux/runtime.js';

const SEND_ACTION_DELAY_MS = 500;
const CAPTURE_AFTER_SEND_DELAY_MS = 250;

export function codexAppServerTurnOptions(binding: ChannelChat, session: BridgeSession): Record<string, unknown> {
  const config = resolveSessionRuntimeConfig(binding, session);
  return appServerTurnOptions({ workingDirectory: getSessionWorkingDirectory(session) || undefined,
    model: resolveCodexInvocationModel(binding, session, {
      resuming: Boolean(getCodexThreadId(session, binding)),
    }), modelReasoningEffort: config.reasoningEffort,
    codexMode: config.mode, sandboxMode: config.sandboxMode, networkAccessEnabled: config.networkAccessEnabled });
}

export async function releaseLegacyCodexTmuxWriter(
  store: BridgeStore,
  session: BridgeSession,
  threadId: string,
  cleanup = cleanupRuntimeTmuxSession,
): Promise<void> {
  const sessionName = getSessionRuntimeTmuxSessionName(session);
  if (!sessionName || sessionName !== codexTmuxSessionName(threadId)) return;
  const result = await cleanup({ sessionName, runtime: 'codex', ignoreMissing: true });
  if (result.error) {
    throw new Error(`app-server 已就绪，但无法结束旧 Codex tmux writer；未恢复线程、未发送输入：${result.error}`);
  }
  store.updateSession(session.id, clearSessionTmuxBindingUpdate());
}

/** Ordinary input and explicit provider preparation must select the same backend. */
export async function prepareCodexAppServerForBinding(
  store: BridgeStore,
  binding: ChannelChat,
  session: BridgeSession,
  options: {
    createIfMissing?: boolean;
    onRecoveredMissingThread?: (oldThreadId: string, newThreadId: string) => void | Promise<void>;
  } = {},
) {
  if ((getSessionActiveRuntime(session) || 'codex') !== 'codex') return undefined;
  const threadId = getCodexThreadId(session, binding);
  const config = resolveSessionRuntimeConfig(binding, session);
  const baseParams = {
    sessionId: session.id,
    createIfMissing: options.createIfMissing,
    endpoint: session.runtime?.codex?.appServerEndpoint,
    cwd: getSessionWorkingDirectory(session) || undefined,
    sandbox: config.mode === 'yolo' ? 'danger-full-access' as const : config.sandboxMode,
    approvalPolicy: config.mode === 'yolo' ? 'never' as const : 'on-request' as const,
    developerInstructions: getSessionSystemPrompt(session),
    config: {
      ...(config.reasoningEffort ? { model_reasoning_effort: config.reasoningEffort } : {}),
      ...(typeof config.networkAccessEnabled === 'boolean'
        ? { 'sandbox_workspace_write.network_access': config.networkAccessEnabled } : {}),
    },
  };
  let prepared: CodexAppServerSession | undefined;
  let recoveredFromThreadId: string | undefined;
  try {
    prepared = await prepareCodexAppServerSession({
      ...baseParams,
      threadId,
      model: resolveCodexInvocationModel(binding, session, { resuming: Boolean(threadId) }),
      beforeResumeLegacyThread: threadId && !session.runtime?.codex?.appServerEndpoint
        ? () => releaseLegacyCodexTmuxWriter(store, session, threadId)
        : undefined,
    });
  } catch (error) {
    if (options.createIfMissing === false || !threadId || !isCodexThreadNotFoundError(error)) {
      throw error;
    }
    await releaseCodexAppServerSession(session.id).catch(() => {});
    store.updateSessionCodexThreadId(session.id, '');
    recoveredFromThreadId = threadId;
    prepared = await prepareCodexAppServerSession({
      ...baseParams,
      threadId: undefined,
      model: resolveCodexInvocationModel(binding, session, { resuming: false }),
      beforeResumeLegacyThread: undefined,
    });
  }
  if (prepared) {
    store.updateSession(session.id, { runtime: { codex: {
      threadId: prepared.threadId,
      appServerEndpoint: prepared.endpoint,
    } } });
    if (recoveredFromThreadId) {
      await options.onRecoveredMissingThread?.(recoveredFromThreadId, prepared.threadId);
    }
  }
  return prepared;
}

const appServerViewsStarting = new Map<string, Promise<void>>();

/** View readiness never gates protocol input. The suffix keeps legacy writer panes separate. */
export function scheduleCodexAppServerView(options: {
  store: BridgeStore;
  binding: ChannelChat;
  session: BridgeSession;
  handle: CodexAppServerSession;
  notify?: (message: string) => void | Promise<void>;
}, deps = { hasTmuxSession, startCodexAppServerView }): Promise<void> {
  const { store, binding, session, handle } = options;
  const key = `${session.id}:${handle.endpoint}:${handle.threadId}`;
  const pending = appServerViewsStarting.get(key);
  if (pending) return pending;
  const sessionName = `${codexTmuxSessionName(handle.threadId)}-view`;
  const stillBound = () => {
    const current = store.getSession(session.id);
    return store.getChannelChat(binding.channelType, binding.chatId)?.bridgeSessionId === session.id
      && current?.runtime?.codex?.threadId === handle.threadId
      && current?.runtime?.codex?.appServerEndpoint === handle.endpoint;
  };
  const operation = (async () => {
    if (!stillBound()) return;
    const exists = await deps.hasTmuxSession(sessionName);
    if (!stillBound()) return;
    if (!exists.exists) {
      await deps.startCodexAppServerView({ sessionName,
        threadId: handle.threadId, bridgeSessionId: session.id,
        remoteEndpoint: handle.endpoint, workingDirectory: getSessionWorkingDirectory(session) });
    }
    if (!stillBound()) return;
    store.updateSession(session.id, setSessionCodexTmuxProviderUpdate({ tmuxSessionName: sessionName, autoEnter: true, threadId: handle.threadId }));
    if (!exists.exists) await options.notify?.([
      handle.remote ? '已检测到 Codex Desktop；新 tmux 已选用 --remote，连接当前共享 Codex 线程。'
        : '已建立 tmux 查看入口，通过 --remote 连接当前共享 Codex 线程。',
      ...(handle.remote?.desktopEnvironmentChanged ? ['已为 Codex Desktop 设置共享连接；如果 Desktop 已在运行，请完全退出后重新打开。'] : []),
    ].join('\n'));
  })().catch(async (error) => {
    if (stillBound()) await options.notify?.(`共享 Codex 对话可继续使用；tmux 查看入口未就绪：${error instanceof Error ? error.message : String(error)}`);
  }).catch((error) => console.warn('[app-server-view] 无法通知查看入口状态:', error))
    .finally(() => { appServerViewsStarting.delete(key); });
  appServerViewsStarting.set(key, operation);
  return operation;
}

function scheduleTmuxMirrorReconcile(
  reconcile: (() => Promise<void>) | undefined,
  context: string,
): void {
  if (!reconcile) return;
  const immediate = setImmediate(() => {
    void reconcile().catch((error) => {
      console.error(`[tmux-command] Mirror reconcile failed during ${context}:`, error);
    });
  });
  immediate.unref?.();
}

function setSessionTmuxSessionName(store: BridgeStore, sessionId: string, tmuxSessionName: string): void {
  store.updateSession(sessionId, {
    runtime: {
      general: { tmuxSessionName },
    },
  });
}

function setSessionTmuxCaptureLinesToml(sessionId: string, tmuxCaptureLines: number): void {
  createConfigService({ migrate: false }).set(
    { kind: 'session', sessionId },
    { session: { tmuxCaptureLines } },
  );
}

function setSessionClaudeProviderToml(sessionId: string, provider: 'sdk' | 'pty' | 'tmux'): void {
  createConfigService({ migrate: false }).set(
    { kind: 'session', sessionId },
    { runtime: { claude: { provider } } },
  );
}

function setSessionTmuxEchoInputToml(sessionId: string, tmuxEchoInput: boolean): void {
  createConfigService({ migrate: false }).set(
    { kind: 'session', sessionId },
    { session: { tmuxEchoInput } },
  );
}

function buildTmuxSwitchSelect(
  sessions: TmuxSessionInfo[],
  scopeSessionId: string,
): NonNullable<OutboundRichCard['selects']> {
  return [{
    id: 'tmux_select',
    placeholder: '选择要绑定的 tmux session',
    options: sessions.map((session, index) => {
      const command = `/tmux-attach ${session.name}`;
      return {
        text: session.name,
        callbackData: buildCommandCallbackData(command, scopeSessionId),
      };
    }),
  }];
}

export interface HandleTmuxBridgeCommandParams {
  command: string;
  args: string;
  store: BridgeStore;
  binding: ChannelChat;
  session: BridgeSession;
  markdown: boolean;
  screenMonitor?: {
    key: string;
    stopCallbackData?: string;
    deliver: (text: string) => Promise<void>;
    card?: {
      update: (text: string, statusText: string) => void;
      actions?: (actions: StructuredStreamingUiActionButton[][]) => void;
      finish: (status: 'completed' | 'interrupted' | 'error', text: string) => Promise<boolean>;
    };
  };
  richCard?: (card: OutboundRichCard) => void;
  autoRecoverProviderSession?: boolean;
  suppressSuccessfulResponse?: boolean;
  inputAbortSignal?: AbortSignal;
  tmuxProviderAutoForward?: boolean;
  beforeInputSubmission?: () => void;
  loopTaskId?: string;
  onTmuxProviderAutoForwarded?: () => Promise<void> | void;
  onAppServerPrepared?: (handle: CodexAppServerSession) => void;
  reconcileMirrorSubscriptions?: () => Promise<void>;
  requestCodexTuiSelection?: (
    selectionPrompt: RuntimeTmuxSelectionPrompt,
    options: {
      sessionId: string;
      autoForwardRecovery?: {
        target: string;
        actions: TmuxSendAction[];
        loopTaskId?: string;
      };
    },
  ) => Promise<CodexTuiSelectionPromptChoice | null>;
  notifyBackgroundOperation?: (message: string, options?: { force?: boolean }) => Promise<void> | void;
}

interface TmuxScreenMonitor {
  timer: ReturnType<typeof setTimeout>;
  target: string;
  lines: number;
  runtime?: RuntimeTmuxKind;
  appServerView?: boolean;
  intervalSeconds: number;
  markdown: boolean;
  deliver: (text: string) => Promise<void>;
  stopCallbackData?: string;
  card?: {
    update: (text: string, statusText: string) => void;
    actions?: (actions: StructuredStreamingUiActionButton[][]) => void;
    finish: (status: 'completed' | 'interrupted' | 'error', text: string) => Promise<boolean>;
  };
  busy: boolean;
  stopped: boolean;
  refresh?: () => Promise<{ text: string; statusText: string }>;
}

const screenMonitors = new Map<string, TmuxScreenMonitor>();

function stopAllTmuxScreenMonitors(): number {
  const monitors = [...screenMonitors.values()];
  for (const monitor of monitors) {
    monitor.stopped = true;
    clearTimeout(monitor.timer);
  }
  screenMonitors.clear();
  return monitors.length;
}

export const _testOnlyTmuxScreenMonitors = {
  activeCount: () => screenMonitors.size,
  stopAll: stopAllTmuxScreenMonitors,
};

function buildTmuxCommandPreview(commands: string[], markdown: boolean): string {
  const normalized = commands.map((command) => command.trim()).filter(Boolean);
  if (normalized.length === 0) return '';
  if (markdown) {
    return [
      '**真实 tmux 底层命令**',
      '',
      buildFencedCodeBlock(normalized.join('\n'), 'sh'),
    ].join('\n').trim();
  }
  return ['真实 tmux 底层命令', '', ...normalized].join('\n').trim();
}

export const _testOnlyTmuxCommandFormatting = {
  buildCommandPreview: buildTmuxCommandPreview,
};

function appendTmuxCommandPreview(response: string, commands: string[], markdown: boolean): string {
  const preview = buildTmuxCommandPreview(commands, markdown);
  return preview ? [response, preview].filter(Boolean).join('\n\n') : response;
}

function getCaptureLines(session: BridgeSession): number {
  return normalizeCaptureLines(getSessionTmuxCaptureLines(session) || DEFAULT_CAPTURE_LINES);
}

function getProviderAutoEnter(): boolean {
  return true;
}

function getEchoInput(session: BridgeSession): boolean {
  return getSessionTmuxEchoInput(session) === true;
}

function formatOnOff(value: boolean): string {
  return value ? 'on' : 'off';
}

function truncateTmuxErrorBlock(value: string | undefined, limit = 1_500): string | undefined {
  if (!value) return undefined;
  const normalized = value.replace(/\s+$/g, '');
  return normalized.length > limit ? `${normalized.slice(0, limit)}...` : normalized;
}

function formatCodexTmuxLaunchFailure(error: CodexResumeTmuxLaunchError, markdown: boolean): string {
  const details = error.details;
  const diagnosticCommands = details.commands
    .filter((command) => command !== details.killCommand)
    .slice(-6)
    .join('\n');
  const sections = [
    buildCommandFields(
      'Codex tmux 启动失败',
      [
        ['tmux session', details.sessionName],
        ['启动探测结束时 session 存活', details.sessionExists === undefined
          ? undefined
          : details.sessionExists
            ? details.killCommand ? 'yes（随后已清理）' : 'yes'
            : 'no'],
        ['codex_thread_id', details.threadId],
        ['cwd', details.workingDirectory],
        ['失败原因', details.reason],
        ['最后错误', details.lastError],
        ['最后屏幕', truncateTmuxErrorBlock(details.lastScreen, 500)],
      ],
      [
        '未发送本次 tmux 输入，也没有更新 tmux Provider 绑定。',
        '请根据原进程输出修复 Codex TUI 启动问题；修复后重新发送原消息或 `/p tmux`。',
      ],
      markdown,
    ),
  ];
  const launchOutput = truncateTmuxErrorBlock(details.launchOutput);
  if (launchOutput) {
    sections.push(markdown
      ? `**原进程输出**\n${buildFencedCodeBlock(launchOutput, 'text')}`
      : `原进程输出\n${launchOutput}`);
  }
  if (diagnosticCommands) {
    sections.push(markdown
      ? `**诊断命令**\n${buildFencedCodeBlock(diagnosticCommands, 'sh')}`
      : `诊断命令\n${diagnosticCommands}`);
  }
  return sections.join('\n\n');
}

function formatTmuxError(error: unknown, markdown = false): string {
  if (error instanceof CodexResumeTmuxLaunchError) {
    return formatCodexTmuxLaunchFailure(error, markdown);
  }
  const message = error instanceof Error ? error.message : String(error);
  if (/ENOENT/.test(message)) {
    return process.platform === 'win32'
      ? '没有找到 tmux 兼容命令。Windows 上请安装 psmux 并确认兼容的 `tmux` 命令在 PATH 中。'
      : '没有找到 `tmux` 命令，请先安装 tmux 并确认它在 PATH 中。';
  }
  return `tmux 执行失败：${message}`;
}

function buildTmuxSwitchResponse(
  sessions: TmuxSessionInfo[],
  currentName: string | undefined,
  markdown: boolean,
): string {
  if (sessions.length === 0) {
    return buildCommandFields(
      'tmux session 选择',
      [],
      ['当前没有 tmux session。可发送 `/tmux-new <name>` 新建并绑定。'],
      markdown,
    );
  }

  const lines = sessions.map((session, index) => {
    const marker = session.name === currentName ? '*' : ' ';
    const attached = Number(session.attached || '0');
    return `${marker} ${index + 1}. ${session.name}  windows=${session.windows || '?'} attached=${attached}`;
  });
  return [
    buildCommandFields(
      'tmux session 选择',
      [
        ['当前绑定', currentName || '未绑定'],
        ['选择方式', '`/tmux-attach <session>`'],
      ],
      ['下面的列表类似 `Ctrl+b s` 的 session 选择；`*` 表示当前绑定。'],
      markdown,
    ),
    markdown ? buildFencedCodeBlock(lines.join('\n'), 'text') : lines.join('\n'),
  ].join('\n\n');
}

function buildTmuxSwitchCommandCard(
  sessions: TmuxSessionInfo[],
  scopeSessionId: string,
): OutboundRichCard {
  if (sessions.length === 0) {
    return {
      title: 'tmux session 选择',
      subtitle: '当前没有 tmux session。',
      template: 'blue',
      sections: [{
        text: '可以发送纯文本命令 `/tmux-new <name>` 新建并绑定。',
      }],
    };
  }

  return {
    title: 'tmux session 选择',
    subtitle: '点击“绑定”会执行对应命令；也可以继续发送纯文本命令。',
    template: 'blue',
    table: {
      pageSize: 10,
      rowHeight: 'low',
      freezeFirstColumn: false,
      columns: [
        { name: 'session', displayName: 'session', width: '260px' },
        { name: 'windows', displayName: '窗口', width: '80px', horizontalAlign: 'right' },
        { name: 'attached', displayName: '连接', width: '80px', horizontalAlign: 'right' },
        { name: 'command', displayName: '命令', width: '320px' },
      ],
      rows: sessions.map((tmuxSession) => ({
        session: tmuxSession.name,
        windows: Number(tmuxSession.windows || '0'),
        attached: Number(tmuxSession.attached || '0'),
        command: `/tmux-attach ${tmuxSession.name}`,
      })),
    },
    sections: [],
    selects: buildTmuxSwitchSelect(sessions, scopeSessionId),
    footer: [
      '纯文本命令：`/tmux-attach <session>` 绑定指定 session。',
      '表格横向可滚动；长 session 名和命令会省略，可悬浮或点击查看。',
    ],
  };
}

function tmuxDirectHelp(): string[] {
  return [
    '普通文本：直接写在 `/tmux` 后面，例如 `/tmux pwd`；如果整段不是特殊键序列，尖括号会按原文发送。',
    '纯特殊键序列：`/tmux <C-c><Enter>` 会按顺序发送 Ctrl+C 和 Enter。',
    '特殊键：使用 `/tmux-key`（或 `/tmux-keys`）和尖括号，例如 `/tmux-key <Enter>`、`/tmux-key <Tab>`、`/tmux-key <Esc>`。',
    'Ctrl/Cmd：写成 `/tmux-key <C-c>`、`/tmux-key <Ctrl+C>` 或 `/tmux-key <Cmd+C>`，都会按 tmux 的 `C-c` 形式发送。',
    'Option/Alt：写成 `/tmux-key <Option+Enter>`、`/tmux-key <Alt+Enter>` 或 tmux 原生命名 `/tmux-key <M-Enter>`。',
    '混合按键：`/tmux-keys git status<Enter><C-c>` 会先输入普通字符，再按回车，再发 Ctrl+C。',
  ];
}

function tmuxCommandFamilyHelp(): string[] {
  return [
    '`/tmux-switch`：列出 tmux sessions，类似 `Ctrl+b s`。',
    '`/tmux-attach <session>`：把当前 IM 会话绑定到指定 tmux session。',
    '`/tmux-new [session]`：新建并绑定 tmux session；如果已存在，会提示并直接绑定。',
    '`/tmux-status`：查看当前绑定到哪个 tmux session，以及当前展示行数。',
    '`/tmux-set lines <1-500>`：设置 `/tmux ...` 自动截屏返回的行数，默认 20。',
    '`/tmux-set echo on|off`：设置 `/tmux ...` 发送后是否在回复里回显输入内容。',
    '`/tmux-screen [lines] [seconds]s`：查看当前绑定 tmux session 的屏幕状态；`lines` 只对本次/本轮定时生效。',
    '`/tmux-screen 5s`：使用默认行数，并每 5 秒刷新一次。',
    '`/tmux-screen 120 5s`：临时展示 120 行，并每 5 秒刷新一次；最低间隔 3 秒。',
    '`/tmux-screen stop`：停止当前聊天的 tmux 屏幕定时刷新。',
    '`/tmux ...`：把后面的普通文本发送给当前绑定的 tmux session，并自动截屏返回；尖括号按原文发送。',
    '`/tmux-key ...` / `/tmux-keys ...`：解析 `<Enter>`、`<C-c>` 等特殊键，适合需要按键控制或混合文本/按键的场景。',
  ];
}

function tmuxFullHelp(): string[] {
  return [
    ...tmuxCommandFamilyHelp(),
    ...tmuxDirectHelp(),
  ];
}

function buildTmuxStatusResponse(session: BridgeSession, markdown: boolean): string {
  return buildCommandFields(
    'tmux 状态',
    [
      ['当前绑定', getSessionTmuxSessionName(session) || '未绑定'],
      ['展示行数', `${getCaptureLines(session)}`],
      ['输入回显', formatOnOff(getEchoInput(session))],
    ],
    ['查看当前 IM 会话绑定到哪个 tmux session，以及 `/tmux ...` 自动截屏返回的展示行数和发送设置。'],
    markdown,
  );
}

function buildTmuxOverviewResponse(session: BridgeSession, markdown: boolean): string {
  return buildCommandFields(
    'tmux',
    [
      ['当前绑定', getSessionTmuxSessionName(session) || '未绑定'],
      ['展示行数', `${getCaptureLines(session)}`],
      ['输入回显', formatOnOff(getEchoInput(session))],
    ],
    tmuxFullHelp(),
    markdown,
  );
}

function shouldAppendAutoEnter(actions: TmuxSendAction[]): boolean {
  const lastAction = actions.at(-1);
  return !(lastAction?.type === 'key' && lastAction.key === 'Enter');
}

function applyAutoEnter(actions: TmuxSendAction[]): TmuxSendAction[] {
  return shouldAppendAutoEnter(actions)
    ? [...actions, { type: 'key', key: 'Enter' }]
    : actions;
}

function applyPlainTextTmuxActions(
  actions: TmuxSendAction[],
): TmuxSendAction[] {
  return applyAutoEnter(actions);
}

function buildInputEchoBlock(input: string, markdown: boolean): string {
  const { text, truncated } = sanitizeInput(input, 12_000);
  const body = markdown ? buildFencedCodeBlock(text, 'text') : text;
  const suffix = truncated ? '\n\n（输入内容过长已截断）' : '';
  return [
    buildCommandFields('tmux 输入回显', [], [], markdown),
    '',
    body + suffix,
  ].join('\n').trim();
}

function buildTmuxCaptureResponse(
  screen: string,
  lines: number,
  commands: string[],
  markdown: boolean,
  options?: { echoInput?: string },
): string {
  const { text, truncated } = sanitizeInput(screen || '(empty)', 24_000);
  const body = markdown ? buildFencedCodeBlock(text, 'sh') : text;
  const suffix = truncated ? '\n\n（屏幕内容过长已截断）' : '';
  return appendTmuxCommandPreview([
    ...(options?.echoInput !== undefined ? [buildInputEchoBlock(options.echoInput, markdown), ''] : []),
    body + suffix,
    '',
    buildCommandFields(
      'tmux 发送结果',
      [['展示行数', `${lines}`]],
      [],
      markdown,
    ),
  ].join('\n').trim(), commands, markdown);
}

function buildTmuxScreenResponse(
  target: string,
  screen: string,
  lines: number,
  markdown: boolean,
  options?: {
    intervalSeconds?: number;
    monitorStarted?: boolean;
    commands?: string[];
    selectionPrompt?: RuntimeTmuxSelectionPrompt;
    appServerView?: boolean;
  },
): string {
  const { text, truncated } = sanitizeInput(screen || '(empty)', 24_000);
  const screenBlock = markdown ? buildFencedCodeBlock(text, 'sh') : text;
  const suffix = truncated ? '\n\n（屏幕内容过长已截断）' : '';
  const notes = [
    '只查看当前屏幕，不发送任何按键。',
    ...(options?.appServerView
      ? ['这是连接同一 Codex thread 的查看客户端，不是消息执行通道；它停在交互提示不会阻塞 app-server 请求。']
      : []),
  ];
  if (options?.intervalSeconds) {
    notes.push(options.monitorStarted
      ? `已开启定时刷新：每 ${options.intervalSeconds} 秒刷新一次；发送 \`/tmux-screen stop\` 停止。`
      : `定时刷新：每 ${options.intervalSeconds} 秒。`);
  }
  if (options?.selectionPrompt) {
    notes.push(options.appServerView
      ? `当前查看客户端停在 ${formatRuntimeTmuxSelectionPrompt(options.selectionPrompt)}；只影响这个 view。`
      : `检测到 ${formatRuntimeTmuxSelectionPrompt(options.selectionPrompt)}。`);
  }
  const response = [
    buildCommandFields(
      options?.appServerView ? 'Codex app-server 查看屏幕' : 'tmux 当前屏幕状态',
      [
        ['tmux session', target],
        ...(options?.appServerView ? [['用途', '只读查看入口（非执行通道）'] as [string, string]] : []),
        ['展示行数', `${lines}`],
        ...(options?.intervalSeconds ? [['定时刷新', `${options.intervalSeconds}s`] as [string, string]] : []),
      ],
      notes,
      markdown,
    ),
    '',
    screenBlock + suffix,
  ].join('\n').trim();
  return appendTmuxCommandPreview(response, options?.commands || [], markdown);
}

function describeCursorHookStep(step: string | undefined, toolName: string | undefined): string {
  const tool = toolName ? ` · ${toolName}` : '';
  switch (step) {
    case 'beforeShellExecution': return `执行命令中${tool}`;
    case 'afterShellExecution': return `命令已完成${tool}`;
    case 'preToolUse': return `调用工具中${tool}`;
    case 'postToolUse': return `工具已完成${tool}`;
    case 'afterAgentThought': return '思考中';
    case 'stop':
    case 'sessionEnd': return '正在结束 turn';
    default: return step ? `${step}${tool}` : '暂无 hook 活动';
  }
}

async function buildCursorDesktopStatusResponse(
  session: BridgeSession,
  binding: ChannelChat,
  markdown: boolean,
  intervalSeconds?: number,
): Promise<{ text: string; statusText: string }> {
  const sessionId = getSessionCursorSessionId(session);
  if (!sessionId) {
    const text = buildCommandFields(
      'Cursor Desktop 后端状态',
      [['Provider', 'tmux'], ['Cursor session', '未绑定']],
      ['当前会话尚未绑定 Cursor Desktop thread。'],
      markdown,
    );
    return { text, statusText: 'Cursor Desktop · 未绑定' };
  }

  let bridgeError: string | undefined;
  const normalizedSessionId = sessionId.toLowerCase();
  const thread = await listCursorDesktopThreads()
    .then((threads) => threads.find((candidate) => candidate.id.toLowerCase() === normalizedSessionId))
    .catch((error: unknown) => {
      bridgeError = error instanceof Error ? error.message : String(error);
      return undefined;
    });
  const summary = findCursorSessionFileById(sessionId, getSessionWorkingDirectory(session) || undefined);
  const isCloudThread = thread?.source === 'cloud' || summary?.desktopSource === 'cloud' || sessionId.startsWith('bc-');
  const transcript = summary?.filePath ? inspectCursorTranscriptTail(summary.filePath) : null;
  const hook = isCloudThread ? null : await inspectCursorDesktopHookActivity(sessionId);
  const liveDesktopModel = isCloudThread && !summary?.model && thread
    ? await getCursorDesktopModels(sessionId).then((result) => result.selectedModels[0]).catch(() => undefined)
    : undefined;
  const backendStatus = thread?.status || (bridgeError ? 'bridge-error' : 'not-found');
  const actualModel = hook?.model || hook?.modelId || summary?.model || liveDesktopModel || resolveDisplayedCursorModel(session, binding);
  const sessionTypeLabel = summary?.isProject
    ? 'Cursor Project (Cloud)'
    : isCloudThread
      ? 'Cursor Cloud'
      : 'Cursor Desktop (Local)';
  const refreshedAt = formatLocalClockTime(Date.now()) || '--:--:--';
  const text = buildCommandFields(
    'Cursor Desktop 后端状态',
    [
      ['Provider', 'tmux'],
      ['会话类型', sessionTypeLabel],
      ['Cursor session', sessionId],
      ['后端状态', backendStatus],
      ['标题', thread?.title || summary?.title],
      ['模型', actualModel],
      ['Generation', hook?.generationId],
      ...(!isCloudThread ? [
        ['最新活动', describeCursorHookStep(hook?.step, hook?.toolName)] as [string, string],
        ['Hook 更新时间', hook?.updatedAt] as [string, string | undefined],
      ] : []),
      ['Transcript 末项', transcript
        ? [transcript.recordType, transcript.status].filter(Boolean).join(' · ')
        : isCloudThread
          ? '云端会话（通过 Desktop Bridge 实时同步）'
          : '不可用'],
      ['Transcript 更新时间', transcript?.updatedAt],
      ['Transcript 大小', transcript ? `${transcript.size} bytes` : undefined],
      ['工作目录', summary?.cwd || getSessionWorkingDirectory(session)],
      ['Transcript', summary?.filePath],
      ['Hook log', hook?.logPath],
      ...(intervalSeconds ? [['定时刷新', `${intervalSeconds}s`] as [string, string]] : []),
      ...(bridgeError ? [['Bridge 错误', bridgeError] as [string, string]] : []),
    ],
    [
      backendStatus === 'running'
        ? 'running 来自 Cursor 客户端内部 agent/composer store；即使 transcript 暂无增量，也表示后端仍在执行。'
        : isCloudThread
          ? '后端状态与模型来自 Cursor Desktop Bridge（云端/项目会话无本地 hook 与 JSONL transcript）。'
          : '后端状态来自 Cursor Desktop Bridge；hook 与 transcript 仅用于补充诊断。',
      ...(intervalSeconds ? ['发送 `/tmux-screen stop` 停止刷新。'] : []),
    ],
    markdown,
  );
  return {
    text,
    statusText: `Cursor Desktop · ${backendStatus} · ${refreshedAt}`,
  };
}

export const _testOnlyCursorDesktopStatus = {
  build: buildCursorDesktopStatusResponse,
};

function formatRuntimeTmuxSelectionPrompt(selectionPrompt: RuntimeTmuxSelectionPrompt): string {
  if (selectionPrompt.runtime === 'codex') {
    const action = selectionPrompt.defaultChoice
      ? `默认动作：${selectionPrompt.defaultChoice}`
      : '需要用户选择';
    return `Codex ${selectionPrompt.kind} selection prompt（${action}）`;
  }
  const action = selectionPrompt.kind === 'onboarding'
    ? '默认动作：Enter'
    : selectionPrompt.kind === 'bypass_permissions'
      ? '等待用户选择是否接受风险'
      : '自动选择肯定项并确认';
  return `Claude ${selectionPrompt.kind} prompt（${action}）`;
}

function formatRuntimeTmuxAutoForwardReadinessError(
  runtime: RuntimeTmuxKind,
  readiness: Pick<RuntimeTmuxReadinessResult, 'lastError' | 'lastScreen' | 'paneDead' | 'selectionPrompt'>,
  markdown: boolean,
): string {
  const runtimeName = runtime === 'claude' ? 'Claude Code' : 'Codex';
  if (readiness.paneDead) {
    const status = readiness.paneDead.status !== undefined ? `（exit ${readiness.paneDead.status}）` : '';
    const { text, truncated } = sanitizeInput(readiness.lastScreen || readiness.paneDead.line, 12_000);
    const screenBlock = markdown ? buildFencedCodeBlock(text, 'text') : text;
    const suffix = truncated ? '\n\n（屏幕内容过长已截断）' : '';
    return [
      `${runtimeName} tmux Provider pane 已退出${status}，未发送 auto-forward 消息。`,
      '',
      '最后屏幕：',
      screenBlock + suffix,
      '',
      '修复运行时命令后发送 `/p tmux` 重新启动，或用 `/tmux-screen 80` 查看当前 pane。',
    ].join('\n').trim();
  }
  if (readiness.selectionPrompt) {
    return `${runtimeName} TUI 仍停在 ${formatRuntimeTmuxSelectionPrompt(readiness.selectionPrompt)}，未发送 auto-forward 消息。`;
  }
  if (readiness.lastError) {
    return `${runtimeName} tmux readiness 检查失败：${readiness.lastError}，未发送 auto-forward 消息。请用 \`/tmux-screen 80\` 检查。`;
  }
  return `${runtimeName} TUI 未在超时时间内进入可输入状态，未发送 auto-forward 消息。请用 \`/tmux-screen 80\` 检查。`;
}

async function ensureRuntimeTmuxSessionForProvider(
  params: Pick<HandleTmuxBridgeCommandParams, 'store' | 'binding' | 'session' | 'autoRecoverProviderSession' | 'tmuxProviderAutoForward' | 'reconcileMirrorSubscriptions' | 'requestCodexTuiSelection' | 'notifyBackgroundOperation' | 'loopTaskId'> & {
    pendingAutoForwardActions?: TmuxSendAction[];
  },
): Promise<{
  target: string | undefined;
  commands: string[];
  recovered: boolean;
  error?: string;
  kimiSubmission?: {
    sessionFilePath?: string;
    sessionId?: string;
    cwd?: string;
    startOffset: number;
  };
}> {
  const { store, binding, session } = params;
  const runtimeTarget = getSessionRuntimeTmuxSessionName(session) || '';
  const manualTarget = getSessionTmuxSessionName(session) || '';
  const configuredTarget = runtimeTarget || manualTarget;
  const hasManualOnlyTarget = !runtimeTarget && Boolean(manualTarget);
  const runtimeProvider = resolveEffectiveRuntimeProvider(session, binding);
  if (runtimeProvider.provider !== 'tmux') {
    return { target: configuredTarget || undefined, commands: [], recovered: false };
  }
  if (runtimeProvider.runtime === 'cursor' && resolveCursorTransport(session) === 'desktop') {
    return { target: undefined, commands: [], recovered: false, error: '当前 Cursor 会话由桌面对话接收输入，请直接发送普通消息。' };
  }
  if (runtimeProvider.runtime === 'claude') {
    const claudeSessionId = getSessionClaudeSessionId(session) || undefined;
    const target = configuredTarget || claudeTmuxSessionName(claudeSessionId || session.id);
    if (!configuredTarget && params.autoRecoverProviderSession !== true) {
      return {
        target: undefined,
        commands: [],
        recovered: false,
        error: 'Claude tmux Provider 缺少 tmux session。请先发送 `/provider tmux` 初始化当前 Claude Code tmux 绑定。',
      };
    }
    const inspected = await inspectRuntimeTmuxInput({
      runtime: 'claude',
      sessionName: target,
      hasSession: () => hasTmuxSession(target),
    });
    let upgradeExisting = false;
    if (inspected.exists) {
      if (!configuredTarget) {
        store.updateSession(session.id, setSessionClaudeTmuxProviderUpdate({
          tmuxSessionName: target,
          autoEnter: getProviderAutoEnter(),
        }));
        setSessionClaudeProviderToml(session.id, 'tmux');
        scheduleTmuxMirrorReconcile(params.reconcileMirrorSubscriptions, 'existing Claude provider binding');
      }
      let readinessCommands: string[] = [];
      let existingScreen: string | undefined;
      if (
        params.tmuxProviderAutoForward === true
        && inspected.needsReadiness
      ) {
        console.log('[tmux-command] Waiting for existing Claude tmux provider session before auto-forward:', {
          event: 'tmux.provider.claude.existing.wait_ready',
          bridge_session_id: session.id,
          tmux_session: target,
          input_state: inspected.state.state,
        });
        const readiness = await waitForRuntimeTmuxReady({
          runtime: 'claude',
          sessionName: target,
          target: `${target}:0.0`,
          onSelectionPrompt: async (selectionPrompt) => {
            if (selectionPrompt.runtime !== 'claude' || selectionPrompt.kind !== 'bypass_permissions') return undefined;
            return params.requestCodexTuiSelection?.(selectionPrompt, {
              sessionId: session.id,
              ...(params.tmuxProviderAutoForward === true && params.pendingAutoForwardActions
                ? { autoForwardRecovery: { target, actions: params.pendingAutoForwardActions, ...(params.loopTaskId ? { loopTaskId: params.loopTaskId } : {}) } }
                : {}),
            });
          },
        });
        if (!readiness.ready) {
          return {
            target,
            commands: [inspected.command || '', ...readiness.commands].filter(Boolean),
            recovered: false,
            error: formatRuntimeTmuxAutoForwardReadinessError('claude', readiness, true),
          };
        }
        readinessCommands = readiness.commands;
        existingScreen = readiness.lastScreen;
      }
      let legacyIdentityError: ClaudeTmuxSessionIdentityError | undefined;
      try {
        const actualId = await readClaudeTmuxSessionId(target);
        if (claudeSessionId && actualId !== claudeSessionId) throw new Error(`Claude tmux 窗口会话 ${actualId} 与保存的绑定 ${claudeSessionId} 不一致，未发送消息，请先修正绑定。`);
      } catch (error) {
        // Only migrate an old Claude launch without identity arguments. Failed
        // reads, malformed IDs and ambiguous commands are not legacy evidence.
        if (!(error instanceof ClaudeTmuxSessionIdentityError)
          || /--(?:session-id|resume)\b/u.test(error.launchCommand)
          || !/\b(?:claude(?:\.exe|\.cmd)?|ccr)(?=[\s'"\\]|$)/iu.test(error.launchCommand)) throw error;
        legacyIdentityError = error;
      }
      const compactScreen = compactTerminalScreenText(existingScreen || '');
      const transcriptDisabled = compactScreen.includes('transcriptsavingisoff')
        && compactScreen.includes('claude_code_child_session');
      if (!legacyIdentityError && !transcriptDisabled) {
        return { target, commands: [inspected.command || '', ...readinessCommands].filter(Boolean), recovered: false };
      }
      const cwd = getSessionWorkingDirectory(session) || session.runtime?.claude?.cwd;
      const ownedTarget = target === claudeTmuxSessionName(session.id)
        || Boolean(claudeSessionId && target === claudeTmuxSessionName(claudeSessionId));
      const transcript = claudeSessionId && cwd ? getClaudeSessionJsonlById(claudeSessionId, cwd) : null;
      const conflictingBinding = store.listSessions().some((other) => other.id !== session.id
        && getSessionClaudeSessionId(other) === claudeSessionId
        && Boolean(getSessionRuntimeTmuxSessionName(other))
        && getSessionRuntimeTmuxSessionName(other) !== target);
      if (params.tmuxProviderAutoForward !== true || params.autoRecoverProviderSession !== true
        || !ownedTarget || !transcript || conflictingBinding
        || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(claudeSessionId || '')) {
        transitionRuntimeTmuxInputState('claude', target, 'failed', 'automatic upgrade needs a recoverable independent session');
        throw legacyIdentityError || new Error('Claude 会话记录保存已关闭，且无法确认可恢复的独立会话记录，未自动重建窗口。');
      }
      existingScreen ||= (await tmuxCore.capturePane(`${target}:0.0`, 80)).screen;
      if (!hasClaudePtyInputPrompt(existingScreen) || /esc\s+to\s+interrupt/iu.test(existingScreen)) {
        transitionRuntimeTmuxInputState('claude', target, 'failed', 'automatic upgrade deferred while Claude is busy');
        throw new Error('Claude 旧窗口仍在执行任务或等待交互，未自动重建；任务结束后的下一条消息会自动迁移。');
      }
      upgradeExisting = true;
      console.log('[tmux-command] Automatically upgrading a legacy Claude window:', {
        event: 'tmux.provider.claude.existing.upgrade', bridge_session_id: session.id,
        tmux_session: target, claude_session_id: claudeSessionId,
        reason: transcriptDisabled ? 'inherited child-session marker' : 'legacy launch without session ID',
      });
    }
    if (params.autoRecoverProviderSession !== true || hasManualOnlyTarget) {
      return {
        target,
        commands: inspected.command ? [inspected.command] : [],
        recovered: false,
        error: `tmux session 不存在：${target}。请先发送 \`/provider tmux\` 重新初始化 Claude Code tmux，或发送 \`/tmux-new ${target}\` 手动创建。`,
      };
    }
    const claudeConfig = resolveClaudeRuntimeConfig(session, binding);
    if (!upgradeExisting) await params.notifyBackgroundOperation?.(
      configuredTarget
        ? `tmux session \`${target}\` 不存在，正在后台重新启动 Claude Code TUI。`
        : `Claude tmux Provider 缺少 tmux session，正在后台启动 Claude Code TUI \`${target}\`。`,
    );
    const started = await startRuntimeTmuxSession({
      runtime: 'claude',
      sessionName: target,
      bridgeSessionId: session.id,
      claudeSessionId,
      workingDirectory: getSessionWorkingDirectory(session),
      executable: claudeConfig.executable,
      model: claudeConfig.model,
      permissionMode: claudeConfig.permissionMode,
      reasoningEffort: claudeConfig.reasoningEffort,
      recreate: true,
      waitReady: true,
      onSelectionPrompt: async (selectionPrompt) => {
        if (selectionPrompt.runtime !== 'claude' || selectionPrompt.kind !== 'bypass_permissions') return undefined;
        return params.requestCodexTuiSelection?.(selectionPrompt, {
          sessionId: session.id,
          ...(params.tmuxProviderAutoForward === true && params.pendingAutoForwardActions
            ? { autoForwardRecovery: { target, actions: params.pendingAutoForwardActions, ...(params.loopTaskId ? { loopTaskId: params.loopTaskId } : {}) } }
            : {}),
        });
      },
    });
    if (!started.ready) {
      const readiness = started.runtime === 'claude' ? started.readiness : undefined;
      return {
        target,
        commands: [inspected.command || '', ...started.commands].filter(Boolean),
        recovered: false,
        error: formatRuntimeTmuxAutoForwardReadinessError('claude', readiness || {
          lastScreen: undefined,
          lastError: undefined,
        }, true),
      };
    }
    if (upgradeExisting && await readClaudeTmuxSessionId(target) !== claudeSessionId) {
      throw new Error('Claude 自动迁移后的会话 ID 与原绑定不一致，未发送消息。');
    }
    store.updateSession(session.id, setSessionClaudeTmuxProviderUpdate({
      tmuxSessionName: target,
      autoEnter: getProviderAutoEnter(),
    }));
    setSessionClaudeProviderToml(session.id, 'tmux');
    scheduleTmuxMirrorReconcile(params.reconcileMirrorSubscriptions, 'recovered Claude provider session');
    return { target, commands: [inspected.command || '', ...started.commands].filter(Boolean), recovered: true };
  }

  if (runtimeProvider.runtime === 'kimi') {
    if (configuredTarget) {
      const inspected = await inspectRuntimeTmuxInput({
        runtime: 'kimi',
        sessionName: configuredTarget,
        hasSession: () => hasTmuxSession(configuredTarget),
      });
      if (
        inspected.exists
        && Boolean(session.runtime?.kimi?.sessionId)
        && !(
          params.tmuxProviderAutoForward === true
          && inspected.needsReadiness
        )
      ) {
        const kimiSubmission = syncKimiTmuxTurnStateFromSession({
          sessionName: configuredTarget,
          sessionId: session.runtime?.kimi?.sessionId,
          cwd: getSessionWorkingDirectory(session),
        });
        return {
          target: configuredTarget,
          commands: inspected.command ? [inspected.command] : [],
          recovered: false,
          ...(session.runtime?.kimi?.sessionId ? {
            kimiSubmission: {
              ...(kimiSubmission.sessionFilePath
                ? { sessionFilePath: kimiSubmission.sessionFilePath }
                : {}),
              sessionId: session.runtime.kimi.sessionId,
              cwd: getSessionWorkingDirectory(session),
              startOffset: kimiSubmission.startOffset,
            },
          } : {}),
        };
      }
      if (params.autoRecoverProviderSession !== true) {
        return {
          target: configuredTarget,
          commands: inspected.command ? [inspected.command] : [],
          recovered: false,
          error: `tmux session 不存在：${configuredTarget}。请先发送 \`/provider tmux\` 重新初始化 Kimi Code tmux。`,
        };
      }
    }
    const kimiConfig = resolveKimiRuntimeConfig(session, binding);
    const prepared = await ensureKimiTmuxInputSession({
      prompt: '',
      sessionId: session.id,
      runtime: 'kimi',
      kimiSessionId: session.runtime?.kimi?.sessionId,
      workingDirectory: getSessionWorkingDirectory(session),
      model: kimiConfig.model || undefined,
    });
    store.updateSession(session.id, {
      ...setSessionKimiIdentityUpdate(prepared.sessionId, prepared.cwd),
      runtime: {
        ...setSessionKimiIdentityUpdate(prepared.sessionId, prepared.cwd).runtime,
        general: { tmuxSessionName: prepared.sessionName },
      },
    });
    scheduleTmuxMirrorReconcile(params.reconcileMirrorSubscriptions, 'initialized Kimi provider session');
    return {
      target: prepared.sessionName,
      commands: [],
      recovered: !prepared.existed,
      kimiSubmission: {
        ...(prepared.sessionFilePath ? { sessionFilePath: prepared.sessionFilePath } : {}),
        sessionId: prepared.sessionId,
        ...(prepared.cwd ? { cwd: prepared.cwd } : {}),
        startOffset: prepared.nextOffset,
      },
    };
  }

  if (runtimeProvider.runtime === 'cursor') {
    if (configuredTarget) {
      const inspected = await inspectRuntimeTmuxInput({
        runtime: 'cursor',
        sessionName: configuredTarget,
        hasSession: () => hasTmuxSession(configuredTarget),
      });
      if (inspected.exists) {
        return {
          target: configuredTarget,
          commands: inspected.command ? [inspected.command] : [],
          recovered: false,
        };
      }
      if (params.autoRecoverProviderSession !== true) {
        return {
          target: configuredTarget,
          commands: inspected.command ? [inspected.command] : [],
          recovered: false,
          error: `tmux session 不存在：${configuredTarget}。请先发送 \`/provider tmux\` 重新初始化 Cursor Agent tmux。`,
        };
      }
    }
    const cursorConfig = resolveCursorRuntimeConfig(session, binding);
    const cursorSessionId = session.runtime?.cursor?.sessionId;
    const prepared = await ensureCursorTmuxInputSession({
      prompt: '',
      sessionId: session.id,
      runtime: 'cursor',
      cursorSessionId,
      cursorForce: cursorConfig.force,
      workingDirectory: getSessionWorkingDirectory(session),
      model: resolveCursorInvocationModel(binding, session, { resuming: Boolean(cursorSessionId) }),
    }, {
      onAuthentication: params.notifyBackgroundOperation
        ? message => { void params.notifyBackgroundOperation!(message, { force: true }); } : undefined,
    });
    const identityUpdate = setSessionCursorIdentityUpdate(prepared.sessionId, prepared.cwd);
    store.updateSession(session.id, {
      ...identityUpdate,
      runtime: {
        ...identityUpdate.runtime,
        general: { tmuxSessionName: prepared.sessionName },
      },
    });
    scheduleTmuxMirrorReconcile(params.reconcileMirrorSubscriptions, 'initialized Cursor provider session');
    return { target: prepared.sessionName, commands: [], recovered: !prepared.existed };
  }

  if (runtimeProvider.runtime === 'zcode') {
    if (configuredTarget) {
      const inspected = await inspectRuntimeTmuxInput({
        runtime: 'zcode',
        sessionName: configuredTarget,
        hasSession: () => hasTmuxSession(configuredTarget),
      });
      if (inspected.exists) {
        return {
          target: configuredTarget,
          commands: inspected.command ? [inspected.command] : [],
          recovered: false,
        };
      }
      if (params.autoRecoverProviderSession !== true) {
        return {
          target: configuredTarget,
          commands: inspected.command ? [inspected.command] : [],
          recovered: false,
          error: `tmux session 不存在：${configuredTarget}。请先发送 \`/provider tmux\` 重新初始化 ZCode tmux。`,
        };
      }
    }
    const zcodeConfig = resolveZcodeRuntimeConfig(session, binding);
    const prepared = await ensureZcodeTmuxInputSession({
      prompt: '',
      sessionId: session.id,
      runtime: 'zcode',
      zcodeSessionId: session.runtime?.zcode?.sessionId,
      zcodeMode: zcodeConfig.mode,
      workingDirectory: getSessionWorkingDirectory(session),
      model: zcodeConfig.model || undefined,
    });
    const identityUpdate = setSessionZcodeIdentityUpdate(prepared.sessionId, prepared.cwd);
    store.updateSession(session.id, {
      ...identityUpdate,
      runtime: {
        ...identityUpdate.runtime,
        general: { tmuxSessionName: prepared.sessionName },
      },
    });
    scheduleTmuxMirrorReconcile(params.reconcileMirrorSubscriptions, 'initialized ZCode provider session');
    return { target: prepared.sessionName, commands: [], recovered: !prepared.existed };
  }

  let threadId = getCodexThreadId(session, binding);
  if (!threadId && !hasManualOnlyTarget && params.autoRecoverProviderSession === true) {
    await params.notifyBackgroundOperation?.('tmux Provider 缺少 codex_thread_id，正在本地预创建 Codex thread。');
    const runtimeConfig = resolveSessionRuntimeConfig(binding, session);
    const bootstrapParams: BootstrapCodexThreadParams = {
      session,
      binding,
      mode: runtimeConfig.mode,
      sandboxMode: runtimeConfig.sandboxMode as BootstrapCodexThreadParams['sandboxMode'],
      networkAccessEnabled: runtimeConfig.networkAccessEnabled,
      modelReasoningEffort: runtimeConfig.reasoningEffort as BootstrapCodexThreadParams['modelReasoningEffort'],
      skipGitRepoCheck: runtimeConfig.skipGitRepoCheck,
    };
    threadId = await bootstrapCodexThreadLocally(bootstrapParams);
    store.updateSessionCodexThreadId(session.id, threadId);
  }

  const target = configuredTarget || (threadId ? codexTmuxSessionName(threadId) : '');
  if (!target) {
    return {
      target: undefined,
      commands: [],
      recovered: false,
      error: 'tmux Provider 缺少 codex_thread_id，无法自动恢复 Codex TUI。请先发送 `/provider tmux` 重新初始化。',
    };
  }

  const inspected = await inspectRuntimeTmuxInput({
    runtime: 'codex',
    sessionName: target,
    hasSession: () => hasTmuxSession(target),
  });
  if (inspected.exists) {
    const commands = inspected.command ? [inspected.command] : [];
    if (!configuredTarget || !getCodexThreadId(session, binding)) {
      store.updateSession(session.id, setSessionCodexTmuxProviderUpdate({
        tmuxSessionName: target,
        autoEnter: getProviderAutoEnter(),
        threadId,
      }));
      scheduleTmuxMirrorReconcile(params.reconcileMirrorSubscriptions, 'existing Codex provider binding');
    }
    if (
      params.tmuxProviderAutoForward === true
      && inspected.needsReadiness
    ) {
      console.log('[tmux-command] Waiting for existing Codex tmux provider session before auto-forward:', {
        event: 'tmux.provider.existing.wait_ready',
        bridge_session_id: session.id,
        tmux_session: target,
        thread_id: threadId,
        input_state: inspected.state.state,
        has_selection_handler: typeof params.requestCodexTuiSelection === 'function',
      });
      const readiness = await waitForCodexResumeTmuxReady(target, undefined, {
        onSelectionPrompt: async (selectionPrompt) => {
          if (selectionPrompt.runtime !== 'codex') return undefined;
          return params.requestCodexTuiSelection?.(selectionPrompt, {
            sessionId: session.id,
            ...(params.tmuxProviderAutoForward === true && params.pendingAutoForwardActions
              ? { autoForwardRecovery: { target, actions: params.pendingAutoForwardActions, ...(params.loopTaskId ? { loopTaskId: params.loopTaskId } : {}) } }
              : {}),
          });
        },
      });
      commands.push(...readiness.commands);
      console.log('[tmux-command] Existing Codex tmux provider readiness before auto-forward resolved:', {
        event: 'tmux.provider.existing.ready',
        bridge_session_id: session.id,
        tmux_session: target,
        thread_id: threadId,
        ready: readiness.ready,
        selection_prompt_count: readiness.selectionPrompts?.length || 0,
      });
      if (!readiness.ready) {
        return {
          target,
          commands,
          recovered: false,
          error: formatRuntimeTmuxAutoForwardReadinessError('codex', {
            lastError: readiness.lastError,
            lastScreen: readiness.lastScreen,
            paneDead: readiness.paneDead,
            selectionPrompt: readiness.selectionPrompts?.at(-1),
          }, true),
        };
      }
    }
    return { target, commands, recovered: false };
  }

  if (params.autoRecoverProviderSession !== true || hasManualOnlyTarget) {
    return {
      target,
      commands: inspected.command ? [inspected.command] : [],
      recovered: false,
      error: `tmux session 不存在：${target}。请先发送 \`/provider tmux\` 重新启动 Codex TUI。`,
    };
  }

  if (!threadId) {
    return {
      target,
      commands: inspected.command ? [inspected.command] : [],
      recovered: false,
      error: 'tmux Provider 缺少 codex_thread_id，无法自动恢复 Codex TUI。请先发送 `/provider tmux` 重新初始化。',
    };
  }

  const runtimeConfig = resolveSessionRuntimeConfig(binding, session);
  await params.notifyBackgroundOperation?.(`tmux session \`${target}\` 不存在，正在后台重新启动 Codex TUI。`);
  console.log('[tmux-command] Recovering missing Codex tmux provider session:', {
    event: 'tmux.provider.recover.start',
    bridge_session_id: session.id,
    tmux_session: target,
    thread_id: threadId,
    cwd: getSessionWorkingDirectory(session),
    has_selection_handler: typeof params.requestCodexTuiSelection === 'function',
  });
  const started = await startRuntimeTmuxSession({
    runtime: 'codex',
    sessionName: target,
    threadId,
    bridgeSessionId: session.id,
    workingDirectory: getSessionWorkingDirectory(session),
    model: resolveCodexInvocationModel(binding, session, { resuming: true }),
    sandboxMode: runtimeConfig.sandboxMode as StartCodexResumeTmuxSessionParams['sandboxMode'],
    networkAccessEnabled: runtimeConfig.networkAccessEnabled,
    modelReasoningEffort: runtimeConfig.reasoningEffort as StartCodexResumeTmuxSessionParams['modelReasoningEffort'],
    skipGitRepoCheck: runtimeConfig.skipGitRepoCheck,
    codexMode: runtimeConfig.mode === 'yolo' ? 'yolo' : 'normal',
    permissionMode: runtimeConfig.mode === 'yolo' ? 'never' : 'acceptEdits',
    onSelectionPrompt: async (selectionPrompt) => {
      if (selectionPrompt.runtime !== 'codex') return undefined;
      return params.requestCodexTuiSelection?.(selectionPrompt, {
        sessionId: session.id,
        ...(params.tmuxProviderAutoForward === true && params.pendingAutoForwardActions
          ? { autoForwardRecovery: { target, actions: params.pendingAutoForwardActions, ...(params.loopTaskId ? { loopTaskId: params.loopTaskId } : {}) } }
          : {}),
      });
    },
    onStatus: (message, options) => params.notifyBackgroundOperation?.(message, options),
  });
  console.log('[tmux-command] Recovered missing Codex tmux provider session:', {
    event: 'tmux.provider.recover.done',
    bridge_session_id: session.id,
    tmux_session: target,
    thread_id: threadId,
    ready: started.ready,
    selection_prompt_count: started.runtime === 'codex' ? started.selectionPrompts?.length || 0 : 0,
  });
  store.updateSession(session.id, setSessionCodexTmuxProviderUpdate({
    tmuxSessionName: target,
    autoEnter: getProviderAutoEnter(),
    threadId,
  }));
  scheduleTmuxMirrorReconcile(params.reconcileMirrorSubscriptions, 'recovered Codex provider session');
  return { target, commands: [inspected.command || '', ...started.commands].filter(Boolean), recovered: true };
}

function formatTmuxScreenCardStatus(target: string, lines: number, intervalSeconds: number): string {
  const refreshedAt = formatLocalClockTime(Date.now()) || '--:--:--';
  return `tmux ${target} · ${lines} lines · every ${intervalSeconds}s · ${refreshedAt}`;
}

function buildTmuxScreenStopActions(callbackData: string, stopped: boolean): StructuredStreamingUiActionButton[][] {
  return [[{
    text: stopped ? '已停止' : '停止',
    callbackData,
    type: stopped ? 'default' : 'danger',
    disabled: stopped,
  }]];
}

function buildTmuxAttachResponse(
  title: string,
  fields: Array<[string, string | null | undefined]>,
  screen: string,
  lines: number,
  commands: string[],
  markdown: boolean,
): string {
  const { text, truncated } = sanitizeInput(screen || '(empty)', 24_000);
  const screenBlock = markdown ? buildFencedCodeBlock(text, 'sh') : text;
  const suffix = truncated ? '\n\n（屏幕内容过长已截断）' : '';
  const response = [
    buildCommandFields(
      title,
      fields,
      ['已展示当前 tmux 屏幕；之后发送 `/tmux ...` 会把按键传给这个 tmux session，并自动截屏返回。'],
      markdown,
    ),
    '',
    screenBlock + suffix,
  ].join('\n').trim();
  return appendTmuxCommandPreview(response, commands, markdown);
}

function stopTmuxScreenMonitor(key: string): TmuxScreenMonitor | null {
  const existing = screenMonitors.get(key);
  if (!existing) return null;
  existing.stopped = true;
  clearTimeout(existing.timer);
  screenMonitors.delete(key);
  return existing;
}

function startTmuxScreenMonitor(params: {
  key: string;
  target: string;
  lines: number;
  runtime?: RuntimeTmuxKind;
  appServerView?: boolean;
  intervalSeconds: number;
  markdown: boolean;
  deliver: (text: string) => Promise<void>;
  stopCallbackData?: string;
  card?: {
    update: (text: string, statusText: string) => void;
    actions?: (actions: StructuredStreamingUiActionButton[][]) => void;
    finish: (status: 'completed' | 'interrupted' | 'error', text: string) => Promise<boolean>;
  };
  refresh?: () => Promise<{ text: string; statusText: string }>;
}): void {
  stopTmuxScreenMonitor(params.key);
  const monitor: TmuxScreenMonitor = {
    timer: setTimeout(() => {}, params.intervalSeconds * 1000),
    target: params.target,
    lines: params.lines,
    runtime: params.runtime,
    appServerView: params.appServerView,
    intervalSeconds: params.intervalSeconds,
    markdown: params.markdown,
    deliver: params.deliver,
    stopCallbackData: params.stopCallbackData,
    card: params.card,
    busy: false,
    stopped: false,
    refresh: params.refresh,
  };
  const scheduleNext = () => {
    if (monitor.stopped) return;
    monitor.timer = setTimeout(async () => {
      if (monitor.stopped) return;
      if (monitor.busy) {
        scheduleNext();
        return;
      }
      monitor.busy = true;
      try {
        if (monitor.refresh) {
          const refreshed = await monitor.refresh();
          if (monitor.stopped) return;
          if (monitor.card) {
            monitor.card.update(refreshed.text, refreshed.statusText);
          } else {
            await monitor.deliver(refreshed.text);
          }
          return;
        }
        const inspected = await inspectRuntimeTmuxSession({
          sessionName: monitor.target,
          lines: monitor.lines,
          runtime: monitor.runtime,
        });
        if (monitor.stopped) return;
        if (!inspected.exists) {
          throw new Error(`tmux session 不存在：${monitor.target}`);
        }
        const inspectCommands = [inspected.existsCommand, inspected.captureCommand || ''].filter(Boolean);
        const text = buildTmuxScreenResponse(
          monitor.target,
          inspected.screen || '',
          monitor.lines,
          monitor.markdown,
          {
            intervalSeconds: monitor.intervalSeconds,
            commands: monitor.card ? [] : inspectCommands,
            selectionPrompt: inspected.selectionPrompt,
            appServerView: monitor.appServerView,
          },
        );
        if (monitor.card) {
          monitor.card.update(text, formatTmuxScreenCardStatus(monitor.target, monitor.lines, monitor.intervalSeconds));
        } else {
          await monitor.deliver(text);
        }
      } catch (error) {
        if (monitor.stopped) return;
        const text = formatTmuxError(error, monitor.markdown);
        if (monitor.card) {
          monitor.card.update(text, `tmux ${monitor.target} · refresh failed`);
        } else {
          await monitor.deliver(text);
        }
      } finally {
        monitor.busy = false;
        scheduleNext();
      }
    }, monitor.intervalSeconds * 1000);
    monitor.timer.unref?.();
  };
  clearTimeout(monitor.timer);
  scheduleNext();
  screenMonitors.set(params.key, monitor);
}

export async function handleTmuxBridgeCommand(params: HandleTmuxBridgeCommandParams): Promise<string> {
  const { command, args, store, binding, session, markdown } = params;
  let protocolSelected = Boolean(session.runtime?.codex?.appServerEndpoint);

  try {
    if (command === '/tmux-switch') {
      const { sessions, command: listCommand } = await listTmuxSessions();
      params.richCard?.(buildTmuxSwitchCommandCard(sessions, params.binding.bridgeSessionId));
      return appendTmuxCommandPreview(
        buildTmuxSwitchResponse(sessions, getSessionTmuxSessionName(session), markdown),
        [listCommand],
        markdown,
      );
    }

    if (command === '/tmux-status') {
      return buildTmuxStatusResponse(session, markdown);
    }

    if (command === '/tmux-screen') {
      const parsed = parseTmuxScreenArgs(args);
      if (!parsed) {
        return buildCommandFields(
          'tmux 屏幕用法',
          [['命令', '`/tmux-screen [lines] [seconds]s`']],
          [
            '`/tmux-screen`：查看默认行数。',
            '`/tmux-screen 120`：临时查看 120 行，不修改 `/tmux-set` 的默认值。',
            '`/tmux-screen 5s`：使用默认行数，每 5 秒刷新一次。',
            '`/tmux-screen 120 5s`：临时查看 120 行，并每 5 秒刷新一次；最低 3 秒。',
            '`/tmux-screen stop`：停止当前聊天的定时刷新。',
          ],
          markdown,
        );
      }
      if (parsed.action === 'stop') {
        if (!params.screenMonitor) return '当前环境不支持停止 tmux 屏幕定时刷新。';
        const stopped = stopTmuxScreenMonitor(params.screenMonitor.key);
        if (!stopped) return '当前聊天没有正在运行的 tmux 屏幕定时刷新。';
        if (stopped.card) {
          if (stopped.stopCallbackData) {
            stopped.card.actions?.(buildTmuxScreenStopActions(stopped.stopCallbackData, true));
          }
          await stopped.card.finish('interrupted', '已停止 tmux 屏幕定时刷新。');
        }
        return '已停止 tmux 屏幕定时刷新。';
      }

      const runtimeProvider = resolveEffectiveRuntimeProvider(session, binding);
      if (runtimeProvider.runtime === 'cursor' && resolveCursorTransport(session) === 'desktop') {
        const initial = await buildCursorDesktopStatusResponse(
          session,
          binding,
          markdown,
          parsed.intervalSeconds,
        );
        if (parsed.intervalSeconds) {
          if (!params.screenMonitor) return '当前环境不支持 Cursor Desktop 状态定时刷新。';
          const card = params.screenMonitor.card;
          if (card) {
            if (params.screenMonitor.stopCallbackData) {
              card.actions?.(buildTmuxScreenStopActions(params.screenMonitor.stopCallbackData, false));
            }
            card.update(initial.text, initial.statusText);
          }
          startTmuxScreenMonitor({
            key: params.screenMonitor.key,
            target: getSessionCursorSessionId(session) || 'cursor-desktop',
            lines: parsed.lines ?? getCaptureLines(session),
            intervalSeconds: parsed.intervalSeconds,
            markdown,
            deliver: params.screenMonitor.deliver,
            stopCallbackData: params.screenMonitor.stopCallbackData,
            card,
            refresh: () => buildCursorDesktopStatusResponse(
              store.getSession(session.id) || session,
              binding,
              markdown,
              parsed.intervalSeconds,
            ),
          });
          if (card) return '';
        }
        return initial.text;
      }

      const ensured = await ensureRuntimeTmuxSessionForProvider(params);
      if (ensured.error) return ensured.error;
      const captureTarget = ensured.target || getSessionTmuxSessionName(session);
      if (!captureTarget) {
        return 'tmux 未绑定。先发送 `/tmux-switch` 查看 session，或 `/tmux-attach <session>` / `/tmux-new <session>` 绑定。';
      }
      const lines = parsed.lines ?? getCaptureLines(session);
      const backendStatus = projectCodexBackendStatus(store.getSession(session.id) || session);
      const appServerView = backendStatus.terminal === 'view'
        && backendStatus.terminalName === captureTarget;
      const inspected = await inspectRuntimeTmuxSession({
        runtime: runtimeProvider.provider === 'tmux'
          && runtimeProvider.runtime !== 'doubao'
          && runtimeProvider.runtime !== 'agy'
          && runtimeProvider.runtime !== 'acp'
          ? runtimeProvider.runtime
          : undefined,
        sessionName: captureTarget,
        lines,
      });
      if (!inspected.exists) {
        return appendTmuxCommandPreview(
          `tmux session 不存在：${captureTarget}。如果这是当前 tmux Provider，请发送 \`/p tmux\` 重新启动 TUI。`,
          [...ensured.commands, inspected.existsCommand],
          markdown,
        );
      }
      if (parsed.intervalSeconds) {
        const inspectCommands = [inspected.existsCommand, inspected.captureCommand || ''].filter(Boolean);
        if (!params.screenMonitor) return appendTmuxCommandPreview('当前环境不支持 tmux 屏幕定时刷新。', inspectCommands, markdown);
        const card = params.screenMonitor.card;
        const initialText = buildTmuxScreenResponse(captureTarget, inspected.screen || '', lines, markdown, {
          intervalSeconds: parsed.intervalSeconds,
          monitorStarted: true,
          commands: card ? [] : [...ensured.commands, ...inspectCommands],
          selectionPrompt: inspected.selectionPrompt,
          appServerView,
        });
        if (card) {
          if (params.screenMonitor.stopCallbackData) {
            card.actions?.(buildTmuxScreenStopActions(params.screenMonitor.stopCallbackData, false));
          }
          card.update(initialText, formatTmuxScreenCardStatus(captureTarget, lines, parsed.intervalSeconds));
        }
        startTmuxScreenMonitor({
          key: params.screenMonitor.key,
          target: captureTarget,
          lines,
          runtime: runtimeProvider.provider === 'tmux'
            && runtimeProvider.runtime !== 'doubao'
            && runtimeProvider.runtime !== 'agy'
            && runtimeProvider.runtime !== 'acp'
            ? runtimeProvider.runtime
            : undefined,
          appServerView,
          intervalSeconds: parsed.intervalSeconds,
          markdown,
          deliver: params.screenMonitor.deliver,
          stopCallbackData: params.screenMonitor.stopCallbackData,
          card,
        });
        if (card) return '';
      }
      return buildTmuxScreenResponse(captureTarget, inspected.screen || '', lines, markdown, {
        intervalSeconds: parsed.intervalSeconds,
        monitorStarted: Boolean(parsed.intervalSeconds),
        commands: [...ensured.commands, inspected.existsCommand, inspected.captureCommand || ''].filter(Boolean),
        selectionPrompt: inspected.selectionPrompt,
        appServerView,
      });
    }

    if (command === '/tmux-set') {
      const parsed = parseTmuxSetArgs(args);
      if (!parsed) {
        return buildCommandFields(
          'tmux 设置用法',
          [['命令', '`/tmux-set lines <1-500>` 或 `/tmux-set echo on|off`']],
          [
            `当前展示行数：${getCaptureLines(session)}`,
            `当前输入回显：${formatOnOff(getEchoInput(session))}`,
          ],
          markdown,
        );
      }
      if (parsed.key === 'lines') {
        setSessionTmuxCaptureLinesToml(session.id, parsed.value);
        return buildCommandFields(
          '已更新 tmux 设置',
          [['展示行数', `${parsed.value}`]],
          ['下一次 `/tmux ...` 截屏生效。'],
          markdown,
        );
      }
      if (parsed.key === 'echo') {
        setSessionTmuxEchoInputToml(session.id, parsed.value);
        return buildCommandFields(
          '已更新 tmux 设置',
          [['输入回显', formatOnOff(parsed.value)]],
          [
            parsed.value
              ? '之后 `/tmux ...` 会在发送内容后把本次输入回显到回复里。'
              : '之后 `/tmux ...` 不会额外回显输入内容。',
          ],
        markdown,
      );
      }
    }

    if (command === '/tmux-attach') {
      const name = validateTmuxSessionName(args);
      if (!name) return '用法：/tmux-attach <session>';
      const attached = await attachTmuxSession(name, getCaptureLines(session));
      if (!attached.exists) {
        return appendTmuxCommandPreview(
          `没有找到 tmux session：${name}。可先发送 \`/tmux-switch\` 查看，或 \`/tmux-new ${name}\` 新建。`,
          [attached.existsCommand],
          markdown,
        );
      }
      setSessionTmuxSessionName(store, session.id, name);
      const lines = getCaptureLines(session);
      return buildTmuxAttachResponse(
        '已绑定 tmux session',
        [
          ['tmux session', name],
          ['Bridge session', binding.bridgeSessionId],
          ['展示行数', `${lines}`],
          ...(attached.selectionPrompt
            ? [['Selection', formatRuntimeTmuxSelectionPrompt(attached.selectionPrompt)] as [string, string]]
            : []),
        ],
        attached.screen || '',
        lines,
        [attached.existsCommand, attached.captureCommand || ''].filter(Boolean),
        markdown,
      );
    }

    if (command === '/tmux-new') {
      const requestedName = args.trim() || `codelark-${binding.bridgeSessionId.slice(0, 8)}`;
      const name = validateTmuxSessionName(requestedName);
      if (!name) return '用法：/tmux-new [session]';
      const cwd = getSessionWorkingDirectory(session) || process.cwd();
      setSessionTmuxSessionName(store, session.id, name);
      const lines = getCaptureLines(session);
      const ensured = await createOrAttachTmuxSession({ name, cwd, lines });
      return buildTmuxAttachResponse(
        ensured.existed ? 'tmux session 已存在，已直接绑定' : '已新建并绑定 tmux session',
        [
          ['tmux session', name],
          ['目录', cwd],
          ['展示行数', `${lines}`],
        ],
        ensured.screen,
        lines,
        ensured.commands,
        markdown,
      );
    }

    if (command === '/tmux' || command === '/tmux-key') {
      if (!args.trim()) {
        return buildTmuxOverviewResponse(session, markdown);
      }
      if (command === '/tmux' || command === '/tmux-key') {
        const protocol = await prepareCodexAppServerForBinding(store, binding, session);
        if (protocol) {
          protocolSelected = true;
          const control = classifyCodexThreadKeyInput(args);
          if (control === 'interrupt') {
            const interrupted = await protocol.lifecycle.interrupt(protocol.threadId);
            return interrupted ? '已请求中断，等待 Codex 确认轮次结束。' : '当前没有正在运行的协议轮次。';
          }
          if (command === '/tmux-key' || control === 'unsupported') {
            return CODEX_THREAD_UNSUPPORTED_KEYS;
          }
          params.onAppServerPrepared?.(protocol);
          void scheduleCodexAppServerView({ store, binding, session, handle: protocol,
            notify: (message) => params.notifyBackgroundOperation?.(message, { force: true }) });
          params.beforeInputSubmission?.();
          await protocol.lifecycle.submit(protocol.threadId, [{ type: 'text', text: args }], codexAppServerTurnOptions(binding, session));
          await params.onTmuxProviderAutoForwarded?.();
          scheduleTmuxMirrorReconcile(params.reconcileMirrorSubscriptions, 'app-server input accepted');
          return params.suppressSuccessfulResponse ? '' : '消息已提交给当前共享 Codex 线程。';
        }
      }
      const keySequenceActions = command === '/tmux' ? parseTmuxKeySequence(args) : null;
      if (command === '/tmux' && !keySequenceActions && isPureSpecialKeySyntax(args)) {
        const invalid = parseTmuxSendActions(args);
        return buildCommandFields(
          'tmux 按键用法',
          [['错误', invalid.error || '特殊键序列不合法。']],
          ['`/tmux` 单独发送尖括号序列时只接受合法控制键，例如 `/tmux <C-c><Enter>`；普通文本请不要写成单独的尖括号 token。'],
          markdown,
        );
      }
      const parsed = command === '/tmux-key'
        ? parseTmuxSendActions(args)
        : { actions: keySequenceActions || [{ type: 'literal', text: args }] as TmuxSendAction[] };
      if (parsed.error) {
        return buildCommandFields(
          'tmux 按键用法',
          [['错误', parsed.error]],
          ['发送 `/tmux` 查看完整用法；普通尖括号文本请用 `/tmux ...`，特殊按键请用 `/tmux-key ...`。'],
          markdown,
        );
      }
      const actions = parsed.actions || [];
      const pendingAutoForwardActions = params.tmuxProviderAutoForward === true && command === '/tmux'
        ? (keySequenceActions ? actions : applyPlainTextTmuxActions(actions))
        : undefined;
      const ensured = await ensureRuntimeTmuxSessionForProvider({
        ...params,
        pendingAutoForwardActions,
      });
      const target = ensured.target || getSessionTmuxSessionName(session);
      if (ensured.error) {
        if (params.suppressSuccessfulResponse === true) {
          throw new Error(ensured.error);
        }
        return ensured.error;
      }
      if (!target) {
        return buildCommandFields(
          'tmux 未绑定',
          [],
          ['先发送 `/tmux-switch` 查看 session，或 `/tmux-attach <session>` / `/tmux-new <session>` 绑定。'],
          markdown,
        );
      }
      const effectiveSession = store.getSession(session.id) || session;
      const actionsToSend = command === '/tmux' && !keySequenceActions
        ? applyPlainTextTmuxActions(actions)
        : actions;
      if (params.suppressSuccessfulResponse === true) {
        const runtimeProvider = resolveEffectiveRuntimeProvider(effectiveSession, binding);
        if (
          runtimeProvider.provider === 'tmux'
          && runtimeProvider.runtime !== 'doubao'
          && runtimeProvider.runtime !== 'agy'
          && runtimeProvider.runtime !== 'acp'
        ) {
          const tmuxRuntime = runtimeProvider.runtime;
          const submitProviderInput = () => sendRuntimeTmuxInput({
            runtime: tmuxRuntime,
            sessionName: target,
            send: () => { params.beforeInputSubmission?.(); return sendTmuxActions(target, actionsToSend, {
              delayMs: SEND_ACTION_DELAY_MS,
              ...(tmuxRuntime === 'cursor' && !keySequenceActions ? { bracketedPaste: true } : {}),
              forcePasteLiterals: (
                tmuxRuntime === 'codex'
                || tmuxRuntime === 'kimi'
              ) && !keySequenceActions,
              ...(tmuxRuntime === 'codex' && !keySequenceActions
                ? { pasteNewlineKey: 'C-j' }
                : {}),
            }); },
            ...(tmuxRuntime === 'kimi'
              ? { steer: () => sendKimiTmuxExplicitSteer(`${target}:0.0`) }
              : {}),
          });
          let kimiSubmission = ensured.kimiSubmission;
          let expectedKimiPrompt = '';
          if (runtimeProvider.runtime === 'kimi') {
            expectedKimiPrompt = actionsToSend
              .filter((action): action is Extract<TmuxSendAction, { type: 'literal' }> => action.type === 'literal')
              .map((action) => action.text)
              .join('');
            if (expectedKimiPrompt && !kimiSubmission) {
              console.warn('[kimi-tmux] Kimi submission metadata missing after readiness; recovering identity before input:', {
                bridge_session_id: effectiveSession.id,
                tmux_session: target,
                persisted_session_id: effectiveSession.runtime?.kimi?.sessionId || null,
              });
              const kimiConfig = resolveKimiRuntimeConfig(effectiveSession, binding);
              const prepared = await ensureKimiTmuxInputSession({
                prompt: '',
                sessionId: effectiveSession.id,
                runtime: 'kimi',
                kimiSessionId: effectiveSession.runtime?.kimi?.sessionId,
                workingDirectory: getSessionWorkingDirectory(effectiveSession),
                model: kimiConfig.model || undefined,
              });
              store.updateSession(effectiveSession.id, {
                ...setSessionKimiIdentityUpdate(prepared.sessionId, prepared.cwd),
                runtime: {
                  ...setSessionKimiIdentityUpdate(prepared.sessionId, prepared.cwd).runtime,
                  general: { tmuxSessionName: prepared.sessionName },
                },
              });
              kimiSubmission = {
                ...(prepared.sessionFilePath ? { sessionFilePath: prepared.sessionFilePath } : {}),
                sessionId: prepared.sessionId,
                ...(prepared.cwd ? { cwd: prepared.cwd } : {}),
                startOffset: prepared.nextOffset,
              };
            }
          }
          const cursorConfirmation = runtimeProvider.runtime === 'cursor' && !keySequenceActions
            ? await prepareCursorInputConfirmation(`${target}:0.0`, args,
              effectiveSession.runtime?.cursor?.sessionId
                ? findCursorSessionFileById(effectiveSession.runtime.cursor.sessionId, getSessionWorkingDirectory(effectiveSession))?.storePath
                : undefined)
            : undefined;
          if (cursorConfirmation) {
            await sendRuntimeTmuxInput({ runtime: 'cursor', sessionName: target,
              send: () => { params.beforeInputSubmission?.(); return pasteCursorPromptAndSubmit(`${target}:0.0`, args, params.inputAbortSignal); } });
          } else {
            await submitProviderInput();
          }
          if (runtimeProvider.runtime === 'cursor' && !keySequenceActions) {
            await waitForCursorInputSubmitted(`${target}:0.0`, undefined, cursorConfirmation, params.inputAbortSignal);
          }
          if (runtimeProvider.runtime === 'kimi' && expectedKimiPrompt) {
            if (!kimiSubmission) {
              throw new Error('Kimi Code 输入确认信息缺失；已停止本次转发，避免把未提交的消息误报为成功。');
            }
            const accepted = await retryKimiSubmitIfNoActivity({
              sessionName: target,
              targetPane: `${target}:0.0`,
              sessionFilePath: kimiSubmission.sessionFilePath,
              sessionId: kimiSubmission.sessionId,
              cwd: kimiSubmission.cwd,
              startOffset: kimiSubmission.startOffset,
              expectedPrompt: expectedKimiPrompt,
              retrySubmit: () => submitProviderInput().then(() => undefined),
            });
            if (!accepted) {
              throw new Error('Kimi Code 输入未能启动 turn；已根据 wire 状态重发完整输入或提交键，仍未提交。');
            }
            // Kimi 2.4.0+ defers session creation until the first accepted
            // turn; persist the now-known id so later resumes use it.
            if (!kimiSubmission.sessionId) {
              const resolved = await resolveKimiDeferredSession({
                sessionName: target,
                cwd: kimiSubmission.cwd || getSessionWorkingDirectory(effectiveSession) || '',
                previousSessionFilePath: kimiSubmission.sessionFilePath,
              });
              if (resolved?.sessionId) {
                store.updateSession(effectiveSession.id, {
                  ...setSessionKimiIdentityUpdate(resolved.sessionId, resolved.cwd),
                  runtime: {
                    ...setSessionKimiIdentityUpdate(resolved.sessionId, resolved.cwd).runtime,
                    general: { tmuxSessionName: target },
                  },
                });
              }
            }
          }
        } else {
          params.beforeInputSubmission?.();
          await sendTmuxActions(target, actionsToSend, { delayMs: SEND_ACTION_DELAY_MS });
        }
        await params.onTmuxProviderAutoForwarded?.();
        return '';
      }
      const lines = getCaptureLines(session);
      const manualRuntime = getSessionActiveRuntime(effectiveSession);
      const manualActions = manualRuntime
        && manualRuntime !== 'doubao'
        && manualRuntime !== 'agy'
        && manualRuntime !== 'acp'
        && resolveRuntimeTmuxSteerOperation(manualRuntime, target) === 'explicit'
        ? [...actionsToSend, { type: 'key' as const, key: 'C-s' }]
        : actionsToSend;
      const sent = await sendTmuxActionsAndCapture({
        target,
        actions: manualActions,
        lines,
        ...(manualRuntime === 'cursor' && command === '/tmux' && !keySequenceActions
          ? { sendOptions: { bracketedPaste: true } } : {}),
        sendDelayMs: SEND_ACTION_DELAY_MS,
        captureDelayMs: CAPTURE_AFTER_SEND_DELAY_MS,
      });
      return buildTmuxCaptureResponse(
        sent.screen,
        lines,
        [...ensured.commands, ...sent.commands],
        markdown,
        getEchoInput(session) ? { echoInput: args } : undefined,
      );
    }

    return `未知 tmux 命令：${command}`;
  } catch (error) {
    if (params.tmuxProviderAutoForward) throw error;
    return formatTmuxError(error, markdown);
  }
}
