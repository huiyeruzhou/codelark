import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { readPathEnv } from '../path-env.js';
import { parseCodexCliVersion } from './app-server-client.js';

export interface ResolveCodexCliExecutableOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  fileExists?: (filePath: string) => boolean;
  packageSearchRoots?: string[];
  requireInstalled?: boolean;
}

export interface ResolveCliExecutableOptions extends ResolveCodexCliExecutableOptions {
  command: string;
  overrideEnvVar?: string;
  requireGlobal?: boolean;
}

export class CliExecutableNotFoundError extends Error {
  readonly command: string;

  constructor(command: string, message?: string) {
    super(message || `CLI executable ${JSON.stringify(command)} was not found on PATH.`);
    this.name = 'CliExecutableNotFoundError';
    this.command = command;
  }
}

function defaultExecutableExists(filePath: string): boolean {
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function readSmallTextFile(filePath: string): string {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size > 64 * 1024) return '';
    return fs.readFileSync(filePath, 'utf-8');
  } catch {
    return '';
  }
}

function isHomeRelativeCodexWrapper(filePath: string): boolean {
  const content = readSmallTextFile(filePath);
  return content.includes('HOME/.local/lib/node_modules/@openai/codex/bin/codex.js');
}

function codexCliJsPathForHome(home: string): string {
  return path.join(home, '.local', 'lib', 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function findNode24ForHome(home: string, fileExists: (filePath: string) => boolean): string | null {
  const versionsDir = path.join(home, '.nvm', 'versions', 'node');
  let entries: string[];
  try {
    entries = fs.readdirSync(versionsDir);
  } catch {
    return null;
  }
  const candidates = entries
    .filter((entry) => /^v24\./.test(entry))
    .sort()
    .map((entry) => path.join(versionsDir, entry, 'bin', 'node'))
    .filter(fileExists);
  return candidates.at(-1) || null;
}

function materializeCodexWrapperShim(nodePath: string, codexJsPath: string): string {
  const hash = crypto.createHash('sha256').update(`${nodePath}\n${codexJsPath}`).digest('hex').slice(0, 16);
  const shimDir = path.join(os.tmpdir(), 'codelark-codex-shims');
  const shimPath = path.join(shimDir, `codelark-codex-${hash}.sh`);
  const content = [
    '#!/usr/bin/env sh',
    `exec ${shellQuote(nodePath)} ${shellQuote(codexJsPath)} "$@"`,
    '',
  ].join('\n');
  fs.mkdirSync(shimDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(shimDir, 0o700);
  try {
    if (fs.readFileSync(shimPath, 'utf-8') === content) return shimPath;
  } catch {
    // create below
  }
  fs.writeFileSync(shimPath, content, { encoding: 'utf-8', mode: 0o755 });
  fs.chmodSync(shimPath, 0o755);
  return shimPath;
}

function pathDelimiterForPlatform(platform: NodeJS.Platform): string {
  return platform === 'win32' ? ';' : ':';
}

function pathModuleForPlatform(platform: NodeJS.Platform): typeof path.win32 | typeof path.posix {
  return platform === 'win32' ? path.win32 : path.posix;
}

function executableNames(command: string, platform: NodeJS.Platform): string[] {
  const trimmed = command.trim();
  if (!trimmed) return [];
  if (platform !== 'win32') return [trimmed];
  const lower = trimmed.toLowerCase();
  if (lower.endsWith('.cmd') || lower.endsWith('.exe')) return [trimmed];
  return [`${trimmed}.cmd`, `${trimmed}.exe`, trimmed];
}

function packageLocalSearchRoots(): string[] {
  const roots = [process.cwd()];
  try {
    roots.push(path.dirname(fileURLToPath(import.meta.url)));
  } catch {
    // process.cwd() is still a useful fallback.
  }
  return roots;
}

function findPackageLocalExecutable(
  command: string,
  platform: NodeJS.Platform,
  roots: string[],
  fileExists: (filePath: string) => boolean,
): string | null {
  const pathModule = pathModuleForPlatform(platform);
  const names = executableNames(command, platform);
  const seen = new Set<string>();
  for (const root of roots) {
    let current = pathModule.resolve(root);
    while (!seen.has(current)) {
      seen.add(current);
      for (const name of names) {
        const candidate = pathModule.join(current, 'node_modules', '.bin', name);
        if (fileExists(candidate)) return candidate;
      }
      const parent = pathModule.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  return null;
}

function resolveHomeRelativeCodexWrapper(
  command: string,
  filePath: string,
  env: NodeJS.ProcessEnv,
  fileExists: (filePath: string) => boolean,
): string | null {
  if (command !== 'codex' || !isHomeRelativeCodexWrapper(filePath)) return null;

  const runtimeHome = env.HOME || env.USERPROFILE;
  if (runtimeHome && fileExists(codexCliJsPathForHome(runtimeHome))) {
    return null;
  }

  const normalized = filePath.replace(/\\/g, '/');
  const marker = '/.local/bin/';
  const markerIndex = normalized.indexOf(marker);
  const installHome = markerIndex > 0 ? filePath.slice(0, markerIndex) : os.homedir();
  const finalCodex = codexCliJsPathForHome(installHome);
  if (!fileExists(finalCodex)) return null;
  const nodePath = findNode24ForHome(installHome, fileExists);
  return nodePath ? materializeCodexWrapperShim(nodePath, finalCodex) : null;
}

export function isNodeModulesBinPath(dirPath: string): boolean {
  const parts = dirPath.replace(/\\/g, '/').split('/').filter(Boolean);
  return parts.at(-1) === '.bin' && parts.includes('node_modules');
}

function normalizeResolveOptions(
  options: ResolveCodexCliExecutableOptions | NodeJS.ProcessEnv,
): ResolveCodexCliExecutableOptions {
  if (Object.keys(options).length === 0) return {};
  if (
    'env' in options
    || 'platform' in options
    || 'fileExists' in options
    || 'packageSearchRoots' in options
    || 'requireInstalled' in options
  ) {
    return options as ResolveCodexCliExecutableOptions;
  }
  return { env: options as NodeJS.ProcessEnv };
}

export function resolveCodexCliExecutable(
  options: ResolveCodexCliExecutableOptions | NodeJS.ProcessEnv = {},
): string {
  return resolveCliExecutable({
    ...normalizeResolveOptions(options),
    command: 'codex',
    overrideEnvVar: 'CODELARK_CODEX_CLI_PATH',
    requireGlobal: true,
  });
}

function buildGlobalExecutableRequiredError(command: string, rejectedCandidates: string[]): Error {
  const uniqueCandidates = Array.from(new Set(rejectedCandidates));
  const details = uniqueCandidates.length > 0
    ? ` Refused local candidates: ${uniqueCandidates.join(', ')}.`
    : '';
  return new Error(
    `${command} CLI must be installed globally and available on PATH; CodeLark will not use node_modules/.bin/${command}.${details}`,
  );
}

export function resolveCliExecutable(options: ResolveCliExecutableOptions): string {
  const env = options.env || process.env;
  const override = options.overrideEnvVar ? env[options.overrideEnvVar]?.trim() : '';

  const platform = options.platform || process.platform;
  const fileExists = options.fileExists || defaultExecutableExists;
  const pathModule = pathModuleForPlatform(platform);
  if (override) {
    if (options.requireGlobal && isNodeModulesBinPath(pathModule.dirname(override))) {
      throw buildGlobalExecutableRequiredError(options.command, [override]);
    }
    if (options.requireInstalled && !fileExists(override)) {
      throw new CliExecutableNotFoundError(options.command);
    }
    return override;
  }

  const pathValue = readPathEnv(env, platform);
  const entries = pathValue.split(pathDelimiterForPlatform(platform)).filter(Boolean);
  const names = executableNames(options.command, platform);

  for (const dir of entries) {
    if (isNodeModulesBinPath(dir)) continue;
    for (const name of names) {
      const candidate = pathModule.join(dir, name);
      if (!fileExists(candidate)) continue;
      const resolvedWrapper = resolveHomeRelativeCodexWrapper(options.command, candidate, env, fileExists);
      if (resolvedWrapper) return resolvedWrapper;
      return candidate;
    }
  }

  const rejectedNodeModulesCandidates: string[] = [];
  for (const dir of entries) {
    for (const name of names) {
      const candidate = pathModule.join(dir, name);
      if (!fileExists(candidate)) continue;
      if (options.requireGlobal && isNodeModulesBinPath(dir)) {
        rejectedNodeModulesCandidates.push(candidate);
        continue;
      }
      const resolvedWrapper = resolveHomeRelativeCodexWrapper(options.command, candidate, env, fileExists);
      if (resolvedWrapper) return resolvedWrapper;
      return candidate;
    }
  }

  const packageLocal = findPackageLocalExecutable(
    options.command,
    platform,
    options.packageSearchRoots || packageLocalSearchRoots(),
    fileExists,
  );
  if (options.requireGlobal && packageLocal) {
    rejectedNodeModulesCandidates.push(packageLocal);
  }
  if (options.requireGlobal) {
    throw buildGlobalExecutableRequiredError(options.command, rejectedNodeModulesCandidates);
  }
  if (packageLocal) return packageLocal;

  if (options.requireInstalled) {
    throw new CliExecutableNotFoundError(options.command);
  }

  return names[0] || options.command;
}

export function resolveClaudeCliExecutable(
  command: 'claude' | 'ccr',
  options: ResolveCodexCliExecutableOptions | NodeJS.ProcessEnv = {},
): string {
  const overrideEnvVar = command === 'ccr' ? 'CODELARK_CCR_CLI_PATH' : 'CODELARK_CLAUDE_CLI_PATH';
  try {
    return resolveCliExecutable({
      ...normalizeResolveOptions(options),
      command,
      overrideEnvVar,
    });
  } catch (error) {
    if (!(error instanceof CliExecutableNotFoundError)) throw error;
    const message = command === 'claude'
      ? '未找到 Claude Code CLI 可执行文件 `claude`。请先安装 Claude Code 并确认 `claude` 在 PATH 中；如果使用 Claude Code Router，请先安装 `ccr`，再执行 `/set claudeExecutable ccr`。'
      : '未找到 Claude Code Router CLI 可执行文件 `ccr`。请先安装 Claude Code Router 并确认 `ccr` 在 PATH 中；也可以执行 `/set claudeExecutable claude` 切回 Claude Code CLI。';
    throw new CliExecutableNotFoundError(command, message);
  }
}

const nativeCodexVersionCache = new Map<string, string | undefined>();

function isLikelyCompiledBinary(filePath: string): boolean {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, 'r');
    const header = Buffer.alloc(4);
    const bytesRead = fs.readSync(fd, header, 0, 4, 0);
    if (bytesRead < 2) return false;
    // ELF (\x7fELF), Windows PE (MZ), or Mach-O (0xcffaedfe / 0xcefaedfe / 0xcafebabe / 0xfeedfacf / 0xfeedface).
    if (header[0] === 0x7f && header[1] === 0x45 && header[2] === 0x4c && header[3] === 0x46) return true;
    if (header[0] === 0x4d && header[1] === 0x5a) return true;
    const be = bytesRead === 4 ? header.readUInt32BE(0) : 0;
    const le = bytesRead === 4 ? header.readUInt32LE(0) : 0;
    return [0xfeedface, 0xfeedfacf, 0xcafebabe, 0xbebafeca].includes(be)
      || [0xfeedface, 0xfeedfacf].includes(le);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

export function detectCodexCliVersionSync(executable: string): string | undefined {
  if (!executable) return undefined;
  try {
    const candidates: string[] = [];
    if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(executable)) {
      candidates.push(path.join(path.dirname(executable), 'node_modules', '@openai', 'codex', 'package.json'));
    }
    const real = fs.realpathSync(executable);
    if (path.basename(real) === 'codex.js') {
      candidates.push(path.resolve(path.dirname(real), '..', 'package.json'));
    }
    for (const pkgPath of candidates) {
      if (!fs.existsSync(pkgPath)) continue;
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { name?: unknown; version?: unknown };
      if (pkg.name === '@openai/codex' && typeof pkg.version === 'string') {
        const parsed = parseCodexCliVersion(pkg.version);
        if (parsed) return parsed;
      }
    }
    if (!path.isAbsolute(real) || !isLikelyCompiledBinary(real)) return undefined;
    const stat = fs.statSync(real);
    const cacheKey = `${real}:${stat.mtimeMs}:${stat.size}`;
    if (nativeCodexVersionCache.has(cacheKey)) return nativeCodexVersionCache.get(cacheKey);
    const stdout = execFileSync(real, ['--version'], {
      timeout: 2_000,
      encoding: 'utf8',
      windowsHide: true,
    });
    const parsed = parseCodexCliVersion(stdout);
    nativeCodexVersionCache.set(cacheKey, parsed);
    return parsed;
  } catch {
    return undefined;
  }
}
