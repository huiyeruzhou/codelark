import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import * as p from '@clack/prompts';
import { registerApp } from '@larksuiteoapi/node-sdk';

import { feishuSetupUserAuthScopeArgument } from '../channels/feishu/permissions.js';
import { type ClaudeExecutable } from '../runtime/options.js';
import { CODELARK_HOME, DEFAULT_WORKSPACE_ROOT } from '../configuration/paths.js';
import {
  type FeishuChannelConfig,
  type FeishuSite,
} from '../channels/types.js';
import { normalizeFeishuSite } from '../channels/feishu/site.js';
import {
  buildFeishuBotChatAppLink,
  fetchFeishuBotIdentity,
} from '../channels/feishu/bot-identity.js';
import { createConfigService } from '../configuration/service.js';
import type { ConfigPatch, ConfigV2 } from '../configuration/schema.js';
import {
  INSTALLABLE_SKILLS,
  OFFICIAL_LARK_DOC_SKILL,
  installCodexIntegration,
  type CodexIntegrationInstallResult,
  type ExternalSkillInstallResult,
} from '../local-service/manager.js';
import { buildStandardLarkCliEnv } from '../shared/lark-cli-env.js';

const require = createRequire(import.meta.url);

export interface SetupOptions {
  reason?: 'first-run' | 'manual';
  cwd?: string;
  homeDir?: string;
}

export interface FeishuCredentials {
  appId: string;
  appSecret: string;
  site: FeishuSite;
  alias?: string;
  allowedUsers?: string[];
}

export interface RuntimeRecommendation {
  runtime: 'codex' | 'claude' | 'kimi' | 'cursor' | 'zcode' | 'doubao' | 'agy';
  claudeExecutable?: ClaudeExecutable;
  reason: string;
}

type SetupMode = 'existing' | 'qr' | 'manual';
type RuntimeChoice = 'codex' | 'ccr' | 'claude' | 'kimi' | 'cursor' | 'zcode' | 'doubao' | 'agy';
type LarkCliRunOptions = {
  homeDir?: string;
  input?: string;
  inheritStdio?: boolean;
  compactAuthOutput?: boolean;
  env?: NodeJS.ProcessEnv;
};
type TmuxPrerequisiteResult = 'available' | 'installed' | 'sdk-fallback';

function assertInteractiveTerminal(): void {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error('当前终端不支持交互输入，请在可交互终端中运行 `codelark setup`，或使用 `codelark run` 进入 Web 工作台配置。');
  }
}

function cancelIfNeeded<T>(value: T | symbol): T {
  if (p.isCancel(value)) {
    p.cancel('已取消配置。');
    process.exit(0);
  }
  return value;
}

export function recommendRuntime(homeDir = os.homedir()): RuntimeRecommendation {
  if (fs.existsSync(path.join(homeDir, '.codex'))) {
    return {
      runtime: 'codex',
      reason: '检测到 ~/.codex，默认使用 Codex。',
    };
  }
  if (fs.existsSync(path.join(homeDir, '.claude-code-router'))) {
    return {
      runtime: 'claude',
      claudeExecutable: 'ccr',
      reason: '检测到 ~/.claude-code-router，默认使用 Claude Code Router。',
    };
  }
  if (fs.existsSync(path.join(homeDir, '.claude-code')) || fs.existsSync(path.join(homeDir, '.claude'))) {
    return {
      runtime: 'claude',
      claudeExecutable: 'claude',
      reason: '检测到 Claude Code 配置，默认使用 Claude Code。',
    };
  }
  if (fs.existsSync(path.join(homeDir, '.kimi-code'))) {
    return {
      runtime: 'kimi',
      reason: '检测到 ~/.kimi-code，默认使用 Kimi Code。',
    };
  }
  if (fs.existsSync(path.join(homeDir, '.cursor'))) {
    return {
      runtime: 'cursor',
      reason: '检测到 ~/.cursor，默认使用 Cursor Agent。',
    };
  }
  if (fs.existsSync(path.join(homeDir, '.zcode'))) {
    return {
      runtime: 'zcode',
      reason: '检测到 ~/.zcode，默认使用 ZCode。',
    };
  }
  if (
    fs.existsSync(path.join(homeDir, '.doubao'))
    || fs.existsSync(path.join(homeDir, '.local', 'share', 'doubao_cli'))
  ) {
    return {
      runtime: 'doubao',
      reason: '检测到 Doubao CLI 配置，默认使用 Doubao CLI。',
    };
  }
  if (
    fs.existsSync(path.join(homeDir, '.local', 'bin', 'agy'))
    || fs.existsSync(path.join(homeDir, '.gemini', 'antigravity-cli'))
    || fs.existsSync(path.join(homeDir, '.antigravity'))
  ) {
    return {
      runtime: 'agy',
      reason: '检测到 Antigravity CLI (agy)，默认使用 Antigravity CLI。',
    };
  }
  return {
    runtime: 'claude',
    claudeExecutable: 'claude',
    reason: '未检测到 Codex、Claude Code Router、Kimi Code、Cursor Agent、ZCode、Doubao 或 Antigravity 配置，默认使用 Claude Code。',
  };
}

