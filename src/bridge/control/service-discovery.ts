import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { CODELARK_HOME } from '../../configuration/paths.js';
import type { ManualInputTargetSelector, OutboundPlatformMessage } from '../../domain/index.js';
import type { ConditionMonitorTask } from '../automation/condition-monitors.js';
import type { BridgeRuntimeStatus } from '../session/display/codex-backend-status.js';
import type {
  AgentInputRequest,
  AgentMessageSource,
  ConditionMonitorControlHandlers,
  CreateConditionMonitorRequest,
  DiscoveredBridgeSession,
  ManualInputRequest,
  PlatformMessageRequest,
  PlatformMessageResult,
  UrgentMessageRequest,
  UrgentMessageResult,
} from './contracts.js';
import { UrgentRateLimitError, type UrgentRateLimitSnapshot } from './urgent-rate-limiter.js';

export interface BridgeServiceDescriptor {
  version: 1;
  codelarkHome: string;
  pid: number;
  runId: string;
  endpoint: string;
  token: string;
  startedAt: string;
}

export interface BridgeControlService {
  descriptor: BridgeServiceDescriptor;
  discoveryDirectory: string;
  close(): Promise<void>;
}

export interface BridgeControlHandlers {
  listSessions(query?: string): DiscoveredBridgeSession[];
  runtimeStatus?(): BridgeRuntimeStatus;
  receiveInput(request: ManualInputRequest): Promise<boolean | void> | boolean | void;
  sendAgentInput?(request: AgentInputRequest): Promise<void> | void;
  sendPlatformMessage?(request: PlatformMessageRequest): Promise<PlatformMessageResult | void> | PlatformMessageResult | void;
  urgentMessage?(request: UrgentMessageRequest): Promise<UrgentMessageResult> | UrgentMessageResult;
  urgentStatus?(): UrgentRateLimitSnapshot;
  conditionMonitors?: ConditionMonitorControlHandlers;
}

function userKey(): string {
  let identity = `${os.homedir()}\0${os.userInfo().username}`;
  try { identity += `\0${os.userInfo().uid}`; } catch { /* Windows may not expose uid. */ }
  return crypto.createHash('sha256').update(identity).digest('hex').slice(0, 16);
}

function canonicalHome(codelarkHome: string): string {
  const resolved = path.resolve(codelarkHome);
  return process.platform === 'win32' ? resolved.toLocaleLowerCase() : resolved;
}

export function getLegacyTmpBridgeDiscoveryDirectory(tempDirectory = os.tmpdir()): string {
  return path.join(tempDirectory, `codelark-bridge-discovery-${userKey()}`, 'v1');
}

export function getBridgeDiscoveryDirectory(tempDirectory?: string): string {
  if (tempDirectory !== undefined) {
    return path.join(tempDirectory, `codelark-bridge-discovery-${userKey()}`, 'v1');
  }
  const envDir = process.env.CODELARK_BRIDGE_DISCOVERY_DIR?.trim();
  if (envDir) return path.resolve(envDir);
  return path.join(os.homedir(), '.codelark-bridge-discovery', 'v1');
}

function descriptorPath(codelarkHome: string, directory: string): string {
  const key = crypto.createHash('sha256').update(canonicalHome(codelarkHome)).digest('hex');
  return path.join(directory, `${key}.json`);
}

function writeDescriptor(filePath: string, descriptor: BridgeServiceDescriptor): void {
  const directory = path.dirname(filePath);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') fs.chmodSync(directory, 0o700);
  const temporary = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(descriptor), { encoding: 'utf8', mode: 0o600 });
  try {
    fs.renameSync(temporary, filePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (!fs.existsSync(filePath) || !['EEXIST', 'EPERM', 'EACCES'].includes(code || '')) {
      fs.rmSync(temporary, { force: true });
      throw error;
    }
    const backup = `${filePath}.${process.pid}.${crypto.randomUUID()}.backup`;
    try {
      fs.renameSync(filePath, backup);
      fs.renameSync(temporary, filePath);
      fs.rmSync(backup, { force: true });
    } catch (replacementError) {
      if (!fs.existsSync(filePath) && fs.existsSync(backup)) fs.renameSync(backup, filePath);
      fs.rmSync(temporary, { force: true });
      throw replacementError;
    }
  }
}

function readJsonBody(request: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > 1_000_000) {
        reject(new Error('request body is too large'));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch { reject(new Error('request body is not valid JSON')); }
    });
    request.on('error', reject);
  });
}

