import '../../../setup/test-setup.js';

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { afterEach, describe, it } from 'node:test';

import { buildCommandCallbackData, parseCommandCallbackData } from '../../../../bridge/command/callbacks.js';
import { handleBridgeCommand as handleBridgeCommandWithoutDeliveryWait } from '../../../../bridge/command/index.js';
import { initBridgeContext } from '../../../../bridge/host/context.js';
import { _testOnly as bridgeManagerTestOnly } from '../../../../bridge/host/manager.js';
import { _testOnlyWaitForDeliveryQueuesForTests } from '../../../../channels/delivery/deliver.js';
import { createConfigService } from '../../../../configuration/service.js';
import { CODELARK_HOME } from '../../../../configuration/paths.js';
import type { OutboundRichCard } from '../../../../domain/index.js';
import { getSessionAcpAgentId, getSessionActiveRuntime } from '../../../../domain/session-runtime.js';
import { handleUiAcpAgentsRoute } from '../../../../operator-ui/routes/acp-agents.js';
import { handleUiConfigRoute } from '../../../../operator-ui/routes/config.js';
import { acpAgentsRegistryPath, getRegisteredAcpAgent } from '../../../../runtime/acp/registry.js';
import { JsonFileStore } from '../../../../storage/json-store.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeProbeableAgentScript(dir: string): string {
  const scriptPath = path.join(dir, 'probe-agent.mjs');
  fs.writeFileSync(
    scriptPath,
    `#!/usr/bin/env node
import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (raw) => {
  const line = raw.trim();
  if (!line) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const { id, method } = msg;
  if (!method) return;
  if (method === 'initialize') {
    if (process.env.PROBE_TEST_TOKEN) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: {
        code: -32001, message: 'Invalid credential: ' + process.env.PROBE_TEST_TOKEN,
      } }) + '\\n');
      return;
    }
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'probe-acp-cli', version: '2.0.0', title: 'Probe ACP CLI' },
        agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } },
      },
    }) + '\\n');
    return;
  }
  if (method === 'session/new') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id,
      result: {
        sessionId: 'probe-sess-1',
        configOptions: [{ id: 'model', category: 'model', currentValue: 'probe-v2', options: [{ value: 'probe-v2' }] }],
      },
    }) + '\\n');
    return;
  }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: {} }) + '\\n');
});
`,
    { encoding: 'utf-8', mode: 0o755 },
  );
  return scriptPath;
}

function createResponse(): ServerResponse & { body: string; statusCodeWritten?: number } {
  return {
    body: '',
    writeHead(statusCode: number) {
      this.statusCodeWritten = statusCode;
      return this;
    },
    end(chunk?: unknown) {
      if (typeof chunk === 'string') this.body += chunk;
      else if (chunk instanceof Uint8Array) this.body += Buffer.from(chunk).toString('utf-8');
      return this;
    },
  } as ServerResponse & { body: string; statusCodeWritten?: number };
}

function createJsonRequest(method: string, body: unknown): IncomingMessage {
  const chunks = [Buffer.from(JSON.stringify(body))];
  return {
    method,
    async *[Symbol.asyncIterator]() {
      yield* chunks;
    },
  } as IncomingMessage;
}

async function handleBridgeCommand(...args: Parameters<typeof handleBridgeCommandWithoutDeliveryWait>) {
  const result = await handleBridgeCommandWithoutDeliveryWait(...args);
  await _testOnlyWaitForDeliveryQueuesForTests(args[0]);
  return result;
}

