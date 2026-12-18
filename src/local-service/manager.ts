import fs from 'node:fs';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { CODELARK_HOME } from '../configuration/paths.js';
import type { FeishuChannelConfig } from '../channels/types.js';
import { feishuSetupUserAuthScopeArgument } from '../channels/feishu/permissions.js';
import { createConfigService } from '../configuration/service.js';
import type { ConfigPatch, ConfigV2 } from '../configuration/schema.js';
import { buildStandardLarkCliEnv } from '../shared/lark-cli-env.js';
import { clearCursorParentSessionEnv } from '../runtime/cursor/environment.js';
import {
  clearStaleBridgeInstanceLock,
  readBridgeInstanceLock,
  releaseBridgeInstanceLock,
} from './instance-lock.js';

export interface BridgeStatus {
  running: boolean;
  pid?: number;
  runId?: string;
  startedAt?: string;
  channels?: string[];
  adapters?: Array<{
    channelType: string;
    channelProvider?: string;
    channelAlias?: string;
    running: boolean;
    connectedAt: string | null;
    lastMessageAt: string | null;
    error: string | null;
  }>;
  lastExitReason?: string;
}

export interface UiServerStatus {
  running: boolean;
  pid?: number;
  port?: number;
  startedAt?: string;
}

export interface BridgeAutostartStatus {
  supported: boolean;
  installed: boolean;
  enabled: boolean;
  mode: 'startup';
  taskName: string;
  runAsUser?: string;
  state?: string;
  launcherPath?: string;
  error?: string;
}

export interface DeferredGlobalNpmUninstallLaunch {
  command: string;
  args: string[];
  npmCommand: string;
  logPath: string;
  delayMs: number;
}

export interface PackageUninstallResult {
  ui: UiServerStatus;
  bridge: BridgeStatus;
  autostart: BridgeAutostartStatus;
  npmCommand: string;
  logPath: string;
  scheduled: boolean;
}

const moduleDir = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
function resolvePackageRoot(startDir: string): string {
  let current = startDir;
  while (true) {
    if (fs.existsSync(path.join(current, 'package.json'))) return current;
    const parent = path.dirname(current);
    if (parent === current) return path.resolve(startDir, '..');
    current = parent;
  }
}

const packageRoot = resolvePackageRoot(moduleDir);
const runtimeDir = path.join(CODELARK_HOME, 'runtime');
const logsDir = path.join(CODELARK_HOME, 'logs');
const bridgePidFile = path.join(runtimeDir, 'bridge.pid');
const bridgeStatusFile = path.join(runtimeDir, 'status.json');
const bridgeStartLockFile = path.join(runtimeDir, 'bridge.start.lock');
const uiStatusFile = path.join(runtimeDir, 'ui-server.json');
const uiPort = 4781;
const primaryBridgeAutostartTaskName = 'CodeLarkBridge';
const bridgeAutostartTaskNames = [primaryBridgeAutostartTaskName] as const;
const bridgeAutostartLauncherFile = path.join(runtimeDir, 'bridge-autostart.ps1');
const npmUninstallLogFile = path.join(runtimeDir, 'npm-uninstall.log');
const PRIMARY_CLI_COMMAND = 'codelark';
const PRIMARY_CODEX_SKILL_NAME = 'codelark';
const WINDOWS_HIDE = process.platform === 'win32' ? { windowsHide: true } : {};
const BRIDGE_START_LOCK_STALE_MS = 30_000;
const LARK_CLI_CHECK_TIMEOUT_MS = 30_000;

function ensureDirs(): void {
  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.mkdirSync(logsDir, { recursive: true });
}

function readJsonFile<T>(filePath: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf-8')) as T;
  } catch {
    return fallback;
  }
}

function readPid(filePath: string): number | undefined {
  try {
    const raw = fs.readFileSync(filePath, 'utf-8').trim();
    const pid = Number(raw);
    return Number.isFinite(pid) ? pid : undefined;
  } catch {
    return undefined;
  }
}

function isProcessAlive(pid?: number): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function collectTrackedBridgePids(
  bridgePid: number | undefined,
  statusPid: number | undefined,
  instanceLockPid?: number,
): number[] {
  const unique = new Set<number>();
  for (const pid of [bridgePid, statusPid, instanceLockPid]) {
    if (Number.isFinite(pid) && (pid as number) > 0) {
      unique.add(pid as number);
    }
  }
  return [...unique];
}

function resolveTrackedBridgePid(
  bridgePid: number | undefined,
  statusPid: number | undefined,
  instanceLockPid: number | undefined,
  isAlive: (pid?: number) => boolean = isProcessAlive,
): number | undefined {
  if (isAlive(bridgePid)) return bridgePid;
  if (isAlive(statusPid)) return statusPid;
  if (isAlive(instanceLockPid)) return instanceLockPid;
  return bridgePid ?? statusPid ?? instanceLockPid;
}

function getTrackedBridgePids(status?: BridgeStatus): number[] {
  const resolvedStatus = status ?? readJsonFile<BridgeStatus>(bridgeStatusFile, { running: false });
  return collectTrackedBridgePids(
    readPid(bridgePidFile),
    resolvedStatus.pid,
    readBridgeInstanceLock()?.pid,
  );
}

function clearBridgePidFile(): void {
  try {
    fs.unlinkSync(bridgePidFile);
  } catch {
    // ignore missing/stale pid file cleanup errors
  }
}

interface BridgeStartLock {
  pid: number;
  createdAt: string;
}

function readBridgeStartLock(filePath = bridgeStartLockFile): BridgeStartLock | null {
  const parsed = readJsonFile<Partial<BridgeStartLock> | null>(filePath, null);
  const pid = Number(parsed?.pid);
  const createdAt = typeof parsed?.createdAt === 'string' ? parsed.createdAt : '';
  if (!Number.isFinite(pid) || pid <= 0 || !createdAt) return null;
  return { pid, createdAt };
}

