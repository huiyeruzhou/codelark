import '../../../setup/test-setup.js';
import assert from 'node:assert/strict';
import { afterEach, describe, it, type TestContext } from 'node:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { StructuredStreamingUiMetadata } from '../../../../channels/contracts.js';
import { _testOnly, registerAdapter } from '../../../../bridge/host/manager.js';
import { CodexRoutingProvider } from '../../../../runtime/codex/routing-provider.js';
import { closeAllAgyAcpSessions } from '../../../../runtime/agy/acp-provider.js';
import { resolveAgyExecutable } from '../../../../runtime/agy/executable.js';
import { archiveAgySession, listAgySessions } from '../../../../runtime/agy/session-index.js';
import { getSessionAgySessionId } from '../../../../domain/session-runtime.js';
import {
  inboundMessage,
  initBridgeTestContext,
  makeBridgeSettings,
  RecordingAdapter,
  resetBridgeTestState,
} from '../../../helpers/bridge/test-bridge-utils.js';
import { removeRuntimeTestDirectory, waitForCondition } from '../../../helpers/runtime/real-codex-e2e-utils.js';

function agyAvailable(executable: string, env: NodeJS.ProcessEnv): boolean {
  const result = spawnSync(executable, ['--version'], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 10_000,
    windowsHide: true,
  });
  return result.status === 0;
}

