import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { detectRuntimeTmuxPaneDead as detectPaneDead, type RuntimeTmuxPaneDead as PaneDead } from './pane-state.js';
import { parseClaudeLaunchSessionId } from '../claude/session-identity.js';
import { CLAUDE_PARENT_SESSION_ENV } from '../claude/environment.js';

import {
  buildCodexTuiSelectionChoiceActions,
  buildCodexTuiArgs,
  buildCodexTuiEnv,
  buildCodexTuiShellCommand,
  buildCodexTuiTmuxCommand,
  getCodexTuiSelectionPromptUiDefaultChoice,
  hasCodexTuiInputPrompt,
  parseCodexTuiSelectionPrompt,
  parsePositiveIntEnv,
  type CodexTuiSelectionPrompt,
  type CodexTuiSelectionPromptChoice,
  type CodexTuiSelectionPromptKind,
} from '../codex/tmux-provider.js';
import { detectCodexCliVersionSync, resolveCodexCliExecutable } from '../codex/cli-executable.js';
import { captureCodexResumeModelCheckpoint, readCodexResumeModelMismatch } from '../codex/session-index.js';
import { setCodexTuiResumeModelWarning } from '../codex/tui-runtime-signals.js';
import {
  buildClaudeBypassPermissionsChoiceKeys,
  buildClaudePtyCommand,
  buildClaudePtyEnv,
  buildClaudeTrustPromptKeys,
  hasClaudePtyInputPrompt,
  hasClaudePtyBypassPermissionsPrompt,
  hasClaudePtyOnboardingPrompt,
  hasClaudePtyTrustPrompt,
} from '../claude/pty-provider.js';
import type { ClaudeBypassPermissionsChoice } from '../claude/pty-provider.js';
import { prepareClaudeCodeRouterEnv } from '../claude/code-router.js';
import {
  buildShellSnapshotLaunchArgs,
  ensureShellSnapshot,
  quoteCommandLineArg,
} from '../codex/shell-snapshot.js';
import type { StreamChatParams } from '../contracts.js';
import {
  isTmuxVersionMismatchError,
  tmuxCore,
  type TmuxCore,
  type TmuxSendAction,
  type TmuxSendActionsOptions,
} from './core.js';
import {
  coordinateRuntimeTmuxSelection,
  transitionRuntimeTmuxInputState,
  type RuntimeTmuxInputStateKind,
} from './input-state-machine.js';

export {
  tmuxCore,
  type TmuxCore,
  type TmuxSendAction,
  type TmuxSessionInfo,
} from './core.js';

export interface StartCodexResumeTmuxSessionParams {
  sessionName: string;
  threadId?: string;
  bridgeSessionId: string;
  workingDirectory?: string;
  model?: string;
  sandboxMode?: StreamChatParams['sandboxMode'];
  networkAccessEnabled?: boolean;
  modelReasoningEffort?: StreamChatParams['modelReasoningEffort'];
  skipGitRepoCheck?: boolean;
  codexMode?: StreamChatParams['codexMode'];
  permissionMode?: string;
  remoteEndpoint?: string;
  onSelectionPrompt?: (
    selectionPrompt: RuntimeTmuxSelectionPrompt,
  ) => RuntimeTmuxSelectionChoice | null | void | Promise<RuntimeTmuxSelectionChoice | null | void>;
  onStatus?: (message: string, options?: { force?: boolean }) => Promise<void> | void;
}

export interface StartCodexResumeTmuxSessionResult {
  existed: boolean;
  sessionName: string;
  codexCommand: string;
  tmuxCommand: string;
  commands: string[];
  ready: boolean;
  launchLogPath?: string;
  selectionPrompts?: RuntimeTmuxSelectionPrompt[];
  updateRestartCount?: number;
}

export type RuntimeTmuxKind = 'codex' | 'claude' | 'kimi' | 'cursor' | 'zcode';
export type RuntimeTmuxSelectionChoice = CodexTuiSelectionPromptChoice | ClaudeBypassPermissionsChoice | 'confirm';

export interface RuntimeTmuxPaneDead extends PaneDead {}

export type RuntimeTmuxSelectionPrompt =
  | {
      runtime: 'codex';
      kind: CodexTuiSelectionPromptKind;
      prompt: CodexTuiSelectionPrompt;
      defaultChoice: CodexTuiSelectionPromptChoice | null;
      summary: string;
    }
  | {
      runtime: 'claude';
      kind: 'onboarding' | 'trust' | 'bypass_permissions';
      defaultChoice: 'confirm' | 'no';
      summary: string;
    };

export interface RuntimeTmuxReadinessResult {
  ready: boolean;
  runtime: RuntimeTmuxKind;
  commands: string[];
  lastScreen?: string;
  lastError?: string;
  sessionExists?: boolean;
  sessionExistsCommand?: string;
  paneDead?: RuntimeTmuxPaneDead;
  selectionPrompt?: RuntimeTmuxSelectionPrompt;
}

export interface InspectRuntimeTmuxSessionResult {
  exists: boolean;
  runtime?: RuntimeTmuxKind;
  sessionName: string;
  existsCommand: string;
  screen?: string;
  captureCommand?: string;
  selectionPrompt?: RuntimeTmuxSelectionPrompt;
}

export interface CleanupRuntimeTmuxSessionResult {
  sessionName?: string;
  commands: string[];
  killed: boolean;
  error?: string;
}

export interface CodexResumeTmuxReadinessResult {
  ready: boolean;
  commands: string[];
  lastScreen?: string;
  lastError?: string;
  sessionExists?: boolean;
  sessionExistsCommand?: string;
  paneDead?: RuntimeTmuxPaneDead;
  selectionPromptKind?: CodexTuiSelectionPromptKind;
  selectionPromptChoice?: CodexTuiSelectionPromptChoice;
  selectionPromptSummary?: string;
  selectionPrompts?: RuntimeTmuxSelectionPrompt[];
}

export interface CodexResumeTmuxLaunchFailureDetails {
  sessionName: string;
  threadId?: string;
  bridgeSessionId: string;
  workingDirectory?: string;
  reason: string;
  commands: string[];
  lastScreen?: string;
  lastError?: string;
  sessionExists?: boolean;
  sessionExistsCommand?: string;
  selectionPromptKind?: CodexTuiSelectionPromptKind;
  selectionPromptChoice?: CodexTuiSelectionPromptChoice;
  selectionPromptSummary?: string;
  killCommand?: string;
  launchLogPath?: string;
  launchOutput?: string;
}

export class CodexResumeTmuxLaunchError extends Error {
  readonly details: CodexResumeTmuxLaunchFailureDetails;

  constructor(details: CodexResumeTmuxLaunchFailureDetails) {
    super(`Codex tmux session ${details.sessionName} did not become ready after launch: ${details.reason}`);
    this.name = 'CodexResumeTmuxLaunchError';
    this.details = details;
  }
}

export interface ClaudeTmuxLaunchFailureDetails {
  sessionName: string;
  bridgeSessionId: string;
  workingDirectory?: string;
  executable: StreamChatParams['claudeExecutable'];
  reason: string;
  commands: string[];
  lastScreen?: string;
  lastError?: string;
  sessionExists?: boolean;
  sessionExistsCommand?: string;
  killCommand?: string;
  launchLogPath?: string;
  launchOutput?: string;
}

export class ClaudeTmuxLaunchError extends Error {
  readonly details: ClaudeTmuxLaunchFailureDetails;

  constructor(details: ClaudeTmuxLaunchFailureDetails) {
    super(`Claude tmux session ${details.sessionName} did not become ready after launch: ${details.reason}`);
    this.name = 'ClaudeTmuxLaunchError';
    this.details = details;
  }
}

export interface AttachTmuxSessionResult {
  exists: boolean;
  sessionName: string;
  existsCommand: string;
  screen?: string;
  captureCommand?: string;
  selectionPrompt?: RuntimeTmuxSelectionPrompt;
}

