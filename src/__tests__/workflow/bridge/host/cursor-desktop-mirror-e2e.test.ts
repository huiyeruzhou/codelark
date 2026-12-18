import '../../../setup/test-setup.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { reconcileBridgeMirrorCursor } from '../../../../bridge/mirror/cursor.js';
import { CursorDesktopSessionSource } from '../../../../runtime/cursor/desktop-session-source.js';
import { createCursorMirrorJsonlSource } from '../../../../runtime/cursor/session-index.js';
import { initBridgeTestContext, RecordingAdapter } from '../../../helpers/bridge/test-bridge-utils.js';
import { _testOnly as manager, registerAdapter } from '../../../../bridge/host/manager.js';

interface BridgeSnapshotMessage {
  id: string;
  header: { bubbleId: string; type: number };
  body: Record<string, unknown>;
}

function sendMessageBubble(id: string, content: string, createdAt: string): BridgeSnapshotMessage {
  return {
    id,
    header: { bubbleId: id, type: 2 },
    body: {
      type: 2,
      text: '',
      createdAt,
      completedAtMs: Date.parse(createdAt) + 100,
      toolFormerData: {
        name: 'SendMessage',
        status: 'completed',
        rawArgs: JSON.stringify({ text: { content }, questions: [] }),
        toolCall: {
          tool: {
            case: 'sendMessageToolCall',
            value: {
              args: {
                message: { case: 'text', value: { content } },
                questions: [],
              },
            },
          },
        },
      },
    },
  };
}

