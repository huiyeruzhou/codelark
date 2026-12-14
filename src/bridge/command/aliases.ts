export const REASONING_LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;
export const LOCAL_SESSION_LIST_LIMIT_OPTIONS = [20, 50, 100] as const;
export const DEFAULT_LOCAL_SESSION_LIST_LIMIT = 20;
export const MAX_LOCAL_SESSION_LIST_LIMIT = 100;
export type LocalSessionListRuntime = 'codex' | 'claude' | 'kimi' | 'cursor' | 'zcode' | 'doubao' | 'agy' | 'acp';

export function parseListIndex(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed < 1) return null;
  return parsed;
}

export function resolveCommandAlias(rawCommand: string, args: string): string {
  switch (rawCommand) {
    case '/service-admin':
      return '/whitelist';
    case '/require_at':
      return '/require-at';
    case '/check':
      return '/health';
    case '/':
      return '/current';
    case '/currnet':
      return '/current';
    case '/h':
      return '/help';
    case '/t':
      return /^(ls|archive|rename|unbind)\b/i.test(args.trim())
        ? '/t'
        : !args
        ? '/threads'
        : /^(all|n\b|codex\b|claude\b|kimi\b|cursor\b|zcode\b|doubao\b|agy\b|acp\b|runtime\b)/i.test(args.trim())
          ? '/threads'
          : '/thread';
    case '/n':
      return '/new';
    case '/m':
      return '/mode';
    case '/p':
      return '/provider';
    case '/r':
      return '/reasoning';
    case '/sb':
      return '/sandbox';
    case '/net':
      return '/network';
    case '/ui':
      return '/ui';
    case '/his':
      return '/history';
    case '/hotupdate':
      return '/hot-update';
    case '/tmux-keys':
      return '/tmux-key';
    default:
      return rawCommand;
  }
}

const KNOWN_BRIDGE_COMMANDS = new Set([
  '/start',
  '/new',
  '/new-form',
  '/fork',
  '/clear',
  '/clear-cancel',
  '/thread',
  '/threads',
  '/t',
  '/tmux',
  '/tmux-key',
  '/tmux-keys',
  '/tmux-switch',
  '/tmux-attach',
  '/tmux-new',
  '/tmux-status',
  '/tmux-screen',
  '/pty-screen',
  '/tmux-set',
  '/set',
  '/every',
  '/every-form',
  '/then',
  '/loop',
  '/loop-until',
  '/then-form',
  '/reasoning',
  '/runtime',
  '/acp',
  '/cd',
  '/cwd',
  '/mode',
  '/yolo',
  '/provider',
  '/sandbox',
  '/network',
  '/ui',
  '/require-at',
  '/whitelist',
  '/customer',
  '/thread-mode',
  '/model',
  '/status',
  '/current',
  '/currnet',
  '/current-config',
  '/current-runtime',
  '/health',
  '/doctor',
  '/history',
  '/sync-history',
  '/hot-update',
  '/codex-desktop-restart',
  '/codex-backend-restart',
  '/shell',
  '/cat',
  '/file',
  '/stop',
  '/help',
]);

const STRICT_NO_ARG_COMMANDS = new Set([
  '/stop',
  '/clear-cancel',
]);

const MULTILINE_ARG_COMMANDS = new Set([
  '/every',
  '/then',
  '/loop',
  '/loop-until',
  '/shell',
  '/tmux',
  '/tmux-key',
  '/tmux-keys',
  '/set',
  '/doctor',
]);

export function isKnownBridgeCommand(rawCommand: string, args = ''): boolean {
  return KNOWN_BRIDGE_COMMANDS.has(resolveCommandAlias(rawCommand.toLowerCase(), args));
}

export function isEscapedSlashPrompt(rawText: string): boolean {
  return rawText.trim().startsWith('//');
}

export function isBridgeCommandText(rawText: string): boolean {
  const trimmed = rawText.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//')) return false;
  const commandToken = trimmed.split(/\s+/)[0] || '';
  const rawCommand = commandToken.split('@')[0].toLowerCase();
  const args = trimmed.slice(commandToken.length).trim();
  const resolvedCommand = resolveCommandAlias(rawCommand, args);
  // Strict no-arg control commands (e.g. /stop) must not swallow pasted error
  // messages or prose that merely start with "/stop ...".
  if (STRICT_NO_ARG_COMMANDS.has(resolvedCommand) && args.length > 0) return false;
  // Multiline messages are treated as commands only for commands that accept
  // multiline payloads (e.g. /every, /then, /shell, /tmux, /set, /doctor).
  if (/[\r\n]/.test(trimmed) && !MULTILINE_ARG_COMMANDS.has(resolvedCommand)) return false;
  return true;
}

export function toModelPromptText(rawText: string): string {
  const trimmed = rawText.trim();
  return trimmed.startsWith('//') ? trimmed.slice(1) : trimmed;
}

export function parseLocalSessionListArgs(args: string): { showAll: boolean; limit: number; runtime?: LocalSessionListRuntime; acpAgentId?: string } | null {
  const rawParts = args.trim().split(/\s+/).filter(Boolean);
  const parts = rawParts.map((part) => part.toLowerCase());
  let runtime: LocalSessionListRuntime | undefined;
  let acpAgentId: string | undefined;
  if (parts[0] === 'runtime') {
    parts.shift();
    rawParts.shift();
  }
  if (parts[0] === 'codex' || parts[0] === 'claude' || parts[0] === 'kimi' || parts[0] === 'cursor' || parts[0] === 'zcode' || parts[0] === 'doubao' || parts[0] === 'agy' || parts[0] === 'acp') {
    runtime = parts.shift() as LocalSessionListRuntime;
    rawParts.shift();
    const nextToken = parts[0] as string | undefined;
    if (runtime === 'acp' && nextToken && nextToken !== 'all' && nextToken !== 'n') {
      acpAgentId = rawParts.shift();
      parts.shift();
    }
  }
  if (parts.length === 0) {
    return { showAll: false, limit: DEFAULT_LOCAL_SESSION_LIST_LIMIT, ...(runtime ? { runtime } : {}), ...(acpAgentId ? { acpAgentId } : {}) };
  }
  if (parts.length === 1 && parts[0] === 'all') {
    return { showAll: true, limit: MAX_LOCAL_SESSION_LIST_LIMIT, ...(runtime ? { runtime } : {}), ...(acpAgentId ? { acpAgentId } : {}) };
  }
  const match = parts.join(' ').match(/^n\s+(\d+)$/);
  if (!match) return null;
  const requestedLimit = Number(match[1]);
  const limit = Math.min(requestedLimit, MAX_LOCAL_SESSION_LIST_LIMIT);
  if (!Number.isInteger(limit) || limit < 1) return null;
  return { showAll: false, limit, ...(runtime ? { runtime } : {}), ...(acpAgentId ? { acpAgentId } : {}) };
}

export function normalizeReasoningEffort(raw: string): typeof REASONING_LEVELS[number] | null {
  const token = raw.trim().toLowerCase();
  if (!token) return null;
  if (REASONING_LEVELS.includes(token as typeof REASONING_LEVELS[number])) {
    return token as typeof REASONING_LEVELS[number];
  }

  switch (token) {
    case '1':
      return 'minimal';
    case '2':
      return 'low';
    case '3':
      return 'medium';
    case '4':
      return 'high';
    case '5':
      return 'xhigh';
    case '6':
    case 'm':
      return 'max';
    case '7':
    case 'u':
      return 'ultra';
    default:
      return null;
  }
}
