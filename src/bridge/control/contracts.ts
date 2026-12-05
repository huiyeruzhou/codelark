import type { ManualInputTargetSelector, OutboundPlatformMessage } from '../../domain/index.js';
import type { ConditionMonitorTask } from '../automation/condition-monitors.js';
import type { UrgentRateLimitSnapshot } from './urgent-rate-limiter.js';

export interface DiscoveredBridgeSession {
  codelarkHome: string;
  internalChatId: string;
  platformChatId: string;
  bridgeSessionId: string;
  chatName: string;
  agentName: string;
  channelType: string;
  runtime: string;
  runtimeStatus: string;
  cwd?: string;
  updatedAt?: string;
}

export interface AgentMessageSource {
  codelarkHome: string;
  internalChatId: string;
  platformChatId: string;
  bridgeSessionId: string;
  chatName: string;
  botName: string;
}

export interface ManualInputRequest {
  targetInternalChatId: string;
  text: string;
  source: AgentMessageSource;
  idempotencyKey?: string;
  /** Real platform message that owns this input's output topic. */
  replyToMessageId?: string;
}

export interface AgentSendInstruction {
  target: string | ManualInputTargetSelector;
  text: string;
  codelarkHome?: string;
  idempotencyKey?: string;
}

export interface AgentInputRequest {
  sourceInternalChatId: string;
  target: string | ManualInputTargetSelector;
  text: string;
  codelarkHome?: string;
  idempotencyKey?: string;
}

export interface PlatformMessageRequest {
  targetInternalChatId: string;
  replyToMessageId?: string;
  platformMessage: OutboundPlatformMessage;
  idempotencyKey?: string;
}

export interface PlatformMessageResult {
  messageId?: string;
}

export interface UrgentMessageRequest {
  targetInternalChatId: string;
  messageId?: string;
  userIds?: string[];
  text?: string;
  replyToMessageId?: string;
  idempotencyKey?: string;
}

export interface UrgentMessageResult {
  messageId: string;
  userIds: string[];
  sentMessage: boolean;
  rateLimit: UrgentRateLimitSnapshot;
}

export interface CreateConditionMonitorRequest {
  ownerInternalChatId: string;
  ownerBridgeSessionId: string;
  label?: string;
  scriptPath: string;
  pythonExecutable: string;
  intervalSeconds: number;
  timeoutSeconds: number;
}

export interface ConditionMonitorControlHandlers {
  create(request: CreateConditionMonitorRequest): ConditionMonitorTask;
  list(ownerInternalChatId?: string): ConditionMonitorTask[];
  cancel(taskId: string): ConditionMonitorTask | null;
}
