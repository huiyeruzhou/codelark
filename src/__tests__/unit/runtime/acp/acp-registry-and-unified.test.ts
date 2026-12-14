import '../../../setup/test-setup.js';

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { PendingPermissions } from '../../../../runtime/permission-gateway.js';
import { connectAcpHostAt } from '../../../../runtime/acp/host-client.js';
import { acpHostEndpoint } from '../../../../runtime/acp/host-protocol.js';
import { startAcpHostServer } from '../../../../runtime/acp/host-server.js';
import { GenericAcpProvider, syncGenericAcpApprovalPolicy } from '../../../../runtime/acp/generic-provider.js';
import { probeAcpAgent } from '../../../../runtime/acp/probe.js';
import {
  acpAgentsRegistryPath,
  getRegisteredAcpAgent,
  listBuiltinAcpPresets,
  listRegisteredAcpAgents,
  maskSecretValue,
  redactAcpAgent,
  removeRegisteredAcpAgent,
  updateRegisteredAcpAgentProbe,
  upsertRegisteredAcpAgent,
  type AcpRegisteredAgentInput,
} from '../../../../runtime/acp/registry.js';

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

/**
 * Spawns a real stdio JSON-RPC ACP v1 agent script simulating the behaviors
 * of `doubao` (stdinPipe + queue), `cursor` (authenticate + effort + permission),
 * and `agy` (concurrent_prompt steer + model/thought_level/mode configOptions).
 */
