import '../../../setup/test-setup.js';
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import {
  AgyAcpProvider,
  closeAllAgyAcpSessions,
} from '../../../../runtime/agy/acp-provider.js';
import { BRIDGE_SHUTDOWN_REASON } from '../../../../runtime/contracts.js';
import { startAcpHostServer } from '../../../../runtime/acp/host-server.js';
import { connectAcpHostAt } from '../../../../runtime/acp/host-client.js';
import { PendingPermissions } from '../../../../runtime/permission-gateway.js';
import { processMessage } from '../../../../bridge/turn/interactive/sdk-conversation-engine.js';
import { consumeSseEvents } from '../../../../runtime/sse-stream-decoder.js';
import { normalizeReasoningEffort, normalizeSandboxMode } from '../../../../runtime/options.js';
import { initBridgeTestContext, resetBridgeTestState } from '../../../helpers/bridge/test-bridge-utils.js';
import { createConfigService } from '../../../../configuration/service.js';

function createFakeAgyCliScript(dir: string): string {
  const scriptPath = path.join(dir, 'fake-agy.mjs');
  const script = `#!/usr/bin/env node
import readline from 'node:readline';

const args = process.argv.slice(2);
if (args[0] !== 'acp') {
  process.stderr.write('unexpected args: ' + args.join(' ') + '\\n');
  process.exit(2);
}

const hasDangerouslySkip = args.includes('--dangerously-skip-permissions');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let modeId = 'default';
let modelId = 'gemini-3.1-pro';
let effort = 'low';
let nativeSessionId = 'e2e-agy-session-1';
let activePromptTimer = null;
let activePromptId = null;
let pendingPermissionId = null;
let pendingPermissionPromptId = null;

function send(msg) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\\n');
}

function update(u) {
  send({ method: 'session/update', params: { sessionId: nativeSessionId, update: u } });
}

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);

  if (msg.id !== undefined && !msg.method) {
    if (msg.id === pendingPermissionId && pendingPermissionPromptId !== null) {
      const outcome = msg.result?.outcome?.optionId || msg.result?.action || 'unknown';
      const promptId = pendingPermissionPromptId;
      pendingPermissionId = null;
      pendingPermissionPromptId = null;
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'e2e-tool-1', status: 'completed', rawOutput: 'perm=' + outcome });
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '审批结果:' + outcome } });
      send({ id: promptId, result: { stopReason: 'end_turn' } });
    }
    return;
  }

  if (msg.method === 'initialize') {
    send({
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } },
        authMethods: [{ id: 'oauth-personal', name: 'Google' }, { id: 'gemini-api-key', name: 'Gemini API key' }],
      },
    });
    return;
  }

  if (msg.method === 'session/new') {
    send({
      id: msg.id,
      result: {
        sessionId: nativeSessionId,
        modes: {
          currentModeId: modeId,
          availableModes: [{ id: 'default' }, { id: 'accept-edits' }, { id: 'auto' }, { id: 'plan' }],
        },
        configOptions: [
          { id: 'model', category: 'model', currentValue: modelId, options: [{ value: 'gemini-3.1-pro' }, { value: 'gemini-4-hydrogen' }] },
          { id: 'thought_level', category: 'thought_level', currentValue: effort, options: [{ value: 'low' }, { value: 'high' }] },
        ],
      },
    });
    return;
  }

  if (msg.method === 'session/load') {
    nativeSessionId = msg.params.sessionId;
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'STALE REPLAY MUST BE DROPPED' } });
    send({
      id: msg.id,
      result: {
        modes: { currentModeId: modeId },
        configOptions: [
          { id: 'model', category: 'model', currentValue: modelId, options: [{ value: 'gemini-3.1-pro' }, { value: 'gemini-4-hydrogen' }] },
          { id: 'thought_level', category: 'thought_level', currentValue: effort, options: [{ value: 'low' }, { value: 'high' }] },
        ],
      },
    });
    return;
  }

  if (msg.method === 'session/set_mode') {
    modeId = msg.params.modeId;
    send({ id: msg.id, result: {} });
    return;
  }

  if (msg.method === 'session/set_config_option') {
    if (msg.params.configId === 'model') modelId = msg.params.value;
    if (msg.params.configId === 'thought_level') effort = msg.params.value;
    send({
      id: msg.id,
      result: {
        configOptions: [
          { id: 'model', category: 'model', currentValue: modelId, options: [{ value: 'gemini-3.1-pro' }, { value: 'gemini-4-hydrogen' }] },
          { id: 'thought_level', category: 'thought_level', currentValue: effort, options: [{ value: 'low' }, { value: 'high' }] },
        ],
      },
    });
    return;
  }

  if (msg.method === 'session/cancel') {
    if (activePromptTimer) {
      clearTimeout(activePromptTimer);
      activePromptTimer = null;
    }
    if (activePromptId !== null) {
      const id = activePromptId;
      activePromptId = null;
      send({ id, result: { stopReason: 'cancelled' } });
    }
    return;
  }

  if (msg.method === 'session/prompt') {
    const promptText = msg.params?.prompt?.[0]?.text || '';
    if (promptText === 'SLOW_CANCEL') {
      activePromptId = msg.id;
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial-before-cancel' } });
      activePromptTimer = setTimeout(() => {
        activePromptTimer = null;
        activePromptId = null;
        send({ id: msg.id, result: { stopReason: 'end_turn' } });
      }, 10_000);
      return;
    }

    if (promptText === 'ELICIT') {
      pendingPermissionId = 5102;
      pendingPermissionPromptId = msg.id;
      send({ id: pendingPermissionId, method: 'elicitation/create', params: { message: '需要补充信息' } });
      return;
    }
    if (promptText === 'NEED_PERM') {
      pendingPermissionId = 5101;
      pendingPermissionPromptId = msg.id;
      update({ sessionUpdate: 'tool_call', toolCallId: 'e2e-tool-1', title: 'Run check', kind: 'execute', rawInput: { command: 'echo ok' } });
      send({
        id: pendingPermissionId,
        method: 'session/request_permission',
        params: {
          sessionId: nativeSessionId,
          toolCall: { toolCallId: 'e2e-tool-1', title: 'Run check', kind: 'execute' },
          options: [
            { optionId: 'allow-once', name: 'Allow', kind: 'allow_once' },
            { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
          ],
        },
      });
      return;
    }

    update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } });
    update({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'reply:' + promptText + '|mode=' + modeId + '|skip=' + hasDangerouslySkip + '|model=' + modelId + '|effort=' + effort },
    });
    send({ id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`;
  fs.writeFileSync(scriptPath, script, { mode: 0o755 });
  return scriptPath;
}

