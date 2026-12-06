import '../../../setup/test-setup.js';
import assert from 'node:assert/strict';
import { it, type TestContext } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startAcpHostServer } from '../../../../runtime/acp/host-server.js';
import { acpHostEndpoint, type AcpRuntimeKind } from '../../../../runtime/acp/host-protocol.js';
import { AcpHostTransportError, detachSharedAcpHostClient, tryConnectExistingAcpHost } from '../../../../runtime/acp/host-client.js';
import { CursorAcpProvider, interruptCursorAcpSession, syncCursorAcpForce } from '../../../../runtime/cursor/acp-provider.js';
import { DoubaoAcpProvider, interruptDoubaoAcpSession, syncDoubaoAcpMode } from '../../../../runtime/doubao/acp-provider.js';

async function runningTurn(t: TestContext, runtime: AcpRuntimeKind = 'cursor') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'clk-host-recovery-'));
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  let prompts = 0;
  const server = await startAcpHostServer({ socketPath: acpHostEndpoint(home), codeHash: 'old-build', clientFactory: async () => ({
    connected: true,
    async request<T>(method: string): Promise<T> {
      if (method === 'session/new') return { sessionId: 'native' } as T;
      if (method === 'session/prompt') { prompts++; await waiting; return { stopReason: 'end_turn' } as T; }
      return {} as T;
    },
    notify() {}, respond() {}, reject() {}, onMessage() { return () => {}; }, onDisconnect() { return () => {}; }, close() {},
  }) });
  const client = await tryConnectExistingAcpHost(home);
  assert.ok(client);
  t.after(async () => { release(); detachSharedAcpHostClient(); await server.close(true); fs.rmSync(home, { recursive: true, force: true }); });
  const sessionKey = `${runtime}:recovery`;
  await client.ensureSession({ sessionKey, runtime, bridgeSessionId: 'recovery', executable: 'fixture', args: [], cwd: home,
    label: 'Test', fingerprint: 'test', initializeParams: { protocolVersion: 1 } });
  const { turn } = await client.startTurn({ sessionKey, prompt: [{ type: 'text', text: 'original input' }],
    meta: { runtime, bridgeSessionId: 'recovery' } });
  return { client, turn, release, home, promptCount: () => prompts };
}

for (const runtime of ['cursor', 'doubao'] as const) it(`propagates ${runtime} hosted cancel failure instead of claiming idle`, async t => {
  const { client } = await runningTurn(t, runtime);
  t.mock.method(client, 'cancelTurn', async () => { throw new AcpHostTransportError('cancel acknowledgement lost'); });
  await assert.rejects(runtime === 'cursor' ? interruptCursorAcpSession('recovery') : interruptDoubaoAcpSession('recovery'), /cancel acknowledgement lost/);
});

it('changes live Doubao approval policy without busy Native set_mode or another prompt', async t => {
  const { client, turn, promptCount } = await runningTurn(t, 'doubao');
  t.mock.method(client, 'sessionRpc', async () => { throw new Error('busy Native must not be reconfigured'); });
  assert.equal(await syncDoubaoAcpMode('recovery', 'yolo'), 'active');
  assert.equal((await client.getTurn(turn.turnId))?.meta.doubaoMode, 'bypass_permissions');
  assert.equal(promptCount(), 1);
  assert.equal(await syncDoubaoAcpMode('recovery', 'normal'), 'active');
  assert.equal((await client.getTurn(turn.turnId))?.meta.doubaoMode, 'default');
  assert.equal((await client.getTurn(turn.turnId))?.status, 'running');
});

it('does not acknowledge a native turn when only its Bridge delivery failed', async t => {
  const { client, turn } = await runningTurn(t);
  assert.deepEqual(await client.ackTurn(turn.turnId), { ok: false });
  assert.deepEqual(await client.request('turn/ack', { turnId: turn.turnId }), { ok: false }, 'host also protects against old clients');
  assert.equal((await client.getTurn(turn.turnId))?.acked, false);
  assert.equal((await client.listUnackedTurns()).some(item => item.turnId === turn.turnId), true);
});

