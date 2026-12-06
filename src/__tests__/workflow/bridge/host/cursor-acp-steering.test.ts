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
import { CursorAcpProvider, closeAllCursorAcpSessions } from '../../../../runtime/cursor/acp-provider.js';
import { startAcpHostServer } from '../../../../runtime/acp/host-server.js';
import { acpHostEndpoint } from '../../../../runtime/acp/host-protocol.js';
import { detachSharedAcpHostClient, tryConnectExistingAcpHost } from '../../../../runtime/acp/host-client.js';
import type { AcpMessage } from '../../../../runtime/acp/client.js';
import type { StreamingHistoryItem } from '../../../../domain/index.js';

async function until(check: () => boolean) {
  for (let i = 0; i < 600 && !check(); i++) await delay(5);
  assert(check(), 'steer lifecycle did not advance');
}

for (const hosted of [false, true]) it(`Cursor ${hosted ? 'hosted' : 'direct'} ACP steers without cancelling, preserves source and recovers uncertain delivery without replay`, { timeout: 20_000 }, async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'clk-steer-workflow-'));
  const nativeId = randomUUID(), messages = new Set<(m: AcpMessage) => void>();
  let prompts = 0, cancels = 0, rejectSteer = false, nativeRunning = false, holdAck = false, unavailableSteer = false;
  let releaseAck: (() => void) | undefined;
  const jobs: Promise<void>[] = [];
  let finish!: (result: object) => void;
  const injected = new Map<string, string>();
  const update = (update: object) => { for (const fn of messages) fn({ method: 'session/update', params: { sessionId: nativeId, update } }); };
  const connection = {
    connected: true,
    async request<T>(method: string, params: any): Promise<T> {
      if (method === 'initialize') return { agentCapabilities: { loadSession: true, _meta: { codelarkSteer: true } } } as T;
      if (method === 'session/new') return { sessionId: nativeId } as T;
      if (method === 'session/prompt') {
        prompts++; nativeRunning = true;
        return await new Promise<T>(resolve => { finish = result => { nativeRunning = false; resolve(result as T); }; queueMicrotask(() => update({ sessionUpdate: 'tool_call', toolCallId: 'running-tool', kind: 'execute', status: 'in_progress', rawInput: { command: 'long work' } })); });
      }
      if (method === '_codelark/steer') {
        if (unavailableSteer) return { status: 'unavailable' } as T;
        if (!nativeRunning && !injected.has(params.id)) return { status: 'unavailable' } as T;
        if (rejectSteer) throw new Error('fixture lost delivery acknowledgement');
        if (!injected.has(params.id)) {
          injected.set(params.id, params.text);
          for (const state of ['queued', 'delivered']) update({ sessionUpdate: 'codelark_steer_update', id: params.id, text: params.text, state });
        }
        if (holdAck) await new Promise<void>(resolve => { releaseAck = resolve; });
        return { status: 'delivered' } as T;
      }
      return {} as T;
    },
    notify(method: string) { if (method === 'session/cancel') { cancels++; finish({ stopReason: 'cancelled' }); } },
    respond() {}, reject() {},
    onMessage(fn: (m: AcpMessage) => void) { messages.add(fn); return () => { messages.delete(fn); }; },
    onDisconnect() { return () => {}; }, close() {},
  };
  const server = hosted ? await startAcpHostServer({ socketPath: acpHostEndpoint(home), clientFactory: async () => connection }) : undefined;
  const host = hosted ? await tryConnectExistingAcpHost(home) : undefined;
  const provider = new CursorAcpProvider(undefined, hosted ? { hostClient: host!, useHost: true } : { clientFactory: async () => connection });
  const store = initBridgeTestContext({ llm: provider });
  manager.resetStateForTests();
  const session = store.createSession('Steer workflow', 'model', undefined, home);
  store.updateSession(session.id, { runtime: { activeRuntime: 'cursor', cursor: { provider: 'acp', sessionProvider: 'acp' } } });
  createConfigService({ migrate: false }).set({ kind: 'session', sessionId: session.id }, { runtime: { cursor: { provider: 'acp', force: true } } });
  const address = { channelType: 'feishu', chatId: `steer-${session.id}` };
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
  const msg = (text: string, messageId: string) => ({ text, messageId, address, timestamp: Date.now() });
  const running = manager.handleMessageWithoutDeliveryWait(adapter, msg('original work', 'first'));
  jobs.push(running);
  t.after(async () => {
    releaseAck?.(); finish?.({ stopReason: 'end_turn' }); await Promise.allSettled(jobs);
    await closeAllCursorAcpSessions(); detachSharedAcpHostClient(); await server?.close(true);
    manager.resetStateForTests(); fs.rmSync(home, { recursive: true, force: true });
  });
  await until(() => prompts === 1);
  const source = '<codelark_source>\n来源群聊："another agent"\n</codelark_source>';
  const followup = { ...msg('change the conclusion', 'followup'), contextText: source };
  await manager.handleMessageWithoutDeliveryWait(adapter, followup);
  await manager.handleMessageWithoutDeliveryWait(adapter, followup);
  assert.equal(injected.size, 1, 'duplicate inbound identity is one native injection');
  assert.equal([...injected.values()][0], `${source}\n\nchange the conclusion`);
  assert.equal(prompts, 1); assert.equal(cancels, 0);
  rejectSteer = true;
  await manager.handleMessageWithoutDeliveryWait(adapter, msg('uncertain message', 'uncertain'));
  assert.equal(prompts, 1); assert.equal(cancels, 0, 'a lost ACK must not trigger cancel and resubmit');
  assert.match(JSON.stringify(adapter.sent), /投递状态尚未确认/);
  update({ sessionUpdate: 'tool_call_update', toolCallId: 'running-tool', status: 'completed', rawOutput: { exitCode: 0, stdout: 'tool completed naturally' } });
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'changed conclusion' } });
  finish({ stopReason: 'end_turn' }); await running;
  const userItems = adapter.history.filter(item => item.type === 'markdown' && item.role === 'user');
  assert.equal(JSON.stringify(userItems).split('change the conclusion').length, 2);
  assert.match(JSON.stringify(userItems), /codelark_source/);
  assert.match(JSON.stringify(adapter.history), /changed conclusion/);
  assert.equal(store.getSession(session.id)?.runtime?.cursor?.sessionId, nativeId);
  rejectSteer = false;
  await manager.handleMessageWithoutDeliveryWait(adapter, followup);
  assert.equal(prompts, 1, 'a duplicate delivery after completion must not start another prompt');

  jobs.push(manager.handleMessageWithoutDeliveryWait(adapter, msg('next work', 'next')));
  await until(() => prompts === 2);
  holdAck = true;
  const steering = manager.handleMessageWithoutDeliveryWait(adapter, msg('before control command', 'before-goal'));
  jobs.push(steering);
  await until(() => Boolean(releaseAck));
  jobs.push(manager.handleMessageWithoutDeliveryWait(adapter, msg('//goal Continue the test', 'goal')));
  await delay(20);
  assert.equal(cancels, 0, 'a control command cannot overtake an earlier steer awaiting acknowledgement');
  holdAck = false; releaseAck!(); await steering;
  await until(() => prompts === 3);
  assert.equal(cancels, 1);
  await manager.handleMessageWithoutDeliveryWait(adapter, msg('/stop', 'stop'));
  await Promise.all(jobs);
  assert.equal(cancels, 2, 'Stop still cancels the one native executor');

  jobs.push(manager.handleMessageWithoutDeliveryWait(adapter, msg('work during capability transition', 'transition')));
  await until(() => prompts === 4);
  unavailableSteer = true;
  jobs.push(manager.handleMessageWithoutDeliveryWait(adapter, msg('wait without cancelling', 'waiting')));
  jobs.push(manager.handleMessageWithoutDeliveryWait(adapter, msg('wait without cancelling', 'waiting')));
  await delay(30);
  assert.equal(prompts, 4);
  assert.equal(cancels, 2, 'unavailable steer must queue ordinary input without cancelling');
  finish({ stopReason: 'end_turn' });
  await until(() => prompts === 5);
  jobs.push(manager.handleMessageWithoutDeliveryWait(adapter, msg('must not resume after Stop', 'clear-on-stop')));
  await delay(30);
  await manager.handleMessageWithoutDeliveryWait(adapter, msg('/stop', 'stop-queued'));
  await Promise.all(jobs);
  assert.equal(prompts, 5, 'Stop clears queued follow-ups instead of resurrecting work');
  assert.equal(cancels, 3);
});

