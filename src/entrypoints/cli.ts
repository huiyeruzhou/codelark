#!/usr/bin/env node

import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { stdin as input, stdout as output } from 'node:process';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { resolveInstalledCodelarkVersion } from '../bridge/update/installed-version.js';
import {
  cancelRemoteConditionMonitor,
  createRemoteConditionMonitor,
  deliverAgentInputFromSession,
  deliverPlatformMessageToSession,
  deliverUrgentMessageToSession,
  discoverBridgeSessions,
  listRemoteConditionMonitors,
  readBridgeUrgentStatus,
} from '../bridge/control/service-discovery.js';
import { describeConditionMonitorScript } from '../bridge/automation/condition-monitor-script.js';
import type { DiscoveredBridgeSession, UrgentMessageResult } from '../bridge/control/contracts.js';
import type { ManualInputTargetSelector } from '../domain/index.js';
import { CODELARK_HOME } from '../configuration/paths.js';
import { parseConfigCliOverrides, type ParsedConfigCliOverrides } from '../configuration/cli-overrides.js';
import { createConfigService } from '../configuration/service.js';
import type { ConfigPatch, ConfigV2 } from '../configuration/schema.js';
import {
  INSTALLABLE_SKILLS,
  type BridgeStatus,
  ensureUiServerRunning,
  ensureWindowsAdminSession,
  getBridgeAutostartStatus,
  getBridgeStatus,
  getCurrentUiServerUrl,
  getUiServerStatus,
  getUiServerUrl,
  installCodexIntegration,
  type UiServerStatus,
  installBridgeAutostart,
  type ServiceConfigOverrideOptions,
  uninstallBridgeAutostart,
  loadStartupProjection,
  openBrowser,
  startBridge,
  stopBridge,
  stopUiServer,
  uninstallCodelarkPackage,
} from '../local-service/manager.js';
import { runSetupWizard } from './setup-wizard.js';
import { disableCodexDesktopRemote, prepareCodexDesktopRemote } from '../runtime/codex/desktop-remote.js';
import { resolveCodexCliExecutable } from '../runtime/codex/cli-executable.js';
import { buildCodexTuiEnv } from '../runtime/codex/tmux-provider.js';
import {
  installCursorDesktopRealtimePatch,
  restoreCursorDesktopRealtimePatch,
  inspectCursorDesktopPatch,
  planCursorDesktopPatchInstall,
} from '../runtime/cursor/desktop-realtime-patch.js';

const PRIMARY_CLI_NAME = 'codelark';

type CliCommand =
  | 'default'
  | 'setup'
  | 'install-skills'
  | 'install-codex-skills'
  | 'start'
  | 'run'
  | 'url'
  | 'stop'
  | 'status'
  | 'sessions'
  | 'send'
  | 'urgent'
  | 'monitor'
  | 'autostart'
  | 'codex-desktop'
  | 'cursor-desktop-patch'
  | 'uninstall'
  | 'version'
  | 'help'
  | 'unknown';

interface ParsedCliCommand {
  command: CliCommand;
  args: string[];
  rawCommand?: string;
}

export interface ParsedCliInvocation extends ParsedCliCommand {
  configOverrides: ParsedConfigCliOverrides;
}

function isInteractiveTerminal(): boolean {
  return Boolean(input.isTTY && output.isTTY);
}

async function promptHidden(question: string): Promise<string> {
  if (!isInteractiveTerminal()) {
    throw new Error('当前终端不支持隐藏输入，请在可交互终端中执行。');
  }

  output.write(question);
  input.resume();
  input.setEncoding('utf8');
  input.setRawMode?.(true);

  return await new Promise<string>((resolve, reject) => {
    let value = '';

    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === '\u0003') {
          cleanup();
          reject(new Error('已取消。'));
          return;
        }
        if (ch === '\r' || ch === '\n') {
          cleanup();
          output.write('\n');
          resolve(value);
          return;
        }
        if (ch === '\u0008' || ch === '\u007f') {
          value = value.slice(0, -1);
          continue;
        }
        value += ch;
      }
    };

    const cleanup = () => {
      input.off('data', onData);
      input.setRawMode?.(false);
      input.pause();
    };

    input.on('data', onData);
  });
}

async function promptYesNo(question: string, defaultValue = false): Promise<boolean> {
  if (!isInteractiveTerminal()) {
    throw new Error('当前终端不支持交互确认，请在可交互终端中执行。');
  }

  const suffix = defaultValue ? ' [Y/n] ' : ' [y/N] ';
  const rl = createInterface({ input, output });
  try {
    while (true) {
      const answer = (await rl.question(`${question}${suffix}`)).trim().toLowerCase();
      if (!answer) return defaultValue;
      if (['y', 'yes', '是'].includes(answer)) return true;
      if (['n', 'no', '否'].includes(answer)) return false;
      output.write('请输入 y 或 n。\n');
    }
  } finally {
    rl.close();
  }
}

type RunningBridgeStartAction = 'start' | 'restart' | 'reuse';

export function formatRunningBridgePrompt(command: 'start' | 'run', status: BridgeStatus): string {
  const pid = status.pid ? `（PID ${status.pid}）` : '';
  return `Bridge 已经在运行${pid}。是否先停止已有实例并重新执行 codelark ${command}？`;
}

export async function resolveRunningBridgeStartAction(options: {
  command: 'start' | 'run';
  status: BridgeStatus;
  interactive?: boolean;
  prompt?: (question: string) => Promise<boolean>;
}): Promise<RunningBridgeStartAction> {
  if (!options.status.running) return 'start';
  if (options.interactive === false) return options.command === 'start' ? 'restart' : 'reuse';
  const defaultAnswer = options.command === 'start';
  const prompt = options.prompt || ((question: string) => promptYesNo(question, defaultAnswer));
  return await prompt(formatRunningBridgePrompt(options.command, options.status)) ? 'restart' : 'reuse';
}

function hasConfiguredFeishu(config: ConfigV2): boolean {
  return Boolean(config.channels.some((channel) => {
    if (channel.provider !== 'feishu' || channel.enabled === false) return false;
    return Boolean(channel.config.appId && channel.config.appSecret);
  }));
}

function hasConfigPatchValues(patch: ConfigPatch | undefined): boolean {
  if (!patch) return false;
  return Object.keys(patch).length > 0;
}

function loadCliEffectiveConfig(cli: ConfigPatch | undefined): ConfigV2 {
  return createConfigService({
    codelarkHome: CODELARK_HOME,
    ...(hasConfigPatchValues(cli) ? { cli } : {}),
  }).snapshot().config;
}

