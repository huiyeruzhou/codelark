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
    local.unfinished.set('original-turn', { isReceiving: (reply: any) => reply?.replyTo === 'original-question', organizers: new Set(), stopCloud: async () => {}, releaseLocalTools: async () => {} });
    let settled = false;
    const done = turn.run(new AbortController().signal, async () => ({ turnId: 'original-turn' })).then((result: any) => { settled = true; return result; });
    const emit = (event: any) => { for (const fn of listeners) fn({ sessionId: 'local', ...event }); };
    return { output, emit, done, turn, settled: () => settled };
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
  fixed.emit({ type: 'message.upsert', message: { id: 'cloud-tool', type: 'tool', title: 'remote tool', turnId: 'remote-turn' } });
  assert(fixed.output.some(item => item.toolCallId === 'cloud-tool'));
  fixed.emit({ type: 'codelark.cloud_reply', finished: true, status: 'completed', reply: { replyTo: 'unrelated-old-question' } });
  assert(!fixed.settled(), 'old historical reply is not the original running reply');
  fixed.emit({ type: 'codelark.cloud_reply', finished: true, status: 'completed', reply: { replyTo: 'original-question' } });
  assert.equal((await fixed.done).stopReason, 'end_turn');
  assert(fixed.output.some(item => item.sessionUpdate === 'codelark_cloud_wait'));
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
