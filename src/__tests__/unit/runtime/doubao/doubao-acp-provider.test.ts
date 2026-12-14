import '../../../setup/test-setup.js';
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  DOUBAO_ACP_REQUEST_TIMEOUT_MS,
  DoubaoAcpProvider,
  buildDoubaoHostSessionEnsureParams,
  closeAllDoubaoAcpSessions,
  closeDoubaoAcpSession,
  doubaoModeToAcpModeId,
  getDoubaoAcpSessionActivity,
  interruptDoubaoAcpSession,
  restartDoubaoAcpSession,
} from '../../../../runtime/doubao/acp-provider.js';
import type { AcpConnection, AcpMessage } from '../../../../runtime/acp/client.js';
import {
  findBrokenDoubaoSharedProcesses,
  reclaimBrokenDoubaoSharedProcesses,
} from '../../../../runtime/doubao/service-recovery.js';
import {
  parseDoubaoModelListOutput,
  resolveDoubaoModelChoice,
} from '../../../../runtime/doubao/models.js';
import {
  clearDoubaoSessionListCacheForTests,
  findCachedDoubaoSessionById,
  getCachedDoubaoSessions,
  parseDoubaoAcpSessionList,
  seedDoubaoSessionListCacheForTests,
} from '../../../../runtime/doubao/session-index.js';
import { PendingPermissions } from '../../../../runtime/permission-gateway.js';

class FakeDoubaoAcp implements AcpConnection {
  connected = true;
  nativeId = `doubao-${randomUUID()}`;
  calls: Array<{ method: string; params: any }> = [];
  responses: Array<{ id: string | number; result: any }> = [];
  listeners = new Set<(message: AcpMessage) => void>();
  disconnectListeners = new Set<(error: Error) => void>();
  pending?: { resolve(value: any): void; reject(error: Error): void };
  onPrompt?: (params: any, index: number) => void;
  onCancel?: () => void;
  count = 0;
  currentModeId = 'default';
  configOptions: Array<Record<string, any>> = [
    {
      id: 'model',
      currentValue: 'doubao-seed-2.0-code',
      options: [
        { value: 'doubao-seed-2.0-code', name: 'Doubao Seed 2.0 Code' },
        { value: 'doubao-seed-2.0-pro', name: 'Doubao Seed 2.0 Pro' },
      ],
    },
    {
      id: 'effort',
      currentValue: 'medium',
      options: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
      ],
    },
  ];

  request<T = unknown>(method: string, params: unknown = {}): Promise<T> {
    this.calls.push({ method, params });
    if (method === 'initialize') {
      return Promise.resolve({
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } },
        authMethods: [],
      } as T);
    }
    if (method === 'session/new') {
      return Promise.resolve({
        sessionId: this.nativeId,
        modes: {
          currentModeId: this.currentModeId,
          availableModes: [
            { id: 'default', name: 'Default' },
            { id: 'plan', name: 'Plan' },
            { id: 'bypass_permissions', name: 'Bypass' },
          ],
        },
        configOptions: this.configOptions,
      } as T);
    }
    if (method === 'session/load') {
      this.nativeId = (params as any).sessionId;
      // 模拟跨进程 load 时的历史回放；provider 必须抑制，不能流向新 turn
      this.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OLD HISTORY MUST NOT REPLAY' } });
      this.update({ sessionUpdate: 'tool_call', toolCallId: 'historical-tool', kind: 'execute' });
      return Promise.resolve({
        modes: { currentModeId: this.currentModeId },
        configOptions: this.configOptions,
      } as T);
    }
    if (method === 'session/set_mode') {
      this.currentModeId = (params as any).modeId;
      return Promise.resolve({} as T);
    }
    if (method === 'session/set_config_option') {
      const { configId, value } = params as any;
      const option = this.configOptions.find((item) => item.id === configId);
      if (!option || !option.options.some((entry: any) => entry.value === value)) {
        return Promise.reject(new Error(`Invalid option ${configId}=${value}`));
      }
      option.currentValue = value;
      return Promise.resolve({ configOptions: this.configOptions } as T);
    }
    if (method === 'session/prompt') {
      assert.equal(this.pending, undefined, 'only one native prompt at a time');
      const promise = new Promise<T>((resolve, reject) => {
        this.pending = { resolve, reject };
      });
      const count = ++this.count;
      queueMicrotask(() => this.onPrompt?.(params, count));
      return promise;
    }
    return Promise.resolve({} as T);
  }

  notify(method: string, params: unknown = {}) {
    this.calls.push({ method, params });
    if (method === 'session/cancel') this.onCancel?.();
  }

  respond(id: string | number, result: unknown) {
    this.responses.push({ id, result });
  }

  reject(id: string | number, code: number, message: string) {
    this.responses.push({ id, result: { error: { code, message } } });
  }

  onMessage(listener: (message: AcpMessage) => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  onDisconnect(listener: (error: Error) => void) {
    this.disconnectListeners.add(listener);
    return () => { this.disconnectListeners.delete(listener); };
  }

  send(message: AcpMessage) {
    for (const listener of this.listeners) listener(message);
  }

  update(update: unknown) {
    this.send({ method: 'session/update', params: { sessionId: this.nativeId, update } });
  }

  end(stopReason = 'end_turn') {
    const pending = this.pending;
    this.pending = undefined;
    pending?.resolve({ stopReason });
  }

  close() {
    this.disconnect(new Error('test process exited'));
  }

  disconnect(error: Error) {
    if (!this.connected) return;
    this.connected = false;
    const pending = this.pending;
    this.pending = undefined;
    pending?.reject(error);
    for (const listener of this.disconnectListeners) listener(error);
  }
}