function isBridgeStartLockStale(
  lock: BridgeStartLock | null,
  options: {
    nowMs?: number;
    staleMs?: number;
    isAlive?: (pid?: number) => boolean;
  } = {},
): boolean {
  if (!lock) return true;
  const nowMs = options.nowMs ?? Date.now();
  const staleMs = options.staleMs ?? BRIDGE_START_LOCK_STALE_MS;
  const isAlive = options.isAlive ?? isProcessAlive;
  const createdAtMs = Date.parse(lock.createdAt);
  if (!Number.isFinite(createdAtMs)) return true;
  if (!isAlive(lock.pid)) return true;
  return nowMs - createdAtMs > staleMs;
}

function tryAcquireBridgeStartLock(
  options: {
    filePath?: string;
    ownerPid?: number;
    nowMs?: number;
    staleMs?: number;
    isAlive?: (pid?: number) => boolean;
  } = {},
): { acquired: boolean; holderPid?: number } {
  const filePath = options.filePath ?? bridgeStartLockFile;
  const ownerPid = options.ownerPid ?? process.pid;
  const nowMs = options.nowMs ?? Date.now();
  const payload: BridgeStartLock = {
    pid: ownerPid,
    createdAt: new Date(nowMs).toISOString(),
  };

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      fs.writeFileSync(filePath, JSON.stringify(payload, null, 2), { encoding: 'utf-8', flag: 'wx' });
      return { acquired: true };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') throw error;
      const existing = readBridgeStartLock(filePath);
      if (!isBridgeStartLockStale(existing, {
        nowMs,
        staleMs: options.staleMs,
        isAlive: options.isAlive,
      })) {
        return { acquired: false, holderPid: existing?.pid };
      }
      try {
        fs.unlinkSync(filePath);
      } catch {
        // Another process may have already cleared or replaced the stale lock.
      }
    }
  }

  const existing = readBridgeStartLock(filePath);
  return { acquired: false, holderPid: existing?.pid };
}

function releaseBridgeStartLock(filePath = bridgeStartLockFile, ownerPid = process.pid): void {
  const existing = readBridgeStartLock(filePath);
  if (!existing) {
    try {
      fs.unlinkSync(filePath);
    } catch {
      // ignore missing lock file
    }
    return;
  }
  if (existing.pid !== ownerPid) return;
  try {
    fs.unlinkSync(filePath);
  } catch {
    // ignore missing/stale lock cleanup errors
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getCurrentWindowsUser(): string {
  const user = process.env.USERNAME || os.userInfo().username;
  const domain = process.env.USERDOMAIN;
  return domain ? `${domain}\\${user}` : user;
}

function escapePowerShellSingleQuoted(value: string): string {
  return value.replace(/'/g, "''");
}

function runCommand(
  command: string,
  args: string[],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
  } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      ...WINDOWS_HIDE,
    });

    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (result: { code: number; stdout: string; stderr: string }) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      reject(error);
    };
    timer = options.timeoutMs
      ? setTimeout(() => {
        timedOut = true;
        child.kill('SIGTERM');
      }, options.timeoutMs)
      : undefined;
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.on('error', fail);
    child.on('close', (code) => {
      finish({
        code: timedOut ? 124 : code ?? 0,
        stdout,
        stderr: timedOut ? `${stderr}\nCommand timed out after ${options.timeoutMs}ms.` : stderr,
      });
    });
  });
}

async function runPowerShell(script: string): Promise<string> {
  const result = await runCommand(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script],
  );
  if (result.code !== 0) {
    throw new Error((result.stderr || result.stdout || 'PowerShell command failed.').trim());
  }
  return result.stdout.trim();
}

export async function ensureWindowsAdminSession(): Promise<void> {
  if (process.platform !== 'win32') {
    return;
  }
  const raw = await runPowerShell('([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)');
  if (raw.trim().toLowerCase() !== 'true') {
    throw new Error('请先以管理员身份打开 PowerShell 或终端，再执行开机自启动安装/卸载命令。');
  }
}

function ensureBridgeAutostartLauncher(): string {
  ensureDirs();
  const content = [
    "$ErrorActionPreference = 'Stop'",
    `$env:CODELARK_HOME = '${escapePowerShellSingleQuoted(CODELARK_HOME)}'`,
    `$cmd = Get-Command '${PRIMARY_CLI_COMMAND}.cmd' -ErrorAction SilentlyContinue`,
    `if (-not $cmd) { $cmd = Get-Command '${PRIMARY_CLI_COMMAND}' -ErrorAction SilentlyContinue }`,
    "$node = (Get-Command 'node' -ErrorAction Stop).Source",
    'if ($cmd) {',
    '  & $cmd.Source start',
    '  exit $LASTEXITCODE',
    '}',
    "$npm = Get-Command 'npm.cmd' -ErrorAction SilentlyContinue",
    "if (-not $npm) { $npm = Get-Command 'npm' -ErrorAction SilentlyContinue }",
    'if ($npm) {',
    '  try {',
    '    $globalRoot = (& $npm.Source root -g 2>$null).Trim()',
    '    if ($globalRoot) {',
    `      $cliPath = Join-Path (Join-Path $globalRoot '${PRIMARY_CLI_COMMAND}') 'dist\\cli.mjs'`,
    '      if (Test-Path $cliPath) {',
    '        & $node $cliPath start',
    '        exit $LASTEXITCODE',
    '      }',
    '    }',
    '  } catch { }',
    '}',
    `& $node '${escapePowerShellSingleQuoted(path.join(packageRoot, 'dist', 'cli.mjs'))}' start`,
    'exit $LASTEXITCODE',
    '',
  ].join('\r\n');

  fs.writeFileSync(bridgeAutostartLauncherFile, content, 'utf-8');
  return bridgeAutostartLauncherFile;
}

function parsePowerShellJson<T>(raw: string): T {
  return JSON.parse(raw) as T;
}