function respond(response: http.ServerResponse, status: number, payload: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(payload));
}

function hasValidOptionalTopicFields(request: {
  replyToMessageId?: unknown;
  threadKey?: unknown;
  threadTitle?: unknown;
}): boolean {
  const replyTo = request.replyToMessageId;
  const threadKey = request.threadKey;
  const threadTitle = request.threadTitle;
  const validReplyTo = replyTo === undefined || (
    typeof replyTo === 'string'
    && Boolean(replyTo.trim())
    && !replyTo.trim().startsWith('manual:')
  );
  const validThreadKey = threadKey === undefined || (
    typeof threadKey === 'string'
    && Boolean(threadKey.trim())
    && threadKey.trim().length <= 200
  );
  const validThreadTitle = threadTitle === undefined || (
    typeof threadTitle === 'string'
    && Boolean(threadTitle.trim())
    && threadTitle.trim().length <= 200
  );
  if (!validReplyTo || !validThreadKey || !validThreadTitle) return false;
  if (typeof replyTo === 'string' && (typeof threadKey === 'string' || typeof threadTitle === 'string')) {
    return false;
  }
  return true;
}

function isManualInputRequest(value: unknown): value is ManualInputRequest {
  if (!value || typeof value !== 'object') return false;
  const request = value as Partial<ManualInputRequest>;
  const source = request.source as Partial<AgentMessageSource> | undefined;
  return typeof request.targetInternalChatId === 'string'
    && Boolean(request.targetInternalChatId.trim())
    && typeof request.text === 'string'
    && Boolean(request.text.trim())
    && Boolean(source)
    && ['codelarkHome', 'internalChatId', 'platformChatId', 'bridgeSessionId', 'chatName', 'botName']
      .every((key) => typeof source?.[key as keyof AgentMessageSource] === 'string')
    && (request.idempotencyKey === undefined || typeof request.idempotencyKey === 'string')
    && hasValidOptionalTopicFields(request);
}

function isAgentInputRequest(value: unknown): value is AgentInputRequest {
  if (!value || typeof value !== 'object') return false;
  const request = value as Partial<AgentInputRequest>;
  return typeof request.sourceInternalChatId === 'string'
    && Boolean(request.sourceInternalChatId.trim())
    && typeof request.text === 'string'
    && Boolean(request.text.trim())
    && (typeof request.target === 'string'
      ? Boolean(request.target.trim())
      : Boolean(request.target && typeof request.target === 'object'))
    && (request.idempotencyKey === undefined || typeof request.idempotencyKey === 'string')
    && hasValidOptionalTopicFields(request);
}

function isPlatformMessageRequest(value: unknown): value is PlatformMessageRequest {
  if (!value || typeof value !== 'object') return false;
  const request = value as Partial<PlatformMessageRequest>;
  const message = request.platformMessage as Partial<OutboundPlatformMessage> | undefined;
  return typeof request.targetInternalChatId === 'string'
    && Boolean(request.targetInternalChatId.trim())
    && typeof message?.msgType === 'string'
    && Boolean(message.msgType.trim())
    && message.content !== undefined
    && (request.replyToMessageId === undefined || typeof request.replyToMessageId === 'string')
    && (request.idempotencyKey === undefined || typeof request.idempotencyKey === 'string');
}

function isUrgentMessageRequest(value: unknown): value is UrgentMessageRequest {
  if (!value || typeof value !== 'object') return false;
  const request = value as Partial<UrgentMessageRequest>;
  if (typeof request.targetInternalChatId !== 'string' || !request.targetInternalChatId.trim()) {
    return false;
  }
  if (request.messageId !== undefined && typeof request.messageId !== 'string') return false;
  if (request.text !== undefined && typeof request.text !== 'string') return false;
  if (request.replyToMessageId !== undefined && typeof request.replyToMessageId !== 'string') return false;
  if (request.idempotencyKey !== undefined && typeof request.idempotencyKey !== 'string') return false;
  if (request.userIds !== undefined && (!Array.isArray(request.userIds) || request.userIds.some((id) => typeof id !== 'string'))) {
    return false;
  }
  return true;
}