interface Event { type: string; data: any }

async function collect(stream: ReadableStream<string>, onEvent?: (event: Event) => void): Promise<Event[]> {
  const reader = stream.getReader();
  const events: Event[] = [];
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    for (const line of next.value.split('\n')) {
      if (!line.startsWith('data: ')) continue;
      const raw = JSON.parse(line.slice(6));
      let data: unknown = raw.data;
      try { data = JSON.parse(raw.data); } catch {}
      const event = { type: raw.type, data };
      events.push(event);
      onEvent?.(event);
    }
  }
  return events;
}

async function until(check: () => boolean): Promise<void> {
  const end = Date.now() + 2_000;
  while (!check()) {
    if (Date.now() > end) throw new Error('condition not reached');
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function setup(perms?: PendingPermissions) {
  const client = new FakeDoubaoAcp();
  const provider = new DoubaoAcpProvider(perms, {
    clientFactory: async () => client,
    cancelTimeoutMs: 100,
    retryDelayMs: 0,
  });
  const sessionId = `bridge-doubao-${randomUUID()}`;
  return { client, provider, sessionId };
}

afterEach(async () => {
  await closeAllDoubaoAcpSessions();
  clearDoubaoSessionListCacheForTests();
});

describe('Doubao ACP provider', () => {
  it('enriches late tool title and description without adding another tool or losing original input', async () => {
    const { client, provider, sessionId } = setup();
    client.onPrompt = () => {
      client.update({ sessionUpdate: 'tool_call', toolCallId: 'late', kind: 'read', rawInput: { path: 'config.ts' } });
      client.update({ sessionUpdate: 'tool_call_update', toolCallId: 'late', title: '检查停止链路', rawInput: { description: '核对停止逻辑' } });
      client.update({ sessionUpdate: 'tool_call_update', toolCallId: 'late', status: 'completed', rawOutput: 'ok' });
      client.end();
    };
    const events = await collect(provider.streamChat({ sessionId, prompt: 'test', workingDirectory: '/tmp/late-title' }));
    assert.equal(events.filter(event => event.type === 'tool_use').length, 1);
    const update = events.find(event => event.type === 'tool_use_update');
    assert.equal(update?.data.input.path, 'config.ts');
    assert.equal(update?.data.input.description, '核对停止逻辑');
    assert.equal(events.filter(event => event.type === 'tool_result').length, 1);
  });

  it('maps doubao modes to ACP mode ids', () => {
    assert.equal(doubaoModeToAcpModeId('normal'), 'default');
    assert.equal(doubaoModeToAcpModeId('plan'), 'plan');
    assert.equal(doubaoModeToAcpModeId('yolo'), 'bypass_permissions');
    assert.equal(doubaoModeToAcpModeId(undefined), 'default');
  });

  it('streams thought, text, tool_call, tool_call_update, and plan events, and hot-updates mode/model/effort', async () => {
    const { client, provider, sessionId } = setup();
    client.onPrompt = () => {
      client.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '先检查文件结构' } });
      client.update({ sessionUpdate: 'plan', entries: [{ content: '读取配置', status: 'completed' }, { content: '输出结果', status: 'in_progress' }] });
      client.update({ sessionUpdate: 'tool_call', toolCallId: 'tool-1', title: 'Read file', kind: 'read', rawInput: { path: 'package.json' } });
      client.update({ sessionUpdate: 'tool_call_update', toolCallId: 'tool-1', status: 'completed', rawOutput: '{"name":"codelark"}' });
      client.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '全部检查完成。' } });
      client.end('end_turn');
    };

    const events = await collect(provider.streamChat({
      sessionId,
      runtime: 'doubao',
      workingDirectory: '/tmp/doubao-ws',
      prompt: '检查项目',
      doubaoMode: 'plan',
      model: 'doubao-seed-2.0-pro',
      doubaoReasoningEffort: 'high',
    }));

    assert.equal(client.calls.filter((c) => c.method === 'session/set_mode')[0]?.params.modeId, 'plan');
    const configCalls = client.calls.filter((c) => c.method === 'session/set_config_option');
    assert.ok(configCalls.some((c) => c.params.configId === 'model' && c.params.value === 'doubao-seed-2.0-pro'));
    assert.ok(configCalls.some((c) => c.params.configId === 'effort' && c.params.value === 'high'));

    assert.equal(events.filter((e) => e.type === 'text').map((e) => e.data).join(''), '全部检查完成。');
    assert.ok(events.some((e) => e.type === 'tool_use' && e.data.id === 'tool-1'));
    assert.ok(events.some((e) => e.type === 'tool_result' && e.data.tool_use_id === 'tool-1'));
    assert.ok(events.some((e) => e.type === 'status' && typeof e.data.reasoning === 'string' && e.data.reasoning.includes('豆包正在思考')));
    assert.ok(events.some((e) => e.type === 'task_update' && Array.isArray(e.data.tasks) && e.data.tasks.some((t: any) => t.text === '读取配置')));
    const result = events.find((e) => e.type === 'result');
    assert.equal(result?.data.outcome, 'completed');
    assert.equal(result?.data.session_id, client.nativeId);
    assert.equal(result?.data.model, 'Doubao Seed 2.0 Pro');

    // 第二轮复用同一个 ACP session 且只更新变化项
    const beforeCalls = client.calls.length;
    client.onPrompt = () => {
      client.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '第二轮完成。' } });
      client.end('end_turn');
    };
    const secondEvents = await collect(provider.streamChat({
      sessionId,
      runtime: 'doubao',
      workingDirectory: '/tmp/doubao-ws',
      prompt: '继续',
      doubaoMode: 'yolo',
      model: 'doubao-seed-2.0-pro',
      doubaoReasoningEffort: 'high',
    }));
    const newCalls = client.calls.slice(beforeCalls);
    assert.equal(newCalls.filter((c) => c.method === 'session/new').length, 0);
    assert.equal(newCalls.filter((c) => c.method === 'session/set_mode')[0]?.params.modeId, 'bypass_permissions');
    assert.equal(newCalls.filter((c) => c.method === 'session/set_config_option').length, 0);
    assert.equal(secondEvents.filter((e) => e.type === 'text').map((e) => e.data).join(''), '第二轮完成。');
  });

  it('updates cached model/effort locally when session/set_config_option returns empty object', async () => {
    const { client, provider, sessionId } = setup();
    const origRequest = client.request.bind(client);
    client.request = (async <T = unknown>(method: string, params: Record<string, any> = {}): Promise<T> => {
      if (method === 'session/set_config_option') {
        client.calls.push({ method, params });
        return {} as T;
      }
      return origRequest<T>(method, params);
    }) as typeof client.request;

    client.onPrompt = () => {
      client.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } });
      client.end('end_turn');
    };

    const events = await collect(provider.streamChat({
      sessionId,
      runtime: 'doubao',
      workingDirectory: '/tmp/doubao-empty-set',
      prompt: 'hi',
      model: 'doubao-seed-2.0-pro',
      doubaoReasoningEffort: 'high',
    }));

    const result = events.find((e) => e.type === 'result');
    assert.equal(result?.data.model, 'Doubao Seed 2.0 Pro');

    const beforeCalls = client.calls.length;
    await collect(provider.streamChat({
      sessionId,
      runtime: 'doubao',
      workingDirectory: '/tmp/doubao-empty-set',
      prompt: 'hi again',
      model: 'doubao-seed-2.0-pro',
      doubaoReasoningEffort: 'high',
    }));
    const secondCalls = client.calls.slice(beforeCalls);
    assert.equal(secondCalls.filter((c) => c.method === 'session/set_config_option').length, 0);
  });

  it('loads an existing native doubao session and suppresses historical replay', async () => {
    const { client, provider, sessionId } = setup();
    client.onPrompt = () => {
      client.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '仅当前轮正文' } });
      client.end('end_turn');
    };

    const events = await collect(provider.streamChat({
      sessionId,
      runtime: 'doubao',
      workingDirectory: '/tmp/doubao-resume',
      doubaoSessionId: 'existing-native-123',
      prompt: '接着上次聊',
    }));

    assert.equal(client.calls.filter((c) => c.method === 'session/load').length, 1);
    assert.equal(client.calls.filter((c) => c.method === 'session/new').length, 0);
    const fullText = events.filter((e) => e.type === 'text').map((e) => e.data).join('');
    assert.equal(fullText, '仅当前轮正文');
    assert.ok(!fullText.includes('OLD HISTORY'));
    assert.equal(events.filter((e) => e.type === 'tool_use').length, 0);
  });

  it('forwards session/request_permission through PendingPermissions and auto-approves in yolo mode', async () => {
    const perms = new PendingPermissions();
    const { client, provider, sessionId } = setup(perms);
    client.onPrompt = (_params, index) => {
      if (index === 1) {
        client.send({
          id: 91,
          method: 'session/request_permission',
          params: {
            sessionId: client.nativeId,
            toolCall: { toolCallId: 'perm-1', title: 'Run shell', kind: 'execute', rawInput: { command: 'rm -rf /tmp/x' } },
            options: [
              { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
              { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
            ],
          },
        });
      } else {
        client.send({
          id: 92,
          method: 'session/request_permission',
          params: {
            sessionId: client.nativeId,
            toolCall: { toolCallId: 'perm-2', title: 'Run shell', kind: 'execute', rawInput: { command: 'ls' } },
            options: [
              { optionId: 'allow-always', name: 'Allow always', kind: 'allow_always' },
              { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
            ],
          },
        });
        queueMicrotask(() => {
          client.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'yolo 自动放行' } });
          client.end('end_turn');
        });
      }
    };

    const turn1 = collect(provider.streamChat({
      sessionId,
      runtime: 'doubao',
      workingDirectory: '/tmp/doubao-perm',
      doubaoMode: 'normal',
      prompt: '需要审批的命令',
    }), (event) => {
      if (event.type === 'permission_request') {
        perms.resolve(event.data.permissionRequestId, { behavior: 'allow' });
        queueMicrotask(() => {
          client.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '审批已通过' } });
          client.end('end_turn');
        });
      }
    });
    const events1 = await turn1;
    assert.ok(events1.some((e) => e.type === 'permission_request'));
    assert.deepEqual(client.responses.find((r) => r.id === 91)?.result, {
      outcome: { outcome: 'selected', optionId: 'allow-once' },
    });

    const events2 = await collect(provider.streamChat({
      sessionId,
      runtime: 'doubao',
      workingDirectory: '/tmp/doubao-perm',
      doubaoMode: 'yolo',
      prompt: '免审批命令',
    }));
    assert.equal(events2.filter((e) => e.type === 'permission_request').length, 0);
    assert.deepEqual(client.responses.find((r) => r.id === 92)?.result, {
      outcome: { outcome: 'selected', optionId: 'allow-always' },
    });
  });

  it('cancels an active prompt cleanly via interruptDoubaoAcpSession and reports activity', async () => {
    const { client, provider, sessionId } = setup();
    client.onPrompt = () => {
      client.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '正在输出...' } });
    };
    client.onCancel = () => {
      queueMicrotask(() => client.end('cancelled'));
    };

    const eventsPromise = collect(provider.streamChat({
      sessionId,
      runtime: 'doubao',
      workingDirectory: '/tmp/doubao-cancel',
      prompt: '长任务',
    }));

    await until(() => client.count === 1);
    assert.equal(getDoubaoAcpSessionActivity(sessionId), 'active');
    const interrupted = await interruptDoubaoAcpSession(sessionId);
    assert.equal(interrupted, true);

    const events = await eventsPromise;
    assert.equal(events.find((e) => e.type === 'result')?.data.outcome, 'aborted');
    assert.equal(getDoubaoAcpSessionActivity(sessionId), 'idle');

    await closeDoubaoAcpSession(sessionId);
    assert.equal(getDoubaoAcpSessionActivity(sessionId), 'idle');
  });

  it('retries transient errors without repeating completed side-effect tools', async () => {
    const { client, provider, sessionId } = setup();
    client.onPrompt = (_params, index) => {
      if (index === 1) {
        client.update({ sessionUpdate: 'tool_call', toolCallId: 'once', kind: 'execute', rawInput: { command: 'echo hi' } });
        client.update({ sessionUpdate: 'tool_call_update', toolCallId: 'once', status: 'completed', rawOutput: 'hi' });
        client.pending?.reject(new Error('http/2 stream closed with error code CANCEL'));
        client.pending = undefined;
      } else {
        client.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '已自动续接完成' } });
        client.end('end_turn');
      }
    };

    const events = await collect(provider.streamChat({
      sessionId,
      runtime: 'doubao',
      workingDirectory: '/tmp/doubao-retry',
      prompt: '原始请求',
    }));

    const prompts = client.calls.filter((c) => c.method === 'session/prompt');
    assert.equal(prompts.length, 2);
    assert.equal(prompts[0]?.params.prompt[0].text, '原始请求');
    assert.match(prompts[1]?.params.prompt[0].text, /不要重复已完成/);
    assert.equal(events.filter((e) => e.type === 'text').map((e) => e.data).join(''), '已自动续接完成');
    assert.equal(events.find((e) => e.type === 'result')?.data.outcome, 'completed');
  });

  it('retries Doubao SSE_GATEWAY_ERROR (710020702) in direct mode unless a tool call is still incomplete', async () => {
    const { client, provider, sessionId } = setup();
    client.onPrompt = (_params, index) => {
      if (index === 1) {
        client.update({ sessionUpdate: 'tool_call', toolCallId: 'done-1', kind: 'execute', rawInput: { command: 'ls' } });
        client.update({ sessionUpdate: 'tool_call_update', toolCallId: 'done-1', status: 'completed', rawOutput: 'ok' });
        client.pending?.reject(new Error('Doubao ACP (-32603): system error (error code 710020702)'));
        client.pending = undefined;
      } else {
        client.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '710020702 已自动续接完成' } });
        client.end('end_turn');
      }
    };

    const recovered = await collect(provider.streamChat({
      sessionId,
      runtime: 'doubao',
      workingDirectory: '/tmp/doubao-retry-710020702',
      prompt: '检查状态',
    }));
    const prompts = client.calls.filter((c) => c.method === 'session/prompt');
    assert.equal(prompts.length, 2);
    assert.match(prompts[1]?.params.prompt[0].text, /不要重复已完成/);
    assert.equal(recovered.filter((e) => e.type === 'text').map((e) => e.data).join(''), '710020702 已自动续接完成');
    assert.equal(recovered.find((e) => e.type === 'result')?.data.outcome, 'completed');

    // Fail closed when an in-flight tool call has not finished before 710020702.
    const unsafe = setup();
    unsafe.client.onPrompt = () => {
      unsafe.client.update({ sessionUpdate: 'tool_call', toolCallId: 'open-1', kind: 'execute', rawInput: { command: 'rm -rf ...' } });
      unsafe.client.pending?.reject(new Error('Doubao ACP (-32603): system error (error code 710020702)'));
      unsafe.client.pending = undefined;
    };
    const failed = await collect(unsafe.provider.streamChat({
      sessionId: unsafe.sessionId,
      runtime: 'doubao',
      workingDirectory: '/tmp/doubao-retry-710020702-unsafe',
      prompt: '执行危险工具',
    }));
    assert.equal(unsafe.client.calls.filter((c) => c.method === 'session/prompt').length, 1);
    assert.match(failed.find((e) => e.type === 'error')?.data || '', /710020702/);
    assert.equal(failed.some((e) => e.type === 'result'), false);
  });

  it('retries Doubao SSE_GATEWAY_ERROR (710020702) in hosted mode without repeating completed work', async () => {
    let turnSeq = 0;
    const startedPrompts: string[] = [];
    const acked: string[] = [];
    const sessionKey = 'doubao:bridge-hosted-710020702';
    const turnListeners = new Map<string, Set<(evt: any) => void>>();
    const emitTurnEvent = (turnId: string, evt: any) => {
      for (const fn of turnListeners.get(turnId) || []) fn(evt);
    };
    const hostClient = {
      connected: true,
      async ensureSession() {
        return {
          session: {
            sessionKey,
            runtime: 'doubao',
            bridgeSessionId: 'bridge-hosted-710020702',
            nativeSessionId: 'native-hosted-710020702',
            cwd: '/tmp/doubao-hosted-710020702',
            state: 'ready',
            connected: true,
            configOptions: [],
            modes: { currentModeId: 'default', availableModes: [] },
            supportsSteer: true,
          },
          reused: false,
        };
      },
      async getSessionStatus() {
        return {
          sessionKey,
          runtime: 'doubao',
          bridgeSessionId: 'bridge-hosted-710020702',
          nativeSessionId: 'native-hosted-710020702',
          cwd: '/tmp/doubao-hosted-710020702',
          state: 'ready',
          connected: true,
          configOptions: [],
          modes: { currentModeId: 'default', availableModes: [] },
          supportsSteer: true,
        };
      },
      async setSessionMode() {},
      async setSessionConfigOption() { return { configOptions: [] }; },
      async startTurn(params: { prompt: Array<{ text?: string }>; meta?: Record<string, any> }) {
        turnSeq += 1;
        startedPrompts.push(params.prompt[0]?.text || '');
        const turnId = `turn-${turnSeq}`;
        return {
          turn: {
            turnId,
            sessionKey,
            runtime: 'doubao',
            bridgeSessionId: 'bridge-hosted-710020702',
            nativeSessionId: 'native-hosted-710020702',
            status: 'running',
            startedAt: Date.now(),
            lastSeq: 0,
            lastEventAt: Date.now(),
            pendingRequests: [],
            meta: params.meta || {},
          },
        };
      },
      async subscribeTurn(params: { turnId: string }) {
        if (params.turnId === 'turn-1') {
          queueMicrotask(() => {
            emitTurnEvent('turn-1', {
              seq: 1,
              timestamp: Date.now(),
              kind: 'turn_end',
              status: 'failed',
              error: 'Doubao ACP (-32603): system error (error code 710020702)',
              nativeSessionId: 'native-hosted-710020702',
            });
          });
          return {
            turn: {
              turnId: 'turn-1',
              sessionKey,
              runtime: 'doubao',
              bridgeSessionId: 'bridge-hosted-710020702',
              nativeSessionId: 'native-hosted-710020702',
              status: 'failed',
              error: 'Doubao ACP (-32603): system error (error code 710020702)',
              startedAt: Date.now(),
              endedAt: Date.now(),
              lastSeq: 1,
              lastEventAt: Date.now(),
              pendingRequests: [],
            },
          };
        }
        queueMicrotask(() => {
          emitTurnEvent('turn-2', {
            seq: 1,
            timestamp: Date.now(),
            kind: 'session_update',
            params: { sessionId: 'native-hosted-710020702', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hosted 710020702 续接完成' } } },
          });
          emitTurnEvent('turn-2', {
            seq: 2,
            timestamp: Date.now(),
            kind: 'turn_end',
            status: 'completed',
            stopReason: 'end_turn',
            nativeSessionId: 'native-hosted-710020702',
          });
        });
        return {
          turn: {
            turnId: 'turn-2',
            sessionKey,
            runtime: 'doubao',
            bridgeSessionId: 'bridge-hosted-710020702',
            nativeSessionId: 'native-hosted-710020702',
            status: 'completed',
            stopReason: 'end_turn',
            startedAt: Date.now(),
            endedAt: Date.now(),
            lastSeq: 2,
            lastEventAt: Date.now(),
            pendingRequests: [],
          },
        };
      },
      onTurnEvent(turnId: string, listener: (evt: any) => void) {
        const set = turnListeners.get(turnId) || new Set();
        set.add(listener);
        turnListeners.set(turnId, set);
        return () => { set.delete(listener); };
      },
      onDisconnect() { return () => {}; },
      async unsubscribeTurn() {},
      async ackTurn(turnId: string) { acked.push(turnId); },
    } as any;

    const provider = new DoubaoAcpProvider(undefined, { hostClient, useHost: true, retryDelayMs: 0 });
    const events = await collect(provider.streamChat({
      sessionId: 'bridge-hosted-710020702',
      runtime: 'doubao',
      workingDirectory: '/tmp/doubao-hosted-710020702',
      prompt: 'hosted 原始请求',
    }));

    assert.equal(startedPrompts.length, 2);
    assert.equal(startedPrompts[0], 'hosted 原始请求');
    assert.match(startedPrompts[1] || '', /不要重复已完成/);
    assert.deepEqual(acked, ['turn-1']);
    assert.equal(events.filter((e) => e.type === 'text').map((e) => e.data).join(''), 'hosted 710020702 续接完成');
    assert.equal(events.find((e) => e.type === 'result')?.data.outcome, 'completed');
    assert.equal(events.find((e) => e.type === 'result')?.data.hosted_turn_id, 'turn-2');
  });

  it('reloads the ACP session when clearing an explicit model or effort override back to default', async () => {
    const clients: FakeDoubaoAcp[] = [];
    const launches: Array<string[] | undefined> = [];
    const provider = new DoubaoAcpProvider(undefined, {
      clientFactory: async (opts) => {
        launches.push(opts.args);
        const client = new FakeDoubaoAcp();
        client.onPrompt = () => client.end('end_turn');
        clients.push(client);
        return client;
      },
    });
    const sessionId = `doubao-reset-${randomUUID()}`;

    await collect(provider.streamChat({
      sessionId,
      runtime: 'doubao',
      workingDirectory: '/tmp/doubao-reset',
      prompt: 'turn 1',
      model: 'doubao-seed-2.0-pro',
      doubaoReasoningEffort: 'high',
    }));
    const nativeId = clients[0]!.nativeId;
    assert.equal(clients.length, 1);

    // Clearing model & effort overrides back to default must dispose and reload without --model/--effort.
    await collect(provider.streamChat({
      sessionId,
      runtime: 'doubao',
      doubaoSessionId: nativeId,
      workingDirectory: '/tmp/doubao-reset',
      prompt: 'turn 2',
    }));
    assert.equal(clients.length, 2);
    assert.equal(clients[0]!.connected, false);
    assert.ok(!launches[1]?.includes('--model'));
    assert.ok(!launches[1]?.includes('--effort'));
    assert.equal(clients[1]!.calls.find((c) => c.method === 'session/load')?.params.sessionId, nativeId);
  });

  it('restarts and revives a Doubao ACP session via host with transient getDeviceInfo retry', async () => {
    let ensureCalls = 0;
    const closedKeys: string[] = [];
    const rpcs: Array<{ method: string; params: Record<string, unknown> }> = [];
    let reviveResult: Record<string, unknown> = { revived: true, clearedFailure: 'chat_stop', cloudBusy: false };
    const fakeHost: any = {
      async closeSession(key: string) { closedKeys.push(key); },
      async ensureSession(params: any) {
        ensureCalls += 1;
        if (ensureCalls === 1) {
          throw new Error('ACP Host (-32603): Doubao ACP (-32603): Unable to obtain the device ID: getDeviceInfo did not respond within 2000 ms.');
        }
        return {
          reused: false,
          session: {
            sessionKey: params.sessionKey,
            runtime: 'doubao',
            bridgeSessionId: params.bridgeSessionId,
            nativeSessionId: params.nativeSessionId,
            cwd: params.cwd,
            state: 'ready',
            connected: true,
            configOptions: [],
            modes: { currentModeId: 'default' },
          },
        };
      },
      async sessionRpc(params: { method: string; params: Record<string, unknown> }) {
        rpcs.push({ method: params.method, params: params.params });
        if (params.method === '_codelark/revive') return { result: reviveResult, session: {} };
        return { result: {}, session: {} };
      },
    };

    const revived = await restartDoubaoAcpSession({
      sessionId: 'bridge-revive-1',
      nativeSessionId: 'native-revive-1',
      cwd: '/tmp/doubao-revive',
      mode: 'yolo',
      hostClient: fakeHost,
      retryDelayMs: 0,
    });
    assert.equal(ensureCalls, 2, 'must retry transient getDeviceInfo startup timeout once');
    assert.equal(closedKeys.length, 1, 'must close failed session before retrying ensureSession');
    assert.equal(revived.reloaded, true);
    assert.equal(revived.clearedFailure, 'chat_stop');
    assert.equal(revived.cloudBusy, false);
    assert.equal(rpcs[0]?.method, '_codelark/revive');
    assert.equal(rpcs[1]?.method, 'session/set_mode');
    assert.equal(rpcs[1]?.params.modeId, 'bypass_permissions');

    // When cloud is still busy, revive must report cloudBusy and skip set_mode.
    rpcs.length = 0;
    reviveResult = { revived: false, clearedFailure: null, cloudBusy: true, failure: 'chat_stop' };
    const busy = await restartDoubaoAcpSession({
      sessionId: 'bridge-revive-2',
      nativeSessionId: 'native-revive-2',
      cwd: '/tmp/doubao-revive',
      mode: 'yolo',
      hostClient: fakeHost,
      retryDelayMs: 0,
    });
    assert.equal(busy.reloaded, true);
    assert.equal(busy.cloudBusy, true);
    assert.equal(busy.clearedFailure, null);
    assert.equal(busy.failure, 'chat_stop');
    assert.equal(rpcs.length, 1, 'must not call session/set_mode while cloud is busy');
  });

  it('builds consistent Doubao host ensure params with cold-start 60s timeout and executable fingerprint', async () => {
    const params = buildDoubaoHostSessionEnsureParams({
      sessionId: 'bridge-ensure-1',
      nativeSessionId: 'native-ensure-1',
      cwd: '/tmp/doubao-ensure',
      model: 'doubao-seed-2.0-pro',
      reasoningEffort: 'high',
      executable: '/nonexistent/doubao-custom',
    });
    assert.equal(params.sessionKey, 'doubao:bridge-ensure-1');
    assert.equal(params.executable, '/nonexistent/doubao-custom');
    assert.equal(params.requestTimeoutMs, DOUBAO_ACP_REQUEST_TIMEOUT_MS);
    assert.equal(DOUBAO_ACP_REQUEST_TIMEOUT_MS >= 60_000, true);
    assert.deepEqual(JSON.parse(params.fingerprint), {
      cwd: path.resolve('/tmp/doubao-ensure'),
      nativeId: 'native-ensure-1',
      executable: '/nonexistent/doubao-custom',
    });

    await assert.rejects(
      () => restartDoubaoAcpSession({
        sessionId: 'bridge-timeout-1',
        nativeSessionId: 'native-timeout-1',
        cwd: '/tmp/doubao-timeout',
        hostClient: {
          async closeSession() {},
          async ensureSession() {
            throw new Error('ACP Host (-32000): Doubao ACP 请求超时：initialize');
          },
        } as any,
      }),
      (err: unknown) => err instanceof Error && err.message.includes('请求超时：initialize'),
    );
  });
});

