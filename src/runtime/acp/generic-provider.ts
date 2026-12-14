import os from 'node:os';
import type { LLMProvider, StreamChatParams } from '../contracts.js';
import type { PendingPermissions } from '../permission-gateway.js';
import { sseEvent } from '../sse.js';
import { AcpClient, type AcpClientOptions, type AcpConnection } from './client.js';
import { GenericAcpPlugin } from './generic-plugin.js';
import type { AcpApprovalPolicy } from './host-protocol.js';
import { peekSharedAcpHostClient, tryConnectExistingAcpHost, type AcpHostClient } from './host-client.js';
import { acpAgentsRegistryPath, getRegisteredAcpAgent, normalizeAcpAgentId } from './registry.js';
import { AcpUnifiedProvider, type AcpUnifiedProviderOptions } from './unified-provider.js';

export interface GenericAcpProviderOptions extends AcpUnifiedProviderOptions {
  home?: string;
}

export interface GenericAcpSessionSummary {
  sessionId: string;
  cwd: string;
  title: string;
  firstSeenAt: string;
  lastEventAt: string;
  agentId: string;
  agentName: string;
}

const providersByAgent = new Map<string, AcpUnifiedProvider>();
const cachedGenericSessions = new Map<string, { expiresAt: number; sessions: GenericAcpSessionSummary[] }>();

function providerKey(agentId: string, home?: string): string {
  return `${acpAgentsRegistryPath(home)}:${normalizeAcpAgentId(agentId)}`;
}

// Control commands must not create a shared provider without a permission gateway.
// Keep existing sessions interruptible even after the registry entry was removed.
function controlProvider(agentId: string, options: GenericAcpProviderOptions): AcpUnifiedProvider | undefined {
  const cached = !options.hostClient && providersByAgent.get(providerKey(agentId, options.home));
  if (cached) return cached;
  const agent = getRegisteredAcpAgent(agentId, { home: options.home });
  return agent && new AcpUnifiedProvider(new GenericAcpPlugin(agent), undefined, options);
}

export class GenericAcpProvider implements LLMProvider {
  private readonly instanceProviders = new Map<string, AcpUnifiedProvider>();

  constructor(
    private readonly pendingPerms?: PendingPermissions,
    private readonly options: GenericAcpProviderOptions = {},
  ) {}

  streamChat(params: StreamChatParams): ReadableStream<string> {
    try {
      const agentId = params.acpAgentId?.trim();
      if (!agentId) throw new Error('缺少动态 ACP 框架 ID（acpAgentId）。');
      const plugin = GenericAcpPlugin.fromRegistry(agentId, this.options.home);
      const key = providerKey(agentId, this.options.home);
      const shared = Object.keys(this.options).every(key => key === 'home');
      const previous = (shared ? providersByAgent : this.instanceProviders).get(key);
      const delegate = new AcpUnifiedProvider(plugin, this.pendingPerms, this.options, previous?.direct);
      this.instanceProviders.set(key, delegate);
      if (shared) providersByAgent.set(key, delegate);
      return delegate.streamChat(params);
    } catch (error) {
      return new ReadableStream<string>({
        start(controller) {
          controller.enqueue(sseEvent('error', error instanceof Error ? error.message : String(error)));
          controller.enqueue(sseEvent('result', { outcome: 'failed' }));
          controller.enqueue(sseEvent('done', ''));
          controller.close();
        },
      });
    }
  }

  async closeAllSessions(): Promise<void> {
    await Promise.all([...this.instanceProviders].map(async ([key, provider]) => {
      await provider.closeAllSessions();
      if (providersByAgent.get(key) === provider) providersByAgent.delete(key);
    }));
    this.instanceProviders.clear();
  }
}

export async function syncGenericAcpApprovalPolicy(
  agentId: string,
  sessionId: string,
  policy: AcpApprovalPolicy,
  options: { home?: string; hostClient?: AcpHostClient } = {},
): Promise<'active' | 'idle'> {
  return controlProvider(agentId, options)?.syncApprovalPolicy(sessionId, policy) ?? 'idle';
}

export async function interruptGenericAcpSession(
  agentId: string,
  sessionId: string,
  options: { home?: string; hostClient?: AcpHostClient } = {},
): Promise<boolean> {
  const provider = controlProvider(agentId, options);
  if (provider) return provider.interruptSession(sessionId);
  const host = options.hostClient
    || peekSharedAcpHostClient()
    || (process.env.CODELARK_ACP_HOST_DISABLE !== '1' ? await tryConnectExistingAcpHost() : null);
  if (!host) return false;
  const res = await host.cancelTurn({ sessionKey: `acp:${agentId}:${sessionId}` });
  return res.cancelled;
}

export async function closeGenericAcpSession(
  agentId: string,
  sessionId: string,
  options: { home?: string; hostClient?: AcpHostClient } = {},
): Promise<void> {
  const provider = controlProvider(agentId, options);
  if (provider) return provider.closeSession(sessionId);
  const host = options.hostClient
    || peekSharedAcpHostClient()
    || (process.env.CODELARK_ACP_HOST_DISABLE !== '1' ? await tryConnectExistingAcpHost() : null);
  if (host) {
    await host.closeSession(`acp:${agentId}:${sessionId}`).catch(() => {});
  }
}

