import '../../../setup/test-setup.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { _testOnlyCursorDesktopStatus } from '../../../../bridge/command/tmux.js';
import { JsonFileStore } from '../../../../storage/json-store.js';
import { makeBridgeSettings, resetBridgeTestState } from '../../../helpers/bridge/test-bridge-utils.js';

const THREAD_ID = '22222222-2222-4222-8222-222222222222';

function makeBridgeSocketPath(root: string, filename: string): string {
  return process.platform === 'win32'
    ? String.raw`\\.\pipe\codelark-cursor-${randomUUID()}`
    : path.join(root, filename);
}

describe('Cursor Desktop /tmux-screen status', () => {
  let root = '';
  let server: http.Server | undefined;
  const previousEnv = new Map<string, string | undefined>();

  beforeEach(async () => {
    resetBridgeTestState();
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'codelark-cursor-status-'));
    for (const name of ['CURSOR_DESKTOP_BRIDGE_DIR', 'CURSOR_CONFIG_DIR', 'CURSOR_DATA_DIR', 'CURSOR_LOGS_DIR']) {
      previousEnv.set(name, process.env[name]);
      process.env[name] = path.join(root, name.toLowerCase());
    }
    const bridgeDir = process.env.CURSOR_DESKTOP_BRIDGE_DIR!;
    const socketPath = makeBridgeSocketPath(root, 'bridge.sock');
    fs.mkdirSync(bridgeDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(bridgeDir, 0o700);
    server = http.createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        assert.equal(request.headers.authorization, `Bearer ${'b'.repeat(64)}`);
        const payload = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { type?: string };
        assert.equal(payload.type, 'listThreads');
        response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify({ threads: [{
          id: THREAD_ID.toUpperCase(),
          title: 'Visible Desktop thread',
          source: 'local',
          status: 'running',
          lastUpdatedAt: Date.now(),
          windowId: 7,
        }] }));
      });
    });
    await new Promise<void>((resolve, reject) => {
      server!.once('error', reject);
      server!.listen(socketPath, () => resolve());
    });
    fs.writeFileSync(path.join(bridgeDir, 'instance.json'), JSON.stringify({
      protocolVersion: 1,
      pid: process.pid,
      socketPath,
      token: 'b'.repeat(64),
      appName: 'Cursor',
      appVersion: 'test',
      userDataDir: root,
      createdAt: Date.now(),
    }), { mode: 0o600 });
  });

  afterEach(async () => {
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
    for (const [name, value] of previousEnv) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    previousEnv.clear();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('shows the authoritative running state without requiring a tmux session', async () => {
    const store = new JsonFileStore(makeBridgeSettings());
    const session = store.createSession('Cursor Desktop', 'default', undefined, '/tmp/cursor-desktop-status');
    store.updateSession(session.id, {
      runtime: {
        activeRuntime: 'cursor',
        cursor: { sessionId: THREAD_ID, provider: 'desktop', cwd: '/tmp/cursor-desktop-status' },
      },
    });
    const binding = store.upsertChannelChat({
      channelType: 'feishu',
      chatId: 'chat-cursor-desktop-status',
      bridgeSessionId: session.id,
    });

    const result = await _testOnlyCursorDesktopStatus.build(store.getSession(session.id)!, binding, true, 5);

    assert.match(result.text, /Cursor Desktop 后端状态/);
    assert.match(result.text, /Provider[\s\S]*tmux/);
    assert.doesNotMatch(result.text, /Provider[^\n]*desktop/);
    assert.match(result.text, /后端状态[\s\S]*running/);
    assert.match(result.text, /Visible Desktop thread/);
    assert.match(result.text, /running 来自 Cursor 客户端内部 agent\/composer store/);
    assert.match(result.text, /定时刷新[\s\S]*5s/);
    assert.match(result.statusText, /Cursor Desktop · running/);
  });

  it('shows Cloud/Projects session type, live Bridge model, and Cloud Bridge sync status for bc-* threads', async () => {
    // Rebind mock bridge to protocol v4 with a cloud bc-* thread + getThreadModels
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    const bridgeDir = process.env.CURSOR_DESKTOP_BRIDGE_DIR!;
    const socketPath = makeBridgeSocketPath(root, 'bridge-cloud.sock');
    const cloudThreadId = 'bc-99999999-9999-4999-8999-999999999999';
    server = http.createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        const payload = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { type?: string };
        response.setHeader('content-type', 'application/json');
        if (payload.type === 'listThreads') {
          response.end(JSON.stringify({ threads: [{
            id: cloudThreadId,
            title: 'Cloud Project Thread',
            source: 'cloud',
            status: 'idle',
            lastUpdatedAt: Date.now(),
            windowId: 7,
          }] }));
          return;
        }
        if (payload.type === 'getThreadModels') {
          response.end(JSON.stringify({
            status: 'models',
            threadId: cloudThreadId,
            models: [{ id: 'grok-4.7', name: 'Grok 4.7' }],
            selectedModels: ['grok-4.7'],
            running: false,
          }));
          return;
        }
        response.statusCode = 400;
        response.end('{}');
      });
    });
    await new Promise<void>((resolve, reject) => {
      server!.once('error', reject);
      server!.listen(socketPath, () => resolve());
    });
    fs.writeFileSync(path.join(bridgeDir, 'instance.json'), JSON.stringify({
      protocolVersion: 4,
      pid: process.pid,
      socketPath,
      token: 'b'.repeat(64),
      appName: 'Cursor',
      appVersion: '3.34.23',
      userDataDir: root,
      createdAt: Date.now(),
    }), { mode: 0o600 });

    const store = new JsonFileStore(makeBridgeSettings());
    const session = store.createSession('Cursor Cloud', 'default', undefined, '/tmp/cursor-cloud-status');
    store.updateSession(session.id, {
      runtime: {
        activeRuntime: 'cursor',
        cursor: { sessionId: cloudThreadId, provider: 'desktop', cwd: '/tmp/cursor-cloud-status' },
      },
    });
    const binding = store.upsertChannelChat({
      channelType: 'feishu',
      chatId: 'chat-cursor-cloud-status',
      bridgeSessionId: session.id,
    });

    const result = await _testOnlyCursorDesktopStatus.build(store.getSession(session.id)!, binding, true);

    assert.match(result.text, /会话类型[\s\S]*Cursor Cloud/);
    assert.match(result.text, /模型[\s\S]*grok-4\.7/);
    assert.match(result.text, /Transcript 末项[\s\S]*云端会话（通过 Desktop Bridge 实时同步）/);
    assert.doesNotMatch(result.text, /暂无 hook 活动/);
  });
});
