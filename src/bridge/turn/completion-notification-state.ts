import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { CODELARK_HOME } from '../../configuration/paths.js';
import type { BridgeMirrorRecord } from '../../runtime/contracts.js';

interface GoalState {
  status: string;
  updatedAt: number;
  events: string[];
  completion?: { turnKey: string; turnId?: string; notified: boolean };
}

interface NotificationState {
  inputs: Record<string, { userId: string; notified?: boolean }>;
  goals: Record<string, GoalState>;
  notices?: Record<string, { inputMessageIds: string[]; replyToMessageId?: string; retryAt: number }>;
}

function statePath(sessionId: string): string {
  return path.join(CODELARK_HOME, 'data', 'completion-notifications', `${createHash('sha256').update(sessionId).digest('hex')}.json`);
}

export function readCompletionNotificationState(sessionId: string): NotificationState {
  const file = statePath(sessionId);
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as NotificationState;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { inputs: {}, goals: {} };
    throw error;
  }
}

function save(sessionId: string, state: NotificationState): void {
  const file = statePath(sessionId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(state));
  fs.renameSync(`${file}.tmp`, file);
}

export function recordCompletionInput(sessionId: string, messageId: string, userId: string): void {
  const state = readCompletionNotificationState(sessionId);
  if (state.inputs[messageId]) return;
  state.inputs[messageId] = { userId };
  save(sessionId, state);
}

/** Observe structured native state only. An unseen complete snapshot is not a transition. */
export function observeCompletionGoal(sessionId: string, threadId: string, turnKey: string, record: BridgeMirrorRecord): void {
  // Without a stable native identity, a new goal cannot be distinguished from
  // a replay. Keep displaying such events, but do not invent notification IDs.
  if (record.type !== 'goal_status' || !record.goalStatus || !record.goalId) return;
  const state = readCompletionNotificationState(sessionId);
  const id = `${threadId}:${record.goalId}`;
  const previous = state.goals[id];
  if (previous?.events.includes(record.signature)) return;
  const timestamp = record.goalUpdatedAt !== undefined
    ? record.goalUpdatedAt < 1e12 ? record.goalUpdatedAt * 1000 : record.goalUpdatedAt
    : Date.parse(record.timestamp);
  if (!Number.isFinite(timestamp)) return;
  if (previous && timestamp < previous.updatedAt) return;
  const next: GoalState = {
    status: record.goalStatus,
    updatedAt: timestamp,
    events: [...(previous?.events || []), record.signature],
    ...(previous?.completion ? { completion: previous.completion } : {}),
  };
  if (previous?.status === 'active' && next.status === 'complete' && !next.completion) {
    next.completion = { turnKey, turnId: record.turnId, notified: false };
  }
  state.goals[id] = next;
  save(sessionId, state);
}

/** Seed only unseen goals from the latest persisted snapshot, without replaying historical transitions. */
export function seedCompletionGoals(sessionId: string, threadId: string, records: BridgeMirrorRecord[]): void {
  const state = readCompletionNotificationState(sessionId);
  const latest = new Map<string, BridgeMirrorRecord>();
  for (const record of records) if (record.type === 'goal_status' && record.goalId) latest.set(record.goalId, record);
  for (const [id, record] of latest) {
    if (!state.goals[`${threadId}:${id}`]) observeCompletionGoal(sessionId, threadId, '', record);
  }
}

export function markCompletionNotified(sessionId: string, inputs: string[], goals: string[]): void {
  // Re-read after network IO so newly accepted inputs/events are not overwritten.
  const state = readCompletionNotificationState(sessionId);
  for (const id of inputs) if (state.inputs[id]) state.inputs[id].notified = true;
  for (const id of goals) if (state.goals[id]?.completion) state.goals[id].completion!.notified = true;
  save(sessionId, state);
}

export function scheduleCompletionNotice(sessionId: string, turnKey: string, inputMessageIds: string[], replyToMessageId?: string): void {
  const state = readCompletionNotificationState(sessionId);
  state.notices ??= {};
  state.notices[turnKey] = { inputMessageIds, replyToMessageId, retryAt: Date.now() + 60_000 };
  save(sessionId, state);
}

/** Persist terminal obligations before asynchronous card delivery can be interrupted. */
export function queueCompletionNotice(sessionId: string, turnKey: string, inputMessageIds: string[]): void {
  const state = readCompletionNotificationState(sessionId);
  const inputs = inputMessageIds.filter(id => state.inputs[id] && !state.inputs[id].notified);
  const hasGoal = Object.values(state.goals).some(goal => goal.completion?.turnKey === turnKey && !goal.completion.notified);
  if (!inputs.length && !hasGoal) return;
  state.notices ??= {};
  const previous = state.notices[turnKey];
  state.notices[turnKey] = {
    ...previous,
    inputMessageIds: [...new Set([...(previous?.inputMessageIds || []), ...inputs])],
    retryAt: previous?.retryAt ?? Date.now() + 60_000,
  };
  save(sessionId, state);
}

export function clearCompletionNotice(sessionId: string, turnKey: string): void {
  const state = readCompletionNotificationState(sessionId);
  if (!state.notices?.[turnKey]) return;
  delete state.notices[turnKey];
  save(sessionId, state);
}
