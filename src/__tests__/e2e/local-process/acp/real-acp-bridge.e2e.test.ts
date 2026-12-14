import '../../../setup/test-setup.js';
import assert from 'node:assert/strict';
import { afterEach, describe, it, type TestContext } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { StructuredStreamingUiMetadata } from '../../../../channels/contracts.js';
import { _testOnly, registerAdapter } from '../../../../bridge/host/manager.js';
import { CodexRoutingProvider } from '../../../../runtime/codex/routing-provider.js';
import { closeAllGenericAcpSessions } from '../../../../runtime/acp/generic-provider.js';
import {
  acpAgentsRegistryPath,
  getRegisteredAcpAgent,
  listRegisteredAcpAgents,
  resetAcpRegistryCacheForTests,
} from '../../../../runtime/acp/registry.js';
import { getSessionAcpSessionId } from '../../../../domain/session-runtime.js';
import {
  inboundMessage,
  initBridgeTestContext,
  makeBridgeSettings,
  RecordingAdapter,
  resetBridgeTestState,
} from '../../../helpers/bridge/test-bridge-utils.js';
import { removeRuntimeTestDirectory, waitForCondition } from '../../../helpers/runtime/real-codex-e2e-utils.js';

class GenericAcpStreamingRecordingAdapter extends RecordingAdapter {
  readonly streamEvents: Array<{
    kind: 'metadata' | 'status' | 'text' | 'end';
    streamKey?: string;
    text?: string;
    status?: string;
  }> = [];
  private readonly activeStreams = new Set<string>();

  onStreamMetadata(_chatId: string, _metadata: StructuredStreamingUiMetadata, streamKey?: string): void {
    this.streamEvents.push({ kind: 'metadata', streamKey });
  }

  onStreamStatus(_chatId: string, text: string, streamKey?: string): void {
    if (streamKey) this.activeStreams.add(streamKey);
    this.streamEvents.push({ kind: 'status', streamKey, text });
  }

  onStreamText(_chatId: string, text: string, streamKey?: string): void {
    if (streamKey) this.activeStreams.add(streamKey);
    this.streamEvents.push({ kind: 'text', streamKey, text });
  }

  async onStreamEnd(
    _chatId: string,
    status: 'completed' | 'interrupted' | 'error',
    text: string,
    streamKey?: string,
  ): Promise<boolean> {
    this.streamEvents.push({ kind: 'end', streamKey, status, text });
    if (streamKey) this.activeStreams.delete(streamKey);
    return true;
  }

  supportsStructuredStreamingUi(): boolean { return true; }

  hasActiveStreamingUi(_chatId: string, streamKey?: string): boolean {
    return Boolean(streamKey && this.activeStreams.has(streamKey));
  }
}