export interface CreateOrAttachTmuxSessionResult {
  existed: boolean;
  sessionName: string;
  screen: string;
  commands: string[];
}

export interface SendTmuxActionsAndCaptureParams {
  target: string;
  actions: TmuxSendAction[];
  lines: number;
  sendDelayMs?: number;
  sendOptions?: Omit<TmuxSendActionsOptions, 'delayMs'>;
  captureDelayMs?: number;
}

export interface SendTmuxActionsAndCaptureResult {
  screen: string;
  commands: string[];
}

export interface StartClaudeTmuxSessionParams {
  sessionName: string;
  bridgeSessionId: string;
  claudeSessionId?: string;
  workingDirectory?: string;
  executable?: StreamChatParams['claudeExecutable'];
  model?: string;
  permissionMode?: StreamChatParams['claudePermissionMode'];
  reasoningEffort?: StreamChatParams['claudeReasoningEffort'];
  controller?: ReadableStreamDefaultController<string>;
  core?: TmuxCore;
  recreate?: boolean;
  waitReady?: boolean;
  onSelectionPrompt?: (
    selectionPrompt: RuntimeTmuxSelectionPrompt,
  ) => RuntimeTmuxSelectionChoice | null | void | Promise<RuntimeTmuxSelectionChoice | null | void>;
}

export interface StartClaudeTmuxSessionResult {
  claudeSessionId: string;
  sessionName: string;
  commands: string[];
  existed: boolean;
  ready: boolean;
  readiness?: RuntimeTmuxReadinessResult;
}

export type StartRuntimeTmuxSessionParams =
  | ({ runtime: 'codex'; core?: TmuxCore } & StartCodexResumeTmuxSessionParams)
  | ({ runtime: 'claude' } & StartClaudeTmuxSessionParams);

export type StartRuntimeTmuxSessionResult =
  | ({ runtime: 'codex' } & StartCodexResumeTmuxSessionResult)
  | ({ runtime: 'claude' } & StartClaudeTmuxSessionResult);

// 这里统一的是 provider-owned tmux session 生命周期，而不是强行抽象 CLI 语义。
// Codex 与已绑定的 Claude 会话 resume 稳定 identity；fresh Claude 通过 --session-id 提前固定 identity。
// 保留各 CLI 的参数差异能让上层共享创建/查看/清理行为，同时避免 provider 暴露多余接口。

const DEFAULT_CODEX_RESUME_TMUX_READY_TIMEOUT_MS = 15_000;
const DEFAULT_CODEX_RESUME_TMUX_READY_POLL_MS = 250;
const CODEX_UPDATE_TMUX_READY_TIMEOUT_MS = 5 * 60_000;
const CODEX_TMUX_LAUNCH_LOG_LINES = 80;
const DEFAULT_CLAUDE_TMUX_READY_TIMEOUT_MS = 10_000;
const DEFAULT_CLAUDE_TMUX_READY_POLL_MS = 250;

function posixShellQuote(value: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(value)) return value;
  return '\'' + value.replace(/'/g, "'\\''") + '\'';
}

function codexLaunchLogPath(sessionName: string): string {
  const safeName = safeTmuxSessionId(sessionName, 'codex').slice(0, 120);
  return path.join(os.tmpdir(), `codelark-codex-tmux-${process.pid}-${safeName}.log`);
}

function claudeLaunchLogPath(sessionName: string): string {
  const safeName = safeTmuxSessionId(sessionName, 'claude').slice(0, 120);
  return path.join(os.tmpdir(), `codelark-claude-tmux-${process.pid}-${safeName}.log`);
}

function prepareLaunchLog(filePath: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  try { fs.rmSync(filePath, { force: true }); } catch { /* best effort cleanup */ }
}

function readRecentFile(filePath: string | undefined, lines = CODEX_TMUX_LAUNCH_LOG_LINES): string | undefined {
  if (!filePath) return undefined;
  try {
    const content = fs.readFileSync(filePath, 'utf-8').replace(/\s+$/g, '');
    if (!content) return undefined;
    const split = content.split(/\r?\n/);
    return split.slice(Math.max(0, split.length - lines)).join('\n');
  } catch {
    return undefined;
  }
}

function cleanupLaunchLog(filePath: string | undefined): void {
  if (!filePath) return;
  try { fs.rmSync(filePath, { force: true }); } catch { /* best effort cleanup */ }
}

function safeTmuxSessionId(id: string, fallback: string): string {
  return id.trim().replace(/[^A-Za-z0-9_.-]/g, '-').slice(0, 180) || fallback;
}

export function runtimeTmuxSessionName(runtime: RuntimeTmuxKind, id: string): string {
  return `${runtime}_${safeTmuxSessionId(id, runtime === 'codex' ? 'thread' : 'session')}`;
}

export function codexTmuxSessionName(threadId: string): string {
  return runtimeTmuxSessionName('codex', threadId);
}

export function claudeTmuxSessionName(sessionId: string): string {
  return runtimeTmuxSessionName('claude', sessionId);
}

