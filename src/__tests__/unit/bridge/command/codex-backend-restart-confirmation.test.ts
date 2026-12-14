import '../../../setup/test-setup.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { BridgeSession, ChannelChat } from '../../../../domain/index.js';
import { parseCommandCallbackData } from '../../../../bridge/command/callbacks.js';
import {
  cancelCodexBackendRestart,
  consumeCodexBackendRestart,
  requestCodexBackendRestart,
} from '../../../../bridge/command/codex-backend-restart-confirmation.js';
import { handleBridgeCommand } from '../../../../bridge/command/dispatch.js';
import { initBridgeContext } from '../../../../bridge/host/context.js';
import { JsonFileStore } from '../../../../storage/json-store.js';

function fixture() {
  const binding = { id: 'binding', bridgeSessionId: 'session' } as ChannelChat;
  const session = { id: 'session', runtime: { codex: { threadId: 'thread' } } } as BridgeSession;
  return { binding, session };
}

test('backend restart card grants one scoped retry only after confirmation', () => {
  const { binding, session } = fixture();
  const requested = requestCodexBackendRestart({
    binding,
    session,
    drift: {
      kind: 'desktop',
      endpoint: 'unix:///tmp/app-server.sock',
      stale: true,
      runningVersion: '0.163.0',
      installedVersion: '0.177.4',
      executableChanged: false,
    },
    errorText: 'invalid_request_error · The gpt-6.3-astra model is not supported',
    retryText: 'retry original prompt',
    retryContextText: 'quoted context',
  });
  assert.equal(requested.richCard.title, '检测到 Codex 后端版本落后');
  assert.match(requested.response, /0\.163\.0/);
  assert.match(requested.response, /0\.177\.4/);
  assert.match(requested.response, /gpt-6\.3-astra/);
  assert.equal(requested.richCard.actions![0]![0]!.text, '重启后端并重试');

  const parsed = parseCommandCallbackData(requested.richCard.actions![0]![0]!.callbackData)!;
  assert(parsed && parsed.scopeSessionId === session.id);
  const id = parsed.commandText.match(/^\/codex-backend-restart --confirm=([0-9a-f-]+)$/)![1]!;
  const pending = consumeCodexBackendRestart(id, binding, session);
  assert(pending);
  assert.equal(pending.bindingId, binding.id);
  assert.equal(pending.sessionId, session.id);
  assert.equal(pending.retryText, 'retry original prompt');
  assert.equal(pending.retryContextText, 'quoted context');
  assert.equal(consumeCodexBackendRestart(id, binding, session), undefined);
});

test('backend restart confirmation is invalid if binding or session changes and can be cancelled', () => {
  const { binding, session } = fixture();
  const requested = requestCodexBackendRestart({ binding, session });
  const confirmParsed = parseCommandCallbackData(requested.richCard.actions![0]![0]!.callbackData)!;
  const confirmId = confirmParsed.commandText.split('=').at(-1)!;
  assert.equal(consumeCodexBackendRestart(confirmId, binding, { ...session, id: 'other-session' }), undefined);

  const requested2 = requestCodexBackendRestart({ binding, session });
  const cancelParsed = parseCommandCallbackData(requested2.richCard.actions![0]![1]!.callbackData)!;
  const cancelId = cancelParsed.commandText.split('=').at(-1)!;
  assert.equal(cancelCodexBackendRestart(cancelId), true);
  assert.equal(consumeCodexBackendRestart(cancelId, binding, session), undefined);
});

test('/codex-backend-restart confirms, restarts managed backends, and re-dispatches retry text', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'clk-backend-restart-'));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });
  const store = new JsonFileStore(new Map());
  initBridgeContext({
    store,
    llm: { streamChat: async function* () {} } as any,
    permissions: { resolvePendingPermission: () => false },
    lifecycle: {},
  });
  const address = { channelType: 'feishu' as const, chatId: 'chat-backend-restart' };
  const session = store.createSession('Codex Test', 'gpt-5.4', undefined, root, 'code');
  const binding = store.upsertChannelChat({
    channelType: 'feishu',
    chatId: 'chat-backend-restart',
    bridgeSessionId: session.id,
  });

  const sent: Array<{ text: string; richCard?: any }> = [];
  const reposted: Array<{ text: string; contextText?: string }> = [];
  let restartCalls = 0;

  const adapter: any = {
    channelType: 'feishu',
    send: async (msg: { text: string; richCard?: any }) => {
      sent.push(msg);
      return { ok: true, messageId: `msg-${sent.length}` };
    },
  };

  // Manual invocation without --confirm/--cancel sends the confirmation card.
  await handleBridgeCommand(
    adapter,
    { address, text: '/codex-backend-restart', messageId: 'manual-restart-1' } as any,
    '/codex-backend-restart',
    {
      getActiveTask: () => undefined,
      diagnoseSessionHealth: async () => null,
      diagnoseAllActiveSessions: async () => [],
      inspectCodexManagedBackendDrift: async () => ({
        kind: 'desktop',
        endpoint: 'unix:///tmp/app-server.sock',
        stale: true,
        runningVersion: '0.163.0',
        installedVersion: '0.177.4',
        executableChanged: false,
      }),
    },
  );
  const manualCard = sent.at(-1)?.richCard;
  assert.ok(manualCard);
  assert.equal(manualCard.title, '检测到 Codex 后端版本落后');

  const card = requestCodexBackendRestart({
    binding,
    session,
    drift: {
      kind: 'desktop',
      endpoint: 'unix:///tmp/app-server.sock',
      stale: true,
      runningVersion: '0.163.0',
      installedVersion: '0.177.4',
      executableChanged: false,
    },
    errorText: 'model is not supported',
    retryText: 'continue my work',
    retryContextText: 'reply ctx',
  });
  const parsedConfirm = parseCommandCallbackData(card.richCard.actions![0]![0]!.callbackData)!;

  await handleBridgeCommand(
    adapter,
    { address, text: parsedConfirm.commandText, messageId: 'cb-confirm-1' } as any,
    parsedConfirm.commandText,
    {
      getActiveTask: () => undefined,
      diagnoseSessionHealth: async () => null,
      diagnoseAllActiveSessions: async () => [],
      restartCodexManagedBackends: async () => {
        restartCalls += 1;
        return { desktopRestarted: true, localRestarted: false };
      },
      dispatchPostCommandMessage: async (_adapter, msg) => {
        reposted.push({ text: msg.text, contextText: msg.contextText });
      },
    },
  );

  assert.equal(restartCalls, 1);
  assert.match(sent.at(-1)?.text || '', /已手动重启共享 Desktop app-server/);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(reposted, [{ text: 'continue my work', contextText: 'reply ctx' }]);
});
