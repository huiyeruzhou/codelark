import type {
  BridgeSession,
  BridgeSessionUpdate,
  BridgeSessionClaudeRuntimeState,
  BridgeSessionCodexRuntimeState,
  BridgeSessionGeneralState,
  BridgeSessionKimiRuntimeState,
  BridgeSessionCursorRuntimeState,
  BridgeSessionZcodeRuntimeState,
  BridgeSessionDoubaoRuntimeState,
  BridgeSessionAgyRuntimeState,
  BridgeSessionAcpRuntimeState,
  AcpProviderChoice,
  AgyProviderChoice,
  CursorProviderChoice,
  DoubaoProviderChoice,
  KimiProviderChoice,
  RuntimeAgent,
  BridgeSessionRuntimeState,
  RuntimeProviderChoice,
  RuntimeProviderIdentity,
  ZcodeProviderChoice,
} from './session.js';
import { createConfigService } from '../configuration/service.js';
import type { ConfigPath } from '../configuration/fields.js';

export type BridgeSessionRuntimeUpdate = BridgeSessionUpdate;

export type SessionRuntimeLike = {
  id?: string;
  runtime?: {
    activeRuntime?: BridgeSessionRuntimeState['activeRuntime'];
    codex?: Omit<Partial<BridgeSessionCodexRuntimeState>, 'threadId' | 'title' | 'model'> & {
      threadId?: string | null;
      title?: string | null;
      model?: string | null;
    };
    claude?: Omit<Partial<BridgeSessionClaudeRuntimeState>, 'sessionId' | 'cwd' | 'model'> & {
      sessionId?: string | null;
      cwd?: string | null;
      model?: string | null;
    };
    kimi?: Omit<Partial<BridgeSessionKimiRuntimeState>, 'sessionId' | 'cwd' | 'model'> & {
      sessionId?: string | null;
      cwd?: string | null;
      model?: string | null;
    };
    cursor?: Omit<Partial<BridgeSessionCursorRuntimeState>, 'sessionId' | 'cwd' | 'model'> & {
      sessionId?: string | null;
      cwd?: string | null;
      model?: string | null;
    };
    zcode?: Omit<Partial<BridgeSessionZcodeRuntimeState>, 'sessionId' | 'cwd' | 'model'> & {
      sessionId?: string | null;
      cwd?: string | null;
      model?: string | null;
    };
    doubao?: Omit<Partial<BridgeSessionDoubaoRuntimeState>, 'sessionId' | 'cwd' | 'model'> & {
      sessionId?: string | null;
      cwd?: string | null;
      model?: string | null;
    };
    agy?: Omit<Partial<BridgeSessionAgyRuntimeState>, 'sessionId' | 'cwd' | 'model'> & {
      sessionId?: string | null;
      cwd?: string | null;
      model?: string | null;
    };
    acp?: Omit<Partial<BridgeSessionAcpRuntimeState>, 'agentId' | 'sessionId' | 'cwd' | 'model'> & {
      agentId?: string | null;
      sessionId?: string | null;
      cwd?: string | null;
      model?: string | null;
    };
    general?: Partial<BridgeSessionGeneralState>;
  };
};

function isClaudeRuntime(session: SessionRuntimeLike | null | undefined): boolean {
  return session?.runtime?.activeRuntime === 'claude';
}

function isKimiRuntime(session: SessionRuntimeLike | null | undefined): boolean {
  return session?.runtime?.activeRuntime === 'kimi';
}

function isCursorRuntime(session: SessionRuntimeLike | null | undefined): boolean {
  return session?.runtime?.activeRuntime === 'cursor';
}

function isZcodeRuntime(session: SessionRuntimeLike | null | undefined): boolean {
  return session?.runtime?.activeRuntime === 'zcode';
}

function isDoubaoRuntime(session: SessionRuntimeLike | null | undefined): boolean {
  return session?.runtime?.activeRuntime === 'doubao';
}

function isAgyRuntime(session: SessionRuntimeLike | null | undefined): boolean {
  return session?.runtime?.activeRuntime === 'agy';
}

function isAcpRuntime(session: SessionRuntimeLike | null | undefined): boolean {
  return session?.runtime?.activeRuntime === 'acp';
}

function isNonCodexRuntime(session: SessionRuntimeLike | null | undefined): boolean {
  return isClaudeRuntime(session)
    || isKimiRuntime(session)
    || isCursorRuntime(session)
    || isZcodeRuntime(session)
    || isDoubaoRuntime(session)
    || isAgyRuntime(session)
    || isAcpRuntime(session);
}

function trimOrUndefined(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed || undefined;
}

