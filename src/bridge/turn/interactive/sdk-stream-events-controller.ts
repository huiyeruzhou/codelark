import type {
  StreamingHistoryItem,
  TaskProgressInfo,
} from '../../../domain/index.js';
import { stripFinalOnlyBlocksForStreaming } from '../response-assembler.js';
import {
  recordStreamActivity,
  recordStreamContentResponse,
  updateStreamStatusNote,
  type StreamState,
} from '../stream-state.js';
import type { ContextUsageInfo } from '../../../shared/progress/context-usage.js';
import type {
  InteractiveStreamFeedback,
  InteractiveStreamUiController,
} from './stream-ui-controller.js';
import {
  toolCallEventFromSdk,
} from '../../../shared/progress/tool-events.js';
import {
  applyUnifiedTurnContextUsage,
  applyUnifiedTurnHistoryModelTextSnapshot,
  applyUnifiedTurnHistoryMarkdown,
  applyUnifiedTurnHistoryUserText,
  applyUnifiedTurnThinkingSummary,
  applyUnifiedTurnTasks,
  applyUnifiedTurnThinkingNote,
  applyUnifiedTurnToolEvent,
} from '../unified-turn-state.js';

export interface InteractiveSdkStreamEventTaskState {
  lastActivityAt: number;
  lastResponseAt?: number | null;
  lastContentResponseAt?: number | null;
}

export interface CreateInteractiveSdkStreamEventsControllerParams {
  sessionId: string;
  taskId: string;
  streamState: StreamState;
  taskState: InteractiveSdkStreamEventTaskState;
  streamUi: InteractiveStreamUiController;
  streamFeedback: InteractiveStreamFeedback;
  nowMs(): number;
  isCurrentTask(sessionId: string, taskId: string): boolean;
  touchTask(sessionId: string, taskId: string): void;
  recordHealthProgress(sessionId: string, type: 'text' | 'permission_wait' | 'reasoning', detail?: string, activityAtMs?: number): void;
  recordHealthTool(sessionId: string, toolId: string, toolName: string, status: 'running' | 'complete' | 'error'): void;
  previewOnPartialText?(fullText: string): void;
}

export interface InteractiveSdkStreamEventsController {
  onPartialText(fullText: string): void;
  onToolEvent(
    toolId: string,
    toolName: string,
    status: 'running' | 'complete' | 'error',
    detail?: { input?: unknown; output?: string; isError?: boolean },
  ): void;
  onTaskEvent(tasks: TaskProgressInfo[]): void;
  onStatusNote(note: string | null, activityAtMs?: number): void;
  onThinkingNote(note: string): void;
  onHistoryItem(item: Extract<StreamingHistoryItem, { type: 'markdown' }>): void;
  onContextUsage(contextUsage: ContextUsageInfo): void;
  onPermissionWait(toolName: string): void;
  pushFinalCardText(text: string): void;
}