function buildBridgeAutostartStatusScript(): string {
  const taskNames = bridgeAutostartTaskNames
    .map((name) => `'${escapePowerShellSingleQuoted(name)}'`)
    .join(', ');
  return [
    `$taskNames = @(${taskNames})`,
    '$taskName = $null',
    '$task = $null',
    'foreach ($candidate in $taskNames) {',
    '  $candidateTask = Get-ScheduledTask -TaskName $candidate -ErrorAction SilentlyContinue',
    '  if ($candidateTask) {',
    '    $taskName = $candidate',
    '    $task = $candidateTask',
    '    break',
    '  }',
    '}',
    'if (-not $task) {',
    '  [pscustomobject]@{',
    '    supported = $true',
    '    installed = $false',
    '    enabled = $false',
    `    mode = 'startup'`,
    `    taskName = '${escapePowerShellSingleQuoted(primaryBridgeAutostartTaskName)}'`,
    `    launcherPath = '${escapePowerShellSingleQuoted(bridgeAutostartLauncherFile)}'`,
    '  } | ConvertTo-Json -Compress',
    '  exit 0',
    '}',
    '$info = Get-ScheduledTaskInfo -TaskName $taskName -ErrorAction SilentlyContinue',
    '[pscustomobject]@{',
    '  supported = $true',
    '  installed = $true',
    '  enabled = [bool]$task.Settings.Enabled',
    `  mode = 'startup'`,
    '  taskName = $taskName',
    `  launcherPath = '${escapePowerShellSingleQuoted(bridgeAutostartLauncherFile)}'`,
    '  runAsUser = $task.Principal.UserId',
    '  state = [string]$task.State',
    '} | ConvertTo-Json -Compress',
  ].join('\n');
}

function buildInstallBridgeAutostartScript(launcherPath: string, user: string, password: string): string {
  return [
    `$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument '-NoProfile -ExecutionPolicy Bypass -File "${escapePowerShellSingleQuoted(launcherPath)}"'`,
    '$trigger = New-ScheduledTaskTrigger -AtStartup',
    '$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew',
    `Register-ScheduledTask -TaskName '${escapePowerShellSingleQuoted(primaryBridgeAutostartTaskName)}' -Action $action -Trigger $trigger -Settings $settings -User '${escapePowerShellSingleQuoted(user)}' -Password '${escapePowerShellSingleQuoted(password)}' -RunLevel Limited -Force | Out-Null`,
  ].join('; ');
}

function buildUninstallBridgeAutostartScript(): string {
  const taskNames = bridgeAutostartTaskNames
    .map((name) => `'${escapePowerShellSingleQuoted(name)}'`)
    .join(', ');
  return [
    `$taskNames = @(${taskNames})`,
    'foreach ($taskName in $taskNames) {',
    '  $task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue',
    '  if ($task) {',
    '    Unregister-ScheduledTask -TaskName $taskName -Confirm:$false',
    '  }',
    '}',
  ].join('; ');
}

export function buildDeferredGlobalNpmUninstallLaunch(options: {
  packageName?: string;
  logPath?: string;
  delayMs?: number;
  nodePath?: string;
  npmCommand?: string;
  cwd?: string;
  platform?: NodeJS.Platform;
} = {}): DeferredGlobalNpmUninstallLaunch {
  const packageName = options.packageName || 'codelark';
  const logPath = options.logPath || npmUninstallLogFile;
  const delayMs = options.delayMs ?? 1500;
  const platform = options.platform || process.platform;
  const npmCommand = options.npmCommand || (platform === 'win32' ? 'npm.cmd' : 'npm');
  const command = options.nodePath || process.execPath;
  const cwd = options.cwd || os.homedir();
  const script = [
    "const { spawn } = require('node:child_process');",
    "const fs = require('node:fs');",
    `const logPath = ${JSON.stringify(logPath)};`,
    `const npmCommand = ${JSON.stringify(npmCommand)};`,
    `const npmArgs = ['uninstall', '-g', ${JSON.stringify(packageName)}];`,
    `const childCwd = ${JSON.stringify(cwd)};`,
    `const delayMs = ${JSON.stringify(delayMs)};`,
    'const writeLog = (message) => {',
    "  try { fs.appendFileSync(logPath, String(message).endsWith('\\n') ? String(message) : String(message) + '\\n'); } catch {}",
    '};',
    'setTimeout(() => {',
    '  let fd;',
    "  try { fd = fs.openSync(logPath, 'a'); } catch (error) { writeLog(error); process.exit(1); return; }",
    "  const child = spawn(npmCommand, npmArgs, { cwd: childCwd, detached: false, stdio: ['ignore', fd, fd], windowsHide: true });",
    '  child.on(\'error\', (error) => { writeLog(error); process.exit(1); });',
    "  child.on('close', (code) => { process.exit(typeof code === 'number' ? code : 0); });",
    '}, delayMs);',
  ].join('\n');

  return {
    command,
    args: ['-e', script],
    npmCommand,
    logPath,
    delayMs,
  };
}

async function launchDeferredGlobalNpmUninstall(): Promise<DeferredGlobalNpmUninstallLaunch> {
  ensureDirs();
  const launch = buildDeferredGlobalNpmUninstallLaunch();
  // The current CLI process still lives inside the global package directory, so
  // npm uninstall has to run from a detached follow-up process after this command exits.
  fs.writeFileSync(
    launch.logPath,
    [
      `[${new Date().toISOString()}] Scheduling global uninstall.`,
      `${launch.npmCommand} uninstall -g codelark`,
      '',
    ].join('\n'),
    'utf-8',
  );

  await new Promise<void>((resolve, reject) => {
    const child = spawn(launch.command, launch.args, {
      cwd: os.homedir(),
      detached: true,
      stdio: 'ignore',
      ...WINDOWS_HIDE,
    });
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });

  return launch;
}

export function getPackageRoot(): string {
  return packageRoot;
}

export function getUiServerUrl(port = uiPort): string {
  return `http://127.0.0.1:${port}`;
}

export function getCurrentUiServerUrl(): string | undefined {
  const status = readJsonFile<UiServerStatus | null>(uiStatusFile, null);
  if (!status?.port) return undefined;
  return getUiServerUrl(status.port);
}

