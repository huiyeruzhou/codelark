import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

import { CODELARK_HOME } from '../../configuration/paths.js';
import type { ChannelAddress } from '../../domain/channel.js';
import type { LoopDeadline } from './loop-deadline.js';

const DATA_DIR = path.join(CODELARK_HOME, 'data');
const THEN_TASKS_PATH = path.join(DATA_DIR, 'then-tasks.json');

export type ThenTaskStatus = 'pending' | 'running' | 'completed' | 'failed' | 'cancelled';

export interface ThenTask {
  id: string;
  bridgeSessionId: string;
  channelType: string;
  channelProvider?: string;
  channelAlias?: string;
  chatId: string;
  chatUserId?: string;
  chatDisplayName?: string;
  prompt: string;
  createdAt: string;
  updatedAt: string;
  status: ThenTaskStatus;
  triggeredAt?: string;
  completedAt?: string;
  lastError?: string;
  loop?: {
    triggeredCount: number;
    failureTimes: number[];
    pausedUntil?: string;
    deadline?: LoopDeadline;
  };
}

export interface CreateThenTaskInput {
  bridgeSessionId: string;
  address: ChannelAddress;
  prompt: string;
  loop?: boolean;
  deadline?: LoopDeadline;
}

function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
}

function nowIso(): string {
  return new Date().toISOString();
}