export function isRuntimeProviderChoice(value: unknown): value is RuntimeProviderChoice {
  return value === 'sdk' || value === 'pty' || value === 'tmux';
}

function getSessionTomlOverride<T>(session: SessionRuntimeLike | null | undefined, path: ConfigPath): T | undefined {
  if (!session?.id) return undefined;
  const resolved = createConfigService({ migrate: false }).resolve(path, {
    kind: 'session',
    sessionId: session.id,
  });
  return resolved.source === 'session' ? resolved.value as T : undefined;
}

export function getSessionCodexThreadId(session: SessionRuntimeLike | null | undefined): string | undefined {
  if (isNonCodexRuntime(session)) return undefined;
  return trimOrUndefined(session?.runtime?.codex?.threadId);
}

export function getSessionActiveRuntime(session: SessionRuntimeLike | null | undefined): BridgeSessionRuntimeState['activeRuntime'] {
  const activeRuntime = session?.runtime?.activeRuntime;
  return activeRuntime === 'claude'
    || activeRuntime === 'codex'
    || activeRuntime === 'kimi'
    || activeRuntime === 'cursor'
    || activeRuntime === 'zcode'
    || activeRuntime === 'doubao'
    || activeRuntime === 'agy'
    || activeRuntime === 'acp'
    ? activeRuntime
    : undefined;
}

export function getSessionCodexTitle(session: SessionRuntimeLike | null | undefined): string | undefined {
  if (isNonCodexRuntime(session)) return undefined;
  return trimOrUndefined(session?.runtime?.codex?.title);
}

export function getSessionCodexModel(session: SessionRuntimeLike | null | undefined): string | undefined {
  if (isNonCodexRuntime(session)) return undefined;
  return trimOrUndefined(getSessionTomlOverride<string>(session, 'runtime.codex.model'));
}

export function getSessionCodexMode(session: SessionRuntimeLike | null | undefined): BridgeSessionCodexRuntimeState['mode'] | undefined {
  if (isNonCodexRuntime(session)) return undefined;
  const mode = getSessionTomlOverride<'off' | 'on' | 'yolo'>(session, 'runtime.codex.yoloMode');
  if (mode === 'on' || mode === 'yolo') return 'yolo';
  if (mode === 'off') return 'normal';
  return undefined;
}

export function getSessionCodexProvider(session: SessionRuntimeLike | null | undefined): BridgeSessionCodexRuntimeState['provider'] | undefined {
  if (isNonCodexRuntime(session)) return undefined;
  const provider = getSessionTomlOverride<string>(session, 'runtime.codex.provider');
  return isRuntimeProviderChoice(provider) ? 'tmux' : undefined;
}

export function getSessionCodexSandboxMode(session: SessionRuntimeLike | null | undefined): BridgeSessionCodexRuntimeState['sandboxMode'] | undefined {
  if (isNonCodexRuntime(session)) return undefined;
  const sandboxMode = getSessionTomlOverride<string>(session, 'runtime.codex.sandboxMode');
  return sandboxMode === 'read-only' || sandboxMode === 'workspace-write' || sandboxMode === 'danger-full-access'
    ? sandboxMode
    : undefined;
}

export function getSessionCodexNetworkAccess(session: SessionRuntimeLike | null | undefined): boolean | undefined {
  if (isNonCodexRuntime(session)) return undefined;
  const networkAccess = getSessionTomlOverride<boolean>(session, 'runtime.codex.networkAccess');
  return typeof networkAccess === 'boolean' ? networkAccess : undefined;
}

export function getSessionCodexReasoningEffort(session: SessionRuntimeLike | null | undefined): BridgeSessionCodexRuntimeState['reasoningEffort'] | undefined {
  if (isNonCodexRuntime(session)) return undefined;
  const reasoningEffort = getSessionTomlOverride<string>(session, 'runtime.codex.reasoningEffort');
  return reasoningEffort === 'minimal'
    || reasoningEffort === 'low'
    || reasoningEffort === 'medium'
    || reasoningEffort === 'high'
    || reasoningEffort === 'xhigh'
    || reasoningEffort === 'max'
    || reasoningEffort === 'ultra'
    ? reasoningEffort
    : undefined;
}

export function getSessionClaudeSessionId(session: SessionRuntimeLike | null | undefined): string | undefined {
  if (!isClaudeRuntime(session)) return undefined;
  return trimOrUndefined(session?.runtime?.claude?.sessionId);
}

export function getSessionClaudeCwd(session: SessionRuntimeLike | null | undefined): string | undefined {
  if (!isClaudeRuntime(session)) return undefined;
  return trimOrUndefined(session?.runtime?.claude?.cwd);
}