export function getBridgeStatus(): BridgeStatus {
  const status = readJsonFile<BridgeStatus>(bridgeStatusFile, { running: false });
  const pid = resolveTrackedBridgePid(
    readPid(bridgePidFile),
    status.pid,
    readBridgeInstanceLock()?.pid,
  );
  if (!isProcessAlive(pid)) {
    return {
      ...status,
      pid,
      running: false,
    };
  }
  return {
    ...status,
    pid,
    running: true,
  };
}

export function getUiServerStatus(): UiServerStatus {
  const status = readJsonFile<UiServerStatus>(uiStatusFile, { running: false, port: uiPort });
  if (!isProcessAlive(status.pid)) {
    return {
      ...status,
      running: false,
      port: status.port ?? uiPort,
    };
  }
  return {
    ...status,
    running: true,
    port: status.port ?? uiPort,
  };
}

export interface StartupConfigProjection {
  config: ConfigV2;
}

export interface ServiceConfigOverrideOptions {
  cli?: ConfigPatch;
  startupProjection?: StartupConfigProjection;
}

function hasConfigPatchValues(patch: ConfigPatch | undefined): boolean {
  if (!patch) return false;
  return Object.keys(patch).length > 0;
}

type LocalServiceChannelConfig = Pick<FeishuChannelConfig, 'appId' | 'appSecret' | 'site'>;

interface LocalServiceChannel {
  id?: string;
  alias?: string;
  provider?: string;
  enabled?: boolean;
  createdAt?: string;
  updatedAt?: string;
  config?: LocalServiceChannelConfig;
}

interface LocalServiceConfig {
  channels?: LocalServiceChannel[];
}

export function loadStartupProjection(options: ServiceConfigOverrideOptions = {}): StartupConfigProjection {
  const service = createConfigService({
    codelarkHome: CODELARK_HOME,
    ...(hasConfigPatchValues(options.cli) ? { cli: options.cli } : {}),
  });
  return {
    config: service.snapshot().config,
  };
}

function startupProjectionFor(options: ServiceConfigOverrideOptions = {}): StartupConfigProjection {
  return options.startupProjection || loadStartupProjection(options);
}

function loadStartupConfig(options: ServiceConfigOverrideOptions = {}): ConfigV2 {
  return startupProjectionFor(options).config;
}

function buildDaemonEnv(
  _options: ServiceConfigOverrideOptions = {},
): NodeJS.ProcessEnv {
  const env = buildStandardLarkCliEnv();
  const legacyEnvPrefix = ['C', 'T', 'I'].join('');
  for (const key of Object.keys(env)) {
    if (key === `${legacyEnvPrefix}_HOME` || key.startsWith(`${legacyEnvPrefix}_`)) delete env[key];
  }
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_CHILD_SESSION;
  clearCursorParentSessionEnv(env);
  return env;
}

function buildUiServerEnv(
  _options: ServiceConfigOverrideOptions = {},
): NodeJS.ProcessEnv {
  return { ...process.env } as NodeJS.ProcessEnv;
}

function resolveLarkCliScript(): string | null {
  try {
    return require.resolve('@larksuite/cli/scripts/run.js');
  } catch {
    return null;
  }
}

function formatLarkCliFailure(command: string[], result: { code: number; stdout: string; stderr: string }): string {
  const output = `${result.stdout}\n${result.stderr}`.trim();
  return [
    `lark-cli ${command.join(' ')} failed with exit code ${result.code}.`,
    output ? output.split(/\r?\n/).slice(-20).join('\n') : 'No output.',
  ].join('\n');
}

async function runBundledLarkCli(
  args: string[],
): Promise<{ code: number; stdout: string; stderr: string }> {
  const script = resolveLarkCliScript();
  if (!script) {
    return {
      code: 127,
      stdout: '',
      stderr: 'Bundled @larksuite/cli entry script was not found.',
    };
  }
  return runCommand(process.execPath, [script, ...args], {
    cwd: packageRoot,
    env: {
      ...buildStandardLarkCliEnv(),
      CODELARK_HOME,
    },
    timeoutMs: LARK_CLI_CHECK_TIMEOUT_MS,
  });
}

export async function warnIfLarkCliUserAuthMissing(
  config: LocalServiceConfig = loadStartupConfig(),
  options: {
    runCheck?: () => Promise<{ code: number; stdout: string; stderr: string }>;
    warn?: (message: string) => void;
  } = {},
): Promise<void> {
  const hasEnabledFeishuChannel = (config.channels || [])
    .some((channel) => channel.provider === 'feishu' && channel.enabled !== false);
  if (!hasEnabledFeishuChannel) return;

  const checkArgs = ['auth', 'check', '--scope', feishuSetupUserAuthScopeArgument()];
  const runCheck = options.runCheck || (() => runBundledLarkCli(checkArgs));
  const warn = options.warn || ((message: string) => console.warn(message));
  try {
    const result = await runCheck();
    if (result.code === 0) return;
    warn([
      '[CodeLark] 全局 lark-cli（~/.lark-cli）缺少 CodeLark 所需的用户授权，请运行 `codelark setup` 完成授权。',
      'bridge 已继续启动；缺少用户授权只影响需要用户身份的 lark-cli 功能。',
      formatLarkCliFailure(checkArgs, result),
    ].join('\n'));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    warn([
      '[CodeLark] 无法执行 lark-cli 用户授权检查，bridge 已继续启动。',
      '如果需要用户身份的 lark-cli 功能，请确认 lark-cli 可用后运行 `codelark setup`。',
      detail,
    ].join('\n'));
  }
}

function describeBridgeStartupPreflightFailure(channels: LocalServiceChannel[] | undefined): string | null {
  const configured = Array.isArray(channels) ? channels : [];
  if (configured.length === 0) {
    return '未配置任何通道实例。请先使用`codelark run`创建并保存至少一个飞书通道，然后再启动桥接服务。';
  }

  const enabled = configured.filter((channel) => channel.enabled !== false);
  if (enabled.length === 0) {
    return '当前所有通道实例都已禁用。请先启用至少一个通道实例，然后再启动桥接服务。';
  }

  return null;
}