export function runtimeChoiceToConfig(choice: RuntimeChoice): NonNullable<ConfigPatch['runtime']> {
  if (choice === 'codex') return { agent: 'codex' };
  if (choice === 'kimi') return { agent: 'kimi', kimi: { provider: 'tmux' } };
  if (choice === 'cursor') return { agent: 'cursor', cursor: { provider: 'acp' } };
  if (choice === 'zcode') return { agent: 'zcode', zcode: { provider: 'tmux' } };
  if (choice === 'doubao') return { agent: 'doubao', doubao: { provider: 'acp' } };
  if (choice === 'agy') return { agent: 'agy', agy: { provider: 'acp' } };
  return {
    agent: 'claude',
    claude: {
      executable: choice === 'ccr' ? 'ccr' : 'claude',
      provider: 'tmux',
    },
  };
}

export function recommendedRuntimeChoice(recommendation: RuntimeRecommendation): RuntimeChoice {
  if (recommendation.runtime === 'codex') return 'codex';
  if (recommendation.runtime === 'kimi') return 'kimi';
  if (recommendation.runtime === 'cursor') return 'cursor';
  if (recommendation.runtime === 'zcode') return 'zcode';
  if (recommendation.runtime === 'doubao') return 'doubao';
  if (recommendation.runtime === 'agy') return 'agy';
  return recommendation.claudeExecutable === 'ccr' ? 'ccr' : 'claude';
}

export function buildSetupCompletionGuide(botChatUrl?: string): string[] {
  return [
    ...(botChatUrl ? ['机器人私聊：', `  ${botChatUrl}`, ''] : []),
    '开始使用：',
    '  1. 打开机器人私聊，发送 `/new` 新建聊天。',
    '  2. 直接发送普通内容，即可透传给当前 agent。',
    '  3. 需要发送特殊键时使用 `/tmux <C-c>`、`/tmux <Esc>` 或 `/tmux <Enter>`。',
    '  4. 卡住时发送 `/tmux-screen` 查看当前终端屏幕。',
    '  5. 仍无法判断时，把卡片标题栏的 Bridge ID 发给本地 Codex 排查。',
  ];
}

function splitAllowedUsers(value: string): string[] | undefined {
  const users = value.split(',').map((item) => item.trim()).filter(Boolean);
  return users.length > 0 ? users : undefined;
}

function buildFeishuChannel(config: ConfigV2, credentials: FeishuCredentials): ConfigV2['channels'][number] {
  const existing = (config.channels || []).find((channel) => channel.provider === 'feishu');
  if (!existing) {
    throw new Error('Setup config is missing the Feishu channel template from defaults.toml.');
  }
  return {
    id: existing.id,
    alias: credentials.alias || existing.alias || '飞书',
    provider: 'feishu',
    enabled: true,
    config: {
      ...existing.config,
      appId: credentials.appId,
      appSecret: credentials.appSecret,
      site: credentials.site,
      allowedUsers: credentials.allowedUsers ?? existing.config.allowedUsers,
      streamingEnabled: true,
      feedbackMarkdownEnabled: true,
    },
  };
}

export function buildSetupConfig(
  current: ConfigV2,
  credentials: FeishuCredentials,
  runtimeChoice: RuntimeChoice,
  workspaceRoot: string,
  options: { tmuxAvailable?: boolean } = {},
): ConfigV2 {
  const nextFeishu = buildFeishuChannel(current, credentials);
  const runtimeConfig = runtimeChoiceToConfig(runtimeChoice);
  const tmuxAvailable = options.tmuxAvailable !== false;
  return {
    ...current,
    runtime: {
      ...current.runtime,
      ...runtimeConfig,
      codex: {
        ...current.runtime.codex,
        provider: 'tmux',
      },
      claude: {
        ...current.runtime.claude,
        ...(runtimeConfig.claude || {}),
        provider: tmuxAvailable
          ? (runtimeConfig.claude?.provider || current.runtime.claude.provider || 'tmux')
          : 'sdk',
      },
      kimi: {
        ...current.runtime.kimi,
        ...(runtimeConfig.kimi || {}),
        provider: 'tmux',
      },
      cursor: {
        ...current.runtime.cursor,
        ...(runtimeConfig.cursor || {}),
        provider: runtimeConfig.cursor?.provider || current.runtime.cursor.provider || 'acp',
      },
      zcode: {
        ...current.runtime.zcode,
        ...(runtimeConfig.zcode || {}),
        model: runtimeConfig.zcode?.model ?? current.runtime.zcode.model,
        mode: runtimeConfig.zcode?.mode ?? current.runtime.zcode.mode,
        provider: 'tmux',
      },
      doubao: {
        ...current.runtime.doubao,
        ...(runtimeConfig.doubao || {}),
        model: runtimeConfig.doubao?.model ?? current.runtime.doubao.model,
        mode: runtimeConfig.doubao?.mode ?? current.runtime.doubao.mode,
        reasoningEffort: runtimeConfig.doubao?.reasoningEffort ?? current.runtime.doubao.reasoningEffort,
        provider: 'acp',
      },
      agy: {
        ...current.runtime.agy,
        ...(runtimeConfig.agy || {}),
        model: runtimeConfig.agy?.model ?? current.runtime.agy?.model ?? '',
        mode: runtimeConfig.agy?.mode ?? current.runtime.agy?.mode ?? 'normal',
        reasoningEffort: runtimeConfig.agy?.reasoningEffort ?? current.runtime.agy?.reasoningEffort ?? '',
        provider: 'acp',
      },
      acp: {
        ...current.runtime.acp,
        ...(runtimeConfig.acp || {}),
        agentId: runtimeConfig.acp?.agentId ?? current.runtime.acp?.agentId ?? '',
        model: runtimeConfig.acp?.model ?? current.runtime.acp?.model ?? '',
        mode: runtimeConfig.acp?.mode ?? current.runtime.acp?.mode ?? '',
        reasoningEffort: runtimeConfig.acp?.reasoningEffort ?? current.runtime.acp?.reasoningEffort ?? '',
        provider: 'acp',
      },
    },
    bridge: {
      ...current.bridge,
      defaultWorkspace: workspaceRoot,
    },
    channels: [
      nextFeishu,
      ...(current.channels || []).filter((channel) => channel.id !== nextFeishu.id),
    ],
  };
}