export function formatInstallSkillsRestartGuidance(): string {
  return 'Start a new Codex, Claude Code, Kimi Code, Cursor Agent, ZCode, or Doubao session for newly installed skills to be discoverable.';
}

async function runInstallSkillsCommand(args: string[]): Promise<void> {
  if (args.includes('-h') || args.includes('--help')) {
    process.stdout.write(
      [
        `Usage: ${PRIMARY_CLI_NAME} install-skills [skill ...]`,
        '',
        'Installs bundled CodeLark skills and the official Lark lark-doc skill.',
        'If no skill is provided, all default skills are installed.',
        'The official lark-doc skill is installed by running:',
        '  npx skills add larksuite/cli -s lark-doc -y -g -a claude-code',
        '',
        'Available skills:',
        ...INSTALLABLE_SKILLS.map((skill) => `  ${skill.name} - ${skill.description}`),
      ].join('\n') + '\n',
    );
    return;
  }
  const skillNames = args.length > 0 ? args : INSTALLABLE_SKILLS.map((skill) => skill.name);
  const result = await installCodexIntegration({ skillNames });
  process.stdout.write(
    [
      `CodeLark skills installed/confirmed: ${result.skills.map((skill) => skill.name).join(', ') || '(none)'}`,
      'Target directories:',
      ...result.skills.map((skill) => `  ${skill.name}: ${skill.targetDir} (${skill.method})`),
      `Official Lark skills installed/confirmed: ${result.externalSkills.map((skill) => `${skill.name} (${skill.command} ${skill.args.join(' ')})`).join(', ') || '(none)'}`,
      formatInstallSkillsRestartGuidance(),
    ].join('\n') + '\n',
  );
}

async function runFirstRunSetupIfNeeded(cli: ConfigPatch | undefined): Promise<void> {
  if (!isInteractiveTerminal()) return;
  const config = loadCliEffectiveConfig(cli);
  if (hasConfiguredFeishu(config)) return;
  await runSetupWizard({ reason: 'first-run' });
}

export function buildCliHelpText(): string {
  const version = resolveInstalledCodelarkVersion();
  return [
    `CodeLark${version ? ` v${version}` : ''} 本地桥接服务`,
    '',
    '用法:',
    `  ${PRIMARY_CLI_NAME}                         打开本地工作台，并启动 Bridge`,
    `  ${PRIMARY_CLI_NAME} <command> [options]`,
    '',
    '命令:',
    '  setup                               配置飞书/Lark 凭据和默认 runtime',
    '  install-skills [skill ...]          手动安装可选 CodeLark skills',
    '  run                                 打开本地工作台，并启动 Bridge',
    '  start                               只在后台启动 Bridge',
    '  status                              查看 UI、Bridge 和开机启动状态',
    '  sessions [筛选条件]                列出或复合筛选活跃群聊',
    '  send <agent|message> ...           向 Agent lane 或群聊发送消息',
    '  urgent ...                         对指定消息或最新审批消息发送飞书加急（限流 1次/分, 10次/时）',
    '  monitor <create|list|cancel> ...   管理持久条件监控',
    '  url                                 输出当前或上次记录的工作台地址',
    '  stop                                停止工作台 UI server 和 Bridge',
    '  autostart status                    查看 Windows Bridge 开机启动状态',
    '  autostart install                   安装 Windows Bridge 开机启动任务',
    '  autostart uninstall                 移除 Windows Bridge 开机启动任务',
    '  codex-desktop sync                  手动检查并同步共享 Codex 后端到当前 CLI 版本（空闲时重启）',
    '  codex-desktop disable               停止共享 Codex 后端并关闭 Desktop 自动接入（会中断其活动轮次）',
    '  cursor-desktop-patch status         查看可选实验补丁状态（只读，不修改 Cursor.app）',
    '  cursor-desktop-patch install        查看安装计划；--allow-app-modification 才会修改 Cursor.app',
    '  cursor-desktop-patch uninstall      完整恢复原始文件（--dry-run 仅预览；restore 为别名）',
    '  uninstall                           停止服务并安排 npm uninstall -g codelark',
    '  -v, --version                       显示 CodeLark 版本',
    '  help, -h, --help                    显示本帮助',
    '',
    '常用流程:',
    `  ${PRIMARY_CLI_NAME}                         打开工作台并启动 Bridge`,
    `  ${PRIMARY_CLI_NAME} run                     显式打开工作台并启动 Bridge`,
    `  ${PRIMARY_CLI_NAME} setup                   配置或重新配置飞书/Lark 凭据`,
    `  ${PRIMARY_CLI_NAME} install-skills          安装默认全套 CodeLark skills`,
    `  ${PRIMARY_CLI_NAME} start                   只运行后台 Bridge`,
    `  ${PRIMARY_CLI_NAME} status                  检查本地服务是否正在运行`,
    `  ${PRIMARY_CLI_NAME} sessions --query diffusion --json`,
    '',
    '配置覆盖:',
    '  --set path=value                    单次覆盖 canonical 配置项，例如 --set runtime.agent=claude',
    '',
    '文件:',
    '  配置: ~/.codelark/config.toml',
    '  日志: ~/.codelark/logs/',
  ].join('\n') + '\n';
}

function stripConfigOverrideArgs(argv: string[]): string[] {
  const stripped: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--set' || arg === '--unset') {
      index += 1;
      continue;
    }
    if (arg.startsWith('--set=') || arg.startsWith('--unset=')) continue;
    stripped.push(arg);
  }
  return stripped;
}

export function parseCliCommand(argv: string[]): ParsedCliCommand {
  const [rawCommand, ...args] = argv;
  if (!rawCommand) return { command: 'default', args: [] };
  if (rawCommand === '-v' || rawCommand === '--version') {
    return { command: 'version', args };
  }
  if (rawCommand === 'help' || rawCommand === '-h' || rawCommand === '--help') {
    return { command: 'help', args };
  }
  switch (rawCommand) {
    case 'setup':
    case 'install-skills':
    case 'install-codex-skills':
    case 'start':
    case 'run':
    case 'url':
    case 'stop':
    case 'status':
    case 'sessions':
    case 'send':
    case 'urgent':
    case 'monitor':
    case 'autostart':
    case 'codex-desktop':
    case 'cursor-desktop-patch':
    case 'uninstall':
      return { command: rawCommand, args };
    case 'open':
      return { command: 'run', args, rawCommand };
    default:
      return { command: 'unknown', args, rawCommand };
  }
}