for (const hosted of [false, true]) it(`Cursor ${hosted ? 'hosted' : 'direct'} ACP auto-continues queuedForNextTurn steers on natural completion without emitting 未自动重发`, { timeout: 20_000 }, async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'clk-cursor-next-turn-'));
  const nativeId = randomUUID(), messages = new Set<(m: AcpMessage) => void>();
  let prompts = 0;
  let finish!: (result: object) => void;
  const promptTexts: string[] = [];
  const pending = new Map<string, string>();
  const jobs: Promise<void>[] = [];
  const update = (u: object) => { for (const fn of messages) fn({ method: 'session/update', params: { sessionId: nativeId, update: u } }); };
  const connection = {
    connected: true,
    async request<T>(method: string, params: any): Promise<T> {
      if (method === 'initialize') return { agentCapabilities: { loadSession: true, _meta: { codelarkSteer: true } } } as T;
      if (method === 'session/new') return { sessionId: nativeId } as T;
      if (method === 'session/prompt') {
        prompts++; promptTexts.push(params.prompt[0].text);
        return await new Promise<T>(resolve => { finish = result => resolve(result as T); });
      }
      if (method === '_codelark/steer') {
        if (!pending.has(params.id)) {
          pending.set(params.id, params.text);
          update({ sessionUpdate: 'codelark_steer_update', id: params.id, text: params.text, state: 'queued' });
          update({ sessionUpdate: 'codelark_steer_update', id: params.id, text: params.text, state: 'queuedForNextTurn' });
        }
        return { status: 'queuedForNextTurn' } as T;
      }
      return {} as T;
    },
    notify(method: string) { if (method === 'session/cancel') finish({ stopReason: 'cancelled' }); },
    respond() {}, reject() {},
    onMessage(fn: (m: AcpMessage) => void) { messages.add(fn); return () => { messages.delete(fn); }; },
    onDisconnect() { return () => {}; }, close() {},
  };
  const server = hosted ? await startAcpHostServer({ socketPath: acpHostEndpoint(home), clientFactory: async () => connection }) : undefined;
  const host = hosted ? await tryConnectExistingAcpHost(home) : undefined;
  const provider = new CursorAcpProvider(undefined, hosted ? { hostClient: host!, useHost: true } : { clientFactory: async () => connection });
  const store = initBridgeTestContext({ llm: provider });
  manager.resetStateForTests();
  const session = store.createSession('Cursor next-turn', 'model', undefined, home);
  store.updateSession(session.id, { runtime: { activeRuntime: 'cursor', cursor: { provider: 'acp', sessionProvider: 'acp' } } });
  createConfigService({ migrate: false }).set({ kind: 'session', sessionId: session.id }, { runtime: { cursor: { provider: 'acp', force: true } } });
  const address = { channelType: 'feishu', chatId: `steer-next-${session.id}` };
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
  const msg = (text: string, messageId: string) => ({ text, messageId, address, timestamp: Date.now() });
  t.after(async () => {
    finish?.({ stopReason: 'end_turn' }); await Promise.allSettled(jobs);
    await closeAllCursorAcpSessions(); detachSharedAcpHostClient(); await server?.close(true);
    manager.resetStateForTests(); fs.rmSync(home, { recursive: true, force: true });
  });

  const running = manager.handleMessageWithoutDeliveryWait(adapter, msg('original task', 'c1'));
  jobs.push(running);
  await until(() => prompts === 1);
  await manager.handleMessageWithoutDeliveryWait(adapter, msg('以端到端结果为目标继续', 'c2'));
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'first turn done' } });
  finish({ stopReason: 'end_turn' });

  await until(() => prompts === 2);
  assert.match(promptTexts[1]!, /以端到端结果为目标继续/);
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'continued work done' } });
  finish({ stopReason: 'end_turn' });
  await running;

  const serialized = JSON.stringify(adapter.history);
  assert(!/未自动重发/.test(serialized));
  assert.match(serialized, /continued work done/);
});
