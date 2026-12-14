export type OperatorRuntime = 'codex' | 'claude' | 'kimi' | 'cursor' | 'zcode' | 'doubao' | 'agy' | 'acp';

export interface RuntimeStatusProjection {
  tone: 'running' | 'queued' | 'attention' | 'idle' | 'available' | 'missing';
  state: string;
  sessions: Array<Record<string, unknown>>;
  bindings: Array<Record<string, unknown>>;
  latest: string;
  config: { provider: string; model: string };
  backendSummary?: string;
  defaultBackendLabel?: string;
}

export const projectRuntimeStatusBrowserSource = String.raw`function projectRuntimeStatus(
  runtime,
  allSessions = [],
  allBindings = [],
  globalConfig = {},
  runtimeStatus = null
) {
  const sessions = allSessions.filter((session) => session.runtime === runtime);
  const bindings = allBindings.filter((binding) => binding.currentRuntime === runtime);
  const uniqueSessionCount = (items) => new Set(
    items.map((binding) => binding.currentSessionId).filter(Boolean),
  ).size;
  const backendFor = (binding) => {
    if (runtime !== 'codex') return undefined;
    const live = runtimeStatus && runtimeStatus.sessions && runtimeStatus.sessions[binding.currentSessionId];
    const threadId = binding.currentRuntimeThreadId || binding.currentThreadId || (binding.codexBackend && binding.codexBackend.threadId);
    return live && (!threadId || !live.threadId || threadId === live.threadId) ? live : binding.codexBackend;
  };
  const running = uniqueSessionCount(bindings.filter((binding) => {
    const backend = backendFor(binding);
    return backend && backend.backend === 'app-server'
      ? backend.connection === 'ready' && backend.activity === 'active'
      : binding.runtimeStatus === 'running';
  }));
  const waiting = uniqueSessionCount(bindings.filter((binding) => {
    const backend = backendFor(binding);
    return backend && backend.backend === 'app-server' && backend.connection === 'ready' && backend.activity === 'waiting';
  }));
  const unconfirmed = uniqueSessionCount(bindings.filter((binding) => {
    const backend = backendFor(binding);
    return backend && backend.backend === 'app-server' && (backend.connection !== 'ready' || backend.activity === 'unknown');
  }));
  const queued = uniqueSessionCount(bindings.filter((binding) => binding.runtimeStatus === 'queued'));
  const stale = uniqueSessionCount(bindings.filter((binding) => binding.mirrorStatus === 'stale'));
  const latest = sessions
    .map((session) => session.lastEventAt)
    .filter(Boolean)
    .map(String)
    .sort((left, right) => right.localeCompare(left))[0] || '';

  let config;
  if (runtime === 'claude') {
    config = {
      provider: String(globalConfig.claudeProvider || 'auto'),
      model: String(globalConfig.claudeDefaultModel || '跟随 Claude Code'),
    };
  } else if (runtime === 'kimi') {
    config = {
      provider: String(globalConfig.kimiProvider || 'tmux'),
      model: String(globalConfig.kimiDefaultModel || '跟随 Kimi Code'),
    };
  } else if (runtime === 'cursor') {
    config = {
      provider: String(globalConfig.cursorProvider || 'acp'),
      model: String(globalConfig.cursorDefaultModel || '跟随 Cursor Agent'),
    };
  } else if (runtime === 'zcode') {
    config = {
      provider: String(globalConfig.zcodeProvider || 'tmux'),
      model: String(globalConfig.zcodeDefaultModel || '跟随 ZCode'),
    };
  } else if (runtime === 'doubao') {
    config = {
      provider: String(globalConfig.doubaoProvider || 'acp'),
      model: String(globalConfig.doubaoDefaultModel || '跟随 Doubao CLI'),
    };
  } else if (runtime === 'agy') {
    config = {
      provider: String(globalConfig.agyProvider || 'acp'),
      model: String(globalConfig.agyDefaultModel || '跟随 Antigravity CLI'),
    };
  } else if (runtime === 'acp') {
    const acpAgent = String(globalConfig.acpAgentId || '').trim();
    config = {
      provider: acpAgent ? 'acp/' + acpAgent : String(globalConfig.acpProvider || 'acp'),
      model: String(globalConfig.acpDefaultModel || '跟随 ACP 框架'),
    };
  } else {
    const inheritedProvider = globalConfig.defaultProviderInherited === true;
    const effectiveProvider = String(
      globalConfig.defaultProvider || globalConfig.defaultProviderDefaultValue || 'tmux',
    );
    config = {
      provider: inheritedProvider ? effectiveProvider + '（跟随默认）' : effectiveProvider,
      model: String(globalConfig.defaultModel || globalConfig.codexDefaultModel || '跟随 Codex'),
    };
  }

  const common = { sessions, bindings, latest, config };
  if (runtime === 'codex') {
    const counts = ['app-server', 'legacy', 'unstarted'].map((kind) => uniqueSessionCount(bindings.filter((binding) => {
      const backend = backendFor(binding);
      return backend && backend.backend === kind;
    })));
    common.backendSummary = 'app-server ' + counts[0] + ' · 旧执行方式 ' + counts[1] + ' · 尚未启动 ' + counts[2];
    common.defaultBackendLabel = runtimeStatus && runtimeStatus.codexDefault === 'app-server-auto'
      ? '默认优先 app-server'
      : runtimeStatus && runtimeStatus.codexDefault === 'legacy' ? '默认使用旧执行方式' : '默认后端未确认';
  }
  if (running > 0) return { ...common, tone: 'running', state: '运行中 ' + running };
  if (waiting > 0) return { ...common, tone: 'attention', state: '等待确认或输入 ' + waiting };
  if (unconfirmed > 0) return { ...common, tone: 'attention', state: '连接或执行状态未确认 ' + unconfirmed };
  if (queued > 0) return { ...common, tone: 'queued', state: '排队中 ' + queued };
  if (stale > 0) return { ...common, tone: 'attention', state: '待恢复 ' + stale };
  if (bindings.length > 0) return { ...common, tone: 'idle', state: '空闲' };
  if (sessions.length > 0) return { ...common, tone: 'available', state: '可接管' };
  return { ...common, tone: 'missing', state: '未发现会话' };
}`;

type ProjectRuntimeStatus = (
  runtime: OperatorRuntime,
  allSessions?: Array<Record<string, unknown>>,
  allBindings?: Array<Record<string, unknown>>,
  globalConfig?: Record<string, unknown>,
  runtimeStatus?: Record<string, unknown> | null,
) => RuntimeStatusProjection;

export const projectRuntimeStatus = Function(
  `"use strict"; return (${projectRuntimeStatusBrowserSource});`,
)() as ProjectRuntimeStatus;
