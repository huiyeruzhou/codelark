import '../../../setup/test-setup.js';
import assert from 'node:assert/strict';
import { it } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { cursorAcpSteeringOptions, cursorAcpSteeringReplacements, patchCursorAcpSteering } from '../../../../runtime/cursor/acp-steering-patch.js';

function sourceFixture() {
  const prompt = 'async handlePrompt(e){this.pendingPromptCancel?.();';
  return `${cursorAcpSteeringReplacements.filter(([before]) => before !== prompt).map(([before]) => `/*${before}*/`).join('\n')}
class NativeSession { ${prompt} return e; } }`;
}

it('uses one native action manager, deduplicates delivery and reports an unconfirmed input before closing', async () => {
  class Proto { constructor(value: object) { Object.assign(this, value); } }
  const NativeSession = new Function('u', 'R', `${patchCursorAcpSteering(sourceFixture())}; return NativeSession;`)(
    { UserMessage: Proto, ConversationAction: Proto, hGJ: Proto, oW$: Proto }, { cT: () => 'agent' },
  );
  const session = new NativeSession();
  const actions: any[] = [], updates: any[] = [];
  session.agentStore = { getMetadata: () => 'default' };
  session.sendSessionUpdate = async (update: object) => { updates.push(update); };
  session.pendingPromptCancel = () => { assert.fail('steer must not cancel the native prompt'); };
  session.clSteer = { runId: 'active-run', manager: { acceptsActions: true, submitConversationAction: async (action: object) => { actions.push(action); } } };
  assert.equal((await session.codelarkSteer({ id: 'input-1', text: 'retain the running tool' })).status, 'submitted');
  await session.codelarkSteer({ id: 'input-1', text: 'retain the running tool' });
  assert.equal(actions.length, 1);
  assert.equal(actions[0].action.case, 'injectContextAction');
  assert.equal(actions[0].action.value.expectedRunId, 'active-run');
  assert.equal(actions[0].action.value.payload.value.userMessage.text, 'retain the running tool');
  await assert.rejects(session.codelarkSteer({ id: 'input-1', text: 'different' }), /another message/);
  const update = (state: string) => ({ message: { case: 'contextInjectionState', value: { injectionId: 'input-1', state: { state: { case: state } } } } });
  await session.codelarkSteerUpdate(update('queued'));
  await session.codelarkSteerUpdate(update('delivered'));
  await session.codelarkSteerUpdate(update('delivered'));
  assert.equal((await session.codelarkSteer({ id: 'input-1', text: 'retain the running tool' })).status, 'delivered');
  await session.codelarkSteer({ id: 'input-2', text: 'not yet delivered' });
  await session.codelarkFinishSteers();
  assert.deepEqual(updates.map(u => [u.id, u.state]), [['input-1', 'queued'], ['input-1', 'delivered'], ['input-2', 'unconfirmed']]);
  assert.equal((await session.codelarkSteer({ id: 'input-3', text: 'after completion' })).status, 'unavailable');
});

it('patches only a verified child bundle and removes the preload from tool environments', t => {
  assert.equal(patchCursorAcpSteering('new unsupported Cursor version'), undefined);
  assert.equal(patchCursorAcpSteering(sourceFixture() + sourceFixture()), undefined);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-steer-patch-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const executable = path.join(dir, 'agent'); fs.writeFileSync(executable, 'fixture');
  const bundle = path.join(dir, '178.index.js');
  const original = `${sourceFixture()}\nmodule.exports = typeof NativeSession.prototype.codelarkSteer;`;
  fs.writeFileSync(bundle, original);
  const options = cursorAcpSteeringOptions({ executable, args: [], cwd: dir, env: { ...process.env, NODE_OPTIONS: '' } });
  const result = execFileSync(process.execPath, ['-e', `console.log(JSON.stringify({kind:require(${JSON.stringify(bundle)}),options:process.env.NODE_OPTIONS||''}))`], { env: options.env, encoding: 'utf8' });
  assert.deepEqual(JSON.parse(result), { kind: 'function', options: '' });
  assert.equal(fs.readFileSync(bundle, 'utf8'), original, 'the installed CLI is never rewritten');
  fs.writeFileSync(bundle, '// CLI updated after the compatibility check');
  assert.throws(() => execFileSync(process.execPath, ['-e', `require(${JSON.stringify(bundle)})`], { env: options.env, stdio: 'pipe' }), /changed after steer compatibility check/);
});

