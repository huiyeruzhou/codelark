import type { BridgeSession, InboundMessage } from '../../domain/index.js';
import { consolidateLoopTasks, createThenTask, listThenTasks } from '../automation/then-tasks.js';
import type { ThenCommandDeps, ThenCommandResult } from './then.js';
import { formatCommandDateTime } from './presentation.js';

export function handleLoopCommand(options: {
  msg: InboundMessage;
  args: string;
  session: BridgeSession | null;
  deps: ThenCommandDeps;
}): ThenCommandResult {
  const prompt = options.args.trim();
  consolidateLoopTasks();
  const tasks = listThenTasks({ ...(options.session ? { bridgeSessionId: options.session.id }
    : { channelType: options.msg.address.channelType, chatId: options.msg.address.chatId }),
    statuses: ['pending', 'running'] }).filter(task => task.loop);
  if (!prompt || prompt === 'ls' || prompt === 'list') {
    return { response: tasks.length ? [
      '循环后续输入（/loop）',
      ...tasks.map((task) => {
        const paused = task.loop?.pausedUntil && Date.parse(task.loop.pausedUntil) > Date.now();
        const status = paused ? `暂停至 ${formatCommandDateTime(task.loop!.pausedUntil)}`
          : task.status === 'running' ? '正在执行' : '等待当前任务结束';
        return `${task.prompt}\n${status} · 已触发 ${task.loop!.triggeredCount} 次`;
      }),
      '每个会话只保留一个循环。用 `/loop <prompt>` 更新下一轮内容，`/loop no` 停止。',
    ].join('\n\n') : '当前聊天没有 /loop。发送 `/loop <prompt>`，每轮完成、失败或中断后自动续接。' };
  }
  const [subcommand, ...parts] = prompt.split(/\s+/);
  if (['no', 'stop', 'cancel'].includes(subcommand.toLowerCase())) {
    if (parts.length > 1 || (parts.length && (!/^[1-9]\d*$/.test(parts[0]) || !Number.isSafeInteger(Number(parts[0]))))) {
      return { response: '用法：/loop no 停止当前循环。每个会话只保留一个 /loop。' };
    }
    const selected = parts[0] ? tasks.filter((_, index) => index === Number(parts[0]) - 1) : tasks;
    if (!selected.length) return { response: '没有对应的 /loop，发送 `/loop` 查看状态。' };
    for (const task of selected) options.deps.stopThenTask?.(task.id);
    return { response: '已停止 /loop，不再发送后续输入。' };
  }
  if (!options.session) return { response: '请先用 `/t 1` 接管本地会话，或用 `/new <目录>` 创建会话。' };
  const task = createThenTask({ bridgeSessionId: options.session.id, address: options.msg.address, prompt, loop: true });
  return {
    response: tasks.length
      ? `已更新 /loop：${prompt}\n\n下一轮使用新内容，当前轮次继续执行；失败计数与已有暂停保留。每个会话只保留一个循环。\n\n发送 /loop 查看状态，发送 /loop no 停止。`
      : `已创建 /loop：${prompt}\n\n当前任务完成、失败或中断后续接；空闲时立即开始。每轮结束后重复发送，一分钟内失败三次暂停半小时，到期自动恢复。每个会话只保留一个循环，再次发送 /loop 内容可更新下一轮。\n\n发送 /loop 查看状态，发送 /loop no 停止。`,
    startTaskId: task.id,
  };
}
