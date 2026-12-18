import assert from 'node:assert/strict';
import { it } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  CursorDesktopBridgeSessionSource,
  CursorDesktopSessionSource,
  cursorDesktopToolResult,
  statCursorDesktopStore,
} from '../../../../runtime/cursor/desktop-session-source.js';
import { reconcileBridgeMirrorCursor } from '../../../../bridge/mirror/cursor.js';
import { applyToolCallEventToTools, toolCallEventFromMirrorRecord } from '../../../../shared/progress/tool-events.js';
import { buildToolProgressBlocks } from '../../../../shared/progress/tool-rendering.js';
import type { ToolCallInfo } from '../../../../domain/progress.js';

it('mirrors real outputs and late completions under stable native IDs across WAL snapshots', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-native-results-'));
  const file = path.join(dir, 'state.vscdb');
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA journal_mode=WAL; CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value TEXT)');
    const put = (key: string, value: unknown) => db.prepare('INSERT OR REPLACE INTO cursorDiskKV VALUES (?,?)').run(key, JSON.stringify(value));
    const at = '2026-10-09T10:00:00.000Z';
    const headers = ['user', 'tool', 'answer'].map((bubbleId) => ({ bubbleId, createdAt: at }));
    const root = { status: 'running', fullConversationHeadersOnly: headers };
    const tool = { type: 2, createdAt: at, toolFormerData: {
      name: 'run_terminal_command_v2', toolCallId: 'native-id\nwith-newline',
      status: 'running', params: JSON.stringify({ command: 'printf result' }),
    } };
    put('composerData:t1', root);
    put('bubbleId:t1:user', { type: 1, text: 'Run it', createdAt: at });
    put('bubbleId:t1:tool', tool);
    put('bubbleId:t1:answer', { type: 2, text: 'Still working', createdAt: at });
    let status = 'running';
    const source = new CursorDesktopSessionSource(file, { readStatus: async () => status, pollIntervalMs: 0 });
    const first = source.read('t1')!;
    const start = first.records.find((r) => r.type === 'tool_started')!;
    assert.equal(start.toolName, 'Shell');
    const cursor = reconcileBridgeMirrorCursor(null, first.records).nextCursor;
    const previousLength = first.records.length;
    put('bubbleId:t1:tool', { ...tool, completedAtMs: Date.parse(at) + 1000,
      toolFormerData: { ...tool.toolFormerData, status: 'completed', result: JSON.stringify({ output: 'actual output\nlast line', exitCode: 0 }) } });
    const second = source.read('t1')!;
    const delta = reconcileBridgeMirrorCursor(cursor, second.records).deliverableRecords;
    assert.equal(second.records.length, previousLength + 1);
    assert.deepEqual(delta.map((r) => r.type), ['tool_finished']);
    assert.equal(delta[0]?.toolId, start.toolId);
    assert.equal(delta[0]?.content, 'actual output\nlast line');
    const tools = new Map<string, ToolCallInfo>();
    applyToolCallEventToTools(tools, toolCallEventFromMirrorRecord(start)!);
    applyToolCallEventToTools(tools, toolCallEventFromMirrorRecord(delta[0]!)!);
    assert.match(buildToolProgressBlocks([...tools.values()])[0]!.detail, /actual output\nlast line/);
    assert.equal(source.read('t1')!.records.length, second.records.length);
    assert.ok(statCursorDesktopStore(file)!.size > fs.statSync(file).size);
    put('composerData:t1', { ...root, status: 'completed' });
    status = 'completed';
    await source.refresh('t1');
    put('bubbleId:t1:answer2', { type: 2, text: 'Final answer', createdAt: at });
    headers.push({ bubbleId: 'answer2', createdAt: at });
    put('composerData:t1', { ...root, status: 'completed' });
    await source.refresh('t1');
    assert.notEqual(source.read('t1')!.nextTurnId, null, 'final output invalidates the first terminal observation');
    assert.equal(source.read('t1')!.records.findLast((r) => r.role === 'assistant')?.content, 'Still working\n\nFinal answer');
    put('composerData:unrelated', { status: 'running', fullConversationHeadersOnly: [] });
    await source.refresh('t1');
    const complete = source.read('t1')!;
    assert.equal(complete.nextTurnId, null);
    assert.equal(complete.records.at(-1)?.type, 'task_complete');
    assert.equal(complete.records.filter((r) => r.type === 'tool_finished').length, 1);
    assert.equal(source.read('other'), null);
    assert.ok(new CursorDesktopSessionSource(file).read('t1')!.records.some((r) => r.content.includes('actual output')));
    put('bubbleId:t1:answer3', { type: 2, text: 'Historical revision', createdAt: at });
    put('composerData:t1', { ...root, fullConversationHeadersOnly: [...headers, { bubbleId: 'answer3', createdAt: at }], status: 'completed' });
    const revised = source.read('t1')!;
    assert.equal(revised.records.findLast((r) => r.role === 'assistant')?.content, 'Still working\n\nFinal answer', 'closed historical turns do not reopen');
    put('bubbleId:t1:user2', { type: 1, text: 'Next prompt', createdAt: at });
    put('composerData:t1', { ...root, fullConversationHeadersOnly: [...headers, { bubbleId: 'user2', createdAt: at }] });
    status = 'error';
    await source.refresh('t1');
    assert.equal(source.read('t1')!.nextTurnId, 'cursor-desktop:t1:turn:user2');
    await source.refresh('t1');
    assert.equal(source.read('t1')!.records.at(-1)?.type, 'task_aborted');
  } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