function isCreateConditionMonitorRequest(value: unknown): value is CreateConditionMonitorRequest {
  if (!value || typeof value !== 'object') return false;
  const request = value as Partial<CreateConditionMonitorRequest>;
  return typeof request.ownerInternalChatId === 'string'
    && Boolean(request.ownerInternalChatId.trim())
    && typeof request.ownerBridgeSessionId === 'string'
    && Boolean(request.ownerBridgeSessionId.trim())
    && typeof request.scriptPath === 'string'
    && (path.isAbsolute(request.scriptPath) || path.win32.isAbsolute(request.scriptPath))
    && typeof request.pythonExecutable === 'string'
    && Boolean(request.pythonExecutable.trim())
    && Number.isInteger(request.intervalSeconds)
    && Number(request.intervalSeconds) > 0
    && Number.isInteger(request.timeoutSeconds)
    && Number(request.timeoutSeconds) > 0;
}

export async function startBridgeControlService(options: {
  codelarkHome: string;
  runId: string;
  handlers: BridgeControlHandlers;
  discoveryDirectory?: string;
  descriptorMaintenanceIntervalMs?: number;
}): Promise<BridgeControlService> {
  const token = crypto.randomBytes(32).toString('base64url');
  const server = http.createServer(async (request, response) => {
    if (request.headers.authorization !== `Bearer ${token}`) {
      respond(response, 401, { ok: false, error: 'unauthorized' });
      return;
    }
    try {
      const url = new URL(request.url || '/', 'http://127.0.0.1');
      if (request.method === 'GET' && url.pathname === '/v1/health') {
        respond(response, 200, { ok: true, runId: options.runId });
        return;
      }
      if (request.method === 'GET' && url.pathname === '/v1/sessions') {
        respond(response, 200, { ok: true, sessions: options.handlers.listSessions(url.searchParams.get('query') || undefined) });
        return;
      }
      if (request.method === 'GET' && url.pathname === '/v1/runtime-status') {
        if (!options.handlers.runtimeStatus) {
          respond(response, 404, { ok: false, error: 'runtime status is unavailable' });
          return;
        }
        respond(response, 200, { ok: true, runtimeStatus: options.handlers.runtimeStatus() });
        return;
      }
      if (request.method === 'POST' && url.pathname === '/v1/input') {
        const body = await readJsonBody(request);
        if (!isManualInputRequest(body)) {
          respond(response, 400, { ok: false, error: 'invalid manual input request' });
          return;
        }
        const accepted = await options.handlers.receiveInput(body);
        respond(response, 202, { ok: true, accepted: accepted !== false });
        return;
      }
      if (request.method === 'POST' && url.pathname === '/v1/agent-input') {
        if (!options.handlers.sendAgentInput) {
          respond(response, 404, { ok: false, error: 'agent input is unavailable' });
          return;
        }
        const body = await readJsonBody(request);
        if (!isAgentInputRequest(body)) {
          respond(response, 400, { ok: false, error: 'invalid agent input request' });
          return;
        }
        await options.handlers.sendAgentInput(body);
        respond(response, 202, { ok: true, accepted: true });
        return;
      }
      if (request.method === 'POST' && url.pathname === '/v1/platform-message') {
        if (!options.handlers.sendPlatformMessage) {
          respond(response, 404, { ok: false, error: 'platform message delivery is unavailable' });
          return;
        }
        const body = await readJsonBody(request);
        if (!isPlatformMessageRequest(body)) {
          respond(response, 400, { ok: false, error: 'invalid platform message request' });
          return;
        }
        const delivered = await options.handlers.sendPlatformMessage(body);
        const messageId = delivered && typeof delivered === 'object' ? delivered.messageId : undefined;
        respond(response, 200, { ok: true, sent: true, ...(messageId ? { messageId } : {}) });
        return;
      }
      if (request.method === 'POST' && url.pathname === '/v1/urgent') {
        if (!options.handlers.urgentMessage) {
          respond(response, 404, { ok: false, error: 'urgent message delivery is unavailable' });
          return;
        }
        const body = await readJsonBody(request);
        if (!isUrgentMessageRequest(body)) {
          respond(response, 400, { ok: false, error: 'invalid urgent message request' });
          return;
        }
        try {
          const result = await options.handlers.urgentMessage(body);
          respond(response, 200, { ok: true, ...result });
        } catch (error) {
          if (error instanceof UrgentRateLimitError) {
            respond(response, 429, {
              ok: false,
              error: error.message,
              code: error.code,
              reason: error.reason,
              retryAfterMs: error.retryAfterMs,
              retryAfterSeconds: error.retryAfterSeconds,
              minuteUsed: error.minuteUsed,
              minuteLimit: error.minuteLimit,
              hourUsed: error.hourUsed,
              hourLimit: error.hourLimit,
            });
            return;
          }
          throw error;
        }
        return;
      }
      if (request.method === 'GET' && url.pathname === '/v1/urgent/status') {
        if (!options.handlers.urgentStatus) {
          respond(response, 404, { ok: false, error: 'urgent status is unavailable' });
          return;
        }
        respond(response, 200, { ok: true, rateLimit: options.handlers.urgentStatus() });
        return;
      }
      if (request.method === 'POST' && url.pathname === '/v1/condition-monitors') {
        if (!options.handlers.conditionMonitors) {
          respond(response, 404, { ok: false, error: 'condition monitors are unavailable' });
          return;
        }
        const body = await readJsonBody(request);
        if (!isCreateConditionMonitorRequest(body)) {
          respond(response, 400, { ok: false, error: 'invalid condition monitor request' });
          return;
        }
        const task = options.handlers.conditionMonitors.create(body);
        respond(response, 201, { ok: true, task });
        return;
      }
      if (request.method === 'GET' && url.pathname === '/v1/condition-monitors') {
        if (!options.handlers.conditionMonitors) {
          respond(response, 404, { ok: false, error: 'condition monitors are unavailable' });
          return;
        }
        const owner = url.searchParams.get('owner') || undefined;
        respond(response, 200, { ok: true, tasks: options.handlers.conditionMonitors.list(owner) });
        return;
      }
      const cancelMatch = url.pathname.match(/^\/v1\/condition-monitors\/([^/]+)\/cancel$/u);
      if (request.method === 'POST' && cancelMatch) {
        if (!options.handlers.conditionMonitors) {
          respond(response, 404, { ok: false, error: 'condition monitors are unavailable' });
          return;
        }
        const taskId = decodeURIComponent(cancelMatch[1]);
        const task = options.handlers.conditionMonitors.cancel(taskId);
        if (!task) {
          respond(response, 404, { ok: false, error: `condition monitor not found: ${taskId}` });
          return;
        }
        respond(response, 200, { ok: true, task });
        return;
      }
      respond(response, 404, { ok: false, error: 'not found' });
    } catch (error) {
      respond(response, 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('bridge control service did not bind a TCP port');
  const descriptor: BridgeServiceDescriptor = {
    version: 1,
    codelarkHome: canonicalHome(options.codelarkHome),
    pid: process.pid,
    runId: options.runId,
    endpoint: `http://127.0.0.1:${address.port}`,
    token,
    startedAt: new Date().toISOString(),
  };
  const discoveryDirectory = options.discoveryDirectory || getBridgeDiscoveryDirectory();
  const filePath = descriptorPath(descriptor.codelarkHome, discoveryDirectory);
  writeDescriptor(filePath, descriptor);

  // Periodically ensure our descriptor still exists on disk (e.g. if an external
  // cleanup job removed it while the daemon stayed alive).
  let closed = false;
  const maintenanceMs = options.descriptorMaintenanceIntervalMs ?? 5 * 60_000;
  const maintenanceTimer = maintenanceMs > 0
    ? setInterval(() => {
      if (closed) return;
      try {
        if (!fs.existsSync(filePath)) {
          writeDescriptor(filePath, descriptor);
          return;
        }
        const current = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<BridgeServiceDescriptor>;
        if (current.runId === descriptor.runId) return;
        // Another live instance replaced our file; leave it untouched.
      } catch {
        try { writeDescriptor(filePath, descriptor); } catch { /* ignore transient fs errors */ }
      }
    }, maintenanceMs)
    : undefined;
  maintenanceTimer?.unref();

  return {
    descriptor,
    discoveryDirectory,
    close: async () => {
      closed = true;
      if (maintenanceTimer) clearInterval(maintenanceTimer);
      await new Promise<void>((resolve) => server.close(() => resolve()));
      try {
        const current = JSON.parse(fs.readFileSync(filePath, 'utf8')) as BridgeServiceDescriptor;
        if (current.runId === descriptor.runId) fs.rmSync(filePath, { force: true });
      } catch { /* already removed or replaced */ }
    },
  };
}

function readDescriptorsFromDirectory(directory: string): BridgeServiceDescriptor[] {
  let names: string[];
  try { names = fs.readdirSync(directory).filter((name) => name.endsWith('.json')); }
  catch { return []; }
  return names.flatMap((name) => {
    try {
      const descriptor = JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8')) as BridgeServiceDescriptor;
      return descriptor.version === 1 && descriptor.endpoint.startsWith('http://127.0.0.1:') ? [descriptor] : [];
    } catch { return []; }
  });
}

export function readBridgeServiceDescriptors(directory?: string): BridgeServiceDescriptor[] {
  if (directory !== undefined) {
    return readDescriptorsFromDirectory(directory);
  }
  const primaryDir = getBridgeDiscoveryDirectory();
  const legacyDir = getLegacyTmpBridgeDiscoveryDirectory();
  const dirs = primaryDir === legacyDir ? [primaryDir] : [primaryDir, legacyDir];
  const byHome = new Map<string, BridgeServiceDescriptor>();
  for (const dir of dirs) {
    for (const descriptor of readDescriptorsFromDirectory(dir)) {
      const key = canonicalHome(descriptor.codelarkHome);
      if (!byHome.has(key)) byHome.set(key, descriptor);
    }
  }
  return Array.from(byHome.values());
}

async function requestDescriptor<T>(
  descriptor: BridgeServiceDescriptor,
  route: string,
  init?: RequestInit,
  timeoutMs = 3_000,
): Promise<T> {
  const response = await fetch(`${descriptor.endpoint}${route}`, {
    ...init,
    headers: { ...init?.headers, authorization: `Bearer ${descriptor.token}` },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const payload = await response.json() as T & {
    error?: string;
    code?: string;
    reason?: string;
    retryAfterMs?: number;
    retryAfterSeconds?: number;
  };
  if (!response.ok) {
    const err = new Error(payload.error || `bridge control request failed (${response.status})`);
    if (payload.code) (err as Error & { code?: string }).code = payload.code;
    if (payload.reason) (err as Error & { reason?: string }).reason = payload.reason;
    if (typeof payload.retryAfterMs === 'number') (err as Error & { retryAfterMs?: number }).retryAfterMs = payload.retryAfterMs;
    if (typeof payload.retryAfterSeconds === 'number') {
      (err as Error & { retryAfterSeconds?: number }).retryAfterSeconds = payload.retryAfterSeconds;
    }
    throw err;
  }
  return payload;
}

/** One authenticated read for this Home, without discovery probes or descriptor cleanup. */
export async function readBridgeRuntimeStatus(options: {
  codelarkHome: string;
  discoveryDirectory?: string;
  timeoutMs?: number;
}): Promise<BridgeRuntimeStatus | undefined> {
  const requestedHome = canonicalHome(options.codelarkHome);
  const descriptor = readBridgeServiceDescriptors(options.discoveryDirectory)
    .find((candidate) => canonicalHome(candidate.codelarkHome) === requestedHome);
  if (!descriptor) return undefined;
  try {
    const payload = await requestDescriptor<{ ok: boolean; runtimeStatus?: BridgeRuntimeStatus }>(
      descriptor, '/v1/runtime-status', undefined, options.timeoutMs ?? 1_500,
    );
    const status = payload.runtimeStatus;
    if (!payload.ok || !status || !['app-server-auto', 'legacy'].includes(status.codexDefault)
      || !status.sessions || typeof status.sessions !== 'object' || Array.isArray(status.sessions)) return undefined;
    return status;
  } catch {
    // Older Bridge versions and disconnected instances have no current observation.
    return undefined;
  }
}

export async function discoverBridgeSessions(options: {
  query?: string;
  codelarkHome?: string;
  chatId?: string;
  chatName?: string;
  botName?: string;
  runtime?: string;
  runtimeStatus?: string;
  discoveryDirectory?: string;
} = {}): Promise<DiscoveredBridgeSession[]> {
  return (await discoverBridgeSessionsDetailed(options)).sessions;
}

async function discoverBridgeSessionsDetailed(options: {
  query?: string;
  codelarkHome?: string;
  chatId?: string;
  chatName?: string;
  botName?: string;
  runtime?: string;
  runtimeStatus?: string;
  discoveryDirectory?: string;
} = {}): Promise<{
  sessions: DiscoveredBridgeSession[];
  failures: Array<{ codelarkHome: string; error: string }>;
}> {
  const requestedHome = options.codelarkHome ? canonicalHome(options.codelarkHome) : '';
  const descriptors = readBridgeServiceDescriptors(options.discoveryDirectory)
    .filter((descriptor) => !requestedHome || canonicalHome(descriptor.codelarkHome) === requestedHome);
  const results = await Promise.all(descriptors.map(async (descriptor) => {
    try {
      const query = options.query ? `?query=${encodeURIComponent(options.query)}` : '';
      const payload = await requestDescriptor<{ sessions: DiscoveredBridgeSession[] }>(descriptor, `/v1/sessions${query}`, undefined, 3_000);
      return { sessions: payload.sessions, failure: null };
    } catch (error) {
      // A caller can run in a PID and network namespace that cannot observe
      // the host Bridge. Neither an endpoint failure nor kill(pid, 0) ESRCH
      // proves that the owner is dead there. Keep the descriptor: a restart
      // for the same Home atomically replaces it, while callers already omit
      // unreachable instances from discovery results.
      return {
        sessions: [],
        failure: {
          codelarkHome: descriptor.codelarkHome,
          error: error instanceof Error ? error.message : String(error),
        },
      };
    }
  }));
  const exact = (actual: string | undefined, expected: string | undefined) => !expected
    || (actual || '').toLocaleLowerCase() === expected.toLocaleLowerCase();
  return {
    sessions: results.flatMap((result) => result.sessions).filter((session) => (
      (!options.chatId
        || exact(session.bridgeSessionId, options.chatId)
        || exact(session.internalChatId, options.chatId)
        || exact(session.platformChatId, options.chatId))
      && exact(session.chatName, options.chatName)
      && exact(session.agentName, options.botName)
      && exact(session.runtime, options.runtime)
      && exact(session.runtimeStatus, options.runtimeStatus)
    )),
    failures: results.flatMap((result) => result.failure ? [result.failure] : []),
  };
}

export async function deliverManualInput(options: {
  target: string | ManualInputTargetSelector;
  text: string;
  source: AgentMessageSource;
  idempotencyKey?: string;
  replyToMessageId?: string;
  threadKey?: string;
  threadTitle?: string;
  codelarkHome?: string;
  discoveryDirectory?: string;
}): Promise<DiscoveredBridgeSession & { accepted: boolean }> {
  const target = await resolveBridgeSessionTarget({
    target: options.target,
    codelarkHome: options.codelarkHome,
    discoveryDirectory: options.discoveryDirectory,
  });
  const descriptor = descriptorForSession(target, options.discoveryDirectory);
  const response = await requestDescriptor<{ accepted: boolean }>(descriptor, '/v1/input', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      targetInternalChatId: target.internalChatId,
      text: options.text,
      source: options.source,
      idempotencyKey: options.idempotencyKey,
      ...(options.replyToMessageId ? { replyToMessageId: options.replyToMessageId } : {}),
      ...(options.threadKey ? { threadKey: options.threadKey } : {}),
      ...(options.threadTitle ? { threadTitle: options.threadTitle } : {}),
    }),
  });
  return { ...target, accepted: response.accepted !== false };
}

export async function resolveBridgeSessionTarget(options: {
  target: string | ManualInputTargetSelector;
  codelarkHome?: string;
  discoveryDirectory?: string;
}): Promise<DiscoveredBridgeSession> {
  if (typeof options.target !== 'string'
    && !Object.values(options.target).some((value) => typeof value === 'string' && value.trim())) {
    throw new Error('目标筛选条件不能为空');
  }
  const legacyTarget = typeof options.target === 'string' ? options.target.trim() : '';
  const selector = typeof options.target === 'string'
    ? { query: legacyTarget, codelarkHome: options.codelarkHome }
    : {
        ...options.target,
        codelarkHome: options.target.codelarkHome || options.codelarkHome,
      };
  const discovery = await discoverBridgeSessionsDetailed({
    ...selector,
    discoveryDirectory: options.discoveryDirectory,
  });
  const candidates = discovery.sessions;
  const normalized = legacyTarget.toLocaleLowerCase();
  const legacyExact = legacyTarget
    ? candidates.filter((item) => [
        item.bridgeSessionId,
        item.internalChatId,
        item.platformChatId,
        item.chatName,
        item.agentName,
      ]
        .some((value) => value.toLocaleLowerCase() === normalized))
    : [];
  const matched = legacyExact.length > 0 ? legacyExact : candidates;
  const selectorLabel = typeof options.target === 'string'
    ? options.target
    : [
        options.target.chatId ? `目标=${options.target.chatId}` : '',
        options.target.chatName ? `群聊=${options.target.chatName}` : '',
        options.target.botName ? `Bot=${options.target.botName}` : '',
        selector.codelarkHome ? `Home=${selector.codelarkHome}` : '',
        options.target.runtime ? `Runtime=${options.target.runtime}` : '',
        options.target.runtimeStatus ? `状态=${options.target.runtimeStatus}` : '',
        options.target.query ? `关键词=${options.target.query}` : '',
      ].filter(Boolean).join('，');
  if (matched.length === 0 && discovery.failures.length > 0) {
    const detail = discovery.failures
      .map((failure) => `${failure.codelarkHome} (${failure.error})`)
      .join(', ');
    throw new Error(`目标 Bridge 暂时无法访问：${detail}`);
  }
  if (matched.length === 0) throw new Error(`没有找到目标：${selectorLabel}`);
  if (matched.length > 1) {
    const candidatesLabel = matched
      .map((item) => `${item.chatName} (${item.agentName}, target=${item.bridgeSessionId}, ${item.codelarkHome})`)
      .join('；');
    throw new Error(`目标群聊不唯一：${selectorLabel}。候选：${candidatesLabel}`);
  }
  return matched[0];
}

function descriptorForSession(
  target: DiscoveredBridgeSession,
  discoveryDirectory?: string,
): BridgeServiceDescriptor {
  const descriptor = readBridgeServiceDescriptors(discoveryDirectory)
    .find((item) => canonicalHome(item.codelarkHome) === canonicalHome(target.codelarkHome));
  if (!descriptor) throw new Error(`目标 Bridge 已离线：${target.codelarkHome}`);
  return descriptor;
}

function descriptorForHome(
  codelarkHome = CODELARK_HOME,
  discoveryDirectory?: string,
): BridgeServiceDescriptor {
  const requestedHome = canonicalHome(codelarkHome);
  const descriptor = readBridgeServiceDescriptors(discoveryDirectory)
    .find((item) => canonicalHome(item.codelarkHome) === requestedHome);
  if (!descriptor) throw new Error(`目标 Bridge 已离线：${codelarkHome}`);
  return descriptor;
}

export async function deliverAgentInputFromSession(options: {
  source: string | ManualInputTargetSelector;
  sourceHome?: string;
  target: string | ManualInputTargetSelector;
  targetHome?: string;
  text: string;
  idempotencyKey?: string;
  replyToMessageId?: string;
  threadKey?: string;
  threadTitle?: string;
  discoveryDirectory?: string;
}): Promise<DiscoveredBridgeSession> {
  const source = await resolveBridgeSessionTarget({
    target: options.source,
    codelarkHome: options.sourceHome,
    discoveryDirectory: options.discoveryDirectory,
  });
  const target = await resolveBridgeSessionTarget({
    target: options.target,
    codelarkHome: options.targetHome,
    discoveryDirectory: options.discoveryDirectory,
  });
  const descriptor = descriptorForSession(source, options.discoveryDirectory);
  await requestDescriptor(descriptor, '/v1/agent-input', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      sourceInternalChatId: source.internalChatId,
      target: target.bridgeSessionId,
      codelarkHome: target.codelarkHome,
      text: options.text,
      idempotencyKey: options.idempotencyKey,
      ...(options.replyToMessageId ? { replyToMessageId: options.replyToMessageId } : {}),
      ...(options.threadKey ? { threadKey: options.threadKey } : {}),
      ...(options.threadTitle ? { threadTitle: options.threadTitle } : {}),
    }),
  });
  return target;
}

