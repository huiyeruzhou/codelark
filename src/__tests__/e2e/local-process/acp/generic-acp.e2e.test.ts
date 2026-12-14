import '../../../setup/test-setup.js';
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import {
  GenericAcpProvider,
  closeAllGenericAcpSessions,
  closeGenericAcpSession,
  syncGenericAcpApprovalPolicy,
} from '../../../../runtime/acp/generic-provider.js';
import {
  acpAgentsRegistryPath,
  resetAcpRegistryCacheForTests,
  upsertRegisteredAcpAgent,
} from '../../../../runtime/acp/registry.js';
import { startAcpHostServer } from '../../../../runtime/acp/host-server.js';
import { acpHostEndpoint } from '../../../../runtime/acp/host-protocol.js';
import { connectAcpHostAt } from '../../../../runtime/acp/host-client.js';
import { PendingPermissions } from '../../../../runtime/permission-gateway.js';
import { processMessage } from '../../../../bridge/turn/interactive/sdk-conversation-engine.js';
import { consumeSseEvents } from '../../../../runtime/sse-stream-decoder.js';
import { normalizeReasoningEffort, normalizeSandboxMode } from '../../../../runtime/options.js';
import { initBridgeTestContext, resetBridgeTestState } from '../../../helpers/bridge/test-bridge-utils.js';
import { createConfigService } from '../../../../configuration/service.js';

function createFakeGenericAcpCli(dir: string): string {
  const scriptPath = path.join(dir, 'fake-acp-cli.mjs');
  const script = `
import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let modeId = 'default';
let modelId = 'model-a';
let effort = 'medium';
let nativeSessionId = 'e2e-generic-session-1';
let pendingPermId = null;
let pendingPromptId = null;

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
    if (msg.id === pendingPermId && pendingPromptId !== null) {
      const outcome = msg.result?.outcome?.optionId || 'unknown';
      const promptId = pendingPromptId;
      pendingPermId = null;
      pendingPromptId = null;
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'tool-1', status: 'completed', rawOutput: 'perm=' + outcome });
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'PERM_DONE:' + outcome + '|mode=' + modeId } });
      send({ id: promptId, result: { stopReason: 'end_turn' } });
    }
    return;
  }

  if (msg.method === 'initialize') {
    send({
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: !process.argv.includes('--no-load'), sessionCapabilities: { load: false, list: {} } },
        authMethods: [],
      },
    });
    return;
  }

  if (msg.method === 'session/new' || msg.method === 'session/load') {
    if (msg.method === 'session/load') {
      nativeSessionId = msg.params.sessionId;
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'STALE REPLAY MUST BE DROPPED' } });
    }
    send({
      id: msg.id,
      result: {
        sessionId: nativeSessionId,
        modes: { currentModeId: modeId, availableModes: [{ id: 'default' }, { id: 'bypassPermissions' }] },
        configOptions: [
          { id: 'model', category: 'model', currentValue: modelId, options: [{ value: 'model-a' }, { value: 'model-b' }] },
          { id: 'effort', category: 'thought_level', currentValue: effort, options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }] },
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
    if (msg.params.configId === 'effort') effort = msg.params.value;
    send({
      id: msg.id,
      result: {
        configOptions: [
          { id: 'model', category: 'model', currentValue: modelId, options: [{ value: 'model-a' }, { value: 'model-b' }] },
          { id: 'effort', category: 'thought_level', currentValue: effort, options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }] },
        ],
      },
    });
    return;
  }

  if (msg.method === 'session/prompt') {
    const promptText = msg.params?.prompt?.[0]?.text || '';
    if (promptText === 'NEED_PERM') {
      pendingPermId = 6101;
      pendingPromptId = msg.id;
      update({ sessionUpdate: 'tool_call', toolCallId: 'tool-1', title: 'Check', kind: 'execute' });
      send({
        id: pendingPermId,
        method: 'session/request_permission',
        params: {
          sessionId: nativeSessionId,
          toolCall: { toolCallId: 'tool-1', title: 'Check', kind: 'execute' },
          options: [
            { optionId: 'allow-once', name: 'Allow', kind: 'allow_once' },
            { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
          ],
        },
      });
      return;
    }
    update({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'GEN:' + promptText + '|mode=' + modeId + '|model=' + modelId + '|effort=' + effort },
    });
    send({ id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`;
  fs.writeFileSync(scriptPath, script);
  return scriptPath;
}

afterEach(async () => {
  await closeAllGenericAcpSessions();
  fs.rmSync(acpAgentsRegistryPath(), { force: true });
  resetAcpRegistryCacheForTests();
  resetBridgeTestState();
});

