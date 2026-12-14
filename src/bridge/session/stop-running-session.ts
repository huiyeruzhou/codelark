import { stopCursorDesktopThread } from '../../runtime/cursor/desktop-bridge-client.js';
import { interruptCursorAcpSession } from '../../runtime/cursor/acp-provider.js';
import { interruptDoubaoAcpSession } from '../../runtime/doubao/acp-provider.js';
import { interruptAgyAcpSession } from '../../runtime/agy/acp-provider.js';
import { interruptGenericAcpSession } from '../../runtime/acp/generic-provider.js';
import { resolveCursorTransport } from './cursor-transport.js';
import type { BridgeSession, BridgeStore, ChannelChat } from '../../domain/index.js';
import { getSessionAcpAgentId, getSessionCursorSessionId, getSessionClaudeSessionId, getSessionCodexThreadId, getSessionRuntimeTmuxSessionName } from '../../domain/session-runtime.js';
import { kimiTmuxSessionName } from '../../runtime/kimi/tmux-provider.js';
import { cursorTmuxSessionName } from '../../runtime/cursor/tmux-provider.js';
import { zcodeTmuxSessionName } from '../../runtime/zcode/tmux-provider.js';
import { claudeTmuxSessionName, codexTmuxSessionName, sendTmuxInterrupt } from '../../runtime/tmux/runtime.js';
import { invalidateRuntimeTmuxInputReadiness } from '../../runtime/tmux/input-state-machine.js';
import { resolveEffectiveRuntimeProvider } from './support.js';
import { getCodexAppServerSession } from '../../runtime/codex/app-server-registry.js';
import { isCodexThreadNotFoundError } from '../../runtime/codex/app-server-client.js';
import { describeCodexAppServerError } from '../../runtime/codex/app-server-local.js';
import { prepareCodexAppServerForBinding } from '../command/tmux.js';
import { isRunningHealthStatus, sessionHasObservedActivity } from '../health/reducer.js';

const stopRequestedSessions = new Set<string>();

export function markSessionStopRequested(sessionId: string): void {
  stopRequestedSessions.add(sessionId);
}

export function clearSessionStopRequested(sessionId: string): void {
  stopRequestedSessions.delete(sessionId);
}

export function isSessionStopRequested(sessionId: string): boolean {
  return stopRequestedSessions.has(sessionId);
}

export function clearAllSessionStopRequests(): void {
  stopRequestedSessions.clear();
}

export interface StopRunningSessionDeps {
  getActiveTask(sessionId: string): { abortController: AbortController } | undefined;
  stopCursorDesktopThread?: typeof stopCursorDesktopThread;
  forceStopSession?(sessionId: string, detail?: string): Promise<boolean>;
  cancelQueuedSessionMessages?(sessionId: string): void;
  recordInteractiveHealthEnd?(sessionId: string, outcome: 'completed' | 'failed' | 'aborted', detail?: string): void;
}

export interface StopRunningSessionResult {
  /** A stop action was requested, not proof that the runtime reached a terminal state. */
  stopped: boolean;
  method: 'active_task' | 'tmux_interrupt' | 'app_server_interrupt' | 'acp_interrupt' | 'desktop_interrupt' | 'forced_local_stop' | 'idle';
  detail: string;
  tmuxSessionName?: string;
  command?: string;
}

/** A recorded runtime target, not evidence that a turn or tmux process is alive. */
export function getProviderOwnedRuntimeTmuxTarget(
  session: BridgeSession | null | undefined,
  binding: ChannelChat,
): { sessionName: string; runtime: 'codex' | 'claude' | 'kimi' | 'cursor' | 'zcode' } | undefined {
  if (!session || session.id !== binding.bridgeSessionId) return undefined;
  const provider = resolveEffectiveRuntimeProvider(session, binding);
  if (provider.provider !== 'tmux' || resolveCursorTransport(session) === 'desktop') return undefined;
  if (provider.runtime === 'codex'
    && (session.runtime?.codex?.appServerEndpoint || getCodexAppServerSession(session.id))) return undefined;
  const sessionName = getSessionRuntimeTmuxSessionName(session);
  if (!sessionName) return undefined;
  // /tmux-attach shares the same storage field. Only names generated for this
  // runtime's own thread/session are ownership evidence; never match a prefix.
  const threadId = getSessionCodexThreadId(session);
  if (provider.runtime === 'doubao' || provider.runtime === 'agy' || provider.runtime === 'acp') return undefined;
  const expected = provider.runtime === 'codex' ? (threadId ? [codexTmuxSessionName(threadId)] : [])
    : provider.runtime === 'claude' ? [claudeTmuxSessionName(session.id), claudeTmuxSessionName(getSessionClaudeSessionId(session) || session.id)]
      : provider.runtime === 'kimi' ? [kimiTmuxSessionName(session.id)]
        : provider.runtime === 'cursor' ? [cursorTmuxSessionName(session.id)]
          : [zcodeTmuxSessionName(session.id)];
  return expected.includes(sessionName) ? { sessionName, runtime: provider.runtime } : undefined;
}