export async function deliverPlatformMessageToSession(options: {
  target: string | ManualInputTargetSelector;
  codelarkHome?: string;
  platformMessage: OutboundPlatformMessage;
  idempotencyKey?: string;
  discoveryDirectory?: string;
  callerTmuxSession?: string;
  separateMessage?: boolean;
  replyToMessageId?: string;
}): Promise<DiscoveredBridgeSession & { messageId?: string }> {
  const target = await resolveBridgeSessionTarget(options);
  if (!options.separateMessage && ['text', 'post'].includes(options.platformMessage.msgType)
    && options.callerTmuxSession === `clk-cursor-${target.bridgeSessionId}`) {
    throw new Error('当前群的普通回答已由 CodeLark 自动同步到对话卡片，请直接回复正文，不要调用 send message 补发。仅当用户明确要求独立消息时才使用 --separate-message；读取群历史失败不代表卡片发送失败。');
  }
  const descriptor = descriptorForSession(target, options.discoveryDirectory);
  const payload = await requestDescriptor<{ ok: boolean; sent: boolean; messageId?: string }>(descriptor, '/v1/platform-message', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      targetInternalChatId: target.internalChatId,
      platformMessage: options.platformMessage,
      replyToMessageId: options.replyToMessageId,
      idempotencyKey: options.idempotencyKey,
    }),
  }, 15_000);
  return payload.messageId ? { ...target, messageId: payload.messageId } : target;
}