it('reopens the action manager and refreshes runId across background followup runs', async () => {
  class Proto { constructor(value: object) { Object.assign(this, value); } }
  const anchorHeader = cursorAcpSteeringReplacements
    .filter(([before]) => ![
      'async handlePrompt(e){this.pendingPromptCancel?.();',
      'this.pendingPromptCancel===l&&(this.pendingPromptCancel=null)',
      'const I=await this.mcpLease.getTools(t);O=e=>',
      'this.agentStore,I,v),await O(f)',
    ].includes(before))
    .map(([before]) => `/*${before}*/`)
    .join('\n');
  const fixture = `
${anchorHeader}
class FollowupSession {
  async handlePrompt(e){this.pendingPromptCancel?.();
    const l = () => {};
    this.pendingPromptCancel = l;
    const c = e.manager;
    const f = e.initialAction;
    const v = {};
    const t = {}, g = {}, x = {};
    let O;
    const I=await this.mcpLease.getTools(t);O=e=>this.sharedServices.agentClient.run(t,this.agentStore.getConversationStateStructure(),e,g.modelDetails,x,this.resources,this.agentStore.getBlobStore(),c,this.agentStore,I,v),await O(f);
    await e.runAfterFirst(O);
    this.pendingPromptCancel===l&&(this.pendingPromptCancel=null);
  }
}`;
  const patched = patchCursorAcpSteering(fixture);
  assert.ok(patched, 'expected anchor fixture to patch');
  const FollowupSession = new Function('u', 'R', `${patched}; return FollowupSession;`)(
    { UserMessage: Proto, ConversationAction: Proto, hGJ: Proto, oW$: Proto }, { cT: () => 'agent' },
  );
  const actions: any[] = [];
  let reopenCount = 0;
  let closeCount = 0;
  const manager = {
    acceptsActions: true,
    abortRequested: false,
    reopen() { reopenCount += 1; this.acceptsActions = true; },
    close() { closeCount += 1; this.acceptsActions = false; },
    async submitConversationAction(action: object) { actions.push(action); },
  };
  let runIndex = 0;
  let idleSteerStatus: string | undefined;
  let followupSteerStatus: string | undefined;
  const session = new FollowupSession();
  session.mcpLease = { getTools: async () => ({}) };
  session.agentStore = { getMetadata: () => 'default', getConversationStateStructure: () => ({}), getBlobStore: () => ({}) };
  session.sendSessionUpdate = async () => {};
  session.sharedServices = {
    agentClient: {
      run: async () => {
        runIndex += 1;
        if (runIndex === 1) {
          assert.equal((await session.codelarkSteer({ id: 's1', text: 'first run' })).status, 'submitted');
          manager.close();
          return;
        }
        assert.equal(manager.acceptsActions, true);
        followupSteerStatus = (await session.codelarkSteer({ id: 's3', text: 'followup run' })).status;
        manager.close();
      },
    },
  };
  await session.handlePrompt({
    manager,
    initialAction: { kind: 'initial' },
    runAfterFirst: async (runFollowup: (action: object) => Promise<void>) => {
      idleSteerStatus = (await session.codelarkSteer({ id: 's2', text: 'between runs' })).status;
      await runFollowup({ kind: 'followup' });
    },
  });
  assert.equal(idleSteerStatus, 'unavailable');
  assert.equal(followupSteerStatus, 'submitted');
  assert.equal(reopenCount, 2);
  assert.ok(closeCount >= 2);
  assert.equal(actions.length, 2);
  assert.notEqual(actions[0].action.value.expectedRunId, actions[1].action.value.expectedRunId);
});