export interface ParsedSessionSelectorCommand {
  help: boolean;
  json: boolean;
  selector: ManualInputTargetSelector;
}

const SESSION_SELECTOR_FLAGS: Record<string, keyof ManualInputTargetSelector> = {
  '--query': 'query',
  '--target': 'chatId',
  '--chat-id': 'chatId',
  '--chat-name': 'chatName',
  '--bot-name': 'botName',
  '--home': 'codelarkHome',
  '--runtime': 'runtime',
  '--status': 'runtimeStatus',
};

export function parseSessionSelectorArgs(
  args: string[],
): ParsedSessionSelectorCommand {
  let help = false;
  let json = false;
  const selector: ManualInputTargetSelector = {};
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '-h' || arg === '--help') {
      help = true;
      continue;
    }
    if (arg === '--json') {
      json = true;
      continue;
    }
    const equalIndex = arg.indexOf('=');
    const flag = equalIndex >= 0 ? arg.slice(0, equalIndex) : arg;
    const selectorKey = SESSION_SELECTOR_FLAGS[flag];
    if (!selectorKey) {
      throw new Error(`未知 session 筛选选项：${arg}`);
    }
    const inlineValue = equalIndex >= 0 ? arg.slice(equalIndex + 1) : '';
    const value = inlineValue || args[index + 1];
    if (!value || (!inlineValue && value.startsWith('--'))) throw new Error(`${flag} 需要参数。`);
    if (!inlineValue) index += 1;
    selector[selectorKey] = value.trim();
  }
  return {
    help,
    json,
    selector,
  };
}

export function buildSessionsHelpText(): string {
  return [
    `Usage: ${PRIMARY_CLI_NAME} sessions [筛选条件] [--json]`,
    '',
    '筛选条件使用 AND 组合：',
    '  --target <ID>        精确匹配发现结果中的 target',
    '  --chat-id <ID>       兼容旧版 --target',
    '  --chat-name <名称>   精确群聊名',
    '  --bot-name <名称>    精确 Agent/Bot 名',
    '  --home <路径>        精确 CodeLark Home',
    '  --runtime <名称>     精确 runtime',
    '  --status <状态>      精确 runtime 状态',
    '  --query <关键词>     跨全部字段模糊匹配',
    '默认输出可读表格；--json 输出适合 skill 和自动化的 JSON 数组。',
  ].join('\n') + '\n';
}

export function formatSessionsJson(sessions: DiscoveredBridgeSession[]): string {
  return JSON.stringify(sessions.map((session) => ({
    target: session.bridgeSessionId,
    chat_name: session.chatName,
    bot_name: session.agentName,
    codelark_home: session.codelarkHome,
    runtime: session.runtime,
    runtime_status: session.runtimeStatus,
    ...(session.threadMode ? { thread_mode: true } : {}),
    ...(session.cwd ? { cwd: session.cwd } : {}),
  })), null, 2) + '\n';
}

export function formatSessionsTable(sessions: DiscoveredBridgeSession[]): string {
  if (sessions.length === 0) return '没有找到活跃群聊。\n';
  const rows = sessions.map((session) => [
    session.chatName,
    session.agentName,
    session.runtime,
    session.runtimeStatus,
    session.codelarkHome,
    session.bridgeSessionId,
  ]);
  return [
    ['群聊', 'Bot', 'Runtime', '状态', 'CodeLark Home', 'Target'],
    ...rows,
  ].map((row) => row.join('\t')).join('\n') + '\n';
}

export async function runSessionsCommand(
  args: string[],
  discover: typeof discoverBridgeSessions = discoverBridgeSessions,
): Promise<void> {
  const options = parseSessionSelectorArgs(args);
  if (options.help) {
    process.stdout.write(buildSessionsHelpText());
    return;
  }
  const sessions = await discover(options.selector);
  process.stdout.write(options.json ? formatSessionsJson(sessions) : formatSessionsTable(sessions));
}

function parseNamedArgs(args: string[]): { positional: string[]; values: Map<string, string>; flags: Set<string> } {
  const positional: string[] = [];
  const values = new Map<string, string>();
  const flags = new Set<string>();
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    const equalIndex = arg.indexOf('=');
    const name = equalIndex >= 0 ? arg.slice(0, equalIndex) : arg;
    const inlineValue = equalIndex >= 0 ? arg.slice(equalIndex + 1) : '';
    const next = args[index + 1];
    if (inlineValue) {
      values.set(name, inlineValue);
    } else if (next && !next.startsWith('--')) {
      values.set(name, next);
      index += 1;
    } else {
      flags.add(name);
    }
  }
  return { positional, values, flags };
}

function requiredArg(values: Map<string, string>, name: string): string {
  const value = values.get(name)?.trim();
  if (!value) throw new Error(`${name} 需要参数。`);
  return value;
}

function requiredTextArg(values: Map<string, string>, name: string): string {
  const value = values.get(name);
  if (value === undefined || !value.trim()) throw new Error(`${name} 需要参数。`);
  return value;
}

function rejectUnknownNamedArgs(
  parsed: ReturnType<typeof parseNamedArgs>,
  allowedValues: string[],
  allowedFlags: string[] = [],
): void {
  const allowedValueSet = new Set(allowedValues);
  const allowedFlagSet = new Set(allowedFlags);
  for (const name of parsed.values.keys()) {
    if (!allowedValueSet.has(name)) throw new Error(`未知选项：${name}`);
  }
  for (const name of parsed.flags) {
    if (!allowedFlagSet.has(name)) throw new Error(`未知或缺少参数的选项：${name}`);
  }
}