export function loadSetupConfig(codelarkHome = CODELARK_HOME): ConfigV2 {
  return createConfigService({ codelarkHome, env: {} }).snapshot().config;
}

function homeWritableSetupPatch(config: ConfigV2): ConfigPatch {
  return {
    schemaVersion: config.schemaVersion,
    runtime: config.runtime,
    bridge: config.bridge,
    channels: config.channels,
  };
}

export function saveSetupConfigToHomeToml(config: ConfigV2, codelarkHome = CODELARK_HOME): void {
  createConfigService({ codelarkHome, migrate: false })
    .replace({ kind: 'home' }, homeWritableSetupPatch(config));
}

function resolveLarkCliScript(): string {
  return require.resolve('@larksuite/cli/scripts/run.js');
}

function stripAnsi(text: string): string {
  return text
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b[PX^_].*?\x1b\\/gs, '')
    .replace(/\x1b[@-_]/g, '');
}

function trimUrlPunctuation(url: string): string {
  return url.replace(/[),.;\]}，。；）】]+$/u, '');
}

export interface TmuxInstallGuidance {
  title: string;
  lines: string[];
  steps: TmuxInstallStep[];
  commandDisplay: string;
}

export interface TmuxInstallStep {
  command: string;
  args: string[];
  display: string;
}

export type LinuxTmuxPackageManager = 'apt-get' | 'dnf' | 'yum' | 'pacman' | 'zypper' | 'apk';

interface TmuxInstallGuidanceOptions {
  linuxPackageManager?: LinuxTmuxPackageManager | null;
  useSudo?: boolean;
  homebrewAvailable?: boolean;
  architecture?: NodeJS.Architecture;
}

const HOMEBREW_INSTALL_SCRIPT = '$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)';

function installStep(command: string, args: string[], display?: string): TmuxInstallStep {
  return { command, args, display: display || [command, ...args].join(' ') };
}

function privilegedInstallStep(command: string, args: string[], useSudo: boolean): TmuxInstallStep {
  return useSudo
    ? installStep('sudo', [command, ...args])
    : installStep(command, args);
}

function linuxTmuxInstallSteps(
  packageManager: LinuxTmuxPackageManager,
  useSudo: boolean,
): TmuxInstallStep[] {
  switch (packageManager) {
    case 'apt-get':
      return [
        privilegedInstallStep('apt-get', ['update'], useSudo),
        privilegedInstallStep('apt-get', ['install', '-y', 'tmux'], useSudo),
      ];
    case 'dnf':
      return [privilegedInstallStep('dnf', ['install', '-y', 'tmux'], useSudo)];
    case 'yum':
      return [privilegedInstallStep('yum', ['install', '-y', 'tmux'], useSudo)];
    case 'pacman':
      return [privilegedInstallStep('pacman', ['-S', '--needed', '--noconfirm', 'tmux'], useSudo)];
    case 'zypper':
      return [privilegedInstallStep('zypper', ['--non-interactive', 'install', 'tmux'], useSudo)];
    case 'apk':
      return [privilegedInstallStep('apk', ['add', 'tmux'], useSudo)];
  }
}

export function buildTmuxInstallGuidance(
  platform: NodeJS.Platform = process.platform,
  options: TmuxInstallGuidanceOptions = {},
): TmuxInstallGuidance {
  if (platform === 'darwin') {
    const homebrewAvailable = options.homebrewAvailable !== false;
    const brewCommand = homebrewAvailable
      ? 'brew'
      : options.architecture === 'arm64'
        ? '/opt/homebrew/bin/brew'
        : '/usr/local/bin/brew';
    const steps = [
      ...(homebrewAvailable
        ? []
        : [installStep(
            '/bin/bash',
            ['-c', HOMEBREW_INSTALL_SCRIPT],
            `/bin/bash -c "${HOMEBREW_INSTALL_SCRIPT}"`,
          )]),
      installStep(brewCommand, ['install', 'tmux']),
    ];
    return {
      title: 'tmux 未安装',
      lines: [
        'CodeLark 默认使用 tmux provider，需要本机 PATH 中存在 tmux 命令。',
        homebrewAvailable
          ? '将使用当前 Homebrew 安装 tmux。'
          : '未检测到 Homebrew，将先运行 Homebrew 官方安装脚本，再安装 tmux。',
        '安装过程继承当前终端；Homebrew 需要系统权限时可正常输入 macOS 登录密码。',
        '安装完成后向导会再次检测 tmux 是否可用。',
      ],
      steps,
      commandDisplay: steps.map((step) => step.display).join('\n'),
    };
  }
  if (platform === 'win32') {
    const steps = [installStep('winget', [
      'install',
      'psmux',
      '--accept-package-agreements',
      '--accept-source-agreements',
    ])];
    return {
      title: 'tmux 未安装',
      lines: [
        'CodeLark 默认使用 tmux provider，需要本机 PATH 中存在 tmux 命令。',
        'Windows 请安装 psmux，它会提供兼容的 tmux.exe 命令：',
        'winget install psmux --accept-package-agreements --accept-source-agreements',
        '安装完成后向导会再次检测 tmux 是否可用；如果 PATH 尚未刷新，请重新打开 PowerShell / Windows Terminal 后再运行 codelark setup。',
      ],
      steps,
      commandDisplay: steps.map((step) => step.display).join('\n'),
    };
  }
  if (platform === 'linux') {
    const packageManager = options.linuxPackageManager === undefined
      ? 'apt-get'
      : options.linuxPackageManager;
    const useSudo = options.useSudo !== false;
    const steps = packageManager ? linuxTmuxInstallSteps(packageManager, useSudo) : [];
    return {
      title: 'tmux 未安装',
      lines: [
        'CodeLark 默认使用 tmux provider，需要本机 PATH 中存在 tmux 命令。',
        packageManager
          ? `检测到 Linux 包管理器：${packageManager}。`
          : '未识别当前 Linux 包管理器，请按发行版文档手动安装 tmux。',
        useSudo
          ? '安装命令会通过 sudo 继承当前终端，可正常输入登录密码。'
          : '当前进程以 root 身份运行，安装命令不会额外调用 sudo。',
        '安装完成后向导会再次检测 tmux 是否可用。',
      ],
      steps,
      commandDisplay: steps.length > 0
        ? steps.map((step) => step.display).join('\n')
        : '请手动使用当前发行版的包管理器安装 tmux',
    };
  }
  return {
    title: 'tmux 未安装',
    lines: [
      'CodeLark 默认使用 tmux provider，需要本机 PATH 中存在 tmux 命令。',
      '请使用当前系统的包管理器安装 tmux，并确认 tmux -V 可以正常执行。',
      '安装完成后请重新打开终端，再运行 codelark setup。',
    ],
    steps: [],
    commandDisplay: '请手动安装 tmux',
  };
}