function describeBridgeActivationFailure(
  status: BridgeStatus,
  channels: LocalServiceChannel[] | undefined,
): string | null {
  const statusReason = status.lastExitReason?.trim();
  if (statusReason) return statusReason;

  const preflightFailure = describeBridgeStartupPreflightFailure(channels);
  if (preflightFailure) return preflightFailure;

  const enabled = (channels || []).filter((channel) => channel.enabled !== false);
  if (enabled.length === 0) return null;

  const labels = enabled.map((channel) => channel.alias?.trim() || channel.id).join('、');
  return `没有任何通道适配器启动成功。请检查通道配置、凭据和日志。当前已启用通道：${labels}`;
}

async function waitForBridgeRunning(timeoutMs = 20_000): Promise<BridgeStatus> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const status = getBridgeStatus();
    if (status.running) return status;
    await sleep(500);
  }
  return getBridgeStatus();
}

async function waitForBridgeStartupTurn(timeoutMs = 20_000): Promise<BridgeStatus> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const status = getBridgeStatus();
    if (status.running) return status;

    const lock = readBridgeStartLock();
    if (!lock) return status;
    if (isBridgeStartLockStale(lock)) {
      releaseBridgeStartLock();
      return getBridgeStatus();
    }

    await sleep(300);
  }
  return getBridgeStatus();
}

async function waitForUiServer(timeoutMs = 15_000): Promise<UiServerStatus> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const status = getUiServerStatus();
    if (status.running) {
      try {
        const response = await fetch(`${getUiServerUrl(status.port)}/api/ping`);
        if (response.ok) return status;
      } catch {
        // server not ready yet
      }
    }
    await sleep(300);
  }
  return getUiServerStatus();
}

export async function startBridge(options: ServiceConfigOverrideOptions = {}): Promise<BridgeStatus> {
  ensureDirs();
  // Creating the startup projection runs config migrations. Do this before
  // the already-running fast path so `codelark start` still upgrades legacy config.
  const startup = startupProjectionFor(options);
  const config = startup.config;
  refreshBundledCodeLarkSkills();
  const current = getBridgeStatus();
  const extraAlivePids = getTrackedBridgePids(current)
    .filter((pid) => pid !== current.pid && isProcessAlive(pid));
  if (current.running && extraAlivePids.length === 0) return current;
  if (current.running && extraAlivePids.length > 0) {
    await stopBridge();
  }

  const preflightFailure = describeBridgeStartupPreflightFailure(config.channels);
  if (preflightFailure) {
    throw new Error(preflightFailure);
  }

  let startLockHeld = false;
  let lockState = tryAcquireBridgeStartLock();
  if (!lockState.acquired) {
    const status = await waitForBridgeStartupTurn();
    if (status.running) return status;

    lockState = tryAcquireBridgeStartLock();
    if (!lockState.acquired) {
      throw new Error(
        describeBridgeActivationFailure(status, config.channels)
        || `另一个桥接服务启动请求仍在进行中（PID: ${lockState.holderPid || 'unknown'}）。请稍后重试。`,
      );
    }
  }
  startLockHeld = true;

  try {
    const currentAfterLock = getBridgeStatus();
    const extraAlivePidsAfterLock = getTrackedBridgePids(currentAfterLock)
      .filter((pid) => pid !== currentAfterLock.pid && isProcessAlive(pid));
    if (currentAfterLock.running && extraAlivePidsAfterLock.length === 0) return currentAfterLock;
    if (currentAfterLock.running && extraAlivePidsAfterLock.length > 0) {
      await stopBridge();
    }

    const daemonEntry = path.join(packageRoot, 'dist', 'daemon.mjs');
    if (!fs.existsSync(daemonEntry)) {
      throw new Error(`Daemon bundle not found at ${daemonEntry}. Run npm run build first.`);
    }

    await warnIfLarkCliUserAuthMissing(config);

    const stdoutFd = fs.openSync(path.join(logsDir, 'bridge-launcher.out.log'), 'a');
    const stderrFd = fs.openSync(path.join(logsDir, 'bridge-launcher.err.log'), 'a');

    const child = spawn(process.execPath, [daemonEntry], {
      // packageRoot can be atomically replaced by npm while this daemon stays
      // alive. A long-lived service must not retain that release directory as
      // its process cwd.
      cwd: os.homedir(),
      detached: true,
      env: buildDaemonEnv(options),
      stdio: ['ignore', stdoutFd, stderrFd],
      ...WINDOWS_HIDE,
    });
    child.unref();

    const status = await waitForBridgeRunning();
    if (!status.running) {
      throw new Error(
        describeBridgeActivationFailure(status, config.channels)
        || 'Bridge failed to report running=true.',
      );
    }
    return status;
  } finally {
    if (startLockHeld) {
      releaseBridgeStartLock();
    }
  }
}

export async function stopBridge(): Promise<BridgeStatus> {
  const status = readJsonFile<BridgeStatus>(bridgeStatusFile, { running: false });
  const pids = getTrackedBridgePids(status).filter((pid) => isProcessAlive(pid));
  if (pids.length === 0) {
    clearBridgePidFile();
    clearStaleBridgeInstanceLock();
    return { ...getBridgeStatus(), running: false };
  }

  for (const pid of pids) {
    if (process.platform === 'win32') {
      await new Promise<void>((resolve) => {
        const killer = spawn('cmd', ['/c', 'taskkill', '/PID', String(pid), '/T', '/F'], {
          stdio: 'ignore',
          ...WINDOWS_HIDE,
        });
        killer.on('exit', () => resolve());
        killer.on('error', () => resolve());
      });
    } else {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        // ignore
      }
    }
  }

  const startedAt = Date.now();
  while (Date.now() - startedAt < 10_000) {
    if (pids.every((pid) => !isProcessAlive(pid))) {
      clearBridgePidFile();
      clearStaleBridgeInstanceLock();
      return getBridgeStatus();
    }
    await sleep(300);
  }

  // Escalate to SIGKILL on POSIX if a hung bridge ignored SIGTERM so a restart
  // never leaves the old daemon alive beside the new one.
  if (process.platform !== 'win32') {
    for (const pid of pids) {
      if (isProcessAlive(pid)) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // ignore
        }
      }
    }
    const killStartedAt = Date.now();
    while (Date.now() - killStartedAt < 3_000) {
      if (pids.every((pid) => !isProcessAlive(pid))) break;
      await sleep(150);
    }
  }

  clearBridgePidFile();
  clearStaleBridgeInstanceLock();
  return getBridgeStatus();
}