it('reports failed, empty, structured and pruned outputs without inventing historical content', () => {
  assert.deepEqual(cursorDesktopToolResult({ status: 'completed', result: '{"output":""}' }), { content: '', isError: false });
  assert.deepEqual(cursorDesktopToolResult({ status: 'completed', result: '{"output":"failure","exitCode":2}' }), { content: 'failure', isError: true });
  assert.equal(cursorDesktopToolResult({ status: 'cancelled', result: '{}' }).isError, true);
  assert.match(cursorDesktopToolResult({ status: 'completed', result: '{"totalLinesInFile":31}' }).content, /未保留完整原始输出/);
  assert.match(cursorDesktopToolResult({ status: 'completed', additionalData: { isPruned: true, totalMatches: 59 } }).content, /59/);
  const long = 'unchanged\n'.repeat(20000);
  assert.equal(cursorDesktopToolResult({ status: 'completed', result: JSON.stringify({ output: long }) }).content, long);
});

it('does not finish a live turn from stale persisted aborted state on each tool completion', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-stale-status-'));
  const file = path.join(dir, 'state.vscdb');
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA journal_mode=WAL; CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value TEXT)');
    const put = (key: string, value: unknown) => db.prepare('INSERT OR REPLACE INTO cursorDiskKV VALUES (?,?)').run(key, JSON.stringify(value));
    const headers = [{ bubbleId: 'user' }];
    put('bubbleId:t:user', { type: 1, text: 'keep working', createdAt: '2026-10-09T11:10:00.000Z' });
    let status = 'running';
    const source = new CursorDesktopSessionSource(file, { readStatus: async () => status, pollIntervalMs: 0 });
    for (let i = 0; i < 5; i += 1) {
      headers.push({ bubbleId: `tool-${i}` });
      put(`bubbleId:t:tool-${i}`, { type: 2, createdAt: `2026-10-09T11:13:0${i}.000Z`, toolFormerData: {
        name: 'run_terminal_command_v2', status: 'completed', result: JSON.stringify({ output: `result-${i}` }),
      } });
      put('composerData:t', { status: 'aborted', lastUpdatedAt: Date.parse('2026-10-09T11:10:00.000Z'), fullConversationHeadersOnly: headers });
      await source.refresh('t');
      const snapshot = source.read('t')!;
      assert.equal(snapshot.nextTurnId, 'cursor-desktop:t:turn:user');
      assert.equal(snapshot.records.filter((r) => r.type === 'task_complete' || r.type === 'task_aborted').length, 0);
      assert.equal(snapshot.records.filter((r) => r.type === 'tool_finished').length, i + 1);
    }
    const disk = statCursorDesktopStore(file);
    status = 'completed';
    assert.equal(await source.refresh('t'), true);
    assert.notEqual(source.read('t')!.nextTurnId, null, 'allow final native bubbles to settle');
    await source.refresh('t');
    assert.deepEqual(statCursorDesktopStore(file), disk, 'status-only completion needs no SQLite write');
    const final = source.read('t')!;
    const finalCount = final.records.length;
    assert.equal(final.nextTurnId, null);
    assert.equal(final.records.filter((r) => r.type === 'task_complete').length, 1);
    assert.equal(final.records.filter((r) => r.type === 'task_aborted').length, 0);
    put('bubbleId:t:tool-4', { type: 2, createdAt: '2026-10-09T11:13:04.000Z', completedAtMs: Date.parse('2026-10-09T11:14:00.000Z'), toolFormerData: {
      name: 'run_terminal_command_v2', status: 'completed', result: '{"output":"late output"}',
    } });
    await source.refresh('t');
    assert.equal(source.read('t')!.records.filter((r) => r.type === 'task_complete').length, 1, 'late revisions never mint another terminal');
    assert.equal(source.read('t')!.records.length, finalCount, 'closed turn revisions cannot start another card');
  } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

