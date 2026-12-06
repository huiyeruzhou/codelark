import '../../setup/test-setup.js';
import assert from 'node:assert/strict';
import { it } from 'node:test';
import vm from 'node:vm';
import { parse } from 'acorn';
import { doubaoRouterReplacements, patchDoubaoAcpSteering } from '../../../runtime/doubao/acp-steering-patch.js';
import { doubaoCloudFollowReplacements } from '../../../runtime/doubao/acp-cloud-follow.js';

const routerFixture = () => [...doubaoRouterReplacements, ...doubaoCloudFollowReplacements].map(([before]) => before).join('\n') + '\ne.turn=void 0,e.prompt=void 0,e.cancel=void 0,a()';
const moaFixture = 'class Api { AGWUploadToolCallResultV1(e,t){let r=e||{},i="url",n=r;return this.request({url:i,method:"POST",data:n},t)}AGWUploadToolCallResult(e,t){return null}}';

it('validates every Doubao compatibility anchor and never patches changed bundles', () => {
  assert(patchDoubaoAcpSteering(routerFixture(), moaFixture));
  assert.equal(patchDoubaoAcpSteering(routerFixture().replace('codelark', 'changed'), moaFixture + moaFixture), undefined);
  assert.equal(patchDoubaoAcpSteering(routerFixture() + doubaoRouterReplacements[0]![0], moaFixture), undefined);
  assert.equal(patchDoubaoAcpSteering('unsupported', moaFixture), undefined);
});

it('injects current-turn user instructions at a real tool response without corrupting results or cross-sandbox routing', async () => {
  const patched = patchDoubaoAcpSteering(routerFixture(), moaFixture)!;
  parse(patched.moa, { ecmaVersion: 'latest', sourceType: 'script' });
  const listeners = new Map<string, (event: any) => void>();
  const acks: any[] = [];
  const context = vm.createContext({ globalThis: {}, Map, Error, Array, Promise });
  const global: any = context.globalThis;
  global.neotixChannel = { on(name: string, fn: (event: any) => void) { listeners.set(name, fn); },
    broadcast(name: string, type: string, data: unknown) { acks.push({ name, type, data }); return Promise.resolve(); } };
  vm.runInContext(patched.moa + '\nglobalThis.Api=Api;', context);
  const input = { sandbox: 'owner', sessionId: 'native', id: 'one', text: 'change final answer' };
  listeners.get('codelark-doubao-steer-v1')!({ type: 'enqueue', data: input });
  listeners.get('codelark-doubao-steer-v1')!({ type: 'enqueue', data: input });
  const api: any = new global.Api();
  const sent: any[] = [];
  api.request = async (request: any) => { sent.push(request); return { code: 0 }; };
  const tool = { id: 'tool', content: [{ type: 'text', text: 'real original result' }], isError: false, structured_result: { data: 'original' } };
  await api.AGWUploadToolCallResultV1({ sandbox_id: 'other', tool_result: tool });
  assert.equal(sent[0].data.tool_result, tool, 'never inject into another sandbox');
  await api.AGWUploadToolCallResultV1({ sandbox_id: 'owner', tool_result: tool });
  const result = sent[1].data.tool_result;
  assert.equal(result.id, 'tool'); assert.equal(result.isError, false);
  assert.equal(result.content[0].text, 'real original result');
  assert.match(result.content[1].text, /change final answer/);
  assert.equal(result.structured_result, undefined, 'structured tool output otherwise hides injected instructions');
  assert(tool.structured_result, 'never mutate original source result');
  assert.equal(acks.filter(ack => ack.type === 'delivered').length, 1);
  await api.AGWUploadToolCallResultV1({ sandbox_id: 'owner', tool_result: tool });
  assert.equal(sent[2].data.tool_result, tool, 'do not inject twice');
  listeners.get('codelark-doubao-steer-v1')!({ type: 'enqueue', data: { ...input, id: 'cancelled' } });
  listeners.get('codelark-doubao-steer-v1')!({ type: 'cancel', data: input });
  await api.AGWUploadToolCallResultV1({ sandbox_id: 'owner', tool_result: tool });
  assert.equal(sent[3].data.tool_result, tool);
  assert.equal(acks.filter(ack => ack.type === 'cancelled').length, 1);

  await listeners.get('codelark-doubao-steer-v1')!({ type: 'enqueue', data: { ...input, id: 'never-taken', text: 'run after turn end' } });
  await listeners.get('codelark-doubao-steer-v1')!({ type: 'drain_unsent', data: { sandbox: 'owner', sessionId: 'native' } });
  assert.equal(acks.filter(ack => ack.type === 'unsent' && ack.data.id === 'never-taken').length, 1);
  assert.equal(acks.filter(ack => ack.type === 'drain_unsent_done').length, 1);
  await api.AGWUploadToolCallResultV1({ sandbox_id: 'owner', tool_result: tool });
  assert.equal(sent[4].data.tool_result, tool, 'drained unsent steer must not inject into later tool results');

  await listeners.get('codelark-doubao-steer-v1')!({ type: 'enqueue', data: { ...input, id: 'taken-but-failed', text: 'ambiguous upload' } });
  api.request = async (request: any) => { sent.push(request); return { code: 500, error: 'upstream error' }; };
  await api.AGWUploadToolCallResultV1({ sandbox_id: 'owner', tool_result: tool });
  await listeners.get('codelark-doubao-steer-v1')!({ type: 'drain_unsent', data: { sandbox: 'owner', sessionId: 'native' } });
  assert.equal(acks.filter(ack => ack.type === 'unsent' && ack.data.id === 'taken-but-failed').length, 0, 'taken-but-unacked steer must never become unsent');
  assert.equal(acks.filter(ack => ack.type === 'drain_unsent_done').length, 2);
});