async function isCommandAvailable(command: string, args: string[] = ['--version']): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const child = spawn(command, args, {
      stdio: 'ignore',
      shell: process.platform === 'win32',
    });
    child.on('error', () => resolve(false));
    child.on('exit', (code) => resolve(code === 0));
  });
}

export async function isTmuxCommandAvailable(): Promise<boolean> {
  return isCommandAvailable('tmux', ['-V']);
}

export async function detectLinuxTmuxPackageManager(
  available: (command: string) => Promise<boolean> = (command) => isCommandAvailable(command),
): Promise<LinuxTmuxPackageManager | null> {
  const candidates: LinuxTmuxPackageManager[] = ['apt-get', 'dnf', 'yum', 'pacman', 'zypper', 'apk'];
  for (const candidate of candidates) {
    if (await available(candidate)) return candidate;
  }
  return null;
}

async function resolveTmuxInstallGuidance(): Promise<TmuxInstallGuidance> {
  if (process.platform === 'linux') {
    return buildTmuxInstallGuidance('linux', {
      linuxPackageManager: await detectLinuxTmuxPackageManager(),
      useSudo: typeof process.getuid === 'function' ? process.getuid() !== 0 : true,
    });
  }
  if (process.platform === 'darwin') {
    return buildTmuxInstallGuidance('darwin', {
      homebrewAvailable: await isCommandAvailable('brew'),
      architecture: process.arch,
    });
  }
  return buildTmuxInstallGuidance();
}

export function shouldConfirmTmuxAutoInstall(platform: NodeJS.Platform = process.platform): boolean {
  return platform !== 'win32';
}

export function withTmuxPostInstallPath(
  platform: NodeJS.Platform,
  currentPath: string | undefined,
  localAppData: string | undefined,
): string {
  const value = currentPath || '';
  if (platform === 'darwin') {
    const entries = value.split(path.posix.delimiter).filter(Boolean);
    const candidates = ['/opt/homebrew/bin', '/usr/local/bin'];
    return [...candidates.filter((candidate) => !entries.includes(candidate)), ...entries].join(path.posix.delimiter);
  }
  if (platform === 'win32' && localAppData?.trim()) {
    const winGetLinks = path.win32.join(localAppData.trim(), 'Microsoft', 'WinGet', 'Links');
    const entries = value.split(path.win32.delimiter).filter(Boolean);
    if (entries.some((entry) => entry.toLowerCase() === winGetLinks.toLowerCase())) return value;
    return [winGetLinks, ...entries].join(path.win32.delimiter);
  }
  return value;
}

