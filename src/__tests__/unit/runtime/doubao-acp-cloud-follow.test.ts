import '../../setup/test-setup.js';
import assert from 'node:assert/strict';
import { it } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { parse } from 'acorn';
import { doubaoCloudFollowReplacements, doubaoCloudMessageIdentity } from '../../../runtime/doubao/acp-cloud-follow.js';
import { patchDoubaoAcpSteering } from '../../../runtime/doubao/acp-steering-patch.js';

const root = path.join(process.env.CODELARK_TEST_ORIGINAL_HOME || process.env.HOME!, '.local/share/doubao_cli/app/current/resources/js_app');
const nativeRouter = path.join(root, 'entry-cli-router/main.js');

function patch(text: string): string {
  for (const [before, after] of doubaoCloudFollowReplacements) text = text.replace(before, after);
  return text;
}

it('uses the installed Native code to reproduce opened timeout, late cloud tools and same-conversation remote turns', { skip: !fs.existsSync(nativeRouter) }, async () => {
  const router = fs.readFileSync(nativeRouter, 'utf8');
  const start = router.indexOf('class Q{notify(e)');
  const end = router.indexOf('let D={default:', start);
  const original = router.slice(start, end);
  const make = (source: string) => {
    const output: any[] = [], listeners = new Set<(e: any) => void>();
    const local = { unfinished: new Map(), clAcpSeen: new Map(), sync: { refresh: async () => {} } };
    const api = { subscribe(fn: (e: any) => void) { listeners.add(fn); return () => listeners.delete(fn); }, requireSession() { return local; }, async interrupt() {} };
    // Keep the real Native event handler and lifecycle; use a minimal transcript
    // adapter so no network, credentials, CLI process or business tool is run.
    const context = vm.createContext({ Map, Set, AbortController, Promise, Error,
      b: (obj: any, key: string, value: any) => { obj[key] = value; }, B: (error: any) => error,
      h: { nl: (p: Promise<any>) => p, e3: 1, V3: (phase: string) => Error(phase) },
      _: class { snapshot(msg: any) { return { sessionUpdate: msg.type === 'tool' ? 'tool_call' : 'agent_message_chunk', toolCallId: msg.id, content: { type: 'text', text: msg.text || msg.title } }; } delta(id: string, text: string) { return { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }; } finish() { return []; } },
      E: () => {}, w: async () => {},
    });
    // Execute Q in its own actual module scope, with no router-closure helpers.
    // The old test injected those globals and masked live message ReferenceErrors.
    vm.runInContext(source + '\nglobalThis.NativeTurn=Q;', context);
    const client = { async notify(_method: string, params: any) { output.push(params.update); } };
    const turn = new (context as any).NativeTurn(api, 'local', 'public', client, {}, undefined, undefined, undefined);
    const recoveryParams = { sessionId: 'original-turn', messages: [{ local_message_id: 'original-question', create_time: 1000 }], resume: undefined as any };
    const recoveries: any[] = [];
    local.unfinished.set('original-turn', { turnId: 'original-turn', task: { params: recoveryParams },
      deps: { im: { async getMessageService() { return { followMain(params: any) { recoveries.push(params); return {}; } }; } } },
      async run(work: () => Promise<any>) { await work(); },
      isReceiving: (reply: any) => reply?.replyTo === 'original-question', organizers: new Set(), stopCloud: async () => {}, releaseLocalTools: async () => {} });
    let settled = false;
    const done = turn.run(new AbortController().signal, async () => ({ turnId: 'original-turn' })).then((result: any) => { settled = true; return result; });
    void done.catch(() => {});
    const emit = (event: any) => { for (const fn of listeners) fn({ sessionId: 'local', ...event }); };
    return { output, emit, done, turn, recoveries, recoveryParams, settled: () => settled };
  };
  const old = make(original);
  await new Promise(resolve => setImmediate(resolve));
  old.emit({ type: 'turn.completed', turnId: 'original-turn', outcome: 'failed', error: Error('Local wait timed out (opened). Remote task completion is not confirmed.') });
  await assert.rejects(old.done, /Local wait timed out/);
  old.emit({ type: 'message.upsert', message: { id: 'cloud-tool', type: 'tool', title: 'remote tool', turnId: 'remote-turn' } });
  assert.equal(old.output.length, 0, 'old ACP stopped observing although the cloud continued');

  const fixed = make(patch(original));
  await new Promise(resolve => setImmediate(resolve));
  fixed.emit({ type: 'turn.completed', turnId: 'original-turn', outcome: 'failed', error: Error('Local wait timed out (opened). Remote task completion is not confirmed.') });
  await new Promise(resolve => setImmediate(resolve));
  assert(!fixed.settled(), 'local timeout must not end the live cloud observer');
  assert.equal(fixed.recoveries.length, 1);
  assert.equal(fixed.recoveries[0].sessionId, fixed.recoveryParams.sessionId);
  assert.equal(fixed.recoveries[0].messages, fixed.recoveryParams.messages, 'reuse original message identity, never submit a new prompt');
  assert.equal(fixed.recoveries[0].resume.stage, 'sync');
  fixed.emit({ type: 'message.upsert', message: { id: 'cloud-tool', type: 'tool', title: 'remote tool', turnId: 'remote-turn' } });
  assert(fixed.output.some(item => item.toolCallId === 'cloud-tool'));
  fixed.emit({ type: 'codelark.cloud_reply', finished: true, status: 'completed', reply: { replyTo: 'unrelated-old-question' } });
  assert(!fixed.settled(), 'old historical reply is not the original running reply');
  fixed.emit({ type: 'codelark.cloud_reply', finished: true, status: 'completed', reply: { replyTo: 'original-question' } });
  assert.equal((await fixed.done).stopReason, 'end_turn');
  assert(fixed.output.some(item => item.sessionUpdate === 'codelark_cloud_wait'));
  const exhausted = make(patch(original));
  await new Promise(resolve => setImmediate(resolve));
  for (let attempt = 0; attempt < 3; attempt++) {
    exhausted.emit({ type: 'turn.completed', turnId: 'original-turn', outcome: 'failed', error: Error('Local wait timed out (opened).') });
    await new Promise(resolve => setImmediate(resolve));
  }
  await assert.rejects(exhausted.done, /Local wait timed out/);
  assert.equal(exhausted.recoveries.length, 2, 'same-message recovery is bounded instead of infinite heartbeat-only execution');
  const stopped = make(patch(original));
  await new Promise(resolve => setImmediate(resolve));
  stopped.emit({ type: 'turn.completed', turnId: 'original-turn', outcome: 'failed', error: Error('Local wait timed out (opened).') });
  await stopped.turn.cancel();
  assert.equal((await stopped.done).stopReason, 'cancelled');
});

