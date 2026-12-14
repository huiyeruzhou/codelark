import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { CODELARK_HOME } from '../../configuration/paths.js';

export const ACP_AGENTS_REGISTRY_VERSION = 1 as const;

export const RESERVED_NON_DYNAMIC_RUNTIME_IDS = new Set([
  'codex',
  'claude',
  'kimi',
  'zcode',
  'acp',
]);

export const BUILTIN_ACP_RUNTIME_IDS = new Set([
  'cursor',
  'doubao',
  'agy',
]);

export const ACP_AGENT_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export const acpApprovalPolicySchema = z.enum(['prompt', 'auto_allow']);
export const acpSteerStrategySchema = z.enum(['queue', 'concurrent_prompt']);

export const acpCapabilitiesSnapshotSchema = z.object({
  protocolVersion: z.number().optional(),
  loadSession: z.boolean(),
  sessionList: z.boolean(),
  sessionFork: z.boolean(),
  sessionResume: z.boolean(),
  sessionClose: z.boolean(),
  promptImage: z.boolean(),
  promptAudio: z.boolean(),
  embeddedContext: z.boolean(),
  mcpHttp: z.boolean(),
  mcpSse: z.boolean(),
  supportsSteer: z.boolean(),
  supportsSetMode: z.boolean(),
  supportsSetConfigOption: z.boolean(),
});

export const acpProbeSnapshotSchema = z.object({
  probedAt: z.string(),
  ok: z.boolean(),
  durationMs: z.number().nonnegative(),
  authRequired: z.boolean().optional(),
  error: z.string().optional(),
  agentInfo: z.object({
    name: z.string().optional(),
    version: z.string().optional(),
    title: z.string().optional(),
  }).optional(),
  capabilities: acpCapabilitiesSnapshotSchema.optional(),
  authMethods: z.array(z.object({
    id: z.string(),
    name: z.string().optional(),
    description: z.string().optional(),
  })).default([]),
  configOptions: z.array(z.record(z.string(), z.unknown())).default([]),
  modes: z.record(z.string(), z.unknown()).optional(),
});

export const acpRegisteredAgentSchema = z.object({
  id: z.string().regex(ACP_AGENT_ID_PATTERN),
  name: z.string().min(1).max(80),
  description: z.string().max(400).optional(),
  enabled: z.boolean().default(true),
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  cwd: z.string().optional(),
  env: z.record(z.string(), z.string()).default({}),
  stdinPipe: z.boolean().optional(),
  requestTimeoutMs: z.number().int().positive().max(600_000).optional(),
  approvalPolicy: acpApprovalPolicySchema.default('prompt'),
  steerStrategy: acpSteerStrategySchema.default('queue'),
  authenticateMethodId: z.string().optional(),
  hostProfile: z.string().optional(),
  preset: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  probeSnapshot: acpProbeSnapshotSchema.optional(),
});

export const acpAgentsRegistryFileSchema = z.object({
  version: z.literal(ACP_AGENTS_REGISTRY_VERSION),
  agents: z.array(acpRegisteredAgentSchema),
});

export type AcpApprovalPolicyChoice = z.infer<typeof acpApprovalPolicySchema>;
export type AcpSteerStrategy = z.infer<typeof acpSteerStrategySchema>;
export type AcpCapabilitiesSnapshot = z.infer<typeof acpCapabilitiesSnapshotSchema>;
export type AcpProbeSnapshot = z.infer<typeof acpProbeSnapshotSchema>;
export type AcpRegisteredAgent = z.infer<typeof acpRegisteredAgentSchema>;
export type AcpAgentsRegistryFile = z.infer<typeof acpAgentsRegistryFileSchema>;

export interface AcpRegisteredAgentInput {
  id: string;
  name?: string;
  description?: string;
  enabled?: boolean;
  command: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  stdinPipe?: boolean;
  requestTimeoutMs?: number;
  approvalPolicy?: AcpApprovalPolicyChoice;
  steerStrategy?: AcpSteerStrategy;
  authenticateMethodId?: string;
  hostProfile?: string;
  preset?: string;
}

export interface AcpPresetTemplate {
  preset: string;
  id: string;
  name: string;
  description: string;
  command: string;
  args: string[];
  stdinPipe?: boolean;
  approvalPolicy: AcpApprovalPolicyChoice;
  steerStrategy: AcpSteerStrategy;
  authenticateMethodId?: string;
  hostProfile?: string;
  envHints?: string[];
}

