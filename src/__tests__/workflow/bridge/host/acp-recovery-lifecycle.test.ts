import '../../../setup/test-setup.js';
import assert from 'node:assert/strict';
import { it, type TestContext } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { initBridgeTestContext, RecordingAdapter } from '../../../helpers/bridge/test-bridge-utils.js';
import { _testOnly as manager, registerAdapter } from '../../../../bridge/host/manager.js';
import { createConfigService } from '../../../../configuration/service.js';
import { createThenTask, claimNextPendingThenTaskForSession, getThenTask, updateThenTask } from '../../../../bridge/automation/then-tasks.js';
import { startAcpHostServer } from '../../../../runtime/acp/host-server.js';
import { acpHostEndpoint } from '../../../../runtime/acp/host-protocol.js';
import { AcpHostTransportError, detachSharedAcpHostClient, tryConnectExistingAcpHost } from '../../../../runtime/acp/host-client.js';
import { CursorAcpProvider } from '../../../../runtime/cursor/acp-provider.js';
import type { StreamChatParams } from '../../../../runtime/contracts.js';

async function until(check: () => boolean) {
  for (let i = 0; i < 800; i++) { if (check()) return; await delay(5); }
  assert.ok(check(), 'native turn recovery did not reach expected state');
}

async function fixture(t: TestContext) {
  const disabled = process.env.CODELARK_ACP_HOST_DISABLE;
  process.env.CODELARK_ACP_HOST_DISABLE = '0';
  t.after(() => { if (disabled === undefined) delete process.env.CODELARK_ACP_HOST_DISABLE; else process.env.CODELARK_ACP_HOST_DISABLE = disabled; });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'clk-acp-lifecycle-'));
  let finish!: (reason: string) => void;
  let prompts = 0;
  let cancels = 0;
  let heldCancel = false;
  const server = await startAcpHostServer({ socketPath: acpHostEndpoint(home), clientFactory: async () => ({
    connected: true, async request<T>(method: string): Promise<T> {
      if (method === 'initialize') return { agentCapabilities: { loadSession: true } } as T;
      if (method === 'session/new') return { sessionId: 'native' } as T;
      if (method === 'session/prompt') {
        prompts++;
        return { stopReason: await new Promise<string>(resolve => { finish = resolve; }) } as T;
      }
      return {} as T;
    },
    notify(method: string) { if (method === 'session/cancel') { cancels++; if (!heldCancel) finish('cancelled'); } },
    respond() {}, reject() {}, onMessage() { return () => {}; }, onDisconnect() { return () => {}; }, close() {},
  }) });
  const host = await tryConnectExistingAcpHost(home); assert.ok(host);
  const provider = new CursorAcpProvider(undefined, { hostClient: host, useHost: true });
  const calls: StreamChatParams[] = [];
  const store = initBridgeTestContext({ llm: { streamChat(params) { calls.push(params); return provider.streamChat(params); } } });
  manager.resetStateForTests();
  const session = store.createSession('Recovery lifecycle', 'model', undefined, home);
  store.updateSession(session.id, { runtime: { activeRuntime: 'cursor', cursor: { provider: 'acp', sessionProvider: 'acp', sessionId: 'native' } } });
  createConfigService({ migrate: false }).set({ kind: 'session', sessionId: session.id }, { runtime: { cursor: { provider: 'acp', force: true } } });
  const address = { channelType: 'feishu', chatId: `oc_lifecycle_${session.id}` };
  store.upsertChannelChat({ ...address, bridgeSessionId: session.id });
  const adapter = new RecordingAdapter(); registerAdapter(adapter);
  const state = (globalThis as any).__bridge_manager__; state.running = true;
  const sessionKey = `cursor:${session.id}`;
  await host.ensureSession({ sessionKey, runtime: 'cursor', bridgeSessionId: session.id, executable: 'fixture', args: [], cwd: home,
    label: 'Test', fingerprint: 'test', initializeParams: { protocolVersion: 1 } });
  const { turn } = await host.startTurn({ sessionKey, prompt: [{ type: 'text', text: 'original' }],
    meta: { runtime: 'cursor', bridgeSessionId: session.id, channelType: address.channelType, chatId: address.chatId, userText: 'original' } });
  const loop = createThenTask({ bridgeSessionId: session.id, address, prompt: 'continue', loop: true });
  claimNextPendingThenTaskForSession(session.id);
  t.after(async () => {
    state.running = false; updateThenTask(loop.id, { status: 'cancelled' });
    finish('end_turn');
    await until(() => state.activeTasks.size === 0);
    detachSharedAcpHostClient(); await server.close(true); manager.resetStateForTests(); fs.rmSync(home, { recursive: true, force: true });
  });
  return { host, store, session, turn, loop, calls, state, adapter, address,
    finish: (reason = 'end_turn') => finish(reason), prompts: () => prompts, cancels: () => cancels,
    holdCancel: () => { heldCancel = true; } };
}