export async function deliverUrgentMessageToSession(options: {
  target: string | ManualInputTargetSelector;
  codelarkHome?: string;
  messageId?: string;
  userIds?: string[];
  text?: string;
  replyToMessageId?: string;
  idempotencyKey?: string;
  discoveryDirectory?: string;
}): Promise<{ target: DiscoveredBridgeSession; result: UrgentMessageResult }> {
  const target = await resolveBridgeSessionTarget({
    target: options.target,
    codelarkHome: options.codelarkHome,
    discoveryDirectory: options.discoveryDirectory,
  });
  const descriptor = descriptorForSession(target, options.discoveryDirectory);
  const payload = await requestDescriptor<{ ok: boolean } & UrgentMessageResult>(descriptor, '/v1/urgent', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      targetInternalChatId: target.internalChatId,
      ...(options.messageId ? { messageId: options.messageId } : {}),
      ...(options.userIds?.length ? { userIds: options.userIds } : {}),
      ...(options.text ? { text: options.text } : {}),
      ...(options.replyToMessageId ? { replyToMessageId: options.replyToMessageId } : {}),
      ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
    }),
  }, 15_000);
  return {
    target,
    result: {
      messageId: payload.messageId,
      userIds: payload.userIds,
      sentMessage: payload.sentMessage,
      rateLimit: payload.rateLimit,
    },
  };
}

