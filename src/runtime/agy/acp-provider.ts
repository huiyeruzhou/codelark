import type { AgyMode } from '../../domain/session.js';
import type { LLMProvider, StreamChatParams } from '../contracts.js';
import type { PendingPermissions } from '../permission-gateway.js';
import { AcpUnifiedProvider, type AcpUnifiedProviderOptions } from '../acp/unified-provider.js';
import { AgyAcpPlugin, agyModeToAcpModeId } from './acp-plugin.js';

export type AgyAcpProviderOptions = AcpUnifiedProviderOptions;

const sharedAgyPlugin = new AgyAcpPlugin();
let defaultAgyProvider: AcpUnifiedProvider | undefined;

function getDefaultAgyProvider(pendingPerms?: PendingPermissions): AcpUnifiedProvider {
  if (!defaultAgyProvider || pendingPerms) {
    defaultAgyProvider = new AcpUnifiedProvider(sharedAgyPlugin, pendingPerms, {}, defaultAgyProvider?.direct);
  }
  return defaultAgyProvider;
}

export class AgyAcpProvider implements LLMProvider {
  private readonly delegate: AcpUnifiedProvider;

  constructor(pendingPerms?: PendingPermissions, options: AgyAcpProviderOptions = {}) {
    const hasOverrides = Boolean(
      options.hostClient
      || options.clientFactory
      || options.useHost !== undefined
      || options.executable
      || options.env
      || options.cancelTimeoutMs !== undefined
    );
    this.delegate = hasOverrides
      ? new AcpUnifiedProvider(sharedAgyPlugin, pendingPerms, options)
      : getDefaultAgyProvider(pendingPerms);
  }

  streamChat(params: StreamChatParams): ReadableStream<string> {
    return this.delegate.streamChat(params);
  }

  async interruptSession(sessionId: string): Promise<boolean> {
    return this.delegate.interruptSession(sessionId);
  }

  async closeSession(sessionId: string): Promise<void> {
    await this.delegate.closeSession(sessionId);
  }

  async closeAllSessions(): Promise<void> {
    await this.delegate.closeAllSessions();
  }
}

export async function syncAgyAcpMode(
  sessionId: string,
  mode?: AgyMode,
): Promise<'active' | 'idle'> {
  return getDefaultAgyProvider().syncMode(
    sessionId,
    agyModeToAcpModeId(mode),
    mode === 'yolo' ? 'auto_allow' : 'prompt',
  );
}

export async function steerAgyAcpSession(
  sessionId: string,
  text: string,
  messageId: string,
): Promise<boolean> {
  return getDefaultAgyProvider().steer(sessionId, text, messageId);
}

export async function interruptAgyAcpSession(sessionId: string): Promise<boolean> {
  return getDefaultAgyProvider().interruptSession(sessionId);
}

export async function closeAgyAcpSession(sessionId: string): Promise<void> {
  await getDefaultAgyProvider().closeSession(sessionId);
}

export function getAgyAcpSessionActivity(sessionId: string): 'idle' | 'active' | 'unknown' {
  return getDefaultAgyProvider().getSessionActivity(sessionId);
}

export async function detachAgyAcpHostSessions(): Promise<void> {
  await getDefaultAgyProvider().detachHostSessions();
}

export async function closeAllAgyAcpSessions(): Promise<void> {
  await getDefaultAgyProvider().closeAllSessions();
}