/**
 * Canonical ACP framework presets.
 * Includes the 3 built-in ACP runtimes (`doubao`, `cursor`, `agy`) so they serve as
 * both reference presets and registry testcase instances, plus common third-party CLIs.
 */
export function listBuiltinAcpPresets(): AcpPresetTemplate[] {
  return [
    {
      preset: 'agy',
      id: 'agy-custom',
      name: 'Google Antigravity (agy)',
      description: 'Google Antigravity CLI ACP Server（agy acp），支持 model / thought_level / mode / fork。',
      command: 'agy',
      args: ['acp'],
      approvalPolicy: 'prompt',
      steerStrategy: 'concurrent_prompt',
      hostProfile: 'generic',
      envHints: ['GEMINI_API_KEY', 'GOOGLE_GEMINI_BASE_URL', 'GOOGLE_CLOUD_PROJECT', 'GOOGLE_CLOUD_LOCATION'],
    },
    {
      preset: 'cursor',
      id: 'cursor-custom',
      name: 'Cursor Agent ACP',
      description: 'Cursor CLI ACP（agent acp），支持思考档位与原生权限确认。',
      command: 'agent',
      args: ['acp'],
      approvalPolicy: 'prompt',
      steerStrategy: 'queue',
      authenticateMethodId: 'cursor_login',
      hostProfile: 'cursor',
      envHints: ['CURSOR_API_KEY'],
    },
    {
      preset: 'doubao',
      id: 'doubao-custom',
      name: 'Doubao CLI ACP',
      description: 'Doubao CLI ACP Serve（doubao acp serve），需开启 POSIX stdinPipe。',
      command: 'doubao',
      args: ['acp', 'serve'],
      stdinPipe: true,
      approvalPolicy: 'prompt',
      steerStrategy: 'queue',
      hostProfile: 'doubao',
      envHints: [],
    },
    {
      preset: 'opencode',
      id: 'opencode',
      name: 'OpenCode ACP',
      description: 'OpenCode CLI ACP 模式（opencode acp）。',
      command: 'opencode',
      args: ['acp'],
      approvalPolicy: 'prompt',
      steerStrategy: 'queue',
      hostProfile: 'generic',
      envHints: ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY'],
    },
    {
      preset: 'goose',
      id: 'goose',
      name: 'Goose ACP',
      description: 'Block Goose Agent ACP（goose acp）。',
      command: 'goose',
      args: ['acp'],
      approvalPolicy: 'prompt',
      steerStrategy: 'queue',
      hostProfile: 'generic',
      envHints: ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY'],
    },
    {
      preset: 'gemini-cli',
      id: 'gemini',
      name: 'Gemini CLI ACP',
      description: 'Google Gemini CLI ACP 模式（gemini --experimental-acp）。',
      command: 'gemini',
      args: ['--experimental-acp'],
      approvalPolicy: 'prompt',
      steerStrategy: 'queue',
      hostProfile: 'generic',
      envHints: ['GEMINI_API_KEY'],
    },
  ];
}

export function acpAgentsRegistryPath(home = CODELARK_HOME): string {
  return path.join(home, 'acp-agents.json');
}

export function normalizeAcpAgentId(raw: string): string {
  return raw.trim().toLowerCase();
}

export function validateAcpAgentId(
  raw: string,
  options?: { allowBuiltinAcpIds?: boolean },
): { ok: true; id: string } | { ok: false; error: string } {
  const id = normalizeAcpAgentId(raw);
  if (!ACP_AGENT_ID_PATTERN.test(id)) {
    return {
      ok: false,
      error: 'ACP 框架 ID 必须以小写字母或数字开头，仅包含小写字母、数字、- 或 _（1~32 个字符）。',
    };
  }
  if (RESERVED_NON_DYNAMIC_RUNTIME_IDS.has(id)) {
    return {
      ok: false,
      error: `框架 ID "${id}" 为 CodeLark 内置保留关键字，请换用其他标识（例如 ${id}-acp）。`,
    };
  }
  if (!options?.allowBuiltinAcpIds && BUILTIN_ACP_RUNTIME_IDS.has(id)) {
    return {
      ok: false,
      error: `"${id}" 已经是 CodeLark 内置一等 ACP 运行时（可直接用 /runtime ${id}）；若要另行注册独立配置，请使用新标识（例如 ${id}-custom）。`,
    };
  }
  return { ok: true, id };
}

