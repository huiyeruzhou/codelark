import { AcpClient, type AcpClientOptions, type AcpConnection } from './client.js';
import { clearCursorParentSessionEnv } from '../cursor/environment.js';
import { hasAcpSessionCapability } from './host-protocol.js';
import { redactAcpDiagnostic, type AcpCapabilitiesSnapshot, type AcpProbeSnapshot } from './registry.js';

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function normalizeAcpCapabilities(initialized: Record<string, unknown>): AcpCapabilitiesSnapshot {
  const caps = asRecord(initialized.agentCapabilities);
  const pc = asRecord(caps.promptCapabilities);
  const pcSnake = asRecord(caps.prompt_capabilities);
  const mc = asRecord(caps.mcpCapabilities);
  const mcSnake = asRecord(caps.mcp_capabilities);
  const meta = asRecord(caps._meta);

  return {
    ...(typeof initialized.protocolVersion === 'number' ? { protocolVersion: initialized.protocolVersion } : {}),
    loadSession: hasAcpSessionCapability(caps, 'load'),
    sessionList: hasAcpSessionCapability(caps, 'list'),
    sessionFork: hasAcpSessionCapability(caps, 'fork'),
    sessionResume: hasAcpSessionCapability(caps, 'resume'),
    sessionClose: hasAcpSessionCapability(caps, 'close'),
    promptImage: pc.image === true || pcSnake.image === true,
    promptAudio: pc.audio === true || pcSnake.audio === true,
    embeddedContext: pc.embeddedContext === true || pcSnake.embedded_context === true,
    mcpHttp: mc.http === true || mcSnake.http === true,
    mcpSse: mc.sse === true || mcSnake.sse === true,
    supportsSteer: meta.codelarkSteer === true,
    supportsSetMode: true,
    supportsSetConfigOption: true,
  };
}

export interface ProbeAcpAgentInput {
  command: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string | undefined>;
  stdinPipe?: boolean;
  authenticateMethodId?: string;
  requestTimeoutMs?: number;
  deepProbe?: boolean;
  label?: string;
  clientFactory?: (options: AcpClientOptions) => Promise<AcpConnection>;
}

export function isAcpAuthRequiredError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  // The host also wraps local session errors (e.g. load unsupported) in -32000.
  if (asRecord(error).code === -32000 && !msg.startsWith('ACP Host (')) return true;
  return /\b(?:authentication required|unauthenticated|not logged in|please login|please sign in)\b|failed to open browser for login|login failed or timed out/iu.test(msg);
}