function tmuxInterruptTarget(session: BridgeSession | null | undefined, binding: ChannelChat, hasActiveTask: boolean): { sessionName: string; runtime: 'codex' | 'claude' | 'kimi' | 'cursor' | 'zcode' } | undefined {
  const recorded = getProviderOwnedRuntimeTmuxTarget(session, binding);
  if (recorded) return recorded;
  // These providers own a deterministic session for each active IM task even
  // before its attachment metadata has been written. Do not infer an idle target.
  if (!session || session.id !== binding.bridgeSessionId || !hasActiveTask || getSessionRuntimeTmuxSessionName(session)) return undefined;
  const provider = resolveEffectiveRuntimeProvider(session, binding);
  if (provider.provider !== 'tmux' || provider.runtime === 'doubao' || provider.runtime === 'agy' || provider.runtime === 'acp' || resolveCursorTransport(session) === 'desktop') return undefined;
  const sessionName = provider.runtime === 'kimi' ? kimiTmuxSessionName(session.id)
    : provider.runtime === 'zcode' ? zcodeTmuxSessionName(session.id) : undefined;
  return sessionName ? { sessionName, runtime: provider.runtime } : undefined;
}

function interruptDelay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function sendRuntimeInterrupts(
  target: { sessionName: string; runtime: 'codex' | 'claude' | 'kimi' | 'cursor' | 'zcode' },
  isCurrentTarget: () => boolean,
): Promise<string[]> {
  if (!isCurrentTarget()) return [];
  const commands = [await sendTmuxInterrupt(target.sessionName)];
  if (target.runtime === 'kimi') {
    await interruptDelay(150);
    if (isCurrentTarget()) commands.push(await sendTmuxInterrupt(target.sessionName));
  }
  if (isCurrentTarget()) {
    invalidateRuntimeTmuxInputReadiness(
      target.runtime,
      target.sessionName,
      'runtime was interrupted; revalidate the TUI before the next input',
    );
  }
  return commands;
}

function describeStopError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error || '未知错误');
  return message.trim() || '未知错误';
}

async function releaseLocalActiveTask(
  sessionId: string,
  deps: StopRunningSessionDeps,
  detail: string,
): Promise<boolean> {
  const task = deps.getActiveTask(sessionId);
  if (!task) return false;
  if (deps.forceStopSession) {
    try {
      const handled = await deps.forceStopSession(sessionId, detail);
      if (!handled) task.abortController.abort();
    } catch {
      task.abortController.abort();
    }
  } else {
    task.abortController.abort();
  }
  return true;
}

/**
 * Clear local Bridge-side running/tool/detached residue after /stop when no live
 * backend turn could be confirmed or the backend is unreachable, so /runtime
 * switching is never deadlocked by stale observed state.
 */
function clearLocalBlockingSessionState(
  store: BridgeStore,
  sessionId: string,
  reason: string,
): void {
  const current = store.getSession(sessionId);
  if (!current) return;
  const shouldClearHealth = isRunningHealthStatus(current.health_status) || sessionHasObservedActivity(current);
  const updates: Partial<BridgeSession> = {
    queued_count: 0,
    runtime_status: 'idle',
    active_tool_name: undefined,
    active_tool_started_at: undefined,
    active_tools_json: undefined,
    pending_user_input: undefined,
    last_runtime_update_at: new Date().toISOString(),
  };
  if (shouldClearHealth) {
    updates.health_status = current.health_status === 'idle' ? 'idle' : 'aborted';
    updates.health_reason = reason;
  }
  store.updateSession(sessionId, updates);
}

