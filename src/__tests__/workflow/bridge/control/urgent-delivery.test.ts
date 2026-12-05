import '../../../setup/test-setup.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { FeishuAdapter } from '../../../../channels/feishu/adapter.js';
import { initBridgeContext } from '../../../../bridge/host/context.js';
import { _testOnly as managerTestOnly, registerAdapter, sendUrgentMessage, getUrgentRateLimitStatus } from '../../../../bridge/host/manager.js';
import { UrgentRateLimitError } from '../../../../bridge/control/urgent-rate-limiter.js';
import { JsonFileStore } from '../../../../storage/json-store.js';

describe('Feishu urgent message workflow', () => {
  const roots: string[] = [];
  const prevHome = process.env.CODELARK_HOME;

  afterEach(() => {
    managerTestOnly.resetStateForTests();
    if (prevHome === undefined) delete process.env.CODELARK_HOME;
    else process.env.CODELARK_HOME = prevHome;
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  });

  it('tracks latest bot outbound messageId, resolves target user, and sends urgentApp with 99991672 auth guidance', async () => {
    const adapter = new FeishuAdapter({
      id: 'feishu-test',
      alias: '飞书测试',
      provider: 'feishu',
      enabled: true,
      config: { appId: 'cli_test_app', appSecret: 'secret_x', site: 'feishu' },
    });

    const urgentCalls: Array<unknown> = [];
    let createSeq = 0;
    let urgentMode: 'ok' | '99991672' | 'invalid_user' = 'ok';

    (adapter as any).restClient = {
      im: {
        message: {
          create: async () => ({ code: 0, data: { message_id: `om_created_${++createSeq}` } }),
          reply: async () => ({ code: 0, data: { message_id: `om_replied_${++createSeq}` } }),
          urgentApp: async (payload: unknown) => {
            urgentCalls.push(payload);
            if (urgentMode === '99991672') {
              return { code: 99991672, msg: 'Access denied. One of the following scopes is required: [im:message.urgent]' };
            }
            if (urgentMode === 'invalid_user') {
              return { code: 0, data: { invalid_user_id_list: ['ou_missing'] } };
            }
            return { code: 0, data: { invalid_user_id_list: [] } };
          },
        },
        chat: {
          get: async () => ({ code: 0, data: { owner_id: 'ou_group_owner' } }),
        },
      },
      application: {
        application: {
          get: async () => ({ code: 0, data: { app: { app_id: 'cli_test_app', creator_id: 'ou_creator' } } }),
        },
      },
    };

    const sent = await adapter.send({
      address: { channelType: 'feishu-test', chatId: 'oc_chat_1' },
      text: 'plain notice',
      parseMode: 'plain',
    });
    assert.equal(sent.ok, true);
    assert.equal(sent.messageId, 'om_created_1');
    assert.equal(adapter.getLatestOutboundMessageId('oc_chat_1'), 'om_created_1');

    const resolvedUsers = await adapter.resolveUrgentUserIds('oc_chat_1');
    assert.deepEqual(resolvedUsers, ['ou_creator']);

    const urgentOk = await adapter.urgentMessage('oc_chat_1', 'om_created_1', ['ou_creator']);
    assert.equal(urgentOk.ok, true);
    assert.deepEqual(urgentCalls[0], {
      path: { message_id: 'om_created_1' },
      params: { user_id_type: 'open_id' },
      data: { user_id_list: ['ou_creator'] },
    });

    urgentMode = '99991672';
    const urgentPermErr = await adapter.urgentMessage('oc_chat_1', 'om_created_1', ['ou_creator']);
    assert.equal(urgentPermErr.ok, false);
    assert.match(urgentPermErr.error || '', /im:message\.urgent/u);
    assert.match(urgentPermErr.error || '', /https:\/\/open\.feishu\.cn\/app\/cli_test_app\/auth\?q=im%3Amessage\.urgent/u);

    urgentMode = 'invalid_user';
    const urgentInvalid = await adapter.urgentMessage('oc_chat_1', 'om_created_1', ['ou_missing']);
    assert.equal(urgentInvalid.ok, false);
    assert.match(urgentInvalid.error || '', /invalid_user_id_list: ou_missing/u);
  });

  it('prefers pending permission link, supports --text alert cards, and enforces bridge-level rate limiting', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'clk-urgent-manager-'));
    roots.push(root);
    process.env.CODELARK_HOME = root;

    const store = new JsonFileStore(new Map());
    initBridgeContext({
      store,
      llm: {} as any,
      permissions: {
        resolvePendingPermission: () => false,
      },
      lifecycle: {},
    });

    const session = store.createSession('审批测试群', 'gpt-5', undefined, root);
    const binding = store.upsertChannelChat({
      channelType: 'feishu-urgent',
      chatId: 'oc_perm_chat',
      chatKind: 'group',
      chatUserId: 'ou_active_user',
      bridgeSessionId: session.id,
    });

    const urgentCalls: Array<{ chatId: string; messageId: string; userIds: string[] }> = [];
    const sentMessages: Array<unknown> = [];
    let msgCounter = 0;

    const fakeAdapter = {
      channelType: 'feishu-urgent',
      provider: 'feishu',
      isRunning: () => true,
      getBotDisplayName: () => 'kasumi',
      send: async (msg: unknown) => {
        sentMessages.push(msg);
        return { ok: true, messageId: `om_alert_${++msgCounter}` };
      },
      urgentMessage: async (chatId: string, messageId: string, userIds: string[]) => {
        urgentCalls.push({ chatId, messageId, userIds });
        return { ok: true, messageId };
      },
      getLatestOutboundMessageId: () => 'om_fallback_latest',
    };
    registerAdapter(fakeAdapter as any);

    // Pending unresolved permission card takes precedence over generic fallback
    store.insertPermissionLink({
      permissionRequestId: 'perm-req-1',
      channelType: 'feishu-urgent',
      chatId: 'oc_perm_chat',
      messageId: 'om_perm_card_1',
      sessionId: session.id,
      toolName: 'Bash',
      suggestions: '',
    });

    const first = await sendUrgentMessage({ targetInternalChatId: binding.id });
    assert.equal(first.messageId, 'om_perm_card_1');
    assert.deepEqual(first.userIds, ['ou_active_user']);
    assert.equal(first.sentMessage, false);
    assert.equal(first.rateLimit.minuteUsed, 1);
    assert.equal(first.rateLimit.hourUsed, 1);
    assert.deepEqual(urgentCalls[0], {
      chatId: 'oc_perm_chat',
      messageId: 'om_perm_card_1',
      userIds: ['ou_active_user'],
    });
    assert.equal(getUrgentRateLimitStatus().minuteUsed, 1);

    // Immediate second call with --text is blocked BEFORE sending a duplicate message!
    await assert.rejects(
      sendUrgentMessage({
        targetInternalChatId: binding.id,
        text: '请审批命令执行权限',
      }),
      (err: unknown) => err instanceof UrgentRateLimitError && err.reason === 'minute_limit',
    );
    assert.equal(sentMessages.length, 0);

    // Fresh home: --text sends an orange approval card first, then urgents its messageId
    const freshRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'clk-urgent-text-'));
    roots.push(freshRoot);
    process.env.CODELARK_HOME = freshRoot;
    const withText = await sendUrgentMessage({
      targetInternalChatId: binding.id,
      text: '需要您审批权限：执行生产脚本',
    });
    assert.equal(withText.sentMessage, true);
    assert.equal(withText.messageId, 'om_alert_1');
    assert.equal(sentMessages.length, 1);
    assert.equal(urgentCalls.at(-1)?.messageId, 'om_alert_1');
  });
});