export function getSessionClaudeModel(session: SessionRuntimeLike | null | undefined): string | undefined {
  if (!isClaudeRuntime(session)) return undefined;
  return trimOrUndefined(getSessionTomlOverride<string>(session, 'runtime.claude.model'));
}

export function getSessionClaudeProvider(session: SessionRuntimeLike | null | undefined): BridgeSessionClaudeRuntimeState['provider'] | undefined {
  if (!isClaudeRuntime(session)) return undefined;
  const provider = getSessionTomlOverride<string>(session, 'runtime.claude.provider');
  return isRuntimeProviderChoice(provider) ? provider : undefined;
}

export function getSessionKimiSessionId(session: SessionRuntimeLike | null | undefined): string | undefined {
  if (!isKimiRuntime(session)) return undefined;
  return trimOrUndefined(session?.runtime?.kimi?.sessionId);
}

export function getSessionKimiCwd(session: SessionRuntimeLike | null | undefined): string | undefined {
  if (!isKimiRuntime(session)) return undefined;
  return trimOrUndefined(session?.runtime?.kimi?.cwd);
}

export function getSessionKimiModel(session: SessionRuntimeLike | null | undefined): string | undefined {
  if (!isKimiRuntime(session)) return undefined;
  return trimOrUndefined(getSessionTomlOverride<string>(session, 'runtime.kimi.model'));
}

export function getSessionKimiProvider(session: SessionRuntimeLike | null | undefined): KimiProviderChoice | undefined {
  if (!isKimiRuntime(session)) return undefined;
  const provider = getSessionTomlOverride<string>(session, 'runtime.kimi.provider');
  return provider === 'tmux' ? 'tmux' : undefined;
}

export function getSessionCursorSessionId(session: SessionRuntimeLike | null | undefined): string | undefined {
  if (!isCursorRuntime(session)) return undefined;
  return trimOrUndefined(session?.runtime?.cursor?.sessionId);
}

export function getSessionCursorCwd(session: SessionRuntimeLike | null | undefined): string | undefined {
  if (!isCursorRuntime(session)) return undefined;
  return trimOrUndefined(session?.runtime?.cursor?.cwd);
}

export function getSessionCursorModel(session: SessionRuntimeLike | null | undefined): string | undefined {
  if (!isCursorRuntime(session)) return undefined;
  return trimOrUndefined(getSessionTomlOverride<string>(session, 'runtime.cursor.model'));
}

export function getSessionCursorProvider(session: SessionRuntimeLike | null | undefined): CursorProviderChoice | undefined {
  if (!isCursorRuntime(session)) return undefined;
  const provider = getSessionTomlOverride<string>(session, 'runtime.cursor.provider');
  return provider === 'acp' || provider === 'tmux' ? 'acp' : undefined;
}

export function getSessionZcodeSessionId(session: SessionRuntimeLike | null | undefined): string | undefined {
  if (!isZcodeRuntime(session)) return undefined;
  return trimOrUndefined(session?.runtime?.zcode?.sessionId);
}

export function getSessionZcodeCwd(session: SessionRuntimeLike | null | undefined): string | undefined {
  if (!isZcodeRuntime(session)) return undefined;
  return trimOrUndefined(session?.runtime?.zcode?.cwd);
}

export function getSessionZcodeModel(session: SessionRuntimeLike | null | undefined): string | undefined {
  if (!isZcodeRuntime(session)) return undefined;
  return trimOrUndefined(getSessionTomlOverride<string>(session, 'runtime.zcode.model'));
}

export function getSessionZcodeProvider(session: SessionRuntimeLike | null | undefined): ZcodeProviderChoice | undefined {
  if (!isZcodeRuntime(session)) return undefined;
  return getSessionTomlOverride<string>(session, 'runtime.zcode.provider') === 'tmux' ? 'tmux' : undefined;
}

export function getSessionZcodeMode(session: SessionRuntimeLike | null | undefined): BridgeSessionZcodeRuntimeState['mode'] | undefined {
  if (!isZcodeRuntime(session)) return undefined;
  const mode = getSessionTomlOverride<string>(session, 'runtime.zcode.mode');
  return mode === 'build' || mode === 'edit' || mode === 'plan' || mode === 'yolo' ? mode : undefined;
}

export function getSessionDoubaoSessionId(session: SessionRuntimeLike | null | undefined): string | undefined {
  if (!isDoubaoRuntime(session)) return undefined;
  return trimOrUndefined(session?.runtime?.doubao?.sessionId);
}

export function getSessionDoubaoCwd(session: SessionRuntimeLike | null | undefined): string | undefined {
  if (!isDoubaoRuntime(session)) return undefined;
  return trimOrUndefined(session?.runtime?.doubao?.cwd);
}

