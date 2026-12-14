import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CODELARK_HOME } from '../../configuration/paths.js';
import { CodexAppServerClient, appServerCliUrl, isCodexActiveWriterError, isCodexServerDrainingError } from './app-server-client.js';
import { CodexAppServerLifecycle, type AppServerSubmission, type AppServerThreadOptions } from './app-server-lifecycle.js';
import {
  codexDesktopRemoteEndpoint,
  inspectCodexDesktopRemoteDrift,
  isCodexDesktopRemoteInstalled,
  prepareCodexDesktopRemote,
  validateLocalEndpoint,
  type CodexDesktopRemote,
} from './desktop-remote.js';
import { resolveCodexCliExecutable } from './cli-executable.js';
import { buildCodexTuiEnv } from './tmux-provider.js';
import {
  codexLocalAppServerEndpoint,
  inspectCodexLocalAppServerDrift,
  prepareCodexLocalAppServer,
  recoverDrainingCodexLocalAppServer,
  closeCodexLocalAppServers,
  getCodexLocalAppServerStatuses,
  describeCodexAppServerError,
  type CodexLocalAppServerStatus,
} from './app-server-local.js';

export interface CodexAppServerServiceStatus extends Omit<CodexLocalAppServerStatus, 'endpoint' | 'owner'> {
  id: string;
  endpoint?: string;
  owner: 'bridge' | 'launchd' | 'external' | 'unknown';
  connection: 'connecting' | 'ready' | 'disconnected' | 'unknown';
  logPath?: string;
  sessionIds: string[];
}
interface ServiceRequest {
  endpoint?: string;
  state: 'starting' | 'failed' | 'unsupported' | 'unknown';
  updatedAt: string;
  error?: string;
}
const serviceRequests = new Map<string, ServiceRequest>();
const backendOwners = new Map<string, { owner: 'launchd' | 'external'; logPath?: string }>();

export interface CodexAppServerSession {
  lifecycle: CodexAppServerLifecycle;
  threadId: string;
  endpoint: string;
  remote?: CodexDesktopRemote;
  direct: boolean;
  directTurnIds: Set<string>;
}
const sessions = new Map<string, CodexAppServerSession>();
const backends = new Map<string, CodexAppServerLifecycle>();
const localEndpoints = new Set<string>();
const preparing = new Map<string, Promise<CodexAppServerSession | undefined>>();
const sessionVersions = new Map<string, number>();
const preparingTargets = new Map<symbol, string>();
let generation = 0;
let lastBackendSyncAt = 0;
let syncInFlight: Promise<{ desktopRestarted: boolean; localRestarted: boolean }> | undefined;
const SYNC_COOLDOWN_MS = 30_000;
const root = path.join(CODELARK_HOME, 'codex-app-server');

export class CodexWriterMigrationError extends Error {
  constructor(
    readonly threadId: string,
    readonly desktopRestartRecommended: boolean,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'CodexWriterMigrationError';
  }
}