async function runTmuxInstallCommand(guidance: TmuxInstallGuidance): Promise<void> {
  if (guidance.steps.length === 0) {
    throw new Error(guidance.lines.join('\n'));
  }
  for (const step of guidance.steps) {
    p.note(`开始执行：${step.display}`, '安装 tmux');
    try {
      await new Promise<void>((resolve, reject) => {
        const child = spawn(step.command, step.args, {
          stdio: 'inherit',
          shell: false,
        });
        child.on('error', reject);
        child.on('exit', (code, signal) => {
          if (code === 0) {
            resolve();
            return;
          }
          reject(new Error(`退出状态：${signal || code}`));
        });
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error([
        `tmux 自动安装未完成：${step.display}`,
        detail,
        '可手动依次执行：',
        ...guidance.steps.map((item) => item.display),
      ].join('\n'), { cause: error });
    }
  }
}

async function promptTmuxPrerequisite(): Promise<TmuxPrerequisiteResult> {
  if (await isTmuxCommandAvailable()) return 'available';

  const guidance = await resolveTmuxInstallGuidance();
  p.note([
    ...guidance.lines,
    '',
    `即将执行：${guidance.commandDisplay}`,
  ].join('\n'), guidance.title);
  const shouldInstall = shouldConfirmTmuxAutoInstall()
    ? cancelIfNeeded(await p.confirm({
        message: '未检测到 tmux，是否现在自动安装？',
        initialValue: true,
      }))
    : true;
  if (!shouldInstall) {
    p.note(
      [
        '本次向导将继续完成配置；Codex 仍写入 runtime.codex.provider=tmux，app-server 可继续作为自动执行后端。',
        'Claude 默认 provider 将写为 runtime.claude.provider=sdk。',
        '安装 tmux 后，Codex 才能使用查看入口或兼容回退，Claude 也可通过 IM 命令 `/provider tmux` 切回 tmux。',
      ].join('\n'),
      '继续但暂不使用 tmux',
    );
    return 'sdk-fallback';
  }

  await runTmuxInstallCommand(guidance);
  process.env.PATH = withTmuxPostInstallPath(process.platform, process.env.PATH, process.env.LOCALAPPDATA);
  if (await isTmuxCommandAvailable()) {
    p.note('tmux 已安装并可执行。', 'tmux 已就绪');
    return 'installed';
  }
  throw new Error([
    'tmux 安装命令已执行，但当前终端仍检测不到 tmux。',
    '请重新打开终端后运行 `tmux -V` 检查 PATH，再重新运行 `codelark setup`。',
  ].join('\n'));
}

export function extractHttpUrlsFromText(text: string): string[] {
  const cleaned = stripAnsi(text);
  const urls = new Set<string>();
  for (const match of cleaned.matchAll(/https?:\/\/[^\s<>"'`]+/giu)) {
    const url = trimUrlPunctuation(match[0]);
    if (url) urls.add(url);
  }
  return [...urls];
}

export async function renderLarkCliUrlQr(url: string): Promise<string> {
  const script = resolveLarkCliScript();
  const qr = await new Promise<string>((resolve, reject) => {
    const child = spawn(process.execPath, [script, 'auth', 'qrcode', url, '--ascii'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => { stdout += chunk; });
    child.stderr?.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code, signal) => {
      if (code === 0) {
        resolve(stdout.trimEnd());
        return;
      }
      reject(new Error(`lark-cli auth qrcode 退出失败：${signal || code}${stderr ? `\n${stderr.trim()}` : ''}`));
    });
  });
  return [
    '',
    qr,
    '',
  ].join('\n');
}

interface AuthOutputFilterState {
  suppressAgentInstructions: boolean;
}

function filterAuthOutputLine(line: string, state: AuthOutputFilterState): string {
  if (line.includes('[AI agent]')) {
    state.suppressAgentInstructions = true;
    return '';
  }
  if (state.suppressAgentInstructions) {
    if (line.includes('等待用户授权...')) {
      state.suppressAgentInstructions = false;
      return '等待用户授权...';
    }
    return '';
  }
  if (/^\s*本次(?:请求|新授予) scopes:/u.test(line)) return '';
  if (/^可执行 `lark-cli auth status`/u.test(line)) return '';
  return line;
}

export function compactLarkCliAuthOutput(text: string): string {
  const state: AuthOutputFilterState = { suppressAgentInstructions: false };
  return text
    .split(/\r?\n/u)
    .map((line) => filterAuthOutputLine(line, state))
    .filter(Boolean)
    .join('\n');
}

async function runLarkCli(
  args: string[],
  options: LarkCliRunOptions = {},
): Promise<void> {
  const script = resolveLarkCliScript();
  const inheritStdio = options.inheritStdio !== false;
  const env = buildStandardLarkCliEnv({
    ...process.env,
    ...(options.env || {}),
  });
  if (options.homeDir) {
    env.HOME = options.homeDir;
    env.USERPROFILE = options.homeDir;
    env.XDG_DATA_HOME = path.join(options.homeDir, '.local', 'share');
  }
  await new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], {
      stdio: [
        inheritStdio && options.input === undefined ? 'inherit' : 'pipe',
        'pipe',
        'pipe',
      ],
      env,
    });
    let stderr = '';
    const outputFilters = new Map<NodeJS.WriteStream, {
      pending: string;
      state: AuthOutputFilterState;
    }>();
    if (options.input !== undefined && child.stdin) {
      child.stdin.end(options.input);
    }
    const handleOutput = (chunk: Buffer, stream: NodeJS.WriteStream) => {
      const text = chunk.toString();
      if (!inheritStdio) return;
      if (!options.compactAuthOutput) {
        stream.write(chunk);
        return;
      }
      const current = outputFilters.get(stream) || {
        pending: '',
        state: { suppressAgentInstructions: false },
      };
      current.pending += text;
      const lines = current.pending.split(/\r?\n/u);
      current.pending = lines.pop() || '';
      for (const line of lines) {
        const filtered = filterAuthOutputLine(line, current.state);
        if (filtered) stream.write(`${filtered}\n`);
      }
      outputFilters.set(stream, current);
    };
    child.stdout?.on('data', (chunk: Buffer) => {
      handleOutput(chunk, process.stdout);
    });
    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk);
      handleOutput(chunk, process.stderr);
    });
    child.on('error', reject);
    child.on('exit', (code, signal) => {
      for (const [stream, filter] of outputFilters) {
        const filtered = filterAuthOutputLine(filter.pending, filter.state);
        if (filtered) stream.write(filtered);
      }
      if (code === 0) {
        resolve();
        return;
      }
      reject(new Error(`lark-cli ${args.join(' ')} 退出失败：${signal || code}${stderr ? `\n${stderr.trim()}` : ''}`));
    });
  });
}