export function getSessionDoubaoModel(session: SessionRuntimeLike | null | undefined): string | undefined {
  if (!isDoubaoRuntime(session)) return undefined;
  return trimOrUndefined(getSessionTomlOverride<string>(session, 'runtime.doubao.model'));
}

export function getSessionDoubaoProvider(session: SessionRuntimeLike | null | undefined): DoubaoProviderChoice | undefined {
  if (!isDoubaoRuntime(session)) return undefined;
  return getSessionTomlOverride<string>(session, 'runtime.doubao.provider') === 'acp' ? 'acp' : undefined;
}

export function getSessionDoubaoMode(session: SessionRuntimeLike | null | undefined): BridgeSessionDoubaoRuntimeState['mode'] | undefined {
  if (!isDoubaoRuntime(session)) return undefined;
  const mode = getSessionTomlOverride<string>(session, 'runtime.doubao.mode');
  return mode === 'normal' || mode === 'plan' || mode === 'yolo' ? mode : undefined;
}

export function getSessionDoubaoReasoningEffort(session: SessionRuntimeLike | null | undefined): BridgeSessionDoubaoRuntimeState['reasoningEffort'] | undefined {
  if (!isDoubaoRuntime(session)) return undefined;
  const effort = getSessionTomlOverride<string>(session, 'runtime.doubao.reasoningEffort');
  return effort === 'none'
    || effort === 'minimal'
    || effort === 'low'
    || effort === 'medium'
    || effort === 'high'
    || effort === 'xhigh'
    || effort === 'max'
    ? effort
    : undefined;
}

export function getSessionAgySessionId(session: SessionRuntimeLike | null | undefined): string | undefined {
  if (!isAgyRuntime(session)) return undefined;
  return trimOrUndefined(session?.runtime?.agy?.sessionId);
}

export function getSessionAgyCwd(session: SessionRuntimeLike | null | undefined): string | undefined {
  if (!isAgyRuntime(session)) return undefined;
  return trimOrUndefined(session?.runtime?.agy?.cwd);
}

export function getSessionAgyModel(session: SessionRuntimeLike | null | undefined): string | undefined {
  if (!isAgyRuntime(session)) return undefined;
  return trimOrUndefined(getSessionTomlOverride<string>(session, 'runtime.agy.model'));
}

export function getSessionAgyProvider(session: SessionRuntimeLike | null | undefined): AgyProviderChoice | undefined {
  if (!isAgyRuntime(session)) return undefined;
  return getSessionTomlOverride<string>(session, 'runtime.agy.provider') === 'acp' ? 'acp' : undefined;
}

export function getSessionAgyMode(session: SessionRuntimeLike | null | undefined): BridgeSessionAgyRuntimeState['mode'] | undefined {
  if (!isAgyRuntime(session)) return undefined;
  const mode = getSessionTomlOverride<string>(session, 'runtime.agy.mode');
  return mode === 'normal' || mode === 'accept-edits' || mode === 'auto' || mode === 'plan' || mode === 'yolo'
    ? mode
    : undefined;
}

export function getSessionAgyReasoningEffort(session: SessionRuntimeLike | null | undefined): BridgeSessionAgyRuntimeState['reasoningEffort'] | undefined {
  if (!isAgyRuntime(session)) return undefined;
  const effort = getSessionTomlOverride<string>(session, 'runtime.agy.reasoningEffort');
  return effort === 'none'
    || effort === 'low'
    || effort === 'medium'
    || effort === 'high'
    || effort === 'xhigh'
    || effort === 'max'
    ? effort
    : undefined;
}

export function getSessionAcpAgentId(session: SessionRuntimeLike | null | undefined): string | undefined {
  if (!isAcpRuntime(session)) return undefined;
  return trimOrUndefined(session?.runtime?.acp?.agentId)
    || trimOrUndefined(getSessionTomlOverride<string>(session, 'runtime.acp.agentId'));
}

export function getSessionAcpSessionId(session: SessionRuntimeLike | null | undefined): string | undefined {
  if (!isAcpRuntime(session)) return undefined;
  return trimOrUndefined(session?.runtime?.acp?.sessionId);
}

export function getSessionAcpCwd(session: SessionRuntimeLike | null | undefined): string | undefined {
  if (!isAcpRuntime(session)) return undefined;
  return trimOrUndefined(session?.runtime?.acp?.cwd);
}

export function getSessionAcpModel(session: SessionRuntimeLike | null | undefined): string | undefined {
  if (!isAcpRuntime(session)) return undefined;
  return trimOrUndefined(session?.runtime?.acp?.model)
    || trimOrUndefined(getSessionTomlOverride<string>(session, 'runtime.acp.model'));
}