it('discards a cached or racing terminal after new native activity and fails open on unavailable live state', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-status-race-'));
  const file = path.join(dir, 'state.vscdb');
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA journal_mode=WAL; CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value TEXT)');
    const put = (key: string, value: unknown) => db.prepare('INSERT OR REPLACE INTO cursorDiskKV VALUES (?,?)').run(key, JSON.stringify(value));
    const writeUser = (id: string) => {
      put(`bubbleId:t:${id}`, { type: 1, text: id, createdAt: '2026-10-09T11:10:00.000Z' });
      put('composerData:t', { status: 'completed', fullConversationHeadersOnly: [{ bubbleId: id }] });
    };
    writeUser('old');
    let fail = false;
    let race = false;
    const source = new CursorDesktopSessionSource(file, { pollIntervalMs: 0, readStatus: async () => {
      if (fail) throw new Error('offline');
      if (race) writeUser('racing');
      return 'completed';
    } });
    await source.refresh('t');
    writeUser('new');
    assert.equal(source.read('t')!.nextTurnId, 'cursor-desktop:t:turn:new');
    race = true;
    await source.refresh('t');
    assert.equal(source.read('t')!.nextTurnId, 'cursor-desktop:t:turn:racing');
    fail = true;
    await source.refresh('t');
    assert.equal(source.read('t')!.records.filter((r) => r.type === 'task_complete' || r.type === 'task_aborted').length, 0);
  } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

