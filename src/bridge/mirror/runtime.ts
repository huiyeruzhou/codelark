import fs from 'node:fs';

import type {
  BridgeMirrorRecord,
  CodexSessionSummary,
} from '../../runtime/codex/session-index.js';
import { createCodexMirrorJsonlSource } from '../../runtime/codex/session-index/mirror-source.js';
import type { BaseChannelAdapter } from '../../channels/contracts.js';
import {
  enqueuePendingMirrorDeliveries,
  removePendingMirrorDeliveries,
  selectPendingMirrorDeliveries,
  type FinalizedBridgeMirrorTurn,
} from './turns.js';
import type { BridgeMirrorSubscription } from './subscription-state.js';
import {
  clearMirrorSubscriptionFailure,
  createMirrorSubscription,
  recordMirrorSubscriptionFailure,
  updateMirrorSubscription,
} from './subscription-state.js';
import {
  isMirrorSnapshotUnchanged,
  markMirrorSnapshotMissing,
  readMirrorDeliverableRecords,
  refreshMirrorSubscriptionSource,
  statMirrorFile,
} from './reconcile-core.js';
import { buildMirrorDeliveryPlan } from './delivery-plan.js';
import {
  buildMirrorSubscriptionRegistryPlan,
  getMirrorRegistryBindingActivityTier,
} from './subscription-registry.js';
import { runMirrorReconcileBatch, type MirrorReconcileStatus } from './reconcile-batch.js';
import { getSessionCodexThreadId } from '../../domain/session-runtime.js';
import type { MirrorJsonlSource, MirrorJsonlSourceSummary } from '../../runtime/contracts.js';
import type { BridgeTurnRuntime } from '../turn/turn-types.js';
import type { MirrorReadPosition } from '../../domain/session.js';
import { getCodexAppServerSession } from '../../runtime/codex/app-server-registry.js';
import type { CodexAppServerLifecycle } from '../../runtime/codex/app-server-lifecycle.js';

export interface BridgeMirrorRuntimeState {
  running: boolean;
  adapters: Map<string, BaseChannelAdapter>;
  mirrorSubscriptions: Map<string, BridgeMirrorSubscription>;
  mirrorWakeTimer: NodeJS.Timeout | null;
  mirrorSyncInFlight: boolean;
  activeTasks: Map<string, unknown>;
}

export interface MirrorRuntimeBinding {
  id: string;
  channelType: string;
  chatId: string;
  bridgeSessionId: string;
  createdAt?: string;
  updatedAt?: string;
  lastActivityAt?: string;
}

export interface MirrorRuntimeSession {
  runtime?: {
    activeRuntime?: 'codex' | 'claude' | 'kimi' | 'cursor' | 'zcode' | 'doubao' | 'agy' | 'acp';
    codex?: {
      threadId?: string | null;
      appServerEndpoint?: string;
    };
    claude?: {
      sessionId?: string | null;
      cwd?: string | null;
    };
    kimi?: {
      sessionId?: string | null;
      cwd?: string | null;
    };
    cursor?: {
      provider?: 'tmux' | 'desktop' | 'acp';
      sessionProvider?: 'tmux' | 'acp';
      transport?: 'cli' | 'desktop';
      sessionId?: string | null;
      cwd?: string | null;
    };
    zcode?: {
      sessionId?: string | null;
      cwd?: string | null;
    };
    doubao?: {
      sessionId?: string | null;
      cwd?: string | null;
    };
    general?: {
      workingDirectory?: string;
    };
  };
  mirror_last_event_at?: string | null;
  mirror_read_position?: MirrorReadPosition;
  last_progress_at?: string;
}

export interface CreateMirrorRuntimeOptions {
  watchDebounceMs: number;
  danglingThreadRetryLimit: number;
  failureSuspendThreshold: number;
  failureSuspendMs: number;
  reconcileConcurrency?: number;
  slowReconcileSubscriptionMs?: number;
  activeBindingWindowMs?: number;
  coldReconcileIntervalMs?: number;
}

