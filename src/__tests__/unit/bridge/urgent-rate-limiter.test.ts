import '../../setup/test-setup.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';

import {
  UrgentRateLimitError,
  UrgentRateLimiter,
  urgentRateLimitStatePath,
} from '../../../bridge/control/urgent-rate-limiter.js';

describe('UrgentRateLimiter', () => {
  const roots: string[] = [];

  afterEach(() => {
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  });

  it('enforces 1 urgent per minute and 10 per hour with persistent sliding windows', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'clk-urgent-rl-'));
    roots.push(root);
    const stateFile = urgentRateLimitStatePath(root);
    let clock = 1_700_000_000_000;

    const limiter = new UrgentRateLimiter({
      stateFilePath: stateFile,
      now: () => clock,
    });

    // 1st urgent succeeds
    const first = await limiter.runWithQuota({ execute: async () => 'om_1' });
    assert.equal(first.value, 'om_1');
    assert.equal(first.rateLimit.minuteUsed, 1);
    assert.equal(first.rateLimit.hourUsed, 1);

    // 30s later: blocked by 1/minute limit
    clock += 30_000;
    await assert.rejects(
      limiter.runWithQuota({ execute: async () => 'om_blocked' }),
      (err: unknown) => {
        assert.ok(err instanceof UrgentRateLimitError);
        assert.equal(err.reason, 'minute_limit');
        assert.equal(err.retryAfterSeconds, 30);
        return true;
      },
    );

    // Another instance reading persisted state is still blocked at +45s, then allowed at +61s
    clock += 15_000;
    const reloaded = new UrgentRateLimiter({
      stateFilePath: stateFile,
      now: () => clock,
    });
    await assert.rejects(
      reloaded.runWithQuota({ execute: async () => 'om_blocked_2' }),
      (err: unknown) => err instanceof UrgentRateLimitError && err.reason === 'minute_limit',
    );

    // Advance past 60s window and complete 9 more (total 10 within 1 hour)
    for (let i = 2; i <= 10; i += 1) {
      clock += 61_000;
      const res = await reloaded.runWithQuota({ execute: async () => `om_${i}` });
      assert.equal(res.rateLimit.hourUsed, i);
    }

    // Even after waiting >1 minute, the 11th within 1 hour is blocked by hour_limit
    clock += 120_000;
    await assert.rejects(
      reloaded.runWithQuota({ execute: async () => 'om_11' }),
      (err: unknown) => {
        assert.ok(err instanceof UrgentRateLimitError);
        assert.equal(err.reason, 'hour_limit');
        assert.equal(err.hourUsed, 10);
        assert.equal(err.hourLimit, 10);
        return true;
      },
    );

    // Advance past 1 hour from the 1st timestamp -> allowed again
    clock = 1_700_000_000_000 + 3_600_001;
    const eleventh = await reloaded.runWithQuota({ execute: async () => 'om_after_hour' });
    assert.equal(eleventh.value, 'om_after_hour');
  });

  it('does not consume quota when execution fails and serializes concurrent calls', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'clk-urgent-rl-fail-'));
    roots.push(root);
    const limiter = new UrgentRateLimiter({
      stateFilePath: urgentRateLimitStatePath(root),
      now: () => 1_700_000_000_000,
    });

    await assert.rejects(
      limiter.runWithQuota({
        execute: async () => {
          throw new Error('Feishu API 99991672');
        },
      }),
      /99991672/,
    );
    assert.equal(limiter.getSnapshot().minuteUsed, 0);
    assert.equal(limiter.getSnapshot().hourUsed, 0);

    // Concurrent burst: only 1 succeeds, the others hit minute_limit
    const results = await Promise.allSettled([
      limiter.runWithQuota({ execute: async () => 'ok-1' }),
      limiter.runWithQuota({ execute: async () => 'ok-2' }),
      limiter.runWithQuota({ execute: async () => 'ok-3' }),
    ]);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 2);

    // Idempotent replay succeeds without consuming additional quota
    const replayed = await limiter.runWithQuota({
      idempotencyKey: 'perm-card-1',
      execute: async () => 'should-not-run',
    }).catch((err) => err);
    assert.ok(replayed instanceof UrgentRateLimitError);

    const limiter2 = new UrgentRateLimiter({
      stateFilePath: urgentRateLimitStatePath(root),
      now: () => 1_700_000_120_000,
    });
    const firstKeyed = await limiter2.runWithQuota({
      idempotencyKey: 'perm-card-2',
      execute: async () => 'om_perm_2',
    });
    assert.equal(firstKeyed.deduplicated, false);
    const secondKeyed = await limiter2.runWithQuota({
      idempotencyKey: 'perm-card-2',
      execute: async () => 'should-not-run',
    });
    assert.equal(secondKeyed.deduplicated, true);
    assert.equal(secondKeyed.value, 'om_perm_2');
  });
});