export function createInteractiveSdkStreamEventsController(
  params: CreateInteractiveSdkStreamEventsControllerParams,
): InteractiveSdkStreamEventsController {
  const isCurrentTask = () => params.isCurrentTask(params.sessionId, params.taskId);

  const markActivity = () => {
    const now = params.nowMs();
    recordStreamActivity(params.streamState, now);
    params.taskState.lastActivityAt = params.streamState.lastActivityAtMs;
    params.touchTask(params.sessionId, params.taskId);
  };

  const markContentResponse = () => {
    const now = params.nowMs();
    recordStreamContentResponse(params.streamState, now);
    params.taskState.lastActivityAt = params.streamState.lastActivityAtMs;
    params.taskState.lastResponseAt = params.streamState.lastContentResponseAtMs;
    params.taskState.lastContentResponseAt = params.streamState.lastContentResponseAtMs;
    params.touchTask(params.sessionId, params.taskId);
  };

  const pushRunningStatus = () => {
    params.streamUi.pushRunningStatus();
    params.streamUi.syncSnapshot();
  };

  const pushStreamingText = (fullText: string) => {
    if (!params.streamUi.hasStreamingCards) return;
    params.streamFeedback.pushText(
      stripFinalOnlyBlocksForStreaming(fullText),
    );
    params.streamFeedback.pushHistory(params.streamState.historyItems);
  };

  return {
    onPartialText(fullText) {
      if (!isCurrentTask()) return;
      if (fullText.trim()) {
        markContentResponse();
      }
      params.recordHealthProgress(params.sessionId, 'text');
      params.previewOnPartialText?.(fullText);
      applyUnifiedTurnHistoryModelTextSnapshot(params.streamState, stripFinalOnlyBlocksForStreaming(fullText));
      pushStreamingText(fullText);
      pushRunningStatus();
    },
    onToolEvent(toolId, toolName, status, detail) {
      if (!isCurrentTask()) return;
      markActivity();
      params.recordHealthTool(params.sessionId, toolId, toolName, status);
      applyUnifiedTurnToolEvent(params.streamState, toolCallEventFromSdk(
        toolId,
        toolName,
        status,
        detail,
      ));
      if (params.streamUi.hasStreamingCards) {
        params.streamFeedback.pushTools(Array.from(params.streamState.toolCalls.values()));
        params.streamFeedback.pushHistory(params.streamState.historyItems);
      }
      pushRunningStatus();
    },
    onTaskEvent(tasks) {
      if (!isCurrentTask()) return;
      markActivity();
      applyUnifiedTurnTasks(params.streamState, tasks);
      if (params.streamUi.hasStreamingCards) {
        params.streamFeedback.pushTasks(params.streamState.taskItems);
      }
      pushRunningStatus();
    },
    onStatusNote(note, activityAtMs) {
      if (!isCurrentTask()) return;
      const now = params.nowMs();
      const observedAt = typeof activityAtMs === 'number' && Number.isFinite(activityAtMs)
        ? Math.min(now, activityAtMs) : now;
      updateStreamStatusNote(params.streamState, note, observedAt);
      if (params.streamState.statusNote) {
        params.taskState.lastActivityAt = params.streamState.lastActivityAtMs;
        params.touchTask(params.sessionId, params.taskId);
        if (activityAtMs !== undefined) params.recordHealthProgress(params.sessionId, 'reasoning', note || undefined, observedAt);
      }
      pushRunningStatus();
    },
    onThinkingNote(note) {
      if (!isCurrentTask()) return;
      const normalized = note.trim();
      if (!normalized) return;
      applyUnifiedTurnThinkingNote(params.streamState, normalized, params.nowMs());
      markActivity();
      pushRunningStatus();
    },
    onHistoryItem(item) {
      if (!isCurrentTask()) return;
      const normalized = item.content.trim();
      if (!normalized) return;
      if (item.role === 'user') {
        applyUnifiedTurnHistoryUserText(params.streamState, normalized);
      } else if (item.variant === 'thinking_summary') {
        applyUnifiedTurnThinkingSummary(params.streamState, normalized);
      } else {
        applyUnifiedTurnHistoryMarkdown(params.streamState, item.role, normalized, {
          collapseTitle: item.collapseTitle,
        });
      }
      markActivity();
      if (params.streamUi.hasStreamingCards) {
        params.streamFeedback.pushHistory(params.streamState.historyItems);
      }
      pushRunningStatus();
    },
    onContextUsage(contextUsage) {
      if (!isCurrentTask()) return;
      applyUnifiedTurnContextUsage(params.streamState, contextUsage);
      markActivity();
      pushRunningStatus();
    },
    onPermissionWait(toolName) {
      params.recordHealthProgress(
        params.sessionId,
        'permission_wait',
        `当前正在等待工具 ${toolName} 的权限确认。`,
      );
      markActivity();
      pushRunningStatus();
    },
    pushFinalCardText(text) {
      if (!params.streamUi.hasStreamingCards || !text.trim()) return;
      params.streamFeedback.pushText(text);
      params.streamUi.syncSnapshot();
    },
  };
}
