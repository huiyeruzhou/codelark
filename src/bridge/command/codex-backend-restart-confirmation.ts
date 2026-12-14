import { randomUUID } from 'node:crypto';
import type { BridgeSession, ChannelChat, OutboundRichCard } from '../../domain/index.js';
import type { CodexManagedBackendDrift } from '../../runtime/codex/app-server-registry.js';
import { buildCommandCallbackData } from './callbacks.js';

interface PendingCodexBackendRestart {
  bindingId: string;
  sessionId: string;
  retryText?: string;
  retryContextText?: string;
  createdAt: number;
}

const pendingBackendRestarts = new Map<string, PendingCodexBackendRestart>();
const ttlMs = 10 * 60_000;

function prune(): void {
  for (const [id, pending] of pendingBackendRestarts) {
    if (Date.now() - pending.createdAt > ttlMs) pendingBackendRestarts.delete(id);
  }
}

export function requestCodexBackendRestart(options: {
  binding: ChannelChat;
  session: BridgeSession;
  drift?: CodexManagedBackendDrift;
  errorText?: string;
  retryText?: string;
  retryContextText?: string;
}): { response: string; richCard: OutboundRichCard } {
  prune();
  for (const [id, pending] of pendingBackendRestarts) {
    if (pending.bindingId === options.binding.id) pendingBackendRestarts.delete(id);
  }
  const id = randomUUID();
  const retryText = options.retryText?.trim() ? options.retryText : undefined;
  pendingBackendRestarts.set(id, {
    bindingId: options.binding.id,
    sessionId: options.session.id,
    retryText,
    retryContextText: retryText ? options.retryContextText : undefined,
    createdAt: Date.now(),
  });

  const retry = Boolean(retryText);
  const drift = options.drift;
  const backendLabel = drift?.kind === 'local' ? '私有 Codex app-server' : '共享 Codex app-server';
  const lines: string[] = [];
  if (drift?.stale) {
    if (drift.installedVersion && drift.runningVersion && drift.runningVersion !== drift.installedVersion) {
      lines.push(
        `检测到当前运行的${backendLabel}版本（${drift.runningVersion}）落后于本机 Codex CLI（${drift.installedVersion}），可能导致新模型或新协议请求报错。`,
      );
    } else if (drift.executableChanged) {
      lines.push(
        `检测到本机 Codex CLI 可执行文件路径已变更，当前运行的${backendLabel}仍使用旧路径。`,
      );
    } else {
      lines.push(`检测到当前运行的${backendLabel}与本机 Codex CLI 版本不一致。`);
    }
  } else {
    lines.push(`确认是否手动重启当前托管的 Codex app-server 后端。`);
  }

  if (options.errorText?.trim()) {
    lines.push(`最近一次报错：${options.errorText.trim().slice(0, 300)}`);
  }

  lines.push(
    drift?.kind === 'local'
      ? '点击按钮会重启 Bridge 管理的私有 app-server，正在该后端上执行的任务会被中断。'
      : '点击按钮会重启共享 app-server；如果 Codex / ChatGPT Desktop 正在运行，会短暂断连并在约 1 秒内自动重连（进行中的桌面端请求可能被中断）。',
  );

  if (retry) {
    lines.push('后端重启成功后，CodeLark 会自动重试刚才这条输入。');
  }

  const response = lines.join('\n\n');
  return {
    response,
    richCard: {
      title: drift?.stale ? '检测到 Codex 后端版本落后' : '重启 Codex 后端',
      template: 'orange',
      sections: [{ text: response }],
      actions: [[
        {
          text: retry ? '重启后端并重试' : '重启 Codex 后端',
          type: 'danger',
          callbackData: buildCommandCallbackData(`/codex-backend-restart --confirm=${id}`, options.session.id),
        },
        {
          text: '取消',
          callbackData: buildCommandCallbackData(`/codex-backend-restart --cancel=${id}`, options.session.id),
        },
      ]],
    },
  };
}

export function consumeCodexBackendRestart(
  id: string,
  binding: ChannelChat,
  session: BridgeSession,
): PendingCodexBackendRestart | undefined {
  prune();
  const pending = pendingBackendRestarts.get(id);
  pendingBackendRestarts.delete(id);
  if (!pending || pending.bindingId !== binding.id || pending.sessionId !== session.id) return;
  return pending;
}

export function cancelCodexBackendRestart(id: string): boolean {
  return pendingBackendRestarts.delete(id);
}
