import '../../../setup/test-setup.js';

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { buildSetupConfig, loadSetupConfig, recommendRuntime, recommendedRuntimeChoice, runtimeChoiceToConfig } from '../../../../entrypoints/setup-wizard.js';
import { probeAcpAgent } from '../../../../runtime/acp/probe.js';
import { AgyAcpPlugin, agyModeToAcpModeId } from '../../../../runtime/agy/acp-plugin.js';
import { AgyAcpProvider } from '../../../../runtime/agy/acp-provider.js';
import { resolveAgyExecutable } from '../../../../runtime/agy/executable.js';
import { extractAgyModelsFromConfigOptions, resolveAgyModelChoice } from '../../../../runtime/agy/models.js';
import { parseAgyAcpSessionList } from '../../../../runtime/agy/session-index.js';
import { PendingPermissions } from '../../../../runtime/permission-gateway.js';
import { installFakeAgyCli } from '../../../helpers/runtime/fake-agy-cli.js';

function parseSseLines(lines: string[]): Array<{ event: string; data: unknown }> {
  const events: Array<{ event: string; data: unknown }> = [];
  for (const line of lines) {
    if (!line.startsWith('data:')) continue;
    const raw = line.slice('data:'.length).trim();
    if (!raw) continue;
    try {
      const envelope = JSON.parse(raw) as { type?: string; data?: unknown };
      const event = typeof envelope.type === 'string' ? envelope.type : 'message';
      let payload = envelope.data;
      if (typeof payload === 'string') {
        try {
          payload = JSON.parse(payload);
        } catch {
          // keep plain text payload
        }
      }
      events.push({ event, data: payload });
    } catch {
      events.push({ event: 'message', data: raw });
    }
  }
  return events;
}

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createFakeAgyCli(dir: string): string {
  return installFakeAgyCli(dir, `
const readline = require('node:readline');

const argv = process.argv.slice(2);
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let currentModel = 'gemini-3.1-pro-high';
let currentEffort = 'high';
let currentMode = 'default';

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

function options() {
  return [
    { id: 'model', category: 'model', currentValue: currentModel, options: [{ value: 'gemini-3.1-pro-high' }, { value: 'claude-sonnet-4-6' }] },
    { id: 'thought_level', category: 'thought_level', currentValue: currentEffort, options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }] },
  ];
}

rl.on('line', (raw) => {
  const line = raw.trim();
  if (!line) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const { id, method, params } = msg;
  if (!method) return;

  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'antigravity-cli', version: '1.5.30', title: 'Google Antigravity CLI' },
        agentCapabilities: { loadSession: true, sessionCapabilities: { list: {}, fork: {} } },
      },
    });
    return;
  }
  if (method === 'session/new' || method === 'session/load') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        sessionId: params?.sessionId || 'agy-sess-1',
        configOptions: options(),
        modes: { currentModeId: currentMode, availableModes: [{ id: 'default' }, { id: 'auto' }, { id: 'plan' }] },
      },
    });
    return;
  }
  if (method === 'session/set_config_option') {
    if (params?.configId === 'model') currentModel = String(params.value);
    if (params?.configId === 'thought_level') currentEffort = String(params.value);
    send({ jsonrpc: '2.0', id, result: { configOptions: options() } });
    return;
  }
  if (method === 'session/set_mode') {
    currentMode = String(params?.modeId || 'default');
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }
  if (method === 'session/prompt') {
    const sid = String(params?.sessionId || 'agy-sess-1');
    const promptText = Array.isArray(params?.prompt) ? params.prompt.map((b) => b.text || '').join('') : '';
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: 'agy:' + currentModel + ':' + currentEffort + ':' + currentMode + ':args=' + argv.join(',') + ':' + promptText,
          },
        },
      },
    });
    send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
    return;
  }
  send({ jsonrpc: '2.0', id, result: {} });
});
`);
}