it('does not flood old history; idle remote push produces one tool update and one terminal', () => {
  const [anchor, replacement] = doubaoCloudFollowReplacements.find(([anchor])=>anchor.startsWith('if(!("sessionId"in t)'))!;
  const body = replacement.slice(0, replacement.lastIndexOf('if("message.upsert"'));
  const output: any[] = [];
  const context = vm.createContext({ clSave:async()=>{}, S: (_client: any, _id: string, update: any) => output.push(update) });
  vm.runInContext(`var clSignature,clUnchanged,clTerminalReplay;${doubaoCloudMessageIdentity.slice(0, -1)};`, context);
  const handle = vm.runInContext(`(e,t)=>{${body}}`, context);
  const record = { info: { sessionId: 'local' }, record: { id: 'public' }, clCloudClient: {}, clCloudReady: false,
    clCloudSeen: new Map<string, string>(), bound:Promise.resolve(), clCloudActive: false, turn: undefined,
    clCloudTranscript: { snapshot: (msg: any) => ({ sessionUpdate: 'tool_call', toolCallId: msg.id }), delta: () => undefined } };
  const old = { id: 'old', type: 'tool', title: 'old tool', imMessageId: 'old-reply' };
  handle(record, { sessionId: 'local', type: 'message.upsert', message: old });
  assert.equal(output.length, 0, 'load replay is not a remote turn');
  record.clCloudSeen.set(old.id, JSON.stringify(old)); record.clCloudReady = true;
  handle(record, { sessionId: 'local', type: 'message.upsert', message: old });
  assert.equal(output.length, 0, 'unchanged historical message is not repeated');
  const fresh = { id: 'fresh', type: 'tool', title: 'new cloud tool', imMessageId: 'new-reply' };
  handle(record, { sessionId: 'local', type: 'message.upsert', message: fresh });
  handle(record, { sessionId: 'local', type: 'message.upsert', message: fresh });
  handle(record, { sessionId: 'local', type: 'codelark.cloud_reply', finished: true, status: 'completed', reply: { messageId: 'old-reply' } });
  assert.equal(output.length, 2, 'old reply completion cannot close the remote new turn');
  handle(record, { sessionId: 'local', type: 'codelark.cloud_reply', finished: true, status: 'completed', reply: { messageId: 'new-reply' } });
  assert.deepEqual(output.map(x => x.sessionUpdate), ['codelark_remote_start', 'tool_call', 'codelark_remote_end']);
  assert(anchor.includes('sessionId'));
});

