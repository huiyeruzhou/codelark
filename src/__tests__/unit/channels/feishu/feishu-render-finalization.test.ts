import '../../../setup/test-setup.js';
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { FeishuAdapter } from '../../../../channels/feishu/adapter.js';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
async function until(check: () => boolean) {
  const end = Date.now() + 5_000;
  while (!check()) {
    assert(Date.now() < end, 'card delivery did not reach expected state');
    await new Promise(resolve => setTimeout(resolve, 2));
  }
}
function fixture() {
  const adapter = new FeishuAdapter({ id: 'render-test', provider: 'feishu', enabled: true,
    alias: 'test', config: { appId: 'app', appSecret: 'secret', streamingEnabled: true } });
  const internal = adapter as any;
  const writes: Array<{ kind: string; data: any }> = [];
  let cards = 0;
  const record = (kind: string) => async (data: any) => { writes.push({ kind, data }); return {}; };
  internal.cardFlushBaseIntervalMs = 1;
  internal.cardRequestTimeoutMs = 200;
  internal.cardApiRequestTimeoutMs = 10;
  internal.cardFinalizeBlockingBudgetMs = 5;
  internal.restClient = {
    cardkit: { v1: {
      card: { create: async () => ({ data: { card_id: `card-${++cards}` } }),
        settings: record('settings'), update: record('update') },
      cardElement: { content: record('content'), update: record('element-update'),
        create: record('element-create'), patch: record('patch') },
    } },
    im: { message: {
      create: async (data: any) => { writes.push({ kind: 'message', data }); return { data: { message_id: `msg-${writes.length}` } }; },
      reply: async (data: any) => { writes.push({ kind: 'message', data }); return { data: { message_id: `msg-${writes.length}` } }; },
    }, messageReaction: { create: async () => ({}) } },
  };
  return { adapter, internal, writes };
}

it('finishes an old card after slow image rendering and message cleanup while the next turn starts', async () => {
  const f = fixture();
  const render = deferred();
  let rendering = false;
  const element = f.internal.cardMath.element.bind(f.internal.cardMath);
  f.internal.cardMath.element = async (node: any) => {
    if (String(node.content).includes('SLOW_IMAGE')) { rendering = true; await render.promise; }
    return element(node);
  };
  try {
    await f.internal.createStreamingCard('chat', undefined, 'old');
    f.adapter.onStreamText('chat', 'SLOW_IMAGE $x^2$ before terminal', 'old');
    await until(() => rendering);
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(f.internal.activeCards.get('old').consecutiveFlushFailures, 0, 'local rendering must not consume the API timeout');
    f.adapter.onStreamText('chat', 'SLOW_IMAGE $x^2$ COMPLETE_TAIL', 'old');
    assert.equal(await f.adapter.onStreamEnd('chat', 'completed', 'SLOW_IMAGE $x^2$ COMPLETE_TAIL', 'old'), true);
    f.adapter.onMessageEnd('chat', 'old');
    assert(f.internal.activeCards.has('old'), 'the background finalizer still owns this state');
    await f.internal.createStreamingCard('chat', undefined, 'next');
    render.resolve();
    await until(() => !f.internal.cardFinalizePromises.has('old'));
    const final = f.writes.filter(w => w.kind === 'update' && w.data.path.card_id === 'card-1').at(-1)!;
    assert(final);
    assert.match(final.data.data.card.data, /COMPLETE_TAIL/);
    assert.doesNotMatch(final.data.data.card.data, /"streaming_mode":true/);
    assert.equal(f.internal.activeCards.has('old'), false);
    assert(f.internal.activeCards.has('next'), 'the next turn is independent of old-card cleanup');
  } finally {
    render.resolve();
    await Promise.allSettled([...f.internal.cardFinalizePromises.values()]);
    f.adapter.onMessageEnd('chat', 'old'); f.adapter.onMessageEnd('chat', 'next');
  }
});

it('recovers the complete structured answer when background finalization fails after its foreground budget', async () => {
  const f = fixture();
  const release = deferred();
  f.internal.cardApiRequestTimeoutMs = 500;
  f.internal.restClient.cardkit.v1.card.update = async () => {
    await release.promise;
    return { code: 200810, msg: 'card id invalid' };
  };
  try {
    await f.internal.createStreamingCard('chat', undefined, 'old');
    f.adapter.onStreamHistory('chat', [
      { type: 'markdown', role: 'assistant', content: 'PRESERVED_HEAD\n\nPRESERVED_TAIL' },
    ], 'old');
    assert.equal(await f.adapter.onStreamEnd('chat', 'completed', '', 'old'), true);
    f.adapter.onMessageEnd('chat', 'old');
    release.resolve();
    await until(() => !f.internal.cardFinalizePromises.has('old'));
    const recovery = f.writes.filter(w => w.kind === 'message' && String(w.data.data.content).includes('PRESERVED_HEAD'));
    assert.equal(recovery.length, 1);
    assert.match(recovery[0].data.data.content, /PRESERVED_TAIL/);
    assert.doesNotMatch(recovery[0].data.data.content, /"streaming_mode":true/);
    assert.equal(f.internal.pendingCardCreateStates.has('old'), false);
  } finally {
    release.resolve();
    await Promise.allSettled([...f.internal.cardFinalizePromises.values()]);
    f.adapter.onMessageEnd('chat', 'old');
  }
});

it('discards a stale image refresh that completes after terminal delivery', async () => {
  const f = fixture();
  const release = deferred();
  const entered = deferred();
  const originalJson = f.internal.cardMath.json.bind(f.internal.cardMath);
  f.internal.cardMath.json = async (json: string) => {
    if (json.includes('OBSOLETE_IMAGE')) { entered.resolve(); await release.promise; }
    return originalJson(json);
  };
  try {
    await f.internal.createStreamingCard('chat', undefined, 'old');
    const state = f.internal.activeCards.get('old');
    const refresh = f.internal.flushFullCardRefresh('old', state, 'OBSOLETE_IMAGE', '', '');
    await entered.promise;
    await f.adapter.onStreamEnd('chat', 'completed', 'FINAL_ANSWER', 'old');
    await until(() => !f.internal.cardFinalizePromises.has('old'));
    release.resolve();
    await refresh;
    const updates = f.writes.filter(w => w.kind === 'update');
    assert(updates.some(w => w.data.data.card.data.includes('FINAL_ANSWER')));
    assert(!updates.some(w => w.data.data.card.data.includes('OBSOLETE_IMAGE')));
  } finally {
    release.resolve();
    f.adapter.onMessageEnd('chat', 'old');
  }
});
