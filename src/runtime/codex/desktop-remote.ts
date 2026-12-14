import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import {
  appServerCliUrl,
  appServerWebSocketUrl,
  codexApiKeyAuthConfigOverride,
  CodexAppServerClient,
  hasActiveCodexServerTurns,
  parseCodexCliVersion,
  parseCodexServerVersion,
} from './app-server-client.js';
import { buildShellSnapshotContent } from './shell-snapshot.js';

const execFileAsync = promisify(execFile);
const LABEL = 'dev.codelark.codex-app-server';
const DESKTOP_URL_ENV = 'CODEX_APP_SERVER_WS_URL';

export type CodexDesktopRemoteSyncPolicy = 'preserve-running' | 'restart-stale';

export interface CodexDesktopRemoteDrift {
  endpoint: string;
  stale: boolean;
  runningVersion?: string;
  installedVersion?: string;
  executableChanged: boolean;
}

export interface CodexDesktopRemote {
  endpoint: string;
  managed: boolean;
  desktopEnvironmentChanged: boolean;
  serverRestarted?: boolean;
  staleDrift?: CodexDesktopRemoteDrift;
}

export interface DesktopRemoteProbeResult {
  codexHome?: string;
  userAgent?: string;
}

export interface DesktopRemoteOptions {
  executable: string;
  env: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  home?: string;
  run?: (file: string, args: string[]) => Promise<string>;
  probe?: (endpoint: string, codexHome: string) => Promise<void | DesktopRemoteProbeResult>;
  hasActiveTurns?: (endpoint: string) => Promise<boolean>;
  syncPolicy?: CodexDesktopRemoteSyncPolicy;
  restartEvenIfActive?: boolean;
}

interface Installation {
  codexHome: string;
  executable: string;
  codexVersion?: string;
}

function quote(value: string): string { return `'${value.replace(/'/g, "'\\''")}'`; }
function xml(value: string): string {
  return value.replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c]!);
}

function locations(home: string) {
  const root = path.join(home, '.codelark', 'codex-desktop');
  return {
    root,
    metadata: path.join(root, 'installation.json'),
    disabled: path.join(root, 'disabled'),
    script: path.join(root, 'start.sh'),
    snapshot: path.join(root, 'environment.sh'),
    socket: path.join(root, 'app-server.sock'),
    plist: path.join(home, 'Library', 'LaunchAgents', `${LABEL}.plist`),
  };
}

export function codexDesktopRemoteEndpoint(home = os.homedir()): string {
  return `unix://${locations(home).socket}`;
}

export function isCodexDesktopRemoteInstalled(home = os.homedir()): boolean {
  const files = locations(home);
  return fs.existsSync(files.metadata) && !fs.existsSync(files.disabled);
}

async function probe(endpoint: string, codexHome: string): Promise<DesktopRemoteProbeResult> {
  const client = await CodexAppServerClient.connect(endpoint, 2_000);
  try {
    const actualHome = client.serverInfo.codexHome;
    const canonical = (value: string) => { try { return fs.realpathSync(value); } catch { return path.resolve(value); } };
    if (!actualHome || canonical(actualHome) !== canonical(codexHome)) {
      throw new Error('Desktop 后端的 CODEX_HOME 与当前 Bridge 不一致，无法共享本地会话记录。');
    }
    await client.request('thread/loaded/list');
    return { codexHome: actualHome, userAgent: client.serverInfo.userAgent };
  } finally { client.close(); }
}

function runner(env: NodeJS.ProcessEnv) {
  return async (file: string, args: string[]): Promise<string> => {
    const result = await execFileAsync(file, args, { env, timeout: 15_000, maxBuffer: 1024 * 1024 });
    return result.stdout.trim();
  };
}

async function launchctlValue(run: ReturnType<typeof runner>, name: string): Promise<string> {
  return run('/bin/launchctl', ['getenv', name]).catch(() => '');
}