export function buildSendHelpText(): string {
  return [
    `Usage: ${PRIMARY_CLI_NAME} send agent --source <target> --target <target> --text <message> [--source-home <path>] [--home <path>] [--idempotency-key <key>] [--reply-to <message-id> | --thread-key <key> [--thread-title <title>]]`,
    `       ${PRIMARY_CLI_NAME} send message --target <target> --msg-type <type> --content <json> [--home <path>] [--idempotency-key <key>] [--reply-to <message-id>]`,
    '',
    'agent 会把普通输入送入目标 Agent lane，并在源群与目标群显示发送/接收卡片。',
    '--reply-to 与 --thread-key 均为可选参数，且仅在目标群开启 /thread-mode on 时自动生效（未开启时仍直接发到群主时间线）：传 --reply-to <om_...> 可续接已有话题；传 --thread-key <key>（可配 --thread-title）会自动创建一次话题根消息并在后续同名刷新中复用到同一个 thread。持续守护/多次刷新若检测到目标群已开启 /thread-mode on（如 sessions --json 返回 thread_mode=true），建议自动开启 --thread-key。',
    '发送成功时输出包含 ok=true、target 和 chat_name 的 JSON；失败时以非零状态退出。调用方必须检查结果后再宣称送达。',
    'message 会按飞书官方 msg_type + content 直接发送用户可见消息；text、post、interactive 与 @ 均由 content 表达。',
    '当前 Cursor 群的普通回答自动进入对话卡片。仅用户明确要求独立消息时，才使用 --separate-message 另发 text/post。',
  ].join('\n') + '\n';
}

export interface ParsedSendCommand {
  mode: 'agent' | 'message';
  source?: string;
  sourceHome?: string;
  target: string;
  targetHome?: string;
  text?: string;
  msgType?: string;
  content?: unknown;
  separateMessage?: boolean;
  replyToMessageId?: string;
  threadKey?: string;
  threadTitle?: string;
  idempotencyKey?: string;
}

function optionalTrimmedFlag(values: Map<string, string>, name: string): string | undefined {
  if (!values.has(name)) return undefined;
  const trimmed = values.get(name)?.trim() || '';
  if (!trimmed) throw new Error(`${name} 不能为空。`);
  return trimmed;
}

export function parseSendArgs(args: string[]): ParsedSendCommand {
  const parsed = parseNamedArgs(args);
  const mode = parsed.positional[0];
  if (mode !== 'agent' && mode !== 'message') throw new Error(buildSendHelpText().trim());
  if (parsed.positional.length !== 1) throw new Error(buildSendHelpText().trim());
  const target = requiredArg(parsed.values, '--target');
  const targetHome = parsed.values.get('--home')?.trim() || undefined;
  if (mode === 'agent') {
    rejectUnknownNamedArgs(parsed, [
      '--source', '--source-home', '--target', '--home', '--text', '--idempotency-key',
      '--reply-to', '--thread-key', '--thread-title',
    ]);
    const idempotencyKey = parsed.values.get('--idempotency-key')?.trim();
    const replyToMessageId = optionalTrimmedFlag(parsed.values, '--reply-to');
    if (replyToMessageId?.startsWith('manual:')) {
      throw new Error('--reply-to 必须是真实的平台消息 ID（不能以 manual: 开头）。');
    }
    const threadKey = optionalTrimmedFlag(parsed.values, '--thread-key');
    const threadTitle = optionalTrimmedFlag(parsed.values, '--thread-title');
    if (replyToMessageId && threadKey) {
      throw new Error('--reply-to 与 --thread-key 不能同时使用；复用已有话题请传 --reply-to，按键自动创建并复用请传 --thread-key。');
    }
    if (replyToMessageId && threadTitle) {
      throw new Error('--reply-to 与 --thread-title 不能同时使用。');
    }
    return {
      mode,
      source: requiredArg(parsed.values, '--source'),
      sourceHome: parsed.values.get('--source-home')?.trim() || undefined,
      target,
      targetHome,
      text: requiredTextArg(parsed.values, '--text'),
      ...(replyToMessageId ? { replyToMessageId } : {}),
      ...(threadKey ? { threadKey } : {}),
      ...(threadTitle ? { threadTitle } : {}),
      ...(idempotencyKey ? { idempotencyKey } : {}),
    };
  }
  rejectUnknownNamedArgs(parsed, [
    '--target', '--home', '--msg-type', '--content', '--idempotency-key', '--reply-to',
  ], ['--separate-message']);
  const rawContent = requiredArg(parsed.values, '--content');
  let content: unknown;
  try { content = JSON.parse(rawContent); }
  catch { throw new Error('--content 必须是合法 JSON。'); }
  const idempotencyKey = parsed.values.get('--idempotency-key')?.trim();
  return {
    mode,
    target,
    targetHome,
    msgType: requiredArg(parsed.values, '--msg-type'),
    ...(parsed.flags.has('--separate-message') ? { separateMessage: true } : {}),
    ...(parsed.values.get('--reply-to')?.trim() ? { replyToMessageId: parsed.values.get('--reply-to')!.trim() } : {}),
    content,
    ...(idempotencyKey ? { idempotencyKey } : {}),
  };
}

async function runSendCommand(args: string[]): Promise<void> {
  if (args.includes('-h') || args.includes('--help')) {
    process.stdout.write(buildSendHelpText());
    return;
  }
  const command = parseSendArgs(args);
  const target = command.mode === 'agent'
    ? await deliverAgentInputFromSession({
        source: command.source!,
        sourceHome: command.sourceHome,
        target: command.target,
        targetHome: command.targetHome,
        text: command.text!,
        idempotencyKey: command.idempotencyKey,
        replyToMessageId: command.replyToMessageId,
        threadKey: command.threadKey,
        threadTitle: command.threadTitle,
      })
    : await deliverPlatformMessageToSession({
        target: command.target,
        codelarkHome: command.targetHome,
        platformMessage: { msgType: command.msgType!, content: command.content },
        idempotencyKey: command.idempotencyKey,
        callerTmuxSession: await currentTmuxSession(),
        separateMessage: command.separateMessage,
        replyToMessageId: command.replyToMessageId,
      });
  process.stdout.write(formatSendResult({
    ...target,
    ...(command.replyToMessageId ? { replyToMessageId: command.replyToMessageId } : {}),
    ...(command.threadKey ? { threadKey: command.threadKey } : {}),
  }, command.mode));
}

async function currentTmuxSession(): Promise<string | undefined> {
  if (!process.env.TMUX || !/^%\d+$/u.test(process.env.TMUX_PANE || '')) return undefined;
  const { stdout } = await promisify(execFile)('tmux', [
    'display-message', '-p', '-t', process.env.TMUX_PANE!, '#{session_name}',
  ], { timeout: 3_000 });
  return stdout.trim();
}

export function formatSendResult(
  target: Pick<DiscoveredBridgeSession, 'bridgeSessionId' | 'chatName'> & {
    messageId?: string;
    replyToMessageId?: string;
    threadKey?: string;
  },
  delivery: ParsedSendCommand['mode'],
): string {
  return JSON.stringify({
    ok: true,
    target: target.bridgeSessionId,
    chat_name: target.chatName,
    delivery,
    ...(target.messageId ? { message_id: target.messageId } : {}),
    ...(target.replyToMessageId ? { reply_to: target.replyToMessageId } : {}),
    ...(target.threadKey ? { thread_key: target.threadKey } : {}),
  }) + '\n';
}

