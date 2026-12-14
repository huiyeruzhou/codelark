import { AcpClient, type AcpClientOptions, type AcpConnection } from '../acp/client.js';
import { findAcpConfigOption } from '../acp/plugin.js';
import { resolveAgyExecutable } from './executable.js';

export interface AgyModelInfo {
  id: string;
  name: string;
  description?: string;
  isDefault: boolean;
}

const CACHE_TTL_MS = 60_000;
let cachedModels: { expiresAt: number; executable: string; models: AgyModelInfo[] } | null = null;
let inflightModels: Promise<AgyModelInfo[]> | null = null;

export function clearAgyModelCacheForTests(): void {
  cachedModels = null;
  inflightModels = null;
}

export function seedAgyModelCacheForTests(models: AgyModelInfo[], ttlMs = CACHE_TTL_MS): void {
  cachedModels = {
    executable: resolveAgyExecutable(),
    models: [...models],
    expiresAt: Date.now() + ttlMs,
  };
}

export function extractAgyModelsFromConfigOptions(
  configOptions: Array<Record<string, unknown>>,
): AgyModelInfo[] {
  const modelOpt = findAcpConfigOption(configOptions, ['model']);
  if (!modelOpt || !Array.isArray(modelOpt.options)) return [];
  const currentValue = typeof modelOpt.currentValue === 'string' ? modelOpt.currentValue : '';
  return modelOpt.options
    .filter((entry): entry is Record<string, unknown> => Boolean(entry && typeof entry === 'object'))
    .filter((entry) => typeof entry.value === 'string' && entry.value.trim().length > 0)
    .map((entry) => ({
      id: String(entry.value).trim(),
      name: typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : String(entry.value).trim(),
      ...(typeof entry.description === 'string' && entry.description.trim() ? { description: entry.description.trim() } : {}),
      isDefault: String(entry.value).trim() === currentValue,
    }));
}

export function resolveAgyModelChoice(
  query: string,
  models: readonly AgyModelInfo[],
): AgyModelInfo | undefined {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return undefined;
  const byId = models.find((m) => m.id.toLowerCase() === normalized);
  if (byId) return byId;
  const exactName = models.filter((m) => m.name.toLowerCase() === normalized);
  if (exactName.length === 1) return exactName[0];
  const fuzzy = models.filter((m) => m.name.toLowerCase().includes(normalized) || m.id.toLowerCase().includes(normalized));
  return fuzzy.length === 1 ? fuzzy[0] : undefined;
}

export async function listAgyModels(options: {
  executable?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  forceRefresh?: boolean;
  timeoutMs?: number;
  clientFactory?: (opts: AcpClientOptions) => Promise<AcpConnection>;
} = {}): Promise<AgyModelInfo[]> {
  const executable = options.executable || resolveAgyExecutable(options.env);
  if (!options.forceRefresh && cachedModels && cachedModels.executable === executable && cachedModels.expiresAt > Date.now()) {
    return cachedModels.models;
  }
  if (inflightModels && !options.forceRefresh) return inflightModels;

  const task = (async () => {
    let client: AcpConnection | undefined;
    try {
      const timeoutMs = options.timeoutMs ?? 15_000;
      const cwd = options.cwd || process.cwd();
      const opts: AcpClientOptions = {
        executable,
        args: ['acp'],
        cwd,
        env: options.env,
        requestTimeoutMs: timeoutMs,
        label: 'Antigravity ACP',
      };
      client = await (options.clientFactory ? options.clientFactory(opts) : AcpClient.start(opts));
      await client.request('initialize', {
        protocolVersion: 1,
        clientInfo: { name: 'codelark', version: '0.6.0' },
      }, timeoutMs);
      const created = await client.request<Record<string, unknown>>('session/new', {
        cwd,
        mcpServers: [],
      }, timeoutMs);
      const sessionId = typeof created.sessionId === 'string' ? created.sessionId : '';
      const configOptions = Array.isArray(created.configOptions)
        ? created.configOptions as Array<Record<string, unknown>>
        : [];
      const models = extractAgyModelsFromConfigOptions(configOptions);
      if (sessionId) {
        await client.request('session/close', { sessionId }, 5_000).catch(() => {});
      }
      cachedModels = { executable, models, expiresAt: Date.now() + CACHE_TTL_MS };
      return models;
    } catch {
      return cachedModels?.executable === executable ? cachedModels.models : [];
    } finally {
      if (client) await Promise.resolve(client.close()).catch(() => {});
    }
  })();

  inflightModels = task;
  try {
    return await task;
  } finally {
    if (inflightModels === task) inflightModels = null;
  }
}