it('reads Cursor 3.34 chunked composerConvHeaders when fullConversationHeadersOnly is empty', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-chunked-headers-'));
  const file = path.join(dir, 'state.vscdb');
  const db = new DatabaseSync(file);
  try {
    db.exec('CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value TEXT)');
    const put = (key: string, value: unknown) => db.prepare('INSERT OR REPLACE INTO cursorDiskKV VALUES (?,?)').run(key, JSON.stringify(value));
    const at = '2026-12-15T05:00:00.000Z';
    put('composerData:t334', {
      _v: 18,
      status: 'completed',
      fullConversationHeadersOnly: [],
      headerLog: { chunkSize: 256, chunkCount: 2 },
    });
    put('composerConvHeaders:t334:000000', [{ bubbleId: 'u1', type: 1 }]);
    put('composerConvHeaders:t334:000001', [{ bubbleId: 'a1', type: 2 }]);
    put('bubbleId:t334:u1', { type: 1, text: 'hello 3.34', createdAt: at });
    put('bubbleId:t334:a1', { type: 2, text: 'chunked reply', createdAt: at });
    const source = new CursorDesktopSessionSource(file);
    const snapshot = source.read('t334')!;
    assert.equal(snapshot.records.find((r) => r.role === 'user')?.content, 'hello 3.34');
    assert.equal(snapshot.records.find((r) => r.role === 'assistant')?.content, 'chunked reply');
  } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

it('parses Cursor Projects live bridge snapshots with SendMessage replies and skips synthetic system notifications', () => {
  const source = new CursorDesktopBridgeSessionSource('bc-project-1');
  const at = '2026-12-15T05:30:00.000Z';
  const parsed = source.applySnapshot({
    status: 'completed',
    source: 'cloud',
    messages: [
      { id: 'u1', header: { bubbleId: 'u1', type: 1 }, body: { type: 1, text: '查看进度', createdAt: at } },
      {
        id: 'coordinator-turn-notification-worker-1',
        header: { bubbleId: 'coordinator-turn-notification-worker-1', type: 1 },
        body: { type: 1, text: '<system_notification kind="worker_turn">done</system_notification>', createdAt: at },
      },
      {
        id: 'a1',
        header: { bubbleId: 'a1', type: 2 },
        body: {
          type: 2,
          text: '',
          createdAt: at,
          completedAtMs: Date.parse(at) + 500,
          toolFormerData: {
            name: 'SendMessage',
            status: 'completed',
            rawArgs: JSON.stringify({ text: { content: '已完成核查。' }, questions: [] }),
            toolCall: {
              tool: {
                case: 'sendMessageToolCall',
                value: {
                  args: {
                    message: { case: 'text', value: { content: '已完成核查。' } },
                    questions: [],
                  },
                },
              },
            },
          },
        },
      },
    ],
  }, 'completed');
  const messages = parsed.records.filter((r) => r.type === 'message');
  assert.deepEqual(messages.map((m) => ({ role: m.role, content: m.content })), [
    { role: 'user', content: '查看进度' },
    { role: 'assistant', content: '已完成核查。' },
  ]);
  assert.equal(parsed.records.filter((r) => r.type === 'tool_started').length, 0);
  assert.equal(parsed.nextTurnId, null);
  assert.equal(parsed.records.at(-1)?.type, 'task_complete');
});

it('deduplicates optimistic Cloud user bubbles when createdAt is backfilled and ignores metadata-only type:1 wrappers', () => {
  const source = new CursorDesktopBridgeSessionSource('bc-project-dedup');
  const first = source.applySnapshot({
    status: 'running',
    source: 'cloud',
    messages: [
      { id: 'u1', header: { bubbleId: 'u1', type: 1 }, body: { type: 1, text: 'steer now', createdAt: '' } },
      {
        id: 'meta-1',
        header: { bubbleId: 'meta-1', type: 1 },
        body: {
          type: 1,
          text: '<timestamp>2026-12-15T06:00:00Z</timestamp>\n<system_reminder>internal</system_reminder>',
          createdAt: '2026-12-15T06:00:00.000Z',
        },
      },
    ],
  }, undefined);
  const cursorAfterFirst = reconcileBridgeMirrorCursor(null, first.records).nextCursor;
  assert.deepEqual(
    first.records.filter((r) => r.type === 'message').map((r) => ({ role: r.role, content: r.content })),
    [{ role: 'user', content: 'steer now' }],
  );

  // Server backfills createdAt on the exact same optimistic user bubble + adds assistant reply
  const second = source.applySnapshot({
    status: 'completed',
    source: 'cloud',
    messages: [
      { id: 'u1', header: { bubbleId: 'u1', type: 1 }, body: { type: 1, text: 'steer now', createdAt: '2026-12-15T06:00:02.000Z' } },
      {
        id: 'meta-1',
        header: { bubbleId: 'meta-1', type: 1 },
        body: {
          type: 1,
          text: '<timestamp>2026-12-15T06:00:00Z</timestamp>\n<system_reminder>internal</system_reminder>',
          createdAt: '2026-12-15T06:00:00.000Z',
        },
      },
      { id: 'a1', header: { bubbleId: 'a1', type: 2 }, body: { type: 2, text: 'steered reply', createdAt: '2026-12-15T06:00:03.000Z' } },
    ],
  }, 'completed');
  const delta = reconcileBridgeMirrorCursor(cursorAfterFirst, second.records).deliverableRecords;
  assert.equal(
    delta.filter((r) => r.type === 'message' && r.role === 'user').length,
    0,
    'timestamp backfill on an optimistic user bubble must not emit a duplicate user message',
  );
  assert.equal(delta.find((r) => r.type === 'message' && r.role === 'assistant')?.content, 'steered reply');
  assert.equal(delta.at(-1)?.type, 'task_complete');
});

it('preserves active turnId across >120-bubble window rollovers even without a leading type:1 bubble', () => {
  const source = new CursorDesktopBridgeSessionSource('bc-long-turn');
  const first = source.applySnapshot({
    status: 'running',
    source: 'cloud',
    messages: [
      { id: 'u1', header: { bubbleId: 'u1', type: 1 }, body: { type: 1, text: 'start long task', createdAt: '2026-12-15T06:00:00.000Z' } },
      { id: 't1', header: { bubbleId: 't1', type: 2 }, body: { type: 2, text: '', thinking: { text: 'step 1' }, createdAt: '2026-12-15T06:00:01.000Z' } },
    ],
  }, undefined);
  assert.equal(first.nextTurnId, 'cursor-desktop:bc-long-turn:turn:u1');

  // Next snapshot simulates window rollover where u1 scrolled out and only type:2 bubbles remain
  const rolled = source.applySnapshot({
    status: 'completed',
    source: 'cloud',
    messages: [
      { id: 't121', header: { bubbleId: 't121', type: 2 }, body: { type: 2, text: '', thinking: { text: 'step 121' }, createdAt: '2026-12-15T06:05:00.000Z' } },
      { id: 'a-final', header: { bubbleId: 'a-final', type: 2 }, body: { type: 2, text: 'ROLLED_FINAL_REPLY', createdAt: '2026-12-15T06:05:02.000Z' } },
    ],
  }, 'completed');
  const assistant = rolled.records.find((r) => r.type === 'message' && r.role === 'assistant');
  assert.equal(assistant?.content, 'ROLLED_FINAL_REPLY');
  assert.equal(assistant?.turnId, 'cursor-desktop:bc-long-turn:turn:u1');
  assert.equal(rolled.records.at(-1)?.type, 'task_complete');
  assert.equal(rolled.nextTurnId, null);
});

it('caches historical non-tool bubbles across WAL touches while still re-reading the active 80-bubble window', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-desktop-cache-'));
  const filePath = path.join(dir, 'state.vscdb');
  const db = new DatabaseSync(filePath);
  const at = '2026-12-15T06:00:00.000Z';
  const headers: Array<{ bubbleId: string; type: number; createdAt: string }> = [
    { bubbleId: 'u0', type: 1, createdAt: at },
  ];
  db.exec('CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value TEXT)');
  db.prepare('INSERT INTO cursorDiskKV VALUES (?, ?)').run('bubbleId:t-cache:u0', JSON.stringify({ type: 1, text: 'prompt', createdAt: at }));
  for (let i = 0; i < 95; i += 1) {
    const bid = `t-${i}`;
    headers.push({ bubbleId: bid, type: 2, createdAt: at });
    db.prepare('INSERT INTO cursorDiskKV VALUES (?, ?)').run(`bubbleId:t-cache:${bid}`, JSON.stringify({
      type: 2,
      text: i === 94 ? 'tail reply' : '',
      thinking: { text: `thought ${i}` },
      createdAt: at,
    }));
  }
  db.prepare('INSERT INTO cursorDiskKV VALUES (?, ?)').run('composerData:t-cache', JSON.stringify({
    _v: 18,
    status: 'running',
    fullConversationHeadersOnly: headers,
  }));
  try {
    const source = new CursorDesktopSessionSource(filePath, { readStatus: async () => 'running', pollIntervalMs: 0 });
    const first = source.read('t-cache')!;
    assert.equal(first.records.find((r) => r.type === 'message' && r.role === 'assistant')?.content, 'tail reply');
    // Update the newest tail bubble in SQLite without changing composerData
    db.prepare('INSERT OR REPLACE INTO cursorDiskKV VALUES (?, ?)').run('bubbleId:t-cache:t-94', JSON.stringify({
      type: 2,
      text: 'tail reply updated',
      thinking: { text: 'thought 94' },
      createdAt: at,
    }));
    const second = source.read('t-cache')!;
    assert.equal(second.records.filter((r) => r.type === 'message' && r.role === 'assistant').at(-1)?.content, 'tail reply updated');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('delivers proactive coordinator SendMessage turns from background-task-completion while silencing internal wakeups and monologue', () => {
  const source = new CursorDesktopBridgeSessionSource('bc-coord-proactive');
  const sendMsg = (id: string, text: string, at: string) => ({
    id,
    header: { bubbleId: id, type: 2 },
    body: {
      type: 2,
      text: '',
      createdAt: at,
      completedAtMs: Date.parse(at) + 200,
      toolFormerData: {
        name: 'SendMessage',
        status: 'completed',
        rawArgs: JSON.stringify({ text: { content: text }, questions: [] }),
        toolCall: {
          tool: {
            case: 'sendMessageToolCall',
            value: { args: { message: { case: 'text', value: { content: text } }, questions: [] } },
          },
        },
      },
    },
  });

  // Turn 1: Real user prompt -> SendMessage + internal coordinator monologue (must NOT leak)
  const snap1 = source.applySnapshot({
    status: 'completed',
    source: 'cloud',
    messages: [
      { id: 'u1', header: { bubbleId: 'u1', type: 1 }, body: { type: 1, text: '帮我查一下进度', createdAt: '2026-12-15T06:00:00.000Z' } },
      sendMsg('u1/t:call-1', '正在核查。', '2026-12-15T06:00:02.000Z'),
      { id: 'u1/s:2', header: { bubbleId: 'u1/s:2', type: 2 }, body: { type: 2, text: 'CA-5 moved to in-progress for recheck.', createdAt: '2026-12-15T06:00:03.000Z' } },
    ],
  }, 'completed');
  assert.deepEqual(
    snap1.records.filter((r) => r.type === 'message').map((r) => ({ role: r.role, content: r.content })),
    [
      { role: 'user', content: '帮我查一下进度' },
      { role: 'assistant', content: '正在核查。' },
    ],
  );
  const cursor1 = reconcileBridgeMirrorCursor(null, snap1.records, true).nextCursor;

  // Turn 2: Silent background-task-completion wakeup (only internal tool + "no user message" monologue)
  // Turn 3: Proactive background-task-completion wakeup calling SendMessage to report result to user
  const snap2 = source.applySnapshot({
    status: 'completed',
    source: 'cloud',
    messages: [
      { id: 'u1', header: { bubbleId: 'u1', type: 1 }, body: { type: 1, text: '帮我查一下进度', createdAt: '2026-12-15T06:00:00.000Z' } },
      sendMsg('u1/t:call-1', '正在核查。', '2026-12-15T06:00:02.000Z'),
      { id: 'u1/s:2', header: { bubbleId: 'u1/s:2', type: 2 }, body: { type: 2, text: 'CA-5 moved to in-progress for recheck.', createdAt: '2026-12-15T06:00:03.000Z' } },
      { id: 'background-task-completion-silent-0', header: { bubbleId: 'background-task-completion-silent-0', type: 1 }, body: { type: 1, text: '<system_notification>worker done</system_notification>', createdAt: '2026-12-15T06:05:00.000Z' } },
      { id: 'background-task-completion-silent-0/t:call-1', header: { bubbleId: 'background-task-completion-silent-0/t:call-1', type: 2 }, body: { type: 2, text: '', createdAt: '2026-12-15T06:05:01.000Z', toolFormerData: { name: 'update_tracked_tasks', status: 'completed', rawArgs: '{}' } } },
      { id: 'background-task-completion-silent-0/s:2', header: { bubbleId: 'background-task-completion-silent-0/s:2', type: 2 }, body: { type: 2, text: 'Recorded CA-7 done; no user message.', createdAt: '2026-12-15T06:05:02.000Z' } },
      { id: 'background-task-completion-report-0', header: { bubbleId: 'background-task-completion-report-0', type: 1 }, body: { type: 1, text: '<system_notification>worker finished</system_notification>', createdAt: '2026-12-15T06:10:00.000Z' } },
      sendMsg('background-task-completion-report-0/t:call-1', '子任务已完成，测试全部通过。', '2026-12-15T06:10:02.000Z'),
      { id: 'background-task-completion-report-0/s:2', header: { bubbleId: 'background-task-completion-report-0/s:2', type: 2 }, body: { type: 2, text: 'Internal note: marked done.', createdAt: '2026-12-15T06:10:03.000Z' } },
    ],
  }, 'completed');
  const delta = reconcileBridgeMirrorCursor(cursor1, snap2.records, true).deliverableRecords;
  assert.deepEqual(
    delta.filter((r) => r.type === 'message').map((r) => ({ role: r.role, content: r.content })),
    [{ role: 'assistant', content: '子任务已完成，测试全部通过。' }],
  );
  assert.equal(delta.filter((r) => r.type === 'tool_started').length, 0, 'silent wakeup tools must not leak into user turns');
  assert.equal(delta[0]?.type, 'task_started');
  assert.equal(delta[0]?.turnId, 'cursor-desktop:bc-coord-proactive:turn:background-task-completion-report-0');
  assert.equal(delta.at(-1)?.type, 'task_complete');
});