function describeWriterMigrationFailure(error: unknown, threadId: string, remote?: CodexDesktopRemote): Error {
  if (!isCodexActiveWriterError(error)) return error instanceof Error ? error : new Error(String(error));
  const desktopHint = remote?.managed
    ? '如果该会话仍在 Codex Desktop 中打开，请完全退出并重新打开 Desktop，让它接入共享 app-server 后再重试。'
    : '请先关闭仍持有该线程的 Codex Desktop、CLI 或其他 writer，再重试。';
  return new CodexWriterMigrationError(
    threadId,
    remote?.managed === true,
    `Codex thread ${threadId} 仍由另一个进程持有；app-server 迁移已停止，未发送输入，也未回退到 tmux。${desktopHint}`,
    { cause: error },
  );
}
function fileName(key: string): string { return path.join(root, `${createHash('sha256').update(key).digest('hex')}.json`); }
function read<T>(key: string): T | undefined {
  try { return JSON.parse(fs.readFileSync(fileName(key), 'utf8')) as T; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}
function save(key: string, value: unknown): void {
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const target = fileName(key);
  if (value === undefined) { fs.rmSync(target, { force: true }); return; }
  const temporary = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(temporary, target);
}
const canonical = (value: string) => { try { return fs.realpathSync(value); } catch { return path.resolve(value); } };

/** No input is sent during selection. A persisted backend is never silently replaced. */
export async function prepareCodexAppServerSession(options: AppServerThreadOptions & {
  sessionId: string;
  endpoint?: string;
  /** Background observers restore known threads; they must not allocate an empty thread. */
  createIfMissing?: boolean;
  /** Release a CodeLark-owned legacy writer only after the protocol backend is reachable. */
  beforeResumeLegacyThread?: () => Promise<void>;
}): Promise<CodexAppServerSession | undefined> {
  const cached = sessions.get(options.sessionId);
  if (cached && (!options.threadId || cached.threadId === options.threadId)) {
    if (options.endpoint && appServerCliUrl(options.endpoint) !== cached.endpoint) throw new Error('此线程已经绑定另一 app-server，未切换执行后端。');
    return cached;
  }
  const pending = preparing.get(options.sessionId);
  if (pending) {
    const prepared = await pending;
    if (prepared && ((options.threadId && options.threadId !== prepared.threadId)
      || (options.endpoint && appServerCliUrl(options.endpoint) !== prepared.endpoint))) throw new Error('此会话正在准备另一个线程，请完成切换后再发送。');
    return prepared;
  }
  const persisted = read<{ endpoint: string; threadId: string; local?: boolean }>(`session:${options.sessionId}`);
  // An empty observation is not a preparation: a real input in the same tick
  // must still be able to create its thread instead of sharing an empty result.
  if (options.createIfMissing === false && !options.threadId && !persisted?.threadId) return;
  const epoch = generation;
  const version = sessionVersions.get(options.sessionId) || 0;
  const token = Symbol();
  let request: ServiceRequest | undefined;
  const assertCurrent = () => { if (epoch !== generation || version !== (sessionVersions.get(options.sessionId) || 0)) throw new Error('Bridge 连接或会话绑定已结束，未重新绑定旧准备请求。'); };
  const operation = (async () => {
    if (cached) await releaseBinding(options.sessionId);
    assertCurrent();
    const pinned = persisted && (!options.threadId || persisted.threadId === options.threadId) ? persisted : undefined;
    if (pinned && options.endpoint && appServerCliUrl(options.endpoint) !== pinned.endpoint) throw new Error('此线程已经绑定另一 app-server，未切换执行后端。');
    let endpoint = options.endpoint || pinned?.endpoint || process.env.CODELARK_CODEX_APP_SERVER_URL;
    if (!endpoint && process.env.CODELARK_CODEX_APP_SERVER === '0') return;
    request = { endpoint, state: 'starting', updatedAt: new Date().toISOString() };
    serviceRequests.set(options.sessionId, request);
    let remote: CodexDesktopRemote | undefined;
    // /clear and /new inherit the endpoint before the new session has a registry
    // record. The instance's deterministic address retains its private ownership.
    let local = pinned?.local === true || (!!endpoint && appServerCliUrl(endpoint) === codexLocalAppServerEndpoint());
    if (!endpoint) {
      const env = buildCodexTuiEnv();
      const executable = resolveCodexCliExecutable({ env });
      if (process.platform === 'darwin') remote = await prepareCodexDesktopRemote({ env, executable });
      endpoint = remote?.endpoint;
      if (!endpoint) {
        request.endpoint = codexLocalAppServerEndpoint();
        endpoint = await prepareCodexLocalAppServer({ env, executable });
        local = !!endpoint;
      }
    } else if (!options.endpoint && process.env.CODELARK_CODEX_APP_SERVER !== '0'
      && process.platform === 'darwin'
      && appServerCliUrl(endpoint) === codexDesktopRemoteEndpoint()) {
      const env = buildCodexTuiEnv();
      if (env.CODELARK_CODEX_DESKTOP_REMOTE !== '0' && !backends.get(appServerCliUrl(endpoint))?.hasActiveTurns()) {
        const executable = resolveCodexCliExecutable({ env });
        remote = await prepareCodexDesktopRemote({ env, executable });
      }
    }
    assertCurrent();
    if (!endpoint) { request.state = 'unsupported'; request.updatedAt = new Date().toISOString(); return; }
    validateLocalEndpoint(endpoint);
    endpoint = appServerCliUrl(endpoint);
    if (local) localEndpoints.add(endpoint);
    request.endpoint = endpoint;
    if (remote?.managed) backendOwners.set(endpoint, {
      owner: 'launchd', logPath: path.join(os.homedir(), '.codelark', 'codex-desktop', 'app-server.log'),
    });
    else if (!backendOwners.has(endpoint)) backendOwners.set(endpoint, { owner: 'external' });
    if (local && endpoint !== codexLocalAppServerEndpoint()) throw new Error('私有后端的稳定地址发生变化，未替换已有线程后端。');
    let lifecycle = backends.get(endpoint);
    if (!lifecycle) {
      const backendKey = endpoint;
      const expectedHome = canonical(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'));
      let localDrainingPending = false;
      const triggerLocalDrainingRecovery = async () => {
        if (!local) return;
        const env = buildCodexTuiEnv();
        await recoverDrainingCodexLocalAppServer({ env, executable: resolveCodexCliExecutable({ env }) });
      };
      lifecycle = new CodexAppServerLifecycle(endpoint, {
        connect: async () => {
          // Restart only a previously selected private backend, at the same address.
          // External/Desktop listeners remain owned by their service manager.
          if (local) {
            const env = buildCodexTuiEnv();
            const executable = resolveCodexCliExecutable({ env });
            const shouldRecover = localDrainingPending;
            localDrainingPending = false;
            const prepared = shouldRecover
              ? await recoverDrainingCodexLocalAppServer({ env, executable })
              : await prepareCodexLocalAppServer({ env, executable });
            if (!prepared) {
              throw new Error('此线程已绑定私有 app-server，但当前 CLI 不支持 --listen；未回退旧执行路径。');
            }
          }
          const client = await CodexAppServerClient.connect(backendKey);
          try {
            if (!client.serverInfo.codexHome || canonical(client.serverInfo.codexHome) !== expectedHome) throw new Error('app-server 的 CODEX_HOME 与此 Bridge 不一致，未接管线程。');
            await client.request('thread/loaded/list');
            return client;
          } catch (error) { client.close(); throw error; }
        },
        onDraining: local ? () => {
          localDrainingPending = true;
          void triggerLocalDrainingRecovery().catch((recoveryError) => {
            console.warn('[codex-app-server] 私有后端 draining 自动恢复失败:', recoveryError);
          });
        } : undefined,
        loadSubmission: (threadId) => read<AppServerSubmission>(`submission:${backendKey}:${threadId}`),
        saveSubmission: (threadId, submission) => save(`submission:${backendKey}:${threadId}`, submission),
        loadActiveTurn: (threadId) => read<string>(`active:${backendKey}:${threadId}`),
        saveActiveTurn: (threadId, turnId) => save(`active:${backendKey}:${threadId}`, turnId),
        loadReplyTargets: (threadId) => read(`reply-targets:${backendKey}:${threadId}`),
        saveReplyTargets: (threadId, targets) => save(`reply-targets:${backendKey}:${threadId}`, targets),
        resumeConfig: { 'shell_environment_policy.set.CODELARK_HOME': CODELARK_HOME },
      });
      backends.set(endpoint, lifecycle);
    }
    const {
      sessionId: _, endpoint: __, createIfMissing: ___,
      beforeResumeLegacyThread: ____, ...threadOptions
    } = options;
    const targetThread = options.threadId || pinned?.threadId;
    if (targetThread) preparingTargets.set(token, `${endpoint}:${targetThread}`);
    // ensureThread connects and authenticates first, then transfers ownership
    // immediately before resume. Two concurrent writers are rejected by Codex
    // and must never trigger fallback.
    const ensureOptions = {
      ...threadOptions,
      threadId: options.threadId || pinned?.threadId,
      config: { ...threadOptions.config, 'shell_environment_policy.set.CODELARK_HOME': CODELARK_HOME },
    };
    const beforeResume = options.threadId && !pinned && options.beforeResumeLegacyThread
      ? async () => { await options.beforeResumeLegacyThread?.(); assertCurrent(); }
      : undefined;
    let threadId: string;
    try {
      try {
        threadId = await lifecycle.ensureThread(ensureOptions, beforeResume);
      } catch (error) {
        if (!local || !isCodexServerDrainingError(error)) throw error;
        const env = buildCodexTuiEnv();
        await recoverDrainingCodexLocalAppServer({ env, executable: resolveCodexCliExecutable({ env }) });
        assertCurrent();
        threadId = await lifecycle.ensureThread(ensureOptions, beforeResume);
      }
    } catch (error) {
      throw targetThread ? describeWriterMigrationFailure(error, targetThread, remote) : error;
    }
    try { assertCurrent(); }
    catch (error) {
      preparingTargets.delete(token);
      if (epoch === generation && ![...sessions.values()].some((s) => s.endpoint === endpoint && s.threadId === threadId)
        && ![...preparingTargets.values()].includes(`${endpoint}:${threadId}`)) await lifecycle.detach(threadId);
      throw error;
    }
    // Durable binding precedes any user input. It also protects a Bridge restart before store.updateSession.
    save(`session:${options.sessionId}`, { endpoint, threadId, ...(local ? { local: true } : {}) });
    const session = { lifecycle, threadId, endpoint, remote, direct: false, directTurnIds: new Set<string>() };
    sessions.set(options.sessionId, session);
    request.state = 'unknown'; request.updatedAt = new Date().toISOString();
    return session;
  })().catch((error) => {
    if (request && serviceRequests.get(options.sessionId) === request) {
      request.state = 'failed'; request.updatedAt = new Date().toISOString();
      const connected = request.endpoint && backends.get(request.endpoint)?.connectionSnapshot().connection === 'ready';
      request.error = describeCodexAppServerError(error, connected ? '会话准备' : 'app-server 准备');
    }
    throw error;
  }).finally(() => { preparingTargets.delete(token); if (preparing.get(options.sessionId) === operation) preparing.delete(options.sessionId); });
  preparing.set(options.sessionId, operation);
  return operation;
}

export function getCodexAppServerSession(sessionId: string): CodexAppServerSession | undefined { return sessions.get(sessionId); }

/** Only local addresses without authentication fields are exposed to status consumers. */
function safeEndpoint(endpoint: string): string | undefined {
  try {
    validateLocalEndpoint(endpoint);
    const normalized = appServerCliUrl(endpoint);
    if (normalized.startsWith('unix:///')) return normalized;
    const url = new URL(normalized);
    if (url.username || url.password || url.search || url.hash || !['', '/'].includes(url.pathname)) return;
    return normalized;
  } catch { return; }
}

/** Service observations include attempts that failed before a thread was created. No disk reads or I/O. */
export function getCodexAppServerServiceStatuses(
  currentSessions?: Array<{ sessionId: string; endpoint?: string }>,
): CodexAppServerServiceStatus[] {
  const result = new Map<string, CodexAppServerServiceStatus>();
  const keyOf = (endpoint?: string) => {
    try { return endpoint ? appServerCliUrl(endpoint) : 'default'; } catch { return endpoint!; }
  };
  const entry = (endpoint?: string) => {
    const key = keyOf(endpoint);
    let status = result.get(key);
    if (!status) {
      status = { id: createHash('sha256').update(key).digest('hex').slice(0, 24),
        ...(endpoint ? { endpoint: safeEndpoint(endpoint) } : {}),
        owner: 'unknown', state: 'unknown', connection: 'unknown', sessionIds: [] };
      result.set(key, status);
    }
    return status;
  };
  const visible = currentSessions && new Set(currentSessions.map((session) => session.sessionId));
  for (const [id, request] of serviceRequests) {
    const status = entry(request.endpoint);
    if (!status.updatedAt || request.updatedAt >= status.updatedAt) {
      Object.assign(status, { state: request.state, updatedAt: request.updatedAt, error: request.error });
    }
    const current = currentSessions?.find((session) => session.sessionId === id);
    if (!visible || (visible.has(id) && (!current?.endpoint || keyOf(current.endpoint) === keyOf(request.endpoint)))) status.sessionIds.push(id);
  }
  for (const local of getCodexLocalAppServerStatuses()) {
    const status = entry(local.endpoint);
    const error = local.error || status.error;
    Object.assign(status, local, { error });
  }
  for (const [endpoint, lifecycle] of backends) {
    const status = entry(endpoint);
    const connection = lifecycle.connectionSnapshot();
    status.connection = connection.connection;
    if (connection.updatedAt && (!status.updatedAt || connection.updatedAt > status.updatedAt)) status.updatedAt = connection.updatedAt;
    // A connected external service is available, but its process state/PID are unobserved.
    if (status.owner !== 'bridge') {
      Object.assign(status, backendOwners.get(endpoint));
      if (connection.connection === 'ready') status.state = 'unknown';
    }
  }
  const references = currentSessions ?? [...sessions].map(([sessionId, session]) => ({ sessionId, endpoint: session.endpoint }));
  for (const { sessionId, endpoint } of references) {
    if (endpoint) entry(endpoint).sessionIds.push(sessionId);
  }
  if (process.env.CODELARK_CODEX_APP_SERVER_URL) entry(process.env.CODELARK_CODEX_APP_SERVER_URL);
  if (!result.size) entry().state = 'not-started';
  return [...result.values()].map((status) => ({ ...status,
    endpoint: status.endpoint ? safeEndpoint(status.endpoint) : undefined,
    sessionIds: [...new Set(status.sessionIds)].sort(),
  }));
}
export function getCodexAppServerSessionByThread(threadId: string): CodexAppServerSession | undefined {
  return [...sessions.values()].find((session) => session.threadId === threadId);
}
export async function releaseCodexAppServerSession(sessionId: string): Promise<void> {
  sessionVersions.set(sessionId, (sessionVersions.get(sessionId) || 0) + 1);
  preparing.delete(sessionId);
  await releaseBinding(sessionId);
}
async function releaseBinding(sessionId: string): Promise<void> {
  serviceRequests.delete(sessionId);
  const session = sessions.get(sessionId);
  sessions.delete(sessionId);
  save(`session:${sessionId}`, undefined);
  if (session && ![...sessions.values()].some((s) => s.threadId === session.threadId && s.endpoint === session.endpoint)
    && ![...preparingTargets.values()].includes(`${session.endpoint}:${session.threadId}`)) await session.lifecycle.detach(session.threadId);
}
export interface CodexManagedBackendDrift {
  kind: 'desktop' | 'local';
  endpoint: string;
  stale: boolean;
  runningVersion?: string;
  installedVersion?: string;
  executableChanged: boolean;
}

export async function inspectCodexManagedBackendDrift(options: {
  env?: NodeJS.ProcessEnv;
  inspectDesktopRemote?: typeof inspectCodexDesktopRemoteDrift;
  inspectLocalAppServer?: typeof inspectCodexLocalAppServerDrift;
  resolveExecutable?: typeof resolveCodexCliExecutable;
  desktopInstalled?: () => boolean;
} = {}): Promise<CodexManagedBackendDrift | undefined> {
  const env = options.env || buildCodexTuiEnv();
  if (env.CODELARK_CODEX_APP_SERVER === '0') return undefined;
  let executable: string;
  try {
    executable = (options.resolveExecutable || resolveCodexCliExecutable)({ env });
  } catch {
    return undefined;
  }
  const desktopEndpoint = process.platform === 'darwin' ? codexDesktopRemoteEndpoint() : undefined;
  const desktopActive = Boolean(
    desktopEndpoint
    && env.CODELARK_CODEX_DESKTOP_REMOTE !== '0'
    && ((options.desktopInstalled || isCodexDesktopRemoteInstalled)()
      || backendOwners.get(desktopEndpoint)?.owner === 'launchd'),
  );
  const configuredOverride = env.CODELARK_CODEX_APP_SERVER_URL?.trim();
  const overrideBlocksDesktop = Boolean(
    configuredOverride && desktopEndpoint && appServerCliUrl(configuredOverride) !== desktopEndpoint,
  );
  if (desktopActive && desktopEndpoint && !overrideBlocksDesktop) {
    const drift = await (options.inspectDesktopRemote || inspectCodexDesktopRemoteDrift)({ env, executable }).catch(() => undefined);
    if (drift?.stale) {
      return { kind: 'desktop', ...drift };
    }
  }
  const localEndpoint = codexLocalAppServerEndpoint();
  const localKnown = localEndpoints.has(localEndpoint)
    || getCodexLocalAppServerStatuses().some((s) => s.endpoint === localEndpoint && s.owner === 'bridge' && s.state === 'running');
  if (localKnown) {
    const drift = await (options.inspectLocalAppServer || inspectCodexLocalAppServerDrift)({ env, executable }).catch(() => undefined);
    if (drift?.stale) {
      return { kind: 'local', ...drift };
    }
  }
  return undefined;
}

export async function syncCodexManagedBackends(options: {
  force?: boolean;
  restartEvenIfActive?: boolean;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  prepareDesktopRemote?: typeof prepareCodexDesktopRemote;
  prepareLocalAppServer?: typeof prepareCodexLocalAppServer;
  resolveExecutable?: typeof resolveCodexCliExecutable;
  desktopInstalled?: () => boolean;
} = {}): Promise<{ desktopRestarted: boolean; localRestarted: boolean }> {
  if (syncInFlight) return syncInFlight;
  const now = options.now?.() ?? Date.now();
  if (!options.force && lastBackendSyncAt > 0 && now - lastBackendSyncAt < SYNC_COOLDOWN_MS) {
    return { desktopRestarted: false, localRestarted: false };
  }
  const epoch = generation;
  const operation = (async () => {
    lastBackendSyncAt = now;
    const env = options.env || buildCodexTuiEnv();
    if (env.CODELARK_CODEX_APP_SERVER === '0') {
      return { desktopRestarted: false, localRestarted: false };
    }
    let executable: string;
    try {
      executable = (options.resolveExecutable || resolveCodexCliExecutable)({ env });
    } catch {
      return { desktopRestarted: false, localRestarted: false };
    }
    let desktopRestarted = false;
    let localRestarted = false;
    const restartEvenIfActive = options.restartEvenIfActive === true;

    const desktopEndpoint = process.platform === 'darwin' ? codexDesktopRemoteEndpoint() : undefined;
    const desktopActive = Boolean(
      desktopEndpoint
      && env.CODELARK_CODEX_DESKTOP_REMOTE !== '0'
      && ((options.desktopInstalled || isCodexDesktopRemoteInstalled)()
        || backendOwners.get(desktopEndpoint)?.owner === 'launchd'),
    );
    const configuredOverride = env.CODELARK_CODEX_APP_SERVER_URL?.trim();
    const overrideBlocksDesktop = Boolean(
      configuredOverride && desktopEndpoint && appServerCliUrl(configuredOverride) !== desktopEndpoint,
    );
    if (desktopActive && desktopEndpoint && !overrideBlocksDesktop
      && (restartEvenIfActive || !backends.get(desktopEndpoint)?.hasActiveTurns())) {
      const remote = await (options.prepareDesktopRemote || prepareCodexDesktopRemote)({
        env,
        executable,
        syncPolicy: 'restart-stale',
        restartEvenIfActive,
      });
      if (remote?.serverRestarted) {
        desktopRestarted = true;
        if (epoch === generation) {
          void backends.get(desktopEndpoint)?.connect().catch(() => {});
        }
      }
    }

    const localEndpoint = codexLocalAppServerEndpoint();
    const localKnown = localEndpoints.has(localEndpoint)
      || getCodexLocalAppServerStatuses().some((s) => s.endpoint === localEndpoint && s.owner === 'bridge' && s.state === 'running');
    if (localKnown && (restartEvenIfActive || !backends.get(localEndpoint)?.hasActiveTurns())) {
      const beforePid = getCodexLocalAppServerStatuses().find((s) => s.endpoint === localEndpoint)?.pid;
      await (options.prepareLocalAppServer || prepareCodexLocalAppServer)({
        env,
        executable,
        syncPolicy: 'restart-stale',
        restartEvenIfActive,
      });
      const afterPid = getCodexLocalAppServerStatuses().find((s) => s.endpoint === localEndpoint)?.pid;
      if (beforePid && afterPid && beforePid !== afterPid) {
        localRestarted = true;
        if (epoch === generation) {
          void backends.get(localEndpoint)?.connect().catch(() => {});
        }
      }
    }

    return { desktopRestarted, localRestarted };
  })().finally(() => {
    if (syncInFlight === operation) syncInFlight = undefined;
  });
  syncInFlight = operation;
  return operation;
}

export function restartCodexManagedBackends(options: {
  env?: NodeJS.ProcessEnv;
  prepareDesktopRemote?: typeof prepareCodexDesktopRemote;
  prepareLocalAppServer?: typeof prepareCodexLocalAppServer;
  resolveExecutable?: typeof resolveCodexCliExecutable;
  desktopInstalled?: () => boolean;
} = {}): Promise<{ desktopRestarted: boolean; localRestarted: boolean }> {
  return syncCodexManagedBackends({ ...options, force: true, restartEvenIfActive: true });
}

export function closeCodexAppServerSessions(): Promise<void> {
  generation += 1;
  lastBackendSyncAt = 0;
  syncInFlight = undefined;
  for (const lifecycle of backends.values()) lifecycle.close();
  sessions.clear(); backends.clear(); localEndpoints.clear(); preparing.clear(); preparingTargets.clear(); sessionVersions.clear();
  serviceRequests.clear(); backendOwners.clear();
  // Persistent bindings and uncertain submissions intentionally survive Bridge shutdown.
  return closeCodexLocalAppServers();
}