it('discovers renamed ACP chunks and shifted minified identifiers (2026.12.10+ layout)', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-steer-202612-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const executable = path.join(dir, 'agent');
  fs.writeFileSync(executable, 'fixture');
  const bundle = path.join(dir, '6136.index.js');
  const chunkSource = `
const h=s("../proto/dist/generated/agent/v1/agent_pb.js");
const O=s("./src/utils/interaction-utils.ts");
const u={}; const R={};
class ModernSession {
  initialize() {
    const a = { loadSession: true };
    const s = [];
    return{protocolVersion:o.WP,agentCapabilities:a,authMethods:s};
  }
  async extMethod(e,t){if(e===S.Hn)return{};return null;}
  claimTaskToolCall() {}
  noteWatchedShell() {}
  async handlePrompt(e){this.pendingPromptCancel?.();
    const l = () => {};
    this.pendingPromptCancel = l;
    const c = e.manager;
    const v = { initial: true };
    const C = { conversationId: 'conv-1' };
    const t = {}, m = {}, s = 'turn-1';
    const A={sendUpdate:async(e,t)=>{this.claimTaskToolCall(t,s),this.noteWatchedShell(t);}};
    let _;
    const I=await this.mcpLease.getTools(t);_=e=>this.sharedServices.agentClient.run(t,this.agentStore.getConversationStateStructure(),e,m.modelDetails,A,this.resources,this.agentStore.getBlobStore(),c,this.agentStore,I,C),await _(v);
    this.pendingPromptCancel===l&&(this.pendingPromptCancel=null);
  }
}
module.exports = ModernSession;
`;
  fs.writeFileSync(bundle, chunkSource);
  const options = cursorAcpSteeringOptions({ executable, args: [], cwd: dir, env: { ...process.env, NODE_OPTIONS: '' } });
  assert.match(options.env?.NODE_OPTIONS || '', /steer-.*\.cjs/);

  const script = `
    class Proto { constructor(v) { Object.assign(this, v); } }
    const s = (id) => {
      if (id.includes('agent_pb')) return { UserMessage: Proto, ConversationAction: Proto, hGJ: Proto, oW$: Proto };
      if (id.includes('interaction-utils')) return { cT: () => 'agent' };
      return {};
    };
    const o = { WP: 1 };
    const S = { Hn: '_cursor/models' };
    const ModernSession = require(${JSON.stringify(bundle)});
    (async () => {
      const session = new ModernSession();
      const caps = session.initialize();
      const actions = [];
      let capturedRunOpts;
      const manager = { acceptsActions: true, abortRequested: false, reopen() {}, close() {}, async submitConversationAction(a) { actions.push(a); } };
      session.sessions = new Map([['native-1', { session }]]);
      session.agentStore = { getMetadata: () => 'default', getConversationStateStructure: () => ({}), getBlobStore: () => ({}) };
      session.mcpLease = { getTools: async () => ({}) };
      session.sendSessionUpdate = async () => {};
      session.sharedServices = {
        agentClient: {
          run: async (_t, _st, _act, _md, _ih, _res, _bs, _mgr, _as, _tools, runOpts) => {
            capturedRunOpts = { ...runOpts };
            await session.extMethod('_codelark/steer', { sessionId: 'native-1', id: 's-modern', text: 'steer modern' });
          },
        },
      };
      await session.handlePrompt({ manager });
      console.log(JSON.stringify({
        codelarkSteer: caps.agentCapabilities._meta?.codelarkSteer,
        hasGenUuid: typeof capturedRunOpts?.generationUUID === 'string' && capturedRunOpts.generationUUID.length > 0,
        steerText: actions[0]?.action?.value?.payload?.value?.userMessage?.text,
        steerMode: actions[0]?.action?.value?.payload?.value?.userMessage?.mode,
      }));
    })();
  `;
  const out = execFileSync(process.execPath, ['-e', script], { env: options.env, encoding: 'utf8' });
  assert.deepEqual(JSON.parse(out), {
    codelarkSteer: true,
    hasGenUuid: true,
    steerText: 'steer modern',
    steerMode: 'agent',
  });
});