async function findDesktop(home: string, run: ReturnType<typeof runner>): Promise<boolean> {
  const candidates = [
    '/Applications/Codex.app', path.join(home, 'Applications', 'Codex.app'),
    '/Applications/ChatGPT.app', path.join(home, 'Applications', 'ChatGPT.app'),
  ];
  const indexed = await run('/usr/bin/mdfind', ["kMDItemCFBundleIdentifier == 'com.openai.codex'"]).catch(() => '');
  candidates.push(...indexed.split('\n').filter(Boolean));
  for (const app of new Set(candidates)) {
    if (!fs.existsSync(path.join(app, 'Contents', 'Info.plist'))) continue;
    const id = await run('/usr/bin/plutil', [
      '-extract', 'CFBundleIdentifier', 'raw', '-o', '-', path.join(app, 'Contents', 'Info.plist'),
    ]).catch(() => '');
    if (id === 'com.openai.codex') return true;
  }
  return false;
}

export function validateLocalEndpoint(endpoint: string): void {
  if (appServerCliUrl(endpoint).startsWith('unix:///')) return;
  const url = new URL(endpoint);
  if (['ws:', 'wss:'].includes(url.protocol) && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)) return;
  throw new Error('Desktop 的 app-server 地址不是本机地址，未自动连接。');
}

/** Persist only the backend's environment, without a particular Bridge/chat identity. */
function backendEnvironment(env: NodeJS.ProcessEnv, codexHome: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || /^(?:CODELARK_|LARK_|FEISHU_|TMUX(?:_|$)|CODEX_(?:THREAD|TURN|APP_SERVER)_|CODEX_INTERNAL_|PWD$|OLDPWD$|SHLVL$|_$)/.test(key)) continue;
    result[key] = value;
  }
  result.CODEX_HOME = codexHome;
  result.GIT_TERMINAL_PROMPT = '0';
  return result;
}

function writeAtomic(root: string, targetPath: string, content: string, mode: number, prefix: string): void {
  const stage = fs.mkdtempSync(path.join(root, prefix));
  try {
    const staged = path.join(stage, path.basename(targetPath));
    fs.writeFileSync(staged, content, { mode });
    fs.renameSync(staged, targetPath);
  } finally { fs.rmSync(stage, { recursive: true, force: true }); }
}

function buildStartScript(
  files: ReturnType<typeof locations>,
  options: DesktopRemoteOptions,
  wsUrl: string,
  codexVersion?: string,
): string {
  const args = ['-c', 'features.code_mode_host=true'];
  if (options.env.CODELARK_CODEX_BASE_URL) args.push('-c', `openai_base_url=${JSON.stringify(options.env.CODELARK_CODEX_BASE_URL)}`);
  if (options.env.CODEX_API_KEY || options.env.OPENAI_API_KEY) args.push('-c', codexApiKeyAuthConfigOverride(codexVersion));
  args.push('app-server', '--listen', `unix://${files.socket}`);
  const execDir = path.isAbsolute(options.executable) ? path.dirname(options.executable) : undefined;
  const pathLine = execDir ? `PATH=${quote(execDir)}:"$PATH"\nexport PATH\n` : '';
  return [
    '#!/bin/sh', 'set -eu',
    `test ! -f ${quote(files.disabled)} || exit 0`,
    `. ${quote(files.snapshot)}`,
    // Re-established each login; no dependency on the Bridge or its temporary snapshot.
    `${pathLine}/bin/launchctl setenv ${DESKTOP_URL_ENV} ${quote(wsUrl)}`,
    `exec ${[options.executable, ...args].map(quote).join(' ')}`, '',
  ].join('\n');
}

function buildInstallation(codexHome: string, executable: string, codexVersion?: string): Installation {
  return codexVersion ? { codexHome, executable, codexVersion } : { codexHome, executable };
}