export interface CreateMirrorRuntimeDeps {
  getProtocolSession?(sessionId: string): {
    threadId: string;
    endpoint: string;
    direct?: boolean;
    directTurnIds?: Set<string>;
    lifecycle: Pick<CodexAppServerLifecycle, 'recordsAfter' | 'onChange' | 'snapshot'>;
  } | undefined;
  mirrorSource?: MirrorJsonlSource;
  filterHistorySync?(subscription: BridgeMirrorSubscription, records: BridgeMirrorRecord[], checkpointAt?: string, recovering?: boolean): Promise<{ records: BridgeMirrorRecord[]; hold: boolean; discardBefore?: string; notify?: () => Promise<void> }>;
  runtimeLabel?: string;
  nowIso(): string;
  describeUnknownError(error: unknown): string;
  listChannelChats(): MirrorRuntimeBinding[];
  getSession(sessionId: string): MirrorRuntimeSession | null | undefined;
  clearSessionMirrorThreadId?(sessionId: string): void;
  clearSessionCodexThreadId(sessionId: string): void;
  getCodexSessionByThreadIdSafe(threadId: string, context: string): CodexSessionSummary | null;
  getSessionMirrorThreadId?(session: MirrorRuntimeSession): string | null | undefined;
  getSessionMirrorCwd?(session: MirrorRuntimeSession): string | null | undefined;
  getMirrorSourceSummary?(
    source: MirrorJsonlSource,
    threadId: string,
    cwd: string | null | undefined,
    context: string,
    session?: MirrorRuntimeSession,
  ): MirrorJsonlSourceSummary | null;
  hasSessionMirrorSource?(session: MirrorRuntimeSession | null | undefined): boolean;
  syncMirrorSessionStateSafe(sessionId: string, context: string): void;
  filterSuppressedMirrorRecords(sessionId: string, records: BridgeMirrorRecord[]): BridgeMirrorRecord[];
  observeSessionHealthRecords(sessionId: string, threadId: string, records: BridgeMirrorRecord[]): void;
  recoverCompletionNotifications?(subscription: BridgeMirrorSubscription, records: BridgeMirrorRecord[]): void;
  routeRuntimeRecords?(
    runtime: BridgeTurnRuntime,
    sessionId: string,
    threadId: string,
    records: BridgeMirrorRecord[],
  ): Promise<{ claimed: BridgeMirrorRecord[]; unclaimed: BridgeMirrorRecord[]; terminalClaimed: boolean }>;
  routeCodexRecords?(
    sessionId: string,
    threadId: string,
    records: BridgeMirrorRecord[],
  ): Promise<{ claimed: BridgeMirrorRecord[]; unclaimed: BridgeMirrorRecord[]; terminalClaimed: boolean }>;
  consumeMirrorRecords(subscription: BridgeMirrorSubscription, records: BridgeMirrorRecord[]): FinalizedBridgeMirrorTurn[];
  flushTimedOutMirrorTurn(subscription: BridgeMirrorSubscription): FinalizedBridgeMirrorTurn | null;
  hasPendingMirrorWork(subscription: BridgeMirrorSubscription): boolean;
  consumeBufferedMirrorTurns(subscription: BridgeMirrorSubscription): FinalizedBridgeMirrorTurn[];
  stopMirrorStreaming(
    subscription: BridgeMirrorSubscription,
    status?: 'completed' | 'interrupted',
  ): void;
  deliverMirrorTurns(
    subscription: BridgeMirrorSubscription,
    turns: FinalizedBridgeMirrorTurn[],
  ): Promise<{ deliveredCount: number; error?: unknown }>;
}

export interface MirrorRuntime {
  claimDirectMirrorTurn(sessionId: string, threadId: string, turnId: string, completed?: boolean, replyTarget?: MirrorInputOrigin): boolean;
  updateDirectMirrorReplyTarget(sessionId: string, replyTarget: MirrorInputOrigin, expectedTurnId?: string): void;
  resetMirrorSessionForInteractiveRun(sessionId: string): void;
  reconcileMirrorSubscriptions(): Promise<void>;
  clearMirrorSubscriptions(): void;
}

type MirrorInputOrigin = Omit<NonNullable<MirrorReadPosition['replyTarget']>, 'turnId'>;