afterEach(async () => {
  await closeAllAgyAcpSessions();
  resetBridgeTestState();
});

describe('Antigravity (agy) ACP local-process E2E', () => {
  it('keeps pending approval on bridge shutdown and leaves final acknowledgement to the reattached runner', { timeout: 15_000 }, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clk-agy-host-'));
    const socketPath = path.join(dir, 'host.sock');
    const server = await startAcpHostServer({ socketPath });
    const hostClient = await connectAcpHostAt(socketPath);
    const permissions = new PendingPermissions();
    t.after(async () => {
      permissions.denyAll();
      hostClient.detach();
      await server.close(true);
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const options = { hostClient, executable: createFakeAgyCliScript(dir) };
    const abortController = new AbortController();
    const params = { sessionId: 'bridge-agy', workingDirectory: dir, prompt: 'NEED_PERM' };
    const observed: string[] = [];
    const onHostedAcpTurn = (id: string) => { observed.push(id); };
    await consumeSseEvents(new AgyAcpProvider(permissions, options).streamChat({
      ...params, abortController, onHostedAcpTurn,
    }), ({ type }) => {
      if (type === 'permission_request') abortController.abort(BRIDGE_SHUTDOWN_REASON);
    });
    assert.equal(permissions.size, 0);
    const [turn] = await hostClient.listUnackedTurns();
    assert.equal(turn?.status, 'waiting_permission');
    assert.deepEqual(observed, [turn.turnId]);
    let text = '';
    await consumeSseEvents(new AgyAcpProvider(permissions, options).streamChat({
      ...params, reattachAcpTurnId: turn.turnId, onHostedAcpTurn,
    }), ({ type, data }) => {
      if (type === 'permission_request') permissions.resolve(JSON.parse(data).permissionRequestId, { behavior: 'deny' });
      if (type === 'text') text += data;
    });
    assert.equal(text, '审批结果:reject-once');
    assert.deepEqual(observed, [turn.turnId, turn.turnId]);
    assert.equal((await hostClient.getTurn(turn.turnId))?.acked, false);
    assert.equal((await hostClient.ackTurn(turn.turnId)).ok, true);
    assert.deepEqual(await hostClient.listUnackedTurns(), []);
  });

  it('runs multi-turn conversation, hot-updates mode/model/effort, handles permission approval, cancels cleanly, and resumes in yolo mode without replay', { timeout: 20_000 }, async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clk-agy-e2e-'));
    const scriptPath = createFakeAgyCliScript(tmpDir);
    let permissions: PendingPermissions | undefined;
    let provider: AgyAcpProvider | undefined;
    try {
      permissions = new PendingPermissions();
      provider = new AgyAcpProvider(permissions, {
        executable: scriptPath,
        cancelTimeoutMs: 1_000,
        useHost: false,
      });

      const store = initBridgeTestContext({ llm: provider });
      const session = store.createSession('Agy E2E', 'default', undefined, tmpDir);
      store.updateSession(session.id, { runtime: { activeRuntime: 'agy' } });
      const binding = store.upsertChannelChat({
        channelType: 'feishu',
        chatId: `agy-e2e-${randomUUID()}`,
        bridgeSessionId: session.id,
      });

      const cfg = createConfigService({ migrate: false });
      cfg.set({ kind: 'session', sessionId: session.id }, {
        runtime: { agy: { mode: 'plan', model: 'gemini-4-hydrogen', reasoningEffort: 'high' } },
      });

      const port = {
        store,
        llm: provider,
        normalizeReasoningEffort,
        normalizeSandboxMode,
        consumeSseEvents,
      };

      const r1 = await processMessage(
        binding,
        'hello-1',
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { isCurrentTask: () => true },
        port,
      );
      assert.equal(r1.outcome, 'completed');
      assert.equal(r1.responseText, 'reply:hello-1|mode=plan|skip=false|model=gemini-4-hydrogen|effort=high');
      const after1 = store.getSession(session.id)!;
      assert.equal(after1.runtime?.agy?.sessionId, 'e2e-agy-session-1');

      let sawPermission = false;
      const r2 = await processMessage(
        binding,
        'NEED_PERM',
        async (perm) => {
          sawPermission = true;
          permissions?.resolve(perm.permissionRequestId, { behavior: 'allow' });
        },
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { isCurrentTask: () => true },
        port,
      );
      assert.equal(sawPermission, true);
      assert.equal(r2.outcome, 'completed');
      assert.equal(r2.responseText, '审批结果:allow-once');

      const abort = new AbortController();
      const r3Promise = processMessage(
        binding,
        'SLOW_CANCEL',
        undefined,
        abort.signal,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { isCurrentTask: () => true },
        port,
      );
      await new Promise((resolve) => setTimeout(resolve, 150));
      abort.abort();
      const interrupted = await provider.interruptSession(session.id);
      assert.equal(interrupted, true);
      const r3 = await r3Promise;
      assert.equal(r3.outcome, 'aborted');

      await provider.closeSession(session.id);
      cfg.set({ kind: 'session', sessionId: session.id }, {
        runtime: { agy: { mode: 'yolo' } },
      });
      const r4 = await processMessage(
        binding,
        'after-restart',
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { isCurrentTask: () => true },
        port,
      );
      assert.equal(r4.outcome, 'completed');
      assert.equal(r4.responseText, 'reply:after-restart|mode=default|skip=true|model=gemini-4-hydrogen|effort=high');
      assert.ok(!r4.responseText.includes('STALE REPLAY'));
      // Even in yolo mode an elicitation is a question, not a tool approval.
      const question = await processMessage(binding, 'ELICIT', async (perm) => {
        assert.equal(perm.toolName, '需要补充信息');
        permissions!.resolve(perm.permissionRequestId, { behavior: 'deny' });
      }, undefined, undefined, undefined, undefined, undefined, undefined, undefined, { isCurrentTask: () => true }, port);
      assert.equal(question.responseText, '审批结果:cancel');
      assert.equal(permissions.size, 0);
    } finally {
      await provider?.closeAllSessions();
      permissions?.denyAll();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
