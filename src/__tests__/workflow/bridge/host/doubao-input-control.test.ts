import '../../../setup/test-setup.js';
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { initBridgeTestContext, RecordingAdapter } from '../../../helpers/bridge/test-bridge-utils.js';
import { _testOnly as manager } from '../../../../bridge/host/manager.js';
import { createConfigService } from '../../../../configuration/service.js';
import { DoubaoAcpProvider, closeAllDoubaoAcpSessions } from '../../../../runtime/doubao/acp-provider.js';
import { startAcpHostServer } from '../../../../runtime/acp/host-server.js';
import { acpHostEndpoint } from '../../../../runtime/acp/host-protocol.js';
import { detachSharedAcpHostClient, tryConnectExistingAcpHost } from '../../../../runtime/acp/host-client.js';
import type { AcpMessage } from '../../../../runtime/acp/client.js';
import type { StreamingHistoryItem } from '../../../../domain/index.js';
import { getToolPresentation } from '../../../../shared/progress/tool-presentation.js';

async function until(check: () => boolean) {
  for (let i = 0; i < 600 && !check(); i++) await delay(5);
  assert(check(), 'Doubao input lifecycle did not advance');
}

for (const hosted of [false, true]) for (const steerEnabled of [false, true]) it(`Doubao ${hosted ? 'hosted' : 'direct'} ACP ${steerEnabled ? 'steers current turn' : 'queues unavailable steer'} without interrupt, preserves description and explicitly stops the native owner`, { timeout: 20_000 }, async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'clk-doubao-input-'));
  const nativeId = randomUUID();
  const listeners = new Set<(m: AcpMessage) => void>();
  const jobs: Promise<void>[] = [];
  let prompts = 0, cancels = 0, available = steerEnabled, uncertain = false;
  const injected = new Map<string, string>();
  let finish: ((value: object) => void) | undefined;
  const promptTexts: string[] = [];
  const update = (update: object) => { for (const fn of listeners) fn({ method: 'session/update', params: { sessionId: nativeId, update } }); };
  const connection = {
    connected: true,
    async request<T>(method: string, params: any): Promise<T> {
      if (method === 'initialize') return { agentCapabilities: { loadSession: true, _meta: { codelarkSteer: steerEnabled } } } as T;
      if (method === '_codelark/steer') {
        if (uncertain) throw new Error('lost steer ACK');
        if (!available || !finish && !injected.has(params.id)) return { status: 'unavailable' } as T;
        if (!injected.has(params.id)) {
          injected.set(params.id, params.text);
          update({ sessionUpdate: 'codelark_steer_update', id: params.id, text: params.text, state: 'queued' });
          update({ sessionUpdate: 'codelark_steer_update', id: params.id, text: params.text, state: 'delivered' });
        }
        return { status: 'delivered' } as T;
      }
      if (method === 'session/new') return { sessionId: nativeId, configOptions: [] } as T;
      if (method === 'session/prompt') {
        assert.equal(finish, undefined, 'no concurrent native prompt');
        prompts++; promptTexts.push(params.prompt[0].text);
        return new Promise<T>(resolve => {
          finish = value => { finish = undefined; resolve(value as T); };
          queueMicrotask(() => update({ sessionUpdate: 'tool_call', toolCallId: `tool-${prompts}`, kind: 'read', title: 'Read', rawInput: { description: '核对配置与停止链路', path: 'config.ts' } }));
        });
      }
      return {} as T;
    },
    notify(method: string) { if (method === 'session/cancel') { cancels++; finish?.({ stopReason: 'cancelled' }); } },
    respond() {}, reject() {},
    onMessage(fn: (m: AcpMessage) => void) { listeners.add(fn); return () => { listeners.delete(fn); }; },
    onDisconnect() { return () => {}; }, close() {},
  };
  const server = hosted ? await startAcpHostServer({ socketPath: acpHostEndpoint(home), clientFactory: async () => connection }) : undefined;
  const host = hosted ? await tryConnectExistingAcpHost(home) : undefined;
  const provider = new DoubaoAcpProvider(undefined, hosted ? { hostClient: host!, executable: 'fixture' } : { clientFactory: async () => connection });
  const store = initBridgeTestContext({ llm: provider });
  manager.resetStateForTests();
  const session = store.createSession('Doubao control', '', undefined, home);
  store.updateSession(session.id, { runtime: { activeRuntime: 'doubao', doubao: { provider: 'acp' } } });
  createConfigService({ migrate: false }).set({ kind: 'session', sessionId: session.id }, { runtime: { doubao: { provider: 'acp' } } });
  const address = { channelType: 'feishu', chatId: `doubao-${session.id}`, chatKind: 'p2p' as const };
  store.upsertChannelChat({ ...address, bridgeSessionId: session.id });
  class Adapter extends RecordingAdapter {
    history: StreamingHistoryItem[] = [];
    reactions: Array<{ id: string; emoji: string }> = [];
    supportsStructuredStreamingUi() { return true; }
    hasActiveStreamingUi() { return true; }
    onStreamText() {}
    onStreamHistory(_chat: string, items: StreamingHistoryItem[]) { this.history = structuredClone(items); }
    async onStreamEnd() { return true; }
    async addMessageReaction(id: string, emoji: string) { this.reactions.push({ id, emoji }); return `${id}:${emoji}`; }
  }
  const adapter = new Adapter();
  const msg = (text: string, messageId: string) => ({ address, text, messageId, timestamp: Date.now() });
  t.after(async () => {
    finish?.({ stopReason: 'end_turn' });
    await closeAllDoubaoAcpSessions();
    await Promise.allSettled(jobs);
    detachSharedAcpHostClient(); await server?.close(true);
    manager.resetStateForTests(); fs.rmSync(home, { recursive: true, force: true });
  });
  jobs.push(manager.handleMessageWithoutDeliveryWait(adapter, msg('原始任务', 'first')));
  await until(() => prompts === 1);
  if (steerEnabled) {
    const followup = { ...msg('改为精确结论', 'steer-once'), contextText: '<codelark_source>original source</codelark_source>' };
    await manager.handleMessageWithoutDeliveryWait(adapter, followup);
    await manager.handleMessageWithoutDeliveryWait(adapter, followup);
    assert.equal(injected.size, 1); assert.match([...injected.values()][0]!, /original source/);
    assert.equal(prompts, 1); assert.equal(cancels, 0);
    uncertain = true;
    await manager.handleMessageWithoutDeliveryWait(adapter, msg('不确定送达不要重发', 'uncertain'));
    assert.equal(prompts, 1); assert.equal(cancels, 0);
    assert.match(JSON.stringify(adapter.sent), /投递状态尚未确认/);
    uncertain = false; available = false;
  }
  jobs.push(manager.handleMessageWithoutDeliveryWait(adapter, msg('补充精度约束', 'followup')));
  jobs.push(manager.handleMessageWithoutDeliveryWait(adapter, msg('/stop 执行失败，请检查日志', 'prose')));
  await until(() => adapter.reactions.some(r => r.id === 'prose' && r.emoji === 'Typing'));
  assert.equal(cancels, 0); assert.equal(prompts, 1);
  update({ sessionUpdate: 'tool_call_update', toolCallId: 'tool-1', status: 'completed', rawOutput: 'one\ntwo' });
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '自然结束前的输出' } });
  finish?.({ stopReason: 'end_turn' });
  await until(() => prompts === 2);
  assert.match(promptTexts[1]!, /补充精度约束/); assert.match(promptTexts[1]!, /\/stop 执行失败/);
  assert.equal(cancels, 0);
  jobs.push(manager.handleMessageWithoutDeliveryWait(adapter, msg('停止后不要重新运行', 'queued-stop')));
  await until(() => adapter.reactions.some(r => r.id === 'queued-stop' && r.emoji === 'Typing'));
  const stop = msg('/stop', 'stop');
  assert.equal(manager.adapterImmediateLane(stop, 'command')?.laneKind, 'control');
  await manager.handleMessageWithoutDeliveryWait(adapter, stop);
  await Promise.all(jobs);
  assert.equal(cancels, 1, 'explicit Stop interrupts exactly one native prompt');
  assert.equal(prompts, 2, 'Stop discards queued input');
  const tools = adapter.history.flatMap(item => item.type === 'tool_panel' ? item.tools : []);
  assert(tools.some(tool => getToolPresentation(tool).primary.includes('核对配置与停止链路')));
  assert.equal(store.getSession(session.id)?.runtime?.doubao?.sessionId, nativeId);
});

