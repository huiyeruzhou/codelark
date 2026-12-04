import '../../../setup/test-setup.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createInteractiveStreamUiController } from '../../../../bridge/turn/interactive/stream-ui-controller.js';
import { createStreamState } from '../../../../bridge/turn/stream-state.js';
import { initBridgeContext } from '../../../../bridge/host/context.js';
import {
  finalizeStreamFeedback,
  pushStreamFeedbackActions,
} from '../../../../channels/delivery/stream-feedback.js';

describe('stream-feedback-controller', () => {
  it('keeps passive metadata, old plans and heartbeat silent until a new tool or text exists', async () => {
    const calls: string[] = [];
    const timers: Array<() => void> = [];
    const adapter = { provider: 'feishu', onStreamText() { calls.push('text'); }, onStreamHistory() { calls.push('history'); },
      onToolEvent() { calls.push('tools'); }, onTaskEvent() { calls.push('tasks'); }, onStreamStatus() { calls.push('status'); },
      onStreamMetadata() { calls.push('metadata'); }, onStreamActions() { calls.push('actions'); }, onStreamEnd() { calls.push('end'); return Promise.resolve(true); } };
    const make = () => createInteractiveStreamUiController({ adapter: adapter as any, channelType: 'feishu', chatId: 'chat', streamKey: 'passive', sessionId: 'session',
      streamState: createStreamState(1000), taskState: { structuredStreamUiActive: false, streamFinalized: false },
      statusTiming: { idleStartMs: 1000, heartbeatMs: 1000 }, deferUntilContent: true, stopCallbackData: 'stop', nowMs: () => 1000,
      setIntervalFn(fn) { timers.push(fn); return fn; }, clearIntervalFn() {}, ensureStarted() { calls.push('start'); },
      isCurrentTask: () => true, isAborted: () => false, endPreview() {}, normalizeFinalText: text => text });
    const empty = make(); empty.pushMetadata({ title: 'Passive' }); empty.startStatusHeartbeat();
    empty.feedback.pushTasks([{ id: 'old', title: 'old plan', status: 'in_progress' } as any]);
    timers.forEach(fn => fn());
    assert.equal(calls.length, 0, 'no adapter create/write is allowed for metadata-only passive replay');
    await empty.finalizeOnce('completed', ''); assert.equal(calls.length, 0);
    const fresh = make(); fresh.pushMetadata({ title: 'Passive' }); fresh.startStatusHeartbeat();
    fresh.feedback.pushText('A real new remote answer');
    assert(calls.includes('text')); assert(calls.includes('metadata')); assert(calls.includes('start'));
    await fresh.finalizeOnce('completed', 'A real new remote answer'); assert(calls.includes('end'));
  });

  it('stores action rows before starting structured stream UI', () => {
    const calls: string[] = [];
    const adapter = {
      onStreamActions() {
        calls.push('actions');
      },
    };

    const ok = pushStreamFeedbackActions({
      adapter: adapter as any,
      channelType: 'feishu',
      chatId: 'chat-1',
      streamKey: 'stream-1',
      ensureStarted() {
        calls.push('start');
      },
    }, [[{
      text: '停止',
      callbackData: 'clk-command:session-1:%2Fstop',
      type: 'danger',
    }]]);

    assert.equal(ok, true);
    assert.deepEqual(calls, ['actions', 'start']);
  });

  it('finalizes stream feedback through the adapter', async () => {
    initBridgeContext({
      store: {
        getSetting: () => null,
      } as never,
      llm: {} as never,
      permissions: {} as never,
      lifecycle: {},
    });
    const streamEnds: Array<{ status: 'completed' | 'interrupted' | 'error'; text: string; streamKey?: string }> = [];
    const adapter = {
      onStreamEnd(
        _chatId: string,
        status: 'completed' | 'interrupted' | 'error',
        responseText: string,
        streamKey?: string,
      ): Promise<boolean> {
        streamEnds.push({ status, text: responseText, streamKey });
        return Promise.resolve(true);
      },
    };

    try {
      const finalized = await finalizeStreamFeedback(
        {
          adapter: adapter as any,
          channelType: 'feishu-default',
          chatId: 'chat-1',
          streamKey: 'stream-1',
        },
        'completed',
        '最终回复',
      );

      assert.equal(finalized, true);
      assert.deepEqual(streamEnds, [{
        status: 'completed',
        text: '最终回复',
        streamKey: 'stream-1',
      }]);
    } finally {
      delete (globalThis as Record<string, unknown>).__bridge_context__;
    }
  });
});