describe('real generic ACP registry bridge e2e', () => {
  afterEach(async () => {
    await closeAllGenericAcpSessions();
    fs.rmSync(acpAgentsRegistryPath(), { force: true });
    resetAcpRegistryCacheForTests();
    _testOnly.resetStateForTests();
    resetBridgeTestState();
  });

  it('runs real registered ACP agent through bridge /runtime <id> and /mode yolo with restart resume', { timeout: 240_000 }, async (t: TestContext) => {
    if (process.env.CODELARK_REAL_ACP_E2E !== '1') {
      t.skip('set CODELARK_REAL_ACP_E2E=1 to run against a real registered ACP agent');
      return;
    }

    const hostHome = process.env.CODELARK_TEST_ORIGINAL_HOME || os.homedir();
    const hostRegistryPath = path.join(hostHome, '.codelark', 'acp-agents.json');
    if (!fs.existsSync(hostRegistryPath)) {
      t.skip(`no host acp-agents.json found at ${hostRegistryPath}`);
      return;
    }

    const targetId = process.env.CODELARK_REAL_ACP_AGENT_ID?.trim() || 'agy-litellm';
    const hostAgents = JSON.parse(fs.readFileSync(hostRegistryPath, 'utf-8')) as { agents?: Array<Record<string, unknown>> };
    const hostTarget = (hostAgents.agents || []).find((a) => a.id === targetId && a.enabled !== false);
    if (!hostTarget) {
      t.skip(`no enabled ACP agent "${targetId}" registered in ${hostRegistryPath}`);
      return;
    }

    const isolatedCodelarkHome = process.env.CODELARK_HOME!;
    fs.mkdirSync(isolatedCodelarkHome, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(isolatedCodelarkHome, 'acp-agents.json'),
      JSON.stringify({ version: 1, agents: [hostTarget] }, null, 2),
      { mode: 0o600 },
    );
    resetAcpRegistryCacheForTests();

    const registeredId = String(hostTarget.id);
    assert.ok(getRegisteredAcpAgent(registeredId) || listRegisteredAcpAgents().length > 0);

    const savedEnv = {
      HOME: process.env.HOME,
      USERPROFILE: process.env.USERPROFILE,
      XDG_DATA_HOME: process.env.XDG_DATA_HOME,
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
      XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
    };
    process.env.HOME = hostHome;
    process.env.USERPROFILE = hostHome;
    process.env.XDG_DATA_HOME = path.join(hostHome, '.local', 'share');
    process.env.XDG_CONFIG_HOME = path.join(hostHome, '.config');
    process.env.XDG_CACHE_HOME = path.join(hostHome, '.cache');

    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codelark-real-acp-e2e-'));
    try {
      const store = initBridgeTestContext({
        dynamicSettings: true,
        settings: makeBridgeSettings({ bridge_default_work_dir: workDir }),
        llm: new CodexRoutingProvider(),
      });
      const adapter = new GenericAcpStreamingRecordingAdapter();
      registerAdapter(adapter);
      const bridgeState = (globalThis as unknown as Record<string, any>).__bridge_manager__;
      bridgeState.running = true;

      const address = {
        channelType: 'feishu',
        chatId: `chat-real-acp-${Date.now()}`,
        userId: 'ou-real-acp',
      } as const;

      await _testOnly.handleMessage(adapter, inboundMessage(address, `/runtime ${registeredId}`, 'msg-runtime'));
      await _testOnly.handleMessage(adapter, inboundMessage(address, `/cd ${workDir}`, 'msg-cd'));
      await _testOnly.handleMessage(adapter, inboundMessage(address, '/mode yolo', 'msg-mode'));
      await _testOnly.handleMessage(adapter, inboundMessage(address, 'hi', 'msg-turn-1'));

      assert.equal(
        await waitForCondition(() => adapter.streamEvents.filter((e) => e.kind === 'end').length >= 1, 90_000, 250),
        true,
        `turn 1 should complete; events=${JSON.stringify(adapter.streamEvents)}`,
      );
      const end1 = adapter.streamEvents.filter((e) => e.kind === 'end')[0]!;
      assert.equal(end1.status, 'completed');
      assert.ok((end1.text || '').trim().length > 0);

      const binding = store.getChannelChat(address.channelType, address.chatId)!;
      const nativeId = getSessionAcpSessionId(store.getSession(binding.bridgeSessionId));
      assert.ok(nativeId && nativeId.length >= 6);

      await closeAllGenericAcpSessions();
      await _testOnly.handleMessage(adapter, inboundMessage(address, 'hi', 'msg-turn-2'));
      assert.equal(
        await waitForCondition(() => adapter.streamEvents.filter((e) => e.kind === 'end').length >= 2, 90_000, 250),
        true,
      );
      const end2 = adapter.streamEvents.filter((e) => e.kind === 'end')[1]!;
      assert.equal(end2.status, 'completed');
      assert.ok((end2.text || '').trim().length > 0);
    } finally {
      await closeAllGenericAcpSessions();
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      removeRuntimeTestDirectory(workDir);
    }
  });
});