export function maskSecretValue(value: string): string {
  if (!value) return '';
  if (value.length <= 6) return '***';
  return `${value.slice(0, 3)}***${value.slice(-3)}`;
}

export function isMaskedSecretPlaceholder(value: string): boolean {
  return value === '***' || /^[^\s*]{1,4}\*\*\*[^\s*]{1,4}$/.test(value);
}

/** Agent diagnostics can echo credentials even when the form itself is masked. */
export function redactAcpDiagnostic(text: string, env: NodeJS.ProcessEnv = {}): string {
  for (const [key, value] of Object.entries(env)) {
    if (value && (value.length > 6 || /key|secret|token|password|credential/i.test(key))) {
      text = text.replaceAll(value, '***');
    }
  }
  return text;
}

export function redactAcpAgent(agent: AcpRegisteredAgent): AcpRegisteredAgent & {
  envMasked: Record<string, string>;
} {
  const envMasked: Record<string, string> = {};
  for (const [k, v] of Object.entries(agent.env || {})) {
    envMasked[k] = maskSecretValue(v);
  }
  return {
    ...agent,
    env: { ...envMasked },
    envMasked,
  };
}

interface RegistryCacheEntry {
  mtimeMs: number;
  size: number;
  data: AcpAgentsRegistryFile;
}

const registryCache = new Map<string, RegistryCacheEntry>();

export function resetAcpRegistryCacheForTests(): void {
  registryCache.clear();
}

function readRegistryFile(filePath: string): AcpAgentsRegistryFile {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      registryCache.delete(filePath);
      return { version: ACP_AGENTS_REGISTRY_VERSION, agents: [] };
    }
    throw error;
  }
  const cached = registryCache.get(filePath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.data;
  }
  const raw = fs.readFileSync(filePath, 'utf8').trim();
  if (!raw) {
    const empty: AcpAgentsRegistryFile = { version: ACP_AGENTS_REGISTRY_VERSION, agents: [] };
    registryCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, data: empty });
    return empty;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // JSON.parse errors can include the raw fragment around a credential.
    throw new Error(`ACP 注册表文件格式不合法（${filePath}）：JSON 解析失败。`);
  }
  const result = acpAgentsRegistryFileSchema.safeParse(parsed);
  if (!result.success) {
    throw new Error(`ACP 注册表文件格式不合法（${filePath}）：${result.error.issues[0]?.message || 'invalid schema'}`);
  }
  registryCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, data: result.data });
  return result.data;
}

function writeRegistryFile(filePath: string, data: AcpAgentsRegistryFile): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, filePath);
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // Best effort on non-POSIX filesystems.
  }
  try {
    const stat = fs.statSync(filePath);
    registryCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, data });
  } catch {
    registryCache.delete(filePath);
  }
}

export function listRegisteredAcpAgents(options?: {
  home?: string;
  includeDisabled?: boolean;
}): AcpRegisteredAgent[] {
  const filePath = acpAgentsRegistryPath(options?.home);
  const data = readRegistryFile(filePath);
  return options?.includeDisabled === false
    ? data.agents.filter((agent) => agent.enabled)
    : data.agents;
}

export function getRegisteredAcpAgent(
  id: string,
  options?: { home?: string },
): AcpRegisteredAgent | undefined {
  const normalized = normalizeAcpAgentId(id);
  return listRegisteredAcpAgents({ home: options?.home, includeDisabled: true })
    .find((agent) => agent.id === normalized);
}