export async function readBridgeUrgentStatus(options: {
  codelarkHome?: string;
  discoveryDirectory?: string;
} = {}): Promise<UrgentRateLimitSnapshot> {
  const descriptor = descriptorForHome(options.codelarkHome, options.discoveryDirectory);
  const payload = await requestDescriptor<{ ok: boolean; rateLimit: UrgentRateLimitSnapshot }>(
    descriptor,
    '/v1/urgent/status',
  );
  return payload.rateLimit;
}

export async function createRemoteConditionMonitor(options: {
  owner: string | ManualInputTargetSelector;
  ownerHome?: string;
  label?: string;
  scriptPath: string;
  pythonExecutable: string;
  intervalSeconds: number;
  timeoutSeconds: number;
  discoveryDirectory?: string;
}): Promise<ConditionMonitorTask> {
  const owner = await resolveBridgeSessionTarget({
    target: options.owner,
    codelarkHome: options.ownerHome,
    discoveryDirectory: options.discoveryDirectory,
  });
  const descriptor = descriptorForSession(owner, options.discoveryDirectory);
  const payload = await requestDescriptor<{ task: ConditionMonitorTask }>(descriptor, '/v1/condition-monitors', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      ownerInternalChatId: owner.internalChatId,
      ownerBridgeSessionId: owner.bridgeSessionId,
      label: options.label,
      scriptPath: options.scriptPath,
      pythonExecutable: options.pythonExecutable,
      intervalSeconds: options.intervalSeconds,
      timeoutSeconds: options.timeoutSeconds,
    }),
  });
  return payload.task;
}

