import type { LLMProvider, StreamChatParams } from '../contracts.js';
import type { PendingPermissions } from '../permission-gateway.js';
import type { RuntimeProviderChoice } from '../../domain/session.js';
import { isRuntimeProviderChoice } from '../../domain/session-runtime.js';
import { ClaudePtyProvider } from '../claude/pty-provider.js';
import { ClaudeSdkProvider } from '../claude/sdk-provider.js';
import { ClaudeTmuxProvider } from '../claude/tmux-provider.js';
import { KimiTmuxProvider } from '../kimi/tmux-provider.js';
import { CursorDesktopTransport } from '../cursor/desktop-provider.js';
import { CursorAcpProvider } from '../cursor/acp-provider.js';
import { ZcodeTmuxProvider } from '../zcode/tmux-provider.js';
import { DoubaoAcpProvider } from '../doubao/acp-provider.js';
import { AgyAcpProvider } from '../agy/acp-provider.js';
import { GenericAcpProvider } from '../acp/generic-provider.js';
import { CodexTmuxProvider } from './tmux-provider.js';
import { streamCodexAppServer } from './app-server-provider.js';

function normalizeProviderChoice(value: unknown): RuntimeProviderChoice | null {
  return isRuntimeProviderChoice(value) ? value : null;
}

export class CodexRoutingProvider implements LLMProvider {
  private readonly tmuxProvider: LLMProvider;
  private readonly claudePtyProvider: LLMProvider;
  private readonly claudeSdkProvider: LLMProvider;
  private readonly claudeTmuxProvider: LLMProvider;
  private readonly kimiTmuxProvider: LLMProvider;
  private readonly cursorDesktopProvider: LLMProvider;
  private readonly cursorAcpProvider: LLMProvider;
  private readonly zcodeTmuxProvider: LLMProvider;
  private readonly doubaoAcpProvider: LLMProvider;
  private readonly agyAcpProvider: LLMProvider;
  private readonly genericAcpProvider: LLMProvider;

  constructor(pendingPerms?: PendingPermissions, _legacyDefaultProvider?: unknown) {
    this.tmuxProvider = new CodexTmuxProvider(pendingPerms);
    this.claudePtyProvider = new ClaudePtyProvider(pendingPerms);
    this.claudeSdkProvider = new ClaudeSdkProvider();
    this.claudeTmuxProvider = new ClaudeTmuxProvider(pendingPerms);
    this.kimiTmuxProvider = new KimiTmuxProvider();
    this.cursorDesktopProvider = new CursorDesktopTransport();
    this.cursorAcpProvider = new CursorAcpProvider(pendingPerms);
    this.zcodeTmuxProvider = new ZcodeTmuxProvider();
    this.doubaoAcpProvider = new DoubaoAcpProvider(pendingPerms);
    this.agyAcpProvider = new AgyAcpProvider(pendingPerms);
    this.genericAcpProvider = new GenericAcpProvider(pendingPerms);
  }

  streamChat(params: StreamChatParams): ReadableStream<string> {
    if (params.runtime === 'acp') {
      console.log('[codex-routing-provider] Route Generic ACP request:', {
        bridge_session_id: params.sessionId,
        runtime: params.runtime,
        acp_agent_id: params.acpAgentId || null,
        provider: params.acpProvider || 'acp',
      });
      return this.genericAcpProvider.streamChat(params);
    }
    if (params.runtime === 'agy') {
      console.log('[codex-routing-provider] Route Agy request:', {
        bridge_session_id: params.sessionId,
        runtime: params.runtime,
        provider: params.agyProvider || 'acp',
      });
      return this.agyAcpProvider.streamChat(params);
    }
    if (params.runtime === 'doubao') {
      console.log('[codex-routing-provider] Route Doubao request:', {
        bridge_session_id: params.sessionId,
        runtime: params.runtime,
        provider: params.doubaoProvider || 'acp',
      });
      return this.doubaoAcpProvider.streamChat(params);
    }
    if (params.runtime === 'zcode') {
      console.log('[codex-routing-provider] Route ZCode request:', {
        bridge_session_id: params.sessionId,
        runtime: params.runtime,
        provider: 'tmux',
      });
      return this.zcodeTmuxProvider.streamChat(params);
    }
    if (params.runtime === 'cursor') {
      const isDesktop = params.cursorTransport === 'desktop';
      console.log('[codex-routing-provider] Route Cursor Agent request:', {
        bridge_session_id: params.sessionId,
        runtime: params.runtime,
        provider: isDesktop ? 'desktop' : 'acp',
        transport: isDesktop ? 'desktop' : 'cli',
      });
      return (isDesktop ? this.cursorDesktopProvider : this.cursorAcpProvider).streamChat(params);
    }
    if (params.runtime === 'kimi') {
      console.log('[codex-routing-provider] Route Kimi Code request:', {
        bridge_session_id: params.sessionId,
        runtime: params.runtime,
        provider: 'tmux',
      });
      return this.kimiTmuxProvider.streamChat(params);
    }
    if (params.runtime === 'claude') {
      const claudeProvider = normalizeProviderChoice(params.claudeProvider) || 'tmux';
      console.log('[codex-routing-provider] Route Claude Code request:', {
        bridge_session_id: params.sessionId,
        runtime: params.runtime || null,
        executable: params.claudeExecutable || 'claude',
        provider: claudeProvider,
      });
      if (claudeProvider === 'tmux') return this.claudeTmuxProvider.streamChat(params);
      if (claudeProvider === 'pty') return this.claudePtyProvider.streamChat(params);
      return this.claudeSdkProvider.streamChat(params);
    }
    console.log('[codex-routing-provider] Route Codex request:', {
      bridge_session_id: params.sessionId,
      runtime: params.runtime || null,
      provider: 'tmux',
      configured_provider: params.codexProvider || null,
    });
    return streamCodexAppServer(params, this.tmuxProvider);
  }
}