it('recovers an active turn omitted from an old host unacked list', async t => {
  const { client, turn } = await runningTurn(t);
  const request = client.request.bind(client);
  t.mock.method(client, 'request', async (method: string, params?: unknown, timeout?: number) => {
    if (method === 'turn/list_unacked') return { turns: [] };
    const result: any = await request(method, params, timeout);
    if (method === 'turn/get' && result.turn) result.turn.acked = true;
    return result;
  });
  const recovered = await client.listUnackedTurns();
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].turnId, turn.turnId);
  assert.equal(recovered[0].status, 'running');
  assert.equal(recovered[0].acked, true, 'active session ownership overrides the legacy acknowledgement');
});

for (const runtime of ['cursor', 'doubao'] as const) it(`reattaches ${runtime} without another upgrade handshake or prompt`, async t => {
  const { client, turn, release, home, promptCount } = await runningTurn(t, runtime);
  t.mock.method(client, 'hello', async () => { throw new Error('unexpected recovery handshake'); });
  let didSubscribe!: () => void;
  const subscribed = new Promise<void>(resolve => { didSubscribe = resolve; });
  const subscribe = client.subscribeTurn.bind(client);
  t.mock.method(client, 'subscribeTurn', async (params: Parameters<typeof client.subscribeTurn>[0]) => {
    const result = await subscribe(params);
    didSubscribe();
    return result;
  });
  const provider = runtime === 'cursor' ? new CursorAcpProvider(undefined, { useHost: true }) : new DoubaoAcpProvider(undefined, { useHost: true });
  const stream = provider.streamChat({ sessionId: 'recovery', prompt: 'original input', workingDirectory: home,
    reattachAcpTurnId: turn.turnId, abortController: new AbortController() });
  const output = (async () => { let text = ''; for await (const chunk of stream) text += chunk; return text; })();
  await subscribed;
  assert.equal(promptCount(), 1);
  release();
  assert.match(await output, /completed/);
  assert.equal(promptCount(), 1, 'recovery must not repeat the original input');
  assert.deepEqual(await client.ackTurn(turn.turnId), { ok: true });
});

for (const runtime of ['cursor', 'doubao'] as const) it(`preserves ${runtime} turn ownership when its initial recovery lookup times out`, async t => {
  const { client, turn, release, home, promptCount } = await runningTurn(t, runtime);
  const getTurn = client.getTurn.bind(client);
  let fail = true;
  t.mock.method(client, 'getTurn', async (id: string) => {
    if (fail) { fail = false; throw new AcpHostTransportError('fixture get timeout'); }
    return getTurn(id);
  });
  const provider = runtime === 'cursor' ? new CursorAcpProvider(undefined, { hostClient: client }) : new DoubaoAcpProvider(undefined, { hostClient: client });
  const params = { sessionId: 'recovery', prompt: 'original input', workingDirectory: home, reattachAcpTurnId: turn.turnId };
  let first = ''; for await (const chunk of provider.streamChat(params)) first += chunk;
  const events = first.trim().split('\n').map(line => JSON.parse(line.slice('data: '.length)));
  const result = JSON.parse(events.find(event => event.type === 'result').data);
  assert.equal(result.detached, true); assert.equal(result.hosted_turn_id, turn.turnId);
  assert(!events.some(event => event.type === 'error')); assert.equal(promptCount(), 1);
  release();
  let recovered = ''; for await (const chunk of provider.streamChat(params)) recovered += chunk;
  assert.match(recovered, /completed/); assert.equal(promptCount(), 1);
});