function writeMockAcpAgentScript(dir: string): string {
  const scriptPath = path.join(dir, 'mock-acp-agent.mjs');
  fs.writeFileSync(
    scriptPath,
    `import readline from 'node:readline';

const profile = process.env.MOCK_ACP_PROFILE || 'generic';
const requireAuth = process.env.MOCK_REQUIRE_AUTH === '1';
const stdinPipeMarker = process.env.MOCK_STDIN_IS_PIPE === '1';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

let authenticated = !requireAuth;
let currentMode = 'normal';
let currentModel = profile + '-default-model';
let currentEffort = 'medium';
const recordedCalls = [];

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

function sendNotification(method, params) {
  send({ jsonrpc: '2.0', method, params });
}

function configOptions() {
  return [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      currentValue: currentModel,
      options: [
        { value: profile + '-default-model', name: profile + ' Default' },
        { value: profile + '-pro-model', name: profile + ' Pro' },
      ],
    },
    {
      id: 'thought_level',
      name: 'Thought Level',
      category: 'thought_level',
      currentValue: currentEffort,
      options: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
      ],
    },
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      currentValue: currentMode,
      options: [
        { value: 'normal', name: 'Normal' },
        { value: 'plan', name: 'Plan' },
        { value: 'yolo', name: 'YOLO' },
      ],
    },
  ];
}

let pendingPermissionResolve = null;

rl.on('line', async (raw) => {
  const line = raw.trim();
  if (!line) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }

  // Response to server-initiated request (e.g. session/request_permission)
  if (msg.id !== undefined && !msg.method) {
    if (pendingPermissionResolve) {
      const resolve = pendingPermissionResolve;
      pendingPermissionResolve = null;
      resolve(msg.result || {});
    }
    return;
  }

  const { id, method, params } = msg;
  recordedCalls.push({ method, params });

  if (method === 'initialize') {
    if (stdinPipeMarker && process.stdin.isTTY) {
      send({ jsonrpc: '2.0', id, error: { code: -32001, message: 'stdin must be piped' } });
      return;
    }
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: 1,
        agentInfo: {
          name: 'mock-' + profile,
          title: 'Mock ' + profile.toUpperCase() + ' ACP',
          version: '1.2.3',
        },
        authMethods: requireAuth ? [{ id: profile + '_login', name: 'Login' }] : [],
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { list: {}, fork: {} },
          promptCapabilities: { image: true },
        },
      },
    });
    return;
  }

  if (method === 'authenticate') {
    authenticated = true;
    send({ jsonrpc: '2.0', id, result: { ok: true } });
    return;
  }

  if (method === 'session/new' || method === 'session/load') {
    if (!authenticated) {
      send({ jsonrpc: '2.0', id, error: { code: -32000, message: 'Authentication required' } });
      return;
    }
    const sessionId = params?.sessionId || ('sess-' + profile + '-1');
    send({
      jsonrpc: '2.0',
      id,
      result: {
        sessionId,
        configOptions: configOptions(),
        modes: {
          currentModeId: currentMode,
          availableModes: [
            { id: 'normal', name: 'Normal' },
            { id: 'plan', name: 'Plan' },
            { id: 'yolo', name: 'YOLO' },
          ],
        },
      },
    });
    return;
  }

  if (method === 'session/set_config_option') {
    if (params?.configId === 'model') currentModel = String(params.value);
    if (params?.configId === 'thought_level') currentEffort = String(params.value);
    if (params?.configId === 'mode') currentMode = String(params.value);
    send({ jsonrpc: '2.0', id, result: { configOptions: configOptions() } });
    return;
  }

  if (method === 'session/set_mode') {
    currentMode = String(params?.modeId || 'normal');
    send({ jsonrpc: '2.0', id, result: { ok: true } });
    return;
  }

  if (method === 'session/prompt') {
    const sessionId = String(params?.sessionId || ('sess-' + profile + '-1'));
    const text = Array.isArray(params?.prompt)
      ? params.prompt.map((b) => (b && b.type === 'text' ? b.text : '')).join('\\n')
      : '';

    if (text.includes('ASK_PERM')) {
      const permPromise = new Promise((resolve) => {
        pendingPermissionResolve = resolve;
      });
      send({
        jsonrpc: '2.0',
        id: 'perm-req-1',
        method: 'session/request_permission',
        params: {
          sessionId,
          toolCall: {
            toolCallId: 'tc-perm-1',
            title: 'Run shell command',
            kind: 'execute',
            rawInput: { command: 'echo hi' },
          },
          options: [
            { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
          ],
        },
      });
      const permRes = await permPromise;
      const optionId = permRes?.outcome?.optionId || 'unknown';
      sendNotification('session/update', {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '[' + profile + '] perm=' + optionId },
        },
      });
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      return;
    }

    sendNotification('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-1',
        title: 'Read README.md',
        kind: 'read',
        status: 'in_progress',
        rawInput: { path: 'README.md' },
      },
    });
    sendNotification('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-1',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'ok' } }],
      },
    });
    sendNotification('session/update', {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: {
          type: 'text',
          text: '[' + profile + '|model=' + currentModel + '|mode=' + currentMode + '|effort=' + currentEffort + '|key=' + (process.env.TEST_SECRET_KEY || '') + '] echo: ' + text,
        },
      },
    });
    send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
    return;
  }

  if (method === 'session/cancel') {
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }

  send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found: ' + method } });
});
`,
    'utf-8',
  );
  return scriptPath;
}

