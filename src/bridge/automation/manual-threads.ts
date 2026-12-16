import fs from 'node:fs';
import path from 'node:path';

import { CODELARK_HOME } from '../../configuration/paths.js';

const DATA_DIR = path.join(CODELARK_HOME, 'data');
const MANUAL_THREADS_PATH = path.join(DATA_DIR, 'manual-threads.json');
const MAX_MANUAL_THREAD_RECORDS = 500;

export interface ManualThreadRecord {
  channelType: string;
  chatId: string;
  threadKey: string;
  rootMessageId: string;
  bridgeSessionId: string;
  title?: string;
  createdAt: string;
  updatedAt: string;
}

const threadKeyLocks = new Map<string, Promise<unknown>>();

function makeRecordKey(channelType: string, chatId: string, threadKey: string): string {
  return JSON.stringify([channelType, chatId, threadKey]);
}

function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
}

function nowIso(): string {
  return new Date().toISOString();
}

function atomicWriteJson(filePath: string, value: unknown): void {
  ensureDir(path.dirname(filePath));
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(value, null, 2), 'utf-8');
  fs.renameSync(tmpPath, filePath);
}

function readManualThreadMap(): Record<string, ManualThreadRecord> {
  try {
    const parsed = JSON.parse(fs.readFileSync(MANUAL_THREADS_PATH, 'utf-8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed as Record<string, ManualThreadRecord>;
  } catch {
    return {};
  }
}

function pruneManualThreadMap(records: Record<string, ManualThreadRecord>): Record<string, ManualThreadRecord> {
  const entries = Object.entries(records);
  if (entries.length <= MAX_MANUAL_THREAD_RECORDS) return records;
  entries.sort((left, right) => {
    const rightTime = Date.parse(right[1].updatedAt || right[1].createdAt) || 0;
    const leftTime = Date.parse(left[1].updatedAt || left[1].createdAt) || 0;
    return rightTime - leftTime;
  });
  return Object.fromEntries(entries.slice(0, MAX_MANUAL_THREAD_RECORDS));
}

function writeManualThreadMap(records: Record<string, ManualThreadRecord>): void {
  atomicWriteJson(MANUAL_THREADS_PATH, pruneManualThreadMap(records));
}

export function getManualThread(
  channelType: string,
  chatId: string,
  threadKey: string,
): ManualThreadRecord | null {
  const key = makeRecordKey(channelType, chatId, threadKey);
  return readManualThreadMap()[key] || null;
}

export function upsertManualThread(input: {
  channelType: string;
  chatId: string;
  threadKey: string;
  rootMessageId: string;
  bridgeSessionId: string;
  title?: string;
}): ManualThreadRecord {
  const records = readManualThreadMap();
  const key = makeRecordKey(input.channelType, input.chatId, input.threadKey);
  const existing = records[key];
  const timestamp = nowIso();
  const next: ManualThreadRecord = {
    channelType: input.channelType,
    chatId: input.chatId,
    threadKey: input.threadKey,
    rootMessageId: input.rootMessageId,
    bridgeSessionId: input.bridgeSessionId,
    ...(input.title?.trim() ? { title: input.title.trim() } : existing?.title ? { title: existing.title } : {}),
    createdAt: existing?.rootMessageId === input.rootMessageId ? existing.createdAt : timestamp,
    updatedAt: timestamp,
  };
  records[key] = next;
  writeManualThreadMap(records);
  return next;
}

export function deleteManualThread(
  channelType: string,
  chatId: string,
  threadKey: string,
): boolean {
  const records = readManualThreadMap();
  const key = makeRecordKey(channelType, chatId, threadKey);
  if (!(key in records)) return false;
  delete records[key];
  writeManualThreadMap(records);
  return true;
}

export async function withManualThreadLock<T>(
  channelType: string,
  chatId: string,
  threadKey: string,
  fn: () => Promise<T>,
): Promise<T> {
  const lockKey = makeRecordKey(channelType, chatId, threadKey);
  const previous = threadKeyLocks.get(lockKey) || Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  threadKeyLocks.set(lockKey, current);
  await previous.catch(() => {});
  try {
    return await fn();
  } finally {
    if (threadKeyLocks.get(lockKey) === current) {
      threadKeyLocks.delete(lockKey);
    }
    release();
  }
}

export function resetManualThreadLocksForTests(): void {
  threadKeyLocks.clear();
}