export async function listRemoteConditionMonitors(options: {
  owner?: string | ManualInputTargetSelector;
  ownerHome?: string;
  discoveryDirectory?: string;
}): Promise<ConditionMonitorTask[]> {
  const owner = options.owner === undefined ? null : await resolveBridgeSessionTarget({
    target: options.owner,
    codelarkHome: options.ownerHome,
    discoveryDirectory: options.discoveryDirectory,
  });
  const descriptor = owner
    ? descriptorForSession(owner, options.discoveryDirectory)
    : descriptorForHome(options.ownerHome, options.discoveryDirectory);
  const payload = await requestDescriptor<{ tasks: ConditionMonitorTask[] }>(
    descriptor,
    owner
      ? `/v1/condition-monitors?owner=${encodeURIComponent(owner.internalChatId)}`
      : '/v1/condition-monitors',
  );
  return payload.tasks;
}

export async function cancelRemoteConditionMonitor(options: {
  codelarkHome?: string;
  taskId: string;
  discoveryDirectory?: string;
}): Promise<ConditionMonitorTask> {
  const descriptor = descriptorForHome(options.codelarkHome, options.discoveryDirectory);
  const payload = await requestDescriptor<{ task: ConditionMonitorTask }>(
    descriptor,
    `/v1/condition-monitors/${encodeURIComponent(options.taskId)}/cancel`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    },
  );
  return payload.task;
}
