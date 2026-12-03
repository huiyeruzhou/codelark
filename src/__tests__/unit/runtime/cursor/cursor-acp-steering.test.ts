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