export function buildUrgentHelpText(): string {
  return [
    `Usage: ${PRIMARY_CLI_NAME} urgent --target <target> [--home <path>] [--message-id <om_...>] [--text <message>] [--user-id <ou_...>] [--reply-to <om_...>] [--idempotency-key <key>]`,
    `       ${PRIMARY_CLI_NAME} urgent [--chat-name <name>] [--bot-name <name>] [--query <keyword>] [--home <path>] [--message-id <om_...>] [--text <message>] [--user-id <ou_...>]`,
    `       ${PRIMARY_CLI_NAME} urgent status [--home <path>] [--json]`,
    '',
    '对机器人发送的消息执行飞书应用内加急；未传 --message-id 且未传 --text 时，自动加急目标会话最新待确认权限卡或活跃对话消息。',
    '未传 --user-id 时自动解析目标会话当前用户 open_id（逗号分隔可指定多个）。',
    '限流策略（持久化）：1 分钟最多加急 1 次，1 小时最多加急 10 次；超限以非零状态退出并返回剩余冷却秒数。',
  ].join('\n') + '\n';
}

export type ParsedUrgentCommand =
  | {
      action: 'send';
      target: string | ManualInputTargetSelector;
      codelarkHome?: string;
      messageId?: string;
      text?: string;
      userIds?: string[];
      replyToMessageId?: string;
      idempotencyKey?: string;
    }
  | {
      action: 'status';
      codelarkHome?: string;
      json: boolean;
    };

export function parseUrgentArgs(args: string[]): ParsedUrgentCommand {
  const parsed = parseNamedArgs(args);
  const subcommand = parsed.positional[0];
  if (subcommand === 'status') {
    if (parsed.positional.length !== 1) throw new Error(buildUrgentHelpText().trim());
    rejectUnknownNamedArgs(parsed, ['--home'], ['--json']);
    return {
      action: 'status',
      codelarkHome: parsed.values.get('--home')?.trim() || undefined,
      json: parsed.flags.has('--json'),
    };
  }
  if (parsed.positional.length > 0) throw new Error(buildUrgentHelpText().trim());

  rejectUnknownNamedArgs(parsed, [
    '--target', '--chat-id', '--chat-name', '--bot-name', '--query', '--runtime', '--status',
    '--home', '--message-id', '--text', '--user-id', '--reply-to', '--idempotency-key',
  ]);
  const codelarkHome = parsed.values.get('--home')?.trim() || undefined;
  const rawTarget = parsed.values.get('--target')?.trim() || parsed.values.get('--chat-id')?.trim();
  const selector: ManualInputTargetSelector = {
    ...(parsed.values.get('--chat-name')?.trim() ? { chatName: parsed.values.get('--chat-name')!.trim() } : {}),
    ...(parsed.values.get('--bot-name')?.trim() ? { botName: parsed.values.get('--bot-name')!.trim() } : {}),
    ...(parsed.values.get('--query')?.trim() ? { query: parsed.values.get('--query')!.trim() } : {}),
    ...(parsed.values.get('--runtime')?.trim() ? { runtime: parsed.values.get('--runtime')!.trim() } : {}),
    ...(parsed.values.get('--status')?.trim() ? { runtimeStatus: parsed.values.get('--status')!.trim() } : {}),
    ...(codelarkHome ? { codelarkHome } : {}),
  };

  let target: string | ManualInputTargetSelector;
  if (rawTarget) {
    if (selector.chatName || selector.botName || selector.query || selector.runtime || selector.runtimeStatus) {
      target = { ...selector, chatId: rawTarget };
    } else {
      target = rawTarget;
    }
  } else if (selector.chatName || selector.botName || selector.query || selector.runtime || selector.runtimeStatus) {
    target = selector;
  } else {
    throw new Error('--target（或 --chat-name / --bot-name / --query）需要参数。');
  }

  const messageId = parsed.values.get('--message-id')?.trim() || undefined;
  const rawText = parsed.values.get('--text');
  const text = rawText !== undefined ? rawText.trim() : undefined;
  if (rawText !== undefined && !text) throw new Error('--text 不能为空。');
  if (messageId && text) {
    throw new Error('--message-id 与 --text 不能同时指定；对已有消息加急请只传 --message-id，先发提醒再加急请只传 --text。');
  }

  const replyToMessageId = parsed.values.get('--reply-to')?.trim() || undefined;
  if (replyToMessageId && !text) {
    throw new Error('--reply-to 需要配合 --text 使用。');
  }

  const rawUserId = parsed.values.get('--user-id')?.trim();
  const userIds = rawUserId
    ? Array.from(new Set(rawUserId.split(',').map((item) => item.trim()).filter(Boolean)))
    : undefined;
  if (rawUserId !== undefined && (!userIds || userIds.length === 0)) {
    throw new Error('--user-id 不能为空。');
  }

  const idempotencyKey = parsed.values.get('--idempotency-key')?.trim() || undefined;
  return {
    action: 'send',
    target,
    codelarkHome,
    ...(messageId ? { messageId } : {}),
    ...(text ? { text } : {}),
    ...(userIds ? { userIds } : {}),
    ...(replyToMessageId ? { replyToMessageId } : {}),
    ...(idempotencyKey ? { idempotencyKey } : {}),
  };
}

export function formatUrgentResult(
  target: Pick<DiscoveredBridgeSession, 'bridgeSessionId' | 'chatName'>,
  result: UrgentMessageResult,
): string {
  return JSON.stringify({
    ok: true,
    target: target.bridgeSessionId,
    chat_name: target.chatName,
    message_id: result.messageId,
    user_ids: result.userIds,
    sent_message: result.sentMessage,
    rate_limit: {
      minute_used: result.rateLimit.minuteUsed,
      minute_limit: result.rateLimit.minuteLimit,
      hour_used: result.rateLimit.hourUsed,
      hour_limit: result.rateLimit.hourLimit,
      ...(result.rateLimit.nextAvailableAt ? { next_available_at: result.rateLimit.nextAvailableAt } : {}),
    },
  }) + '\n';
}