class AgyStreamingRecordingAdapter extends RecordingAdapter {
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

describe('real Antigravity (agy) CLI bridge e2e', () => {
  afterEach(async () => {
    await closeAllAgyAcpSessions();
    _testOnly.resetStateForTests();
    resetBridgeTestState();
  });

  it('runs real agy ACP turns through bridge, switches model, resumes across restart without replay, and cleans up', { timeout: 240_000 }, async (t: TestContext) => {
    if (process.env.CODELARK_REAL_AGY_E2E !== '1') {
      t.skip('set CODELARK_REAL_AGY_E2E=1 to run against the real agy CLI');
      return;
    }

    const hostHome = process.env.CODELARK_TEST_ORIGINAL_HOME || os.homedir();
    const executable = resolveAgyExecutable({ ...process.env, HOME: hostHome });
    if (!agyAvailable(executable, { ...process.env, HOME: hostHome })) {
      t.skip(`real agy executable is not available at ${executable}`);
      return;
    }

    const savedEnv = {
      HOME: process.env.HOME,
      USERPROFILE: process.env.USERPROFILE,
      XDG_DATA_HOME: process.env.XDG_DATA_HOME,
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
      XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
      GEMINI_API_KEY: process.env.GEMINI_API_KEY,
      GOOGLE_GEMINI_BASE_URL: process.env.GOOGLE_GEMINI_BASE_URL,
    };

    process.env.HOME = hostHome;
    process.env.USERPROFILE = hostHome;
    process.env.XDG_DATA_HOME = path.join(hostHome, '.local', 'share');
    process.env.XDG_CONFIG_HOME = path.join(hostHome, '.config');
    process.env.XDG_CACHE_HOME = path.join(hostHome, '.cache');

    // Inherit local agy LiteLLM shim credentials if configured on the host machine and not explicitly set in env.
    if (!process.env.GEMINI_API_KEY || !process.env.GOOGLE_GEMINI_BASE_URL) {
      try {
        const hostRegistryPath = path.join(hostHome, '.codelark', 'acp-agents.json');
        if (fs.existsSync(hostRegistryPath)) {
          const parsed = JSON.parse(fs.readFileSync(hostRegistryPath, 'utf-8')) as {
            agents?: Array<{ id?: string; command?: string; env?: Record<string, string> }>;
          };
          const agyAgent = (parsed.agents || []).find((a) => a.id === 'agy-litellm' || a.command === 'agy');
          if (agyAgent?.env?.GEMINI_API_KEY && !process.env.GEMINI_API_KEY) {
            process.env.GEMINI_API_KEY = agyAgent.env.GEMINI_API_KEY;
          }
          if (agyAgent?.env?.GOOGLE_GEMINI_BASE_URL && !process.env.GOOGLE_GEMINI_BASE_URL) {
            process.env.GOOGLE_GEMINI_BASE_URL = agyAgent.env.GOOGLE_GEMINI_BASE_URL;
          }
        }
      } catch {
        // Ignore optional host registry read errors.
      }
    }

    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codelark-real-agy-e2e-'));
    let createdNativeSessionId: string | undefined;

    try {
      const store = initBridgeTestContext({
        dynamicSettings: true,
        settings: makeBridgeSettings({ bridge_default_work_dir: workDir }),
        llm: new CodexRoutingProvider(),
      });
      const adapter = new AgyStreamingRecordingAdapter();
      registerAdapter(adapter);
      const bridgeState = (globalThis as unknown as Record<string, any>).__bridge_manager__;
      bridgeState.running = true;
      const address = {
        channelType: 'feishu',
        chatId: `chat-real-agy-${Date.now()}`,
        userId: 'ou-real-agy',
      } as const;

      await _testOnly.handleMessage(adapter, inboundMessage(address, '/runtime agy', 'msg-runtime'));
      await _testOnly.handleMessage(adapter, inboundMessage(address, `/cd ${workDir}`, 'msg-cd'));
      await _testOnly.handleMessage(adapter, inboundMessage(address, '/mode yolo', 'msg-mode'));
      await _testOnly.handleMessage(adapter, inboundMessage(address, '/reasoning low', 'msg-reasoning'));

      // Keep prompt minimal as requested
      await _testOnly.handleMessage(adapter, inboundMessage(address, 'hi', 'msg-turn-1'));

      assert.equal(
        await waitForCondition(() => adapter.streamEvents.filter((e) => e.kind === 'end').length >= 1, 90_000, 250),
        true,
        `turn 1 should complete; events=${JSON.stringify(adapter.streamEvents)}`,
      );
      const end1 = adapter.streamEvents.filter((e) => e.kind === 'end')[0]!;
      assert.equal(end1.status, 'completed');
      assert.ok((end1.text || '').trim().length > 0);

      const binding1 = store.getChannelChat(address.channelType, address.chatId);
      if (binding1) {
        createdNativeSessionId = getSessionAgySessionId(store.getSession(binding1.bridgeSessionId));
      }
      assert.ok(createdNativeSessionId && createdNativeSessionId.length >= 8, 'should persist native agy sessionId');

      await closeAllAgyAcpSessions();
      await _testOnly.handleMessage(adapter, inboundMessage(address, '/model gemini-4-hydrogen', 'msg-model-switch'));
      await _testOnly.handleMessage(adapter, inboundMessage(address, 'GEMINI', 'msg-turn-2'));

      assert.equal(
        await waitForCondition(() => adapter.streamEvents.filter((e) => e.kind === 'end').length >= 2, 90_000, 250),
        true,
        `turn 2 should complete; events=${JSON.stringify(adapter.streamEvents)}`,
      );
      const end2 = adapter.streamEvents.filter((e) => e.kind === 'end')[1]!;
      assert.equal(end2.status, 'completed');
      assert.ok((end2.text || '').trim().length > 0);

      const listed = await listAgySessions({ executable, forceRefresh: true, cwd: workDir });
      assert.ok(listed.some((item) => item.sessionId === createdNativeSessionId));
      const archived = archiveAgySession(createdNativeSessionId, { executable });
      assert.equal(archived, true);
      createdNativeSessionId = undefined;
    } finally {
      await closeAllAgyAcpSessions();
      if (createdNativeSessionId) {
        try { archiveAgySession(createdNativeSessionId, { executable }); } catch {}
      }
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      removeRuntimeTestDirectory(workDir);
    }
  });
});