it('syncs live Cursor yolo policy: approves pending permissions without touching ask_question and auto-approves later permissions in host', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'clk-host-cursor-yolo-'));
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  let onNativeMessage: ((msg: Record<string, unknown>) => void) | undefined;
  const responded: Array<{ id: unknown; result: unknown }> = [];
  const server = await startAcpHostServer({ socketPath: acpHostEndpoint(home), codeHash: 'new-build', clientFactory: async () => ({
    connected: true,
    async request<T>(method: string): Promise<T> {
      if (method === 'session/new') return { sessionId: 'native' } as T;
      if (method === 'session/prompt') { await waiting; return { stopReason: 'end_turn' } as T; }
      return {} as T;
    },
    notify() {},
    respond(id: unknown, result: unknown) { responded.push({ id, result }); },
    reject() {},
    onMessage(cb: (msg: Record<string, unknown>) => void) { onNativeMessage = cb; return () => { onNativeMessage = undefined; }; },
    onDisconnect() { return () => {}; },
    close() {},
  }) });
  const client = await tryConnectExistingAcpHost(home);
  assert.ok(client);
  t.after(async () => { release(); detachSharedAcpHostClient(); await server.close(true); fs.rmSync(home, { recursive: true, force: true }); });

  const sessionKey = 'cursor:recovery';
  await client.ensureSession({ sessionKey, runtime: 'cursor', bridgeSessionId: 'recovery', executable: 'fixture', args: [], cwd: home,
    label: 'Cursor ACP', fingerprint: 'test', initializeParams: { protocolVersion: 1 } });
  const { turn } = await client.startTurn({ sessionKey, prompt: [{ type: 'text', text: 'run task' }],
    meta: { runtime: 'cursor', bridgeSessionId: 'recovery', cursorForce: false } });
  assert.ok(onNativeMessage);

  onNativeMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'session/request_permission',
    params: {
      sessionId: 'native',
      toolCall: { toolCallId: 't1', title: 'ps' },
      options: [{ optionId: 'allow-once', kind: 'allow_once' }, { optionId: 'allow-always', kind: 'allow_always' }],
    },
  });
  onNativeMessage({
    jsonrpc: '2.0',
    id: 2,
    method: 'cursor/ask_question',
    params: {
      sessionId: 'native',
      toolCallId: 'q1',
      title: 'Question',
      questions: [{ id: 'q', prompt: 'Pick', options: [{ id: 'a', label: 'A' }] }],
    },
  });
  await new Promise(resolve => setTimeout(resolve, 20));
  const beforeSync = await client.getTurn(turn.turnId);
  assert.equal(beforeSync?.status, 'waiting_permission');
  assert.equal(beforeSync?.pendingRequests.length, 2);

  assert.equal(await syncCursorAcpForce('recovery', false), 'offline');
  assert.equal(await syncCursorAcpForce('recovery', true), 'active');
  assert.deepEqual(responded.find(entry => entry.id === 1), { id: 1, result: { outcome: { outcome: 'selected', optionId: 'allow-always' } } });
  assert.equal(responded.some(entry => entry.id === 2), false, 'must not auto-answer cursor/ask_question');
  const afterSync = await client.getTurn(turn.turnId);
  assert.equal(afterSync?.meta.cursorForce, true);
  assert.equal(afterSync?.pendingRequests.length, 1);
  assert.equal(afterSync?.pendingRequests[0].requestId, 2);

  // Subsequent session/request_permission is auto-approved directly inside acp-host without queueing in pendingRequests.
  onNativeMessage({
    jsonrpc: '2.0',
    id: 3,
    method: 'session/request_permission',
    params: {
      sessionId: 'native',
      toolCall: { toolCallId: 't2', title: 'cat' },
      options: [{ optionId: 'allow-once', kind: 'allow_once' }, { optionId: 'allow-always', kind: 'allow_always' }],
    },
  });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(responded.find(entry => entry.id === 3), { id: 3, result: { outcome: { outcome: 'selected', optionId: 'allow-always' } } });
  assert.equal((await client.getTurn(turn.turnId))?.pendingRequests.length, 1);

  await client.respondTurnRequest({ turnId: turn.turnId, requestId: 2, result: { outcome: { outcome: 'cancelled' } } });
  release();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(await syncCursorAcpForce('recovery', true), 'idle');
});