async function hasCodeLarkUserAuthorization(): Promise<boolean> {
  try {
    await runLarkCli(
      [
        'auth',
        'check',
        '--scope',
        feishuSetupUserAuthScopeArgument(),
      ],
      { inheritStdio: false },
    );
    return true;
  } catch {
    return false;
  }
}

async function ensureCodeLarkUserAuthorization(): Promise<void> {
  if (await hasCodeLarkUserAuthorization()) {
    p.note(
      '检测到全局 lark-cli（~/.lark-cli）已经包含 doc-to-chat 所需用户授权，本次 setup 不会重复打开授权页面。',
      '飞书权限已就绪',
    );
    return;
  }

  p.note(
    [
      '接下来会对全局 lark-cli 环境（~/.lark-cli）发起用户授权扫码流程。',
      '授权只会追加到全局环境当前绑定的 App；CodeLark 不会执行 config init、rebind 或覆盖 App 配置。',
      `Scope：${feishuSetupUserAuthScopeArgument()}`,
    ].join('\n'),
    '飞书权限申请',
  );
  await runLarkCli(
    [
      'auth',
      'login',
      '--recommend',
      '--scope',
      feishuSetupUserAuthScopeArgument(),
    ],
    { compactAuthOutput: true },
  );
  if (!(await hasCodeLarkUserAuthorization())) {
    throw new Error(
      [
        '飞书用户授权流程已结束，但全局 lark-cli 仍未通过权限检查。',
        '这通常表示授权写入了其他 App，或当前进程无法读取 lark-cli keychain。',
        '请重新运行 setup；如果仍失败，请先在交互式终端运行 lark-cli config keychain-downgrade 后再重试。',
        '也可以手动运行 lark-cli auth status 检查全局环境的 App 绑定与登录状态。',
      ].join('\n'),
    );
  }
}

function existingFeishuCredentials(current?: FeishuChannelConfig): FeishuCredentials | null {
  const appId = current?.appId?.trim();
  const appSecret = current?.appSecret?.trim();
  if (!appId || !appSecret) return null;
  return {
    appId,
    appSecret,
    site: normalizeFeishuSite(current?.site),
    alias: '飞书',
    allowedUsers: current?.allowedUsers,
  };
}

async function selectSetupMode(hasExistingCodeLarkConfig: boolean): Promise<SetupMode> {
  const options: Array<{ value: SetupMode; label: string; hint: string }> = [
    ...(hasExistingCodeLarkConfig
      ? [{
          value: 'existing' as const,
          label: '使用现有 CodeLark 配置',
          hint: '从 ~/.codelark/config.toml 加载，不读取 ~/.lark-cli',
        }]
      : []),
    {
      value: 'qr',
      label: '扫码创建新的机器人配置',
      hint: '通过开放平台扫码创建 App，不读取用户 HOME 下的 .lark-cli',
    },
    {
      value: 'manual',
      label: '手动粘贴 App ID / Secret',
      hint: '已有飞书开放平台机器人凭据时使用',
    },
  ];
  return cancelIfNeeded(await p.select<SetupMode>({
    message: '选择飞书机器人配置方式',
    initialValue: hasExistingCodeLarkConfig ? 'existing' : 'qr',
    options,
  }));
}

async function scanNewBotCredentials(): Promise<FeishuCredentials> {
  p.note(
    [
      '接下来会打开扫码创建流程。',
      'App ID / App Secret 直接来自开放平台扫码创建结果，不读取用户 HOME 下的 ~/.lark-cli。',
      '请按终端中的链接或二维码完成授权；命令结束后会回到 CodeLark 向导。',
    ].join('\n'),
    '扫码创建',
  );
  const result = await registerApp({
    source: 'codelark',
    onQRCodeReady: async (info) => {
      const minutes = Math.max(1, Math.round(info.expireIn / 60));
      const qr = await renderLarkCliUrlQr(info.url);
      process.stdout.write([
        '',
        '请用飞书/Lark App 扫描以下二维码完成应用创建：',
        `二维码有效期：约 ${minutes} 分钟`,
        `也可以直接打开：${info.url}`,
        qr.trimEnd(),
        '',
      ].join('\n'));
    },
    onStatusChange: (info) => {
      if (info.status === 'domain_switched') {
        console.log('识别到国际版租户，已切换到 larksuite.com。');
      } else if (info.status === 'slow_down') {
        console.log('扫码状态轮询已自动降速。');
      }
    },
  });
  const site = normalizeFeishuSite(result.user_info?.tenant_brand);
  return {
    appId: result.client_id,
    appSecret: result.client_secret,
    site,
    alias: '飞书',
    allowedUsers: result.user_info?.open_id ? [result.user_info.open_id] : undefined,
  };
}

async function promptManualCredentials(current?: FeishuChannelConfig): Promise<FeishuCredentials> {
  const appId = cancelIfNeeded(await p.text({
    message: '飞书 App ID',
    initialValue: current?.appId || '',
    validate(value) {
      return String(value || '').trim() ? undefined : 'App ID 不能为空。';
    },
  })).trim();
  const secretInput = cancelIfNeeded(await p.password({
    message: current?.appSecret ? '飞书 App Secret（留空表示保持不变）' : '飞书 App Secret',
    validate(value) {
      if (current?.appSecret && !String(value || '').trim()) return undefined;
      return String(value || '').trim() ? undefined : 'App Secret 不能为空。';
    },
  })).trim();
  const site = cancelIfNeeded(await p.select<FeishuSite>({
    message: '选择飞书站点',
    initialValue: current?.site || 'feishu',
    options: [
      { value: 'feishu', label: '飞书（open.feishu.cn）' },
      { value: 'lark', label: 'Lark（open.larksuite.com）' },
    ],
  }));
  return {
    appId,
    appSecret: secretInput || current?.appSecret || '',
    site,
    alias: '飞书',
  };
}

