import fs from 'node:fs';

import {
  advanceBridgeMirrorCursor,
  filterDuplicateAssistantEvents,
  reconcileBridgeMirrorCursor,
} from './cursor.js';
import type { BridgeMirrorRecord, MirrorJsonlSource } from '../../runtime/contracts.js';
import {
  resetMirrorReadState,
  type BridgeMirrorSubscription,
  type MirrorFileSnapshot,
} from './subscription-state.js';

export function statMirrorFile(filePath: string): MirrorFileSnapshot | null {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return null;
    return {
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      identity: `${stat.dev}:${stat.ino}`,
    };
  } catch {
    return null;
  }
}

export function refreshMirrorSubscriptionSource(
  subscription: BridgeMirrorSubscription,
  filePath: string | null,
  reconciledAt: string,
): boolean {
  const filePathChanged = subscription.filePath !== filePath;
  subscription.filePath = filePath;
  subscription.status = filePath ? 'watching' : 'stale';
  if (filePathChanged) {
    subscription.dirty = true;
    resetMirrorReadState(subscription);
  }
  subscription.lastReconciledAt = reconciledAt;
  return filePathChanged;
}

export function markMirrorSnapshotMissing(subscription: BridgeMirrorSubscription): void {
  subscription.status = 'stale';
  subscription.dirty = true;
  resetMirrorReadState(subscription);
}

export function isMirrorSnapshotUnchanged(
  subscription: BridgeMirrorSubscription,
  snapshot: MirrorFileSnapshot,
): boolean {
  return !subscription.dirty
    && subscription.fileIdentity === snapshot.identity
    && subscription.fileSize === snapshot.size
    && subscription.fileMtimeMs === snapshot.mtimeMs;
}

export function readMirrorDeliverableRecords(
  subscription: BridgeMirrorSubscription,
  snapshot: MirrorFileSnapshot,
  source: MirrorJsonlSource,
) {
  let deliverableRecords: BridgeMirrorRecord[] = [];
  let unknownKinds: string[] = [];
  let recoveredStateRecords: BridgeMirrorRecord[] = [];
  let notificationRecoveryRecords: BridgeMirrorRecord[] | undefined;
  let reset = false;

  const requiresFullRecover = !subscription.cursor.initialized
    || source.readMode === 'snapshot'
    || source.readModeForPath?.(subscription.filePath!) === 'snapshot'
    || subscription.fileOffset === 0
    || (subscription.fileIdentity !== null && subscription.fileIdentity !== snapshot.identity)
    || (subscription.fileSize !== null && snapshot.size < subscription.fileOffset)
    || (
      subscription.fileSize !== null
      && snapshot.size === subscription.fileOffset
      && subscription.fileMtimeMs !== null
      && snapshot.mtimeMs !== subscription.fileMtimeMs
    );

  if (requiresFullRecover) {
    const previousCursor = subscription.cursor;
    const fullDelta = source.readDelta(
      subscription.filePath!,
      0,
      snapshot.size,
      '',
      null,
      [],
      subscription.threadId,
    );
    notificationRecoveryRecords = fullDelta.records;
    // A Cursor writer can expose an empty file between truncate and rewrite.
    // Preserve the last observed identity instead of turning the next snapshot
    // into a fresh history stream.
    const delta = source.runtime === 'cursor' && previousCursor.initialized && fullDelta.records.length === 0
      ? { nextCursor: previousCursor, deliverableRecords: [], reset: false }
      : reconcileBridgeMirrorCursor(
        subscription.cursor,
        fullDelta.records,
        source.runtime === 'cursor',
      );
    subscription.cursor = delta.nextCursor;
    reset = delta.reset || !previousCursor.initialized;
    // Cursor rewrites its snapshot transcript in place.  Signatures for an
    // already-delivered turn can therefore disappear or change across a
    // Bridge restart, and turn-id recovery alone may return that old turn plus
    // every later record.  The persisted delivery watermark is the durable
    // lower bound on recovery. A matching cursor already deduplicates by
    // identity (including CLI snapshots): its late results/terminal may
    // legitimately predate the last IM delivery and must not be discarded.
    const recoveryCandidates = !previousCursor.initialized && subscription.lastDeliveredAt
      ? fullDelta.records
      : delta.deliverableRecords;
    const initialRecoveryRecords = subscription.lastDeliveredAt
      && (!previousCursor.initialized || (source.runtime === 'cursor' && delta.reset))
      ? recoveryCandidates.filter((record) => (
          Boolean(record.timestamp) && record.timestamp > subscription.lastDeliveredAt!
        ))
      : recoveryCandidates;
    deliverableRecords = filterDuplicateAssistantEvents(previousCursor, initialRecoveryRecords);
    subscription.trailingText = '';
    subscription.fileOffset = snapshot.size;
    subscription.activeMirrorTurnId = fullDelta.nextTurnId;
    // 消息 cursor 只决定是否再次投递；恢复正在执行的轮次不能受它影响。
    if (fullDelta.nextTurnId) {
      recoveredStateRecords = fullDelta.records.filter((record) => record.turnId === fullDelta.nextTurnId);
    } else {
      const start = fullDelta.records.findLastIndex((record) => record.type === 'task_started');
      const terminal = fullDelta.records.findLast((record) => record.type === 'task_complete' || record.type === 'task_aborted');
      recoveredStateRecords = start >= 0 ? fullDelta.records.slice(start) : terminal ? [terminal] : [];
    }
    subscription.activeSpecialCallIds = new Set(fullDelta.nextSpecialCallIds);
    unknownKinds = fullDelta.unknownKinds;
  } else if (snapshot.size > subscription.fileOffset || subscription.trailingText) {
    const previousCursor = subscription.cursor;
    const delta = source.readDelta(
      subscription.filePath!,
      subscription.fileOffset,
      snapshot.size,
      subscription.trailingText,
      subscription.activeMirrorTurnId,
      subscription.activeSpecialCallIds,
      subscription.threadId,
    );
    deliverableRecords = filterDuplicateAssistantEvents(previousCursor, delta.records);
    subscription.cursor = advanceBridgeMirrorCursor(subscription.cursor, delta.records);
    subscription.trailingText = delta.trailingText;
    subscription.fileOffset = delta.nextOffset;
    subscription.activeMirrorTurnId = delta.nextTurnId;
    subscription.activeSpecialCallIds = new Set(delta.nextSpecialCallIds);
    unknownKinds = delta.unknownKinds;
  }

  subscription.fileSize = snapshot.size;
  subscription.fileMtimeMs = snapshot.mtimeMs;
  subscription.fileIdentity = snapshot.identity;
  subscription.dirty = false;

  if (source.readSupplementalDelta) {
    const supplemental = source.readSupplementalDelta(
      subscription.filePath!,
      subscription.supplementalOffset,
      subscription.supplementalTrailingText,
      latestMirrorTimestamp(subscription),
      subscription.activeMirrorTurnId,
    );
    subscription.supplementalOffset = supplemental.nextOffset;
    subscription.supplementalTrailingText = supplemental.trailingText;
    deliverableRecords.push(...supplemental.records);
  }

  return {
    records: deliverableRecords,
    reset,
    recoveredStateRecords,
    notificationRecoveryRecords,
    unknownKinds,
  };
}

function latestMirrorTimestamp(subscription: BridgeMirrorSubscription): string | null {
  const timestamps = [subscription.cursor.lastEventTimestamp, subscription.lastDeliveredAt]
    .filter((value): value is string => Boolean(value));
  return timestamps.sort().at(-1) || null;
}