describe('Cursor 3.34 Desktop & Projects Mirror E2E', () => {
  it('never reopens a completed local Cursor 3.34 chunked turn as a zombie card across restarts or signature changes, and mirrors genuine new turns cleanly', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'clk-cursor-local-mirror-'));
    const bridgeDir = path.join(root, 'desktop-bridge');
    const userDir = path.join(root, 'User');
    const globalStorageDir = path.join(userDir, 'globalStorage');
    fs.mkdirSync(bridgeDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(bridgeDir, 0o700);
    fs.mkdirSync(globalStorageDir, { recursive: true });

    const threadId = 'e1e09c06-3914-49e9-9bd4-af3980e2433d';
    const dbPath = path.join(globalStorageDir, 'state.vscdb');
    const db = new DatabaseSync(dbPath);
    const putKV = (key: string, value: unknown) => {
      db.prepare('INSERT OR REPLACE INTO cursorDiskKV VALUES (?, ?)').run(key, JSON.stringify(value));
    };
    db.exec('PRAGMA journal_mode=WAL; CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT); CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value TEXT);');

    const headers: Array<{ bubbleId: string; type: number; createdAt?: string }> = [
      { bubbleId: 'u1', type: 1, createdAt: '2026-12-14T13:00:00.000Z' },
      { bubbleId: 'a1', type: 2, createdAt: '2026-12-14T13:00:05.000Z' },
      { bubbleId: 'bg-notif-1', type: 1, createdAt: '2026-12-14T13:57:14.000Z' },
      { bubbleId: 'bg-reply-1', type: 2, createdAt: '2026-12-14T13:57:27.000Z' },
    ];
    putKV(`composerData:${threadId}`, {
      _v: 18,
      status: 'completed',
      fullConversationHeadersOnly: [],
      headerLog: { chunkSize: 256, chunkCount: 1 },
      lastUpdatedAt: Date.parse('2026-12-14T13:57:27.000Z'),
    });
    putKV(`composerConvHeaders:${threadId}:000000`, headers);
    putKV(`bubbleId:${threadId}:u1`, { type: 1, text: '先把基本功能做好', createdAt: '2026-12-14T13:00:00.000Z' });
    putKV(`bubbleId:${threadId}:a1`, { type: 2, text: '第一阶段已完成。', createdAt: '2026-12-14T13:00:05.000Z' });
    putKV(`bubbleId:${threadId}:bg-notif-1`, {
      type: 1,
      text: '<timestamp>Monday, Dec 14, 2026, 9:57 PM (UTC+8)</timestamp>\n<system_notification>\nBackground shell completed.\n</system_notification>',
      createdAt: '2026-12-14T13:57:14.000Z',
    });
    putKV(`bubbleId:${threadId}:bg-reply-1`, { type: 2, text: '旧后台进程已退出。', createdAt: '2026-12-14T13:57:27.000Z' });

    let liveStatus: 'running' | 'completed' = 'completed';
    const socketPath = process.platform === 'win32'
      ? String.raw`\\.\pipe\codelark-cursor-local-mirror-${randomUUID()}`
      : path.join(root, 'bridge.sock');
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const payload = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        res.setHeader('content-type', 'application/json');
        if (payload.type === 'listThreads') {
          res.end(JSON.stringify({
            threads: [{ id: threadId, title: 'TravelOS', source: 'local', status: liveStatus, lastUpdatedAt: Date.now(), windowId: 1 }],
          }));
          return;
        }
        res.end(JSON.stringify({ cursor: 0, events: [] }));
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, resolve);
    });
    fs.writeFileSync(path.join(bridgeDir, 'instance.json'), JSON.stringify({
      protocolVersion: 4,
      pid: process.pid,
      socketPath,
      token: 'a'.repeat(64),
      appName: 'Cursor',
      appVersion: '3.34.23',
      userDataDir: root,
      createdAt: Date.now(),
    }), { mode: 0o600 });

    const prevEnv = {
      CURSOR_DESKTOP_BRIDGE_DIR: process.env.CURSOR_DESKTOP_BRIDGE_DIR,
      CURSOR_DESKTOP_USER_DIR: process.env.CURSOR_DESKTOP_USER_DIR,
    };
    process.env.CURSOR_DESKTOP_BRIDGE_DIR = bridgeDir;
    process.env.CURSOR_DESKTOP_USER_DIR = userDir;

    t.after(async () => {
      db.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      fs.rmSync(root, { recursive: true, force: true });
    });

    // 1. First instance reads historical state and confirms completion on 2nd probe
    const source1 = new CursorDesktopSessionSource(dbPath, { pollIntervalMs: 0 });
    const snapA = source1.read(threadId)!;
    // Local SQLite preserves distinct turn boundary for background shell notification (does not merge into u1)
    assert.equal(snapA.records.findLast((r) => r.role === 'assistant')?.turnId, `cursor-desktop:${threadId}:turn:bg-notif-1`);
    await source1.refresh(threadId);
    await source1.refresh(threadId);
    const snapCompleted = source1.read(threadId)!;
    assert.equal(snapCompleted.nextTurnId, null);
    assert.equal(snapCompleted.records.at(-1)?.type, 'task_complete');

    const persistedCursor = reconcileBridgeMirrorCursor(null, snapCompleted.records, true).nextCursor;
    assert.equal(persistedCursor.lastEventType, 'task_complete');

    // 2. Simulate daemon restart (fresh CursorDesktopSessionSource instance before refresh completes)
    // AND simulate stale/mismatched seenTurnSignatures on that ALREADY-CLOSED turn!
    const sourceAfterRestart = new CursorDesktopSessionSource(dbPath, { pollIntervalMs: 0 });
    const staleRestartCursor = {
      ...persistedCursor,
      seenTurnSignatures: [
        'stale-legacy-start-signature',
        'stale-legacy-user-signature',
        `${persistedCursor.lastEventTurnId}:end`,
      ],
    };
    const firstReadAfterRestart = sourceAfterRestart.read(threadId)!;
    const deltaAfterRestart = reconcileBridgeMirrorCursor(staleRestartCursor, firstReadAfterRestart.records, true);
    assert.equal(
      deltaAfterRestart.deliverableRecords.length,
      0,
      'must NEVER reopen an already-completed turn into a zombie streaming card across restart even if older signatures differed',
    );

    // Confirm second refresh after restart also emits 0 spurious records
    await sourceAfterRestart.refresh(threadId);
    await sourceAfterRestart.refresh(threadId);
    const deltaAfterRefresh = reconcileBridgeMirrorCursor(
      persistedCursor,
      sourceAfterRestart.read(threadId)!.records,
      true,
    );
    assert.equal(deltaAfterRefresh.deliverableRecords.length, 0);

    // 3. Genuine new turn typed directly in Cursor Desktop MUST stream and finalize cleanly
    liveStatus = 'running';
    headers.push({ bubbleId: 'u2', type: 1, createdAt: '2026-12-15T06:55:00.000Z' });
    putKV(`composerConvHeaders:${threadId}:000000`, headers);
    putKV(`bubbleId:${threadId}:u2`, { type: 1, text: '检查新需求', createdAt: '2026-12-15T06:55:00.000Z' });
    putKV(`composerData:${threadId}`, {
      _v: 18,
      status: 'generating',
      fullConversationHeadersOnly: [],
      headerLog: { chunkSize: 256, chunkCount: 1 },
      lastUpdatedAt: Date.parse('2026-12-15T06:55:00.000Z'),
    });
    await sourceAfterRestart.refresh(threadId);
    const runningSnap = sourceAfterRestart.read(threadId)!;
    const runningDelta = reconcileBridgeMirrorCursor(persistedCursor, runningSnap.records, true);
    assert.deepEqual(
      runningDelta.deliverableRecords.map((r) => `${r.type}:${r.role ?? ''}`),
      ['task_started:', 'message:user'],
    );

    // Assistant finishes new turn
    headers.push({ bubbleId: 'a2', type: 2, createdAt: '2026-12-15T06:55:05.000Z' });
    putKV(`composerConvHeaders:${threadId}:000000`, headers);
    putKV(`bubbleId:${threadId}:a2`, { type: 2, text: '新需求已完成验收。', createdAt: '2026-12-15T06:55:05.000Z' });
    liveStatus = 'completed';
    await sourceAfterRestart.refresh(threadId);
    await sourceAfterRestart.refresh(threadId);
    const finishedSnap = sourceAfterRestart.read(threadId)!;
    const finishedDelta = reconcileBridgeMirrorCursor(runningDelta.nextCursor, finishedSnap.records, true);
    assert.equal(finishedSnap.nextTurnId, null);
    assert.equal(finishedDelta.deliverableRecords.find((r) => r.role === 'assistant')?.content, '新需求已完成验收。');
    assert.equal(finishedDelta.deliverableRecords.at(-1)?.type, 'task_complete');
  });

  it('mirrors a Cursor Projects (cloud) session typed inside Cursor Desktop via Bridge v4 without duplicate user prompts or synthetic notifications', async (t) => {
    manager.resetStateForTests();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'clk-cursor-cloud-mirror-'));
    const bridgeDir = path.join(root, 'desktop-bridge');
    const userDir = path.join(root, 'User');
    const globalStorageDir = path.join(userDir, 'globalStorage');
    fs.mkdirSync(bridgeDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(bridgeDir, 0o700);
    fs.mkdirSync(globalStorageDir, { recursive: true });

    const threadId = 'bc-mirror-e2e-project-1';
    const dbPath = path.join(globalStorageDir, 'state.vscdb');
    const db = new DatabaseSync(dbPath);
    try {
      db.exec('CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT); CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value TEXT);');
      db.prepare('INSERT INTO ItemTable VALUES (?, ?)').run(
        'cloudAgentRepository.agents.test-user',
        JSON.stringify([{
          bcId: threadId,
          name: 'Mirror Project E2E',
          status: 'completed',
          isProject: true,
          updatedAt: Date.now(),
        }]),
      );
    } finally {
      db.close();
    }

    let cursorSeq = 1;
    let threadStatus: 'running' | 'completed' = 'completed';
    const messages: BridgeSnapshotMessage[] = [
      { id: 'u0', header: { bubbleId: 'u0', type: 1 }, body: { type: 1, text: '历史问题', createdAt: '2026-12-15T04:00:00.000Z' } },
      sendMessageBubble('a0', '历史回答', '2026-12-15T04:00:05.000Z'),
    ];

    const socketPath = process.platform === 'win32'
      ? String.raw`\\.\pipe\codelark-cursor-cloud-mirror-${randomUUID()}`
      : path.join(root, 'bridge.sock');
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const payload = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        res.setHeader('content-type', 'application/json');
        if (payload.type === 'listThreads') {
          res.end(JSON.stringify({
            threads: [{ id: threadId, title: 'Mirror Project E2E', source: 'cloud', status: threadStatus, lastUpdatedAt: Date.now(), windowId: 1 }],
          }));
          return;
        }
        if (payload.type === 'readThreadEvents') {
          const after = Number(payload.after) || 0;
          res.end(JSON.stringify({
            cursor: cursorSeq,
            events: cursorSeq > after ? [{
              sequence: cursorSeq,
              type: 'snapshot',
              threadId,
              status: threadStatus,
              timestamp: Date.now(),
              snapshot: { status: threadStatus, source: 'cloud', messages: structuredClone(messages) },
            }] : [],
          }));
          return;
        }
        res.end(JSON.stringify({ status: 'error', message: 'unexpected' }));
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, resolve);
    });
    fs.writeFileSync(path.join(bridgeDir, 'instance.json'), JSON.stringify({
      protocolVersion: 4,
      pid: process.pid,
      socketPath,
      token: 'a'.repeat(64),
      appName: 'Cursor',
      appVersion: '3.34.23',
      userDataDir: root,
      createdAt: Date.now(),
    }), { mode: 0o600 });

    const prevEnv = {
      CURSOR_DESKTOP_BRIDGE_DIR: process.env.CURSOR_DESKTOP_BRIDGE_DIR,
      CURSOR_DESKTOP_USER_DIR: process.env.CURSOR_DESKTOP_USER_DIR,
    };
    process.env.CURSOR_DESKTOP_BRIDGE_DIR = bridgeDir;
    process.env.CURSOR_DESKTOP_USER_DIR = userDir;

    const store = initBridgeTestContext();
    const session = store.createSession('Mirror Project E2E', 'auto', undefined, root);
    store.updateSession(session.id, {
      runtime: { activeRuntime: 'cursor', cursor: { provider: 'tmux', transport: 'desktop', sessionId: threadId } },
    });
    const address = { channelType: 'feishu', chatId: 'cursor-cloud-mirror-e2e' };
    store.upsertChannelChat({ ...address, bridgeSessionId: session.id });
    const adapter = new RecordingAdapter();
    registerAdapter(adapter);

    t.after(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      manager.resetStateForTests();
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      fs.rmSync(root, { recursive: true, force: true });
    });

    // 1. Verify Cloud/Projects resolves to cursor-desktop-bridge:// virtual mirror source
    const mirrorSource = createCursorMirrorJsonlSource();
    const found = mirrorSource.findByThreadId(threadId, root, 'desktop');
    assert.ok(found);
    assert.equal(found.filePath, `cursor-desktop-bridge://${threadId}`);
    assert.equal(mirrorSource.watchPath?.(found.filePath), '');

    // 2. Initial baseline read initializes cursor without replaying historical messages
    assert.equal(await mirrorSource.refresh?.(threadId, found.filePath), true);
    const stat1 = mirrorSource.statSnapshot?.(found.filePath);
    assert.ok(stat1);
    const delta1 = mirrorSource.readDelta(found.filePath, 0, stat1.size, '', null, [], threadId);
    let cursor = reconcileBridgeMirrorCursor(null, delta1.records, true).nextCursor;
    assert.equal(delta1.records.some((r) => r.content === '历史回答'), true);

    // 3. Simulate typing a brand-new turn inside Cursor Desktop on the Projects thread
    // (with optimistic empty createdAt + synthetic coordinator notification)
    threadStatus = 'running';
    cursorSeq += 1;
    messages.push(
      { id: 'u1', header: { bubbleId: 'u1', type: 1 }, body: { type: 1, text: '从 Cursor 桌面发起项目任务', createdAt: '' } },
      {
        id: 'coordinator-turn-notification-worker-9',
        header: { bubbleId: 'coordinator-turn-notification-worker-9', type: 1 },
        body: { type: 1, text: '<system_notification kind="worker_turn">internal</system_notification>', createdAt: '2026-12-15T06:58:01.000Z' },
      },
    );
    // Advance throttle window by waiting 1050ms
    await new Promise((resolve) => setTimeout(resolve, 1050));
    assert.equal(await mirrorSource.refresh?.(threadId, found.filePath), true);
    const stat2 = mirrorSource.statSnapshot?.(found.filePath)!;
    const delta2 = mirrorSource.readDelta(found.filePath, 0, stat2.size, '', cursor.lastEventTurnId ?? null, [], threadId);
    const reconciledRunning = reconcileBridgeMirrorCursor(cursor, delta2.records, true);
    cursor = reconciledRunning.nextCursor;
    assert.deepEqual(
      reconciledRunning.deliverableRecords.filter((r) => r.type === 'message').map((r) => ({ role: r.role, content: r.content })),
      [{ role: 'user', content: '从 Cursor 桌面发起项目任务' }],
      'must deliver user prompt and skip synthetic coordinator notification',
    );

    // 4. Server backfills createdAt on u1 AND emits SendMessage reply + completed status
    messages[messages.length - 2] = {
      id: 'u1',
      header: { bubbleId: 'u1', type: 1 },
      body: { type: 1, text: '从 Cursor 桌面发起项目任务', createdAt: '2026-12-15T06:58:02.000Z' },
    };
    messages.push(sendMessageBubble('a1', 'CLOUD_MIRROR_DONE_OK', '2026-12-15T06:58:04.000Z'));
    threadStatus = 'completed';
    cursorSeq += 1;

    await new Promise((resolve) => setTimeout(resolve, 1050));
    assert.equal(await mirrorSource.refresh?.(threadId, found.filePath), true);
    // Second unchanged probe confirms terminal
    await new Promise((resolve) => setTimeout(resolve, 1050));
    assert.equal(await mirrorSource.refresh?.(threadId, found.filePath), true);
    const stat3 = mirrorSource.statSnapshot?.(found.filePath)!;
    const delta3 = mirrorSource.readDelta(found.filePath, 0, stat3.size, '', cursor.lastEventTurnId ?? null, [], threadId);
    const reconciledDone = reconcileBridgeMirrorCursor(cursor, delta3.records, true);

    assert.equal(
      reconciledDone.deliverableRecords.filter((r) => r.type === 'message' && r.role === 'user').length,
      0,
      'backfilling createdAt on optimistic Cloud user bubble must not re-deliver user prompt',
    );
    assert.equal(
      reconciledDone.deliverableRecords.find((r) => r.type === 'message' && r.role === 'assistant')?.content,
      'CLOUD_MIRROR_DONE_OK',
    );
    assert.equal(reconciledDone.deliverableRecords.at(-1)?.type, 'task_complete');

    // 5. Simulate Cursor Desktop restart resetting bridge cursor back to 1 with a brand-new turn
    cursor = reconciledDone.nextCursor;
    cursorSeq = 1;
    threadStatus = 'completed';
    messages.push(
      { id: 'u2', header: { bubbleId: 'u2', type: 1 }, body: { type: 1, text: 'Cursor 重启后的新任务', createdAt: '2026-12-15T07:05:00.000Z' } },
      sendMessageBubble('a2', 'POST_RESTART_MIRROR_OK', '2026-12-15T07:05:02.000Z'),
    );
    await new Promise((resolve) => setTimeout(resolve, 1050));
    assert.equal(await mirrorSource.refresh?.(threadId, found.filePath), true);
    await new Promise((resolve) => setTimeout(resolve, 1050));
    await mirrorSource.refresh?.(threadId, found.filePath);
    const stat4 = mirrorSource.statSnapshot?.(found.filePath)!;
    const delta4 = mirrorSource.readDelta(found.filePath, 0, stat4.size, '', cursor.lastEventTurnId ?? null, [], threadId);
    const reconciledAfterRestart = reconcileBridgeMirrorCursor(cursor, delta4.records, true);
    assert.deepEqual(
      reconciledAfterRestart.deliverableRecords.filter((r) => r.type === 'message').map((r) => ({ role: r.role, content: r.content })),
      [
        { role: 'user', content: 'Cursor 重启后的新任务' },
        { role: 'assistant', content: 'POST_RESTART_MIRROR_OK' },
      ],
      'mirror must recover from Cursor restart cursor reset without duplicating prior turns',
    );
    assert.equal(reconciledAfterRestart.deliverableRecords.at(-1)?.type, 'task_complete');
  });
});