it('does not turn terminal history enrichment or reordered keys into another remote turn', () => {
  const [, replacement] = doubaoCloudFollowReplacements.find(([anchor]) => anchor.startsWith('if(!("sessionId"in t)'))!;
  const body = replacement.slice(0, replacement.lastIndexOf('if("message.upsert"'));
  const output: any[] = [];
  const context = vm.createContext({ clSave: async () => {}, S: (_client: any, _id: string, update: any) => output.push(update) });
  vm.runInContext(`var clSignature,clUnchanged,clTerminalReplay;${doubaoCloudMessageIdentity.slice(0, -1)};`, context);
  const handle = vm.runInContext(`(e,t)=>{${body}}`, context);
  const old = { id: 'already-delivered', type: 'tool', status: 'completed', title: 'Read file', imMessageId: 'old-reply', sessionId: 'local', turnId: 'old-turn', createdAt: 1000 };
  const seen = new Map([[old.id, JSON.stringify(old)]]); // Legacy checkpoint format.
  const e = { info: { sessionId: 'local' }, record: { id: 'public' }, clCloudReady: true, clCloudClient: {}, clCloudSeen: seen,
    clCloudTranscript: { snapshot: (msg: any) => ({ sessionUpdate: 'tool_call_update', toolCallId: msg.id }) }, bound: Promise.resolve() };
  handle(e, { sessionId: 'local', type: 'message.upsert', message: { ...old, sessionId: 'restored-local', turnId: 'restored-turn', createdAt: undefined, operationName: 'read', detail: { output: 'late historical enrichment' } } });
  assert.equal(output.length, 0, 'already delivered terminal tool never starts another passive turn');
  assert.equal(vm.runInContext('clSignature({id:"x",detail:{b:2,a:1}})===clSignature({detail:{a:1,b:2},id:"x"})', context), true);
  const pending = { id: 'pending', type: 'tool', status: 'streaming', imMessageId: 'new-reply' };
  seen.set(pending.id, JSON.stringify(pending));
  handle(e, { sessionId: 'local', type: 'message.upsert', message: { ...pending, status: 'completed' } });
  assert.equal(output.length, 2, 'a real unfinished-to-terminal update is still forwarded');
});

it('reproduces the installed cloud sync Promise bug and consumes incremental changes after awaiting the service', { skip: !fs.existsSync(nativeRouter) }, async () => {
  const source = fs.readFileSync(nativeRouter, 'utf8');
  const start = source.indexOf('class eQ{notify(e)');
  const end = source.indexOf('var eD=i(2152)', start);
  const make = (text: string) => {
    const context = vm.createContext({ Map, Set, clearTimeout, setTimeout,
      eB: (obj: any, key: string, value: any) => { obj[key] = value; },
      ed: { x9: (page: any) => page.messages }, D: { CF: (message: any) => ({ index: message.index }) },
    });
    vm.runInContext(text + '\nglobalThis.CloudSync=eQ;', context);
    return new (context as any).CloudSync({ im: { async getMessageService() { return { async fetchAndUpdateMessageList() { return { messages: [{ message_id: 'new', index: 1 }], has_more: false }; } }; } } }, { conversationId: 'cloud', lastIndex: 0 });
  };
  await assert.rejects(make(source.slice(start, end)).fetchChanges(), /fetchAndUpdateMessageList/);
  assert.equal((await make(patch(source.slice(start, end))).fetchChanges())[0].message_id, 'new');
});

it('parses the fully patched Native bundle with exact production anchors', { skip: !fs.existsSync(nativeRouter) }, () => {
  const result = patchDoubaoAcpSteering(fs.readFileSync(nativeRouter, 'utf8'), fs.readFileSync(path.join(root, 'entry-moa/main.js'), 'utf8'));
  assert(result, 'all production anchors must match exactly');
  parse(result.router, { ecmaVersion: 'latest', sourceType: 'script' });
  parse(result.moa, { ecmaVersion: 'latest', sourceType: 'script' });
});