async function promptRuntime(homeDir: string): Promise<RuntimeChoice> {
  const recommendation = recommendRuntime(homeDir);
  const initialValue = recommendedRuntimeChoice(recommendation);
  p.note(recommendation.reason, 'Runtime 推荐');
  return cancelIfNeeded(await p.select<RuntimeChoice>({
    message: '确认默认 runtime',
    initialValue,
    options: [
      { value: 'codex', label: 'Codex', hint: '检测到 ~/.codex 时推荐' },
      { value: 'ccr', label: 'Claude Code Router', hint: '写入 runtime=claude，claudeExecutable=ccr' },
      { value: 'claude', label: 'Claude Code', hint: '写入 runtime=claude，claudeExecutable=claude' },
      { value: 'kimi', label: 'Kimi Code', hint: '写入 runtime=kimi，provider=tmux' },
      { value: 'cursor', label: 'Cursor Agent', hint: '写入 runtime=cursor，provider=acp' },
      { value: 'zcode', label: 'ZCode', hint: '写入 runtime=zcode，provider=tmux' },
      { value: 'doubao', label: 'Doubao CLI', hint: '写入 runtime=doubao，provider=acp' },
      { value: 'agy', label: 'Antigravity CLI (agy)', hint: '写入 runtime=agy，provider=acp' },
    ],
  }));
}

async function promptWorkspaceRoot(cwd: string): Promise<string> {
  const workspace = cancelIfNeeded(await p.text({
    message: '默认工作目录（/new 未指定目录时使用）',
    initialValue: cwd,
    validate(value) {
      return String(value || '').trim() ? undefined : '工作目录不能为空。';
    },
  })).trim();
  return path.resolve(workspace || cwd || DEFAULT_WORKSPACE_ROOT);
}

async function promptCodexSkillInstallSelection(): Promise<string[]> {
  p.note(
    [
      'CodeLark 内置 skills 会安装到 ~/.codex/skills：codelark 覆盖消息、卡片、附件、自动化和 Agent 通讯；codelark-urgent 负责权限审批等阻塞场景的限流加急提醒；condition-monitor 负责条件满足后单次通知。',
      '官方 lark-doc 使用 npx skills add larksuite/cli -s lark-doc -y -g -a claude-code 安装。',
      '默认全选；CodeLark 升级时会自动刷新内置 skill。',
    ].join('\n'),
    '可选 Skills',
  );
  return cancelIfNeeded(await p.multiselect<string>({
    message: '选择要安装/确认的 skills（空格选择，回车确认）',
    initialValues: INSTALLABLE_SKILLS.map((skill) => skill.name),
    required: false,
    options: INSTALLABLE_SKILLS.map((skill) => ({
      value: skill.name,
      label: `${skill.name} - ${skill.label}`,
      hint: skill.description,
    })),
  }));
}

async function promptAllowedUsers(current?: FeishuChannelConfig): Promise<string[] | undefined> {
  const raw = cancelIfNeeded(await p.text({
    message: '允许的飞书 open_id（逗号分隔；留空表示不限制）',
    initialValue: current?.allowedUsers?.join(',') || '',
  })).trim();
  return splitAllowedUsers(raw);
}

function splitSelectedSkillNames(skillNames: string[]): { bundled: string[]; external: string[] } {
  return {
    bundled: skillNames.filter((name) => name !== OFFICIAL_LARK_DOC_SKILL.name),
    external: skillNames.filter((name) => name === OFFICIAL_LARK_DOC_SKILL.name),
  };
}

async function installSelectedCodexSkillsWithProgress(skillNames: string[]): Promise<{
  result: CodexIntegrationInstallResult | null;
  bundledError?: string;
  externalError?: string;
}> {
  const selected = splitSelectedSkillNames(skillNames);
  let result: CodexIntegrationInstallResult | null = null;
  let bundledError: string | undefined;
  let externalError: string | undefined;

  if (selected.bundled.length > 0) {
    const spinner = p.spinner();
    spinner.start('安装 CodeLark 本地 skills');
    try {
      result = await installCodexIntegration({
        skillNames: selected.bundled,
        skipExternalSkills: true,
      });
      spinner.stop(`本地 skills 已安装/确认：${result.skills.map((skill) => skill.name).join(', ')}`);
    } catch (error) {
      bundledError = error instanceof Error ? error.message : String(error);
      spinner.stop('本地 skills 安装失败');
    }
  }

  if (selected.external.length > 0) {
    const spinner = p.spinner();
    spinner.start('安装官方 lark-doc skill');
    try {
      const externalResult = await installCodexIntegration({
        skillNames: selected.external,
      });
      const mergedSkills = result?.skills ?? [];
      result = {
        ...externalResult,
        name: mergedSkills[0]?.name || externalResult.name,
        targetDir: mergedSkills[0]?.targetDir || externalResult.targetDir,
        method: mergedSkills[0]?.method || externalResult.method,
        skills: mergedSkills,
        externalSkills: externalResult.externalSkills,
      };
      spinner.stop(`官方 lark-doc 已安装/确认：${externalResult.externalSkills.map((skill) => skill.name).join(', ')}`);
    } catch (error) {
      const enriched = error as Error & { result?: ExternalSkillInstallResult };
      externalError = enriched.message || String(error);
      spinner.stop('官方 lark-doc 安装失败');
    }
  }

  return { result, bundledError, externalError };
}