export function getSessionAcpMode(session: SessionRuntimeLike | null | undefined): string | undefined {
  if (!isAcpRuntime(session)) return undefined;
  return trimOrUndefined(session?.runtime?.acp?.mode)
    || trimOrUndefined(getSessionTomlOverride<string>(session, 'runtime.acp.mode'));
}

export function getSessionAcpReasoningEffort(session: SessionRuntimeLike | null | undefined): string | undefined {
  if (!isAcpRuntime(session)) return undefined;
  return trimOrUndefined(session?.runtime?.acp?.reasoningEffort)
    || trimOrUndefined(getSessionTomlOverride<string>(session, 'runtime.acp.reasoningEffort'));
}

export function getSessionAcpProvider(session: SessionRuntimeLike | null | undefined): AcpProviderChoice | undefined {
  if (!isAcpRuntime(session)) return undefined;
  return 'acp';
}

export function getSessionRuntimeProvider(session: SessionRuntimeLike | null | undefined): RuntimeProviderChoice | KimiProviderChoice | CursorProviderChoice | ZcodeProviderChoice | DoubaoProviderChoice | AgyProviderChoice | AcpProviderChoice | undefined {
  if (isAcpRuntime(session)) return getSessionAcpProvider(session);
  if (isAgyRuntime(session)) return getSessionAgyProvider(session);
  if (isDoubaoRuntime(session)) return getSessionDoubaoProvider(session);
  if (isZcodeRuntime(session)) return getSessionZcodeProvider(session);
  if (isCursorRuntime(session)) return getSessionCursorProvider(session);
  if (isKimiRuntime(session)) return getSessionKimiProvider(session);
  return isClaudeRuntime(session) ? getSessionClaudeProvider(session) : getSessionCodexProvider(session);
}

export function getSessionRuntimeProviderIdentity(session: SessionRuntimeLike | null | undefined): RuntimeProviderIdentity | undefined {
  const provider = getSessionRuntimeProvider(session)
    || (isAcpRuntime(session)
      ? 'acp'
      : isAgyRuntime(session)
      ? session?.runtime?.agy?.provider
      : isDoubaoRuntime(session)
      ? session?.runtime?.doubao?.provider
      : isZcodeRuntime(session)
      ? session?.runtime?.zcode?.provider
      : isCursorRuntime(session)
      ? session?.runtime?.cursor?.provider
      : isKimiRuntime(session)
      ? session?.runtime?.kimi?.provider
      : isClaudeRuntime(session) ? session?.runtime?.claude?.provider : session?.runtime?.codex?.provider);
  if (isAcpRuntime(session)) return 'acp:acp';
  if (isAgyRuntime(session)) return 'agy:acp';
  if (isDoubaoRuntime(session)) return 'doubao:acp';
  if (isZcodeRuntime(session)) return provider === 'tmux' ? 'zcode:tmux' : undefined;
  if (isCursorRuntime(session)) return provider === 'acp' ? 'cursor:acp' : 'cursor:tmux';
  if (isKimiRuntime(session)) return provider === 'tmux' ? 'kimi:tmux' : undefined;
  if (!isRuntimeProviderChoice(provider)) return undefined;
  if (!provider) return undefined;
  return `${isClaudeRuntime(session) ? 'claude' : 'codex'}:${provider}`;
}

export function buildRuntimeProviderIdentity(
  runtime: RuntimeAgent,
  provider: RuntimeProviderChoice | KimiProviderChoice | CursorProviderChoice | ZcodeProviderChoice | DoubaoProviderChoice | AgyProviderChoice | AcpProviderChoice,
): RuntimeProviderIdentity {
  if (runtime === 'acp') return 'acp:acp';
  if (runtime === 'agy') return 'agy:acp';
  if (runtime === 'doubao') return 'doubao:acp';
  if (runtime === 'zcode') return 'zcode:tmux';
  if (runtime === 'cursor') return provider === 'acp' ? 'cursor:acp' : 'cursor:tmux';
  if (runtime === 'kimi') return 'kimi:tmux';
  return `${runtime}:${provider as RuntimeProviderChoice}`;
}

export function getSessionClaudeReasoningEffort(session: SessionRuntimeLike | null | undefined): BridgeSessionClaudeRuntimeState['reasoningEffort'] | undefined {
  if (!isClaudeRuntime(session)) return undefined;
  const reasoningEffort = getSessionTomlOverride<string>(session, 'runtime.claude.reasoningEffort');
  return reasoningEffort === 'low'
    || reasoningEffort === 'medium'
    || reasoningEffort === 'high'
    || reasoningEffort === 'xhigh'
    || reasoningEffort === 'max'
    ? reasoningEffort
    : undefined;
}