export async function stopRunningSession(options: {
  store: BridgeStore;
  binding: ChannelChat;
  deps: StopRunningSessionDeps;
  detail: string;
}): Promise<StopRunningSessionResult> {
  const isCurrentBinding = (): boolean => options.store.getChannelChat(
    options.binding.channelType, options.binding.chatId,
  )?.bridgeSessionId === options.binding.bridgeSessionId;
  if (!isCurrentBinding()) {
    return { stopped: false, method: 'idle', detail: '当前聊天已切换绑定，未向旧会话发送停止请求。' };
  }
  const sessionId = options.binding.bridgeSessionId;
  markSessionStopRequested(sessionId);
  options.deps.cancelQueuedSessionMessages?.(sessionId);
  const session = options.store.getSession(sessionId);
  if (session && resolveCursorTransport(session) === 'desktop') {
    const threadId = getSessionCursorSessionId(session);
    if (!threadId) {
      const released = await releaseLocalActiveTask(session.id, options.deps, options.detail);
      clearLocalBlockingSessionState(options.store, session.id, 'Cursor Desktop 未绑定 thread，已解除本地运行状态。');
      return {
        stopped: released,
        method: released ? 'active_task' : 'idle',
        detail: '当前 Cursor Desktop 会话没有绑定 thread，已解除本地运行状态。',
      };
    }
    try {
      const result = await (options.deps.stopCursorDesktopThread || stopCursorDesktopThread)(threadId, () => {
        const current = options.store.getSession(session.id);
        return isCurrentBinding() && resolveCursorTransport(current) === 'desktop'
          && getSessionCursorSessionId(current) === threadId;
      });
      if (result.status === 'interrupt-requested') {
        // Keep the observer alive: only native lifecycle evidence can finish the task.
        return {
          stopped: true,
          method: 'desktop_interrupt',
          detail: '已向 Cursor Desktop 请求中断，等待后端确认轮次结束。',
        };
      }
      const released = await releaseLocalActiveTask(session.id, options.deps, options.detail);
      clearLocalBlockingSessionState(options.store, session.id, 'Cursor Desktop 当前没有正在运行的轮次。');
      return {
        stopped: released,
        method: released ? 'active_task' : 'idle',
        detail: 'Cursor Desktop 当前没有正在运行的轮次。',
      };
    } catch (error) {
      await releaseLocalActiveTask(session.id, options.deps, options.detail);
      clearLocalBlockingSessionState(options.store, session.id, `Cursor Desktop 中断失败，已强制解除本地运行状态：${describeStopError(error)}`);
      return {
        stopped: true,
        method: 'forced_local_stop',
        detail: `已强制释放本地任务并解除切换阻塞（Cursor Desktop 中断失败：${describeStopError(error)}，未收到远端中断确认）。`,
      };
    }
  }
  if (session && resolveEffectiveRuntimeProvider(session, options.binding).identity === 'cursor:acp') {
    const hadTask = await releaseLocalActiveTask(session.id, options.deps, options.detail);
    try {
      const interrupted = await interruptCursorAcpSession(session.id);
      if (!interrupted) {
        clearLocalBlockingSessionState(options.store, session.id, 'Cursor ACP 当前没有正在运行的轮次。');
      }
      return {
        stopped: interrupted || hadTask,
        method: interrupted || hadTask ? 'acp_interrupt' : 'idle',
        detail: interrupted ? 'Cursor ACP 已确认中断当前轮次。' : hadTask ? '已取消本次输入，等待连接收尾。' : 'Cursor ACP 当前没有正在运行的轮次。',
      };
    } catch (error) {
      clearLocalBlockingSessionState(options.store, session.id, `Cursor ACP 中断异常，已解除本地运行状态：${describeStopError(error)}`);
      return {
        stopped: true,
        method: 'forced_local_stop',
        detail: `已强制停止本地任务并解除切换阻塞（Cursor ACP 中断失败：${describeStopError(error)}，未收到远端中断确认）。`,
      };
    }
  }
  if (session && resolveEffectiveRuntimeProvider(session, options.binding).identity === 'doubao:acp') {
    const hadTask = await releaseLocalActiveTask(session.id, options.deps, options.detail);
    try {
      const interrupted = await interruptDoubaoAcpSession(session.id);
      if (!interrupted) {
        clearLocalBlockingSessionState(options.store, session.id, 'Doubao ACP 当前没有正在运行的轮次。');
      }
      return {
        stopped: interrupted || hadTask,
        method: interrupted || hadTask ? 'acp_interrupt' : 'idle',
        detail: interrupted ? 'Doubao ACP 已确认中断当前轮次。' : hadTask ? '已取消本次输入，等待连接收尾。' : 'Doubao ACP 当前没有正在运行的轮次。',
      };
    } catch (error) {
      clearLocalBlockingSessionState(options.store, session.id, `Doubao ACP 中断异常，已解除本地运行状态：${describeStopError(error)}`);
      return {
        stopped: true,
        method: 'forced_local_stop',
        detail: `已强制停止本地任务并解除切换阻塞（Doubao ACP 中断失败：${describeStopError(error)}，未收到远端中断确认）。`,
      };
    }
  }
  if (session && resolveEffectiveRuntimeProvider(session, options.binding).identity === 'agy:acp') {
    const hadTask = await releaseLocalActiveTask(session.id, options.deps, options.detail);
    try {
      const interrupted = await interruptAgyAcpSession(session.id);
      if (!interrupted) {
        clearLocalBlockingSessionState(options.store, session.id, 'Antigravity ACP 当前没有正在运行的轮次。');
      }
      return {
        stopped: interrupted || hadTask,
        method: interrupted || hadTask ? 'acp_interrupt' : 'idle',
        detail: interrupted ? 'Antigravity ACP 已确认中断当前轮次。' : hadTask ? '已取消本次输入，等待连接收尾。' : 'Antigravity ACP 当前没有正在运行的轮次。',
      };
    } catch (error) {
      clearLocalBlockingSessionState(options.store, session.id, `Antigravity ACP 中断异常，已解除本地运行状态：${describeStopError(error)}`);
      return {
        stopped: true,
        method: 'forced_local_stop',
        detail: `已强制停止本地任务并解除切换阻塞（Antigravity ACP 中断失败：${describeStopError(error)}，未收到远端中断确认）。`,
      };
    }
  }
  if (session && resolveEffectiveRuntimeProvider(session, options.binding).identity === 'acp:acp') {
    const hadTask = await releaseLocalActiveTask(session.id, options.deps, options.detail);
    const agentId = getSessionAcpAgentId(session);
    if (!agentId) {
      clearLocalBlockingSessionState(options.store, session.id, '动态 ACP 缺少 agentId，已解除本地运行状态。');
      return {
        stopped: hadTask,
        method: hadTask ? 'active_task' : 'idle',
        detail: '动态 ACP 缺少 agentId，已解除本地运行状态。',
      };
    }
    try {
      const interrupted = await interruptGenericAcpSession(agentId, session.id);
      if (!interrupted) {
        clearLocalBlockingSessionState(options.store, session.id, `ACP (${agentId}) 当前没有正在运行的轮次。`);
      }
      return {
        stopped: interrupted || hadTask,
        method: interrupted || hadTask ? 'acp_interrupt' : 'idle',
        detail: interrupted ? `ACP (${agentId}) 已确认中断当前轮次。` : hadTask ? '已取消本次输入，等待连接收尾。' : `ACP (${agentId}) 当前没有正在运行的轮次。`,
      };
    } catch (error) {
      clearLocalBlockingSessionState(options.store, session.id, `ACP (${agentId}) 中断异常，已解除本地运行状态：${describeStopError(error)}`);
      return {
        stopped: true,
        method: 'forced_local_stop',
        detail: `已强制停止本地任务并解除切换阻塞（ACP (${agentId}) 中断失败：${describeStopError(error)}，未收到远端中断确认）。`,
      };
    }
  }
  const registered = getCodexAppServerSession(sessionId);
  if (session && resolveEffectiveRuntimeProvider(session, options.binding).runtime === 'codex'
    && (registered || session.runtime?.codex?.appServerEndpoint)) {
    if (!registered && !getSessionCodexThreadId(session)) {
      const released = await releaseLocalActiveTask(session.id, options.deps, options.detail);
      clearLocalBlockingSessionState(options.store, session.id, '尚未创建 Codex 线程，当前没有正在运行的任务。');
      return {
        stopped: released,
        method: released ? 'active_task' : 'idle',
        detail: released ? '已取消本次输入，等待连接收尾。' : '尚未创建 Codex 线程，当前没有正在运行的任务。',
      };
    }
    let protocol = registered;
    if (!protocol) {
      try {
        protocol = await prepareCodexAppServerForBinding(options.store, options.binding, session, { createIfMissing: false });
      } catch (error) {
        const released = await releaseLocalActiveTask(session.id, options.deps, options.detail);
        if (isCodexThreadNotFoundError(error)) {
          clearLocalBlockingSessionState(options.store, session.id, '该 Codex 线程的本地 rollout 已不存在。');
          return {
            stopped: released,
            method: released ? 'active_task' : 'idle',
            detail: '该 Codex 线程的本地 rollout 已不存在，当前没有正在运行的协议轮次。',
          };
        }
        const reason = describeCodexAppServerError(error, 'Codex app-server 连接');
        clearLocalBlockingSessionState(options.store, session.id, `本地已停止（${reason}）。`);
        return {
          stopped: true,
          method: 'forced_local_stop',
          detail: `已强制停止本地会话并解除切换阻塞（${reason}，未收到远端中断确认；现在可以直接切换 /runtime）。`,
        };
      }
    }
    if (!protocol) {
      await releaseLocalActiveTask(session.id, options.deps, options.detail);
      clearLocalBlockingSessionState(options.store, session.id, '协议线程的后端尚未恢复，已解除本地运行状态。');
      return {
        stopped: true,
        method: 'forced_local_stop',
        detail: '已强制停止本地会话并解除切换阻塞（协议线程后端尚未恢复，未向远端发送中断；现在可以直接切换 /runtime）。',
      };
    }
    if (!isCurrentBinding()) {
      return { stopped: false, method: 'idle', detail: '当前聊天已切换绑定，未向旧会话发送停止请求。' };
    }
    try {
      const interrupted = await protocol.lifecycle.interrupt(protocol.threadId);
      if (!interrupted) {
        const released = await releaseLocalActiveTask(session.id, options.deps, options.detail);
        clearLocalBlockingSessionState(options.store, session.id, '当前没有正在运行的协议轮次。');
        return {
          stopped: released,
          method: released ? 'active_task' : 'idle',
          detail: released ? '已取消本地任务，当前没有正在运行的协议轮次。' : '当前没有正在运行的协议轮次。',
        };
      }
      return {
        stopped: true,
        method: 'app_server_interrupt',
        detail: '已请求中断，等待 Codex 确认轮次结束。',
      };
    } catch (error) {
      await releaseLocalActiveTask(session.id, options.deps, options.detail);
      const reason = describeCodexAppServerError(error, 'Codex app-server 中断');
      clearLocalBlockingSessionState(options.store, session.id, `本地已停止（${reason}）。`);
      return {
        stopped: true,
        method: 'forced_local_stop',
        detail: `已强制停止本地会话并解除切换阻塞（${reason}，未收到远端中断确认；现在可以直接切换 /runtime）。`,
      };
    }
  }
  const task = options.deps.getActiveTask(sessionId);
  const target = tmuxInterruptTarget(session, options.binding, Boolean(task));
  const isCurrentTarget = (): boolean => {
    if (!target || !isCurrentBinding()) return false;
    const currentTask = options.deps.getActiveTask(sessionId);
    if (currentTask && currentTask.abortController !== task?.abortController) return false;
    const current = tmuxInterruptTarget(options.store.getSession(sessionId), options.binding, Boolean(task));
    return current?.runtime === target.runtime && current.sessionName === target.sessionName;
  };
  if (task) {
    await releaseLocalActiveTask(sessionId, options.deps, options.detail);
    let commands: string[] = [];
    if (target?.runtime === 'kimi' || target?.runtime === 'zcode') {
      try {
        commands = await sendRuntimeInterrupts(target, isCurrentTarget);
      } catch (error) {
        clearLocalBlockingSessionState(options.store, sessionId, `已释放本地任务（tmux 中断发送失败：${describeStopError(error)}）。`);
        return {
          stopped: true,
          method: 'forced_local_stop',
          detail: `已强制停止本地任务并解除切换阻塞（向 tmux 发送中断失败：${describeStopError(error)}）。`,
        };
      }
    }
    return {
      stopped: true,
      method: 'active_task',
      detail: '已请求停止当前任务，等待执行结束确认。',
      ...(target?.runtime === 'kimi' || target?.runtime === 'zcode' ? {
        tmuxSessionName: target.sessionName,
        command: commands.join('\n'),
      } : {}),
    };
  }

  if (target) {
    try {
      const commands = await sendRuntimeInterrupts(target, isCurrentTarget);
      if (!commands.length) {
        return { stopped: false, method: 'idle', detail: '当前 runtime 绑定已变化，未发送停止按键。' };
      }
      return {
        stopped: true,
        method: 'tmux_interrupt',
        detail: '已发送停止按键，尚未确认底层任务结束。',
        tmuxSessionName: target.sessionName,
        command: commands.join('\n'),
      };
    } catch (error) {
      clearLocalBlockingSessionState(options.store, sessionId, `向 tmux 发送停止按键失败，已解除本地运行状态：${describeStopError(error)}`);
      return {
        stopped: true,
        method: 'forced_local_stop',
        detail: `已解除本地运行状态与切换阻塞（向 tmux 发送停止按键失败：${describeStopError(error)}，未收到远端中断确认）。`,
      };
    }
  }

  if (session && sessionHasObservedActivity(session)) {
    clearLocalBlockingSessionState(options.store, session.id, '无活动任务，已清除本地残留运行状态。');
  }
  return { stopped: false, method: 'idle', detail: '当前没有可停止的活动任务或 runtime 终端；历史状态不表示任务仍在运行。' };
}
