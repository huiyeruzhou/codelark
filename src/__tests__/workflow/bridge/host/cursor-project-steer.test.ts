import '../../../setup/test-setup.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { initBridgeTestContext, RecordingAdapter } from '../../../helpers/bridge/test-bridge-utils.js';
import { _testOnly as manager, registerAdapter } from '../../../../bridge/host/manager.js';
import { streamCursorDesktop } from '../../../../runtime/cursor/desktop-provider.js';
import { createCursorMirrorJsonlSource } from '../../../../runtime/cursor/session-index.js';

interface BridgeSnapshotMessage {
  id: string;
  header: { bubbleId: string; type: number };
  body: Record<string, unknown>;
}

function makeBridgeSocketPath(root: string): string {
  return process.platform === 'win32'
    ? String.raw`\\.\pipe\codelark-cursor-proj-${randomUUID()}`
    : path.join(root, 'bridge.sock');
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

it('steers a running Cursor Projects (cloud) session end-to-end through bridge-manager without losing the stream or clearing the bound thread', async (t) => {
  manager.resetStateForTests();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'clk-cursor-proj-steer-'));
  const bridgeDir = path.join(root, 'desktop-bridge');
  const cursorDataDir = path.join(root, 'cursor-data');
  const globalStorageDir = path.join(cursorDataDir, 'User', 'globalStorage');
  fs.mkdirSync(bridgeDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(bridgeDir, 0o700);
  fs.mkdirSync(globalStorageDir, { recursive: true });

  const threadId = 'bc-11111111-1111-4111-8111-111111111111';
  const dbPath = path.join(globalStorageDir, 'state.vscdb');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT); CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value TEXT);');
    db.prepare('INSERT INTO ItemTable VALUES (?, ?)').run(
      'cloudAgentRepository.agents.test-user',
      JSON.stringify([{
        bcId: threadId,
        name: 'Cursor Project E2E',
        status: 'running',
        isProject: true,
        updatedAt: Date.now(),
      }]),
    );
  } finally {
    db.close();
  }

  const socketPath = makeBridgeSocketPath(root);

  const prevEnv = {
    CURSOR_DESKTOP_BRIDGE_DIR: process.env.CURSOR_DESKTOP_BRIDGE_DIR,
    CURSOR_DATA_DIR: process.env.CURSOR_DATA_DIR,
    CURSOR_DESKTOP_USER_DIR: process.env.CURSOR_DESKTOP_USER_DIR,
    CODELARK_CURSOR_DESKTOP_POLL_INTERVAL_MS: process.env.CODELARK_CURSOR_DESKTOP_POLL_INTERVAL_MS,
  };
  process.env.CURSOR_DESKTOP_BRIDGE_DIR = bridgeDir;
  process.env.CURSOR_DATA_DIR = cursorDataDir;
  process.env.CURSOR_DESKTOP_USER_DIR = path.join(cursorDataDir, 'User');
  process.env.CODELARK_CURSOR_DESKTOP_POLL_INTERVAL_MS = '25';

  // Simulated Cursor 3.34 Bridge v4 state for a Cloud/Projects thread
  let cursorSeq = 1;
  let threadStatus: 'running' | 'completed' = 'completed';
  const messages: BridgeSnapshotMessage[] = [
    { id: 'u0', header: { bubbleId: 'u0', type: 1 }, body: { type: 1, text: 'older prompt', createdAt: '2026-12-15T04:00:00.000Z' } },
    sendMessageBubble('a0', 'older reply', '2026-12-15T04:00:05.000Z'),
  ];
  const sendRequests: Array<Record<string, unknown>> = [];
  const waiters = new Set<() => void>();
  const notifyWaiters = () => {
    for (const wake of waiters) wake();
    waiters.clear();
  };

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const payload = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      res.setHeader('content-type', 'application/json');
      if (payload.type === 'listThreads') {
        res.end(JSON.stringify({
          threads: [{
            id: threadId,
            title: 'Cursor Project E2E',
            source: 'cloud',
            status: threadStatus,
            lastUpdatedAt: Date.now(),
            windowId: 1,
          }],
        }));
        return;
      }
      if (payload.type === 'sendMessage') {
        sendRequests.push(payload);
        if (sendRequests.length === 1) {
          // Turn 1 starts running with initial user bubble + tool call
          threadStatus = 'running';
          cursorSeq += 1;
          messages.push(
            { id: 'u1', header: { bubbleId: 'u1', type: 1 }, body: { type: 1, text: String(payload.text), createdAt: '2026-12-15T05:00:00.000Z' } },
            {
              id: 't1',
              header: { bubbleId: 't1', type: 2 },
              body: {
                type: 2,
                text: '',
                createdAt: '2026-12-15T05:00:01.000Z',
                toolFormerData: { name: 'run_terminal_command_v2', status: 'running', params: JSON.stringify({ command: 'sleep 10' }) },
              },
            },
          );
          res.end(JSON.stringify({ status: 'submitted', threadId, threadTitle: 'Cursor Project E2E', windowId: 1 }));
          notifyWaiters();
          return;
        }
        // Turn 2: Mid-turn direct steer appends optimistic type:1 bubble (createdAt initially empty)
        // and shortly thereafter produces the steered SendMessage completion.
        cursorSeq += 1;
        messages.push({
          id: 'u2-steer',
          header: { bubbleId: 'u2-steer', type: 1 },
          body: { type: 1, text: String(payload.text), createdAt: '' },
        });
        notifyWaiters();
        setTimeout(() => {
          // Backfill createdAt on optimistic user bubble AND deliver steered SendMessage reply
          messages[messages.length - 1] = {
            id: 'u2-steer',
            header: { bubbleId: 'u2-steer', type: 1 },
            body: { type: 1, text: String(payload.text), createdAt: '2026-12-15T05:00:03.000Z' },
          };
          messages.push(sendMessageBubble('a2-steer', 'STEER_DIRECT_OK_CI', '2026-12-15T05:00:04.000Z'));
          threadStatus = 'completed';
          cursorSeq += 1;
          notifyWaiters();
        }, 60);
        res.end(JSON.stringify({ status: 'steered', threadId, threadTitle: 'Cursor Project E2E', windowId: 1 }));
        return;
      }
      if (payload.type === 'readThreadEvents') {
        const after = Number(payload.after) || 0;
        const timeoutMs = Math.min(200, Math.max(0, Number(payload.timeoutMs) || 0));
        const respond = () => {
          res.end(JSON.stringify({
            cursor: cursorSeq,
            events: cursorSeq > after ? [{
              sequence: cursorSeq,
              type: 'snapshot',
              threadId,
              status: threadStatus,
              timestamp: Date.now(),
              snapshot: {
                status: threadStatus,
                source: 'cloud',
                messages: structuredClone(messages),
              },
            }] : [],
          }));
        };
        if (cursorSeq > after || timeoutMs === 0) {
          respond();
          return;
        }
        let timer: NodeJS.Timeout | undefined;
        const wake = () => {
          if (timer) clearTimeout(timer);
          waiters.delete(wake);
          respond();
        };
        waiters.add(wake);
        timer = setTimeout(wake, timeoutMs);
        return;
      }
      res.end(JSON.stringify({ status: 'error', message: `unexpected request ${String(payload.type)}` }));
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
    userDataDir: cursorDataDir,
    createdAt: Date.now(),
  }), { mode: 0o600 });

  const store = initBridgeTestContext({
    llm: {
      streamChat: (params) => streamCursorDesktop(params),
    },
  });

  const session = store.createSession('Cursor Project E2E', 'auto', undefined, root);
  store.updateSession(session.id, {
    runtime: { activeRuntime: 'cursor', cursor: { provider: 'tmux', transport: 'desktop', sessionId: threadId } },
  });
  const address = { channelType: 'feishu', chatId: 'cursor-project-steer-e2e' };
  store.upsertChannelChat({ ...address, bridgeSessionId: session.id });
  const adapter = new RecordingAdapter();
  registerAdapter(adapter);
  const reactions: Array<{ messageId: string; emoji: string }> = [];
  (adapter as unknown as { addMessageReaction: (messageId: string, emoji: string) => Promise<void> }).addMessageReaction = async (messageId, emoji) => {
    reactions.push({ messageId, emoji });
  };

  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    manager.resetStateForTests();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  // 1. Verify Cloud/Projects session resolves via cursor mirror source (prevents dangling-thread cleanup)
  const mirrorLookup = createCursorMirrorJsonlSource().findByThreadId(threadId);
  assert.ok(mirrorLookup, 'Cloud/Projects thread must resolve in createCursorMirrorJsonlSource().findByThreadId');
  assert.equal(mirrorLookup.threadId, threadId);

  // 2. Start Turn 1
  const turn1Promise = manager.handleMessage(adapter, {
    address,
    text: 'run a long project check',
    messageId: 'msg-turn-1',
    timestamp: Date.now(),
  });

  // Wait until Turn 1 has submitted to Desktop Bridge and is actively running
  for (let i = 0; i < 100 && sendRequests.length < 1; i += 1) {
    await delay(15);
  }
  assert.equal(sendRequests.length, 1);

  // 3. Send mid-turn Steer #2 while Turn 1 is still running
  const steerMsg = {
    address,
    text: 'change direction and reply STEER_DIRECT_OK_CI',
    messageId: 'msg-steer-2',
    timestamp: Date.now(),
  };
  assert.equal(manager.shouldBypassSessionLock(steerMsg), true, 'steer message must bypass active turn lock');
  await manager.handleMessage(adapter, steerMsg);

  // 4. Wait for the original stream to seamlessly hand over to the steered turn and complete
  await turn1Promise;

  assert.equal(sendRequests.length, 2, 'must send initial prompt + mid-turn steer');
  assert.equal(sendRequests[1]?.delivery, 'steer');
  assert.equal(sendRequests[1]?.threadId, threadId);
  assert.ok(
    reactions.some((r) => r.messageId === 'msg-steer-2' && r.emoji === 'Get'),
    'steered Feishu message must receive Get reaction',
  );
  assert.equal(
    adapter.sent.some((m) => /未确认即时插入|仍在排队/.test(m.text)),
    false,
    'direct-steered Cloud/Projects turn must not emit false fallback warning',
  );
  assert.ok(
    adapter.sent.some((m) => m.text.includes('STEER_DIRECT_OK_CI')),
    `final Feishu output must include steered reply, got: ${JSON.stringify(adapter.sent.map((m) => m.text))}`,
  );
  // Ensure bound thread stayed intact after turn completion
  assert.equal(store.getSession(session.id)?.runtime?.cursor?.sessionId, threadId);
});