export async function probeAcpAgent(input: ProbeAcpAgentInput): Promise<AcpProbeSnapshot> {
  const startedAt = Date.now();
  const label = input.label || input.command;
  const cwd = input.cwd?.trim() || process.cwd();
  const mergedEnv: NodeJS.ProcessEnv = { ...process.env };
  if (input.env) {
    for (const [k, v] of Object.entries(input.env)) {
      if (v === undefined) delete mergedEnv[k];
      else mergedEnv[k] = v;
    }
  }
  if (input.authenticateMethodId === 'cursor_login') {
    clearCursorParentSessionEnv(mergedEnv, input.env);
    if (mergedEnv.NO_OPEN_BROWSER === undefined) {
      mergedEnv.NO_OPEN_BROWSER = '1';
    }
  }
  const clientOptions: AcpClientOptions = {
    executable: input.command,
    args: input.args || [],
    cwd,
    env: mergedEnv,
    requestTimeoutMs: input.requestTimeoutMs ?? 15_000,
    label,
    stdinPipe: input.stdinPipe,
  };

  let client: AcpConnection | undefined;
  try {
    client = await (input.clientFactory ? input.clientFactory(clientOptions) : AcpClient.start(clientOptions));
    const initialized = await client.request<Record<string, unknown>>('initialize', {
      protocolVersion: 1,
      clientInfo: { name: 'codelark', version: '0.7.0' },
    });
    const capabilities = normalizeAcpCapabilities(initialized);
    const rawInfo = asRecord(initialized.agentInfo);
    const agentInfo = {
      ...(typeof rawInfo.name === 'string' ? { name: rawInfo.name } : {}),
      ...(typeof rawInfo.version === 'string' ? { version: rawInfo.version } : {}),
      ...(typeof rawInfo.title === 'string' ? { title: rawInfo.title } : {}),
    };
    const authMethods = Array.isArray(initialized.authMethods)
      ? initialized.authMethods
          .map(asRecord)
          .filter((item) => typeof item.id === 'string')
          .map((item) => ({
            id: String(item.id),
            ...(typeof item.name === 'string' ? { name: item.name } : {}),
            ...(typeof item.description === 'string' ? { description: item.description } : {}),
          }))
      : [];

    let configOptions: Array<Record<string, unknown>> = [];
    let modes: Record<string, unknown> | undefined;
    let authRequired = false;
    let deepWarning: string | undefined;

    if (input.deepProbe !== false) {
      if (input.authenticateMethodId) {
        try {
          await client.request('authenticate', { methodId: input.authenticateMethodId });
        } catch (authError) {
          if (isAcpAuthRequiredError(authError)) authRequired = true;
          deepWarning = redactAcpDiagnostic(authError instanceof Error ? authError.message : String(authError), input.env);
        }
      }
      if (!authRequired) {
        try {
          const created = await client.request<Record<string, unknown>>('session/new', {
            cwd,
            mcpServers: [],
          }, input.requestTimeoutMs ?? 15_000);
          if (Array.isArray(created.configOptions)) {
            configOptions = created.configOptions.filter((item): item is Record<string, unknown> =>
              Boolean(item && typeof item === 'object' && !Array.isArray(item)));
          }
          if (created.modes && typeof created.modes === 'object' && !Array.isArray(created.modes)) {
            modes = asRecord(created.modes);
          }
          const createdId = typeof created.sessionId === 'string' ? created.sessionId.trim() : '';
          if (createdId && capabilities.sessionClose) {
            await client.request('session/close', { sessionId: createdId }, 5_000).catch(() => {});
          }
        } catch (sessionError) {
          if (isAcpAuthRequiredError(sessionError)) {
            authRequired = true;
            deepWarning = 'ACP initialize 成功，但会话能力探测需要完成身份认证。';
          } else {
            deepWarning = redactAcpDiagnostic(sessionError instanceof Error ? sessionError.message : String(sessionError), input.env);
          }
        }
      }
    }

    return {
      probedAt: new Date().toISOString(),
      ok: true,
      durationMs: Date.now() - startedAt,
      ...(authRequired ? { authRequired: true } : {}),
      ...(deepWarning ? { error: deepWarning } : {}),
      ...(Object.keys(agentInfo).length > 0 ? { agentInfo } : {}),
      capabilities,
      authMethods,
      configOptions,
      ...(modes ? { modes } : {}),
    };
  } catch (error) {
    return {
      probedAt: new Date().toISOString(),
      ok: false,
      durationMs: Date.now() - startedAt,
      ...(isAcpAuthRequiredError(error) ? { authRequired: true } : {}),
      error: redactAcpDiagnostic(error instanceof Error ? error.message : String(error), input.env),
      authMethods: [],
      configOptions: [],
    };
  } finally {
    if (client) {
      await Promise.resolve(client.close()).catch(() => {});
    }
  }
}

export function formatAcpProbeSummary(agentId: string, snapshot: AcpProbeSnapshot): string[] {
  const lines: string[] = [];
  const info = snapshot.agentInfo
    ? [snapshot.agentInfo.title || snapshot.agentInfo.name, snapshot.agentInfo.version].filter(Boolean).join(' v')
    : agentId;
  lines.push(`探测结果（${agentId} / ${info}）：${snapshot.ok ? '成功' : '失败'}（${snapshot.durationMs}ms）`);
  if (snapshot.capabilities) {
    const caps = snapshot.capabilities;
    const enabled = [
      caps.loadSession ? 'loadSession' : null,
      caps.sessionList ? 'session/list' : null,
      caps.sessionFork ? 'fork' : null,
      caps.promptImage ? 'image' : null,
      caps.promptAudio ? 'audio' : null,
      caps.embeddedContext ? 'embeddedContext' : null,
      caps.mcpHttp ? 'mcpHttp' : null,
      caps.supportsSteer ? 'steer' : null,
    ].filter(Boolean);
    lines.push(`能力矩阵：${enabled.length ? enabled.join(', ') : '基础 ACP prompt（保底模式）'}`);
  }
  if (snapshot.authMethods.length > 0) {
    lines.push(`认证方式：${snapshot.authMethods.map((m) => `${m.id}${m.name ? `(${m.name})` : ''}`).join(' / ')}`);
  }
  if (snapshot.configOptions.length > 0) {
    const optNames = snapshot.configOptions.map((o) => String(o.id || o.name || o.category || '')).filter(Boolean);
    if (optNames.length) lines.push(`会话选项：${optNames.join(', ')}`);
  }
  if (snapshot.authRequired) {
    lines.push('认证状态：尚未登录，需先在终端完成认证或在环境变量中配置凭据。');
  } else if (snapshot.error) {
    lines.push(`提示：${snapshot.error}`);
  }
  return lines;
}