it('stores compact v2 message fingerprints instead of raw diffs and stays compatible with legacy JSON checkpoints', () => {
  const context = vm.createContext({ Math, JSON, Object, Array });
  vm.runInContext(`var clSignature,clUnchanged,clTerminalReplay;${doubaoCloudMessageIdentity.slice(0, -1)};`, context);
  const bigMsg = { id: 'tool-big', type: 'tool', status: 'completed', detail: { diff: '+'.repeat(12_000) } };
  const sig: string = vm.runInContext('clSignature', context)(bigMsg);
  assert.match(sig, /^v2:completed:[0-9a-f]{32}$/);
  assert(sig.length < 64, `compact signature must stay tiny, got ${sig.length} bytes`);
  const seen = new Map<string, string>([[bigMsg.id, sig]]);
  assert.equal(vm.runInContext('clUnchanged', context)(seen, { ...bigMsg, sessionId: 'other', turnId: 'other', createdAt: 999 }), true);
  assert.equal(vm.runInContext('clTerminalReplay', context)(seen, { id: bigMsg.id, status: 'completed', detail: { diff: 'enriched' } }), true);
  // Legacy raw-JSON checkpoint remains readable and matches both unchanged and terminal replay checks.
  const legacySeen = new Map<string, string>([[bigMsg.id, JSON.stringify(bigMsg)]]);
  assert.equal(vm.runInContext('clUnchanged', context)(legacySeen, bigMsg), true);
  assert.equal(vm.runInContext('clTerminalReplay', context)(legacySeen, { id: bigMsg.id, status: 'completed', detail: { extra: 1 } }), true);
});

it('checks cloud idleness and clears stop_unconfirmed failure records only when safe', { skip: !fs.existsSync(nativeRouter) }, async () => {
  const source = fs.readFileSync(nativeRouter, 'utf8');
  // 1. Verify class f.clearFailure clears both session and conversation lock keys.
  const fStart = source.indexOf('class f{async failure(e)');
  const fEnd = source.indexOf('async mutationHistory(', fStart);
  const patchedF = patch(source.slice(fStart, fEnd) + '}');
  const kv = new Map<string, string>();
  const fCtx = vm.createContext({ Promise });
  vm.runInContext(patchedF + '\nglobalThis.Store=f;', fCtx);
  const store = new (fCtx as any).Store();
  store.db = {
    async get({ key }: { key: string }) { return kv.has(key) ? kv.get(key) : null; },
    async set({ key, value }: { key: string; value: string }) { kv.set(key, value); },
  };
  const rec = { id: 'native-1', conversationId: 'conv-1' };
  await store.fail(rec, 'chat_stop');
  assert.equal(await store.failure(rec), 'chat_stop');
  await store.clearFailure(rec);
  assert.equal(Boolean(await store.failure(rec)), false);

  // 2. Verify class eQ.isCloudIdle returns true only when local and cloud are both idle.
  const eQStart = source.indexOf('class eQ{notify(e)');
  const eQEnd = source.indexOf('var eD=i(2152)', eQStart);
  let cloudActive: any = null;
  const eQCtx = vm.createContext({
    Map, Set, clearTimeout, setTimeout, Promise,
    eB: (obj: any, key: string, value: any) => { obj[key] = value; },
    ed: { x9: (page: any) => page.messages, xs: async () => cloudActive },
    D: { CF: (message: any) => ({ index: message.index }) },
  });
  vm.runInContext(patch(source.slice(eQStart, eQEnd)) + '\nglobalThis.CloudSync=eQ;', eQCtx);
  let pageMessages: any[] = [];
  const deps = { im: { async getMessageService() { return { async fetchAndUpdateMessageList() { return { messages: pageMessages, has_more: false }; } }; } } };
  const session: any = { conversationId: 'conv-1', lastIndex: 0, turn: undefined, unfinished: new Map(), agents: new Map() };
  const sync = new (eQCtx as any).CloudSync(deps, session);
  sync.refresh = async () => {};
  assert.equal(await sync.isCloudIdle(), true, 'idle local + idle cloud -> safe to unlock');
  cloudActive = { uniqueKey: 'k1', question: { message_id: 'm1' } };
  assert.equal(await sync.isCloudIdle(), false, 'active cloud reply -> must stay locked');
  cloudActive = null;
  session.agents.set('org-1', { displayType: 'organizer', status: 'processing', threadId: 't1' });
  assert.equal(await sync.isCloudIdle(), false, 'processing organizer -> must stay locked');
  session.agents.clear();
  session.unfinished.set('turn-1', {});
  assert.equal(await sync.isCloudIdle(), false, 'unfinished local turn -> must stay locked');

  // 3. Verify receivingLocally unblocks clCloudWaiting turns so 2s sync polls still forward updates,
  // and resolveResume upgrades sync fallback to async when fetchChanges reports an active async job.
  const normalTurn = { isReceiving: () => true };
  session.unfinished.set('turn-1', normalTurn);
  assert.equal(sync.receivingLocally({ messageId: 'm1' }), true);
  session.unfinished.set('turn-1', { clCloudWaiting: true, isReceiving: () => true });
  assert.equal(sync.receivingLocally({ messageId: 'm1' }), false);

  pageMessages = [{ message_id: 'm1', index: 1 }];
  assert.equal((await sync.resolveResume(undefined)).stage, 'sync');
  cloudActive = { stage: 'async', job: { job_id: 'job-42', append_scene: 'agent_main' }, question: { message_id: 'm1' } };
  assert.deepEqual(JSON.parse(JSON.stringify(await sync.resolveResume(undefined))), {
    stage: 'async',
    asyncTask: { task_id: 'job-42', append_scene: 'agent_main', seq_start: 0, ext: {} },
  });
});