for (const failure of ['get', 'subscribe'] as const) it(`keeps the loop owned after ${failure} timeout and recovers a turn completed while detached`, { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  const method = failure === 'get' ? 'getTurn' : 'subscribeTurn';
  const original = f.host[method].bind(f.host) as (...args: any[]) => Promise<any>;
  let failOnce = true;
  t.mock.method(f.host, method, async (...args: any[]) => {
    if (failOnce) { failOnce = false; throw new AcpHostTransportError(`fixture ${failure} timeout`); }
    return original(...args);
  });
  await manager.schedulePersistentAcpTurnReattachments();
  await until(() => f.calls.length === 1 && f.state.activeTasks.size === 0);
  manager.startPersistedThenTasks();
  await delay(40);
  assert.equal(f.prompts(), 1, 'observer timeout cannot submit another native prompt');
  assert.equal(getThenTask(f.loop.id)?.status, 'running');
  assert.equal(getThenTask(f.loop.id)?.loop?.triggeredCount, 1);
  assert.equal(f.store.getSession(f.session.id)?.runtime_status, 'running');
  assert.equal((await f.host.getTurn(f.turn.turnId))?.acked, false);
  // Hold the loop at its cutoff so we can inspect recovery's exact terminal outcome.
  const latest = getThenTask(f.loop.id)!;
  updateThenTask(f.loop.id, { loop: { ...latest.loop!, deadline: { until: '2000-01-01T00:00:00.000Z', timeZone: 'Asia/Shanghai' } } });
  f.finish();
  await until(() => !f.host.getCachedSession(f.turn.sessionKey)?.activeTurnId);
  await manager.schedulePersistentAcpTurnReattachments(true);
  await until(() => f.calls.length === 2 && f.state.activeTasks.size === 0);
  assert.equal(f.store.getSession(f.session.id)?.health_status, 'completed');
  assert.equal(f.prompts(), 1, 'completion recovery never repeats input');
  assert(f.calls.every(call => call.reattachAcpTurnId === f.turn.turnId));
});

it('observer loss cannot make ordinary input cancel; an explicit goal waits for cancellation and submits once', { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  updateThenTask(f.loop.id, { status: 'cancelled' });
  const getTurn = f.host.getTurn.bind(f.host);
  let failOnce = true;
  t.mock.method(f.host, 'getTurn', async (id: string) => {
    if (failOnce) { failOnce = false; throw new AcpHostTransportError('fixture timeout'); }
    return getTurn(id);
  });
  await manager.schedulePersistentAcpTurnReattachments();
  await until(() => f.calls.length === 1 && f.state.activeTasks.size === 0);
  await assert.rejects(manager.handleMessageWithoutDeliveryWait(f.adapter, {
    address: f.address, messageId: 'ordinary-input', text: 'ordinary instruction', timestamp: Date.now(),
  }), /尚未提交.*未中断/);
  assert.equal(f.cancels(), 0);
  assert.equal(f.prompts(), 1);
  f.holdCancel();
  const input = manager.handleMessageWithoutDeliveryWait(f.adapter, { address: f.address, messageId: 'new-input', text: '//goal new instruction', timestamp: Date.now() });
  await until(() => f.cancels() === 1);
  assert.equal(f.prompts(), 1);
  f.finish('cancelled');
  await until(() => f.prompts() === 2);
  f.finish(); await input;
  assert.equal(f.prompts(), 2); assert.equal(f.calls.at(-1)?.prompt, '/goal new instruction');
});

it('does not replay a completed turn while its final card delivery and acknowledgement are pending', { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  updateThenTask(f.loop.id, { status: 'cancelled' });
  let release!: () => void;
  const delivery = new Promise<void>(resolve => { release = resolve; });
  const ack = f.host.ackTurn.bind(f.host);
  let ackStarted = false, ackCompleted = false;
  t.mock.method(f.host, 'ackTurn', async (turnId: string) => { ackStarted = true; await delivery; const result = await ack(turnId); ackCompleted = result.ok; return result; });
  await manager.schedulePersistentAcpTurnReattachments();
  await until(() => f.state.activeTasks.size === 1);
  f.finish();
  await until(() => f.calls.length === 1 && f.state.activeTasks.size === 0 && ackStarted);
  await manager.schedulePersistentAcpTurnReattachments(true);
  assert.equal(f.calls.length, 1, 'pending UI acknowledgement must not create another replay runner');
  release();
  await until(() => ackCompleted);
  await manager.schedulePersistentAcpTurnReattachments(true);
  assert.equal(f.calls.length, 1);
});

it('keeps recovery pending on a failed host query but releases it on confirmed host loss', { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  const getTurn = f.host.getTurn.bind(f.host);
  let failOnce = true;
  t.mock.method(f.host, 'getTurn', async (id: string) => {
    if (failOnce) { failOnce = false; throw new AcpHostTransportError('fixture timeout'); }
    return getTurn(id);
  });
  await manager.schedulePersistentAcpTurnReattachments();
  await until(() => f.calls.length === 1 && f.state.activeTasks.size === 0);
  const list = t.mock.method(f.host, 'listUnackedTurns', async () => { throw new AcpHostTransportError('query failed'); });
  await assert.rejects(manager.schedulePersistentAcpTurnReattachments(true), /query failed/);
  assert.equal(f.store.getSession(f.session.id)?.runtime_status, 'running');
  list.mock.restore();
  // The old host vanished: a new host authoritatively reports no session/turn.
  t.mock.method(f.host, 'listUnackedTurns', async () => []);
  t.mock.method(f.host, 'getTurn', async () => null);
  t.mock.method(f.host, 'getCachedSession', () => undefined);
  await manager.schedulePersistentAcpTurnReattachments(true);
  assert.equal(f.store.getSession(f.session.id)?.health_status, 'failed');
  assert.match(f.store.getSession(f.session.id)?.health_reason || '', /不再保留/);
});