function installFiles(home: string, options: DesktopRemoteOptions, codexHome: string, codexVersion?: string): Installation {
  const files = locations(home);
  if (fs.existsSync(files.metadata)) return JSON.parse(fs.readFileSync(files.metadata, 'utf8')) as Installation;
  // Rename publishes the complete private directory atomically, also across Bridge instances.
  fs.mkdirSync(path.dirname(files.root), { recursive: true });
  const stage = fs.mkdtempSync(`${files.root}-install-`);
  fs.chmodSync(stage, 0o700);
  const installation = buildInstallation(codexHome, options.executable, codexVersion);
  const wsUrl = appServerWebSocketUrl(`unix://${files.socket}`);
  try {
    fs.writeFileSync(path.join(stage, 'installation.json'), JSON.stringify(installation), { mode: 0o600 });
    fs.writeFileSync(path.join(stage, 'environment.sh'), buildShellSnapshotContent('sh', backendEnvironment(options.env, codexHome)), { mode: 0o600 });
    fs.writeFileSync(path.join(stage, 'start.sh'), buildStartScript(files, options, wsUrl, codexVersion), { mode: 0o700 });
    try { fs.renameSync(stage, files.root); } catch (error) {
      if (!fs.existsSync(files.metadata)) throw error;
    }
  } finally { fs.rmSync(stage, { recursive: true, force: true }); }
  return JSON.parse(fs.readFileSync(files.metadata, 'utf8')) as Installation;
}

const remoteLocks = new Map<string, Promise<unknown>>();
function withDesktopLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = remoteLocks.get(key) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(fn);
  const tail = next.then(() => undefined, () => undefined);
  remoteLocks.set(key, tail);
  void tail.finally(() => {
    if (remoteLocks.get(key) === tail) remoteLocks.delete(key);
  });
  return next;
}

function isUnavailableError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException)?.code;
  return code === 'ENOENT' || code === 'ECONNREFUSED';
}

async function restartLaunchAgent(
  run: (file: string, args: string[]) => Promise<string>,
  domain: string,
  plist: string,
): Promise<void> {
  const target = `${domain}/${LABEL}`;
  try {
    await run('/bin/launchctl', ['kickstart', '-k', target]);
  } catch {
    try { await run('/bin/launchctl', ['bootout', target]); } catch { /* ignore */ }
    try { await run('/bin/launchctl', ['bootstrap', domain, plist]); } catch (error) {
      try { await run('/bin/launchctl', ['print', target]); } catch { throw error; }
    }
  }
}