export const _testOnly = {
  collectTrackedBridgePids,
  resolveTrackedBridgePid,
  describeBridgeStartupPreflightFailure,
  describeBridgeActivationFailure,
  readBridgeStartLock,
  isBridgeStartLockStale,
  tryAcquireBridgeStartLock,
  releaseBridgeStartLock,
  readBridgeInstanceLock,
  releaseBridgeInstanceLock,
  clearStaleBridgeInstanceLock,
  buildDaemonEnv,
  buildUiServerEnv,
  loadStartupProjection,
  loadStartupConfig,
  warnIfLarkCliUserAuthMissing,
  primaryBridgeAutostartTaskName,
  buildBridgeAutostartStatusScript,
  buildInstallBridgeAutostartScript,
  buildUninstallBridgeAutostartScript,
};

export async function restartBridge(): Promise<BridgeStatus> {
  await stopBridge();
  return await startBridge();
}

export async function getBridgeAutostartStatus(): Promise<BridgeAutostartStatus> {
  const base: BridgeAutostartStatus = {
    supported: process.platform === 'win32',
    installed: false,
    enabled: false,
    mode: 'startup',
    taskName: primaryBridgeAutostartTaskName,
    runAsUser: process.platform === 'win32' ? getCurrentWindowsUser() : undefined,
    launcherPath: bridgeAutostartLauncherFile,
  };
  if (process.platform !== 'win32') {
    return {
      ...base,
      error: '当前只支持 Windows 自动启动。',
    };
  }

  try {
    const raw = await runPowerShell(buildBridgeAutostartStatusScript());
    return {
      ...base,
      ...parsePowerShellJson<BridgeAutostartStatus>(raw),
    };
  } catch (error) {
    return {
      ...base,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function installBridgeAutostart(password: string): Promise<BridgeAutostartStatus> {
  if (process.platform !== 'win32') {
    throw new Error('当前只支持 Windows 自动启动。');
  }
  if (!password) {
    throw new Error('当前 Windows 登录密码不能为空。');
  }

  await ensureWindowsAdminSession();

  const launcherPath = ensureBridgeAutostartLauncher();
  const user = getCurrentWindowsUser();
  await runPowerShell(buildInstallBridgeAutostartScript(launcherPath, user, password));
  return await getBridgeAutostartStatus();
}

export async function uninstallBridgeAutostart(): Promise<BridgeAutostartStatus> {
  if (process.platform !== 'win32') {
    return await getBridgeAutostartStatus();
  }

  await ensureWindowsAdminSession();

  await runPowerShell(buildUninstallBridgeAutostartScript());
  try {
    if (fs.existsSync(bridgeAutostartLauncherFile)) {
      fs.unlinkSync(bridgeAutostartLauncherFile);
    }
  } catch {
    // ignore launcher cleanup failure
  }
  return await getBridgeAutostartStatus();
}

export async function uninstallCodelarkPackage(): Promise<PackageUninstallResult> {
  const autostartBefore = await getBridgeAutostartStatus();
  if (process.platform === 'win32' && autostartBefore.installed) {
    await ensureWindowsAdminSession();
  }

  const ui = await stopUiServer();
  const bridge = await stopBridge();
  const autostart = autostartBefore.installed
    ? await uninstallBridgeAutostart()
    : autostartBefore;

  if (autostart.installed) {
    throw new Error(`未能删除开机自启动任务 ${autostart.taskName}，已取消 npm 全局卸载。`);
  }

  const launch = await launchDeferredGlobalNpmUninstall();
  return {
    ui,
    bridge,
    autostart,
    npmCommand: launch.npmCommand,
    logPath: launch.logPath,
    scheduled: true,
  };
}

export function getBridgeLogs(lines = 200): string {
  ensureDirs();
  const filePath = path.join(logsDir, 'bridge.log');
  if (!fs.existsSync(filePath)) return '';
  const all = fs.readFileSync(filePath, 'utf-8').split(/\r?\n/);
  return all.slice(Math.max(0, all.length - lines)).join('\n');
}

export async function ensureUiServerRunning(options: ServiceConfigOverrideOptions = {}): Promise<UiServerStatus> {
  ensureDirs();
  const current = getUiServerStatus();
  if (current.running) return current;

  const serverEntry = path.join(packageRoot, 'dist', 'ui-server.mjs');
  if (!fs.existsSync(serverEntry)) {
    throw new Error(`UI server bundle not found at ${serverEntry}. Run npm run build first.`);
  }

  const stdoutFd = fs.openSync(path.join(logsDir, 'ui-server.out.log'), 'a');
  const stderrFd = fs.openSync(path.join(logsDir, 'ui-server.err.log'), 'a');

  const child = spawn(process.execPath, [serverEntry], {
    // Keep the UI alive across atomic npm package replacement as well.
    cwd: os.homedir(),
    detached: true,
    env: buildUiServerEnv(options),
    stdio: ['ignore', stdoutFd, stderrFd],
    ...WINDOWS_HIDE,
  });
  child.unref();

  const status = await waitForUiServer();
  if (!status.running) {
    throw new Error('UI server failed to start.');
  }
  return status;
}

export async function stopUiServer(): Promise<UiServerStatus> {
  const status = getUiServerStatus();
  if (!status.pid || !isProcessAlive(status.pid)) {
    const next = { ...status, running: false };
    writeUiServerStatus(next);
    return next;
  }

  if (process.platform === 'win32') {
    await new Promise<void>((resolve) => {
      const killer = spawn('cmd', ['/c', 'taskkill', '/PID', String(status.pid), '/T', '/F'], {
        stdio: 'ignore',
        ...WINDOWS_HIDE,
      });
      killer.on('exit', () => resolve());
      killer.on('error', () => resolve());
    });
  } else {
    try {
      process.kill(status.pid, 'SIGTERM');
    } catch {
      // ignore
    }
  }

  const startedAt = Date.now();
  while (Date.now() - startedAt < 10_000) {
    if (!isProcessAlive(status.pid)) {
      const next = { ...getUiServerStatus(), running: false };
      writeUiServerStatus(next);
      return next;
    }
    await sleep(300);
  }

  const next = { ...getUiServerStatus(), running: isProcessAlive(status.pid) };
  writeUiServerStatus(next);
  return next;
}

export function writeUiServerStatus(status: UiServerStatus): void {
  ensureDirs();
  fs.writeFileSync(uiStatusFile, JSON.stringify(status, null, 2), 'utf-8');
}

export type CodexIntegrationInstallMethod = 'junction' | 'copy' | 'updated';
export type ExternalSkillInstallMethod = 'npx';

export interface CodexIntegrationSkillInstallResult {
  name: string;
  targetDir: string;
  method: CodexIntegrationInstallMethod;
}

export interface ExternalSkillInstallResult {
  name: string;
  command: string;
  args: string[];
  method: ExternalSkillInstallMethod;
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

export interface CodexIntegrationInstallResult extends CodexIntegrationSkillInstallResult {
  skills: CodexIntegrationSkillInstallResult[];
  externalSkills: ExternalSkillInstallResult[];
}

export interface BundledCodexSkill {
  name: string;
  label: string;
  description: string;
  sourceDir: string;
  linkPackageRoot?: boolean;
}

export interface InstallCodexIntegrationOptions {
  skillNames?: string[];
  externalSkillRunner?: (command: string, args: string[]) => Promise<ExternalSkillInstallResult>;
  skipExternalSkills?: boolean;
}

export const BUNDLED_CODEX_SKILLS: BundledCodexSkill[] = [
  {
    name: PRIMARY_CODEX_SKILL_NAME,
    label: 'CodeLark 统一能力',
    description: '发送飞书消息与附件、问题卡片、自动化卡片，以及向其他 CodeLark Agent 输入消息。',
    sourceDir: path.join(packageRoot, 'skills', PRIMARY_CODEX_SKILL_NAME),
  },
  {
    name: 'codelark-urgent',
    label: 'CodeLark 权限审批加急',
    description: '发现需要用户审批权限或阻塞确认时，通过带限流的 codelark urgent 命令行发飞书加急提醒。',
    sourceDir: path.join(packageRoot, 'skills', 'codelark-urgent'),
  },
  {
    name: 'condition-monitor',
    label: 'Condition Monitor',
    description: '外部条件满足时向指定 CodeLark 群聊或 Agent 只发送一次消息。',
    sourceDir: path.join(packageRoot, 'skills', 'condition-monitor'),
  },
];

export interface ExternalSkillDefinition {
  name: string;
  label: string;
  description: string;
  command: string;
  args: string[];
}

function npxCommand(): string {
  const name = process.platform === 'win32' ? 'npx.cmd' : 'npx';
  const besideNode = path.join(path.dirname(process.execPath), name);
  return fs.existsSync(besideNode) ? besideNode : name;
}

export const OFFICIAL_LARK_DOC_SKILL: ExternalSkillDefinition = {
  name: 'lark-doc',
  label: '官方 Lark 文档 Skill',
  description: '使用 Lark 官方 skills 包提供的 lark-doc。',
  command: npxCommand(),
  args: ['skills', 'add', 'larksuite/cli', '-s', 'lark-doc', '-y', '-g', '-a', 'claude-code'],
};

export const INSTALLABLE_SKILLS = [
  ...BUNDLED_CODEX_SKILLS,
  OFFICIAL_LARK_DOC_SKILL,
] as const;

const REQUIRED_CODEX_SKILL_NAMES = [
  PRIMARY_CODEX_SKILL_NAME,
  'codelark-urgent',
  'condition-monitor',
] as const;

const LEGACY_CODELARK_SKILL_NAMES = ['codelark-question', 'codelark-auto'] as const;

function codexHomeDir(): string {
  return process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
}

function copySkillSource(sourceDir: string, targetDir: string): void {
  fs.cpSync(sourceDir, targetDir, {
    recursive: true,
    filter: (source) => {
      const relative = path.relative(sourceDir, source);
      if (!relative) return true;
      if (relative === '.git' || relative.startsWith(`.git${path.sep}`)) return false;
      if (relative === 'node_modules' || relative.startsWith(`node_modules${path.sep}`)) return false;
      return true;
    },
  });
}

function installBundledCodexSkill(skill: BundledCodexSkill): CodexIntegrationSkillInstallResult {
  const skillFile = path.join(skill.sourceDir, 'SKILL.md');
  if (!fs.existsSync(skillFile)) {
    throw new Error(`SKILL.md not found at ${skillFile}`);
  }

  const skillsDir = path.join(codexHomeDir(), 'skills');
  const targetDir = path.join(skillsDir, skill.name);
  fs.mkdirSync(skillsDir, { recursive: true });

  if (skill.linkPackageRoot) {
    if (fs.existsSync(path.join(targetDir, 'SKILL.md'))) {
      return { name: skill.name, targetDir, method: 'junction' };
    }
    try {
      fs.symlinkSync(skill.sourceDir, targetDir, process.platform === 'win32' ? 'junction' : 'dir');
      return { name: skill.name, targetDir, method: 'junction' };
    } catch {
      copySkillSource(skill.sourceDir, targetDir);
      return { name: skill.name, targetDir, method: 'copy' };
    }
  }

  const lockDir = path.join(skillsDir, `.${skill.name}.install.lock`);
  try {
    fs.mkdirSync(lockDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    let ownerPid = 0;
    try {
      ownerPid = Number(JSON.parse(fs.readFileSync(path.join(lockDir, 'owner.json'), 'utf8')).pid || 0);
    } catch { /* incomplete or stale lock */ }
    if (isProcessAlive(ownerPid)) throw new Error(`CodeLark skill installation is already running (PID: ${ownerPid})`);
    fs.rmSync(lockDir, { recursive: true, force: true });
    fs.mkdirSync(lockDir);
  }
  const token = crypto.randomUUID();
  const temporaryDir = path.join(skillsDir, `.${skill.name}.install-${token}`);
  const backupDir = path.join(skillsDir, `.${skill.name}.backup-${token}`);
  try {
    fs.writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }));
    if (!fs.existsSync(targetDir)) {
      const recoverableBackup = fs.readdirSync(skillsDir)
        .filter((name) => name.startsWith(`.${skill.name}.backup-`))
        .map((name) => path.join(skillsDir, name))
        .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
      if (recoverableBackup) fs.renameSync(recoverableBackup, targetDir);
    }
    const existed = fs.existsSync(targetDir);
    copySkillSource(skill.sourceDir, temporaryDir);
    if (existed) fs.renameSync(targetDir, backupDir);
    fs.renameSync(temporaryDir, targetDir);
    if (existed) {
      try { fs.rmSync(backupDir, { recursive: true, force: true }); }
      catch { /* replacement succeeded; stale backup is recoverable cleanup debt */ }
    }
    return { name: skill.name, targetDir, method: existed ? 'updated' : 'copy' };
  } catch (error) {
    if (!fs.existsSync(targetDir) && fs.existsSync(backupDir)) fs.renameSync(backupDir, targetDir);
    fs.rmSync(temporaryDir, { recursive: true, force: true });
    throw error;
  } finally {
    fs.rmSync(lockDir, { recursive: true, force: true });
  }
}

function removeLegacyCodeLarkSkills(): void {
  const skillsDir = path.join(codexHomeDir(), 'skills');
  for (const name of LEGACY_CODELARK_SKILL_NAMES) {
    fs.rmSync(path.join(skillsDir, name), { recursive: true, force: true });
  }
}

export function refreshBundledCodeLarkSkills(): void {
  try {
    for (const name of REQUIRED_CODEX_SKILL_NAMES) {
      const skill = BUNDLED_CODEX_SKILLS.find((candidate) => candidate.name === name);
      if (!skill) throw new Error(`Bundled CodeLark skill is unavailable: ${name}`);
      installBundledCodexSkill(skill);
    }
    removeLegacyCodeLarkSkills();
  } catch (error) {
    throw new Error(`CodeLark bundled skills could not be updated; startup is incomplete: ${error instanceof Error ? error.message : error}`, { cause: error });
  }
}

function runExternalSkillInstall(command: string, args: string[]): Promise<ExternalSkillInstallResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => { stdout += chunk; });
    child.stderr?.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (exitCode) => {
      const result: ExternalSkillInstallResult = {
        name: OFFICIAL_LARK_DOC_SKILL.name,
        command,
        args,
        method: 'npx',
        exitCode,
        stdout,
        stderr,
      };
      if (exitCode === 0) {
        resolve(result);
      } else {
        const message = stderr.trim() || stdout.trim() || `${command} exited with code ${exitCode}`;
        const error = new Error(`Official Lark skill install failed: ${message}`);
        Object.assign(error, { result });
        reject(error);
      }
    });
  });
}

