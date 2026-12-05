import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const DEFAULT_URGENT_MINUTE_LIMIT = 1;
export const DEFAULT_URGENT_MINUTE_WINDOW_MS = 60_000;
export const DEFAULT_URGENT_HOUR_LIMIT = 10;
export const DEFAULT_URGENT_HOUR_WINDOW_MS = 3_600_000;

export type UrgentRateLimitReason = 'minute_limit' | 'hour_limit';

export interface UrgentRateLimitSnapshot {
  minuteUsed: number;
  minuteLimit: number;
  hourUsed: number;
  hourLimit: number;
  nextAvailableAt?: string;
}

export class UrgentRateLimitError extends Error {
  readonly statusCode = 429;
  readonly code = 'URGENT_RATE_LIMITED';
  readonly reason: UrgentRateLimitReason;
  readonly retryAfterMs: number;
  readonly retryAfterSeconds: number;
  readonly minuteUsed: number;
  readonly minuteLimit: number;
  readonly hourUsed: number;
  readonly hourLimit: number;

  constructor(params: {
    reason: UrgentRateLimitReason;
    retryAfterMs: number;
    minuteUsed: number;
    minuteLimit: number;
    hourUsed: number;
    hourLimit: number;
  }) {
    const retryAfterSeconds = Math.max(1, Math.ceil(params.retryAfterMs / 1000));
    const message = params.reason === 'minute_limit'
      ? `加急过于频繁：1 分钟内最多加急 ${params.minuteLimit} 次（当前已用 ${params.minuteUsed}/${params.minuteLimit}），请 ${retryAfterSeconds} 秒后再试。`
      : `加急已达小时上限：1 小时内最多加急 ${params.hourLimit} 次（当前已用 ${params.hourUsed}/${params.hourLimit}），请 ${retryAfterSeconds} 秒后再试。`;
    super(message);
    this.name = 'UrgentRateLimitError';
    this.reason = params.reason;
    this.retryAfterMs = Math.max(0, params.retryAfterMs);
    this.retryAfterSeconds = retryAfterSeconds;
    this.minuteUsed = params.minuteUsed;
    this.minuteLimit = params.minuteLimit;
    this.hourUsed = params.hourUsed;
    this.hourLimit = params.hourLimit;
  }
}

interface PersistedUrgentRateLimitState {
  version: 1;
  timestamps: number[];
}

export interface UrgentRateLimiterOptions {
  stateFilePath: string;
  minuteLimit?: number;
  minuteWindowMs?: number;
  hourLimit?: number;
  hourWindowMs?: number;
  now?: () => number;
}

export function urgentRateLimitStatePath(codelarkHome: string): string {
  return path.join(codelarkHome, 'data', 'urgent-rate-limit.json');
}

export class UrgentRateLimiter {
  private readonly stateFilePath: string;
  private readonly minuteLimit: number;
  private readonly minuteWindowMs: number;
  private readonly hourLimit: number;
  private readonly hourWindowMs: number;
  private readonly now: () => number;
  private queue: Promise<void> = Promise.resolve();
  private idempotencyResults = new Map<string, unknown>();

  constructor(options: UrgentRateLimiterOptions) {
    this.stateFilePath = options.stateFilePath;
    this.minuteLimit = Math.max(1, options.minuteLimit ?? DEFAULT_URGENT_MINUTE_LIMIT);
    this.minuteWindowMs = Math.max(1_000, options.minuteWindowMs ?? DEFAULT_URGENT_MINUTE_WINDOW_MS);
    this.hourLimit = Math.max(1, options.hourLimit ?? DEFAULT_URGENT_HOUR_LIMIT);
    this.hourWindowMs = Math.max(this.minuteWindowMs, options.hourWindowMs ?? DEFAULT_URGENT_HOUR_WINDOW_MS);
    this.now = options.now ?? (() => Date.now());
  }

  private readTimestamps(currentTime: number): number[] {
    try {
      if (!fs.existsSync(this.stateFilePath)) return [];
      const parsed = JSON.parse(fs.readFileSync(this.stateFilePath, 'utf8')) as Partial<PersistedUrgentRateLimitState>;
      const raw = Array.isArray(parsed?.timestamps) ? parsed.timestamps : [];
      const cutoff = currentTime - this.hourWindowMs;
      return raw
        .filter((value): value is number => typeof value === 'number' && Number.isFinite(value) && value > cutoff && value <= currentTime + 60_000)
        .sort((a, b) => a - b);
    } catch {
      return [];
    }
  }