it('Local Cursor 3.34 chunked SQLite session: mid-turn steer hands over stream cleanly without early Turn 1 cutoff', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codelark-cursor-local-steer-'));
  const bridgeDir = path.join(root, 'desktop-bridge');
  const userDir = path.join(root, 'cursor-user');
  const globalDir = path.join(userDir, 'globalStorage');
  fs.mkdirSync(bridgeDir, { mode: 0o700, recursive: true });
  fs.mkdirSync(globalDir, { recursive: true });

  const threadId = '33333333-3333-4333-8333-333333333333';
  const dbPath = path.join(globalDir, 'state.vscdb');
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT)');
  db.exec('CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value TEXT)');
  db.exec('CREATE TABLE composerHeaders (composerId TEXT PRIMARY KEY, workspaceId TEXT, createdAt INTEGER, lastUpdatedAt INTEGER, isArchived INTEGER, isSubagent INTEGER, value TEXT)');
  db.prepare('INSERT INTO composerHeaders VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    threadId, 'ws-1', Date.now() - 60_000, Date.now(), 0, 0,
    JSON.stringify({ name: 'Local 3.34 Repo', workspaceIdentifier: { uri: { fsPath: root } } }),
  );

  const writeChunkedState = (status: string, headers: Array<{ bubbleId: string; type: number; createdAt: string }>, bubbles: Record<string, Record<string, unknown>>) => {
    db.prepare('INSERT OR REPLACE INTO cursorDiskKV VALUES (?, ?)').run(`composerData:${threadId}`, JSON.stringify({
      _v: 18,
      status,
      lastUpdatedAt: Date.now(),
      headerLog: { chunkCount: 1, chunkSize: 256, totalHeaders: headers.length },
      fullConversationHeadersOnly: [],
    }));
    db.prepare('INSERT OR REPLACE INTO cursorDiskKV VALUES (?, ?)').run(`composerConvHeaders:${threadId}:000000`, JSON.stringify(headers));
    for (const [bid, body] of Object.entries(bubbles)) {
      db.prepare('INSERT OR REPLACE INTO cursorDiskKV VALUES (?, ?)').run(`bubbleId:${threadId}:${bid}`, JSON.stringify(body));
    }
  };

  writeChunkedState(
    'completed',
    [
      { bubbleId: 'u0', type: 1, createdAt: '2026-12-15T06:00:00.000Z' },
      { bubbleId: 'a0', type: 2, createdAt: '2026-12-15T06:00:01.000Z' },
    ],
    {
      u0: { type: 1, text: 'baseline', createdAt: '2026-12-15T06:00:00.000Z' },
      a0: { type: 2, text: 'baseline ok', createdAt: '2026-12-15T06:00:01.000Z' },
    },
  );

  let threadStatus: 'completed' | 'running' = 'completed';
  const sendRequests: Array<Record<string, unknown>> = [];
  const socketPath = makeBridgeSocketPath(root);
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const payload = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      res.setHeader('content-type', 'application/json');
      if (payload.type === 'listThreads') {
        res.end(JSON.stringify({
          threads: [{ id: threadId, title: 'Local 3.34 Repo', source: 'local', status: threadStatus, lastUpdatedAt: Date.now(), windowId: 1 }],
        }));
        return;
      }
      if (payload.type === 'readThreadEvents') {
        res.end(JSON.stringify({ cursor: Number(payload.after) || 0, events: [] }));
        return;
      }
      if (payload.type === 'sendMessage') {
        sendRequests.push(payload);
        if (sendRequests.length === 1) {
          threadStatus = 'running';
          writeChunkedState(
            'generating',
            [
              { bubbleId: 'u0', type: 1, createdAt: '2026-12-15T06:00:00.000Z' },
              { bubbleId: 'a0', type: 2, createdAt: '2026-12-15T06:00:01.000Z' },
              { bubbleId: 'u1', type: 1, createdAt: '2026-12-15T06:10:00.000Z' },
            ],
            {
              u1: { type: 1, text: String(payload.text), createdAt: '2026-12-15T06:10:00.000Z' },
            },
          );
          res.end(JSON.stringify({ status: 'submitted', threadId, threadTitle: 'Local 3.34 Repo', windowId: 1 }));
          return;
        }
        // Steer #2 appends u2 + completes with steered reply
        writeChunkedState(
          'completed',
          [
            { bubbleId: 'u0', type: 1, createdAt: '2026-12-15T06:00:00.000Z' },
            { bubbleId: 'a0', type: 2, createdAt: '2026-12-15T06:00:01.000Z' },
            { bubbleId: 'u1', type: 1, createdAt: '2026-12-15T06:10:00.000Z' },
            { bubbleId: 'u2', type: 1, createdAt: '2026-12-15T06:10:02.000Z' },
            { bubbleId: 'a2', type: 2, createdAt: '2026-12-15T06:10:03.000Z' },
          ],
          {
            u2: { type: 1, text: String(payload.text), createdAt: '2026-12-15T06:10:02.000Z' },
            a2: { type: 2, text: 'LOCAL_334_STEER_OK', createdAt: '2026-12-15T06:10:03.000Z' },
          },
        );
        threadStatus = 'completed';
        res.end(JSON.stringify({
          status: 'steered',
          threadId,
          threadTitle: 'Local 3.34 Repo',
          windowId: 1,
          requestedDelivery: 'steer',
          actualDelivery: 'steer',
        }));
        return;
      }
      res.end(JSON.stringify({ status: 'error', message: `unexpected ${String(payload.type)}` }));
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
    CODELARK_CURSOR_DESKTOP_POLL_INTERVAL_MS: process.env.CODELARK_CURSOR_DESKTOP_POLL_INTERVAL_MS,
  };
  process.env.CURSOR_DESKTOP_BRIDGE_DIR = bridgeDir;
  process.env.CURSOR_DESKTOP_USER_DIR = userDir;
  process.env.CODELARK_CURSOR_DESKTOP_POLL_INTERVAL_MS = '80';

  const store = initBridgeTestContext({
    llm: { streamChat: (params) => streamCursorDesktop(params) },
  });
  const session = store.createSession('Local 3.34 Steer E2E', 'auto', undefined, root);
  store.updateSession(session.id, {
    runtime: { activeRuntime: 'cursor', cursor: { provider: 'tmux', transport: 'desktop', sessionId: threadId } },
  });
  const address = { channelType: 'feishu', chatId: 'cursor-local-334-steer' };
  store.upsertChannelChat({ ...address, bridgeSessionId: session.id });
  const adapter = new RecordingAdapter();
  registerAdapter(adapter);

  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
    manager.resetStateForTests();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  const turn1Promise = manager.handleMessage(adapter, {
    address,
    text: 'start local repo analysis',
    messageId: 'local-msg-1',
    timestamp: Date.now(),
  });
  for (let i = 0; i < 100 && sendRequests.length < 1; i += 1) await delay(20);
  await delay(150);
  assert.equal(sendRequests.length, 1);

  await manager.handleMessage(adapter, {
    address,
    text: 'steer to LOCAL_334_STEER_OK',
    messageId: 'local-steer-2',
    timestamp: Date.now(),
  });
  await turn1Promise;

  assert.equal(sendRequests.length, 2);
  assert.equal(sendRequests[1]?.delivery, 'steer');
  assert.ok(
    adapter.sent.some((m) => m.text.includes('LOCAL_334_STEER_OK')),
    `expected LOCAL_334_STEER_OK in Feishu output, got: ${JSON.stringify(adapter.sent.map((m) => m.text))}`,
  );
});