export function getSessionTmuxSessionName(session: SessionRuntimeLike | null | undefined): string | undefined {
  return getSessionRuntimeTmuxSessionName(session);
}

export function getSessionRuntimeTmuxSessionName(session: SessionRuntimeLike | null | undefined): string | undefined {
  return trimOrUndefined(session?.runtime?.general?.tmuxSessionName);
}

export function getSessionWorkingDirectory(session: SessionRuntimeLike | null | undefined): string | undefined {
  return trimOrUndefined(getSessionTomlOverride<string>(session, 'session.workspace'));
}

export function getSessionSystemPrompt(session: SessionRuntimeLike | null | undefined): string | undefined {
  return trimOrUndefined(session?.runtime?.general?.systemPrompt);
}

export function getSessionTmuxCaptureLines(session: SessionRuntimeLike | null | undefined): number | undefined {
  return getSessionTomlOverride<number>(session, 'session.tmuxCaptureLines');
}

export function getSessionTmuxAutoEnter(session: SessionRuntimeLike | null | undefined): boolean | undefined {
  const tomlValue = getSessionTomlOverride<boolean>(session, 'session.tmuxAutoEnter');
  if (typeof tomlValue === 'boolean') return tomlValue;
  return undefined;
}

export function getSessionTmuxEchoInput(session: SessionRuntimeLike | null | undefined): boolean | undefined {
  const tomlValue = getSessionTomlOverride<boolean>(session, 'session.tmuxEchoInput');
  if (typeof tomlValue === 'boolean') return tomlValue;
  return undefined;
}

export function materializeBridgeSessionRuntime(rawSession: BridgeSession): BridgeSession {
  const activeRuntime = rawSession.runtime?.activeRuntime === 'claude'
    ? 'claude'
    : rawSession.runtime?.activeRuntime === 'kimi'
      ? 'kimi'
      : rawSession.runtime?.activeRuntime === 'cursor'
        ? 'cursor'
        : rawSession.runtime?.activeRuntime === 'zcode'
          ? 'zcode'
          : rawSession.runtime?.activeRuntime === 'doubao'
            ? 'doubao'
            : rawSession.runtime?.activeRuntime === 'agy'
              ? 'agy'
              : rawSession.runtime?.activeRuntime === 'acp'
                ? 'acp'
        : 'codex';
  const codex = {
    ...rawSession.runtime?.codex,
  };
  const kimi = {
    ...rawSession.runtime?.kimi,
  };
  const cursor = {
    ...rawSession.runtime?.cursor,
  };
  const zcode = {
    ...rawSession.runtime?.zcode,
  };
  const doubao = {
    ...rawSession.runtime?.doubao,
  };
  const agy = {
    ...rawSession.runtime?.agy,
  };
  const acp = {
    ...rawSession.runtime?.acp,
  };
  const general = {
    ...rawSession.runtime?.general,
  };

  const materialized = {
    ...rawSession,
    runtime: activeRuntime === 'claude'
      ? {
          activeRuntime: 'claude',
          ...(rawSession.runtime?.claude ? { claude: rawSession.runtime.claude } : {}),
          ...(Object.keys(general).length > 0 ? { general } : {}),
        } satisfies BridgeSessionRuntimeState
      : activeRuntime === 'kimi'
        ? {
            activeRuntime: 'kimi',
            ...(Object.keys(kimi).length > 0 ? { kimi } : {}),
            ...(Object.keys(general).length > 0 ? { general } : {}),
          } satisfies BridgeSessionRuntimeState
        : activeRuntime === 'cursor'
          ? {
              activeRuntime: 'cursor',
              ...(Object.keys(cursor).length > 0 ? { cursor } : {}),
              ...(Object.keys(general).length > 0 ? { general } : {}),
          } satisfies BridgeSessionRuntimeState
          : activeRuntime === 'zcode'
            ? {
                activeRuntime: 'zcode',
                ...(Object.keys(zcode).length > 0 ? { zcode } : {}),
                ...(Object.keys(general).length > 0 ? { general } : {}),
              } satisfies BridgeSessionRuntimeState
            : activeRuntime === 'doubao'
              ? {
                  activeRuntime: 'doubao',
                  ...(Object.keys(doubao).length > 0 ? { doubao } : {}),
                  ...(Object.keys(general).length > 0 ? { general } : {}),
                } satisfies BridgeSessionRuntimeState
              : activeRuntime === 'agy'
                ? {
                    activeRuntime: 'agy',
                    ...(Object.keys(agy).length > 0 ? { agy } : {}),
                    ...(Object.keys(general).length > 0 ? { general } : {}),
                  } satisfies BridgeSessionRuntimeState
                : activeRuntime === 'acp'
                  ? {
                      activeRuntime: 'acp',
                      ...(Object.keys(acp).length > 0 ? { acp } : {}),
                      ...(Object.keys(general).length > 0 ? { general } : {}),
                    } satisfies BridgeSessionRuntimeState
          : {
            ...(rawSession.runtime?.activeRuntime === 'codex' ? { activeRuntime: 'codex' as const } : {}),
            ...(Object.keys(codex).length > 0 ? { codex } : {}),
            ...(Object.keys(general).length > 0 ? { general } : {}),
          } satisfies BridgeSessionRuntimeState,
  };
  return materialized;
}