  private writeTimestamps(timestamps: number[]): void {
    const dir = path.dirname(this.stateFilePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${this.stateFilePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
    const payload: PersistedUrgentRateLimitState = {
      version: 1,
      timestamps,
    };
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
    fs.renameSync(tmp, this.stateFilePath);
  }

  private computeWindowState(timestamps: number[], currentTime: number): {
    hourTimestamps: number[];
    minuteTimestamps: number[];
    blocked?: UrgentRateLimitError;
    nextAvailableAt?: string;
  } {
    const hourCutoff = currentTime - this.hourWindowMs;
    const minuteCutoff = currentTime - this.minuteWindowMs;
    const hourTimestamps = timestamps.filter((ts) => ts > hourCutoff);
    const minuteTimestamps = hourTimestamps.filter((ts) => ts > minuteCutoff);

    let blocked: UrgentRateLimitError | undefined;
    let nextWaitMs = 0;

    if (minuteTimestamps.length >= this.minuteLimit) {
      const oldestMinute = minuteTimestamps[0]!;
      nextWaitMs = Math.max(nextWaitMs, oldestMinute + this.minuteWindowMs - currentTime);
      blocked = new UrgentRateLimitError({
        reason: 'minute_limit',
        retryAfterMs: oldestMinute + this.minuteWindowMs - currentTime,
        minuteUsed: minuteTimestamps.length,
        minuteLimit: this.minuteLimit,
        hourUsed: hourTimestamps.length,
        hourLimit: this.hourLimit,
      });
    } else if (hourTimestamps.length >= this.hourLimit) {
      const oldestHour = hourTimestamps[0]!;
      nextWaitMs = Math.max(nextWaitMs, oldestHour + this.hourWindowMs - currentTime);
      blocked = new UrgentRateLimitError({
        reason: 'hour_limit',
        retryAfterMs: oldestHour + this.hourWindowMs - currentTime,
        minuteUsed: minuteTimestamps.length,
        minuteLimit: this.minuteLimit,
        hourUsed: hourTimestamps.length,
        hourLimit: this.hourLimit,
      });
    }

    return {
      hourTimestamps,
      minuteTimestamps,
      blocked,
      ...(nextWaitMs > 0 ? { nextAvailableAt: new Date(currentTime + nextWaitMs).toISOString() } : {}),
    };
  }

  getSnapshot(): UrgentRateLimitSnapshot {
    const currentTime = this.now();
    const state = this.computeWindowState(this.readTimestamps(currentTime), currentTime);
    return {
      minuteUsed: state.minuteTimestamps.length,
      minuteLimit: this.minuteLimit,
      hourUsed: state.hourTimestamps.length,
      hourLimit: this.hourLimit,
      ...(state.nextAvailableAt ? { nextAvailableAt: state.nextAvailableAt } : {}),
    };
  }

  async runWithQuota<T>(options: {
    idempotencyKey?: string;
    execute: () => Promise<T>;
  }): Promise<{ value: T; rateLimit: UrgentRateLimitSnapshot; deduplicated: boolean }> {
    const run = async (): Promise<{ value: T; rateLimit: UrgentRateLimitSnapshot; deduplicated: boolean }> => {
      const key = options.idempotencyKey?.trim();
      if (key && this.idempotencyResults.has(key)) {
        return {
          value: this.idempotencyResults.get(key) as T,
          rateLimit: this.getSnapshot(),
          deduplicated: true,
        };
      }

      const checkTime = this.now();
      const existing = this.readTimestamps(checkTime);
      const windowState = this.computeWindowState(existing, checkTime);
      if (windowState.blocked) {
        throw windowState.blocked;
      }

      const value = await options.execute();

      const recordTime = Math.max(checkTime, this.now());
      const refreshed = this.readTimestamps(recordTime);
      const updated = [...refreshed, recordTime].filter((ts) => ts > recordTime - this.hourWindowMs);
      this.writeTimestamps(updated);

      if (key) {
        if (this.idempotencyResults.size >= 200) {
          const oldestKey = this.idempotencyResults.keys().next().value;
          if (oldestKey !== undefined) this.idempotencyResults.delete(oldestKey);
        }
        this.idempotencyResults.set(key, value);
      }

      const afterState = this.computeWindowState(updated, recordTime);
      return {
        value,
        rateLimit: {
          minuteUsed: afterState.minuteTimestamps.length,
          minuteLimit: this.minuteLimit,
          hourUsed: afterState.hourTimestamps.length,
          hourLimit: this.hourLimit,
          ...(afterState.nextAvailableAt ? { nextAvailableAt: afterState.nextAvailableAt } : {}),
        },
        deduplicated: false,
      };
    };

    const next = this.queue.then(run, run);
    this.queue = next.then(() => undefined, () => undefined);
    return next;
  }
}
