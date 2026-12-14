import os from 'node:os';
import type { LLMProvider, StreamChatParams } from '../contracts.js';
import type { PendingPermissions } from '../permission-gateway.js';
import { AcpClient, type AcpClientOptions, type AcpConnection } from './client.js';
import { GenericAcpPlugin } from './generic-plugin.js';
import type { AcpApprovalPolicy } from './host-protocol.js';
import { peekSharedAcpHostClient, tryConnectExistingAcpHost, type AcpHostClient } from './host-client.js';
import { getRegisteredAcpAgent, type AcpRegisteredAgent } from './registry.js';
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

function getOrCreateProvider(
  agent: AcpRegisteredAgent,
  pendingPerms?: PendingPermissions,
  options: GenericAcpProviderOptions = {},
): AcpUnifiedProvider {
  // If test options specify overrides (hostClient, clientFactory, useHost), build a dedicated instance.
  if (options.hostClient || options.clientFactory || options.useHost !== undefined || options.executable || options.env) {
    return new AcpUnifiedProvider(new GenericAcpPlugin(agent), pendingPerms, options);
  }
  const cacheKey = `${agent.id}::${agent.updatedAt}`;
  let existing = providersByAgent.get(cacheKey);
  if (!existing) {
    for (const k of providersByAgent.keys()) {
      if (k.startsWith(`${agent.id}::`)) providersByAgent.delete(k);
    }
    existing = new AcpUnifiedProvider(new GenericAcpPlugin(agent), pendingPerms, options);
    providersByAgent.set(cacheKey, existing);
  }
  return existing;
}

export class GenericAcpProvider implements LLMProvider {
  private readonly instanceProviders = new Map<string, AcpUnifiedProvider>();

  constructor(
    private readonly pendingPerms?: PendingPermissions,
    private readonly options: GenericAcpProviderOptions = {},
  ) {}

  private resolveDelegate(agent: AcpRegisteredAgent): AcpUnifiedProvider {
    if (
      this.options.hostClient
      || this.options.clientFactory
      || this.options.useHost !== undefined
      || this.options.executable
      || this.options.env
    ) {
      const cacheKey = `${agent.id}::${agent.updatedAt}`;
      let existing = this.instanceProviders.get(cacheKey);
      if (!existing) {
        for (const k of this.instanceProviders.keys()) {
          if (k.startsWith(`${agent.id}::`)) this.instanceProviders.delete(k);
        }
        existing = new AcpUnifiedProvider(new GenericAcpPlugin(agent), this.pendingPerms, this.options);
        this.instanceProviders.set(cacheKey, existing);
      }
      return existing;
    }
    return getOrCreateProvider(agent, this.pendingPerms, this.options);
  }

  streamChat(params: StreamChatParams): ReadableStream<string> {
    const agentId = params.acpAgentId?.trim();
    if (!agentId) {
      return new ReadableStream<string>({
        start(controller) {
          controller.enqueue(`event: error\ndata: ${JSON.stringify('缺少动态 ACP 框架 ID（acpAgentId）。')}\n\n`);
          controller.enqueue(`event: done\ndata: ${JSON.stringify('')}\n\n`);
          controller.close();
        },
      });
    }
    const agent = getRegisteredAcpAgent(agentId, { home: this.options.home });
    if (!agent) {
      return new ReadableStream<string>({
        start(controller) {
          controller.enqueue(`event: error\ndata: ${JSON.stringify(`未找到已注册的 ACP 框架 "${agentId}"。`)}\n\n`);
          controller.enqueue(`event: done\ndata: ${JSON.stringify('')}\n\n`);
          controller.close();
        },
      });
    }
    if (!agent.enabled) {
      return new ReadableStream<string>({
        start(controller) {
          controller.enqueue(`event: error\ndata: ${JSON.stringify(`ACP 框架 "${agent.name || agent.id}" 已禁用。`)}\n\n`);
          controller.enqueue(`event: done\ndata: ${JSON.stringify('')}\n\n`);
          controller.close();
        },
      });
    }
    const delegate = this.resolveDelegate(agent);
    return delegate.streamChat(params);
  }

  async closeAllSessions(): Promise<void> {
    await Promise.all([...this.instanceProviders.values()].map((p) => p.detachHostSessions()));
    this.instanceProviders.clear();
  }
}

export async function syncGenericAcpApprovalPolicy(
  agentId: string,
  sessionId: string,
  policy: AcpApprovalPolicy,
  options: { home?: string; hostClient?: AcpHostClient } = {},
): Promise<'active' | 'idle'> {
  const agent = getRegisteredAcpAgent(agentId, { home: options.home });
  if (!agent) return 'idle';
  return getOrCreateProvider(agent, undefined, options.hostClient ? { hostClient: options.hostClient } : {}).syncApprovalPolicy(sessionId, policy);
}

export async function interruptGenericAcpSession(
  agentId: string,
  sessionId: string,
  options: { home?: string; hostClient?: AcpHostClient } = {},
): Promise<boolean> {
  const agent = getRegisteredAcpAgent(agentId, { home: options.home });
  if (agent) {
    return getOrCreateProvider(agent, undefined, { hostClient: options.hostClient }).interruptSession(sessionId);
  }
  const host = options.hostClient
    || peekSharedAcpHostClient()
    || (process.env.CODELARK_ACP_HOST_DISABLE !== '1' ? await tryConnectExistingAcpHost() : null);
  if (!host) return false;
  const res = await host.cancelTurn({ sessionKey: `acp:${agentId}:${sessionId}` }).catch(() => ({ cancelled: false }));
  return res.cancelled;
}

export async function closeGenericAcpSession(
  agentId: string,
  sessionId: string,
  options: { home?: string; hostClient?: AcpHostClient } = {},
): Promise<void> {
  const agent = getRegisteredAcpAgent(agentId, { home: options.home });
  if (agent) {
    await getOrCreateProvider(agent, undefined, { hostClient: options.hostClient }).closeSession(sessionId);
    return;
  }
  const host = options.hostClient
    || peekSharedAcpHostClient()
    || (process.env.CODELARK_ACP_HOST_DISABLE !== '1' ? await tryConnectExistingAcpHost() : null);
  if (host) {
    await host.closeSession(`acp:${agentId}:${sessionId}`).catch(() => {});
  }
}

export async function detachAllGenericAcpHostSessions(): Promise<void> {
  await Promise.all([...providersByAgent.values()].map((p) => p.detachHostSessions()));
}

export const detachGenericAcpHostSessions = detachAllGenericAcpHostSessions;

export async function closeAllGenericAcpSessions(): Promise<void> {
  await Promise.all([...providersByAgent.values()].map((p) => p.closeAllSessions()));
}

export function getGenericAcpSessionActivity(
  agentId: string,
  sessionId: string,
  options: { home?: string } = {},
): 'idle' | 'active' | 'unknown' {
  const agent = getRegisteredAcpAgent(agentId, { home: options.home });
  if (!agent) return 'idle';
  return getOrCreateProvider(agent).getSessionActivity(sessionId);
}

export async function steerGenericAcpSession(
  agentId: string,
  sessionId: string,
  text: string,
  messageId: string,
  options: { home?: string } = {},
): Promise<boolean> {
  const agent = getRegisteredAcpAgent(agentId, { home: options.home });
  if (!agent || agent.steerStrategy !== 'concurrent_prompt') return false;
  return getOrCreateProvider(agent).steer(sessionId, text, messageId);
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
  if (!agent) return [];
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
      clientInfo: { name: 'codelark', version: '0.6.0' },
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