async function collectSse(stream: ReadableStream<string>) {
  const reader = stream.getReader();
  let raw = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    raw += value;
  }
  return parseSseLines(raw.split('\n'));
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Antigravity (agy) ACP runtime, plugin, models, and setup wizard', () => {
  it('maps modes, normalizes models, and parses session/list payloads', () => {
    assert.equal(agyModeToAcpModeId('normal'), 'default');
    assert.equal(agyModeToAcpModeId('accept-edits'), 'accept-edits');
    assert.equal(agyModeToAcpModeId('auto'), 'auto');
    assert.equal(agyModeToAcpModeId('plan'), 'plan');
    assert.equal(agyModeToAcpModeId('yolo'), 'default');

    const models = extractAgyModelsFromConfigOptions([
      {
        id: 'model',
        category: 'model',
        currentValue: 'gemini-3.1-pro-high',
        options: [
          { value: 'gemini-3.1-pro-high', name: 'Gemini 3.1 Pro (High)' },
          { value: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' },
        ],
      },
    ]);
    assert.equal(models.length, 2);
    assert.equal(models[0]?.isDefault, true);
    assert.equal(resolveAgyModelChoice('sonnet', models)?.id, 'claude-sonnet-4-6');

    const sessions = parseAgyAcpSessionList({
      sessions: [
        { sessionId: 's-older', cwd: '/tmp/a', title: 'Old', updatedAt: '2026-01-01T00:00:00.000Z' },
        { sessionId: 's-newer', cwd: '/tmp/b', title: 'New', updatedAt: '2026-02-01T00:00:00.000Z' },
      ],
    });
    assert.equal(sessions.length, 2);
    assert.equal(sessions[0]?.sessionId, 's-newer');
    assert.equal(sessions[0]?.originator, 'Antigravity CLI');
  });

  it('recommends and builds agy config in setup-wizard when ~/.local/bin/agy exists', () => {
    const fakeHome = makeTempDir('clk-agy-home-');
    const localBin = path.join(fakeHome, '.local', 'bin');
    fs.mkdirSync(localBin, { recursive: true });
    fs.writeFileSync(path.join(localBin, 'agy'), '#!/bin/sh\n', { mode: 0o755 });

    const rec = recommendRuntime(fakeHome);
    assert.equal(rec.runtime, 'agy');
    assert.equal(recommendedRuntimeChoice(rec), 'agy');
    assert.deepEqual(runtimeChoiceToConfig('agy'), { agent: 'agy', agy: { provider: 'acp' } });

    const codelarkHome = makeTempDir('clk-agy-cfg-home-');
    const base = loadSetupConfig(codelarkHome);
    const built = buildSetupConfig(
      base,
      { appId: 'cli_test', appSecret: 'sec_test', site: 'feishu' },
      'agy',
      '/tmp/ws',
    );
    assert.equal(built.runtime.agent, 'agy');
    assert.equal(built.runtime.agy.provider, 'acp');
  });

  it('executes AgyAcpProvider end-to-end against a stdio ACP server', async () => {
    const dir = makeTempDir('clk-agy-exec-');
    const fakeBin = createFakeAgyCli(dir);

    const plugin = new AgyAcpPlugin();
    assert.equal(plugin.steerMode, 'concurrent_prompt');

    const provider = new AgyAcpProvider(new PendingPermissions(), {
      useHost: false,
      executable: fakeBin,
    });

    try {
      const events = await collectSse(
        provider.streamChat({
          prompt: 'ping agy',
          sessionId: 'bridge-agy-1',
          workingDirectory: dir,
          model: 'claude-sonnet-4-6',
          agyMode: 'plan',
          agyReasoningEffort: 'medium',
        }),
      );

      assert.deepEqual(events.filter((e) => e.event === 'error'), []);
      const text = events.filter((e) => e.event === 'text').map((e) => String(e.data)).join('');
      assert.match(text, /agy:claude-sonnet-4-6:medium:plan:/);
      assert.match(text, /--process-per-session/);
      assert.match(text, /ping agy/);
      assert.ok(events.some((e) => e.event === 'done'));
    } finally {
      await provider.closeAllSessions();
    }
  });

  it('performs a real ACP initialize handshake with local agy CLI when installed', async (t) => {
    const originalHome = process.env.CODELARK_TEST_ORIGINAL_HOME || os.homedir();
    const exe = resolveAgyExecutable({ ...process.env, HOME: originalHome });
    if (!fs.existsSync(exe)) {
      t.skip(`Local agy binary not present at ${exe}`);
      return;
    }

    const probe = await probeAcpAgent({
      command: exe,
      args: ['acp'],
      cwd: process.cwd(),
      env: { ...process.env, HOME: originalHome },
      requestTimeoutMs: 15_000,
      deepProbe: false,
    });
    assert.equal(probe.ok, true, `real agy acp initialize failed: ${probe.error}`);
    assert.ok(probe.agentInfo, 'real agy acp should return agentInfo');
  });
});