describe('Generic ACP local-process + persistent acp-host E2E', () => {
  for (const hosted of [false, true]) {
    it(`keeps a no-load agent live across turns, but never resends after close (host=${hosted})`, { timeout: 15_000 }, async (t) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clk-noload-'));
      const socketPath = acpHostEndpoint(dir);
      const server = hosted ? await startAcpHostServer({ socketPath }) : undefined;
      const hostClient = hosted ? await connectAcpHostAt(socketPath) : undefined;
      const provider = new GenericAcpProvider(undefined, { useHost: hosted, hostClient });
      t.after(async () => {
        await provider.closeAllSessions();
        hostClient?.detach();
        await server?.close(true);
        fs.rmSync(dir, { recursive: true, force: true });
      });
      upsertRegisteredAcpAgent({ id: 'volatile', command: process.execPath, args: [createFakeGenericAcpCli(dir), '--no-load'] });
      const run = async (prompt: string, acpSessionId?: string) => {
        const events: string[] = [];
        await consumeSseEvents(provider.streamChat({
          sessionId: 'volatile-bridge', acpAgentId: 'volatile', workingDirectory: dir, acpSessionId, prompt,
          ...(acpSessionId ? { model: 'model-b' } : {}),
        }), ({ type, data }) => { if (type === 'error' || type === 'text') events.push(data); });
        return events.join('');
      };
      assert.match(await run('first'), /GEN:first.*model=model-a/);
      assert.match(await run('second', 'e2e-generic-session-1'), /GEN:second.*model=model-b/);
      await provider.closeAllSessions();
      if (hostClient) assert.deepEqual(await hostClient.listSessions(), []);
      const failed = await run('must-not-send', 'e2e-generic-session-1');
      assert.match(failed, /未声明支持 loadSession/);
      assert.doesNotMatch(failed, /登录|GEN:/);
      assert.match(await run('fresh'), /GEN:fresh/);
    });
  }

  it('runs multi-turn conversation on persistent acp-host, live-syncs yolo to release waiting permissions, survives client detach, and resumes cleanly', { timeout: 25_000 }, async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clk-generic-acp-e2e-'));
    const sockPath = acpHostEndpoint(tmpDir);
    const scriptPath = createFakeGenericAcpCli(tmpDir);
    const hostServer = await startAcpHostServer({ socketPath: sockPath });
    let client1 = await connectAcpHostAt(sockPath);

    let permissions: PendingPermissions | undefined;
    try {
      upsertRegisteredAcpAgent({
        id: 'e2e-acp',
        name: 'E2E Generic ACP',
        enabled: true,
        command: process.execPath,
        args: [scriptPath, 'acp'],
        approvalPolicy: 'prompt',
        steerStrategy: 'queue',
        requestTimeoutMs: 15_000,
      });

      permissions = new PendingPermissions();
      const provider = new GenericAcpProvider(permissions, { hostClient: client1 });
      const store = initBridgeTestContext({ llm: provider });
      const session = store.createSession('Generic ACP E2E', 'default', undefined, tmpDir);
      store.updateSession(session.id, { runtime: { activeRuntime: 'acp', acp: { agentId: 'e2e-acp' } } });
      const binding = store.upsertChannelChat({
        channelType: 'feishu',
        chatId: `generic-acp-e2e-${randomUUID()}`,
        bridgeSessionId: session.id,
      });

      const cfg = createConfigService({ migrate: false });
      cfg.set({ kind: 'session', sessionId: session.id }, {
        runtime: { acp: { agentId: 'e2e-acp', model: 'model-b', reasoningEffort: 'high' } },
      });

      const port = {
        store,
        llm: provider,
        normalizeReasoningEffort,
        normalizeSandboxMode,
        consumeSseEvents,
      };

      // Turn 1: hot-set model/effort via persistent acp-host
      const r1 = await processMessage(binding, 'hello-1', undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, { isCurrentTask: () => true }, port);
      assert.equal(r1.outcome, 'completed');
      assert.equal(r1.responseText, 'GEN:hello-1|mode=default|model=model-b|effort=high');

      // Turn 2: wait on permission, then live-sync yolo / auto_allow via hostClient
      let sawPerm = false;
      const r2Promise = processMessage(
        binding,
        'NEED_PERM',
        async () => {
          sawPerm = true;
          await syncGenericAcpApprovalPolicy('e2e-acp', session.id, 'auto_allow', { hostClient: client1 });
        },
        undefined, undefined, undefined, undefined, undefined, undefined, undefined,
        { isCurrentTask: () => true },
        port,
      );
      const r2 = await r2Promise;
      assert.equal(sawPerm, true);
      assert.equal(r2.outcome, 'completed');
      assert.equal(r2.responseText, 'PERM_DONE:allow-once|mode=default');

      // Simulate Bridge client disconnect while acp-host server stays alive, then reconnect new client
      client1.detach();
      const client2 = await connectAcpHostAt(sockPath);
      try {
        const provider2 = new GenericAcpProvider(permissions, { hostClient: client2 });
        const port2 = { ...port, llm: provider2 };
        const r3 = await processMessage(binding, 'after-detach', undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, { isCurrentTask: () => true }, port2);
        assert.equal(r3.outcome, 'completed');
        assert.equal(r3.responseText, 'GEN:after-detach|mode=default|model=model-b|effort=high');

        // Close session and reload via session/load, ensuring stale replay is dropped
        await closeGenericAcpSession('e2e-acp', session.id, { hostClient: client2 });
        const r4 = await processMessage(binding, 'after-close', undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, { isCurrentTask: () => true }, port2);
        assert.equal(r4.outcome, 'completed');
        assert.equal(r4.responseText, 'GEN:after-close|mode=default|model=model-b|effort=high');
        assert.ok(!r4.responseText.includes('STALE REPLAY'));
      } finally {
        client2.detach();
      }
    } finally {
      permissions?.denyAll();
      client1.detach();
      await hostServer.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
