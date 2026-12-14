import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { AcpClient, type AcpClientOptions, type AcpConnection } from '../acp/client.js';
import { resolveAgyExecutable } from './executable.js';

export interface AgySessionSummary {
  sessionId: string;
  cwd: string;
  title: string;
  firstSeenAt: string;
  lastEventAt: string;
  source: 'agy';
  originator: 'Antigravity CLI';
  activeEstimate: boolean;
}

const SESSION_LIST_TTL_MS = 15_000;
let cachedSessions: { expiresAt: number; key: string; sessions: AgySessionSummary[] } | null = null;
let inflightList: Promise<AgySessionSummary[]> | null = null;

export function clearAgySessionListCacheForTests(): void {
  cachedSessions = null;
  inflightList = null;
}

export function seedAgySessionListCacheForTests(sessions: AgySessionSummary[], ttlMs = SESSION_LIST_TTL_MS): void {
  cachedSessions = {
    key: `${resolveAgyExecutable()}|`,
    sessions: [...sessions].sort((a, b) => b.lastEventAt.localeCompare(a.lastEventAt)),
    expiresAt: Date.now() + ttlMs,
  };
}

export function getCachedAgySessions(limit?: number): AgySessionSummary[] {
  const list = cachedSessions?.sessions || [];
  if (typeof limit === 'number' && Number.isFinite(limit) && limit > 0) {
    return list.slice(0, Math.floor(limit));
  }
  return [...list];
}

export function findCachedAgySessionById(sessionId: string, cwd?: string): AgySessionSummary | null {
  const normalized = sessionId.trim();
  if (!normalized) return null;
  const list = cachedSessions?.sessions || [];
  return list.find((item) => item.sessionId === normalized && (!cwd || item.cwd === cwd))
    || list.find((item) => item.sessionId === normalized)
    || null;
}

export function parseAgyAcpSessionList(result: unknown): AgySessionSummary[] {
  const raw = result && typeof result === 'object' && Array.isArray((result as { sessions?: unknown[] }).sessions)
    ? (result as { sessions: Array<Record<string, unknown>> }).sessions
    : [];
  const items: AgySessionSummary[] = [];
  for (const entry of raw) {
    const sessionId = typeof entry?.sessionId === 'string' ? entry.sessionId.trim() : '';
    if (!sessionId) continue;
    const cwd = typeof entry.cwd === 'string' && entry.cwd.trim() ? entry.cwd.trim() : os.homedir();
    const updatedAt = typeof entry.updatedAt === 'string' && entry.updatedAt.trim()
      ? entry.updatedAt.trim()
      : new Date().toISOString();
    const title = typeof entry.title === 'string' && entry.title.trim()
      ? entry.title.trim()
      : `Antigravity ${sessionId.slice(0, 8)}`;
    items.push({
      sessionId,
      cwd,
      title,
      firstSeenAt: updatedAt,
      lastEventAt: updatedAt,
      source: 'agy',
      originator: 'Antigravity CLI',
      activeEstimate: false,
    });
  }
  return items.sort((a, b) => b.lastEventAt.localeCompare(a.lastEventAt));
}

export async function listAgySessions(options: {
  executable?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  forceRefresh?: boolean;
  clientFactory?: (opts: AcpClientOptions) => Promise<AcpConnection>;
} = {}): Promise<AgySessionSummary[]> {
  const executable = options.executable || resolveAgyExecutable(options.env);
  const key = `${executable}|${options.cwd || ''}`;
  if (!options.forceRefresh && cachedSessions && cachedSessions.key === key && cachedSessions.expiresAt > Date.now()) {
    return cachedSessions.sessions;
  }
  if (inflightList && !options.forceRefresh) return inflightList;

  const task = (async () => {
    let client: AcpConnection | undefined;
    try {
      const timeoutMs = options.timeoutMs ?? 20_000;
      const launchCwd = options.cwd || os.homedir();
      const opts: AcpClientOptions = {
        executable,
        args: ['acp'],
        cwd: launchCwd,
        env: options.env,
        requestTimeoutMs: timeoutMs,
        label: 'Antigravity ACP',
      };
      client = await (options.clientFactory ? options.clientFactory(opts) : AcpClient.start(opts));
      await client.request('initialize', {
        protocolVersion: 1,
        clientInfo: { name: 'codelark', version: '0.6.0' },
      }, timeoutMs);
      const listResult = await client.request('session/list', {
        ...(options.cwd ? { cwd: options.cwd } : {}),
      }, timeoutMs);
      const allSessions = parseAgyAcpSessionList(listResult);
      const sessions = options.cwd
        ? allSessions.filter((item) => !item.cwd || item.cwd === options.cwd)
        : allSessions;
      cachedSessions = { key, sessions, expiresAt: Date.now() + SESSION_LIST_TTL_MS };
      return sessions;
    } catch {
      return cachedSessions?.key === key ? cachedSessions.sessions : [];
    } finally {
      if (client) await Promise.resolve(client.close()).catch(() => {});
    }
  })();

  inflightList = task;
  try {
    return await task;
  } finally {
    if (inflightList === task) inflightList = null;
  }
}

export async function findAgySessionById(
  sessionId: string,
  options: { executable?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<AgySessionSummary | null> {
  const normalized = sessionId.trim();
  if (!normalized) return null;
  const sessions = await listAgySessions(options);
  return sessions.find((item) => item.sessionId === normalized) || null;
}

export function archiveAgySession(
  sessionId: string,
  options: { executable?: string; env?: NodeJS.ProcessEnv } = {},
): boolean {
  const normalized = sessionId.trim();
  if (!normalized) return false;
  try {
    const env = options.env || process.env;
    const executable = options.executable || resolveAgyExecutable(env);
    execFileSync(executable, ['conversations', 'clean', '--yes', normalized], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 20_000,
      env,
    });
    if (cachedSessions) {
      cachedSessions = {
        ...cachedSessions,
        sessions: cachedSessions.sessions.filter((item) => item.sessionId !== normalized),
      };
    }
    return true;
  } catch {
    return false;
  }
}