it('Cursor Projects (bc-*): cold baseline fallback & early /stop before targetTurnId exit cleanly without hanging', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codelark-cursor-early-stop-'));
  const bridgeDir = path.join(root, 'desktop-bridge');
  const userDir = path.join(root, 'cursor-user');
  const globalDir = path.join(userDir, 'globalStorage');
  fs.mkdirSync(bridgeDir, { mode: 0o700, recursive: true });
  fs.mkdirSync(globalDir, { recursive: true });

  const threadId = 'bc-44444444-4444-4444-8444-444444444444';
  const dbPath = path.join(globalDir, 'state.vscdb');
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT)');
  db.exec('CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value TEXT)');
  db.prepare('INSERT INTO ItemTable VALUES (?, ?)').run(
    `cloudAgentRepository.agents.${threadId}`,
    JSON.stringify({ bcId: threadId, name: 'Early Stop Project', updatedAtMs: Date.now() }),
  );
  db.close();

  const token = 'c'.repeat(64);
  const socketPath = makeBridgeSocketPath(root);
  let readCalls = 0;
  let stopCalled = 0;
  const state = { threadStatus: 'idle' as 'idle' | 'running' | 'completed' };
  const events: Array<{ sequence: number; type: string; threadId: string; timestamp: number; status: string; snapshot?: unknown }> = [];

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const payload = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        type: string;
        threadId?: string;
        after?: number;
      };
      res.setHeader('content-type', 'application/json');
      if (payload.type === 'listThreads') {
        res.end(JSON.stringify({
          threads: [{ id: threadId, title: 'Early Stop Project', source: 'cloud', status: state.threadStatus, lastUpdatedAt: Date.now(), windowId: 1 }],
        }));
        return;
      }
      if (payload.type === 'readThreadEvents') {
        readCalls += 1;
        // First baseline probe fails transiently (simulating cold agent not yet loaded)
        if (readCalls === 1) {
          res.statusCode = 503;
          res.end(JSON.stringify({ error: 'cold agent unavailable' }));
          return;
        }
        const after = payload.after ?? 0;
        const nextEvents = events.filter((e) => e.sequence > after);
        res.end(JSON.stringify({ status: 'ok', cursor: events.at(-1)?.sequence ?? after, events: nextEvents }));
        return;
      }
      if (payload.type === 'sendMessage') {
        state.threadStatus = 'running';
        // Push running status without any new user bubble yet (pre-targetTurnId window)
        events.push({
          sequence: events.length + 1,
          type: 'snapshot',
          threadId,
          timestamp: Date.now(),
          status: 'running',
          snapshot: { status: 'running', messages: [] },
        });
        res.end(JSON.stringify({ status: 'submitted', threadId, windowId: 1, threadTitle: 'Early Stop Project', actualDelivery: 'submitted' }));
        return;
      }
      if (payload.type === 'stopThread') {
        stopCalled += 1;
        state.threadStatus = 'idle';
        events.push({
          sequence: events.length + 1,
          type: 'stopped',
          threadId,
          timestamp: Date.now(),
          status: 'idle',
        });
        res.end(JSON.stringify({ status: 'interrupt-requested', threadId, windowId: 1 }));
        return;
      }
      res.statusCode = 400;
      res.end('{}');
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => resolve());
  });
  const prevEnv = {
    CURSOR_DESKTOP_BRIDGE_DIR: process.env.CURSOR_DESKTOP_BRIDGE_DIR,
    CURSOR_DESKTOP_USER_DATA_DIR: process.env.CURSOR_DESKTOP_USER_DATA_DIR,
    CODELARK_HOME: process.env.CODELARK_HOME,
  };
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    manager.resetStateForTests();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  fs.writeFileSync(path.join(bridgeDir, 'instance.json'), JSON.stringify({
    protocolVersion: 4,
    pid: process.pid,
    socketPath,
    token,
    appName: 'Cursor',
    appVersion: '3.34.23',
    userDataDir: userDir,
    createdAt: Date.now(),
  }), { mode: 0o600 });

  process.env.CURSOR_DESKTOP_BRIDGE_DIR = bridgeDir;
  process.env.CURSOR_DESKTOP_USER_DATA_DIR = userDir;
  process.env.CODELARK_HOME = path.join(root, 'codelark-home');

  manager.resetStateForTests();
  const store = initBridgeTestContext({
    llm: {
      streamChat: (params) => streamCursorDesktop(params),
    },
  });
  const session = store.createSession('Early Stop', 'auto', undefined, root);
  store.updateSession(session.id, {
    runtime: { activeRuntime: 'cursor', cursor: { provider: 'tmux', transport: 'desktop', sessionId: threadId } },
  });
  const address = { channelType: 'feishu' as const, chatId: 'oc_early_stop_project' };
  store.upsertChannelChat({ ...address, bridgeSessionId: session.id });
  const adapter = new RecordingAdapter();
  registerAdapter(adapter);

  const startedAt = Date.now();
  const runPromise = manager.handleMessage(adapter, {
    address,
    text: 'start a slow cloud project task',
    messageId: 'msg-early-stop-1',
    timestamp: Date.now(),
  });
  for (let i = 0; i < 100 && state.threadStatus !== 'running'; i += 1) await delay(20);
  assert.equal(state.threadStatus, 'running');

  // Issue /stop BEFORE targetTurnId ever appears in a snapshot
  await manager.handleMessage(adapter, {
    address,
    text: '/stop',
    messageId: 'msg-early-stop-cmd',
    timestamp: Date.now(),
  });

  await runPromise;
  const elapsedMs = Date.now() - startedAt;
  assert.equal(stopCalled, 1, 'stopThread must have been sent to Cursor Desktop');
  assert.ok(readCalls >= 2, `must have entered pollDesktopBridgeEvents after cold baseline failure, got readCalls=${readCalls}`);
  assert.equal(
    adapter.sent.some((m) => m.text.includes('无效发送结果') || m.text.includes('Error')),
    false,
    `early /stop must not fail with transport errors, got: ${JSON.stringify(adapter.sent.map((m) => m.text))}`,
  );
  assert.ok(elapsedMs < 10_000, `early /stop must exit promptly without 30s/120s hang, took ${elapsedMs}ms`);
});