export function setSessionActiveRuntimeUpdate(activeRuntime: BridgeSessionRuntimeState['activeRuntime']): BridgeSessionRuntimeUpdate {
  return { runtime: { activeRuntime } };
}

export function setSessionCodexThreadIdUpdate(threadId: string | undefined): BridgeSessionRuntimeUpdate {
  return { runtime: { codex: { threadId } } };
}

export function setSessionCodexTitleUpdate(title: string | undefined): BridgeSessionRuntimeUpdate {
  return { runtime: { codex: { title } } };
}

export function setSessionClaudeSessionIdUpdate(sessionId: string | undefined): BridgeSessionRuntimeUpdate {
  return { runtime: { activeRuntime: 'claude', claude: { sessionId } } };
}

export function setSessionClaudeIdentityUpdate(
  sessionId: string | undefined,
  cwd: string | undefined,
): BridgeSessionRuntimeUpdate {
  return { runtime: { activeRuntime: 'claude', claude: { sessionId, cwd } } };
}

export function setSessionKimiIdentityUpdate(
  sessionId: string | undefined,
  cwd: string | undefined,
): BridgeSessionRuntimeUpdate {
  return { runtime: { activeRuntime: 'kimi', kimi: { sessionId, cwd } } };
}

export function setSessionCursorIdentityUpdate(
  sessionId: string | undefined,
  cwd: string | undefined,
  provider: CursorProviderChoice = 'acp',
  transport?: 'cli' | 'desktop',
): BridgeSessionRuntimeUpdate {
  if (transport === 'desktop') {
    return { runtime: { activeRuntime: 'cursor', cursor: {
      sessionId, cwd,
      ...(sessionId ? { transport: 'desktop' } as const : { transport: undefined }),
    } } };
  }
  return { runtime: { activeRuntime: 'cursor', cursor: {
    sessionId, cwd, sessionProvider: provider,
    ...(provider === 'acp' ? { provider, transport: 'cli' } as const : {}),
    ...(!sessionId ? { provider, transport: undefined } : {}),
  } } };
}

export function getSessionCursorNativeProvider(
  session: SessionRuntimeLike | null | undefined,
  fallback: CursorProviderChoice = 'acp',
): CursorProviderChoice {
  const current = session?.runtime?.cursor;
  if (current?.sessionProvider) return current.sessionProvider;
  if (
    getSessionCursorSessionId(session)
    || session?.runtime?.general?.tmuxSessionName
    || current?.transport === 'desktop'
    || current?.provider === 'desktop'
  ) {
    return 'tmux';
  }
  return fallback;
}

/** 原生 ID 只可交给创建它的协议，避免将 TUI 历史当作 ACP 会话恢复。 */
export function getSessionCursorSessionIdForProvider(
  session: SessionRuntimeLike | null | undefined,
  provider: CursorProviderChoice,
): string | undefined {
  const nativeProvider = session?.runtime?.cursor?.sessionProvider || 'tmux';
  return nativeProvider === provider ? getSessionCursorSessionId(session) : undefined;
}

export function setSessionCursorProviderUpdate(
  session: BridgeSession,
  provider: CursorProviderChoice,
): BridgeSessionRuntimeUpdate {
  const current = session.runtime?.cursor;
  const nativeProvider = getSessionCursorNativeProvider(session, provider);
  if (nativeProvider === provider) return { runtime: { cursor: { provider } } };
  return {
    runtime: {
      cursor: {
        provider, sessionProvider: provider, sessionId: undefined, transport: undefined,
        ...(current?.sessionId ? { previousSession: {
          sessionId: current.sessionId, provider: nativeProvider, cwd: current.cwd,
          transport: current.transport, tmuxSessionName: session.runtime?.general?.tmuxSessionName,
        } } : {}),
      },
      general: { tmuxSessionName: undefined },
    },
    mirror_read_position: undefined,
    mirror_history_sync: undefined,
    mirror_status: 'inactive',
  };
}