export async function installCodexIntegration(options: InstallCodexIntegrationOptions = {}): Promise<CodexIntegrationInstallResult> {
  const selectedNames = options.skillNames || INSTALLABLE_SKILLS.map((skill) => skill.name);
  const knownNames = new Set(INSTALLABLE_SKILLS.map((skill) => skill.name));
  const unknownNames = selectedNames.filter((name) => !knownNames.has(name));
  if (unknownNames.length > 0) {
    throw new Error(`Unknown CodeLark skill(s): ${unknownNames.join(', ')}`);
  }
  if (selectedNames.length === 0) {
    throw new Error('At least one CodeLark skill must be selected for installation.');
  }

  const selectedNameSet = new Set(selectedNames);
  const skills = BUNDLED_CODEX_SKILLS
    .filter((skill) => selectedNameSet.has(skill.name))
    .map(installBundledCodexSkill);
  if (selectedNameSet.has(PRIMARY_CODEX_SKILL_NAME)) removeLegacyCodeLarkSkills();
  const externalSkills = selectedNameSet.has(OFFICIAL_LARK_DOC_SKILL.name) && !options.skipExternalSkills
    ? [await (options.externalSkillRunner || runExternalSkillInstall)(
      OFFICIAL_LARK_DOC_SKILL.command,
      OFFICIAL_LARK_DOC_SKILL.args,
    )]
    : [];
  const primary = skills[0];
  return {
    name: primary?.name || externalSkills[0]?.name || OFFICIAL_LARK_DOC_SKILL.name,
    targetDir: primary?.targetDir || '',
    method: primary?.method || 'copy',
    skills,
    externalSkills,
  };
}

export function isCodexIntegrationInstalled(): boolean {
  return REQUIRED_CODEX_SKILL_NAMES.every((name) => (
    fs.existsSync(path.join(codexHomeDir(), 'skills', name, 'SKILL.md'))
  ));
}

export function openBrowser(url: string): void {
  if (process.platform === 'win32') {
    const child = spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', ...WINDOWS_HIDE });
    child.on('error', () => {});
    child.unref();
    return;
  }
  if (process.platform === 'darwin') {
    const child = spawn('open', [url], { detached: true, stdio: 'ignore' });
    child.on('error', () => {});
    child.unref();
    return;
  }
  const child = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
  child.on('error', () => {});
  child.unref();
}