describe('Doubao models and session-index parsers', () => {
  it('parses doubao model list --json output mixed with [cli-chat] log lines', () => {
    const stdout = [
      '[cli-chat] {"level":"info","msg":"init"}',
      '[cli-chat] {"level":"info","msg":"fetching models"}',
      JSON.stringify({
        type: 'result',
        result: {
          type: 'model_list',
          models: [
            { id: 'doubao-seed-2.0-code', name: 'Doubao Seed 2.0 Code', default: true, reasoning_efforts: ['low', 'medium', 'high'], default_reasoning_effort: 'medium' },
            { id: 'doubao-seed-2.0-pro', name: 'Doubao Seed 2.0 Pro', isDefault: false, efforts: ['none', 'low', 'high'] },
          ],
        },
      }),
    ].join('\n');

    const models = parseDoubaoModelListOutput(stdout);
    assert.equal(models.length, 2);
    assert.equal(models[0]?.id, 'doubao-seed-2.0-code');
    assert.equal(models[0]?.isDefault, true);
    assert.deepEqual(models[0]?.efforts, ['low', 'medium', 'high']);
    assert.equal(resolveDoubaoModelChoice('2.0 Pro', models)?.id, 'doubao-seed-2.0-pro');
    assert.equal(resolveDoubaoModelChoice('doubao-seed-2.0-code', models)?.id, 'doubao-seed-2.0-code');
  });

  it('parses ACP session/list payloads and resolves cached doubao sessions', () => {
    const parsed = parseDoubaoAcpSessionList({
      sessions: [
        { sessionId: 'db-1', cwd: '/tmp/a', title: 'First', updatedAt: '2026-11-26T08:00:00.000Z' },
        { sessionId: 'db-2', cwd: '/tmp/b', title: 'Second', updatedAt: '2026-11-26T09:00:00.000Z' },
      ],
    });
    assert.equal(parsed.length, 2);
    assert.equal(parsed[0]?.sessionId, 'db-2');

    seedDoubaoSessionListCacheForTests(parsed);
    assert.equal(getCachedDoubaoSessions().length, 2);
    assert.equal(findCachedDoubaoSessionById('db-1', '/tmp/a')?.title, 'First');
    assert.equal(findCachedDoubaoSessionById('nonexistent'), null);
  });
});