it('resets cloud recovery attempt budget when real cloud progress arrives between timeouts', { skip: !fs.existsSync(nativeRouter) }, async () => {
  const router = fs.readFileSync(nativeRouter, 'utf8');
  const start = router.indexOf('class Q{notify(e)');
  const end = router.indexOf('let D={default:', start);
  const patched = patch(router.slice(start, end));
  const listeners = new Set<(e: any) => void>();
  const output: any[] = [];
  const local: any = { unfinished: new Map(), clAcpSeen: new Map(), sync: { refresh: async () => {} } };
  const api = { subscribe(fn: (e: any) => void) { listeners.add(fn); return () => listeners.delete(fn); }, requireSession() { return local; }, async interrupt() {} };
  const context = vm.createContext({
    Map, Set, AbortController, Promise, Error,
    b: (obj: any, key: string, value: any) => { obj[key] = value; },
    B: (error: any) => error,
    h: { nl: (p: Promise<any>) => p, e3: 1, V3: (phase: string) => Error(phase) },
    _: class { snapshot(msg: any) { return { sessionUpdate: 'tool_call', toolCallId: msg.id }; } delta() { return undefined; } finish() { return []; } },
    E: () => {}, w: async () => {},
  });
  vm.runInContext(patched + '\nglobalThis.NativeTurn=Q;', context);
  const client = { async notify(_method: string, params: any) { output.push(params.update); } };
  const turn = new (context as any).NativeTurn(api, 'local', 'public', client, {}, undefined, undefined, undefined);
  const recoveryParams = { sessionId: 'original-turn', messages: [{ local_message_id: 'original-question', create_time: 1000 }], resume: undefined as any };
  const recoveries: any[] = [];
  local.unfinished.set('original-turn', {
    turnId: 'original-turn',
    task: { params: recoveryParams, abortLocally: () => {} },
    deps: { im: { async getMessageService() { return { followMain(params: any) { recoveries.push(params); return {}; } }; } } },
    async run(work: () => Promise<any>) { await work(); },
    isReceiving: (reply: any) => reply?.replyTo === 'original-question',
    organizers: new Set(),
    stopCloud: async () => {},
    releaseLocalTools: async () => {},
  });
  const done = turn.run(new AbortController().signal, async () => ({ turnId: 'original-turn' }));
  await new Promise(resolve => setImmediate(resolve));
  const emit = (event: any) => { for (const fn of listeners) fn({ sessionId: 'local', ...event }); };
  for (let i = 0; i < 3; i++) {
    emit({ type: 'turn.completed', turnId: 'original-turn', outcome: 'failed', error: Error('Local wait timed out (opened).') });
    await new Promise(resolve => setImmediate(resolve));
    emit({ type: 'message.upsert', message: { id: `cloud-tool-${i}`, type: 'tool', title: `step-${i}`, turnId: 'remote-turn' } });
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(recoveries.length, 3, 'real cloud progress between timeouts must allow continued recovery');
  emit({ type: 'codelark.cloud_reply', finished: true, status: 'completed', reply: { replyTo: 'original-question' } });
  assert.equal((await done).stopReason, 'end_turn');
  assert.equal(local.unfinished.has('original-turn'), false, 'cloud_reply completion must release unfinished turn');
});