function installPlist(home: string): void {
  const files = locations(home);
  const content = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${LABEL}</string>
<key>ProgramArguments</key><array><string>/bin/sh</string><string>${xml(files.script)}</string></array>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>10</integer>
<key>WorkingDirectory</key><string>${xml(home)}</string>
<key>StandardOutPath</key><string>${xml(path.join(files.root, 'app-server.log'))}</string>
<key>StandardErrorPath</key><string>${xml(path.join(files.root, 'app-server.log'))}</string>
</dict></plist>\n`;
  fs.mkdirSync(path.dirname(files.plist), { recursive: true });
  if (fs.existsSync(files.plist)) {
    if (fs.readFileSync(files.plist, 'utf8') !== content) throw new Error('已有同名 LaunchAgent 配置，未覆盖。');
    return;
  }
  try { fs.writeFileSync(files.plist, content, { flag: 'wx', mode: 0o600 }); } catch (error) {
    if (!fs.existsSync(files.plist) || fs.readFileSync(files.plist, 'utf8') !== content) throw error;
  }
}

export async function prepareCodexDesktopRemote(options: DesktopRemoteOptions): Promise<CodexDesktopRemote | undefined> {
  if ((options.platform ?? process.platform) !== 'darwin' || options.env.CODELARK_CODEX_DESKTOP_REMOTE === '0') return;
  const home = options.home ?? os.homedir();
  const files = locations(home);
  if (fs.existsSync(files.disabled)) return;
  const run = options.run ?? runner(options.env);
  const check = options.probe ?? probe;
  if (!await findDesktop(home, run)) return;
  if (options.env.CODEX_APP_SERVER_FORCE_CLI === '1' || await launchctlValue(run, 'CODEX_APP_SERVER_FORCE_CLI') === '1') return;
  const help = await run(options.executable, ['--help']);
  if (!help.includes('--remote')) return; // old installations retain the legacy execution adapter

  const ownEndpoint = `unix://${files.socket}`;
  const codexHome = path.resolve(options.env.CODEX_HOME || path.join(home, '.codex'));
  const desktopUrl = await launchctlValue(run, DESKTOP_URL_ENV);
  const inheritedUrl = options.env[DESKTOP_URL_ENV]?.trim();
  if (desktopUrl && inheritedUrl && appServerCliUrl(desktopUrl) !== appServerCliUrl(inheritedUrl)) {
    throw new Error('Bridge 与 macOS 的 Desktop app-server 地址不一致，未创建另一个后端。');
  }
  const configuredUrl = desktopUrl || inheritedUrl;
  if (configuredUrl && appServerCliUrl(configuredUrl) !== ownEndpoint) {
    validateLocalEndpoint(configuredUrl);
    await check(configuredUrl, codexHome);
    return { endpoint: appServerCliUrl(configuredUrl), managed: false, desktopEnvironmentChanged: false };
  }

  // ws+unix does not decode escaped socket names; macOS also caps Unix socket paths at 104 bytes.
  if (Buffer.byteLength(files.socket) >= 104 || /[\s%:?#]/.test(files.socket)) {
    throw new Error('当前用户目录无法用于 Codex Desktop 的 Unix socket（路径过长或含 URL 特殊字符）。');
  }
  const serverHelp = await run(options.executable, ['app-server', '--help']);
  if (!serverHelp.includes('unix://')) return;

  return withDesktopLock(files.root, async () => {
    const installedVersion = parseCodexCliVersion(await run(options.executable, ['--version']).catch(() => ''));
    const alreadyInstalled = fs.existsSync(files.metadata);
    const installation = installFiles(home, options, codexHome, installedVersion);
    if (installation.codexHome !== codexHome) {
      throw new Error('共享 app-server 使用另一份 CODEX_HOME；未覆盖已有 Desktop 会话环境。');
    }
    const wsUrl = appServerWebSocketUrl(ownEndpoint);
    // Upgrade only our old URL spelling; retain the original backend executable and snapshot.
    const startup = fs.readFileSync(files.script, 'utf8');
    const oldAddress = quote(`ws+unix://${files.socket}:/`);
    const updated = startup.replace(`/bin/launchctl setenv ${DESKTOP_URL_ENV} ${oldAddress}`,
      `/bin/launchctl setenv ${DESKTOP_URL_ENV} ${quote(wsUrl)}`);
    if (updated !== startup) {
      writeAtomic(files.root, files.script, updated, 0o700, 'startup-upgrade-');
    }
    const syncFilesToCurrentExecutable = () => {
      const nextInstallation = buildInstallation(codexHome, options.executable, installedVersion);
      writeAtomic(files.root, files.metadata, JSON.stringify(nextInstallation), 0o600, 'metadata-upgrade-');
      writeAtomic(files.root, files.script, buildStartScript(files, options, wsUrl, installedVersion), 0o700, 'startup-upgrade-');
    };

    const executableChanged = alreadyInstalled && installation.executable !== options.executable;
    const recordedVersionMismatch = Boolean(
      alreadyInstalled && installedVersion && installation.codexVersion && installation.codexVersion !== installedVersion,
    );

    installPlist(home);
    const domain = `gui/${os.userInfo().uid}`;
    let bootstrapped = false;
    try { await run('/bin/launchctl', ['print', `${domain}/${LABEL}`]); } catch {
      if (executableChanged || recordedVersionMismatch) syncFilesToCurrentExecutable();
      try { await run('/bin/launchctl', ['bootstrap', domain, files.plist]); bootstrapped = true; } catch (error) {
        // A concurrent Bridge may have installed this same complete service.
        try { await run('/bin/launchctl', ['print', `${domain}/${LABEL}`]); } catch { throw error; }
      }
    }

    let serverRestarted = false;
    let deferredDueToActiveTurns = false;
    let staleDrift: CodexDesktopRemoteDrift | undefined;
    let needsReadyPoll = bootstrapped;
    let requireVersionMatch = false;
    const syncPolicy = options.syncPolicy ?? 'preserve-running';

    if (!bootstrapped) {
      try {
        const probeResult = await check(ownEndpoint, codexHome);
        const runningVersion = parseCodexServerVersion(probeResult?.userAgent);
        const staleVersion = Boolean(
          installedVersion && (runningVersion ? runningVersion !== installedVersion : recordedVersionMismatch),
        );
        if (executableChanged || staleVersion) {
          const detectedDrift: CodexDesktopRemoteDrift = {
            endpoint: ownEndpoint,
            stale: true,
            ...(runningVersion ? { runningVersion } : {}),
            ...(installedVersion ? { installedVersion } : {}),
            executableChanged,
          };
          if (syncPolicy === 'restart-stale') {
            const active = options.restartEvenIfActive
              ? false
              : (options.hasActiveTurns
                  ? await options.hasActiveTurns(ownEndpoint)
                  : (!options.probe ? await hasActiveCodexServerTurns(ownEndpoint).catch(() => false) : false));
            if (active) {
              deferredDueToActiveTurns = true;
              staleDrift = detectedDrift;
              console.warn('[codex-desktop] 检测到 Codex CLI 已更新，但当前仍有活动轮次，暂缓重启共享 app-server。');
            } else {
              syncFilesToCurrentExecutable();
              await restartLaunchAgent(run, domain, files.plist);
              serverRestarted = true;
              needsReadyPoll = true;
              requireVersionMatch = Boolean(installedVersion && runningVersion);
            }
          } else {
            staleDrift = detectedDrift;
          }
        } else if (installedVersion && installation.codexVersion !== installedVersion) {
          writeAtomic(
            files.root,
            files.metadata,
            JSON.stringify(buildInstallation(codexHome, options.executable, installedVersion)),
            0o600,
            'metadata-upgrade-',
          );
        }
      } catch (error) {
        needsReadyPoll = true;
        if (isUnavailableError(error) && (executableChanged || recordedVersionMismatch)) {
          syncFilesToCurrentExecutable();
          await restartLaunchAgent(run, domain, files.plist);
          serverRestarted = true;
        }
      }
    }

    if (needsReadyPoll) {
      let lastError: unknown;
      for (let attempt = 0; attempt < 20; attempt += 1) {
        try {
          const probeResult = await check(ownEndpoint, codexHome);
          const runningVersion = parseCodexServerVersion(probeResult?.userAgent);
          if (requireVersionMatch && runningVersion && runningVersion !== installedVersion) {
            lastError = new Error(`共享 Codex app-server 仍在运行旧版本 ${runningVersion}，等待升级到 ${installedVersion}。`);
          } else {
            lastError = undefined;
            break;
          }
        } catch (error) { lastError = error; }
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      if (lastError) throw new Error(`共享 Codex app-server 未就绪；请查看 ${path.join(files.root, 'app-server.log')}。`, { cause: lastError });
      if (!deferredDueToActiveTurns && !staleDrift && installedVersion) {
        const currentMeta = JSON.parse(fs.readFileSync(files.metadata, 'utf8')) as Installation;
        if (currentMeta.executable !== options.executable || currentMeta.codexVersion !== installedVersion) {
          writeAtomic(
            files.root,
            files.metadata,
            JSON.stringify(buildInstallation(codexHome, options.executable, installedVersion)),
            0o600,
            'metadata-upgrade-',
          );
        }
      }
    }

    await run('/bin/launchctl', ['setenv', DESKTOP_URL_ENV, wsUrl]);
    if (await launchctlValue(run, DESKTOP_URL_ENV) !== wsUrl) throw new Error('macOS 未保存 Desktop app-server 地址。');
    return {
      endpoint: ownEndpoint,
      managed: true,
      desktopEnvironmentChanged: desktopUrl !== wsUrl,
      ...(serverRestarted ? { serverRestarted: true } : {}),
      ...(staleDrift ? { staleDrift } : {}),
    };
  });
}

export async function inspectCodexDesktopRemoteDrift(
  options: Pick<DesktopRemoteOptions, 'executable' | 'env' | 'platform' | 'home' | 'run' | 'probe'>,
): Promise<CodexDesktopRemoteDrift | undefined> {
  if ((options.platform ?? process.platform) !== 'darwin' || options.env.CODELARK_CODEX_DESKTOP_REMOTE === '0') {
    return undefined;
  }
  const home = options.home ?? os.homedir();
  const files = locations(home);
  if (fs.existsSync(files.disabled) || !fs.existsSync(files.metadata)) return undefined;
  let installation: Installation;
  try {
    installation = JSON.parse(fs.readFileSync(files.metadata, 'utf8')) as Installation;
  } catch {
    return undefined;
  }
  const ownEndpoint = `unix://${files.socket}`;
  const codexHome = path.resolve(options.env.CODEX_HOME || path.join(home, '.codex'));
  if (installation.codexHome !== codexHome) return undefined;
  const run = options.run ?? runner(options.env);
  const check = options.probe ?? probe;
  let probeResult: DesktopRemoteProbeResult | void;
  try {
    probeResult = await check(ownEndpoint, codexHome);
  } catch {
    return undefined;
  }
  const runningVersion = parseCodexServerVersion(probeResult?.userAgent);
  const installedVersion = parseCodexCliVersion(await run(options.executable, ['--version']).catch(() => ''));
  const executableChanged = installation.executable !== options.executable;
  const staleVersion = Boolean(
    installedVersion && (runningVersion ? runningVersion !== installedVersion : installation.codexVersion && installation.codexVersion !== installedVersion),
  );
  return {
    endpoint: ownEndpoint,
    stale: executableChanged || staleVersion,
    ...(runningVersion ? { runningVersion } : {}),
    ...(installedVersion ? { installedVersion } : {}),
    executableChanged,
  };
}

export function codexDesktopRemoteNotice(remote: CodexDesktopRemote): string {
  return '已检测到 Codex Desktop，新 tmux 已使用 --remote 连接共享 app-server。'
    + (remote.desktopEnvironmentChanged ? '已自动配置 Desktop 连接地址；如果 Desktop 已在运行，请退出后重新打开一次。以后无需手动设置。' : 'Desktop 可连接同一后端恢复此会话。');
}

/** Explicit CLI action: disable auto setup first, then unload only our own service. */
export async function disableCodexDesktopRemote(options: Pick<DesktopRemoteOptions, 'platform' | 'home' | 'run'> = {}): Promise<void> {
  if ((options.platform ?? process.platform) !== 'darwin') throw new Error('此命令仅支持 macOS。');
  const home = options.home ?? os.homedir();
  const files = locations(home);
  fs.mkdirSync(files.root, { recursive: true, mode: 0o700 });
  fs.writeFileSync(files.disabled, '', { mode: 0o600 });
  if (!fs.existsSync(files.metadata)) return;
  // Validate our persisted plist before targeting its launchd label.
  if (fs.existsSync(files.plist)) installPlist(home);
  const run = options.run ?? runner(process.env);
  const target = `gui/${os.userInfo().uid}/${LABEL}`;
  let loaded = false;
  try { await run('/bin/launchctl', ['print', target]); loaded = true; } catch { /* already stopped */ }
  if (loaded) await run('/bin/launchctl', ['bootout', target]);
  if (appServerCliUrl(await launchctlValue(run, DESKTOP_URL_ENV)) === `unix://${files.socket}`) {
    await run('/bin/launchctl', ['unsetenv', DESKTOP_URL_ENV]);
  }
  fs.rmSync(files.plist, { force: true });
}
