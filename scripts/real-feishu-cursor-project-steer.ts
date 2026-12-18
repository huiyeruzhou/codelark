#!/usr/bin/env node
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import { createConfigService } from '../src/configuration/service.js';
import { getCursorDesktopModels, listCursorDesktopThreads, sendCursorDesktopMessage } from '../src/runtime/cursor/desktop-bridge-client.js';

const execFileAsync = promisify(execFile);

function parseEnvFile(filePath: string): Record<string, string> {
  const result: Record<string, string> = {};
  if (!fs.existsSync(filePath)) return result;
  for (const rawLine of fs.readFileSync(filePath, 'utf8').split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      try {
        value = JSON.parse(value);
      } catch {
        value = value.slice(1, -1);
      }
    }
    result[key] = value;
  }
  return result;
}

function valueArg(argv: string[], flag: string, fallback: string): string {
  const idx = argv.indexOf(flag);
  if (idx >= 0 && argv[idx + 1]) return argv[idx + 1]!;
  return fallback;
}

async function waitFor<T>(
  predicate: () => Promise<T | false | null | undefined> | T | false | null | undefined,
  label: string,
  timeoutMs = 90_000,
  intervalMs = 1_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await predicate();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out waiting for ${label}${lastError ? `: ${String(lastError)}` : ''}`);
}

function markdownText(value: unknown): string {
  if (!value || typeof value !== 'object') return '';
  const record = value as Record<string, unknown>;
  if (record.tag === 'markdown' && typeof record.content === 'string') return record.content;
  if (typeof record.text === 'string') return record.text;
  return Object.values(record)
    .map((item) => Array.isArray(item) ? item.map(markdownText).join('\n') : markdownText(item))
    .filter(Boolean)
    .join('\n');
}

function cardAllText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object') return '';
  if (Array.isArray(value)) return value.map(cardAllText).filter(Boolean).join('\n');
  return Object.values(value as Record<string, unknown>).map(cardAllText).filter(Boolean).join('\n');
}

function parseBodyContent(item: any): any {
  const raw = item?.body?.content;
  if (typeof raw !== 'string') return {};
  try {
    return JSON.parse(raw);
  } catch {
    return { text: raw };
  }
}

async function main(): Promise<void> {
  assert.equal(
    process.env.CODELARK_REAL_FEISHU_E2E,
    '1',
    'Set CODELARK_REAL_FEISHU_E2E=1 to run the real Feishu Cursor Projects steer E2E test.',
  );

  const argv = process.argv.slice(2);
  const testEnvFile = valueArg(
    argv,
    '--test-env-file',
    path.join(os.homedir(), '.codelark', 'real-feishu-e2e', 'test.env'),
  );
  const loadedEnv = parseEnvFile(testEnvFile);
  const envVal = (key: string): string => process.env[key] || loadedEnv[key] || '';

  const appId = envVal('CODELARK_REAL_FEISHU_TEST_APP_ID');
  const appSecret = envVal('CODELARK_REAL_FEISHU_TEST_APP_SECRET');
  const site = (envVal('CODELARK_REAL_FEISHU_TEST_SITE') || 'feishu') as 'feishu' | 'lark';
  const authHome = envVal('CODELARK_REAL_FEISHU_AUTH_HOME');
  const larkConfigDir = envVal('CODELARK_REAL_FEISHU_TEST_LARK_CLI_CONFIG_DIR');
  const larkXdgDataHome = envVal('CODELARK_REAL_FEISHU_TEST_LARK_CLI_XDG_DATA_HOME');
  assert(appId && appSecret, 'Missing CODELARK_REAL_FEISHU_TEST_APP_ID or CODELARK_REAL_FEISHU_TEST_APP_SECRET');
  assert(authHome && larkConfigDir && larkXdgDataHome, 'Missing isolated lark-cli auth paths in test.env');

  const productionConfig = createConfigService({
    codelarkHome: path.join(os.homedir(), '.codelark'),
    env: {},
    migrate: false,
  }).snapshot().config;
  assert(
    !productionConfig.channels.some((c) => c.config.appId === appId),
    'Refusing to run real Feishu E2E against a production CodeLark Feishu App ID.',
  );

  const threadId = valueArg(
    argv,
    '--thread-id',
    process.env.CODELARK_REAL_FEISHU_CURSOR_PROJECT_ID || '',
  );
  assert(
    threadId,
    'Missing target Cursor Project thread ID: pass --thread-id <bc-...> or set CODELARK_REAL_FEISHU_CURSOR_PROJECT_ID.',
  );
  const retainGroup = argv.includes('--keep-group') || process.env.CODELARK_REAL_FEISHU_RETAIN_GROUP === '1';
  const runId = valueArg(argv, '--run-id', `cursor-project-steer-${Date.now()}`);
  const steerMarker = `FEISHU_STEER_OK_${runId.replace(/[^A-Za-z0-9]/g, '_').slice(-16)}`;
  const outputPath = valueArg(
    argv,
    '--output',
    path.join(os.tmpdir(), `codelark-real-feishu-${runId}.json`),
  );

  const larkEnv: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: authHome,
    LARKSUITE_CLI_CONFIG_DIR: larkConfigDir,
    XDG_DATA_HOME: larkXdgDataHome,
  };

  async function larkCli(args: string[]): Promise<any> {
    const { stdout } = await execFileAsync('lark-cli', args, {
      env: larkEnv,
      timeout: 30_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    return JSON.parse(stdout);
  }

  async function larkApi(
    method: 'GET' | 'POST' | 'DELETE',
    apiPath: string,
    options: { as?: 'user' | 'bot'; params?: Record<string, string | number>; data?: unknown } = {},
  ): Promise<any> {
    const args = ['api', method, apiPath, '--as', options.as || 'user'];
    if (options.params) args.push('--params', JSON.stringify(options.params));
    if (options.data) args.push('--data', JSON.stringify(options.data));
    return larkCli(args);
  }

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'clk-cursor-proj-feishu-'));
  const isolatedCodelarkHome = path.join(root, 'codelark-home');
  const workspaceDir = path.join(root, 'workspace');
  fs.mkdirSync(workspaceDir, { recursive: true });
  const channelId = `feishu-cursor-project-e2e-${process.pid}`;
  const lockPath = path.join(
    os.tmpdir(),
    `clk-real-feishu-app-${crypto.createHash('sha256').update(`feishu:${appId}`).digest('hex').slice(0, 16)}.lock`,
  );

  const report: Record<string, any> = {
    runId,
    threadId,
    steerMarker,
    root,
    passed: false,
    checks: {},
  };
  const saveReport = () => {
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    fs.writeFileSync(outputPath, JSON.stringify(report, null, 2));
  };
  const stage = (name: string) => {
    report.stage = name;
    saveReport();
    process.stdout.write(`[real-feishu-cursor-project-steer] ${name}\n`);
  };

  let child: ChildProcess | undefined;
  let chatId: string | undefined;
  let locked = false;

  try {
    stage('preflight-cursor-desktop-bridge');
    const liveThreads = await listCursorDesktopThreads();
    const targetThread = liveThreads.find((t) => t.id === threadId);
    assert(
      targetThread && targetThread.source === 'cloud',
      `Target Cursor Project thread ${threadId} is not live in Desktop Bridge v4 (found ${liveThreads.length} threads).`,
    );
    report.targetThread = { id: targetThread.id, title: targetThread.title, source: targetThread.source, status: targetThread.status };

    stage('preflight-feishu-auth');
    const authStatus = await larkCli(['auth', 'status']);
    const userOpenId = authStatus.identities?.user?.openId || authStatus.identities?.user?.open_id;
    assert(authStatus.identities?.user?.available && userOpenId, 'Test Feishu user identity is unavailable.');
    const botInfo = await larkApi('GET', '/open-apis/bot/v3/info/', { as: 'bot' });
    const botOpenId = botInfo.bot?.open_id || botInfo.data?.bot?.open_id;
    assert(botOpenId, 'Failed to resolve test Feishu bot open_id.');
    report.feishu = { appId, userOpenId, botOpenId };

    if (fs.existsSync(lockPath)) {
      const old = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      try {
        process.kill(old.pid, 0);
        throw new Error(`Isolated real-Feishu test app is already locked by pid ${old.pid}`);
      } catch (err: any) {
        if (err?.code !== 'ESRCH') throw err;
      }
      fs.unlinkSync(lockPath);
    }
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, runId }), { flag: 'wx', mode: 0o600 });
    locked = true;

    stage('configure-isolated-codelark-home');
    createConfigService({ codelarkHome: isolatedCodelarkHome, env: {}, migrate: false }).replace(
      { kind: 'home' },
      {
        schemaVersion: 2,
        bridge: { defaultWorkspace: workspaceDir },
        runtime: {
          agent: 'cursor',
          cursor: { provider: 'acp' },
        },
        channels: [
          {
            id: channelId,
            provider: 'feishu',
            enabled: true,
            config: {
              appId,
              appSecret,
              site,
              requireMention: false,
              streamingEnabled: true,
              feedbackMarkdownEnabled: true,
              historyMessageLimit: 1,
            },
          },
        ],
      },
    );

    const daemonEnv: NodeJS.ProcessEnv = {
      ...process.env,
      CODELARK_HOME: isolatedCodelarkHome,
      CODELARK_DISABLE_DAILY_VERSION_CHECK: '1',
      CODELARK_CODEX_APP_SERVER: '0',
      CODELARK_CODEX_DESKTOP_REMOTE: '0',
    };

    stage('create-product-feishu-test-group');
    const groupFile = path.join(root, 'group.json');
    await execFileAsync(
      process.execPath,
      [
        '--import', 'tsx', 'scripts/real-feishu-product-new-session.ts',
        '--channel-type', channelId,
        '--user-open-id', userOpenId,
        '--group-name', `CodeLark Project Steer ${runId.slice(-8)}`,
        '--workdir', workspaceDir,
        '--run-id', runId,
        '--output', groupFile,
      ],
      { env: daemonEnv, cwd: process.cwd(), timeout: 120_000, maxBuffer: 4 * 1024 * 1024 },
    );
    const group = JSON.parse(fs.readFileSync(groupFile, 'utf8'));
    chatId = group.chatId;
    assert(chatId, `Failed to create product Feishu test group: ${JSON.stringify(group)}`);
    report.chatId = chatId;
    report.group = group;

    stage('launch-isolated-daemon');
    const daemonLogPath = path.join(root, 'daemon.log');
    const logFd = fs.openSync(daemonLogPath, 'w');
    child = spawn(process.execPath, ['--import', 'tsx', 'src/entrypoints/daemon.ts'], {
      env: daemonEnv,
      cwd: process.cwd(),
      stdio: ['ignore', logFd, logFd],
    });
    fs.closeSync(logFd);
    report.daemonPid = child.pid;
    report.daemonLogPath = daemonLogPath;

    await waitFor(() => {
      try {
        const status = JSON.parse(fs.readFileSync(path.join(isolatedCodelarkHome, 'runtime', 'status.json'), 'utf8'));
        return status.running && Array.isArray(status.channels) && status.channels.includes(channelId);
      } catch {
        return false;
      }
    }, 'isolated CodeLark daemon ready', 45_000, 500);
    await new Promise((resolve) => setTimeout(resolve, 1_500));

    async function sendUserMessage(text: string, mentionBot = false): Promise<string> {
      const payloadText = mentionBot ? `<at user_id="${botOpenId}">bot</at> ${text}` : text;
      const res = await larkApi('POST', '/open-apis/im/v1/messages', {
        as: 'user',
        params: { receive_id_type: 'chat_id' },
        data: {
          receive_id: chatId,
          msg_type: 'text',
          content: JSON.stringify({ text: payloadText }),
          uuid: crypto.randomUUID(),
        },
      });
      const messageId = res.data?.message_id;
      assert(messageId, `Failed to send Feishu message: ${JSON.stringify(res)}`);
      return messageId;
    }

    async function listRecentMessages(): Promise<any[]> {
      const res = await larkApi('GET', '/open-apis/im/v1/messages', {
        as: 'user',
        params: {
          container_id_type: 'chat',
          container_id: chatId!,
          page_size: 50,
          sort_type: 'ByCreateTimeDesc',
        },
      });
      return res.data?.items || [];
    }

    async function readMessage(messageId: string): Promise<any> {
      const res = await larkApi('GET', `/open-apis/im/v1/messages/${messageId}`, {
        as: 'user',
        params: { card_msg_content_type: 'user_card_content' },
      });
      return res.data?.items?.[0] || res.data;
    }

    stage('switch-feishu-chat-runtime-to-cursor');
    const runtimeMsgId = await sendUserMessage('/runtime cursor', true);
    report.runtimeMsgId = runtimeMsgId;
    const runtimeReply = await waitFor(async () => {
      const items = await listRecentMessages();
      for (const item of items) {
        if (item.sender?.id !== appId) continue;
        const text = markdownText(parseBodyContent(item));
        if (text.toLowerCase().includes('cursor')) {
          return { messageId: item.message_id, text };
        }
      }
      return false;
    }, 'Feishu /runtime cursor confirmation', 30_000, 1_000);
    report.checks.runtimeSwitchedToCursor = true;
    report.runtimeReply = runtimeReply;
    const commandReplyIds = new Set<string>([runtimeReply.messageId]);

    stage('query-feishu-threads-list');
    const threadsMsgId = await sendUserMessage('/t', true);
    report.threadsMsgId = threadsMsgId;
    const threadsReply = await waitFor(async () => {
      const items = await listRecentMessages();
      for (const item of items) {
        if (item.sender?.id !== appId || commandReplyIds.has(item.message_id)) continue;
        const full = item.msg_type === 'interactive' ? await readMessage(item.message_id) : item;
        const text = cardAllText(parseBodyContent(full));
        if (text.includes(targetThread.title) && (text.includes(threadId) || text.includes(threadId.slice(0, 8)))) {
          return { messageId: item.message_id, text };
        }
      }
      return false;
    }, 'Feishu /t session list containing Cursor Project', 30_000, 1_000);
    commandReplyIds.add(threadsReply.messageId);
    report.checks.threadsListIncludesCursorProject = true;
    report.threadsReplyPreview = threadsReply.text.slice(0, 400);

    stage('bind-feishu-chat-to-cursor-project');
    const resumeMsgId = await sendUserMessage(`/thread ${threadId}`, true);
    report.resumeMsgId = resumeMsgId;
    const resumeReply = await waitFor(async () => {
      const items = await listRecentMessages();
      for (const item of items) {
        if (item.sender?.id !== appId || commandReplyIds.has(item.message_id)) continue;
        const text = markdownText(parseBodyContent(item));
        if (text.includes(threadId) || text.includes('已切换') || text.includes('已绑定') || text.includes(targetThread.title)) {
          return { messageId: item.message_id, text };
        }
      }
      return false;
    }, 'Feishu /thread confirmation for Cursor Project session', 30_000, 1_000);
    commandReplyIds.add(resumeReply.messageId);
    report.checks.resumeConfirmed = true;
    report.resumeReply = resumeReply;

    stage('query-feishu-tmux-screen-status');
    const statusMsgId = await sendUserMessage('/tmux-screen', true);
    report.statusMsgId = statusMsgId;
    const statusReply = await waitFor(async () => {
      const items = await listRecentMessages();
      for (const item of items) {
        if (item.sender?.id !== appId || commandReplyIds.has(item.message_id)) continue;
        const full = item.msg_type === 'interactive' ? await readMessage(item.message_id) : item;
        const text = cardAllText(parseBodyContent(full));
        if (text.includes('Cursor Desktop 后端状态') && text.includes(threadId)) {
          return { messageId: item.message_id, text };
        }
      }
      return false;
    }, 'Feishu /tmux-screen status reply for bound Cursor Project thread', 30_000, 1_000);
    commandReplyIds.add(statusReply.messageId);
    assert(
      statusReply.text.includes('Cursor Project (Cloud)') || statusReply.text.includes('Cursor Cloud'),
      `Expected /tmux-screen to display Cloud/Project session type, got: ${statusReply.text}`,
    );
    assert(
      statusReply.text.includes('云端会话（通过 Desktop Bridge 实时同步）'),
      `Expected /tmux-screen to explain Cloud Bridge sync instead of 不可用, got: ${statusReply.text}`,
    );
    assert(
      !statusReply.text.includes('暂无 hook 活动'),
      `Expected /tmux-screen not to display local hook warning for Cloud thread, got: ${statusReply.text}`,
    );
    report.checks.statusCardConfirmed = true;
    report.statusReplyPreview = statusReply.text.slice(0, 400);

    stage('query-feishu-cursor-project-models');
    const beforeModels = await getCursorDesktopModels(threadId);
    const originalModel = beforeModels.selectedModels[0];
    const alternateModel = beforeModels.models.find((m) => m.id !== originalModel && m.id !== 'default')?.id;
    const modelMsgId = await sendUserMessage('/model', true);
    report.modelMsgId = modelMsgId;
    const modelReply = await waitFor(async () => {
      const items = await listRecentMessages();
      for (const item of items) {
        if (item.sender?.id !== appId || commandReplyIds.has(item.message_id)) continue;
        const full = item.msg_type === 'interactive' ? await readMessage(item.message_id) : item;
        const text = cardAllText(parseBodyContent(full));
        if (text.includes('模型') || text.includes('Model') || text.includes('Cursor Desktop')) {
          return { messageId: item.message_id, text };
        }
      }
      return false;
    }, 'Feishu /model reply for bound Cursor Project thread', 30_000, 1_000);
    commandReplyIds.add(modelReply.messageId);
    report.checks.modelPickerConfirmed = true;
    report.modelReplyPreview = modelReply.text.slice(0, 400);

    if (originalModel && alternateModel) {
      stage('switch-and-restore-cursor-project-model-from-feishu');
      try {
        await sendUserMessage(`/model ${alternateModel}`, true);
        const switchReply = await waitFor(async () => {
          const items = await listRecentMessages();
          for (const item of items) {
            if (item.sender?.id !== appId || commandReplyIds.has(item.message_id)) continue;
            const full = item.msg_type === 'interactive' ? await readMessage(item.message_id) : item;
            const text = cardAllText(parseBodyContent(full));
            if (text.includes(alternateModel)) return { messageId: item.message_id, text };
          }
          return false;
        }, `Feishu /model ${alternateModel} confirmation`, 30_000, 1_000);
        commandReplyIds.add(switchReply.messageId);
        const afterSwitch = await getCursorDesktopModels(threadId);
        assert.equal(afterSwitch.selectedModels[0], alternateModel, `Cursor Desktop did not switch model to ${alternateModel}`);
      } finally {
        await sendUserMessage(`/model ${originalModel}`, true);
        const restoreReply = await waitFor(async () => {
          const items = await listRecentMessages();
          for (const item of items) {
            if (item.sender?.id !== appId || commandReplyIds.has(item.message_id)) continue;
            const full = item.msg_type === 'interactive' ? await readMessage(item.message_id) : item;
            const text = cardAllText(parseBodyContent(full));
            if (text.includes(originalModel)) return { messageId: item.message_id, text };
          }
          return false;
        }, `Feishu /model ${originalModel} restore confirmation`, 30_000, 1_000);
        commandReplyIds.add(restoreReply.messageId);
        const afterRestore = await getCursorDesktopModels(threadId);
        assert.equal(afterRestore.selectedModels[0], originalModel, `Cursor Desktop did not restore model to ${originalModel}`);
      }
      report.checks.modelSwitchRoundTripConfirmed = true;
      report.modelRoundTrip = { originalModel, alternateModel };
    }

    stage('send-initial-running-task-from-feishu');
    const initialMsgId = await sendUserMessage(
      '请先调用列出任务工具检查任务列表，再分 10 个要点写一篇 600 字关于极地冰川的科普短文，不要启动子任务。',
    );
    report.initialMsgId = initialMsgId;

    const streamingCard = await waitFor(async () => {
      const items = await listRecentMessages();
      for (const item of items) {
        if (item.sender?.id !== appId || item.msg_type !== 'interactive') continue;
        if (commandReplyIds.has(item.message_id)) continue;
        const full = await readMessage(item.message_id);
        const card = parseBodyContent(full);
        const text = markdownText(card);
        if (card.config?.streaming_mode === true || text.includes('Cursor') || text.includes('思考') || text.includes('工具')) {
          return { messageId: item.message_id, streamingMode: card.config?.streaming_mode, preview: text.slice(0, 200) };
        }
      }
      return false;
    }, 'active Feishu streaming card for running Cursor Project', 45_000, 600);
    report.checks.streamingCardObserved = true;
    report.streamingCard = streamingCard;

    stage('send-mid-turn-steer-from-feishu');
    const steerMsgId = await sendUserMessage(
      `【中途纠偏】立即取消写极地冰川短文，改为只用 SendMessage 回复：${steerMarker}`,
    );
    report.steerMsgId = steerMsgId;

    stage('verify-feishu-steer-reaction-and-final-card');
    const reactionsRes = await waitFor(async () => {
      const res = await larkApi('GET', `/open-apis/im/v1/messages/${steerMsgId}/reactions`, {
        as: 'user',
        params: { reaction_type: 'Get' },
      });
      const items = res.data?.items || [];
      return items.length > 0 ? items : false;
    }, 'Get reaction on Feishu steer message', 30_000, 800);
    report.checks.steerReactionGetObserved = true;
    report.steerReactions = reactionsRes.length;

    const finalCard = await waitFor(async () => {
      const items = await listRecentMessages();
      for (const item of items) {
        if (item.sender?.id !== appId || item.msg_type !== 'interactive') continue;
        if (commandReplyIds.has(item.message_id)) continue;
        const full = await readMessage(item.message_id);
        const card = parseBodyContent(full);
        const text = markdownText(card);
        if (card.config?.streaming_mode !== true && text.includes(steerMarker)) {
          return { messageId: item.message_id, text };
        }
      }
      return false;
    }, 'finalized Feishu card containing steered reply', 90_000, 1_000);
    report.checks.finalCardContainsSteerMarker = true;
    report.finalCardText = finalCard.text;

    // Verify no false queue/steer warning message was sent to the Feishu group
    const allMessages = await listRecentMessages();
    const warningMessages = allMessages
      .filter((item) => item.sender?.id === appId
        && item.msg_type !== 'interactive'
        && !commandReplyIds.has(item.message_id))
      .map((item) => markdownText(parseBodyContent(item)))
      .filter((text) => text.includes('未完成 steer') || text.includes('无法确认投递方式') || text.includes('普通排队'));
    assert.deepEqual(warningMessages, [], `Unexpected steer warning notice(s) in Feishu chat: ${JSON.stringify(warningMessages)}`);
    report.checks.noFalseSteerWarning = true;

    // Verify daemon audit log recorded actualDelivery=steer
    const auditLogPath = path.join(isolatedCodelarkHome, 'data', 'audit.jsonl');
    const auditEntries = fs.readFileSync(auditLogPath, 'utf8')
      .split(/\r?\n/u)
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { summary?: string });
    const appendSummaries = auditEntries
      .map((entry) => entry.summary || '')
      .filter((summary) => summary.includes('Cursor Desktop append'));
    report.auditSummaries = appendSummaries;
    assert(
      appendSummaries.some((summary) => summary.includes('delivery=steer') && summary.includes(`thread=${threadId}`)),
      `Expected audit log with delivery=steer for thread=${threadId}, got: ${JSON.stringify(appendSummaries)}`,
    );
    report.checks.auditDeliverySteerConfirmed = true;

    // Phase 3: Verify background mirror does NOT duplicate the direct/steered turn
    stage('verify-no-duplicate-mirror-card-after-steer');
    await new Promise((resolve) => setTimeout(resolve, 4_000));
    const postSteerMessages = await listRecentMessages();
    const cardsWithSteerMarker: string[] = [];
    for (const item of postSteerMessages) {
      if (item.sender?.id !== appId || item.msg_type !== 'interactive') continue;
      if (commandReplyIds.has(item.message_id)) continue;
      const full = await readMessage(item.message_id);
      const card = parseBodyContent(full);
      if (markdownText(card).includes(steerMarker)) {
        cardsWithSteerMarker.push(item.message_id);
      }
    }
    assert.equal(
      cardsWithSteerMarker.length,
      1,
      `Expected exactly 1 Feishu card containing ${steerMarker}, got ${cardsWithSteerMarker.length}: ${JSON.stringify(cardsWithSteerMarker)}`,
    );
    report.checks.noDuplicateMirrorAfterDirectSteer = true;

    // Phase 4: Verify live Mirror Mode (turn initiated directly inside Cursor Desktop -> mirrored to Feishu)
    stage('verify-live-cursor-project-mirror-to-feishu');
    const mirrorMarker = `FEISHU_MIRROR_OK_${runId.slice(-16).replace(/[^A-Za-z0-9_]/g, '_')}`;
    report.mirrorMarker = mirrorMarker;
    await sendCursorDesktopMessage(
      threadId,
      `【桌面 Mirror 测试】只用 SendMessage 回复这一行：${mirrorMarker}`,
      { delivery: 'queue' },
    );
    const mirrorCard = await waitFor(async () => {
      const items = await listRecentMessages();
      for (const item of items) {
        if (item.sender?.id !== appId || item.msg_type !== 'interactive') continue;
        if (commandReplyIds.has(item.message_id) || item.message_id === finalCard.messageId) continue;
        const full = await readMessage(item.message_id);
        const card = parseBodyContent(full);
        const text = markdownText(card);
        if (card.config?.streaming_mode !== true && text.includes(mirrorMarker)) {
          return { messageId: item.message_id, text };
        }
      }
      return false;
    }, 'finalized Feishu mirror card for turn initiated directly in Cursor Desktop', 90_000, 1_000);
    report.mirrorCardText = mirrorCard.text;
    report.checks.liveDesktopMirrorCardFinalized = true;

    // Phase 5: Verify live /stop on an actively running Cursor Project turn from Feishu
    stage('verify-live-stop-on-running-cursor-project');
    const seenCardIds = new Set<string>([...commandReplyIds, finalCard.messageId, mirrorCard.messageId]);
    const stopTargetPromptMsgId = await sendUserMessage(
      '请先调用列出任务工具，再写一篇非常详细的 2000 字深海热液生态报告（分 15 节展开），不要启动子任务。',
    );
    report.stopTargetPromptMsgId = stopTargetPromptMsgId;
    const runningStopCard = await waitFor(async () => {
      const items = await listRecentMessages();
      for (const item of items) {
        if (item.sender?.id !== appId || item.msg_type !== 'interactive' || seenCardIds.has(item.message_id)) continue;
        const full = await readMessage(item.message_id);
        const card = parseBodyContent(full);
        const text = markdownText(card);
        if (card.config?.streaming_mode === true || text.includes('Cursor') || text.includes('思考') || text.includes('工具')) {
          return { messageId: item.message_id, streamingMode: card.config?.streaming_mode };
        }
      }
      return false;
    }, 'active Feishu streaming card before /stop', 45_000, 600);
    seenCardIds.add(runningStopCard.messageId);

    const stopCmdMsgId = await sendUserMessage('/stop', true);
    report.stopCmdMsgId = stopCmdMsgId;
    const stopReply = await waitFor(async () => {
      const items = await listRecentMessages();
      for (const item of items) {
        if (item.sender?.id !== appId || seenCardIds.has(item.message_id)) continue;
        const full = item.msg_type === 'interactive' ? await readMessage(item.message_id) : item;
        const text = cardAllText(parseBodyContent(full));
        if (text.includes('请求中断') || text.includes('已请求停止') || text.includes('没有运行中') || text.includes('已中断')) {
          return { messageId: item.message_id, text };
        }
      }
      return false;
    }, 'Feishu /stop acknowledgement reply', 30_000, 800);
    report.stopReply = stopReply;

    // Wait for the stopped card to finalize promptly and thread to become non-running
    await waitFor(async () => {
      const full = await readMessage(runningStopCard.messageId);
      const card = parseBodyContent(full);
      const live = (await listCursorDesktopThreads()).find((t) => t.id === threadId);
      return card.config?.streaming_mode !== true && live?.status !== 'running';
    }, 'stopped Feishu streaming card finalized and Cursor Project thread non-running', 45_000, 1_000);
    report.checks.liveRunningStopConfirmed = true;

    report.passed = true;
    stage('passed');
    process.stdout.write(`REPORT=${outputPath}\n${JSON.stringify(report, null, 2)}\n`);
  } catch (error) {
    report.error = error instanceof Error ? error.stack || error.message : String(error);
    saveReport();
    process.stderr.write(`[real-feishu-cursor-project-steer] FAILED: ${report.error}\n`);
    process.exitCode = 1;
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      await Promise.race([
        new Promise<void>((resolve) => child!.once('exit', () => resolve())),
        new Promise<void>((resolve) => setTimeout(resolve, 5_000)),
      ]);
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
    if (chatId && !retainGroup) {
      await larkApi('DELETE', `/open-apis/im/v1/chats/${chatId}`, { as: 'user' }).then(() => {
        report.groupDeleted = true;
      }).catch((err: unknown) => {
        report.groupDeleteError = String(err);
      });
    }
    if (locked && fs.existsSync(lockPath)) {
      fs.unlinkSync(lockPath);
    }
    saveReport();
  }
}

await main();