async function runUrgentCommand(args: string[]): Promise<void> {
  if (args.includes('-h') || args.includes('--help')) {
    process.stdout.write(buildUrgentHelpText());
    return;
  }
  const command = parseUrgentArgs(args);
  if (command.action === 'status') {
    const rateLimit = await readBridgeUrgentStatus({ codelarkHome: command.codelarkHome });
    if (command.json) {
      process.stdout.write(JSON.stringify({
        ok: true,
        rate_limit: {
          minute_used: rateLimit.minuteUsed,
          minute_limit: rateLimit.minuteLimit,
          hour_used: rateLimit.hourUsed,
          hour_limit: rateLimit.hourLimit,
          ...(rateLimit.nextAvailableAt ? { next_available_at: rateLimit.nextAvailableAt } : {}),
        },
      }, null, 2) + '\n');
    } else {
      process.stdout.write([
        `1 分钟加急使用: ${rateLimit.minuteUsed}/${rateLimit.minuteLimit}`,
        `1 小时加急使用: ${rateLimit.hourUsed}/${rateLimit.hourLimit}`,
        ...(rateLimit.nextAvailableAt ? [`下次可用时间: ${rateLimit.nextAvailableAt}`] : []),
      ].join('\n') + '\n');
    }
    return;
  }
  const { target, result } = await deliverUrgentMessageToSession({
    target: command.target,
    codelarkHome: command.codelarkHome,
    messageId: command.messageId,
    userIds: command.userIds,
    text: command.text,
    replyToMessageId: command.replyToMessageId,
    idempotencyKey: command.idempotencyKey,
  });
  process.stdout.write(formatUrgentResult(target, result));
}

export function buildMonitorHelpText(): string {
  return [
    `Usage: ${PRIMARY_CLI_NAME} monitor create --owner <target> --script <absolute.py> [--home <path>] [--python <command>] [--label <text>]`,
    `       ${PRIMARY_CLI_NAME} monitor list [--owner <target>] [--home <path>] [--json]`,
    `       ${PRIMARY_CLI_NAME} monitor cancel <stable-task-id> [--home <path>]`,
    '',
    '脚本 --describe 输出 interval_seconds/timeout_seconds；--tick 返回 1 表示未满足、0 表示已发送通知。',
  ].join('\n') + '\n';
}

export type ParsedMonitorCommand =
  | { action: 'create'; owner: string; ownerHome?: string; scriptPath: string; pythonExecutable: string; label?: string }
  | { action: 'list'; owner?: string; ownerHome?: string; json: boolean }
  | { action: 'cancel'; codelarkHome?: string; taskId: string };

export function parseMonitorArgs(args: string[]): ParsedMonitorCommand {
  const parsed = parseNamedArgs(args);
  const action = parsed.positional[0];
  const ownerHome = parsed.values.get('--home')?.trim() || undefined;
  if (action === 'create') {
    rejectUnknownNamedArgs(parsed, ['--owner', '--home', '--script', '--python', '--label']);
    if (parsed.positional.length !== 1 || parsed.flags.size > 0) throw new Error(buildMonitorHelpText().trim());
    const scriptPath = path.resolve(requiredArg(parsed.values, '--script'));
    return {
      action,
      owner: requiredArg(parsed.values, '--owner'),
      ownerHome,
      scriptPath,
      pythonExecutable: parsed.values.get('--python')?.trim() || (process.platform === 'win32' ? 'python' : 'python3'),
      label: parsed.values.get('--label')?.trim() || undefined,
    };
  }
  if (action === 'list') {
    rejectUnknownNamedArgs(parsed, ['--owner', '--home'], ['--json']);
    if (parsed.positional.length !== 1) throw new Error(buildMonitorHelpText().trim());
    return {
      action,
      owner: parsed.values.get('--owner')?.trim() || undefined,
      ownerHome,
      json: parsed.flags.has('--json'),
    };
  }
  if (action === 'cancel') {
    rejectUnknownNamedArgs(parsed, ['--home']);
    if (parsed.positional.length !== 2 || parsed.flags.size > 0) throw new Error(buildMonitorHelpText().trim());
    const taskId = parsed.positional[1]?.trim();
    if (!taskId) throw new Error('monitor cancel 需要稳定 task ID。');
    return { action, codelarkHome: ownerHome, taskId };
  }
  throw new Error(buildMonitorHelpText().trim());
}

async function runMonitorCommand(args: string[]): Promise<void> {
  if (args.includes('-h') || args.includes('--help')) {
    process.stdout.write(buildMonitorHelpText());
    return;
  }
  const command = parseMonitorArgs(args);
  if (command.action === 'create') {
    const description = await describeConditionMonitorScript({
      pythonExecutable: command.pythonExecutable,
      scriptPath: command.scriptPath,
    });
    const task = await createRemoteConditionMonitor({
      owner: command.owner,
      ownerHome: command.ownerHome,
      label: command.label,
      scriptPath: command.scriptPath,
      pythonExecutable: command.pythonExecutable,
      ...description,
    });
    process.stdout.write(JSON.stringify({ ok: true, task }, null, 2) + '\n');
    return;
  }
  if (command.action === 'list') {
    const tasks = await listRemoteConditionMonitors({ owner: command.owner, ownerHome: command.ownerHome });
    if (command.json) process.stdout.write(JSON.stringify(tasks, null, 2) + '\n');
    else process.stdout.write(tasks.length > 0
      ? tasks.map((task) => `${task.id}\t${task.status}\t${task.label}\t${task.intervalSeconds}s`).join('\n') + '\n'
      : '没有 condition monitor。\n');
    return;
  }
  const task = await cancelRemoteConditionMonitor({
    codelarkHome: command.codelarkHome,
    taskId: command.taskId,
  });
  process.stdout.write(JSON.stringify({ ok: true, task }, null, 2) + '\n');
}

export function parseCliInvocation(argv: string[]): ParsedCliInvocation {
  const configOverrides = parseConfigCliOverrides(argv);
  if (configOverrides.unset.length > 0) {
    throw new Error('CLI --unset 暂未接入命令入口；如需单次覆盖，请使用 --set path=value。');
  }
  return {
    ...parseCliCommand(stripConfigOverrideArgs(argv)),
    configOverrides,
  };
}