function atomicWriteJson(filePath: string, value: unknown): void {
  ensureDir(path.dirname(filePath));
  const tmpPath = `${filePath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(value, null, 2), 'utf-8');
  fs.renameSync(tmpPath, filePath);
}

function readThenTaskMap(): Record<string, ThenTask> {
  try {
    const parsed = JSON.parse(fs.readFileSync(THEN_TASKS_PATH, 'utf-8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed as Record<string, ThenTask>;
  } catch {
    return {};
  }
}

function writeThenTaskMap(tasks: Record<string, ThenTask>): void {
  atomicWriteJson(THEN_TASKS_PATH, tasks);
}

export function listThenTasks(options: {
  bridgeSessionId?: string;
  channelType?: string;
  chatId?: string;
  statuses?: ThenTaskStatus[];
} = {}): ThenTask[] {
  const statusSet = options.statuses ? new Set(options.statuses) : null;
  return Object.values(readThenTaskMap())
    .filter((task) => !options.bridgeSessionId || task.bridgeSessionId === options.bridgeSessionId)
    .filter((task) => !options.channelType || task.channelType === options.channelType)
    .filter((task) => !options.chatId || task.chatId === options.chatId)
    .filter((task) => !statusSet || statusSet.has(task.status))
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
}

export function getThenTask(taskId: string): ThenTask | null {
  return readThenTaskMap()[taskId] || null;
}

/** Keep the in-flight identity, but use the most recently requested input. */
function consolidateSessionLoops(tasks: Record<string, ThenTask>, bridgeSessionId: string): ThenTask | undefined {
  const loops = Object.values(tasks)
    .filter(task => task.bridgeSessionId === bridgeSessionId && task.loop && (task.status === 'pending' || task.status === 'running'))
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  if (loops.length <= 1) return loops[0];
  const current = loops.find(task => task.status === 'running') || loops[0];
  const latest = loops[loops.length - 1];
  // Legacy duplicates must never relax an existing budget by losing its cutoff.
  const deadline = loops.flatMap(task => task.loop?.deadline ? [task.loop.deadline] : [])
    .sort((a, b) => Date.parse(a.until) - Date.parse(b.until))[0];
  const timestamp = nowIso();
  const failureTimes = loops.flatMap(task => task.loop!.failureTimes).sort((a, b) => a - b);
  const recentFailures = failureTimes.filter(time => time >= Date.now() - 60_000);
  const pausedUntil = Math.max(0, ...loops.map(task => Date.parse(task.loop!.pausedUntil || '') || 0),
    recentFailures.length >= 3 ? recentFailures[recentFailures.length - 1] + 30 * 60_000 : 0);
  const merged: ThenTask = {
    ...latest,
    id: current.id,
    createdAt: current.createdAt,
    updatedAt: timestamp,
    status: current.status,
    triggeredAt: current.triggeredAt,
    completedAt: current.completedAt,
    lastError: current.lastError,
    loop: {
      triggeredCount: loops.reduce((sum, task) => sum + task.loop!.triggeredCount, 0),
      failureTimes,
      pausedUntil: pausedUntil ? new Date(pausedUntil).toISOString() : undefined,
      ...(deadline ? { deadline } : {}),
    },
  };
  for (const task of loops) {
    tasks[task.id] = task.id === current.id ? merged : {
      ...task, status: 'cancelled', updatedAt: timestamp, completedAt: timestamp,
      lastError: '已合并到同一会话的唯一 /loop。',
    };
  }
  return merged;
}

/** Repair persisted tasks from versions that allowed multiple loops per session. */
export function consolidateLoopTasks(): void {
  const tasks = readThenTaskMap();
  let changed = false;
  for (const sessionId of new Set(Object.values(tasks).filter(task => task.loop).map(task => task.bridgeSessionId))) {
    const active = Object.values(tasks).filter(task => task.bridgeSessionId === sessionId && task.loop
      && (task.status === 'pending' || task.status === 'running'));
    if (active.length > 1) {
      consolidateSessionLoops(tasks, sessionId);
      changed = true;
    }
  }
  if (changed) writeThenTaskMap(tasks);
}

export function createThenTask(input: CreateThenTaskInput): ThenTask {
  const tasks = readThenTaskMap();
  const timestamp = nowIso();
  const existing = input.loop ? consolidateSessionLoops(tasks, input.bridgeSessionId) : undefined;
  const task: ThenTask = {
    id: existing?.id || crypto.randomUUID(),
    createdAt: timestamp,
    status: 'pending',
    ...(input.loop ? { loop: { triggeredCount: 0, failureTimes: [] } } : {}),
    ...existing,
    bridgeSessionId: input.bridgeSessionId,
    channelType: input.address.channelType,
    channelProvider: input.address.channelProvider,
    channelAlias: input.address.channelAlias,
    chatId: input.address.chatId,
    chatUserId: input.address.userId,
    chatDisplayName: input.address.displayName,
    prompt: input.prompt,
    updatedAt: timestamp,
  };
  tasks[task.id] = task;
  if (task.loop && input.deadline) task.loop = { ...task.loop, deadline: input.deadline };
  writeThenTaskMap(tasks);
  return task;
}

export function updateThenTask(taskId: string, updates: Partial<ThenTask>): ThenTask | null {
  const tasks = readThenTaskMap();
  const existing = tasks[taskId];
  if (!existing) return null;
  const next: ThenTask = {
    ...existing,
    ...updates,
    id: existing.id,
    updatedAt: nowIso(),
  };
  tasks[taskId] = next;
  writeThenTaskMap(tasks);
  return next;
}

export function deleteThenTask(taskId: string): ThenTask | null {
  const tasks = readThenTaskMap();
  const existing = tasks[taskId];
  if (!existing) return null;
  delete tasks[taskId];
  writeThenTaskMap(tasks);
  return existing;
}

export function claimNextPendingThenTaskForSession(bridgeSessionId: string, now = Date.now()): ThenTask | null {
  const tasks = readThenTaskMap();
  if (Object.values(tasks).some(task => task.bridgeSessionId === bridgeSessionId && task.loop && task.status === 'running')) return null;
  const next = Object.values(tasks)
    .filter((task) => task.bridgeSessionId === bridgeSessionId && task.status === 'pending')
    .filter(task => !isLoopDeadlineReached(task, now))
    .filter(task => !task.loop?.pausedUntil || Date.parse(task.loop.pausedUntil) <= now)
    // A recurring input must not starve one-shot follow-ups.
    .sort((a, b) => Number(Boolean(a.loop)) - Number(Boolean(b.loop))
      || Date.parse(a.triggeredAt || a.createdAt) - Date.parse(b.triggeredAt || b.createdAt))[0];
  if (!next) return null;
  const timestamp = nowIso();
  const claimed: ThenTask = {
    ...next,
    status: 'running',
    triggeredAt: timestamp,
    updatedAt: timestamp,
    lastError: undefined,
    ...(next.loop ? { loop: { ...next.loop, triggeredCount: next.loop.triggeredCount + 1, pausedUntil: undefined } } : {}),
  };
  tasks[next.id] = claimed;
  writeThenTaskMap(tasks);
  return claimed;
}

export function isLoopDeadlineReached(task: ThenTask, now = Date.now()): boolean {
  // Invalid persisted cutoffs fail closed; legacy tasks with no cutoff are unlimited.
  return Boolean(task.loop?.deadline && !(Date.parse(task.loop.deadline.until) > now));
}

/** Settle an execution, not merely acceptance of its input. */
export function finishLoopIteration(taskId: string, outcome: 'completed' | 'failed' | 'aborted', detail?: string, now = Date.now()): ThenTask | null {
  const task = getThenTask(taskId);
  if (!task?.loop || task.status !== 'running') return null;
  const failureTimes = task.loop.failureTimes.filter(time => time >= now - 60_000);
  if (outcome === 'failed') failureTimes.push(now);
  const pausedUntil = Math.max(Date.parse(task.loop.pausedUntil || '') || 0,
    failureTimes.length >= 3 ? now + 30 * 60_000 : 0);
  return updateThenTask(taskId, {
    status: 'pending',
    lastError: outcome === 'failed' ? detail : undefined,
    loop: {
      ...task.loop,
      failureTimes,
      pausedUntil: pausedUntil > now ? new Date(pausedUntil).toISOString() : undefined,
    },
  });
}

export function pauseThenTasksForSession(bridgeSessionId: string): ThenTask[] {
  const tasks = readThenTaskMap();
  const paused: ThenTask[] = [];
  let changed = false;
  for (const [taskId, task] of Object.entries(tasks)) {
    if (task.bridgeSessionId !== bridgeSessionId) continue;
    if (task.status !== 'pending' && task.status !== 'running') continue;
    delete tasks[taskId];
    paused.push(task);
    changed = true;
  }
  if (changed) writeThenTaskMap(tasks);
  return paused;
}