export function upsertRegisteredAcpAgent(
  input: AcpRegisteredAgentInput,
  options?: { home?: string; allowBuiltinAcpIds?: boolean; preserveMaskedEnv?: boolean },
): AcpRegisteredAgent {
  const validation = validateAcpAgentId(input.id, {
    allowBuiltinAcpIds: options?.allowBuiltinAcpIds,
  });
  if (!validation.ok) {
    throw new Error(validation.error);
  }
  const command = input.command.trim();
  if (!command) {
    throw new Error('ACP 启动命令（command）不能为空。');
  }
  const filePath = acpAgentsRegistryPath(options?.home);
  const data = readRegistryFile(filePath);
  const existingIdx = data.agents.findIndex((item) => item.id === validation.id);
  const existing = existingIdx >= 0 ? data.agents[existingIdx] : undefined;
  const now = new Date().toISOString();

  const mergedEnv: Record<string, string> = {};
  if (input.env) {
    for (const [rawKey, rawVal] of Object.entries(input.env)) {
      const key = rawKey.trim();
      if (!key) continue;
      if (options?.preserveMaskedEnv && existing && isMaskedSecretPlaceholder(rawVal) && existing.env[key]) {
        mergedEnv[key] = existing.env[key]!;
      } else {
        mergedEnv[key] = String(rawVal);
      }
    }
  } else if (existing) {
    Object.assign(mergedEnv, existing.env);
  }

  const next = acpRegisteredAgentSchema.parse({
    id: validation.id,
    name: (input.name ?? existing?.name ?? validation.id).trim() || validation.id,
    ...(input.description !== undefined ? { description: input.description.trim() || undefined } : existing?.description ? { description: existing.description } : {}),
    enabled: input.enabled ?? existing?.enabled ?? true,
    command,
    args: (input.args ?? existing?.args ?? []).map((item) => String(item)),
    ...(input.cwd !== undefined ? { cwd: input.cwd.trim() || undefined } : existing?.cwd ? { cwd: existing.cwd } : {}),
    env: mergedEnv,
    ...(input.stdinPipe !== undefined ? { stdinPipe: input.stdinPipe } : existing?.stdinPipe !== undefined ? { stdinPipe: existing.stdinPipe } : {}),
    ...(input.requestTimeoutMs !== undefined ? { requestTimeoutMs: input.requestTimeoutMs } : existing?.requestTimeoutMs !== undefined ? { requestTimeoutMs: existing.requestTimeoutMs } : {}),
    approvalPolicy: input.approvalPolicy ?? existing?.approvalPolicy ?? 'prompt',
    steerStrategy: input.steerStrategy ?? existing?.steerStrategy ?? 'queue',
    ...(input.authenticateMethodId !== undefined ? { authenticateMethodId: input.authenticateMethodId.trim() || undefined } : existing?.authenticateMethodId ? { authenticateMethodId: existing.authenticateMethodId } : {}),
    ...(input.hostProfile !== undefined ? { hostProfile: input.hostProfile.trim() || undefined } : existing?.hostProfile ? { hostProfile: existing.hostProfile } : {}),
    ...(input.preset !== undefined ? { preset: input.preset.trim() || undefined } : existing?.preset ? { preset: existing.preset } : {}),
    createdAt: existing?.createdAt || now,
    updatedAt: now,
    ...(existing?.probeSnapshot ? { probeSnapshot: existing.probeSnapshot } : {}),
  });

  const agents = [...data.agents];
  agents[existingIdx >= 0 ? existingIdx : agents.length] = next;
  writeRegistryFile(filePath, { ...data, agents });
  return next;
}

export function updateRegisteredAcpAgentProbe(
  id: string,
  probeSnapshot: AcpProbeSnapshot,
  options?: { home?: string; updateNameFromAgentInfo?: boolean },
): AcpRegisteredAgent | undefined {
  const filePath = acpAgentsRegistryPath(options?.home);
  const data = readRegistryFile(filePath);
  const normalized = normalizeAcpAgentId(id);
  const idx = data.agents.findIndex((item) => item.id === normalized);
  if (idx < 0) return undefined;
  const current = data.agents[idx]!;
  const inferredName = options?.updateNameFromAgentInfo && current.name === current.id
    ? (probeSnapshot.agentInfo?.title || probeSnapshot.agentInfo?.name || current.name)
    : current.name;
  const updated = acpRegisteredAgentSchema.parse({
    ...current,
    name: inferredName.trim().slice(0, 80) || current.name,
    probeSnapshot,
    updatedAt: new Date().toISOString(),
  });
  const agents = [...data.agents];
  agents[idx] = updated;
  writeRegistryFile(filePath, { ...data, agents });
  return updated;
}

export function removeRegisteredAcpAgent(
  id: string,
  options?: { home?: string },
): boolean {
  const filePath = acpAgentsRegistryPath(options?.home);
  const data = readRegistryFile(filePath);
  const normalized = normalizeAcpAgentId(id);
  const nextAgents = data.agents.filter((item) => item.id !== normalized);
  if (nextAgents.length === data.agents.length) return false;
  writeRegistryFile(filePath, { ...data, agents: nextAgents });
  return true;
}
