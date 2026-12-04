import '../../setup/test-setup.js';
import assert from 'node:assert/strict';
import { it } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startAcpHostServer } from '../../../runtime/acp/host-server.js';
import { acpHostEndpoint } from '../../../runtime/acp/host-protocol.js';
import { connectAcpHostAt } from '../../../runtime/acp/host-client.js';
import { DoubaoAcpProvider } from '../../../runtime/doubao/acp-provider.js';
import type { AcpMessage } from '../../../runtime/acp/client.js';

it('journals idle remote cloud tools and reattaches them without another prompt or duplicated history', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'clk-cloud-host-'));
  const listeners = new Set<(m: AcpMessage) => void>();
  let prompts = 0;
  const server = await startAcpHostServer({ socketPath: acpHostEndpoint(home), clientFactory: async () => ({
    connected: true,
    async request<T>(method: string): Promise<T> {
      if (method === 'initialize') return { agentCapabilities: { loadSession: true } } as T;
      if (method === 'session/new') return { sessionId: 'cloud-conversation' } as T;
      if (method === 'session/prompt') { prompts++; return { stopReason: 'end_turn' } as T; }
      return {} as T;
    }, notify() {}, respond() {}, reject() {}, close() {},
    onMessage(fn) { listeners.add(fn); return () => listeners.delete(fn); }, onDisconnect() { return () => {}; },
  }) });
  const host = await connectAcpHostAt(acpHostEndpoint(home));
  t.after(async () => { host.detach(); await server.close(true); fs.rmSync(home, { recursive: true, force: true }); });
  await host.ensureSession({ sessionKey: 'doubao:remote', runtime: 'doubao', bridgeSessionId: 'remote', executable: 'fixture', args: [], cwd: home,
    label: 'Cloud', fingerprint: 'cloud', initializeParams: { protocolVersion: 1 } });
  const emit = (update: object) => { for (const listener of listeners) listener({ method: 'session/update', params: { sessionId: 'cloud-conversation', update } }); };
  emit({ sessionUpdate: 'codelark_remote_start' });
  emit({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'REMOTE_USER_INSTRUCTION' } });
  host.detach();
  const recovered = await connectAcpHostAt(acpHostEndpoint(home));
  t.after(() => recovered.detach());
  emit({ sessionUpdate: 'tool_call', toolCallId: 'remote-tool', title: 'Remote tool', kind: 'read', status: 'in_progress' });
  emit({ sessionUpdate: 'tool_call_update', toolCallId: 'remote-tool', status: 'completed', rawOutput: 'REMOTE_RESULT' });
  emit({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'REMOTE_ANSWER' } });
  emit({ sessionUpdate: 'codelark_remote_end', status: 'completed' });
  const turns = await recovered.listUnackedTurns();
  assert.equal(turns.length, 1);
  assert.equal(turns[0]!.status, 'completed');
  const provider = new DoubaoAcpProvider(undefined, { hostClient: recovered });
  let output = '';
  for await (const chunk of provider.streamChat({ sessionId: 'remote', prompt: '', workingDirectory: home, reattachAcpTurnId: turns[0]!.turnId })) output += chunk;
  assert(output.includes('REMOTE_USER_INSTRUCTION')); assert(output.includes('REMOTE_RESULT')); assert(output.includes('REMOTE_ANSWER'));
  assert.equal(output.split('REMOTE_ANSWER').length - 1, 1);
  assert.equal(prompts, 0, 'receiving another device is observation, not a new business prompt');
  assert.deepEqual(await recovered.ackTurn(turns[0]!.turnId), { ok: true });
  assert.equal((await recovered.listUnackedTurns()).length, 0);

  const checkpoint: Record<string, { turnId: string; text?: string; terminal?: boolean }> = {
    'remote-tool': { turnId: turns[0]!.turnId, terminal: true },
    'remote-answer': { turnId: turns[0]!.turnId, text: 'REMOTE_ANSWER' },
  };
  emit({ sessionUpdate: 'codelark_remote_start' });
  emit({ sessionUpdate: 'tool_call_update', toolCallId: 'remote-tool', status: 'completed', rawOutput: 'REMOTE_RESULT' });
  emit({ sessionUpdate: 'agent_message_chunk', messageId: 'remote-answer', content: { type: 'text', text: 'REMOTE_ANSWER' } });
  emit({ sessionUpdate: 'tool_call', toolCallId: 'fresh-tool', title: 'New tool', status: 'in_progress' });
  emit({ sessionUpdate: 'plan', entries: [{ content: 'old plan', status: 'in_progress', priority: 'medium' }] });
  emit({ sessionUpdate: 'tool_call_update', toolCallId: 'fresh-tool', status: 'completed', rawOutput: 'FRESH_RESULT' });
  emit({ sessionUpdate: 'agent_message_chunk', messageId: 'fresh-answer', content: { type: 'text', text: 'FRESH_ANSWER' } });
  emit({ sessionUpdate: 'codelark_remote_end', status: 'completed' });
  const [passive] = await recovered.listUnackedTurns(); assert(passive);
  let next = '';
  for await (const chunk of provider.streamChat({ sessionId: 'remote', prompt: '', workingDirectory: home, doubaoSessionId: 'cloud-conversation',
    reattachAcpTurnId: passive.turnId, doubaoDeliveredCloudMessages: { nativeSessionId: 'cloud-conversation', messages: checkpoint },
    onDoubaoCloudMessageDelivered(_native, id, delivery) { checkpoint[id] = delivery; } })) next += chunk;
  assert(!next.includes('REMOTE_RESULT'), 'completed tool from another durable turn is not replayed');
  assert(!next.includes('REMOTE_ANSWER'), 'completed answer is not replayed');
  assert(next.includes('FRESH_RESULT')); assert(next.includes('FRESH_ANSWER'));
  assert.equal(checkpoint['fresh-tool']?.terminal, true);
  // Reattaching this SAME durable turn must still rebuild its card after restart.
  let same = '';
  for await (const chunk of provider.streamChat({ sessionId: 'remote', prompt: '', workingDirectory: home, doubaoSessionId: 'cloud-conversation',
    reattachAcpTurnId: passive.turnId, doubaoDeliveredCloudMessages: { nativeSessionId: 'cloud-conversation', messages: checkpoint } })) same += chunk;
  assert(same.includes('FRESH_RESULT')); assert(same.includes('FRESH_ANSWER'));
  let historical = '';
  for await (const chunk of provider.streamChat({ sessionId: 'remote', prompt: '', workingDirectory: home, doubaoSessionId: 'cloud-conversation',
    reattachAcpTurnId: passive.turnId, conversationHistory: [{ role: 'assistant', content: JSON.stringify([
      { type: 'tool_result', tool_use_id: 'remote-tool', content: 'REMOTE_RESULT' }, { type: 'text', text: 'REMOTE_ANSWER' },
    ]) }] })) historical += chunk;
  assert(!historical.includes('REMOTE_RESULT'), 'pre-deployment stored tool history seeds delivery dedup');
  assert(!historical.includes('REMOTE_ANSWER'), 'pre-deployment stored answer suppresses exact old passive replay');
  assert(historical.includes('FRESH_RESULT')); assert(historical.includes('FRESH_ANSWER'));
  await recovered.ackTurn(passive.turnId);
  emit({ sessionUpdate: 'codelark_remote_start' });
  emit({ sessionUpdate: 'plan', entries: [{ content: 'old plan', status: 'in_progress', priority: 'medium' }] });
  emit({ sessionUpdate: 'tool_call_update', toolCallId: 'fresh-tool', status: 'completed', rawOutput: 'FRESH_RESULT' });
  emit({ sessionUpdate: 'agent_message_chunk', messageId: 'fresh-answer', content: { type: 'text', text: 'FRESH_ANSWER' } });
  emit({ sessionUpdate: 'codelark_remote_end', status: 'completed' });
  const [repeat] = await recovered.listUnackedTurns(); assert(repeat);
  let empty = '';
  for await (const chunk of provider.streamChat({ sessionId: 'remote', prompt: '', workingDirectory: home, doubaoSessionId: 'cloud-conversation',
    reattachAcpTurnId: repeat.turnId, doubaoDeliveredCloudMessages: { nativeSessionId: 'cloud-conversation', messages: checkpoint } })) empty += chunk;
  assert(empty.includes('suppress_empty_cloud_replay'), 'an all-duplicate passive turn must not create an empty status card');
  assert(!empty.includes('FRESH_RESULT')); assert(!empty.includes('FRESH_ANSWER'));
  assert.equal(prompts, 0);
});