function initCleanStore() {
  bridgeManagerTestOnly.resetStateForTests();
  const registryPath = acpAgentsRegistryPath(CODELARK_HOME);
  if (fs.existsSync(registryPath)) fs.rmSync(registryPath, { force: true });

  const dataDir = path.join(CODELARK_HOME, 'data');
  if (fs.existsSync(dataDir)) fs.rmSync(dataDir, { recursive: true, force: true });
  const service = createConfigService({ migrate: false });
  service.replace({ kind: 'home' }, {
    schemaVersion: 2,
    runtime: { agent: 'codex' },
    bridge: { defaultWorkspace: CODELARK_HOME, uiAllowLan: false, uiAccessToken: '' },
  });
  const settings = new Map<string, string>([
    ['bridge_default_work_dir', CODELARK_HOME],
    ['runtime_agent', 'codex'],
  ]);
  const store = new JsonFileStore(settings, { dynamicSettings: true });
  initBridgeContext({
    store,
    llm: {
      streamChat() {
        return new ReadableStream({
          start(controller) {
            controller.close();
          },
        });
      },
    },
    permissions: { resolvePendingPermission: () => false },
    lifecycle: {},
  });
  return store;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('/acp centralized commands, /runtime <id>, /runtime agy, and Operator UI ACP routes', () => {
  it('supports /acp add one-liner, /acp edit masked env preservation, /runtime <id> independent sessions, and /acp rm', async () => {
    const store = initCleanStore();
    const sent: Array<{ text?: string; richCard?: OutboundRichCard }> = [];
    const adapter = {
      channelType: 'feishu',
      provider: 'feishu',
      send: async (message: { text?: string; richCard?: OutboundRichCard }) => {
        sent.push({ text: message.text || '', richCard: message.richCard });
        return { ok: true, messageId: `msg-${sent.length}` };
      },
    } as any;
    const address = { channelType: 'feishu', chatId: 'chat-acp-cmd-test' };
    const deps = {
      getActiveTask: () => undefined,
      diagnoseSessionHealth: async () => null,
      diagnoseAllActiveSessions: async () => [],
    };

    const scriptDir = makeTempDir('clk-acp cmd-script-');
    const agentScript = writeProbeableAgentScript(scriptDir);

    // 1. `/acp` shows empty list card + add button
    await handleBridgeCommand(adapter, { address, text: '/acp', messageId: 'm1' } as any, '/acp', deps);
    assert.match(sent.at(-1)?.text || '', /ACP 框架中心/);
    assert.equal(sent.at(-1)?.richCard?.actions?.[0]?.[0]?.text, '新增 ACP 框架');

    // 2. `/acp add` one-liner with args, env, --concurrent, --auto-allow
    const addCmd = `/acp add my-opencode '${process.execPath}' '${agentScript}' API_KEY=sk-top-secret-9999 --concurrent --auto-allow`;
    await handleBridgeCommand(adapter, { address, text: addCmd, messageId: 'm2' } as any, addCmd, deps);
    const addReply = sent.at(-1)?.text || '';
    assert.match(addReply, /已注册并探测 ACP 框架/);
    assert.match(addReply, /my-opencode/);
    assert.doesNotMatch(addReply, /sk-top-secret-9999/);
    assert.match(addReply, /sk-\*\*\*999/);

    // 3. `/acp add` second agent and verify `/runtime <id>` maintains independent session per acp agent
    const addSecond = `/acp add doubao-custom '${process.execPath}' '${agentScript}' TOKEN=tok-abc-1234 --stdin-pipe`;
    await handleBridgeCommand(adapter, { address, text: addSecond, messageId: 'm3' } as any, addSecond, deps);

    await handleBridgeCommand(adapter, { address, text: '/runtime my-opencode', messageId: 'm4' } as any, '/runtime my-opencode', deps);
    const binding1 = store.getChannelChat('feishu', 'chat-acp-cmd-test')!;
    const session1 = store.getSession(binding1.bridgeSessionId)!;
    assert.equal(getSessionActiveRuntime(session1), 'acp');
    assert.equal(getSessionAcpAgentId(session1), 'my-opencode');

    await handleBridgeCommand(adapter, { address, text: '/runtime doubao-custom', messageId: 'm5' } as any, '/runtime doubao-custom', deps);
    const binding2 = store.getChannelChat('feishu', 'chat-acp-cmd-test')!;
    const session2 = store.getSession(binding2.bridgeSessionId)!;
    assert.equal(getSessionActiveRuntime(session2), 'acp');
    assert.equal(getSessionAcpAgentId(session2), 'doubao-custom');
    assert.notEqual(session1.id, session2.id);

    // Switching back to my-opencode reuses session1
    await handleBridgeCommand(adapter, { address, text: '/runtime my-opencode', messageId: 'm6' } as any, '/runtime my-opencode', deps);
    assert.equal(store.getChannelChat('feishu', 'chat-acp-cmd-test')?.bridgeSessionId, session1.id);

    // 4. `/runtime agy` switches cleanly to Antigravity built-in runtime
    await handleBridgeCommand(adapter, { address, text: '/runtime agy', messageId: 'm7' } as any, '/runtime agy', deps);
    const agyBinding = store.getChannelChat('feishu', 'chat-acp-cmd-test')!;
    const agySession = store.getSession(agyBinding.bridgeSessionId)!;
    assert.equal(getSessionActiveRuntime(agySession), 'agy');

    // 5. `/acp edit my-opencode` + `/acp save` preserves masked secret
    await handleBridgeCommand(adapter, { address, text: '/acp edit my-opencode', messageId: 'm8' } as any, '/acp edit my-opencode', deps);
    const editCard = sent.at(-1)?.richCard;
    assert.equal(editCard?.title, '编辑 ACP 框架：my-opencode');
    const parsedSubmit = editCard?.form?.submitCallbackData
      ? parseCommandCallbackData(editCard.form.submitCallbackData)
      : null;
    assert.equal(parsedSubmit?.commandText, '/acp save');
    const envField = editCard?.form?.extraInputs?.find((i) => i.formName === 'acp_env');
    assert.match(envField?.defaultValue || '', /API_KEY=sk-\*\*\*999/);

    await handleBridgeCommand(
      adapter,
      {
        address,
        text: '/acp save',
        callbackData: buildCommandCallbackData('/acp save'),
        messageId: 'm9',
        raw: {
          event: {
            action: {
              form_value: {
                acp_id: 'my-opencode',
                acp_name: 'My OpenCode Updated',
                acp_command: process.execPath,
                acp_args: `'${agentScript}'`,
                acp_approval: 'prompt',
                acp_steer: 'concurrent_prompt',
                acp_env: envField?.defaultValue || '',
              },
            },
          },
        },
      } as any,
      '/acp save',
      deps,
    );
    assert.match(sent.at(-1)?.text || '', /已更新并探测 ACP 框架/);
    assert.equal(getRegisteredAcpAgent('my-opencode')?.env.API_KEY, 'sk-top-secret-9999');

    // 6. `/yolo on` and `/mode` work for dynamic ACP runtime
    await handleBridgeCommand(adapter, { address, text: '/runtime my-opencode', messageId: 'm10a' } as any, '/runtime my-opencode', deps);
    await handleBridgeCommand(adapter, { address, text: '/yolo on', messageId: 'm10b' } as any, '/yolo on', deps);
    assert.match(sent.at(-1)?.text || '', /已更新 ACP 模式/);
    assert.match(sent.at(-1)?.text || '', /yolo/);
    await handleBridgeCommand(adapter, { address, text: '/mode normal', messageId: 'm10c' } as any, '/mode normal', deps);
    assert.match(sent.at(-1)?.text || '', /normal/);
    await handleBridgeCommand(adapter, { address, text: '/mode auto_allow', messageId: 'm10d' } as any, '/mode auto_allow', deps);
    assert.match(sent.at(-1)?.text || '', /yolo/);

    // 7. `/acp rm doubao-custom` removes it
    await handleBridgeCommand(adapter, { address, text: '/acp rm doubao-custom', messageId: 'm10' } as any, '/acp rm doubao-custom', deps);
    assert.match(sent.at(-1)?.text || '', /已移除 ACP 框架/);
  });

  it('serves /api/acp-agents CRUD + probe and /api/config agy/acp defaults via Operator UI routes', async () => {
    const home = makeTempDir('clk-ui-acp-home-');
    const scriptDir = makeTempDir('clk-ui-acp-script-');
    const agentScript = writeProbeableAgentScript(scriptDir);

    // POST /api/acp-agents (create + probe)
    const createRes = createResponse();
    const handledCreate = await handleUiAcpAgentsRoute({
      request: createJsonRequest('POST', {
        id: 'agy-custom',
        name: 'Custom Agy',
        command: process.execPath,
        args: [agentScript],
        env: { GEMINI_API_KEY: 'AIzaSecret123456' },
        approvalPolicy: 'prompt',
        steerStrategy: 'concurrent_prompt',
        probeOnSave: true,
      }),
      response: createRes,
      url: new URL('http://127.0.0.1:3000/api/acp-agents'),
      home,
    });
    assert.equal(handledCreate, true);
    assert.equal(createRes.statusCodeWritten, 200);
    const createdJson = JSON.parse(createRes.body);
    assert.equal(createdJson.ok, true);
    assert.equal(createdJson.probe.ok, true);
    assert.match(createdJson.agent.env.GEMINI_API_KEY, /\*\*\*/);
    assert.doesNotMatch(createRes.body, /AIzaSecret123456/);

    // GET /api/acp-agents
    const listRes = createResponse();
    await handleUiAcpAgentsRoute({
      request: { method: 'GET' } as IncomingMessage,
      response: listRes,
      url: new URL('http://127.0.0.1:3000/api/acp-agents'),
      home,
    });
    const listJson = JSON.parse(listRes.body);
    assert.equal(listJson.agents.length, 1);
    assert.ok(listJson.presets.length >= 6);

    // POST /api/acp-agents/probe
    const probeRes = createResponse();
    await handleUiAcpAgentsRoute({
      request: createJsonRequest('POST', { id: 'agy-custom' }),
      response: probeRes,
      url: new URL('http://127.0.0.1:3000/api/acp-agents/probe'),
      home,
    });
    const probeJson = JSON.parse(probeRes.body);
    assert.equal(probeJson.probe.ok, true);

    const failedProbe = createResponse();
    await handleUiAcpAgentsRoute({
      request: createJsonRequest('POST', { id: 'agy-custom', env: { PROBE_TEST_TOKEN: 'fixture-token-4719' } }),
      response: failedProbe,
      url: new URL('http://127.0.0.1:3000/api/acp-agents/probe'),
      home,
    });
    assert.equal(JSON.parse(failedProbe.body).probe.ok, false);
    assert.match(failedProbe.body, /Invalid credential/);
    assert.doesNotMatch(failedProbe.body, /fixture-token-4719/);
    assert.doesNotMatch(getRegisteredAcpAgent('agy-custom', { home })!.probeSnapshot!.error!, /fixture-token-4719/);

    // PUT /api/acp-agents/agy-custom
    const putRes = createResponse();
    await handleUiAcpAgentsRoute({
      request: createJsonRequest('PUT', {
        name: 'Custom Agy Updated',
        command: process.execPath,
        args: [agentScript],
        env: { GEMINI_API_KEY: createdJson.agent.env.GEMINI_API_KEY },
        probeOnSave: false,
      }),
      response: putRes,
      url: new URL('http://127.0.0.1:3000/api/acp-agents/agy-custom'),
      home,
    });
    assert.equal(putRes.statusCodeWritten, 200);
    assert.equal(JSON.parse(putRes.body).agent.name, 'Custom Agy Updated');

    // DELETE /api/acp-agents/agy-custom
    const delRes = createResponse();
    await handleUiAcpAgentsRoute({
      request: { method: 'DELETE' } as IncomingMessage,
      response: delRes,
      url: new URL('http://127.0.0.1:3000/api/acp-agents/agy-custom'),
      home,
    });
    assert.equal(delRes.statusCodeWritten, 200);
    assert.equal(JSON.parse(delRes.body).agents.length, 0);

    // /api/config roundtrip with agy and acp settings
    initCleanStore();
    const cfgSaveRes = createResponse();
    await handleUiConfigRoute({
      request: createJsonRequest('POST', {
        runtime: 'agy',
        agyProvider: 'acp',
        agyDefaultModel: 'gemini-3.1-pro-high',
        agyMode: 'plan',
        agyReasoningEffort: 'high',
        acpAgentId: 'agy-custom',
        acpProvider: 'acp',
        acpDefaultModel: 'probe-v2',
        acpMode: 'yolo',
        acpReasoningEffort: 'medium',
      }),
      response: cfgSaveRes,
      url: new URL('http://127.0.0.1:3000/api/config'),
    });
    assert.equal(cfgSaveRes.statusCodeWritten, 200);
    const savedConfig = JSON.parse(cfgSaveRes.body).config;
    assert.equal(savedConfig.runtime, 'agy');
    assert.equal(savedConfig.agyDefaultModel, 'gemini-3.1-pro-high');
    assert.equal(savedConfig.agyMode, 'plan');
    assert.equal(savedConfig.acpAgentId, 'agy-custom');
    assert.equal(savedConfig.acpMode, 'yolo');
  });
});
