import {
  buildCommandFields,
} from './presentation.js';
import * as router from '../session/channel-router.js';
import type { BridgeStore } from '../../domain/index.js';
import type { CommandThreadDisplay } from './thread-display.js';
import type { ChannelChat, InboundMessage } from '../../domain/index.js';
import { markSessionStopRequested, stopRunningSession } from '../session/stop-running-session.js';

export interface StopCommandDeps {
  getActiveTask(sessionId: string): { abortController: AbortController } | undefined;
  forceStopSession?(sessionId: string, detail?: string): Promise<boolean>;
  cancelQueuedSessionMessages?(sessionId: string): void;
  recordInteractiveHealthEnd?(sessionId: string, outcome: 'completed' | 'failed' | 'aborted', detail?: string): void;
}

export async function handleStopCommand(options: {
  msg: InboundMessage;
  binding: ChannelChat | null;
  store: BridgeStore;
  deps: StopCommandDeps;
  threadDisplay: CommandThreadDisplay;
  markdown: boolean;
}): Promise<string> {
  const binding = options.binding || router.resolve(options.msg.address);
  let result;
  try {
    result = await stopRunningSession({
      store: options.store,
      binding,
      deps: options.deps,
      detail: '用户执行 /stop，请求停止当前任务。',
    });
  } catch (error) {
    markSessionStopRequested(binding.bridgeSessionId);
    options.deps.cancelQueuedSessionMessages?.(binding.bridgeSessionId);
    const activeTask = options.deps.getActiveTask(binding.bridgeSessionId);
    try {
      if (activeTask && options.deps.forceStopSession) {
        await options.deps.forceStopSession(binding.bridgeSessionId, '用户执行 /stop 强制停止。');
      } else {
        activeTask?.abortController.abort();
      }
    } catch {
      activeTask?.abortController.abort();
    }
    const reason = error instanceof Error ? error.message : String(error || '未知错误');
    return `已强制停止本地任务并解除切换阻塞（底层停止过程出现异常：${reason}，未收到远端中断确认）。`;
  }
  if (result.method !== 'tmux_interrupt') return result.detail;
  return buildCommandFields(
    '已发送停止按键',
    [
      ['Provider', 'tmux'],
      ['tmux session', result.tmuxSessionName],
    ],
    [
      '已向当前绑定的 runtime 终端发送 `C-c`；按键送达不代表底层任务已经结束。',
      `底层命令：\`${result.command}\``,
    ],
    options.markdown,
  );
}
