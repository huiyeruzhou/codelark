import type { BridgeMirrorRecord } from '../../runtime/contracts.js';
import type { MirrorReadPosition } from '../../domain/session.js';

export interface BridgeMirrorCursor {
  initialized: boolean;
  lastEventSignature?: string;
  lastEventTimestamp?: string;
  lastEventType?: BridgeMirrorRecord['type'];
  lastEventRole?: BridgeMirrorRecord['role'];
  lastEventContent?: string;
  lastEventTurnId?: string;
  lastEventCount: number;
  seenTurnSignatures?: string[];
  directTurnIds?: string[];
  /** 未完成的直接轮次在进程恢复时交给 mirror 继续观察。 */
  directActiveTurnId?: string;
  replyTarget?: MirrorReadPosition['replyTarget'];
}

export interface BridgeMirrorDelta {
  nextCursor: BridgeMirrorCursor;
  deliverableRecords: BridgeMirrorRecord[];
  reset: boolean;
}

function makeCursor(records: BridgeMirrorRecord[], previous?: BridgeMirrorCursor | null, trackTurn = false): BridgeMirrorCursor {
  const lastEvent = records.length > 0 ? records[records.length - 1] : undefined;
  return {
    initialized: true,
    lastEventSignature: lastEvent?.signature,
    lastEventTimestamp: lastEvent?.timestamp,
    lastEventType: lastEvent?.type,
    lastEventRole: lastEvent?.role,
    lastEventContent: lastEvent?.content,
    lastEventTurnId: lastEvent?.turnId,
    lastEventCount: records.length,
    ...(previous?.replyTarget ? { replyTarget: previous.replyTarget } : {}),
    ...(previous?.directTurnIds ? { directTurnIds: previous.directTurnIds, directActiveTurnId: previous.directActiveTurnId } : {}),
    ...(trackTurn && lastEvent?.turnId ? { seenTurnSignatures: [...new Set([
      ...(previous?.lastEventTurnId === lastEvent.turnId ? previous.seenTurnSignatures || [] : []),
      ...records.filter(record => record.turnId === lastEvent.turnId).map(record => record.signature),
    ])] } : {}),
  };
}

export function advanceBridgeMirrorCursor(
  cursor: BridgeMirrorCursor | null | undefined,
  appendedRecords: BridgeMirrorRecord[],
): BridgeMirrorCursor {
  if (appendedRecords.length === 0) {
    return cursor
      ? { ...cursor }
      : {
          initialized: false,
          lastEventCount: 0,
        };
  }

  if (!cursor?.initialized) {
    return makeCursor(appendedRecords, cursor);
  }

  const lastEvent = appendedRecords[appendedRecords.length - 1];
  return {
    initialized: true,
    lastEventSignature: lastEvent?.signature,
    lastEventTimestamp: lastEvent?.timestamp,
    lastEventType: lastEvent?.type,
    lastEventRole: lastEvent?.role,
    lastEventContent: lastEvent?.content,
    lastEventTurnId: lastEvent?.turnId,
    lastEventCount: cursor.lastEventCount + appendedRecords.length,
    ...(cursor.replyTarget ? { replyTarget: cursor.replyTarget } : {}),
    ...(cursor.directTurnIds ? { directTurnIds: cursor.directTurnIds, directActiveTurnId: cursor.directActiveTurnId } : {}),
  };
}

export function filterDuplicateAssistantEvents(
  cursor: BridgeMirrorCursor | null | undefined,
  records: BridgeMirrorRecord[],
): BridgeMirrorRecord[] {
  if (records.length === 0) return records;
  let startIndex = 0;

  while (
    startIndex < records.length
    && cursor?.lastEventType === 'message'
    && cursor?.lastEventRole === 'assistant'
    && records[startIndex]?.type === 'message'
    && records[startIndex]?.role === 'assistant'
    && cursor.lastEventContent === records[startIndex]?.content
  ) {
    startIndex += 1;
  }

  return startIndex === 0 ? records : records.slice(startIndex);
}

function findLastEventIndex(records: BridgeMirrorRecord[], signature: string): number {
  for (let index = records.length - 1; index >= 0; index -= 1) {
    if (records[index]?.signature === signature) {
      return index;
    }
  }
  return -1;
}

function collectEventsAfterTimestamp(
  records: BridgeMirrorRecord[],
  timestamp: string | undefined,
): BridgeMirrorRecord[] {
  if (!timestamp) return [];
  return records.filter((event) => Boolean(event.timestamp) && event.timestamp > timestamp);
}