export function createMirrorRuntime(
  getState: () => BridgeMirrorRuntimeState,
  options: CreateMirrorRuntimeOptions,
  deps: CreateMirrorRuntimeDeps,
): MirrorRuntime {
  const mirrorSource = deps.mirrorSource || createCodexMirrorJsonlSource();
  const runtimeLabel = deps.runtimeLabel || 'Codex';
  const runtimeName: BridgeTurnRuntime = mirrorSource.runtime;
  const protocolSubscriptions = new Map<string, {
    lifecycle: Pick<CodexAppServerLifecycle, 'recordsAfter' | 'onChange' | 'snapshot'>;
    threadId: string;
    cursor: number;
    unsubscribe: () => void;
  }>();
  const getProtocolSession = (sessionId: string) => runtimeName === 'codex'
    ? (deps.getProtocolSession || getCodexAppServerSession)(sessionId) : undefined;
  const isProtocolSession = (sessionId: string, session: MirrorRuntimeSession) => runtimeName === 'codex'
    && Boolean(session.runtime?.codex?.appServerEndpoint || getProtocolSession(sessionId));

  function syncProtocolSubscription(subscription: BridgeMirrorSubscription): void {
    const protocol = getProtocolSession(subscription.sessionId);
    const existing = protocolSubscriptions.get(subscription.bindingId);
    if (existing && protocol?.lifecycle === existing.lifecycle && subscription.threadId === existing.threadId) return;
    existing?.unsubscribe();
    protocolSubscriptions.delete(subscription.bindingId);
    if (!protocol || protocol.threadId !== subscription.threadId) return;
    protocolSubscriptions.set(subscription.bindingId, {
      lifecycle: protocol.lifecycle,
      threadId: protocol.threadId,
      // App-server sequence numbers are process-local.  After a Bridge restart
      // the lifecycle bootstraps the latest summarized turn, so cursor zero
      // means "replay restored state", not "new since the last IM delivery".
      // Establish a fresh protocol baseline on attachment. Live records
      // arriving after this point are still observed by onChange.
      cursor: protocol.lifecycle.recordsAfter(protocol.threadId).cursor,
      unsubscribe: protocol.lifecycle.onChange((threadId) => {
        if (threadId !== subscription.threadId) return;
        subscription.dirty = true;
        scheduleMirrorWake();
      }),
    });
  }
  const getSessionMirrorThreadId = deps.getSessionMirrorThreadId
    || ((session: MirrorRuntimeSession) => getSessionCodexThreadId(session));
  const hasSessionMirrorSource = deps.hasSessionMirrorSource
    || ((session: MirrorRuntimeSession | null | undefined) => Boolean(getSessionCodexThreadId(session)));
  const getSessionMirrorCwd = deps.getSessionMirrorCwd
    || ((_session: MirrorRuntimeSession) => undefined);
  const getMirrorSourceSummary = deps.getMirrorSourceSummary
    || ((_source: MirrorJsonlSource, threadId: string, _cwd: string | null | undefined, context: string) => {
      const summary = deps.getCodexSessionByThreadIdSafe(threadId, context);
      return summary
        ? {
          threadId: summary.threadId,
          filePath: summary.filePath,
          cwd: summary.cwd,
          updatedAt: summary.lastEventAt,
        }
        : null;
    });
  const clearSessionMirrorThreadId = deps.clearSessionMirrorThreadId || deps.clearSessionCodexThreadId;
  const statMirrorSource = (filePath: string) => mirrorSource.statSnapshot?.(filePath) || statMirrorFile(filePath);

  function logSlowMirrorSubscriptionStage(
    subscription: BridgeMirrorSubscription,
    stage: string,
    elapsedMs: number,
    extra: Record<string, unknown> = {},
  ): void {
    const thresholdMs = Math.max(1, options.slowReconcileSubscriptionMs || 60_000);
    if (elapsedMs < thresholdMs) return;
    console.warn(`[bridge-manager] Slow ${runtimeLabel} mirror subscription reconcile stage:`, {
      event: 'perf.mirror.subscription_stage',
      runtime: runtimeName,
      runtime_label: runtimeLabel,
      stage,
      binding_id: subscription.bindingId,
      session_id: subscription.sessionId ?? null,
      thread_id: subscription.threadId ?? null,
      duration_ms: elapsedMs,
      ...extra,
    });
  }

  async function measureMirrorSubscriptionStage<T>(
    subscription: BridgeMirrorSubscription,
    stage: string,
    work: () => Promise<T>,
    extra: Record<string, unknown> = {},
  ): Promise<T> {
    const startedAt = Date.now();
    try {
      return await work();
    } finally {
      logSlowMirrorSubscriptionStage(subscription, stage, Date.now() - startedAt, extra);
    }
  }

  function closeMirrorWatcher(subscription: BridgeMirrorSubscription): void {
    if (subscription.watcher) {
      try {
        subscription.watcher.close();
      } catch {
        // best effort
      }
    }
    subscription.watcher = null;
    subscription.watcherTarget = null;
  }

  function scheduleMirrorWake(delayMs = options.watchDebounceMs): void {
    const state = getState();
    if (!state.running) return;
    if (state.mirrorWakeTimer) return;

    state.mirrorWakeTimer = setTimeout(() => {
      state.mirrorWakeTimer = null;
      void reconcileMirrorSubscriptions().catch((err) => {
        console.error('[bridge-manager] Mirror wake reconcile failed:', deps.describeUnknownError(err));
      });
    }, delayMs);
  }

  function watchMirrorFile(subscription: BridgeMirrorSubscription, filePath: string | null): void {
    if (!filePath) {
      closeMirrorWatcher(subscription);
      return;
    }
    const watchPath = mirrorSource.watchPath?.(filePath) || filePath;
    if (subscription.watcherTarget === watchPath && subscription.watcher) {
      return;
    }

    closeMirrorWatcher(subscription);
    try {
      subscription.watcher = fs.watch(watchPath, () => {
        subscription.dirty = true;
        scheduleMirrorWake();
      });
      subscription.watcherTarget = watchPath;
    } catch {
      subscription.watcher = null;
      subscription.watcherTarget = null;
    }
  }

  function removeMirrorSubscription(bindingId: string): void {
    const state = getState();
    const existing = state.mirrorSubscriptions.get(bindingId);
    if (!existing) return;
    // 删除按binding持有的订阅前，把读取位置留在会话上供下一个群接续。
    deps.syncMirrorSessionStateSafe(existing.sessionId, 'mirror subscription detach checkpoint');
    deps.stopMirrorStreaming(existing);
    protocolSubscriptions.get(bindingId)?.unsubscribe();
    protocolSubscriptions.delete(bindingId);
    closeMirrorWatcher(existing);
    state.mirrorSubscriptions.delete(bindingId);
    deps.syncMirrorSessionStateSafe(existing.sessionId, 'mirror subscription removal');
  }

  function clearDanglingMirrorThread(subscription: BridgeMirrorSubscription, reason: string): void {
    const session = deps.getSession(subscription.sessionId);
    const currentThreadId = getSessionCodexThreadId(session) || subscription.threadId;
    console.warn(
      `[bridge-manager] Clearing dangling ${runtimeLabel} thread ${currentThreadId} for session ${subscription.sessionId}: ${reason}`,
    );
    clearSessionMirrorThreadId(subscription.sessionId);
    removeMirrorSubscription(subscription.bindingId);
  }

  function upsertMirrorSubscription(binding: MirrorRuntimeBinding): void {
    const state = getState();
    const session = deps.getSession(binding.bridgeSessionId);
    if (!session) {
      removeMirrorSubscription(binding.id);
      return;
    }

    const threadId = getSessionMirrorThreadId(session)?.trim() || '';
    if (!threadId) {
      removeMirrorSubscription(binding.id);
      return;
    }

    const existing = state.mirrorSubscriptions.get(binding.id);
    const protocol = isProtocolSession(binding.bridgeSessionId, session);
    const promotedSource = existing?.threadId === threadId && existing.filePath
      ? mirrorSource.refreshSource?.(threadId, existing.filePath, getSessionMirrorCwd(session) || undefined)
      : null;
    const filePath = protocol ? null : promotedSource?.filePath || (existing?.threadId === threadId && existing.filePath
      ? existing.filePath
      : getMirrorSourceSummary(
          mirrorSource,
          threadId,
          getSessionMirrorCwd(session),
          'mirror subscription sync',
          session,
        )?.filePath || null);
    const activityTier = getMirrorRegistryBindingActivityTier(binding, {
      activeBindingWindowMs: options.activeBindingWindowMs,
      nowMs: Date.now(),
    });
    const readPosition = session.mirror_read_position?.threadId === threadId
      ? session.mirror_read_position
      : !session.mirror_read_position && session.last_progress_at
        ? { threadId, lastEventTimestamp: session.last_progress_at, lastEventCount: 0 }
        : undefined;

    if (!existing) {
      const created = createMirrorSubscription({
        bindingId: binding.id,
        sessionId: binding.bridgeSessionId,
        channelType: binding.channelType,
        chatId: binding.chatId,
        threadId,
        filePath,
        lastDeliveredAt: session.mirror_last_event_at || null,
        readPosition,
        activityTier,
      });
      watchMirrorFile(created, filePath);
      state.mirrorSubscriptions.set(binding.id, created);
      syncProtocolSubscription(created);
      deps.syncMirrorSessionStateSafe(binding.bridgeSessionId, 'mirror subscription create');
      return;
    }

    const { previousSessionId, threadChanged, filePathChanged } = updateMirrorSubscription(existing, {
      sessionId: binding.bridgeSessionId,
      channelType: binding.channelType,
      chatId: binding.chatId,
      threadId,
      filePath,
      lastDeliveredAt: session.mirror_last_event_at || null,
      readPosition,
      activityTier,
    });
    if (threadChanged || filePathChanged) {
      deps.stopMirrorStreaming(existing);
    }
    watchMirrorFile(existing, filePath);
    syncProtocolSubscription(existing);
    if (previousSessionId !== binding.bridgeSessionId) {
      deps.syncMirrorSessionStateSafe(previousSessionId, 'mirror subscription rebind previous session');
    }
    deps.syncMirrorSessionStateSafe(binding.bridgeSessionId, 'mirror subscription upsert');
  }

  function syncMirrorSubscriptionSet(): void {
    const state = getState();
    const plan = buildMirrorSubscriptionRegistryPlan(
      deps.listChannelChats(),
      state.adapters.keys(),
      state.mirrorSubscriptions.keys(),
      deps.getSession,
      hasSessionMirrorSource,
      {
        activeBindingWindowMs: options.activeBindingWindowMs,
        nowMs: Date.now(),
      },
    );

    for (const conflict of plan.rejectedDuplicateBindings) {
      console.error('[bridge-manager] Rejected duplicate mirror binding for one session:', {
        sessionId: conflict.kept.bridgeSessionId,
        keptBindingId: conflict.kept.id,
        keptChatId: conflict.kept.chatId,
        rejectedBindingId: conflict.rejected.id,
        rejectedChatId: conflict.rejected.chatId,
      });
    }

    // 同一轮同步可能同时看到旧绑定移除和新绑定建立，必须先保存旧读取位置。
    for (const bindingId of plan.removeBindingIds) {
      removeMirrorSubscription(bindingId);
    }
    for (const binding of plan.upsertBindings) {
      try {
        upsertMirrorSubscription(binding);
      } catch (error) {
        console.error(
          `[bridge-manager] Failed to sync mirror subscription for binding ${binding.id}:`,
          error,
        );
      }
    }
  }

  async function reconcileMirrorSubscription(
    subscription: BridgeMirrorSubscription,
  ): Promise<MirrorReconcileStatus> {
    const session = deps.getSession(subscription.sessionId);
    if (!session) {
      removeMirrorSubscription(subscription.bindingId);
      return 'processed';
    }

    if (subscription.suspendedUntil && Date.now() < subscription.suspendedUntil) {
      deps.syncMirrorSessionStateSafe(subscription.sessionId, 'mirror suspension');
      return 'suspended';
    }
    if (subscription.suspendedUntil) {
      subscription.suspendedUntil = null;
    }

    const protocol = isProtocolSession(subscription.sessionId, session);
    const checkpointAt = subscription.lastReconciledAt || subscription.cursor.lastEventTimestamp || subscription.lastDeliveredAt || undefined;
    let recovering = false;
    let deliverableRecords: BridgeMirrorRecord[];
    if (protocol) {
      syncProtocolSubscription(subscription);
      const source = protocolSubscriptions.get(subscription.bindingId);
      if (!source) {
        subscription.status = 'stale';
        deps.syncMirrorSessionStateSafe(subscription.sessionId, 'app-server connection unavailable');
        return 'processed';
      }
      const delta = source.lifecycle.recordsAfter(subscription.threadId, source.cursor);
      source.cursor = delta.cursor;
      const owner = getProtocolSession(subscription.sessionId);
      deliverableRecords = delta.records.filter((record) => !owner?.direct && !(record.turnId && owner?.directTurnIds?.has(record.turnId)));
      subscription.dirty = false;
      subscription.status = source.lifecycle.snapshot(subscription.threadId).connection === 'ready' ? 'watching' : 'stale';
      subscription.lastReconciledAt = deps.nowIso();
    } else {
      let snapshot = subscription.filePath ? statMirrorSource(subscription.filePath) : null;
      if (!snapshot) {
        const sourceSummary = getMirrorSourceSummary(
          mirrorSource,
          subscription.threadId,
          getSessionMirrorCwd(session),
          'mirror reconcile',
          session,
        );
        if (!sourceSummary) {
          if (!getState().activeTasks.has(subscription.sessionId)) {
            subscription.missingThreadPolls += 1;
            if (subscription.missingThreadPolls >= options.danglingThreadRetryLimit) {
              clearDanglingMirrorThread(subscription, `${runtimeLabel} thread no longer exists locally`);
              return 'processed';
            }
          }
        } else {
          subscription.missingThreadPolls = 0;
        }
        refreshMirrorSubscriptionSource(subscription, sourceSummary?.filePath || null, deps.nowIso());
        watchMirrorFile(subscription, subscription.filePath);

        if (!subscription.filePath) {
          deps.syncMirrorSessionStateSafe(subscription.sessionId, 'mirror reconcile without file');
          return 'processed';
        }
        snapshot = statMirrorSource(subscription.filePath);
      } else {
        subscription.missingThreadPolls = 0;
        subscription.lastReconciledAt = deps.nowIso();
      }

      if (!snapshot) {
        markMirrorSnapshotMissing(subscription);
        deps.syncMirrorSessionStateSafe(subscription.sessionId, 'mirror reconcile missing snapshot');
        return 'processed';
      }

      const sourceChanged = await mirrorSource.refresh?.(subscription.threadId, subscription.filePath!);
      if (sourceChanged && subscription.filePath) {
        snapshot = statMirrorSource(subscription.filePath) || snapshot;
      }
      const unchanged = isMirrorSnapshotUnchanged(subscription, snapshot);
      if (unchanged && !sourceChanged && !deps.hasPendingMirrorWork(subscription) && !mirrorSource.readSupplementalDelta) {
        deps.syncMirrorSessionStateSafe(subscription.sessionId, 'mirror reconcile unchanged snapshot');
        return 'processed';
      }

      const readResult = readMirrorDeliverableRecords(subscription, snapshot, mirrorSource);
      if (readResult.notificationRecoveryRecords) {
        deps.recoverCompletionNotifications?.(subscription, readResult.notificationRecoveryRecords);
      }
      if (readResult.recoveredStateRecords.length > 0 && !getState().activeTasks.has(subscription.sessionId)) {
        deps.observeSessionHealthRecords(subscription.sessionId, subscription.threadId, readResult.recoveredStateRecords);
      }
      deliverableRecords = readResult.records;
      recovering = readResult.reset;
      for (const kind of readResult.unknownKinds) {
        if (subscription.unknownMirrorKindsSeen.has(kind)) continue;
        subscription.unknownMirrorKindsSeen.add(kind);
        console.warn(
          `[bridge-manager] Unhandled ${runtimeLabel} mirror event for thread ${subscription.threadId}: ${kind}`,
        );
      }
    }
    // 已由原生直接流消费的轮次不能排入后台补发；包括晚到结果和重写快照。
    const excludeDirect = (records: BridgeMirrorRecord[]) => {
      const directTurnIds = new Set(subscription.cursor.directTurnIds);
      return records.filter(record => !record.turnId || !directTurnIds.has(record.turnId));
    };
    deliverableRecords = excludeDirect(deliverableRecords);
    subscription.bufferedRecords = excludeDirect(subscription.bufferedRecords);
    const unsuppressedRecords = !protocol && deliverableRecords.length > 0
      ? deps.filterSuppressedMirrorRecords(subscription.sessionId, deliverableRecords)
      : deliverableRecords;
    let routeResult: { claimed: BridgeMirrorRecord[]; unclaimed: BridgeMirrorRecord[]; terminalClaimed: boolean };
    if (unsuppressedRecords.length > 0 && deps.routeRuntimeRecords) {
      routeResult = await measureMirrorSubscriptionStage(
        subscription,
        'route_records',
        () => deps.routeRuntimeRecords!(runtimeName, subscription.sessionId, subscription.threadId, unsuppressedRecords),
        { record_count: unsuppressedRecords.length },
      );
    } else if (unsuppressedRecords.length > 0 && deps.routeCodexRecords) {
      routeResult = await measureMirrorSubscriptionStage(
        subscription,
        'route_records',
        () => deps.routeCodexRecords!(subscription.sessionId, subscription.threadId, unsuppressedRecords),
        { record_count: unsuppressedRecords.length },
      );
    } else {
      routeResult = { claimed: [], unclaimed: unsuppressedRecords, terminalClaimed: false };
    }
    let mirrorRecords = routeResult.terminalClaimed
      ? unsuppressedRecords
      : routeResult.unclaimed;

    if (deps.filterHistorySync) {
      const filtered = await deps.filterHistorySync(subscription, mirrorRecords, checkpointAt, recovering);
      mirrorRecords = filtered.records;
      if (filtered.discardBefore) {
        const cutoff = Date.parse(filtered.discardBefore);
        const keep = (record: { timestamp: string }) => {
          const timestamp = Date.parse(record.timestamp);
          return !Number.isFinite(timestamp) || timestamp > cutoff;
        };
        if (subscription.pendingTurn && !keep({ timestamp: subscription.pendingTurn.startedAt })) {
          deps.stopMirrorStreaming(subscription, 'interrupted');
          subscription.pendingTurn = null;
        }
        subscription.pendingDeliveries = subscription.pendingDeliveries.filter(keep);
        subscription.bufferedRecords = subscription.bufferedRecords.filter(keep);
      }
      if (filtered.hold) {
        if (subscription.pendingTurn) deps.stopMirrorStreaming(subscription, 'interrupted');
        subscription.pendingTurn = null;
        subscription.pendingDeliveries = [];
        subscription.bufferedRecords = [];
        deps.syncMirrorSessionStateSafe(subscription.sessionId, 'mirror history awaiting choice');
        await filtered.notify?.();
        return 'processed';
      }
      await filtered.notify?.();
    }
    if (mirrorRecords.length > 0) {
      deps.observeSessionHealthRecords(subscription.sessionId, subscription.threadId, mirrorRecords);
    }
    const blocked = getState().activeTasks.has(subscription.sessionId);
    const deliveryPlan = buildMirrorDeliveryPlan(subscription, mirrorRecords, {
      blocked,
      // 上面的异步路由/历史检查期间，direct 可能刚确认原生轮次；入队前重读归属。
      filterSuppressedRecords: (sessionId, records) => protocol ? excludeDirect(records)
        : deps.filterSuppressedMirrorRecords(sessionId, excludeDirect(records)),
      flushTimedOutTurn: (currentSubscription) => protocol ? null : deps.flushTimedOutMirrorTurn(currentSubscription),
      consumeBufferedTurns: (currentSubscription) => protocol
        ? deps.consumeMirrorRecords(currentSubscription, currentSubscription.bufferedRecords.splice(0))
        : deps.consumeBufferedMirrorTurns(currentSubscription),
    });

    if (deliveryPlan.finalizedTurns.length > 0) {
      enqueuePendingMirrorDeliveries(subscription, deliveryPlan.finalizedTurns);
    }

    const turnsToAttempt = selectPendingMirrorDeliveries(subscription, blocked);
    if (turnsToAttempt.length > 0) {
      const deliveryResult = await measureMirrorSubscriptionStage(
        subscription,
        'deliver_turns',
        () => deps.deliverMirrorTurns(subscription, turnsToAttempt),
        { turn_count: turnsToAttempt.length },
      );
      if (deliveryResult.deliveredCount > 0) {
        removePendingMirrorDeliveries(subscription, turnsToAttempt.slice(0, deliveryResult.deliveredCount));
      }
      if (deliveryResult.error) {
        const error = deliveryResult.error;
        console.warn('[bridge-manager] Mirror delivery failed:', error instanceof Error ? error.message : error);
      }
    }

    deps.syncMirrorSessionStateSafe(subscription.sessionId, deliveryPlan.syncReason);
    return 'processed';
  }

  async function handleMirrorSubscriptionReconcileFailure(
    subscription: BridgeMirrorSubscription,
    error: unknown,
  ): Promise<void> {
    try {
      deps.stopMirrorStreaming(subscription, 'interrupted');
      const suspended = recordMirrorSubscriptionFailure(
        subscription,
        options.failureSuspendThreshold,
        options.failureSuspendMs,
      );
      if (suspended) {
        console.warn(
          `[bridge-manager] Mirror subscription for thread ${subscription.threadId} is suspended for ${Math.round(options.failureSuspendMs / 1000)}s after ${subscription.consecutiveFailures} consecutive failures`,
        );
      }
      console.error(
        `[bridge-manager] Mirror reconcile failed for thread ${subscription.threadId}:`,
        deps.describeUnknownError(error),
      );
      deps.syncMirrorSessionStateSafe(subscription.sessionId, 'mirror reconcile failure');
    } catch (recoveryError) {
      console.error(
        `[bridge-manager] Mirror reconcile recovery failed for thread ${subscription.threadId}:`,
        deps.describeUnknownError(recoveryError),
      );
      console.error(
        `[bridge-manager] Original mirror reconcile error for thread ${subscription.threadId}:`,
        deps.describeUnknownError(error),
      );
    }
  }

  function hasColdSubscriptionDue(subscription: BridgeMirrorSubscription, nowMs: number): boolean {
    if (subscription.activityTier !== 'cold') return true;
    if (subscription.dirty || deps.hasPendingMirrorWork(subscription)) return true;
    if (subscription.pendingDeliveries.length > 0) return true;
    return !subscription.nextColdReconcileAt || nowMs >= subscription.nextColdReconcileAt;
  }

  function selectSubscriptionsForReconcile(subscriptions: BridgeMirrorSubscription[]): BridgeMirrorSubscription[] {
    const nowMs = Date.now();
    return subscriptions.filter((subscription) => hasColdSubscriptionDue(subscription, nowMs));
  }

  async function reconcileMirrorSubscriptions(): Promise<void> {
    const state = getState();
    if (!state.running || state.mirrorSyncInFlight) return;
    state.mirrorSyncInFlight = true;

    try {
      await runMirrorReconcileBatch({
        syncSubscriptionSet: syncMirrorSubscriptionSet,
        getSubscriptions: () => selectSubscriptionsForReconcile(Array.from(state.mirrorSubscriptions.values())),
        reconcileSubscription: async (subscription) => {
          const result = await reconcileMirrorSubscription(subscription);
          if (subscription.activityTier === 'cold') {
            const intervalMs = Math.max(1, options.coldReconcileIntervalMs || 60_000);
            subscription.nextColdReconcileAt = Date.now() + intervalMs;
          }
          return result;
        },
        clearFailureState: clearMirrorSubscriptionFailure,
        handleFailure: handleMirrorSubscriptionReconcileFailure,
        logBatchError: (stage, error) => {
          console.error(
            `[bridge-manager] Mirror reconcile failed during ${stage}:`,
            deps.describeUnknownError(error),
          );
        },
        concurrency: options.reconcileConcurrency,
        slowSubscriptionThresholdMs: options.slowReconcileSubscriptionMs,
        logSlowSubscription: (summary) => {
          console.warn(`[bridge-manager] Slow ${runtimeLabel} mirror subscription reconcile:`, {
            event: 'perf.mirror.subscription',
            runtime: runtimeName,
            runtime_label: runtimeLabel,
            status: summary.status,
            binding_id: summary.bindingId,
            session_id: summary.sessionId ?? null,
            thread_id: summary.threadId ?? null,
            duration_ms: summary.elapsedMs,
          });
        },
        logBatchSummary: (summary) => {
          const hasProblem = summary.failed > 0 || summary.suspended > 0;
          if (summary.total === 0 || (!hasProblem && summary.elapsedMs < 5_000)) return;
          console.log(`[bridge-manager] ${runtimeLabel} mirror reconcile batch summary:`, {
            event: 'perf.mirror.batch',
            runtime: runtimeName,
            runtime_label: runtimeLabel,
            status: hasProblem ? 'attention' : 'slow',
            total: summary.total,
            processed: summary.processed,
            suspended: summary.suspended,
            failed: summary.failed,
            concurrency: summary.concurrency,
            duration_ms: summary.elapsedMs,
          });
        },
      });
    } finally {
      state.mirrorSyncInFlight = false;
    }
  }

  function clearMirrorSubscriptions(): void {
    const state = getState();
    for (const bindingId of Array.from(state.mirrorSubscriptions.keys())) {
      removeMirrorSubscription(bindingId);
    }
  }

  function resetMirrorSessionForInteractiveRun(sessionId: string): void {
    const state = getState();
    for (const subscription of state.mirrorSubscriptions.values()) {
      if (subscription.sessionId !== sessionId) continue;
      deps.stopMirrorStreaming(subscription, 'interrupted');
      if (subscription.pendingTurn) {
        subscription.pendingTurn.streamStarted = false;
      }
    }
  }

  function claimDirectMirrorTurn(sessionId: string, threadId: string, turnId: string, completed = false, replyTarget?: MirrorInputOrigin): boolean {
    const tryClaim = (): boolean => {
      let claimed = false;
      for (const subscription of getState().mirrorSubscriptions.values()) {
        if (subscription.sessionId !== sessionId || subscription.threadId !== threadId) continue;
        const ids = subscription.cursor.directTurnIds ??= [];
        if (!ids.includes(turnId)) ids.push(turnId);
        subscription.cursor.directActiveTurnId = completed ? undefined : turnId;
        if (replyTarget) subscription.cursor.replyTarget = { ...replyTarget, turnId };
        else if (subscription.cursor.replyTarget?.turnId !== turnId) subscription.cursor.replyTarget = undefined;
        subscription.bufferedRecords = subscription.bufferedRecords.filter(record => record.turnId !== turnId);
        claimed = true;
      }
      if (claimed) deps.syncMirrorSessionStateSafe(sessionId, 'native direct turn ownership');
      return claimed;
    };
    if (tryClaim()) return true;
    syncMirrorSubscriptionSet();
    return tryClaim();
  }

  function updateDirectMirrorReplyTarget(sessionId: string, replyTarget: MirrorInputOrigin, expectedTurnId?: string): void {
    for (const subscription of getState().mirrorSubscriptions.values()) {
      if (subscription.sessionId !== sessionId) continue;
      const turnId = subscription.cursor.directActiveTurnId || subscription.cursor.directTurnIds?.at(-1);
      if (expectedTurnId && expectedTurnId !== turnId) continue;
      if (turnId) subscription.cursor.replyTarget = { ...replyTarget, turnId };
    }
    deps.syncMirrorSessionStateSafe(sessionId, 'accepted Cursor input reply target');
  }

  return {
    claimDirectMirrorTurn,
    updateDirectMirrorReplyTarget,
    resetMirrorSessionForInteractiveRun,
    reconcileMirrorSubscriptions,
    clearMirrorSubscriptions,
  };
}
