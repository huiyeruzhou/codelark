import '../../../setup/test-setup.js';
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { StructuredStreamingUiMetadata } from '../../../../channels/contracts.js';
import type { OutboundMessage } from '../../../../domain/index.js';
import { _testOnly, registerAdapter } from '../../../../bridge/host/manager.js';
import { CodexRoutingProvider } from '../../../../runtime/codex/routing-provider.js';
import { PendingPermissions } from '../../../../runtime/permission-gateway.js';
import { closeAllAgyAcpSessions, detachAgyAcpHostSessions } from '../../../../runtime/agy/acp-provider.js';
import { closeAllGenericAcpSessions } from '../../../../runtime/acp/generic-provider.js';
import { acpAgentsRegistryPath, resetAcpRegistryCacheForTests } from '../../../../runtime/acp/registry.js';
import { clearAgySessionListCacheForTests } from '../../../../runtime/agy/session-index.js';
import { getSessionAcpSessionId, getSessionAgySessionId } from '../../../../domain/session-runtime.js';
import {
  inboundMessage,
  initBridgeTestContext,
  makeBridgeSettings,
  RecordingAdapter,
  resetBridgeTestState,
} from '../../../helpers/bridge/test-bridge-utils.js';
import { waitForCondition } from '../../../helpers/runtime/real-codex-e2e-utils.js';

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
let nativeSessionId = 'mock-agy-session-1';
let pendingPermId = null;
let pendingPromptId = null;
let activeTimer = null;
let activePromptId = null;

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
      const optionId = msg.result?.outcome?.optionId || 'unknown';
      const promptId = pendingPromptId;
      pendingPermId = null;
      pendingPromptId = null;
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'agy-tool-1', status: 'completed', rawOutput: 'outcome=' + optionId });
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'AGY_PERM:' + optionId + '|skip=' + hasDangerouslySkip + '|model=' + modelId + '|effort=' + effort } });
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
        authMethods: [{ id: 'oauth-personal', name: 'Google' }, { id: 'gemini-api-key', name: 'Gemini API Key' }],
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
        modes: {
          currentModeId: modeId,
          availableModes: [
            { id: 'default', name: 'Default' },
            { id: 'accept-edits', name: 'Accept edits' },
            { id: 'auto', name: 'Auto' },
            { id: 'plan', name: 'Plan' },
          ],
        },
        configOptions: [
          {
            id: 'model',
            category: 'model',
            currentValue: modelId,
            options: [{ value: 'gemini-3.1-pro' }, { value: 'gemini-4-hydrogen' }],
          },
          {
            id: 'thought_level',
            category: 'thought_level',
            currentValue: effort,
            options: [{ value: 'low' }, { value: 'high' }],
          },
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
    if (activeTimer) {
      clearTimeout(activeTimer);
      activeTimer = null;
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
    if (promptText.includes('NEED_PERM')) {
      pendingPermId = 7101;
      pendingPromptId = msg.id;
      update({ sessionUpdate: 'tool_call', toolCallId: 'agy-tool-1', title: 'Read probe', kind: 'execute', rawInput: { command: 'cat probe.txt' } });
      send({
        id: pendingPermId,
        method: 'session/request_permission',
        params: {
          sessionId: nativeSessionId,
          toolCall: { toolCallId: 'agy-tool-1', title: 'Read probe', kind: 'execute' },
          options: [
            { optionId: 'allow-once', name: 'Allow', kind: 'allow_once' },
            { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
          ],
        },
      });
      return;
    }
    if (promptText.includes('SLOW_STOP')) {
      activePromptId = msg.id;
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'working-before-stop' } });
      activeTimer = setTimeout(() => {
        activeTimer = null;
        activePromptId = null;
        send({ id: msg.id, result: { stopReason: 'end_turn' } });
      }, 10_000);
      return;
    }
    update({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'AGY_REPLY:' + promptText + '|mode=' + modeId + '|skip=' + hasDangerouslySkip + '|model=' + modelId + '|effort=' + effort },
    });
    send({ id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`;
  fs.writeFileSync(scriptPath, script, { mode: 0o755 });
  return scriptPath;
}

function createFakeGenericAcpScript(dir: string): string {
  const scriptPath = path.join(dir, 'fake-generic-acp.mjs');
  const script = `#!/usr/bin/env node
import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let modeId = 'default';
let modelId = 'alpha-1';
let effort = 'medium';
let nativeSessionId = 'mock-generic-acp-1';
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
      const optionId = msg.result?.outcome?.optionId || 'unknown';
      const promptId = pendingPromptId;
      pendingPermId = null;
      pendingPromptId = null;
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'gen-tool-1', status: 'completed', rawOutput: 'perm=' + optionId });
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'GENERIC_PERM:' + optionId + '|mode=' + modeId + '|model=' + modelId } });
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
        authMethods: [],
      },
    });
    return;
  }

  if (msg.method === 'session/new' || msg.method === 'session/load') {
    if (msg.method === 'session/load') nativeSessionId = msg.params.sessionId;
    send({
      id: msg.id,
      result: {
        sessionId: nativeSessionId,
        modes: { currentModeId: modeId, availableModes: [{ id: 'default' }, { id: 'bypassPermissions' }] },
        configOptions: [
          { id: 'model', category: 'model', currentValue: modelId, options: [{ value: 'alpha-1' }, { value: 'alpha-2' }] },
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
          { id: 'model', category: 'model', currentValue: modelId, options: [{ value: 'alpha-1' }, { value: 'alpha-2' }] },
          { id: 'effort', category: 'thought_level', currentValue: effort, options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }] },
        ],
      },
    });
    return;
  }

  if (msg.method === 'session/prompt') {
    const promptText = msg.params?.prompt?.[0]?.text || '';
    if (promptText.includes('NEED_PERM')) {
      pendingPermId = 8101;
      pendingPromptId = msg.id;
      update({ sessionUpdate: 'tool_call', toolCallId: 'gen-tool-1', title: 'Edit file', kind: 'edit', rawInput: { path: 'a.txt' } });
      send({
        id: pendingPermId,
        method: 'session/request_permission',
        params: {
          sessionId: nativeSessionId,
          toolCall: { toolCallId: 'gen-tool-1', title: 'Edit file', kind: 'edit' },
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
      content: { type: 'text', text: 'GENERIC_REPLY:' + promptText + '|mode=' + modeId + '|model=' + modelId + '|effort=' + effort },
    });
    send({ id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`;
  fs.writeFileSync(scriptPath, script, { mode: 0o755 });
  return scriptPath;
}

class MockFeishuStreamingAdapter extends RecordingAdapter {
  readonly streamEvents: Array<{
    kind: 'metadata' | 'status' | 'text' | 'end';
    streamKey?: string;
    text?: string;
    status?: string;
  }> = [];
  private readonly activeStreams = new Set<string>();

  onStreamMetadata(_chatId: string, _metadata: StructuredStreamingUiMetadata, streamKey?: string): void {
    this.streamEvents.push({ kind: 'metadata', streamKey });
  }

  onStreamStatus(_chatId: string, text: string, streamKey?: string): void {
    if (streamKey) this.activeStreams.add(streamKey);
    this.streamEvents.push({ kind: 'status', streamKey, text });
  }

  onStreamText(_chatId: string, text: string, streamKey?: string): void {
    if (streamKey) this.activeStreams.add(streamKey);
    this.streamEvents.push({ kind: 'text', streamKey, text });
  }

  async onStreamEnd(
    _chatId: string,
    status: 'completed' | 'interrupted' | 'error',
    text: string,
    streamKey?: string,
  ): Promise<boolean> {
    this.streamEvents.push({ kind: 'end', streamKey, status, text });
    if (streamKey) this.activeStreams.delete(streamKey);
    return true;
  }

  supportsStructuredStreamingUi(): boolean { return true; }

  hasActiveStreamingUi(_chatId: string, streamKey?: string): boolean {
    return Boolean(streamKey && this.activeStreams.has(streamKey));
  }
}

function findAllowCallbackInMessages(messages: OutboundMessage[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const rows = [
      ...(messages[i]?.inlineButtons || []),
      ...(messages[i]?.richCard?.actions || []),
    ];
    for (const row of rows) {
      for (const action of row) {
        if (typeof action.callbackData === 'string' && action.callbackData.startsWith('perm:allow:')) {
          return action.callbackData;
        }
      }
    }
  }
  return undefined;
}

describe('Mock Feishu app E2E for agy and generic ACP', () => {
  const savedAgyExe = process.env.CODELARK_AGY_EXECUTABLE;
  const savedHostDisable = process.env.CODELARK_ACP_HOST_DISABLE;

  afterEach(async () => {
    await closeAllAgyAcpSessions();
    await closeAllGenericAcpSessions();
    fs.rmSync(acpAgentsRegistryPath(), { force: true });
    resetAcpRegistryCacheForTests();
    clearAgySessionListCacheForTests();
    _testOnly.resetStateForTests();
    resetBridgeTestState();
    if (savedAgyExe === undefined) delete process.env.CODELARK_AGY_EXECUTABLE;
    else process.env.CODELARK_AGY_EXECUTABLE = savedAgyExe;
    if (savedHostDisable === undefined) delete process.env.CODELARK_ACP_HOST_DISABLE;
    else process.env.CODELARK_ACP_HOST_DISABLE = savedHostDisable;
  });

  it('runs agy end-to-end through Mock Feishu app: commands, card permission approval, yolo auto-allow, stop, and restart resume', { timeout: 30_000 }, async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clk-mock-agy-e2e-'));
    const scriptPath = createFakeAgyCliScript(tmpDir);
    process.env.CODELARK_AGY_EXECUTABLE = scriptPath;
    process.env.CODELARK_ACP_HOST_DISABLE = '1';

    const permissions = new PendingPermissions();
    try {
      const store = initBridgeTestContext({
        dynamicSettings: true,
        settings: makeBridgeSettings({ bridge_default_work_dir: tmpDir }),
        permissions: { resolvePendingPermission: (id, res) => permissions.resolve(id, res) },
        llm: new CodexRoutingProvider(permissions),
      });
      const adapter = new MockFeishuStreamingAdapter();
      registerAdapter(adapter);
      const bridgeState = (globalThis as unknown as Record<string, any>).__bridge_manager__;
      bridgeState.running = true;

      const address = { channelType: 'feishu', chatId: 'chat-mock-agy-e2e', userId: 'ou-mock-agy' } as const;

      await _testOnly.handleMessage(adapter, inboundMessage(address, '/runtime agy', 'msg-rt'));
      await _testOnly.handleMessage(adapter, inboundMessage(address, '/mode normal', 'msg-mode-normal'));
      await _testOnly.handleMessage(adapter, inboundMessage(address, '/model gemini-4-hydrogen', 'msg-model'));
      await _testOnly.handleMessage(adapter, inboundMessage(address, '/r high', 'msg-r'));

      // Turn 1: prompt triggers permission card, then click Allow callback
      const turn1Job = _testOnly.handleMessage(adapter, inboundMessage(address, 'NEED_PERM', 'msg-perm-1'));
      assert.ok(await waitForCondition(() => Boolean(findAllowCallbackInMessages(adapter.sent)), 10_000, 30));
      const allowCallback = findAllowCallbackInMessages(adapter.sent)!;
      await _testOnly.handleMessage(adapter, inboundMessage(address, '/p acp', 'msg-busy-reset'));
      assert.match(adapter.sent.at(-1)?.text || '', /请先停止当前对话/);
      assert.equal(permissions.size, 1);
      await _testOnly.handleMessage(adapter, {
        address,
        text: '',
        messageId: 'cb-allow-1',
        timestamp: Date.now(),
        callbackData: allowCallback,
      });
      await turn1Job;

      await waitForCondition(() => adapter.streamEvents.filter((e) => e.kind === 'end').length >= 1, 10_000, 30);
      const end1 = adapter.streamEvents.filter((e) => e.kind === 'end')[0]!;
      assert.equal(end1.status, 'completed');
      assert.match(end1.text || '', /AGY_PERM:allow-once\|skip=false\|model=gemini-4-hydrogen\|effort=high/);

      const binding = store.getChannelChat(address.channelType, address.chatId)!;
      const session1 = store.getSession(binding.bridgeSessionId)!;
      assert.equal(getSessionAgySessionId(session1), 'mock-agy-session-1');

      // Turn 2: switch to yolo -> auto-allows NEED_PERM without permission card
      await _testOnly.handleMessage(adapter, inboundMessage(address, '/yolo on', 'msg-yolo'));
      const sentBeforeYolo = adapter.sent.length;
      await _testOnly.handleMessage(adapter, inboundMessage(address, 'NEED_PERM', 'msg-perm-yolo'));
      await waitForCondition(() => adapter.streamEvents.filter((e) => e.kind === 'end').length >= 2, 10_000, 30);
      const end2 = adapter.streamEvents.filter((e) => e.kind === 'end')[1]!;
      assert.equal(end2.status, 'completed');
      assert.match(end2.text || '', /AGY_PERM:allow-once\|skip=true\|model=gemini-4-hydrogen\|effort=high/);
      assert.equal(findAllowCallbackInMessages(adapter.sent.slice(sentBeforeYolo)), undefined);

      // Turn 3: start slow prompt and /stop
      const stopJob = _testOnly.handleMessage(adapter, inboundMessage(address, 'SLOW_STOP', 'msg-slow'));
      await waitForCondition(() => adapter.streamEvents.some((e) => e.kind === 'text' && e.text?.includes('working-before-stop')), 10_000, 30);
      await _testOnly.handleMessage(adapter, inboundMessage(address, '/stop', 'msg-stop'));
      await stopJob;
      await waitForCondition(() => adapter.streamEvents.filter((e) => e.kind === 'end').length >= 3, 10_000, 30);
      const end3 = adapter.streamEvents.filter((e) => e.kind === 'end')[2]!;
      assert.equal(end3.status, 'interrupted');

      // Turn 4: simulate bridge restart and resume via session/load without stale replay
      await closeAllAgyAcpSessions();
      await detachAgyAcpHostSessions();
      await _testOnly.handleMessage(adapter, inboundMessage(address, 'after-restart', 'msg-resume'));
      await waitForCondition(() => adapter.streamEvents.filter((e) => e.kind === 'end').length >= 4, 10_000, 30);
      const end4 = adapter.streamEvents.filter((e) => e.kind === 'end')[3]!;
      assert.equal(end4.status, 'completed');
      assert.match(end4.text || '', /AGY_REPLY:after-restart/);
      assert.ok(!(end4.text || '').includes('STALE REPLAY'));
    } finally {
      permissions.denyAll();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('runs generic ACP end-to-end through Mock Feishu app: /acp add, /runtime <id>, live /yolo release on pending permission, and /acp rm', { timeout: 30_000 }, async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clk-mock-generic-acp-e2e-'));
    const scriptPath = createFakeGenericAcpScript(tmpDir);
    process.env.CODELARK_ACP_HOST_DISABLE = '1';

    const permissions = new PendingPermissions();
    try {
      const store = initBridgeTestContext({
        dynamicSettings: true,
        settings: makeBridgeSettings({ bridge_default_work_dir: tmpDir }),
        permissions: { resolvePendingPermission: (id, res) => permissions.resolve(id, res) },
        llm: new CodexRoutingProvider(permissions),
      });
      const adapter = new MockFeishuStreamingAdapter();
      registerAdapter(adapter);
      const bridgeState = (globalThis as unknown as Record<string, any>).__bridge_manager__;
      bridgeState.running = true;

      const address = { channelType: 'feishu', chatId: 'chat-mock-acp-e2e', userId: 'ou-mock-acp' } as const;

      await _testOnly.handleMessage(adapter, inboundMessage(address, `/acp add demo-acp ${scriptPath} acp`, 'msg-acp-add'));
      assert.match(adapter.sent.at(-1)?.text || '', /已保存 ACP 框架|demo-acp/);

      await _testOnly.handleMessage(adapter, inboundMessage(address, '/runtime demo-acp', 'msg-rt-demo'));
      await _testOnly.handleMessage(adapter, inboundMessage(address, '/model alpha-2', 'msg-model-demo'));
      // An idle mode change must not cache a provider without its permission gateway.
      await _testOnly.handleMessage(adapter, inboundMessage(address, '/yolo off', 'msg-idle-normal'));

      // Start turn that blocks on permission card, then release live via /yolo on
      const permJob = _testOnly.handleMessage(adapter, inboundMessage(address, 'NEED_PERM', 'msg-perm-demo'));
      assert.ok(await waitForCondition(() => Boolean(findAllowCallbackInMessages(adapter.sent)), 10_000, 30));
      await _testOnly.handleMessage(adapter, inboundMessage(address, '/yolo auto_allow', 'msg-invalid-yolo'));
      assert.match(adapter.sent.at(-1)?.text || '', /用法/);
      assert.equal(permissions.size, 1);

      await _testOnly.handleMessage(adapter, inboundMessage(address, '/yolo on', 'msg-live-yolo'));
      await permJob;

      await waitForCondition(() => adapter.streamEvents.filter((e) => e.kind === 'end').length >= 1, 10_000, 30);
      const end1 = adapter.streamEvents.filter((e) => e.kind === 'end')[0]!;
      assert.equal(end1.status, 'completed');
      assert.match(end1.text || '', /GENERIC_PERM:allow-once\|mode=(default|bypassPermissions)\|model=alpha-2/);

      const binding = store.getChannelChat(address.channelType, address.chatId)!;
      const session = store.getSession(binding.bridgeSessionId)!;
      assert.equal(getSessionAcpSessionId(session), 'mock-generic-acp-1');

      await _testOnly.handleMessage(adapter, inboundMessage(address, '/current', 'msg-current'));
      const currentCard = adapter.sent.at(-1)?.richCard;
      assert.ok(currentCard);
      assert.match(JSON.stringify(currentCard), /demo-acp/);

      await _testOnly.handleMessage(adapter, inboundMessage(address, '/mode prompt', 'msg-return-prompt'));
      await _testOnly.handleMessage(adapter, inboundMessage(address, '/model alpha-1', 'msg-change-model'));
      const before = adapter.sent.length;
      const next = _testOnly.handleMessage(adapter, inboundMessage(address, 'NEED_PERM', 'msg-perm-next'));
      assert.ok(await waitForCondition(() => Boolean(findAllowCallbackInMessages(adapter.sent.slice(before))), 5_000, 30));
      await _testOnly.handleMessage(adapter, {
        address, text: '', messageId: 'cb-next', timestamp: Date.now(),
        callbackData: findAllowCallbackInMessages(adapter.sent.slice(before))!,
      });
      await next;
      assert.match(adapter.streamEvents.filter((e) => e.kind === 'end').at(-1)?.text || '', /GENERIC_PERM:allow-once\|mode=default\|model=alpha-1/);
      assert.equal(permissions.size, 0);

      await _testOnly.handleMessage(adapter, inboundMessage(address, '/acp rm demo-acp', 'msg-acp-rm'));
      assert.match(adapter.sent.at(-1)?.text || '', /已删除 ACP 框架|demo-acp/);
      await _testOnly.handleMessage(adapter, inboundMessage(address, 'after-remove', 'msg-after-remove'));
      const failed = adapter.streamEvents.filter((e) => e.kind === 'end').at(-1)!;
      assert.equal(failed.status, 'error');
      assert.match(failed.text || '', /未找到已注册的 ACP 框架.*demo-acp/);
    } finally {
      permissions.denyAll();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