export function setSessionZcodeIdentityUpdate(
  sessionId: string | undefined,
  cwd: string | undefined,
): BridgeSessionRuntimeUpdate {
  return { runtime: { activeRuntime: 'zcode', zcode: { sessionId, cwd } } };
}

export function setSessionDoubaoIdentityUpdate(
  sessionId: string | undefined,
  cwd: string | undefined,
  model?: string,
): BridgeSessionRuntimeUpdate {
  return {
    runtime: {
      activeRuntime: 'doubao',
      doubao: {
        sessionId,
        cwd,
        provider: 'acp',
        ...(model ? { model } : {}),
      },
    },
  };
}

export function setSessionAgyIdentityUpdate(
  sessionId: string | undefined,
  cwd: string | undefined,
  model?: string,
): BridgeSessionRuntimeUpdate {
  return {
    runtime: {
      activeRuntime: 'agy',
      agy: {
        sessionId,
        cwd,
        provider: 'acp',
        ...(model ? { model } : {}),
      },
    },
  };
}

export function setSessionAcpIdentityUpdate(
  agentId: string,
  sessionId: string | undefined,
  cwd: string | undefined,
  model?: string,
): BridgeSessionRuntimeUpdate {
  return {
    runtime: {
      activeRuntime: 'acp',
      acp: {
        agentId,
        sessionId,
        cwd,
        provider: 'acp',
        ...(model ? { model } : {}),
      },
    },
  };
}

export function setSessionSystemPromptUpdate(systemPrompt: string | undefined): BridgeSessionRuntimeUpdate {
  return { runtime: { general: { systemPrompt } } };
}

export function clearSessionTmuxBindingUpdate(): BridgeSessionRuntimeUpdate {
  return { runtime: { general: { tmuxSessionName: undefined } } };
}

export function setSessionCodexTmuxProviderUpdate(options: {
  tmuxSessionName: string;
  autoEnter?: boolean;
  threadId?: string;
}): BridgeSessionRuntimeUpdate {
  return {
    runtime: {
      codex: {
        ...(options.threadId ? { threadId: options.threadId } : {}),
      },
      general: {
        tmuxSessionName: options.tmuxSessionName,
      },
    },
  };
}

export function setSessionClaudeTmuxProviderUpdate(options: {
  tmuxSessionName: string;
  autoEnter?: boolean;
  sessionId?: string;
  cwd?: string;
}): BridgeSessionRuntimeUpdate {
  return {
    runtime: {
      activeRuntime: 'claude',
      claude: {
        provider: 'tmux',
        ...(options.sessionId ? { sessionId: options.sessionId } : {}),
        ...(options.cwd ? { cwd: options.cwd } : {}),
      },
      general: {
        tmuxSessionName: options.tmuxSessionName,
        ...(typeof options.autoEnter === 'boolean' ? { autoEnter: options.autoEnter } : {}),
      },
    },
  };
}

export function mergeSessionRuntimeUpdates(...updates: BridgeSessionRuntimeUpdate[]): BridgeSessionRuntimeUpdate {
  return updates.reduce<BridgeSessionRuntimeUpdate>((acc, update) => ({
    ...acc,
    ...update,
    runtime: update.runtime
      ? {
        ...acc.runtime,
        ...update.runtime,
        codex: update.runtime.codex
          ? { ...acc.runtime?.codex, ...update.runtime.codex }
          : acc.runtime?.codex,
        claude: update.runtime.claude
          ? { ...acc.runtime?.claude, ...update.runtime.claude }
          : acc.runtime?.claude,
        kimi: update.runtime.kimi
          ? { ...acc.runtime?.kimi, ...update.runtime.kimi }
          : acc.runtime?.kimi,
        cursor: update.runtime.cursor
          ? { ...acc.runtime?.cursor, ...update.runtime.cursor }
          : acc.runtime?.cursor,
        zcode: update.runtime.zcode
          ? { ...acc.runtime?.zcode, ...update.runtime.zcode }
          : acc.runtime?.zcode,
        doubao: update.runtime.doubao
          ? { ...acc.runtime?.doubao, ...update.runtime.doubao }
          : acc.runtime?.doubao,
        agy: update.runtime.agy
          ? { ...acc.runtime?.agy, ...update.runtime.agy }
          : acc.runtime?.agy,
        acp: update.runtime.acp
          ? { ...acc.runtime?.acp, ...update.runtime.acp }
          : acc.runtime?.acp,
        general: update.runtime.general
          ? { ...acc.runtime?.general, ...update.runtime.general }
          : acc.runtime?.general,
      }
      : acc.runtime,
  }), {});
}