describe('Doubao shared service recovery', () => {
  it('detects and reclaims doubao service/crashpad processes whose /tmp socket dir was deleted', async () => {
    const procRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'clk-doubao-proc-'));
    try {
      const uid = typeof process.getuid === 'function' ? process.getuid() : 1000;
      const fdTargets = new Map<string, string>();
      const makeProc = (pid: number, argv: string[], fds: Record<string, string>) => {
        const dir = path.join(procRoot, String(pid));
        fs.mkdirSync(path.join(dir, 'fd'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'cmdline'), `${argv.join('\0')}\0`);
        for (const [fd, target] of Object.entries(fds)) {
          const fdPath = path.join(dir, 'fd', fd);
          fdTargets.set(fdPath, target);
          if (process.platform === 'win32') {
            fs.writeFileSync(fdPath, target);
          } else {
            fs.symlinkSync(target, fdPath);
          }
        }
      };

      // Broken service & crashpad-handler holding deleted /tmp/c71c-<uid>
      makeProc(41001, ['/home/u/.codelark/runtime/doubao-acp/abc/doubao', '--type=service'], {
        '16': `/tmp/c71c-${uid} (deleted)`,
      });
      makeProc(41002, ['/home/u/.codelark/runtime/doubao-acp/abc/doubao', '--type=crashpad-handler'], {
        '14': `/tmp/c71c-${uid} (deleted)`,
      });
      // Healthy service whose socket dir still exists on disk
      makeProc(41003, ['/usr/bin/doubao', '--type=service'], {
        '16': `/tmp/dcli-${uid} (deleted)`,
      });
      // Unrelated process
      makeProc(41004, ['/usr/bin/node', 'daemon.mjs'], {
        '16': `/tmp/c71c-${uid} (deleted)`,
      });

      const readlinkSync = process.platform === 'win32'
        ? (fdPath: string) => fdTargets.get(fdPath) || ''
        : undefined;
      const statUid = process.platform === 'win32' ? () => uid : undefined;

      const found = findBrokenDoubaoSharedProcesses({
        platform: 'linux',
        procRoot,
        getuid: () => uid,
        statUid,
        readlinkSync,
        existsSync: (target) => target === `/tmp/dcli-${uid}`,
      });
      assert.deepEqual(
        found.map((entry) => ({ pid: entry.pid, role: entry.role, deletedSocketDirs: entry.deletedSocketDirs })),
        [
          { pid: 41001, role: 'service', deletedSocketDirs: [`/tmp/c71c-${uid}`] },
          { pid: 41002, role: 'crashpad-handler', deletedSocketDirs: [`/tmp/c71c-${uid}`] },
        ],
      );

      const alive = new Set([41001, 41002]);
      const signals: Array<{ pid: number; signal: string | number }> = [];
      const reclaimed = await reclaimBrokenDoubaoSharedProcesses({
        platform: 'linux',
        procRoot,
        getuid: () => uid,
        statUid,
        readlinkSync,
        existsSync: (target) => target === `/tmp/dcli-${uid}`,
        sleep: async () => {},
        kill: (pid, signal) => {
          signals.push({ pid, signal });
          if (signal === 0) {
            if (!alive.has(pid)) {
              const err = new Error('ESRCH') as NodeJS.ErrnoException;
              err.code = 'ESRCH';
              throw err;
            }
            return;
          }
          if (signal === 'SIGTERM' && pid === 41001) {
            alive.delete(41001);
          }
          if (signal === 'SIGKILL') {
            alive.delete(pid);
          }
        },
      });
      assert.equal(reclaimed.length, 2);
      assert.equal(alive.size, 0);
      assert.ok(signals.some((s) => s.pid === 41001 && s.signal === 'SIGTERM'));
      assert.ok(signals.some((s) => s.pid === 41002 && s.signal === 'SIGKILL'));
    } finally {
      fs.rmSync(procRoot, { recursive: true, force: true });
    }
  });

  it('retries hosted Doubao ensureSession after exit code=3 and completes once recovered', async () => {
    let ensureCalls = 0;
    let reclaimCalls = 0;
    const turnListeners = new Map<string, Set<(evt: any) => void>>();
    const emitTurnEvent = (turnId: string, evt: any) => {
      for (const listener of turnListeners.get(turnId) || []) {
        listener(evt);
      }
    };
    const hostClient = {
      ensureSession: async () => {
        ensureCalls += 1;
        if (ensureCalls === 1) {
          throw new Error('Doubao ACP 进程已退出（code=3, signal=none）。');
        }
        return {
          reused: false,
          session: {
            sessionKey: 'doubao:retry-code3',
            runtime: 'doubao' as const,
            bridgeSessionId: 'retry-code3',
            nativeSessionId: 'native-db-ok',
            cwd: '/tmp/db',
            state: 'ready' as const,
            connected: true,
            configOptions: [],
            modes: { currentModeId: 'default' },
          },
        };
      },
      closeSession: async () => ({ closed: true }),
      startTurn: async () => ({
        turn: {
          turnId: 'turn-1',
          sessionKey: 'doubao:retry-code3',
          runtime: 'doubao' as const,
          bridgeSessionId: 'retry-code3',
          nativeSessionId: 'native-db-ok',
          status: 'running' as const,
          startedAt: Date.now(),
          lastSeq: 0,
          lastEventAt: Date.now(),
          meta: { runtime: 'doubao' as const, bridgeSessionId: 'retry-code3' },
          pendingRequests: [],
        },
      }),
      subscribeTurn: async () => {
        queueMicrotask(() => {
          emitTurnEvent('turn-1', {
            seq: 1,
            timestamp: Date.now(),
            kind: 'turn_end',
            status: 'completed',
            stopReason: 'end_turn',
            nativeSessionId: 'native-db-ok',
          });
        });
        return {
          turn: {
            turnId: 'turn-1',
            sessionKey: 'doubao:retry-code3',
            runtime: 'doubao' as const,
            bridgeSessionId: 'retry-code3',
            nativeSessionId: 'native-db-ok',
            status: 'completed' as const,
            stopReason: 'end_turn',
            startedAt: Date.now(),
            endedAt: Date.now(),
            lastSeq: 1,
            lastEventAt: Date.now(),
            meta: { runtime: 'doubao' as const, bridgeSessionId: 'retry-code3' },
            pendingRequests: [],
          },
        };
      },
      unsubscribeTurn: async () => ({ ok: true }),
      onTurnEvent: (turnId: string, listener: (evt: any) => void) => {
        const set = turnListeners.get(turnId) || new Set();
        set.add(listener);
        turnListeners.set(turnId, set);
        return () => { set.delete(listener); };
      },
      onDisconnect: () => () => {},
      ackTurn: async () => ({ ok: true }),
    } as any;

    const provider = new DoubaoAcpProvider(undefined, {
      hostClient,
      useHost: true,
      retryDelayMs: 0,
      reclaimBrokenSharedProcesses: async () => {
        reclaimCalls += 1;
        return [];
      },
    });
    const events = await collect(provider.streamChat({
      sessionId: 'retry-code3',
      prompt: 'hi',
      workingDirectory: '/tmp/db',
    }));
    assert.equal(ensureCalls, 2);
    assert.equal(reclaimCalls, 2);
    assert.equal(events.find((e) => e.type === 'result')?.data.outcome, 'completed');
  });
});