export function formatRunSuccessMessage(options: {
  url: string;
  ui: UiServerStatus;
  bridge: BridgeStatus;
  wasUiRunning: boolean;
  wasBridgeRunning: boolean;
}): string {
  const uiState = options.wasUiRunning ? '本次已重启' : '本次已启动';
  const bridgeState = options.wasBridgeRunning ? '已在运行' : '本次已启动';
  const uiPid = options.ui.pid ? `，PID ${options.ui.pid}` : '';
  const bridgePid = options.bridge.pid ? `，PID ${options.bridge.pid}` : '';
  const channelCount = options.bridge.adapters?.length ?? options.bridge.channels?.length ?? 0;
  const channelLine = channelCount > 0
    ? `通道：已加载 ${channelCount} 个通道/适配器。`
    : '通道：未从状态文件读取到通道详情；可在工作台检查飞书/Lark 配置。';

  return [
    'CodeLark 启动成功。',
    `UI：正在运行，已确认进程存活（${uiState}${uiPid}）`,
    `工作台：${options.url}`,
    `Bridge：正在运行，已确认进程存活（${bridgeState}${bridgePid}）`,
    channelLine,
    '如果飞书/Lark 应用权限和事件订阅已经配置完成，现在应该可以在飞书/Lark 里给机器人发消息并看到回复。',
    '需要排查时，请在工作台查看通道状态和日志。',
  ].join('\n') + '\n';
}

export const formatOpenSuccessMessage = formatRunSuccessMessage;

interface UiServerRunLifecycle {
  stop: typeof stopUiServer;
  start: typeof ensureUiServerRunning;
}

export async function launchUiServerForRun(
  current: UiServerStatus,
  options: ServiceConfigOverrideOptions,
  lifecycle: UiServerRunLifecycle = {
    stop: stopUiServer,
    start: ensureUiServerRunning,
  },
): Promise<UiServerStatus> {
  if (current.running) {
    const stopped = await lifecycle.stop();
    if (stopped.running) {
      throw new Error(`无法停止已有 UI server${current.pid ? `（PID ${current.pid}）` : ''}，已取消启动新实例。`);
    }
  }
  return lifecycle.start(options);
}