function collectEventsAfterTurn(
  records: BridgeMirrorRecord[],
  turnId: string | undefined,
): BridgeMirrorRecord[] | null {
  if (!turnId) return null;
  const lastTurnIndex = records.findLastIndex((event) => event.turnId === turnId);
  return lastTurnIndex >= 0 ? records.slice(lastTurnIndex + 1) : null;
}

function collectSameTurnAssistantRevision(
  cursor: BridgeMirrorCursor,
  records: BridgeMirrorRecord[],
): BridgeMirrorRecord[] {
  if (
    cursor.lastEventType !== 'message'
    || cursor.lastEventRole !== 'assistant'
    || !cursor.lastEventTurnId
  ) return [];
  const revisedAssistantIndex = records.findIndex((event) => (
    event.turnId === cursor.lastEventTurnId
    && event.type === 'message'
    && event.role === 'assistant'
    && event.signature !== cursor.lastEventSignature
  ));
  if (revisedAssistantIndex < 0) return [];
  return records.slice(revisedAssistantIndex);
}

export function reconcileBridgeMirrorCursor(
  cursor: BridgeMirrorCursor | null | undefined,
  records: BridgeMirrorRecord[],
  recoverByTurnId = false,
): BridgeMirrorDelta {
  const nextCursor = makeCursor(records, cursor, recoverByTurnId);

  if (!cursor?.initialized) {
    return {
      nextCursor,
      deliverableRecords: [],
      reset: false,
    };
  }

  if (records.length === 0) {
    return {
      nextCursor,
      deliverableRecords: [],
      reset: cursor.lastEventCount > 0,
    };
  }

  // Cursor rewrites snapshots and appends SQLite tool completions at the end
  // of a turn. New text/tools may therefore appear BEFORE the last seen row.
  // Retain identities for the current turn (including temporarily removed
  // revisions), across restarts, and release them when the next turn begins.
  if (recoverByTurnId && cursor.lastEventTurnId && cursor.seenTurnSignatures) {
    const start = records.findIndex(record => record.turnId === cursor.lastEventTurnId);
    if (start >= 0) {
      const seen = new Set(cursor.seenTurnSignatures);
      const closedCurrentTurn = cursor.lastEventType === 'task_complete'
        || cursor.lastEventType === 'task_aborted'
        || seen.has(`${cursor.lastEventTurnId}:end`);
      const deliverableRecords = records.slice(start).filter((record) => {
        if (closedCurrentTurn && record.turnId === cursor.lastEventTurnId) return false;
        return !seen.has(record.signature);
      });
      return { nextCursor, deliverableRecords, reset: false };
    }
  }

  if (cursor.lastEventSignature) {
    const lastSeenIndex = findLastEventIndex(records, cursor.lastEventSignature);
    if (lastSeenIndex === -1) {
      if (recoverByTurnId) {
        const sameTurnRevision = collectSameTurnAssistantRevision(cursor, records);
        if (sameTurnRevision.length > 0) {
          return {
            nextCursor,
            deliverableRecords: sameTurnRevision,
            reset: true,
          };
        }
        const eventsAfterTurn = collectEventsAfterTurn(records, cursor.lastEventTurnId);
        if (eventsAfterTurn && eventsAfterTurn.length > 0) {
          return {
            nextCursor,
            deliverableRecords: eventsAfterTurn,
            reset: true,
          };
        }
      }
      const recoveredEvents = collectEventsAfterTimestamp(records, cursor.lastEventTimestamp);
      return {
        nextCursor,
        deliverableRecords: recoveredEvents,
        reset: true,
      };
    }
    return {
      nextCursor,
      deliverableRecords: records.slice(lastSeenIndex + 1),
      reset: false,
    };
  }

  if (cursor.lastEventCount === 0) {
    return {
      nextCursor,
      deliverableRecords: cursor.lastEventTimestamp
        ? collectEventsAfterTimestamp(records, cursor.lastEventTimestamp)
        : records,
      reset: false,
    };
  }

  if (records.length < cursor.lastEventCount) {
    const recoveredEvents = collectEventsAfterTimestamp(records, cursor.lastEventTimestamp);
    return {
      nextCursor,
      deliverableRecords: recoveredEvents,
      reset: true,
    };
  }

  return {
    nextCursor,
    deliverableRecords: records.slice(cursor.lastEventCount),
    reset: false,
  };
}