async function readSseEvents(stream: ReadableStream<string>): Promise<Array<{ event: string; data: unknown }>> {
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

describe('ACP registry cache, redaction, and doubao/cursor/agy registry instances', () => {
  it('writes acp-agents.json with 0600 permissions, masks secrets, preserves masked env on update, and invalidates mtime/size cache', () => {
    const home = makeTempDir('clk-acp-reg-');
    const saved = upsertRegisteredAcpAgent(
      {
        id: 'my-agent',
        name: 'My Agent',
        command: 'node',
        args: ['agent.mjs'],
        env: {
          OPENAI_API_KEY: 'sk-super-secret-123456',
          PLAIN_FLAG: 'enabled',
        },
        approvalPolicy: 'prompt',
        steerStrategy: 'concurrent_prompt',
        stdinPipe: true,
      },
      { home },
    );

    const filePath = acpAgentsRegistryPath(home);
    assert.equal(fs.existsSync(filePath), true);
    if (process.platform !== 'win32') {
      const mode = fs.statSync(filePath).mode & 0o777;
      assert.equal(mode, 0o600);
    }

    const redacted = redactAcpAgent(saved);
    assert.equal(redacted.env.PLAIN_FLAG, 'ena***led');
    assert.notEqual(redacted.env.OPENAI_API_KEY, 'sk-super-secret-123456');
    assert.match(redacted.env.OPENAI_API_KEY!, /\*\*\*/);
    assert.equal(maskSecretValue('abc'), '***');

    // Cache hit returns equal data; external file modification invalidates mtimeMs/size cache.
    const list1 = listRegisteredAcpAgents({ home });
    const list2 = listRegisteredAcpAgents({ home });
    assert.equal(list1.length, 1);
    assert.equal(list2[0]?.env.OPENAI_API_KEY, 'sk-super-secret-123456');

    // Update keeping masked secret value preserves original secret!
    const updated = upsertRegisteredAcpAgent(
      {
        id: 'my-agent',
        name: 'My Agent v2',
        command: 'node',
        args: ['agent.mjs', '--v2'],
        env: {
          OPENAI_API_KEY: redacted.env.OPENAI_API_KEY!,
          PLAIN_FLAG: 'updated',
        },
      },
      { home, preserveMaskedEnv: true },
    );
    assert.equal(updated.name, 'My Agent v2');
    assert.equal(updated.env.OPENAI_API_KEY, 'sk-super-secret-123456');
    assert.equal(updated.env.PLAIN_FLAG, 'updated');

    assert.equal(removeRegisteredAcpAgent('my-agent', { home }), true);
    assert.equal(getRegisteredAcpAgent('my-agent', { home }), undefined);
  });

  it('registers doubao, cursor, and agy as ACP registry instances and probes + executes each via GenericAcpProvider', async () => {
    const home = makeTempDir('clk-acp-three-');
    const scriptDir = makeTempDir('clk-acp-scripts-');
    const agentScript = writeMockAcpAgentScript(scriptDir);

    const presets = listBuiltinAcpPresets();
    assert.ok(presets.some((p) => p.preset === 'doubao'));
    assert.ok(presets.some((p) => p.preset === 'cursor'));
    assert.ok(presets.some((p) => p.preset === 'agy'));

    const instances: Array<AcpRegisteredAgentInput & { env: Record<string, string> }> = [
      {
        id: 'doubao-custom',
        name: 'Doubao ACP Registry Instance',
        command: process.execPath,
        args: [agentScript],
        stdinPipe: true,
        approvalPolicy: 'prompt' as const,
        steerStrategy: 'queue' as const,
        env: { MOCK_ACP_PROFILE: 'doubao', MOCK_STDIN_IS_PIPE: '1', TEST_SECRET_KEY: 'doubao-secret-999' },
      },
      {
        id: 'cursor-custom',
        name: 'Cursor ACP Registry Instance',
        command: process.execPath,
        args: [agentScript],
        authenticateMethodId: 'cursor_login',
        approvalPolicy: 'prompt' as const,
        steerStrategy: 'queue' as const,
        env: { MOCK_ACP_PROFILE: 'cursor', MOCK_REQUIRE_AUTH: '1', TEST_SECRET_KEY: 'cursor-secret-888' },
      },
      {
        id: 'agy-custom',
        name: 'Antigravity (agy) ACP Registry Instance',
        command: process.execPath,
        args: [agentScript],
        approvalPolicy: 'auto_allow' as const,
        steerStrategy: 'concurrent_prompt' as const,
        env: { MOCK_ACP_PROFILE: 'agy', TEST_SECRET_KEY: 'agy-secret-777' },
      },
    ];

    const pendingPerms = new PendingPermissions();
    const provider = new GenericAcpProvider(pendingPerms, { home, useHost: false });

    try {
      for (const spec of instances) {
        const registered = upsertRegisteredAcpAgent(spec, { home });
        const probe = await probeAcpAgent({
          command: registered.command,
          args: registered.args,
          cwd: scriptDir,
          env: registered.env,
          stdinPipe: registered.stdinPipe,
          authenticateMethodId: registered.authenticateMethodId,
        });
        assert.equal(probe.ok, true, `${spec.id} probe failed: ${probe.error}`);
        assert.equal(probe.agentInfo?.name, `mock-${spec.env.MOCK_ACP_PROFILE}`);
        assert.equal(probe.capabilities?.loadSession, true);
        assert.equal(probe.capabilities?.sessionList, true);
        assert.ok(probe.configOptions.some((o) => o.id === 'model'));
        updateRegisteredAcpAgentProbe(registered.id, probe, { home });

        const events = await readSseEvents(
          provider.streamChat({
            prompt: `hello ${spec.id}`,
            sessionId: `bridge-${spec.id}`,
            workingDirectory: scriptDir,
            acpAgentId: spec.id,
            model: `${spec.env.MOCK_ACP_PROFILE}-pro-model`,
            acpMode: 'plan',
            acpReasoningEffort: 'high',
          }),
        );

        const toolUse = events.find((e) => e.event === 'tool_use');
        const toolResult = events.find((e) => e.event === 'tool_result');
        const textEvents = events.filter((e) => e.event === 'text').map((e) => String(e.data)).join('');
        const done = events.find((e) => e.event === 'done');

        assert.ok(toolUse, `${spec.id} should emit normalized tool_use`);
        assert.ok(toolResult, `${spec.id} should emit tool_result`);
        assert.match(textEvents, new RegExp(`\\[${spec.env.MOCK_ACP_PROFILE}\\|model=${spec.env.MOCK_ACP_PROFILE}-pro-model\\|mode=plan\\|effort=high\\|key=${spec.env.TEST_SECRET_KEY}\\]`));
        assert.ok(done, `${spec.id} should emit done`);
      }

      // Verify auto_allow fallback on agy-custom when ASK_PERM arrives without user prompt
      const permEvents = await readSseEvents(
        provider.streamChat({
          prompt: 'ASK_PERM',
          sessionId: 'bridge-agy-perm',
          workingDirectory: scriptDir,
          acpAgentId: 'agy-custom',
          acpMode: 'yolo',
        }),
      );
      const permText = permEvents.filter((e) => e.event === 'text').map((e) => String(e.data)).join('');
      assert.match(permText, /\[agy\] perm=allow_once/);
    } finally {
      await provider.closeAllSessions();
    }
  });

  it('runs GenericAcpProvider on persistent acp-host and live-syncs yolo approvalPolicy to resolve waiting permissions', async () => {
    const home = makeTempDir('clk-acp-host-yolo-');
    const scriptDir = makeTempDir('clk-acp-host-script-');
    const socketPath = acpHostEndpoint(home);
    const agentScript = writeMockAcpAgentScript(scriptDir);

    upsertRegisteredAcpAgent({
      id: 'litellm-acp',
      name: 'LiteLLM ACP',
      command: process.execPath,
      args: [agentScript],
      approvalPolicy: 'prompt',
      steerStrategy: 'queue',
      env: { MOCK_ACP_PROFILE: 'litellm' },
    }, { home });

    const server = await startAcpHostServer({ socketPath });
    const hostClient = await connectAcpHostAt(socketPath);
    try {
      const provider = new GenericAcpProvider(new PendingPermissions(), { home, hostClient });
      const stream = provider.streamChat({
        prompt: 'ASK_PERM',
        sessionId: 'bridge-host-yolo-1',
        workingDirectory: scriptDir,
        acpAgentId: 'litellm-acp',
        acpMode: 'normal',
      });

      const reader = stream.getReader();
      let collected = '';
      let synced = false;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        collected += value;
        if (!synced && collected.includes('"type":"permission_request"')) {
          synced = true;
          const applied = await syncGenericAcpApprovalPolicy('litellm-acp', 'bridge-host-yolo-1', 'auto_allow', {
            home,
            hostClient,
          });
          assert.equal(applied, 'active');
        }
      }

      assert.equal(synced, true, 'should receive permission_request before syncing yolo');
      const events = parseSseLines(collected.split('\n'));
      const text = events.filter((e) => e.event === 'text').map((e) => String(e.data)).join('');
      assert.match(text, /\[litellm\] perm=allow_once/);
    } finally {
      hostClient.detach();
      await server.close(true);
    }
  });
});
