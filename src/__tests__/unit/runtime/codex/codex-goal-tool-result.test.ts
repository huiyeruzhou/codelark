import '../../../setup/test-setup.js';
import assert from 'node:assert/strict';
import { it } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseCodexMirrorRecordText } from '../../../../runtime/codex/session-index/event-mirror-parser.js';
import { readCodexSessionMirrorRecordDeltaByFilePath } from '../../../../runtime/codex/session-index/core.js';

const threadId = '01a187f8-751a-7f13-a62c-ba355c5b7212';
const envelope = (status: string, id = threadId) => ({
  goal: { threadId: id, status, objective: 'A real goal\nwith full text', createdAt: 1, updatedAt: 2 },
  remainingTokens: null,
  completionBudgetReport: null,
});
const output = (value: unknown) => JSON.stringify({
  timestamp: '2026-10-29T15:00:00Z',
  type: 'response_item',
  payload: { type: 'custom_tool_call_output', call_id: 'exec-1', output: value },
}) + '\n';

it('extracts hosted goal results while retaining tool completion and unique record identities', () => {
  const result = parseCodexMirrorRecordText(output([
    { type: 'input_text', text: 'Script completed' },
    { type: 'input_text', text: JSON.stringify(envelope('active')) },
    { type: 'input_text', text: JSON.stringify(envelope('complete')) },
  ]), '', false, 'turn-1', [], threadId);
  assert.deepEqual(result.records.map(r => r.type), ['tool_finished', 'goal_status', 'goal_status']);
  assert.deepEqual(result.records.slice(1).map(r => r.goalStatus), ['active', 'complete']);
  assert.ok(result.records.every(r => r.turnId === 'turn-1'));
  assert.equal(new Set(result.records.map(r => r.signature)).size, 3);
  assert.equal(result.records[2]!.goalObjective, 'A real goal\nwith full text');
  assert.equal(result.records[2]!.goalId, '1');
  assert.equal(result.records[2]!.goalUpdatedAt, 2);
});

it('ignores unrelated threads, plain text, partial envelopes and malformed goal states', () => {
  const invalid = [
    envelope('active', 'another-thread'),
    { goal: envelope('active').goal },
    { ...envelope('active'), goal: { ...envelope('active').goal, updatedAt: 'invalid' } },
    envelope('unknown'),
    `Goal active: ${JSON.stringify(envelope('active'))}`,
    null,
  ];
  for (const value of invalid) {
    const result = parseCodexMirrorRecordText(output(JSON.stringify(value)), '', false, 'turn-1', [], threadId);
    assert.equal(result.records.filter(r => r.type === 'goal_status').length, 0);
  }
  assert.equal(
    parseCodexMirrorRecordText(output(JSON.stringify(envelope('active')))).records
      .filter(r => r.type === 'goal_status').length,
    0,
    'unknown rollout identity cannot accept another thread goal',
  );
});

it('recovers goal identity from session metadata or rollout filenames across delta reads', () => {
  const first = JSON.stringify({ type: 'session_meta', payload: { id: threadId } }) + '\n';
  const text = output(JSON.stringify(envelope('complete')));
  assert.equal(parseCodexMirrorRecordText(first + text).records.at(-1)?.goalStatus, 'complete');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codelark-goal-tool-'));
  try {
    const file = path.join(root, `rollout-2026-10-29T22-02-49-${threadId}.jsonl`);
    fs.writeFileSync(file, first + text);
    const result = readCodexSessionMirrorRecordDeltaByFilePath(file, Buffer.byteLength(first), fs.statSync(file).size, '', 'turn-2');
    assert.equal(result.records.at(-1)?.goalStatus, 'complete');
    assert.equal(result.records.at(-1)?.turnId, 'turn-2');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
