import '../../setup/test-setup.js';

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';

import {
  buildCliHelpText,
  buildMonitorHelpText,
  buildSendHelpText,
  buildSessionsHelpText,
  buildUrgentHelpText,
  formatInstallSkillsRestartGuidance,
  formatRunSuccessMessage,
  formatRunningBridgePrompt,
  formatSendResult,
  formatSessionsJson,
  formatSessionsTable,
  formatUrgentResult,
  isDirectCliRun,
  launchUiServerForRun,
  parseCliCommand,
  parseCliInvocation,
  parseMonitorArgs,
  parseSendArgs,
  parseSessionSelectorArgs,
  parseUrgentArgs,
  resolveRunningBridgeStartAction,
} from '../../../entrypoints/cli.js';

describe('cli entrypoint', () => {
  it('parses default, help, run/open, and nested autostart commands', () => {
    assert.deepEqual(parseCliCommand([]), { command: 'default', args: [] });
    assert.deepEqual(parseCliCommand(['help']), { command: 'help', args: [] });
    assert.deepEqual(parseCliCommand(['--help']), { command: 'help', args: [] });
    assert.deepEqual(parseCliCommand(['-h']), { command: 'help', args: [] });
    assert.deepEqual(parseCliCommand(['--version']), { command: 'version', args: [] });
    assert.deepEqual(parseCliCommand(['-v']), { command: 'version', args: [] });
    assert.equal(parseCliInvocation(['--help']).command, 'help');
    assert.deepEqual(parseCliCommand(['autostart', 'install']), {
      command: 'autostart',
      args: ['install'],
    });
    assert.deepEqual(parseCliCommand(['run']), { command: 'run', args: [] });
    assert.deepEqual(parseCliCommand(['sessions', '--query', 'diffusion']), {
      command: 'sessions',
      args: ['--query', 'diffusion'],
    });
    assert.deepEqual(parseCliCommand(['send', 'message']), { command: 'send', args: ['message'] });
    assert.deepEqual(parseCliCommand(['monitor', 'list']), { command: 'monitor', args: ['list'] });
    assert.deepEqual(parseCliCommand(['cursor-desktop-patch', 'install']), {
      command: 'cursor-desktop-patch',
      args: ['install'],
    });
    assert.deepEqual(parseCliCommand(['open']), { command: 'run', args: [], rawCommand: 'open' });
  });

  it('parses Agent input and official Feishu message delivery', () => {
    assert.deepEqual(parseSendArgs([
      'agent', '--source', 'source-session', '--source-home', '/source',
      '--target', 'target-session', '--home', '/target', '--text', '  multi\nline  ',
      '--idempotency-key', 'monitor-uuid',
    ]), {
      mode: 'agent', source: 'source-session', sourceHome: '/source',
      target: 'target-session', targetHome: '/target', text: '  multi\nline  ',
      idempotencyKey: 'monitor-uuid',
    });
    assert.deepEqual(parseSendArgs([
      'agent', '--source', 'source-session', '--target', 'target-session', '--text', 'refresh #1',
      '--thread-key', 'exp28-guard', '--thread-title', 'EXP-28 守护',
    ]), {
      mode: 'agent', source: 'source-session', sourceHome: undefined,
      target: 'target-session', targetHome: undefined, text: 'refresh #1',
      threadKey: 'exp28-guard', threadTitle: 'EXP-28 守护',
    });
    assert.deepEqual(parseSendArgs([
      'agent', '--source', 'source-session', '--target', 'target-session', '--text', 'refresh #2',
      '--reply-to', 'om_existing_topic',
    ]), {
      mode: 'agent', source: 'source-session', sourceHome: undefined,
      target: 'target-session', targetHome: undefined, text: 'refresh #2',
      replyToMessageId: 'om_existing_topic',
    });
    assert.throws(() => parseSendArgs([
      'agent', '--source', 's', '--target', 't', '--text', 'x',
      '--reply-to', 'om_1', '--thread-key', 'k',
    ]), /不能同时使用/u);
    assert.throws(() => parseSendArgs([
      'agent', '--source', 's', '--target', 't', '--text', 'x',
      '--reply-to', 'om_1', '--thread-title', 'title',
    ]), /不能同时使用/u);
    assert.throws(() => parseSendArgs([
      'agent', '--source', 's', '--target', 't', '--text', 'x', '--reply-to', 'manual:abc',
    ]), /manual:/u);
    assert.throws(() => parseSendArgs([
      'agent', '--source', 's', '--target', 't', '--text', 'x', '--thread-key', '   ',
    ]), /--thread-key 不能为空/u);
    assert.deepEqual(parseSendArgs([
      'message', '--target', 'target-session', '--msg-type', 'interactive',
      '--content', '{"header":{"template":"green"}}', '--reply-to', 'om_monitor_origin',
    ]), {
      mode: 'message', target: 'target-session', targetHome: undefined,
      msgType: 'interactive', content: { header: { template: 'green' } }, replyToMessageId: 'om_monitor_origin',
    });
    assert.match(buildSendHelpText(), /msg_type \+ content/u);
    assert.match(buildSendHelpText(), /--thread-key/u);
    assert.match(buildSendHelpText(), /可选.*\/thread-mode on/u);
    assert.match(buildSendHelpText(), /ok=true.*非零状态.*检查结果/su);
    assert.deepEqual(JSON.parse(formatSendResult({
      bridgeSessionId: 'target-session',
      chatName: '目标群',
    }, 'agent')), {
      ok: true,
      target: 'target-session',
      chat_name: '目标群',
      delivery: 'agent',
    });
    assert.deepEqual(JSON.parse(formatSendResult({
      bridgeSessionId: 'target-session',
      chatName: '目标群',
      threadKey: 'exp28-guard',
    }, 'agent')), {
      ok: true,
      target: 'target-session',
      chat_name: '目标群',
      delivery: 'agent',
      thread_key: 'exp28-guard',
    });
  });

  it('parses stable condition monitor create, list, and cancel commands', () => {
    assert.deepEqual(parseMonitorArgs([
      'create', '--owner', 'owner-session', '--home', '/owner',
      '--script', '/tmp/check.py', '--python', 'python3', '--label', 'Ray ready',
    ]), {
      action: 'create', owner: 'owner-session', ownerHome: '/owner',
      scriptPath: path.resolve('/tmp/check.py'), pythonExecutable: 'python3', label: 'Ray ready',
    });
    assert.deepEqual(parseMonitorArgs(['list', '--owner', 'owner-session', '--json']), {
      action: 'list', owner: 'owner-session', ownerHome: undefined, json: true,
    });
    assert.deepEqual(parseMonitorArgs(['list', '--home', '/owner', '--json']), {
      action: 'list', owner: undefined, ownerHome: '/owner', json: true,
    });
    assert.deepEqual(parseMonitorArgs(['cancel', 'stable-id', '--home', '/owner']), {
      action: 'cancel', codelarkHome: '/owner', taskId: 'stable-id',
    });
    assert.throws(() => parseMonitorArgs(['cancel', 'stable-id', '--owner', 'owner-session']), /未知选项/u);
    assert.match(buildMonitorHelpText(), /stable-task-id/u);
  });

  it('parses one composite selector for listing and sending', () => {
    assert.deepEqual(parseSessionSelectorArgs([
      '--home', '/srv/qaq',
      '--chat-name=[qaq]diffusion-gamma-rl',
      '--bot-name', 'gamma',
      '--runtime', 'codex',
      '--status', 'idle',
      '--target', 'bridge-1',
      '--query', 'diffusion',
      '--json',
    ]), {
      help: false,
      json: true,
      selector: {
        codelarkHome: '/srv/qaq',
        chatName: '[qaq]diffusion-gamma-rl',
        botName: 'gamma',
        runtime: 'codex',
        runtimeStatus: 'idle',
        chatId: 'bridge-1',
        query: 'diffusion',
      },
    });
    assert.throws(() => parseSessionSelectorArgs(['diffusion']), /未知 session 筛选选项/u);
    assert.throws(() => parseSessionSelectorArgs(['--chat-name']), /需要参数/u);
  });

  it('renders compact human and JSON session results', () => {
    const sessions = [{
      codelarkHome: '/srv/qaq',
      internalChatId: 'chat-1',
      platformChatId: 'oc_1',
      bridgeSessionId: 'bridge-1',
      chatName: '[qaq]diffusion-gamma-rl',
      agentName: 'gamma',
      channelType: 'feishu',
      runtime: 'codex',
      runtimeStatus: 'idle',
      cwd: '/workspace/gamma',
    }];
    assert.match(formatSessionsTable(sessions), /\[qaq\]diffusion-gamma-rl\tgamma\tcodex/u);
    assert.deepEqual(JSON.parse(formatSessionsJson(sessions)), [{
      target: 'bridge-1',
      chat_name: '[qaq]diffusion-gamma-rl',
      bot_name: 'gamma',
      codelark_home: '/srv/qaq',
      runtime: 'codex',
      runtime_status: 'idle',
      cwd: '/workspace/gamma',
    }]);
    assert.deepEqual(JSON.parse(formatSessionsJson([{ ...sessions[0], threadMode: true }])), [{
      target: 'bridge-1',
      chat_name: '[qaq]diffusion-gamma-rl',
      bot_name: 'gamma',
      codelark_home: '/srv/qaq',
      runtime: 'codex',
      runtime_status: 'idle',
      thread_mode: true,
      cwd: '/workspace/gamma',
    }]);
    assert.match(buildSessionsHelpText(), /--chat-name/u);
    assert.match(buildSessionsHelpText(), /发现结果中的 target/u);
  });

  it('parses config overrides before dispatching the command', () => {
    assert.deepEqual(parseCliInvocation([
      '--set', 'runtime.agent=claude',
      'run',
      '--set', 'runtime.codex.provider=tmux',
    ]), {
      command: 'run',
      args: [],
      configOverrides: {
        patch: {
          runtime: {
            agent: 'claude',
            codex: { provider: 'tmux' },
          },
        },
        unset: [],
      },
    });

    assert.deepEqual(parseCliInvocation([
      'run',
      '--set', 'runtime.agent=kimi',
      '--set', 'runtime.kimi.model=moonshot-v1-test',
      '--set', 'runtime.kimi.provider=tmux',
    ]), {
      command: 'run',
      args: [],
      configOverrides: {
        patch: {
          runtime: {
            agent: 'kimi',
            kimi: {
              model: 'moonshot-v1-test',
              provider: 'tmux',
            },
          },
        },
        unset: [],
      },
    });
  });

  it('rejects CLI unset at command entrypoints until reset semantics are defined', () => {
    assert.throws(
      () => parseCliInvocation(['run', '--unset', 'runtime.codex.model']),
      /CLI --unset 暂未接入命令入口/,
    );
  });

  it('renders actionable help for common local service flows', () => {
    const help = buildCliHelpText();
    assert.match(help, /cursor-desktop-patch install/u);

    assert.match(help, /CodeLark v\d+\.\d+\.\d+ 本地桥接服务/);
    assert.match(help, /codelark\s+打开本地工作台，并启动 Bridge/);
    assert.match(help, /codelark run\s+显式打开工作台并启动 Bridge/);
    assert.doesNotMatch(help, /codelark open\s+显式打开工作台并启动 Bridge/);
    assert.match(help, /codelark setup\s+配置或重新配置飞书\/Lark 凭据/);
    assert.match(help, /autostart install\s+安装 Windows Bridge 开机启动任务/);
    assert.match(help, /sessions \[筛选条件\]/u);
    assert.match(help, /--set path=value/);
    assert.match(help, /-v, --version\s+显示 CodeLark 版本/);
    assert.match(help, /~\/\.codelark\/config\.toml/);
    assert.match(help, /~\/\.codelark\/logs\//);
  });

  it('tells skill installers to restart every supported runtime session', () => {
    const guidance = formatInstallSkillsRestartGuidance();

    assert.match(guidance, /Codex/);
    assert.match(guidance, /Claude Code/);
    assert.match(guidance, /Kimi Code/);
  });

  it('renders run success with explicit UI, bridge, and IM readiness guidance', () => {
    const text = formatRunSuccessMessage({
      url: 'http://127.0.0.1:17373',
      ui: { running: true, pid: 111, port: 17373 },
      bridge: {
        running: true,
        pid: 222,
        adapters: [{
          channelType: 'feishu',
          channelProvider: 'feishu',
          running: true,
          connectedAt: '2026-06-04T00:00:00.000Z',
          lastMessageAt: null,
          error: null,
        }],
      },
      wasUiRunning: false,
      wasBridgeRunning: true,
    });

    assert.match(text, /CodeLark 启动成功。/);
    assert.match(text, /UI：正在运行，已确认进程存活（本次已启动，PID 111）/);
    assert.match(text, /Bridge：正在运行，已确认进程存活（已在运行，PID 222）/);
    assert.match(text, /工作台：http:\/\/127\.0\.0\.1:17373/);
    assert.match(text, /现在应该可以在飞书\/Lark 里给机器人发消息并看到回复/);
  });

  it('reports a restarted UI instead of claiming the old process was reused', () => {
    const text = formatRunSuccessMessage({
      url: 'http://127.0.0.1:4781',
      ui: { running: true, pid: 222, port: 4781 },
      bridge: { running: true, pid: 333 },
      wasUiRunning: true,
      wasBridgeRunning: true,
    });

    assert.match(text, /UI：正在运行，已确认进程存活（本次已重启，PID 222）/);
    assert.doesNotMatch(text, /UI.*已在运行/);
  });

  it('restarts an already-running UI before launching the current bundle', async () => {
    const events: string[] = [];
    const status = await launchUiServerForRun(
      { running: true, pid: 111, port: 4781 },
      {},
      {
        stop: async () => {
          events.push('stop:111');
          return { running: false, pid: 111, port: 4781 };
        },
        start: async () => {
          events.push('start');
          return { running: true, pid: 222, port: 4781 };
        },
      },
    );

    assert.deepEqual(events, ['stop:111', 'start']);
    assert.deepEqual(status, { running: true, pid: 222, port: 4781 });
  });

  it('does not start a second UI when the old process fails to stop', async () => {
    let starts = 0;
    await assert.rejects(
      launchUiServerForRun(
        { running: true, pid: 111, port: 4781 },
        {},
        {
          stop: async () => ({ running: true, pid: 111, port: 4781 }),
          start: async () => {
            starts += 1;
            return { running: true, pid: 222, port: 4781 };
          },
        },
      ),
      /无法停止已有 UI server.*PID 111/,
    );
    assert.equal(starts, 0);
  });

  it('asks interactive start/run callers whether to restart an already-running Bridge', async () => {
    const running = { running: true, pid: 222 };
    assert.equal(formatRunningBridgePrompt('start', running), 'Bridge 已经在运行（PID 222）。是否先停止已有实例并重新执行 codelark start？');

    const restart = await resolveRunningBridgeStartAction({
      command: 'start',
      status: running,
      prompt: async (question) => {
        assert.equal(question, 'Bridge 已经在运行（PID 222）。是否先停止已有实例并重新执行 codelark start？');
        return true;
      },
    });
    assert.equal(restart, 'restart');

    assert.equal(await resolveRunningBridgeStartAction({
      command: 'run',
      status: running,
      interactive: false,
    }), 'reuse');

    assert.equal(await resolveRunningBridgeStartAction({
      command: 'run',
      status: { running: false },
      prompt: async () => {
        throw new Error('prompt should not run when Bridge is stopped');
      },
    }), 'start');
  });

  it('treats npm bin symlinks as direct CLI runs', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codelark-cli-entrypoint-'));
    try {
      const realEntrypoint = path.join(tempDir, 'dist', 'cli.mjs');
      const binDir = path.join(tempDir, 'bin');
      const symlinkEntrypoint = path.join(binDir, 'codelark');

      fs.mkdirSync(path.dirname(realEntrypoint), { recursive: true });
      fs.mkdirSync(binDir, { recursive: true });
      fs.writeFileSync(realEntrypoint, '#!/usr/bin/env node\n');
      fs.symlinkSync(realEntrypoint, symlinkEntrypoint);

      assert.equal(isDirectCliRun(symlinkEntrypoint, pathToFileURL(realEntrypoint).href), true);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('parses urgent delivery and status commands with rate-limit guidance', () => {
    assert.deepEqual(parseCliCommand(['urgent', '--target', 's1']), {
      command: 'urgent',
      args: ['--target', 's1'],
    });
    assert.deepEqual(parseUrgentArgs([
      '--target', 'bridge-1', '--home', '/srv/home',
      '--text', '需要您审批权限', '--user-id', 'ou_1, ou_2, ou_1',
      '--reply-to', 'om_parent', '--idempotency-key', 'u-1',
    ]), {
      action: 'send',
      target: 'bridge-1',
      codelarkHome: '/srv/home',
      text: '需要您审批权限',
      userIds: ['ou_1', 'ou_2'],
      replyToMessageId: 'om_parent',
      idempotencyKey: 'u-1',
    });
    assert.deepEqual(parseUrgentArgs([
      '--chat-name', '审批群', '--bot-name', 'kasumi', '--message-id', 'om_card_1',
    ]), {
      action: 'send',
      target: { chatName: '审批群', botName: 'kasumi' },
      codelarkHome: undefined,
      messageId: 'om_card_1',
    });
    assert.deepEqual(parseUrgentArgs(['status', '--home', '/srv/home', '--json']), {
      action: 'status',
      codelarkHome: '/srv/home',
      json: true,
    });
    assert.throws(() => parseUrgentArgs([]), /--target.*需要参数/u);
    assert.throws(() => parseUrgentArgs(['--target', 'b1', '--message-id', 'om_1', '--text', 'hi']), /不能同时指定/u);
    assert.throws(() => parseUrgentArgs(['--target', 'b1', '--reply-to', 'om_1']), /需要配合 --text/u);
    assert.match(buildUrgentHelpText(), /1 分钟最多加急 1 次.*1 小时最多加急 10 次/u);
    assert.match(buildCliHelpText(), /urgent/u);
    assert.deepEqual(JSON.parse(formatUrgentResult({
      bridgeSessionId: 'bridge-1',
      chatName: '审批群',
    }, {
      messageId: 'om_card_1',
      userIds: ['ou_1'],
      sentMessage: false,
      rateLimit: {
        minuteUsed: 1,
        minuteLimit: 1,
        hourUsed: 2,
        hourLimit: 10,
      },
    })), {
      ok: true,
      target: 'bridge-1',
      chat_name: '审批群',
      message_id: 'om_card_1',
      user_ids: ['ou_1'],
      sent_message: false,
      rate_limit: {
        minute_used: 1,
        minute_limit: 1,
        hour_used: 2,
        hour_limit: 10,
      },
    });
  });
});