for (const hosted of [false, true]) it(`Doubao ${hosted ? 'hosted' : 'direct'} ACP auto-continues unsent steers when turn ends before a tool boundary without duplicating user items`, { timeout: 20_000 }, async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'clk-doubao-unsent-'));
  const nativeId = randomUUID();
  const listeners = new Set<(m: AcpMessage) => void>();
  const jobs: Promise<void>[] = [];
  let prompts = 0;
  let finish: ((value: object) => void) | undefined;
  const promptTexts: string[] = [];
  const pendingSteers: Array<{ id: string; text: string }> = [];
  const update = (u: object) => { for (const fn of listeners) fn({ method: 'session/update', params: { sessionId: nativeId, update: u } }); };
  const connection = {
    connected: true,
    async request<T>(method: string, params: any): Promise<T> {
      if (method === 'initialize') return { agentCapabilities: { loadSession: true, _meta: { codelarkSteer: true } } } as T;
      if (method === 'session/new') return { sessionId: nativeId, configOptions: [] } as T;
      if (method === '_codelark/steer') {
        if (!finish) return { status: 'unavailable' } as T;
        if (!pendingSteers.some(item => item.id === params.id)) {
          pendingSteers.push({ id: params.id, text: params.text });
          update({ sessionUpdate: 'codelark_steer_update', id: params.id, text: params.text, state: 'queued' });
        }
        return { status: 'queued' } as T;
      }
      if (method === 'session/prompt') {
        prompts++;
        promptTexts.push(params.prompt[0].text);
        const turnPrompt = params.prompt[0].text;
        return new Promise<T>(resolve => {
          finish = value => { finish = undefined; resolve(value as T); };
          queueMicrotask(() => update({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: turnPrompt } }));
        });
      }
      return {} as T;
    },
    notify(method: string) { if (method === 'session/cancel') finish?.({ stopReason: 'cancelled' }); },
    respond() {}, reject() {},
    onMessage(fn: (m: AcpMessage) => void) { listeners.add(fn); return () => { listeners.delete(fn); }; },
    onDisconnect() { return () => {}; }, close() {},
  };
  const server = hosted ? await startAcpHostServer({ socketPath: acpHostEndpoint(home), clientFactory: async () => connection }) : undefined;
  const host = hosted ? await tryConnectExistingAcpHost(home) : undefined;
  const provider = new DoubaoAcpProvider(undefined, hosted ? { hostClient: host!, executable: 'fixture' } : { clientFactory: async () => connection });
  const store = initBridgeTestContext({ llm: provider });
  manager.resetStateForTests();
  const session = store.createSession('Doubao unsent', '', undefined, home);
  store.updateSession(session.id, { runtime: { activeRuntime: 'doubao', doubao: { provider: 'acp' } } });
  createConfigService({ migrate: false }).set({ kind: 'session', sessionId: session.id }, { runtime: { doubao: { provider: 'acp' } } });
  const address = { channelType: 'feishu', chatId: `doubao-unsent-${session.id}`, chatKind: 'p2p' as const };
  store.upsertChannelChat({ ...address, bridgeSessionId: session.id });
  class Adapter extends RecordingAdapter {
    history: StreamingHistoryItem[] = [];
    supportsStructuredStreamingUi() { return true; }
    hasActiveStreamingUi() { return true; }
    onStreamText() {}
    onStreamHistory(_chat: string, items: StreamingHistoryItem[]) { this.history = structuredClone(items); }
    async onStreamEnd() { return true; }
  }
  const adapter = new Adapter();
  const msg = (text: string, messageId: string) => ({ address, text, messageId, timestamp: Date.now() });
  t.after(async () => {
    finish?.({ stopReason: 'end_turn' });
    await closeAllDoubaoAcpSessions();
    await Promise.allSettled(jobs);
    detachSharedAcpHostClient(); await server?.close(true);
    manager.resetStateForTests(); fs.rmSync(home, { recursive: true, force: true });
  });

  const first = manager.handleMessageWithoutDeliveryWait(adapter, msg('初始任务', 'first'));
  jobs.push(first);
  await until(() => prompts === 1);
  await manager.handleMessageWithoutDeliveryWait(adapter, msg('你来负责', 's1'));
  await manager.handleMessageWithoutDeliveryWait(adapter, { ...msg('你来全权负责，以端到端结果为目标', 's2'), contextText: '<codelark_source>来源测试</codelark_source>' });

  for (const item of pendingSteers.splice(0)) {
    update({ sessionUpdate: 'codelark_steer_update', id: item.id, text: item.text, state: 'unsent' });
  }
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '第一轮自然收尾' } });
  finish?.({ stopReason: 'end_turn' });

  await until(() => prompts === 2);
  assert.match(promptTexts[1]!, /你来负责[\s\S]*来源测试[\s\S]*你来全权负责，以端到端结果为目标/);
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '已接续完成全部目标' } });
  finish?.({ stopReason: 'end_turn' });
  await first;

  const serialized = JSON.stringify(adapter.history);
  assert(!/未自动重发/.test(serialized), 'unsent steer auto-continuation must not emit 未自动重发');
  assert.match(serialized, /已接续完成全部目标/);
  const userItems = adapter.history.filter(item => item.type === 'markdown' && item.role === 'user');
  assert.equal(JSON.stringify(userItems).split('你来全权负责').length, 2, 'continuation user_message_chunk must not duplicate user bubble');
});