export async function runSetupWizard(options: SetupOptions = {}): Promise<void> {
  assertInteractiveTerminal();
  const current = loadSetupConfig();
  const existingFeishu = (current.channels || []).find((channel) => channel.provider === 'feishu');
  const existingFeishuConfig = existingFeishu?.config as FeishuChannelConfig | undefined;
  const existingCredentials = existingFeishuCredentials(existingFeishuConfig);
  const homeDir = options.homeDir || os.homedir();
  const cwd = path.resolve(options.cwd || process.cwd());

  p.intro(options.reason === 'first-run' ? 'CodeLark 首次配置' : 'CodeLark 配置向导');
  const tmuxPrerequisite = await promptTmuxPrerequisite();

  const mode = await selectSetupMode(Boolean(existingCredentials));
  const credentials = mode === 'existing'
    ? existingCredentials!
    : mode === 'qr'
      ? await scanNewBotCredentials()
      : await promptManualCredentials(existingFeishuConfig);
  credentials.allowedUsers = await promptAllowedUsers(existingFeishuConfig);

  const runtimeChoice = await promptRuntime(homeDir);
  const workspaceRoot = await promptWorkspaceRoot(cwd);
  const selectedCodexSkillNames = await promptCodexSkillInstallSelection();
  const shouldSave = cancelIfNeeded(await p.confirm({
    message: '保存以上配置到 ~/.codelark/config.toml？',
    initialValue: true,
  }));
  if (!shouldSave) {
    p.cancel('未保存配置。');
    return;
  }

  const next = buildSetupConfig(current, credentials, runtimeChoice, workspaceRoot, {
    tmuxAvailable: tmuxPrerequisite !== 'sdk-fallback',
  });
  saveSetupConfigToHomeToml(next);
  try {
    await ensureCodeLarkUserAuthorization();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    p.note(
      [
        'CodeLark 配置已保存，但用户 OAuth 授权未完成。',
        message,
        '后续 doc-to-chat 需要用户身份建群时，请重新运行 `codelark setup` 完成授权。',
      ].join('\n'),
      '用户授权未完成',
    );
  }

  let codexSkillsSummary = '';
  if (selectedCodexSkillNames.length === 0) {
    codexSkillsSummary = 'Skills：已跳过安装。稍后可手动运行 bash scripts/install-codex-skills.sh。';
  } else {
    const install = await installSelectedCodexSkillsWithProgress(selectedCodexSkillNames);
    const installedNames = [
      ...(install.result?.skills.map((skill) => skill.name) ?? []),
      ...(install.result?.externalSkills.map((skill) => skill.name) ?? []),
    ];
    const issues = [
      install.bundledError ? `本地 skills 失败：${install.bundledError}` : '',
      install.externalError ? `官方 lark-doc 失败：${install.externalError}` : '',
    ].filter(Boolean);
    codexSkillsSummary = installedNames.length > 0
      ? `Skills：已安装/确认 ${installedNames.join(', ')}${issues.length > 0 ? `；${issues.join('；')}` : ''}`
      : `Skills：安装失败，稍后可手动运行 codelark install-skills。${issues.join('；')}`;
    if (issues.length > 0) {
      p.note(
        [
          'CodeLark 本地 skills 与官方 lark-doc 分开安装。',
          installedNames.length > 0 ? `已可用：${installedNames.join(', ')}` : '当前没有确认可用的 skills。',
          ...issues,
        ].join('\n'),
        'Skills 安装结果',
      );
    }
  }

  const runtimeSummary = runtimeChoice === 'codex'
    ? 'Codex'
    : runtimeChoice === 'ccr'
      ? 'Claude Code Router'
      : runtimeChoice === 'kimi'
        ? 'Kimi Code'
        : runtimeChoice === 'cursor'
          ? 'Cursor Agent'
          : runtimeChoice === 'zcode'
            ? 'ZCode'
            : runtimeChoice === 'doubao'
              ? 'Doubao CLI'
              : runtimeChoice === 'agy'
                ? 'Antigravity CLI'
        : 'Claude Code';
  let botChatUrl: string | undefined;
  const botLinkSpinner = p.spinner();
  botLinkSpinner.start('生成机器人私聊入口');
  try {
    const bot = await fetchFeishuBotIdentity(credentials);
    botChatUrl = buildFeishuBotChatAppLink(credentials.site, bot.openId);
    botLinkSpinner.stop(`已找到机器人：${bot.name || credentials.alias || credentials.appId}`);
  } catch (error) {
    botLinkSpinner.stop('暂时无法生成机器人私聊入口');
    const message = error instanceof Error ? error.message : String(error);
    p.note([
      '配置和授权已经完成，但机器人信息接口暂未返回可用的 bot open_id。',
      message,
      '可在飞书/Lark 中搜索机器人名称进入私聊，不影响 CodeLark 启动。',
    ].join('\n'), '私聊入口未生成');
  }
  p.outro(
    [
      '配置已保存。',
      `机器人：${credentials.appId} (${credentials.site})`,
      `默认 runtime：${runtimeSummary}`,
      `默认工作目录：${workspaceRoot}`,
      codexSkillsSummary,
      '',
      ...buildSetupCompletionGuide(botChatUrl),
      '',
      '启动方式：',
      '  codelark run',
      '或只启动后台 bridge：',
      '  codelark start',
    ].join('\n'),
  );
}