async function runRunCommand(options: { firstRunSetup: boolean; configOverrides?: ParsedConfigCliOverrides }): Promise<void> {
  if (options.firstRunSetup) {
    await runFirstRunSetupIfNeeded(options.configOverrides?.patch);
  }
  const serviceOptions = { cli: options.configOverrides?.patch };
  const startupProjection = loadStartupProjection(serviceOptions);
  const uiBefore = getUiServerStatus();
  const bridgeBefore = getBridgeStatus();
  const bridgeAction = await resolveRunningBridgeStartAction({
    command: 'run',
    status: bridgeBefore,
    interactive: isInteractiveTerminal(),
  });
  const status = await launchUiServerForRun(uiBefore, { ...serviceOptions, startupProjection });
  if (bridgeAction === 'restart') {
    await stopBridge();
  }
  const url = getUiServerUrl(status.port);
  openBrowser(url);
  try {
    const bridge = bridgeAction === 'reuse' && bridgeBefore.running
      ? bridgeBefore
      : await startBridge({ ...serviceOptions, startupProjection });
    process.stdout.write(formatRunSuccessMessage({
      url,
      ui: status,
      bridge,
      wasUiRunning: uiBefore.running,
      wasBridgeRunning: bridgeAction === 'reuse' && bridgeBefore.running,
    }));
  } catch (error) {
    process.stdout.write(
      [
        'CodeLark 工作台已打开，但 Bridge 启动失败。',
        `UI：正在运行，已确认进程存活（${uiBefore.running ? '本次已重启' : '本次已启动'}${status.pid ? `，PID ${status.pid}` : ''}）`,
        `工作台：${url}`,
      ].join('\n') + '\n',
    );
    process.stderr.write(
      `Bridge 启动失败。请先在工作台检查配置、通道状态和日志：${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  }
}

async function main(argv = process.argv.slice(2)): Promise<void> {
  const parsed = parseCliInvocation(argv);
  const command = parsed.command;

  switch (command) {
    case 'default': {
      await runRunCommand({ firstRunSetup: true, configOverrides: parsed.configOverrides });
      return;
    }

    case 'help': {
      process.stdout.write(buildCliHelpText());
      return;
    }

    case 'version': {
      process.stdout.write(`${resolveInstalledCodelarkVersion() || 'unknown'}\n`);
      return;
    }

    case 'sessions': {
      await runSessionsCommand(parsed.args);
      return;
    }

    case 'send': {
      await runSendCommand(parsed.args);
      return;
    }

    case 'urgent': {
      await runUrgentCommand(parsed.args);
      return;
    }

    case 'monitor': {
      await runMonitorCommand(parsed.args);
      return;
    }

    case 'setup': {
      await runSetupWizard({ reason: 'manual' });
      return;
    }

    case 'install-skills':
    case 'install-codex-skills': {
      await runInstallSkillsCommand(parsed.args);
      return;
    }

    case 'start': {
      const before = getBridgeStatus();
      const bridgeAction = await resolveRunningBridgeStartAction({
        command: 'start',
        status: before,
        interactive: isInteractiveTerminal(),
      });
      if (bridgeAction === 'reuse' && before.running) {
        process.stdout.write(`Bridge already running. PID: ${before.pid || '-'}\n`);
        return;
      }
      if (bridgeAction === 'restart') {
        await stopBridge();
      }
      const status = await startBridge({ cli: parsed.configOverrides.patch });
      process.stdout.write(`Bridge started. PID: ${status.pid || '-'}\n`);
      return;
    }

    case 'run': {
      await runRunCommand({ firstRunSetup: true, configOverrides: parsed.configOverrides });
      return;
    }

    case 'url': {
      const status = getUiServerStatus();
      const url = getCurrentUiServerUrl();
      if (status.running && url) {
        process.stdout.write(`${url}\n`);
        return;
      }
      if (url) {
        process.stdout.write(`UI server is not running. Last known URL: ${url}\n`);
        process.exitCode = 1;
        return;
      }
      process.stdout.write('UI server is not running and no known URL is available.\n');
      process.exitCode = 1;
      return;
    }

    case 'stop': {
      const ui = await stopUiServer();
      const bridge = await stopBridge();
      process.stdout.write(
        `Stopped services. UI running=${ui.running ? 'yes' : 'no'}, Bridge running=${bridge.running ? 'yes' : 'no'}\n`
      );
      return;
    }

    case 'uninstall': {
      const result = await uninstallCodelarkPackage();
      process.stdout.write(
        [
          `Stopped services. UI running=${result.ui.running ? 'yes' : 'no'}, Bridge running=${result.bridge.running ? 'yes' : 'no'}`,
          result.autostart.installed ? `Bridge autostart still installed: ${result.autostart.taskName}` : 'Bridge autostart removed.',
          `Background npm uninstall scheduled via ${result.npmCommand}.`,
          `Log: ${result.logPath}`,
          '当前命令退出后，后台会尝试执行 npm uninstall -g codelark。',
          '这一步不是立即完成；如需确认结果，请查看上面的日志文件。',
          '如果几秒后 codelark 仍可执行，请手动运行：npm uninstall -g codelark',
          '本命令不会删除 ~/.codelark 或 ~/.codex/skills/codelark，请按需手动删除。',
        ].join('\n') + '\n',
      );
      return;
    }

    case 'status': {
      const ui = getUiServerStatus();
      const bridge = getBridgeStatus();
      const url = getCurrentUiServerUrl();
      const autostart = await getBridgeAutostartStatus();
      process.stdout.write(
        [
          `UI: ${ui.running ? 'running' : 'stopped'}${url ? ` (${url})` : ''}`,
          `Bridge: ${bridge.running ? 'running' : 'stopped'}`,
          `Bridge Autostart: ${autostart.installed ? (autostart.enabled ? 'enabled' : 'disabled') : 'not installed'}`,
        ].join('\n') + '\n'
      );
      return;
    }

    case 'codex-desktop': {
      const action = parsed.args.length === 1 ? parsed.args[0] : undefined;
      if (action === 'sync') {
        const env = buildCodexTuiEnv();
        const remote = await prepareCodexDesktopRemote({
          env,
          executable: resolveCodexCliExecutable({ env }),
          syncPolicy: 'restart-stale',
        });
        if (!remote) {
          process.stdout.write('当前未启用共享 Codex Desktop 后端（非 macOS、未检测到 Desktop，或已禁用）。\n');
        } else if (remote.serverRestarted) {
          process.stdout.write('已检测到 Codex CLI 版本或路径变更，并已重启共享 Codex 后端；Desktop 会自动重连。\n');
        } else {
          process.stdout.write('共享 Codex 后端已是最新版本，无需重启。\n');
        }
        return;
      }
      if (action !== 'disable') {
        throw new Error('用法: codelark codex-desktop <sync|disable>');
      }
      await disableCodexDesktopRemote();
      process.stdout.write('已停止 CodeLark 管理的共享后端并关闭自动接入。请退出并重新打开 Desktop，以恢复其默认启动方式。\n');
      return;
    }

    case 'cursor-desktop-patch': {
      const command = parseNamedArgs(parsed.args);
      rejectUnknownNamedArgs(command, ['--app'], ['--allow-app-modification', '--dry-run']);
      const action = command.positional[0] || 'status';
      const usage = '用法: codelark cursor-desktop-patch <status|install|uninstall|restore> [--app <Cursor.app>] [--allow-app-modification | --dry-run]';
      if (command.positional.length > 1
        || [...command.flags].some((flag) => !['--allow-app-modification', '--dry-run'].includes(flag))
        || [...command.values.keys()].some((flag) => flag !== '--app')
        || (command.flags.has('--allow-app-modification') && action !== 'install')
        || (command.flags.has('--dry-run') && !['install', 'uninstall', 'restore'].includes(action))) throw new Error(usage);
      const appPath = command.values.get('--app')?.trim() || undefined;
      const result = action === 'status' ? inspectCursorDesktopPatch(appPath)
        : action === 'install'
          ? command.flags.has('--allow-app-modification') && !command.flags.has('--dry-run')
            ? installCursorDesktopRealtimePatch(appPath, { allowAppModification: true })
            : planCursorDesktopPatchInstall(appPath)
          : action === 'uninstall' || action === 'restore'
            ? restoreCursorDesktopRealtimePatch(appPath, { dryRun: command.flags.has('--dry-run') })
            : undefined;
      if (!result) throw new Error(usage);
      process.stdout.write(`${JSON.stringify({ ok: true, ...result }, null, 2)}\n`);
      return;
    }

    case 'autostart': {
      const subcommand = parsed.args[0] || 'status';
      switch (subcommand) {
        case 'status': {
          const status = await getBridgeAutostartStatus();
          process.stdout.write(
            [
              `Supported: ${status.supported ? 'yes' : 'no'}`,
              `Installed: ${status.installed ? 'yes' : 'no'}`,
              `Enabled: ${status.enabled ? 'yes' : 'no'}`,
              `Mode: ${status.mode}`,
              `Task: ${status.taskName}`,
              status.runAsUser ? `Run As: ${status.runAsUser}` : undefined,
              status.state ? `State: ${status.state}` : undefined,
              status.error ? `Error: ${status.error}` : undefined,
            ].filter(Boolean).join('\n') + '\n',
          );
          return;
        }
        case 'install': {
          await ensureWindowsAdminSession();
          const password = await promptHidden('请输入当前 Windows 登录密码（用于创建开机启动任务）: ');
          const status = await installBridgeAutostart(password);
          process.stdout.write(`Bridge autostart installed. Task: ${status.taskName}\n`);
          return;
        }
        case 'uninstall': {
          const status = await uninstallBridgeAutostart();
          process.stdout.write(
            status.installed
              ? `Bridge autostart task still exists: ${status.taskName}\n`
              : 'Bridge autostart removed.\n',
          );
          return;
        }
        default:
          process.stderr.write(`未知 autostart 命令：${subcommand}\n`);
          process.stdout.write(`用法: ${PRIMARY_CLI_NAME} autostart [status|install|uninstall]\n`);
          process.exitCode = 1;
          return;
      }
    }

    default:
      process.stderr.write(`未知命令：${parsed.rawCommand || ''}\n`);
      process.stdout.write(buildCliHelpText());
      process.exitCode = 1;
  }
}

function realFileUrlFromPath(filePath: string): string {
  const resolved = path.resolve(filePath);
  try {
    return pathToFileURL(fs.realpathSync(resolved)).href;
  } catch {
    return pathToFileURL(resolved).href;
  }
}

function realFileUrlFromModuleUrl(moduleUrl: string): string {
  try {
    return realFileUrlFromPath(fileURLToPath(moduleUrl));
  } catch {
    return moduleUrl;
  }
}

export function isDirectCliRun(
  entrypoint = process.argv[1],
  moduleUrl = import.meta.url,
): boolean {
  if (!entrypoint) return false;
  return realFileUrlFromModuleUrl(moduleUrl) === realFileUrlFromPath(entrypoint);
}

if (isDirectCliRun()) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