export function buildCodexResumeTmuxCommand(params: StartCodexResumeTmuxSessionParams): {
  tmuxArgs: string[];
  codexCommand: string;
  tmuxCommand: string | string[];
  launchLogPath: string;
} {
  const env = buildCodexTuiEnv();
  const executable = resolveCodexCliExecutable({ env });
  const codexVersion = detectCodexCliVersionSync(executable);
  const codexArgs = params.remoteEndpoint
    ? ['--remote', params.remoteEndpoint, ...(params.threadId ? ['resume', params.threadId] : [])]
    : buildCodexTuiArgs({
    prompt: '',
    sessionId: params.bridgeSessionId,
    codexThreadId: params.threadId,
    model: params.model,
    forceModel: Boolean(params.model),
    sandboxMode: params.sandboxMode,
    networkAccessEnabled: params.networkAccessEnabled,
    modelReasoningEffort: params.modelReasoningEffort,
    skipGitRepoCheck: params.skipGitRepoCheck,
    workingDirectory: params.workingDirectory,
    permissionMode: params.permissionMode,
    codexMode: params.codexMode,
  }, [], { codexVersion });
  const launchLogPath = codexLaunchLogPath(params.sessionName);
  const codexCommand = buildCodexTuiShellCommand(executable, codexArgs, env, { stderrLogPath: launchLogPath });
  const tmuxCommand = buildCodexTuiTmuxCommand(executable, codexArgs, env, { stderrLogPath: launchLogPath });
  const tmuxArgs = ['new-session', '-d', '-s', params.sessionName];
  if (params.workingDirectory) {
    tmuxArgs.push('-c', params.workingDirectory);
  }
  tmuxArgs.push('--', ...(Array.isArray(tmuxCommand) ? tmuxCommand : [tmuxCommand]));
  return { tmuxArgs, codexCommand, tmuxCommand, launchLogPath };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function describeUnknownError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function screenExcerpt(screen: string | undefined): string | undefined {
  if (!screen) return undefined;
  return screen.replace(/\s+$/g, '').slice(-2_000);
}

function summarizeClaudeSelection(kind: 'onboarding' | 'trust' | 'bypass_permissions'): string {
  if (kind === 'onboarding') return 'Claude Code is waiting at an onboarding prompt.';
  if (kind === 'bypass_permissions') {
    return 'Claude Code is waiting for acceptance of its bypass-permissions warning.';
  }
  return 'Claude Code is waiting at a workspace trust prompt.';
}

function buildClaudeSelectionActions(
  prompt: Extract<RuntimeTmuxSelectionPrompt, { runtime: 'claude' }>,
  screen: string,
  choice: RuntimeTmuxSelectionChoice = prompt.defaultChoice,
): TmuxSendAction[] | null {
  if (prompt.kind === 'onboarding') return [{ type: 'key', key: 'Enter' }];
  const keys = prompt.kind === 'bypass_permissions'
    ? buildClaudeBypassPermissionsChoiceKeys(
        screen,
        choice === 'yes_proceed' ? 'yes_proceed' : 'no',
      )
    : buildClaudeTrustPromptKeys(screen);
  // TUI input handlers can render a menu before they can consume navigation.
  // Confirm only after a fresh capture shows the requested option selected;
  // sending Down/Up and Enter together can accept the previous (exit) choice.
  return keys?.slice(0, 1).map((key) => ({ type: 'key' as const, key })) || null;
}

function detectRuntimeTmuxSelectionPrompt(
  runtime: RuntimeTmuxKind,
  screenText: string,
): RuntimeTmuxSelectionPrompt | undefined {
  if (runtime === 'codex') {
    const prompt = parseCodexTuiSelectionPrompt(screenText);
    if (!prompt) return undefined;
    return {
      runtime: 'codex',
      kind: prompt.kind,
      prompt,
      defaultChoice: defaultCodexResumeStartupSelectionChoice(prompt),
      summary: prompt.summary,
    };
  }
  if (runtime !== 'claude') return undefined;
  if (hasClaudePtyOnboardingPrompt(screenText)) {
    return {
      runtime: 'claude',
      kind: 'onboarding',
      defaultChoice: 'confirm',
      summary: summarizeClaudeSelection('onboarding'),
    };
  }
  if (hasClaudePtyBypassPermissionsPrompt(screenText)) {
    return {
      runtime: 'claude',
      kind: 'bypass_permissions',
      defaultChoice: 'no',
      summary: summarizeClaudeSelection('bypass_permissions'),
    };
  }
  if (hasClaudePtyTrustPrompt(screenText)) {
    return {
      runtime: 'claude',
      kind: 'trust',
      defaultChoice: 'confirm',
      summary: summarizeClaudeSelection('trust'),
    };
  }
  return undefined;
}

function detectAnyRuntimeTmuxSelectionPrompt(screenText: string): RuntimeTmuxSelectionPrompt | undefined {
  return detectRuntimeTmuxSelectionPrompt('codex', screenText)
    || detectRuntimeTmuxSelectionPrompt('claude', screenText);
}

export function hasCodexResumeTmuxReadyPrompt(screenText: string): boolean {
  return hasCodexTuiInputPrompt(screenText);
}

function normalizeRuntimeTmuxScreenText(screenText: string): string {
  return screenText
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .slice(-20_000);
}

function hasGenericRuntimeTmuxReadyPrompt(screenText: string): boolean {
  if (detectAnyRuntimeTmuxSelectionPrompt(screenText)) return false;
  const normalized = normalizeRuntimeTmuxScreenText(screenText);
  if (!normalized.trim()) return false;
  return /Claude\s+Code|OpenAI\s+Codex|Codex\s+TUI|\?\s+for\s+shortcuts|What\s+would\s+you\s+like/i.test(normalized)
    && /(?:^|\n)\s*[›❯>]\s*(?:[^\n]*)?(?:$|\n)|\?\s+for\s+shortcuts|What\s+would\s+you\s+like/i.test(normalized);
}

function defaultCodexResumeStartupSelectionChoice(
  prompt: CodexTuiSelectionPrompt,
): CodexTuiSelectionPromptChoice | null {
  return getCodexTuiSelectionPromptUiDefaultChoice(prompt);
}

function hasRuntimeTmuxReadyPrompt(runtime: RuntimeTmuxKind, screenText: string): boolean {
  if (runtime === 'codex') return hasCodexResumeTmuxReadyPrompt(screenText);
  if (runtime === 'claude') return hasClaudePtyInputPrompt(screenText) || hasGenericRuntimeTmuxReadyPrompt(screenText);
  return hasGenericRuntimeTmuxReadyPrompt(screenText);
}

function runtimeReadyTimeoutMs(runtime: RuntimeTmuxKind): number {
  if (runtime === 'codex') {
    return parsePositiveIntEnv(
      'CODELARK_CODEX_RESUME_TMUX_READY_TIMEOUT_MS',
      DEFAULT_CODEX_RESUME_TMUX_READY_TIMEOUT_MS,
      0,
    );
  }
  return parsePositiveIntEnv(
    'CODELARK_CLAUDE_TMUX_READY_TIMEOUT_MS',
    DEFAULT_CLAUDE_TMUX_READY_TIMEOUT_MS,
    0,
  );
}

function runtimeReadyPollMs(runtime: RuntimeTmuxKind): number {
  if (runtime === 'codex') {
    return parsePositiveIntEnv(
      'CODELARK_CODEX_RESUME_TMUX_READY_POLL_MS',
      DEFAULT_CODEX_RESUME_TMUX_READY_POLL_MS,
      50,
    );
  }
  return parsePositiveIntEnv(
    'CODELARK_CLAUDE_TMUX_READY_POLL_MS',
    DEFAULT_CLAUDE_TMUX_READY_POLL_MS,
    50,
  );
}

function readinessTimeoutAfterSelection(
  normalTimeoutMs: number,
  prompt: RuntimeTmuxSelectionPrompt,
  choice: CodexTuiSelectionPromptChoice | 'confirm' | string | null,
): number {
  return prompt.runtime === 'codex'
    && prompt.kind === 'update'
    && choice === 'update_now'
    ? Math.max(normalTimeoutMs, CODEX_UPDATE_TMUX_READY_TIMEOUT_MS)
    : normalTimeoutMs;
}

function codexReadinessFromRuntimeResult(
  result: RuntimeTmuxReadinessResult,
  selectionPrompts: RuntimeTmuxSelectionPrompt[] = [],
): CodexResumeTmuxReadinessResult {
  const selectionPrompt = result.selectionPrompt?.runtime === 'codex'
    ? result.selectionPrompt
    : undefined;
  return {
    ready: result.ready,
    commands: result.commands,
    lastScreen: result.lastScreen,
    lastError: result.lastError,
    sessionExists: result.sessionExists,
    sessionExistsCommand: result.sessionExistsCommand,
    paneDead: result.paneDead,
    selectionPromptKind: selectionPrompt?.kind,
    selectionPromptChoice: selectionPrompt?.defaultChoice || undefined,
    selectionPromptSummary: selectionPrompt?.summary,
    ...(selectionPrompts.length > 0 ? { selectionPrompts } : {}),
  };
}

export type RuntimeTmuxReadinessStateKind =
  | 'starting'
  | 'polling'
  | 'suspended'
  | 'waiting_selection'
  | 'selection_resolved'
  | 'ready'
  | 'missing'
  | 'dead'
  | 'timeout';

export interface RuntimeTmuxReadinessTransition {
  runtime: RuntimeTmuxKind;
  sessionName: string;
  captureTarget: string;
  from: RuntimeTmuxReadinessStateKind;
  to: RuntimeTmuxReadinessStateKind;
  reason: string;
  entryAction: string;
  timeoutMs: number;
  details?: Record<string, unknown>;
}

interface RuntimeTmuxReadinessMachine {
  runtime: RuntimeTmuxKind;
  sessionName: string;
  captureTarget: string;
  timeoutMs: number;
  state: RuntimeTmuxReadinessStateKind;
  onStateTransition?: (transition: RuntimeTmuxReadinessTransition) => void;
}

const runtimeTmuxReadinessEntryActions: Record<RuntimeTmuxReadinessStateKind, string> = {
  starting: 'Initialize the readiness deadline and command trace.',
  polling: 'Capture the tmux pane and classify the current TUI screen.',
  suspended: 'Stop readiness because the TUI is blocked on an unresolved selection.',
  waiting_selection: 'Wait for the selection handler and exclude that wait from the readiness timeout.',
  selection_resolved: 'Send the resolved selection actions to tmux and reset the readiness window.',
  ready: 'Return control to the caller so queued input can be forwarded.',
  missing: 'Return a not-ready result because the provider-owned tmux session disappeared.',
  dead: 'Return a not-ready result because the provider-owned tmux pane exited.',
  timeout: 'Perform a final session check and return a not-ready timeout result.',
};

function transitionRuntimeTmuxReadiness(
  machine: RuntimeTmuxReadinessMachine,
  next: RuntimeTmuxReadinessStateKind,
  reason: string,
  details: Record<string, unknown> = {},
): void {
  const previous = machine.state;
  if (previous === next) return;
  machine.state = next;
  const entryAction = runtimeTmuxReadinessEntryActions[next];
  const transition: RuntimeTmuxReadinessTransition = {
    runtime: machine.runtime,
    sessionName: machine.sessionName,
    captureTarget: machine.captureTarget,
    from: previous,
    to: next,
    reason,
    entryAction,
    timeoutMs: machine.timeoutMs,
    ...(Object.keys(details).length > 0 ? { details } : {}),
  };
  machine.onStateTransition?.(transition);
  const inputState: RuntimeTmuxInputStateKind = next === 'ready'
    ? 'running'
    : next === 'waiting_selection' || next === 'suspended'
      ? 'waiting_selection'
      : next === 'missing' || next === 'dead'
        ? 'stopped'
        : next === 'timeout'
          ? 'failed'
          : 'checking_session';
  transitionRuntimeTmuxInputState(
    machine.runtime,
    machine.sessionName,
    inputState,
    `readiness: ${reason}`,
  );
}

export function detectRuntimeTmuxPaneDead(screen: string | undefined): RuntimeTmuxPaneDead | undefined {
  return detectPaneDead(screen);
}

export async function waitForRuntimeTmuxReady(params: {
  runtime: RuntimeTmuxKind;
  sessionName: string;
  target?: string;
  core?: TmuxCore;
  autoResolveSelection?: boolean;
  afterSelectionDelayMs?: number;
  onSelectionPrompt?: (
    selectionPrompt: RuntimeTmuxSelectionPrompt,
  ) => RuntimeTmuxSelectionChoice | null | void | Promise<RuntimeTmuxSelectionChoice | null | void>;
  onStateTransition?: (transition: RuntimeTmuxReadinessTransition) => void;
}): Promise<RuntimeTmuxReadinessResult> {
  const core = params.core || tmuxCore;
  const captureTarget = params.target || params.sessionName;
  const timeoutMs = runtimeReadyTimeoutMs(params.runtime);
  const pollMs = runtimeReadyPollMs(params.runtime);
  const machine: RuntimeTmuxReadinessMachine = {
    runtime: params.runtime,
    sessionName: params.sessionName,
    captureTarget,
    timeoutMs,
    state: 'starting',
    ...(params.onStateTransition ? { onStateTransition: params.onStateTransition } : {}),
  };
  if (timeoutMs <= 0) {
    transitionRuntimeTmuxReadiness(machine, 'ready', 'readiness timeout disabled');
    return { ready: true, runtime: params.runtime, commands: [] };
  }

  let deadline = Date.now() + timeoutMs;
  const commands: string[] = [];
  let lastScreen: string | undefined;
  let lastError: string | undefined;
  let sessionExists: boolean | undefined;
  let sessionExistsCommand: string | undefined;
  let paneDead: RuntimeTmuxPaneDead | undefined;
  let selectionPrompt: RuntimeTmuxSelectionPrompt | undefined;
  const handledSelectionFingerprints = new Set<string>();
  const lastSelectionActionAt = new Map<string, number>();
  const resolvedClaudeSelectionChoices = new Map<string, RuntimeTmuxSelectionChoice>();
  let selectionActionsSent = false;
  let readyObservedAfterSelection = false;
  const selectionActionRetryMs = 250;
  transitionRuntimeTmuxReadiness(machine, 'polling', 'readiness check started');
  while (Date.now() <= deadline) {
    try {
      const capture = await core.capturePane(captureTarget, 80);
      commands.push(capture.command);
      lastScreen = capture.screen;
      lastError = undefined;
      paneDead = detectRuntimeTmuxPaneDead(capture.screen);
      if (paneDead) {
        transitionRuntimeTmuxReadiness(machine, 'dead', 'tmux pane reported dead status', {
          ...(paneDead.status !== undefined ? { status: paneDead.status } : {}),
          line: paneDead.line,
        });
        return {
          ready: false,
          runtime: params.runtime,
          commands,
          lastScreen,
          sessionExists: true,
          paneDead,
        };
      }
      selectionPrompt = detectRuntimeTmuxSelectionPrompt(params.runtime, capture.screen);
      if (selectionPrompt) {
        console.log('[tmux-runtime] Runtime tmux selection prompt detected during readiness check:', {
          event: 'tmux.runtime.selection.detected',
          runtime: params.runtime,
          tmux_session: params.sessionName,
          capture_target: captureTarget,
          prompt_runtime: selectionPrompt.runtime,
          prompt_kind: selectionPrompt.kind,
          default_choice: selectionPrompt.defaultChoice,
          prompt_summary: screenExcerpt(selectionPrompt.summary),
          has_selection_handler: typeof params.onSelectionPrompt === 'function',
        });
        if (
          params.autoResolveSelection === false
          || (selectionPrompt.runtime === 'codex' && typeof params.onSelectionPrompt !== 'function')
          || (selectionPrompt.runtime === 'claude'
            && selectionPrompt.kind === 'bypass_permissions'
            && typeof params.onSelectionPrompt !== 'function')
          || (selectionPrompt.defaultChoice === null && typeof params.onSelectionPrompt !== 'function')
        ) {
          transitionRuntimeTmuxReadiness(machine, 'suspended', 'selection prompt requires external resolution', {
            prompt_runtime: selectionPrompt.runtime,
            prompt_kind: selectionPrompt.kind,
            default_choice: selectionPrompt.defaultChoice,
          });
          return {
            ready: false,
            runtime: params.runtime,
            commands,
            lastScreen,
            sessionExists: true,
            selectionPrompt,
          };
        }
        const activeSelectionPrompt = selectionPrompt;
        const fingerprint = activeSelectionPrompt.runtime === 'codex'
          ? activeSelectionPrompt.prompt.fingerprint
          : `${activeSelectionPrompt.runtime}:${activeSelectionPrompt.kind}`;
        const previousSelectionActionAt = lastSelectionActionAt.get(fingerprint);
        if (
          handledSelectionFingerprints.has(fingerprint)
          && activeSelectionPrompt.runtime !== 'codex'
          && previousSelectionActionAt !== undefined
          && Date.now() - previousSelectionActionAt >= selectionActionRetryMs
        ) {
          const retryActions = buildClaudeSelectionActions(
            activeSelectionPrompt,
            capture.screen,
            resolvedClaudeSelectionChoices.get(fingerprint),
          );
          if (!retryActions) {
            transitionRuntimeTmuxReadiness(machine, 'suspended', 'Claude trust selection could not be identified safely', {
              prompt_runtime: activeSelectionPrompt.runtime,
              prompt_kind: activeSelectionPrompt.kind,
            });
            return {
              ready: false,
              runtime: params.runtime,
              commands,
              lastScreen,
              sessionExists: true,
              selectionPrompt: activeSelectionPrompt,
            };
          }
          const retried = await core.sendActions(captureTarget, retryActions);
          commands.push(...retried.commands);
          lastSelectionActionAt.set(fingerprint, Date.now());
          console.log('[tmux-runtime] Runtime tmux selection prompt remained after input; action retried:', {
            event: 'tmux.runtime.selection.actions_retried',
            runtime: params.runtime,
            tmux_session: params.sessionName,
            capture_target: captureTarget,
            prompt_runtime: activeSelectionPrompt.runtime,
            prompt_kind: activeSelectionPrompt.kind,
            action_count: retryActions.length,
            commands: retried.commands,
          });
        }
        if (!handledSelectionFingerprints.has(fingerprint)) {
          handledSelectionFingerprints.add(fingerprint);
          transitionRuntimeTmuxReadiness(machine, 'waiting_selection', 'selection prompt handed to resolver', {
            prompt_runtime: activeSelectionPrompt.runtime,
            prompt_kind: activeSelectionPrompt.kind,
            default_choice: activeSelectionPrompt.defaultChoice,
          });
          const coordinated = await coordinateRuntimeTmuxSelection({
            runtime: params.runtime,
            sessionName: params.sessionName,
            fingerprint,
            run: async () => {
              const selectionWaitStartedAt = Date.now();
              const requestedChoice = await params.onSelectionPrompt?.(activeSelectionPrompt);
              const selectionWaitMs = Math.max(0, Date.now() - selectionWaitStartedAt);
              let resolvedChoice: RuntimeTmuxSelectionChoice | null = null;
              let actions: TmuxSendAction[] = [];
              let sentCommands: string[] = [];
              if (activeSelectionPrompt.runtime === 'codex') {
                resolvedChoice = requestedChoice as CodexTuiSelectionPromptChoice || null;
                if (!resolvedChoice) {
                  transitionRuntimeTmuxReadiness(machine, 'suspended', 'selection resolver returned no choice', {
                    prompt_runtime: activeSelectionPrompt.runtime,
                    prompt_kind: activeSelectionPrompt.kind,
                  });
                  return { choice: null, commands: [] };
                }
                actions = buildCodexTuiSelectionChoiceActions(
                  activeSelectionPrompt.prompt,
                  resolvedChoice as CodexTuiSelectionPromptChoice,
                );
              } else {
                if (activeSelectionPrompt.kind === 'bypass_permissions'
                  && requestedChoice !== 'yes_proceed'
                  && requestedChoice !== 'no') {
                  transitionRuntimeTmuxReadiness(machine, 'suspended', 'Claude bypass-permissions selection requires an explicit user choice', {
                    prompt_runtime: activeSelectionPrompt.runtime,
                    prompt_kind: activeSelectionPrompt.kind,
                  });
                  return { choice: null, commands: [] };
                }
                resolvedChoice = activeSelectionPrompt.kind === 'bypass_permissions'
                  ? requestedChoice as ClaudeBypassPermissionsChoice
                  : 'confirm';
                actions = buildClaudeSelectionActions(activeSelectionPrompt, capture.screen, resolvedChoice) || [];
                if (actions.length === 0) {
                  transitionRuntimeTmuxReadiness(machine, 'suspended', 'Claude trust selection could not be identified safely', {
                    prompt_runtime: activeSelectionPrompt.runtime,
                    prompt_kind: activeSelectionPrompt.kind,
                  });
                  return { choice: null, commands: [] };
                }
                resolvedClaudeSelectionChoices.set(fingerprint, resolvedChoice);
              }
              if (!params.onSelectionPrompt) {
                console.warn('[tmux-runtime] Runtime tmux selection prompt has no IM handler; falling back to default choice:', {
                  event: 'tmux.runtime.selection.no_handler',
                  runtime: params.runtime,
                  tmux_session: params.sessionName,
                  capture_target: captureTarget,
                  prompt_runtime: activeSelectionPrompt.runtime,
                  prompt_kind: activeSelectionPrompt.kind,
                  default_choice: activeSelectionPrompt.defaultChoice,
                  resolved_choice: resolvedChoice,
                  prompt_summary: screenExcerpt(activeSelectionPrompt.summary),
                });
              } else {
                console.log('[tmux-runtime] Runtime tmux selection prompt choice resolved:', {
                  event: 'tmux.runtime.selection.choice',
                  runtime: params.runtime,
                  tmux_session: params.sessionName,
                  capture_target: captureTarget,
                  prompt_runtime: activeSelectionPrompt.runtime,
                  prompt_kind: activeSelectionPrompt.kind,
                  requested_choice: requestedChoice || null,
                  resolved_choice: resolvedChoice,
                  selection_wait_ms: selectionWaitMs,
                });
              }
              const nextReadinessTimeoutMs = readinessTimeoutAfterSelection(
                timeoutMs,
                activeSelectionPrompt,
                resolvedChoice,
              );
              machine.timeoutMs = nextReadinessTimeoutMs;
              transitionRuntimeTmuxReadiness(machine, 'selection_resolved', 'selection choice resolved', {
                prompt_runtime: activeSelectionPrompt.runtime,
                prompt_kind: activeSelectionPrompt.kind,
                resolved_choice: resolvedChoice,
                action_count: actions.length,
                selection_wait_ms: selectionWaitMs,
              });
              if (actions.length > 0) {
                const sent = await core.sendActions(captureTarget, actions);
                commands.push(...sent.commands);
                sentCommands = sent.commands;
                selectionActionsSent = true;
                readyObservedAfterSelection = false;
                lastSelectionActionAt.set(fingerprint, Date.now());
                console.log('[tmux-runtime] Runtime tmux selection prompt actions sent:', {
                  event: 'tmux.runtime.selection.actions_sent',
                  runtime: params.runtime,
                  tmux_session: params.sessionName,
                  capture_target: captureTarget,
                  prompt_runtime: activeSelectionPrompt.runtime,
                  prompt_kind: activeSelectionPrompt.kind,
                  action_count: actions.length,
                  ready_timeout_reset_ms: nextReadinessTimeoutMs,
                  commands: sent.commands,
                });
              }
              return { choice: resolvedChoice, commands: sentCommands };
            },
          });
          if (coordinated.result.choice === null) {
            return {
              ready: false,
              runtime: params.runtime,
              commands,
              lastScreen,
              sessionExists: true,
              selectionPrompt: activeSelectionPrompt,
            };
          }
          if (coordinated.result.choice === 'not_selection') {
            transitionRuntimeTmuxReadiness(machine, 'suspended', 'user dismissed a generic selection false positive', {
              prompt_runtime: activeSelectionPrompt.runtime,
              prompt_kind: activeSelectionPrompt.kind,
            });
            return {
              ready: false,
              runtime: params.runtime,
              commands,
              lastScreen,
              sessionExists: true,
              selectionPrompt: activeSelectionPrompt,
            };
          }
          machine.timeoutMs = readinessTimeoutAfterSelection(
            timeoutMs,
            activeSelectionPrompt,
            coordinated.result.choice,
          );
          deadline = Date.now() + machine.timeoutMs;
          if (!coordinated.owner) {
            console.log('[tmux-runtime] Runtime tmux selection joined the session lifecycle owner:', {
              event: 'tmux.runtime.selection.lifecycle_joined',
              runtime: params.runtime,
              tmux_session: params.sessionName,
              prompt_runtime: activeSelectionPrompt.runtime,
              prompt_kind: activeSelectionPrompt.kind,
            });
          }
          transitionRuntimeTmuxReadiness(machine, 'polling', 'selection actions sent; waiting for ready prompt');
        }
        if (params.afterSelectionDelayMs && params.afterSelectionDelayMs > 0) {
          await sleep(params.afterSelectionDelayMs);
        } else {
          await sleep(pollMs);
        }
        continue;
      }
      if (hasRuntimeTmuxReadyPrompt(params.runtime, capture.screen)) {
        if (selectionActionsSent && !readyObservedAfterSelection) {
          readyObservedAfterSelection = true;
          await sleep(pollMs);
          continue;
        }
        transitionRuntimeTmuxReadiness(machine, 'ready', 'ready prompt detected');
        return {
          ready: true,
          runtime: params.runtime,
          commands,
          lastScreen,
          ...(selectionPrompt ? { selectionPrompt } : {}),
        };
      }
      if (selectionActionsSent) readyObservedAfterSelection = false;
    } catch (error) {
      lastError = describeUnknownError(error);
      try {
        const exists = await core.hasSession(params.sessionName);
        commands.push(exists.command);
        sessionExists = exists.exists;
        sessionExistsCommand = exists.command;
        if (!exists.exists) {
          transitionRuntimeTmuxReadiness(machine, 'missing', 'capture failed and tmux session no longer exists', {
            last_error: lastError,
          });
          return {
            ready: false,
            runtime: params.runtime,
            commands,
            lastScreen,
            lastError,
            sessionExists,
            sessionExistsCommand,
            ...(selectionPrompt ? { selectionPrompt } : {}),
          };
        }
      } catch (existsError) {
        lastError = `${lastError}; session existence check failed: ${describeUnknownError(existsError)}`;
      }
      if (isTmuxVersionMismatchError(lastError)) {
        transitionRuntimeTmuxReadiness(machine, 'timeout', 'tmux client/server version mismatch detected', {
          last_error: lastError,
        });
        return {
          ready: false,
          runtime: params.runtime,
          commands,
          lastScreen,
          lastError,
          sessionExists,
          sessionExistsCommand,
          ...(selectionPrompt ? { selectionPrompt } : {}),
        };
      }
    }
    await sleep(pollMs);
  }

  transitionRuntimeTmuxReadiness(machine, 'timeout', 'readiness deadline reached');
  paneDead = paneDead || detectRuntimeTmuxPaneDead(lastScreen);
  if (sessionExists === undefined) {
    try {
      const exists = await core.hasSession(params.sessionName);
      commands.push(exists.command);
      sessionExists = exists.exists;
      sessionExistsCommand = exists.command;
    } catch (error) {
      lastError = lastError
        ? `${lastError}; session existence check failed: ${describeUnknownError(error)}`
        : `session existence check failed: ${describeUnknownError(error)}`;
    }
  }

  console.warn('[tmux-runtime] Timed out waiting for runtime tmux session to become ready:', {
    runtime: params.runtime,
    tmux_session: params.sessionName,
    capture_target: captureTarget,
    timeout_ms: timeoutMs,
    session_exists: sessionExists,
    last_error: lastError,
    pane_dead: paneDead,
    last_screen_excerpt: screenExcerpt(lastScreen),
    selection_prompt: selectionPrompt
      ? {
        runtime: selectionPrompt.runtime,
        kind: selectionPrompt.kind,
        default_choice: selectionPrompt.defaultChoice,
        summary: screenExcerpt(selectionPrompt.summary),
      }
      : undefined,
  });
  return {
    ready: false,
    runtime: params.runtime,
    commands,
    lastScreen,
    lastError,
    sessionExists,
    sessionExistsCommand,
    paneDead,
    ...(selectionPrompt ? { selectionPrompt } : {}),
  };
}

export async function waitForCodexResumeTmuxReady(
  sessionName: string,
  core: TmuxCore = tmuxCore,
  options: {
    onSelectionPrompt?: (
      selectionPrompt: RuntimeTmuxSelectionPrompt,
    ) => RuntimeTmuxSelectionChoice | null | void | Promise<RuntimeTmuxSelectionChoice | null | void>;
    autoResolveSelection?: boolean;
    afterSelectionDelayMs?: number;
    onStateTransition?: (transition: RuntimeTmuxReadinessTransition) => void;
  } = {},
): Promise<CodexResumeTmuxReadinessResult> {
  const selectionPrompts: RuntimeTmuxSelectionPrompt[] = [];
  return codexReadinessFromRuntimeResult(await waitForRuntimeTmuxReady({
    runtime: 'codex',
    sessionName,
    core,
    autoResolveSelection: options.autoResolveSelection,
    afterSelectionDelayMs: options.afterSelectionDelayMs,
    onStateTransition: options.onStateTransition,
    onSelectionPrompt: async (selectionPrompt) => {
      selectionPrompts.push(selectionPrompt);
      return options.onSelectionPrompt?.(selectionPrompt);
    },
  }), selectionPrompts);
}

export async function startCodexResumeTmuxSession(
  params: StartCodexResumeTmuxSessionParams,
  core: TmuxCore = tmuxCore,
): Promise<StartCodexResumeTmuxSessionResult> {
  setCodexTuiResumeModelWarning(params.sessionName);
  const modelCheckpoint = params.threadId && !params.remoteEndpoint
    ? captureCodexResumeModelCheckpoint(params.threadId) : undefined;
  transitionRuntimeTmuxInputState(
    'codex',
    params.sessionName,
    'starting_tmux',
    'starting or replacing the provider-owned Codex tmux session',
  );
  // Backend selection belongs to the execution registry. This entry only opens a view.
  const { codexCommand, tmuxCommand, launchLogPath } = buildCodexResumeTmuxCommand(params);
  prepareLaunchLog(launchLogPath);
  const commands: string[] = [];
  const selectionPrompts: RuntimeTmuxSelectionPrompt[] = [];
  let updateRestartCount = 0;
  let finalStarted: Awaited<ReturnType<TmuxCore['ensureDetachedSession']>> | null = null;

  for (let attempt = 0; attempt <= 1; attempt += 1) {
    let selectedStartupUpdateNow = false;
    const started = await core.ensureDetachedSession({
      name: params.sessionName,
      cwd: params.workingDirectory,
      command: tmuxCommand,
      recreate: true,
    });
    finalStarted = started;
    commands.push(...started.commands);
    const startedCheck = await waitForCodexResumeTmuxReady(params.sessionName, core, {
      onSelectionPrompt: async (selectionPrompt) => {
        const choice = await params.onSelectionPrompt?.(selectionPrompt);
        if (
          selectionPrompt.runtime === 'codex'
          && selectionPrompt.kind === 'update'
          && choice === 'update_now'
        ) {
          selectedStartupUpdateNow = true;
          void Promise.resolve(params.onStatus?.(
            '已选择更新 Codex CLI，正在安装；完成后会自动重启 tmux 并继续发送原消息。',
            { force: true },
          )).catch((error) => {
            console.warn('[codex-tmux-runtime] Failed to publish Codex update progress:', {
              tmux_session: params.sessionName,
              error: describeUnknownError(error),
            });
          });
        }
        return choice;
      },
    });
    commands.push(...startedCheck.commands);
    if (startedCheck.selectionPrompts) selectionPrompts.push(...startedCheck.selectionPrompts);
    if (startedCheck.ready) {
      setCodexTuiResumeModelWarning(params.sessionName, readCodexResumeModelMismatch(modelCheckpoint));
      cleanupLaunchLog(launchLogPath);
      return {
        existed: started.existed,
        sessionName: params.sessionName,
        codexCommand,
        tmuxCommand: started.command || '',
        commands,
        ready: true,
        launchLogPath,
        ...(selectionPrompts.length > 0 ? { selectionPrompts } : {}),
        ...(updateRestartCount > 0 ? { updateRestartCount } : {}),
      };
    }

    if (
      selectedStartupUpdateNow
      && (
        startedCheck.sessionExists === false
        || startedCheck.paneDead?.status === 0
      )
      && attempt === 0
    ) {
      updateRestartCount += 1;
      console.log('[codex-tmux-runtime] Codex exited successfully after startup update selection; relaunching tmux once:', {
        tmux_session: params.sessionName,
        thread_id: params.threadId,
        bridge_session_id: params.bridgeSessionId,
        session_exists: startedCheck.sessionExists,
        pane_dead_status: startedCheck.paneDead?.status,
      });
      await params.onStatus?.('Codex CLI 更新流程已结束，正在重新启动 Codex tmux。', { force: true });
      continue;
    }

    let killCommand: string | undefined;
    try {
      killCommand = await core.killSession(params.sessionName, { ignoreMissing: true });
    } catch (error) {
      console.warn('[codex-tmux-runtime] Failed to clean up unready Codex tmux session:', {
        tmux_session: params.sessionName,
        error: describeUnknownError(error),
      });
    }
    const launchOutput = readRecentFile(launchLogPath);
    cleanupLaunchLog(launchLogPath);
    const reason = startedCheck.paneDead
      ? startedCheck.paneDead.status === undefined
        ? 'Codex TUI process exited before becoming ready'
        : `Codex TUI process exited with status ${startedCheck.paneDead.status} before becoming ready`
      : startedCheck.sessionExists === false
      ? 'tmux session disappeared after new-session; the Codex TUI process likely exited immediately'
      : startedCheck.selectionPromptKind
        ? `Codex TUI is waiting at a ${startedCheck.selectionPromptKind} selection prompt during startup`
      : startedCheck.lastError
        ? `tmux launch check failed: ${startedCheck.lastError}`
        : startedCheck.sessionExists === true
          ? 'Codex TUI did not become ready before the startup timeout; the tmux session remained alive but no recognized prompt was detected'
          : 'Codex TUI did not become ready and tmux session status could not be confirmed';
    const details: CodexResumeTmuxLaunchFailureDetails = {
      sessionName: params.sessionName,
      threadId: params.threadId,
      bridgeSessionId: params.bridgeSessionId,
      workingDirectory: params.workingDirectory,
      reason,
      commands: [...commands, ...(killCommand ? [killCommand] : [])],
      lastScreen: screenExcerpt(startedCheck.lastScreen),
      lastError: startedCheck.lastError,
      sessionExists: startedCheck.sessionExists,
      sessionExistsCommand: startedCheck.sessionExistsCommand,
      selectionPromptKind: startedCheck.selectionPromptKind,
      selectionPromptChoice: startedCheck.selectionPromptChoice,
      selectionPromptSummary: screenExcerpt(startedCheck.selectionPromptSummary),
      killCommand,
      launchLogPath,
      launchOutput: screenExcerpt(launchOutput),
    };
    console.error('[codex-tmux-runtime] Codex resume tmux launch failed:', {
      tmux_session: details.sessionName,
      thread_id: details.threadId,
      bridge_session_id: details.bridgeSessionId,
      cwd: details.workingDirectory,
      reason: details.reason,
      session_exists: details.sessionExists,
      last_error: details.lastError,
      last_screen_excerpt: details.lastScreen,
      selection_prompt_kind: details.selectionPromptKind,
      selection_prompt_choice: details.selectionPromptChoice,
      selection_prompt_summary: details.selectionPromptSummary,
      launch_log_path: details.launchLogPath,
      launch_output_excerpt: details.launchOutput,
      commands: details.commands,
      kill_command: details.killCommand,
    });
    throw new CodexResumeTmuxLaunchError(details);
  }

  cleanupLaunchLog(launchLogPath);
  throw new CodexResumeTmuxLaunchError({
    sessionName: params.sessionName,
    threadId: params.threadId,
    bridgeSessionId: params.bridgeSessionId,
    workingDirectory: params.workingDirectory,
    reason: 'tmux launch retry loop ended without a readiness result',
    commands,
    launchLogPath,
    ...(finalStarted?.command ? { lastError: finalStarted.command } : {}),
  });
}

/** A remote view is an optional client, not an execution/readiness gate. */
export async function startCodexAppServerView(
  params: StartCodexResumeTmuxSessionParams & { threadId: string; remoteEndpoint: string },
  core: TmuxCore = tmuxCore,
): Promise<StartCodexResumeTmuxSessionResult> {
  const { codexCommand, tmuxCommand, launchLogPath } = buildCodexResumeTmuxCommand(params);
  const started = await core.ensureDetachedSession({
    name: params.sessionName, cwd: params.workingDirectory, command: tmuxCommand, recreate: false,
  });
  const exists = await core.hasSession(params.sessionName);
  if (!exists.exists) throw new Error(`Codex 查看进程未能启动；日志：${launchLogPath}`);
  return { existed: started.existed, sessionName: params.sessionName, codexCommand,
    tmuxCommand: started.command || '', commands: [...started.commands, exists.command], ready: true, launchLogPath };
}

function commandPreview(command: string, args: string[]): string {
  return [command, ...args].map(posixShellQuote).join(' ');
}

function buildClaudeTmuxShellCommand(
  command: string,
  args: string[],
  env: Record<string, string>,
  options: { stderrLogPath?: string } = {},
): string | string[] {
  const snapshot = ensureShellSnapshot(env);
  const launchArgs = buildShellSnapshotLaunchArgs(command, args, snapshot, { ...options, unsetEnv: CLAUDE_PARENT_SESSION_ENV });
  return process.platform === 'win32'
    ? launchArgs
    : launchArgs.map((value) => quoteCommandLineArg(value)).join(' ');
}

export class ClaudeTmuxSessionIdentityError extends Error {
  constructor(readonly launchCommand: string) {
    super('无法确认 Claude tmux 窗口的会话 ID，已停止自动绑定输出。旧窗口需要先绑定正确的 Claude 会话，再用 /p tmux 重建；不会按工作目录猜测日志。');
    this.name = 'ClaudeTmuxSessionIdentityError';
  }
}

export async function readClaudeTmuxSessionId(sessionName: string, core: TmuxCore = tmuxCore): Promise<string> {
  const command = await core.readPaneStartCommand?.(`${sessionName}:0.0`);
  const sessionId = command ? parseClaudeLaunchSessionId(command) : null;
  if (!sessionId) {
    throw new ClaudeTmuxSessionIdentityError(command || '');
  }
  return sessionId;
}

export async function startClaudeTmuxSession(
  params: StartClaudeTmuxSessionParams,
): Promise<StartClaudeTmuxSessionResult> {
  const core = params.core || tmuxCore;
  const executable = params.executable || 'claude';
  const resumeSessionId = params.claudeSessionId?.trim();
  let claudeSessionId = resumeSessionId || randomUUID();
  const cwd = params.workingDirectory || process.cwd();
  transitionRuntimeTmuxInputState(
    'claude',
    params.sessionName,
    'starting_tmux',
    'starting or attaching the provider-owned Claude tmux session',
  );
  const baseEnv = buildClaudePtyEnv();
  let command: string;
  let args: string[];
  let env: Record<string, string>;
  try {
    ({ command, args } = buildClaudePtyCommand(executable, {
      claudeSessionId: resumeSessionId,
      newSessionId: resumeSessionId ? undefined : claudeSessionId,
      model: params.model?.trim() || undefined,
      permissionMode: params.permissionMode?.trim() || undefined,
      reasoningEffort: params.reasoningEffort?.trim() || undefined,
      env: baseEnv,
      requireInstalled: true,
    }));
    env = executable === 'ccr'
      ? await prepareClaudeCodeRouterEnv(command, baseEnv, {
        controller: params.controller,
        logPrefix: '[claude-tmux]',
      })
      : baseEnv;
  } catch (error) {
    const message = describeUnknownError(error);
    transitionRuntimeTmuxInputState(
      'claude',
      params.sessionName,
      'failed',
      'Claude tmux executable preflight failed',
      { error: message },
    );
    throw error;
  }

  const launchLogPath = params.waitReady ? claudeLaunchLogPath(params.sessionName) : undefined;
  if (launchLogPath) prepareLaunchLog(launchLogPath);
  const shellCommand = buildClaudeTmuxShellCommand(command, args, env, { stderrLogPath: launchLogPath });

  console.log('[claude-tmux] Claude Code TUI start:', {
    bridge_session_id: params.bridgeSessionId,
    resume_session_id: params.claudeSessionId || null,
    tmux_session: params.sessionName,
    command: commandPreview(command, args),
    cwd,
    executable,
  });
  let started: Awaited<ReturnType<TmuxCore['ensureDetachedSession']>>;
  try {
    started = await core.ensureDetachedSession({
      name: params.sessionName,
      cwd,
      command: shellCommand,
      recreate: params.recreate !== false,
    });
  } catch (error) {
    cleanupLaunchLog(launchLogPath);
    transitionRuntimeTmuxInputState(
      'claude',
      params.sessionName,
      'failed',
      'Claude tmux process creation failed',
      { error: describeUnknownError(error) },
    );
    throw error;
  }
  if (started.existed && params.recreate === false) {
    claudeSessionId = await readClaudeTmuxSessionId(params.sessionName, core);
    if (resumeSessionId && claudeSessionId !== resumeSessionId) {
      throw new Error(`Claude tmux 会话 ID 不匹配：窗口属于 ${claudeSessionId}，保存的绑定为 ${resumeSessionId}。未发送消息，请先修正会话绑定。`);
    }
  }
  const readiness = params.waitReady
    ? await waitForRuntimeTmuxReady({
      runtime: 'claude',
      sessionName: params.sessionName,
      core,
      onSelectionPrompt: params.onSelectionPrompt,
    })
    : null;
  if (readiness && !readiness.ready) {
    let killCommand: string | undefined;
    try {
      killCommand = await core.killSession(params.sessionName, { ignoreMissing: true });
    } catch (error) {
      console.warn('[claude-tmux] Failed to clean up unready Claude tmux session:', {
        tmux_session: params.sessionName,
        error: describeUnknownError(error),
      });
    }
    const launchOutput = readRecentFile(launchLogPath);
    cleanupLaunchLog(launchLogPath);
    const reason = readiness.paneDead
      ? readiness.paneDead.status === undefined
        ? 'Claude Code TUI process exited before becoming ready'
        : `Claude Code TUI process exited with status ${readiness.paneDead.status} before becoming ready`
      : readiness.sessionExists === false
        ? 'tmux session disappeared after new-session; the Claude Code TUI process likely exited immediately'
        : readiness.selectionPrompt?.runtime === 'claude'
          ? `Claude Code TUI is waiting at a ${readiness.selectionPrompt.kind} prompt that could not be resolved safely`
          : readiness.lastError
            ? `tmux launch check failed: ${readiness.lastError}`
            : 'Claude Code TUI did not become ready before the startup timeout';
    const details: ClaudeTmuxLaunchFailureDetails = {
      sessionName: params.sessionName,
      bridgeSessionId: params.bridgeSessionId,
      workingDirectory: cwd,
      executable,
      reason,
      commands: [...started.commands, ...readiness.commands, ...(killCommand ? [killCommand] : [])],
      lastScreen: screenExcerpt(readiness.lastScreen),
      lastError: readiness.lastError,
      sessionExists: readiness.sessionExists,
      sessionExistsCommand: readiness.sessionExistsCommand,
      killCommand,
      launchLogPath,
      launchOutput: screenExcerpt(launchOutput),
    };
    transitionRuntimeTmuxInputState(
      'claude',
      params.sessionName,
      'failed',
      'Claude tmux process did not become ready',
      { error: reason },
    );
    console.error('[claude-tmux] Claude tmux launch failed:', {
      tmux_session: details.sessionName,
      bridge_session_id: details.bridgeSessionId,
      cwd: details.workingDirectory,
      executable: details.executable,
      reason: details.reason,
      session_exists: details.sessionExists,
      last_error: details.lastError,
      last_screen_excerpt: details.lastScreen,
      launch_output_excerpt: details.launchOutput,
      commands: details.commands,
      kill_command: details.killCommand,
    });
    throw new ClaudeTmuxLaunchError(details);
  }
  cleanupLaunchLog(launchLogPath);
  if (!params.waitReady) {
    transitionRuntimeTmuxInputState(
      'claude',
      params.sessionName,
      'checking_session',
      'Claude tmux exists; waiting for runtime session readiness before input',
    );
  }
  return {
    sessionName: params.sessionName,
    claudeSessionId,
    existed: started.existed,
    commands: [...started.commands, ...(readiness?.commands || [])],
    ready: readiness?.ready ?? true,
    ...(readiness ? { readiness } : {}),
  };
}

export async function startRuntimeTmuxSession(
  params: StartRuntimeTmuxSessionParams,
): Promise<StartRuntimeTmuxSessionResult> {
  if (params.runtime === 'codex') {
    const { runtime: _runtime, core, ...codexParams } = params;
    const started = await startCodexResumeTmuxSession(codexParams, core);
    return { runtime: 'codex', ...started };
  }
  const started = await startClaudeTmuxSession(params);
  return { runtime: 'claude', ...started };
}

export async function listTmuxSessions(core: TmuxCore = tmuxCore) {
  return core.listSessions();
}

export async function captureTmuxScreen(
  target: string,
  lines: number,
  core: TmuxCore = tmuxCore,
) {
  return core.capturePane(target, lines);
}

export async function hasTmuxSession(
  name: string,
  core: TmuxCore = tmuxCore,
) {
  return core.hasSession(name);
}

export async function attachTmuxSession(
  name: string,
  lines: number,
  core: TmuxCore = tmuxCore,
): Promise<AttachTmuxSessionResult> {
  const inspected = await inspectRuntimeTmuxSession({ sessionName: name, lines, core });
  if (!inspected.exists) {
    return {
      exists: false,
      sessionName: name,
      existsCommand: inspected.existsCommand,
    };
  }
  return {
    exists: true,
    sessionName: name,
    existsCommand: inspected.existsCommand,
    screen: inspected.screen,
    captureCommand: inspected.captureCommand,
    selectionPrompt: inspected.selectionPrompt,
  };
}

export async function inspectRuntimeTmuxSession(params: {
  sessionName: string;
  lines: number;
  runtime?: RuntimeTmuxKind;
  core?: TmuxCore;
}): Promise<InspectRuntimeTmuxSessionResult> {
  const core = params.core || tmuxCore;
  const exists = await core.hasSession(params.sessionName);
  if (!exists.exists) {
    return {
      exists: false,
      runtime: params.runtime,
      sessionName: params.sessionName,
      existsCommand: exists.command,
    };
  }
  const capture = await core.capturePane(params.sessionName, params.lines);
  const selectionPrompt = params.runtime
    ? detectRuntimeTmuxSelectionPrompt(params.runtime, capture.screen)
    : detectAnyRuntimeTmuxSelectionPrompt(capture.screen);
  return {
    exists: true,
    runtime: selectionPrompt?.runtime || params.runtime,
    sessionName: params.sessionName,
    existsCommand: exists.command,
    screen: capture.screen,
    captureCommand: capture.command,
    ...(selectionPrompt ? { selectionPrompt } : {}),
  };
}

export async function cleanupRuntimeTmuxSession(params: {
  sessionName?: string;
  runtime?: RuntimeTmuxKind;
  core?: TmuxCore;
  ignoreMissing?: boolean;
}): Promise<CleanupRuntimeTmuxSessionResult> {
  const commands: string[] = [];
  if (!params.sessionName) return { commands, killed: false };
  const core = params.core || tmuxCore;
  try {
    const command = await core.killSession(params.sessionName, { ignoreMissing: params.ignoreMissing !== false });
    commands.push(command);
    setCodexTuiResumeModelWarning(params.sessionName);
    if (params.runtime) {
      transitionRuntimeTmuxInputState(
        params.runtime,
        params.sessionName,
        'stopped',
        'provider-owned tmux session was explicitly cleaned up',
      );
    }
    return { sessionName: params.sessionName, commands, killed: true };
  } catch (error) {
    return {
      sessionName: params.sessionName,
      commands,
      killed: false,
      error: describeUnknownError(error),
    };
  }
}

export async function createOrAttachTmuxSession(
  params: { name: string; cwd?: string; lines: number },
  core: TmuxCore = tmuxCore,
): Promise<CreateOrAttachTmuxSessionResult> {
  const ensured = await core.ensureDetachedSession({ name: params.name, cwd: params.cwd });
  const capture = await core.capturePane(params.name, params.lines);
  return {
    existed: ensured.existed,
    sessionName: params.name,
    screen: capture.screen,
    commands: [...ensured.commands, capture.command],
  };
}

export async function sendTmuxActionsAndCapture(
  params: SendTmuxActionsAndCaptureParams,
  core: TmuxCore = tmuxCore,
): Promise<SendTmuxActionsAndCaptureResult> {
  const sendResult = await core.sendActions(params.target, params.actions, { ...params.sendOptions, delayMs: params.sendDelayMs });
  if (params.captureDelayMs && params.captureDelayMs > 0) {
    await sleep(params.captureDelayMs);
  }
  const capture = await core.capturePane(params.target, params.lines);
  return {
    screen: capture.screen,
    commands: [...sendResult.commands, capture.command],
  };
}

export async function sendTmuxActions(
  target: string,
  actions: TmuxSendAction[],
  options: TmuxSendActionsOptions = {},
  core: TmuxCore = tmuxCore,
) {
  return core.sendActions(target, actions, options);
}

export async function sendTmuxInterrupt(target: string): Promise<string> {
  return tmuxCore.sendInterrupt(target);
}