export async function detachAllGenericAcpHostSessions(): Promise<void> {
  await Promise.all([...providersByAgent.values()].map((p) => p.detachHostSessions()));
  providersByAgent.clear();
}

export const detachGenericAcpHostSessions = detachAllGenericAcpHostSessions;

export async function closeAllGenericAcpSessions(): Promise<void> {
  await Promise.all([...providersByAgent.values()].map((p) => p.closeAllSessions()));
  providersByAgent.clear();
}

export function getGenericAcpSessionActivity(
  agentId: string,
  sessionId: string,
  options: { home?: string } = {},
): 'idle' | 'active' | 'unknown' {
  return controlProvider(agentId, options)?.getSessionActivity(sessionId) ?? 'idle';
}

export async function steerGenericAcpSession(
  agentId: string,
  sessionId: string,
  text: string,
  messageId: string,
  options: { home?: string } = {},
): Promise<boolean> {
  const agent = getRegisteredAcpAgent(agentId, { home: options.home });
  if (!agent?.enabled || agent.steerStrategy !== 'concurrent_prompt') return false;
  return controlProvider(agentId, options)?.steer(sessionId, text, messageId) ?? false;
}

export async function listGenericAcpSessions(
  agentId: string,
  options: {
    home?: string;
    cwd?: string;
    forceRefresh?: boolean;
    timeoutMs?: number;
    clientFactory?: (opts: AcpClientOptions) => Promise<AcpConnection>;
  } = {},
): Promise<GenericAcpSessionSummary[]> {
  const agent = getRegisteredAcpAgent(agentId, { home: options.home });
  if (!agent?.enabled) return [];
  if (agent.probeSnapshot?.capabilities && !agent.probeSnapshot.capabilities.sessionList) {
    return [];
  }
  const cacheKey = `${agent.id}|${options.cwd || ''}|${agent.updatedAt}`;
  const existing = cachedGenericSessions.get(cacheKey);
  if (!options.forceRefresh && existing && existing.expiresAt > Date.now()) {
    return existing.sessions;
  }

  let client: AcpConnection | undefined;
  try {
    const timeoutMs = options.timeoutMs ?? 15_000;
    const launchCwd = options.cwd || agent.cwd || os.homedir();
    const mergedEnv: NodeJS.ProcessEnv = { ...process.env, ...agent.env };
    const clientOpts: AcpClientOptions = {
      executable: agent.command,
      args: agent.args || [],
      cwd: launchCwd,
      env: mergedEnv,
      requestTimeoutMs: timeoutMs,
      label: agent.name || agent.id,
      stdinPipe: agent.stdinPipe,
    };
    client = await (options.clientFactory ? options.clientFactory(clientOpts) : AcpClient.start(clientOpts));
    await client.request('initialize', {
      protocolVersion: 1,
      clientInfo: { name: 'codelark', version: '0.7.0' },
    }, timeoutMs);
    if (agent.authenticateMethodId) {
      await client.request('authenticate', { methodId: agent.authenticateMethodId }, timeoutMs).catch(() => {});
    }
    const listRes = await client.request<Record<string, unknown>>('session/list', {
      ...(options.cwd ? { cwd: options.cwd } : {}),
    }, timeoutMs);
    const raw = Array.isArray(listRes?.sessions) ? listRes.sessions : [];
    const items: GenericAcpSessionSummary[] = [];
    for (const row of raw) {
      if (!row || typeof row !== 'object') continue;
      const rec = row as Record<string, unknown>;
      const sessionId = typeof rec.sessionId === 'string' ? rec.sessionId.trim() : '';
      if (!sessionId) continue;
      const cwd = typeof rec.cwd === 'string' && rec.cwd.trim() ? rec.cwd.trim() : launchCwd;
      const updatedAt = typeof rec.updatedAt === 'string' && rec.updatedAt.trim()
        ? rec.updatedAt.trim()
        : new Date().toISOString();
      const title = typeof rec.title === 'string' && rec.title.trim()
        ? rec.title.trim()
        : `${agent.name || agent.id} ${sessionId.slice(0, 8)}`;
      items.push({
        sessionId,
        cwd,
        title,
        firstSeenAt: updatedAt,
        lastEventAt: updatedAt,
        agentId: agent.id,
        agentName: agent.name || agent.id,
      });
    }
    items.sort((a, b) => b.lastEventAt.localeCompare(a.lastEventAt));
    cachedGenericSessions.set(cacheKey, { sessions: items, expiresAt: Date.now() + 15_000 });
    return items;
  } catch {
    return existing?.sessions || [];
  } finally {
    if (client) await Promise.resolve(client.close()).catch(() => {});
  }
}

export function getCachedGenericAcpSessions(agentId: string, limit?: number): GenericAcpSessionSummary[] {
  for (const [k, entry] of cachedGenericSessions.entries()) {
    if (k.startsWith(`${agentId}|`)) {
      return typeof limit === 'number' && limit > 0 ? entry.sessions.slice(0, limit) : [...entry.sessions];
    }
  }
  return [];
}
