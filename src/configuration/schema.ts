import { z } from 'zod';

// 当前 v2 TOML shape 的运行时校验与 camelCase/snake_case 转换。
// sources.ts 负责读写文件，service.ts 负责调用链路，这里只维护结构和类型。

export const runtimeAgentSchema = z.enum(['codex', 'claude', 'kimi', 'cursor', 'zcode', 'doubao', 'agy', 'acp']);
// Keep historical values parseable so existing TOML files still load. Runtime
// resolution normalizes every Codex value to tmux and every Cursor value to acp;
// new user-facing writes only accept the supported public provider.
export const codexProviderSchema = z.enum(['sdk', 'tmux', 'pty']);
export const claudeProviderSchema = z.enum(['sdk', 'pty', 'tmux']);
export const kimiProviderSchema = z.enum(['tmux']);
export const cursorProviderSchema = z.enum(['tmux', 'acp']);
export const zcodeProviderSchema = z.enum(['tmux']);
export const zcodeModeSchema = z.enum(['build', 'edit', 'plan', 'yolo']);
export const doubaoProviderSchema = z.enum(['acp']);
export const doubaoModeSchema = z.enum(['normal', 'plan', 'yolo']);
export const doubaoReasoningEffortSchema = z.enum(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
export const agyProviderSchema = z.enum(['acp']);
export const agyModeSchema = z.enum(['normal', 'accept-edits', 'auto', 'plan', 'yolo']);
export const agyReasoningEffortSchema = z.enum(['none', 'low', 'medium', 'high', 'xhigh', 'max']);
export const acpProviderSchema = z.enum(['acp']);
export const claudeExecutableSchema = z.enum(['claude', 'ccr']);
export const yoloModeSchema = z.enum(['off', 'on', 'yolo']);
export const sandboxModeSchema = z.enum(['read-only', 'workspace-write', 'danger-full-access']);
export const reasoningEffortSchema = z.enum(['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
export const claudeReasoningEffortSchema = z.enum(['low', 'medium', 'high', 'xhigh', 'max']);
export const kimiThinkingModeSchema = z.enum(['default', 'on', 'off']);
export const cursorReasoningEffortSchema = z.enum(['low', 'medium', 'high', 'xhigh', 'max']);
export const feishuSiteSchema = z.enum(['feishu', 'lark']);

const positiveIntegerSchema = z.number().int().positive();
const nonNegativeIntegerSchema = z.number().int().nonnegative();

export const sessionConfigSchema = z.object({
  workspace: z.string(),
  requireMention: z.boolean().optional(),
  tmuxCaptureLines: positiveIntegerSchema,
  tmuxAutoEnter: z.boolean(),
  tmuxEchoInput: z.boolean(),
});

export const codexConfigSchema = z.object({
  model: z.string(),
  yoloMode: yoloModeSchema,
  provider: z.union([codexProviderSchema, z.literal('')]),
  skipGitRepoCheck: z.boolean(),
  sandboxMode: sandboxModeSchema,
  networkAccess: z.boolean(),
  reasoningEffort: reasoningEffortSchema,
});

export const claudeConfigSchema = z.object({
  model: z.string(),
  yoloMode: yoloModeSchema,
  provider: claudeProviderSchema,
  executable: claudeExecutableSchema,
  reasoningEffort: claudeReasoningEffortSchema,
  idleTimeoutMinutes: nonNegativeIntegerSchema,
});

export const kimiConfigSchema = z.object({
  model: z.string(),
  provider: kimiProviderSchema,
  thinkingMode: kimiThinkingModeSchema.optional(),
});

export const cursorConfigSchema = z.object({
  model: z.string(),
  provider: cursorProviderSchema,
  force: z.boolean(),
  reasoningEffort: z.union([cursorReasoningEffortSchema, z.literal('')]).optional(),
});

export const zcodeConfigSchema = z.object({
  model: z.string(),
  provider: zcodeProviderSchema,
  mode: zcodeModeSchema,
});

export const doubaoConfigSchema = z.object({
  model: z.string(),
  provider: doubaoProviderSchema,
  mode: doubaoModeSchema,
  reasoningEffort: z.union([doubaoReasoningEffortSchema, z.literal('')]).optional(),
});

export const agyConfigSchema = z.object({
  model: z.string(),
  provider: agyProviderSchema,
  mode: agyModeSchema,
  reasoningEffort: z.union([agyReasoningEffortSchema, z.literal('')]).optional(),
});

export const acpConfigSchema = z.object({
  agentId: z.string(),
  model: z.string(),
  provider: acpProviderSchema,
  mode: z.string(),
  reasoningEffort: z.string(),
});

export const runtimeConfigSchema = z.object({
  agent: runtimeAgentSchema,
  codex: codexConfigSchema,
  claude: claudeConfigSchema,
  kimi: kimiConfigSchema,
  cursor: cursorConfigSchema,
  zcode: zcodeConfigSchema,
  doubao: doubaoConfigSchema,
  agy: agyConfigSchema,
  acp: acpConfigSchema,
});

export const bridgeConfigSchema = z.object({
  defaultWorkspace: z.string(),
  uiAllowLan: z.boolean(),
  uiAccessToken: z.string(),
});

export const channelBehaviorConfigSchema = z.object({
  historyMessageLimit: positiveIntegerSchema,
  streamStatusIdleStartSeconds: nonNegativeIntegerSchema,
  streamStatusCheckIntervalSeconds: positiveIntegerSchema,
  appId: z.string(),
  appSecret: z.string(),
  site: feishuSiteSchema,
  allowedUsers: z.array(z.string()),
  threadReplyChats: z.array(z.string().regex(/^oc_[a-zA-Z0-9]+$/)).optional(),
  customerServiceChats: z.array(z.string().regex(/^oc_[a-zA-Z0-9]+$/)).optional(),
  customerServiceControlUsers: z.array(z.string().regex(/^ou_[a-zA-Z0-9]+$/)).optional(),
  streamingEnabled: z.boolean(),
  feedbackMarkdownEnabled: z.boolean(),
  requireMention: z.boolean(),
  groupAuthorized: z.boolean(),
});

export const channelConfigSchema = z.object({
  id: z.string().min(1),
  alias: z.string(),
  provider: z.literal('feishu'),
  enabled: z.boolean(),
  config: channelBehaviorConfigSchema,
});

export const configSchema = z.object({
  schemaVersion: z.literal(2),
  session: sessionConfigSchema,
  runtime: runtimeConfigSchema,
  bridge: bridgeConfigSchema,
  channels: z.array(channelConfigSchema),
});

const channelConfigPatchSchema = z.object({
  id: z.string().min(1),
  alias: z.string().optional(),
  provider: z.literal('feishu').optional(),
  enabled: z.boolean().optional(),
  config: channelBehaviorConfigSchema.partial().optional(),
});

export const configPatchSchema = z.object({
  schemaVersion: z.literal(2).optional(),
  session: sessionConfigSchema.partial().optional(),
  runtime: z.object({
    agent: runtimeAgentSchema.optional(),
    codex: codexConfigSchema.partial().optional(),
    claude: claudeConfigSchema.partial().optional(),
    kimi: kimiConfigSchema.partial().optional(),
    cursor: cursorConfigSchema.partial().optional(),
    zcode: zcodeConfigSchema.partial().optional(),
    doubao: doubaoConfigSchema.partial().optional(),
    agy: agyConfigSchema.partial().optional(),
    acp: acpConfigSchema.partial().optional(),
  }).optional(),
  bridge: bridgeConfigSchema.partial().optional(),
  channels: z.array(channelConfigPatchSchema).optional(),
});

export type ConfigV2 = z.infer<typeof configSchema>;
export type ConfigPatch = z.infer<typeof configPatchSchema>;
export type ChannelConfigV2 = z.infer<typeof channelConfigSchema>;

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function copyDefined<T extends Record<string, unknown>>(source: Record<string, unknown>, pairs: Array<[keyof T & string, string]>): Partial<T> {
  const out: Record<string, unknown> = {};
  for (const [canonical, toml] of pairs) {
    if (source[toml] !== undefined) out[canonical] = source[toml];
  }
  return out as Partial<T>;
}

export function tomlToConfigPatch(raw: unknown): ConfigPatch {
  const root = asRecord(raw);
  const runtime = asRecord(root.runtime);
  const codex = asRecord(runtime.codex);
  const claude = asRecord(runtime.claude);
  const kimi = asRecord(runtime.kimi);
  const cursor = asRecord(runtime.cursor);
  const zcode = asRecord(runtime.zcode);
  const doubao = asRecord(runtime.doubao);
  const agy = asRecord(runtime.agy);
  const acp = asRecord(runtime.acp);
  const bridge = asRecord(root.bridge);
  const session = asRecord(root.session);
  const patch: ConfigPatch = {};

  if (root.schema_version !== undefined) patch.schemaVersion = root.schema_version as 2;

  const sessionPatch = copyDefined<NonNullable<ConfigPatch['session']>>(session, [
    ['workspace', 'workspace'],
    ['requireMention', 'require_mention'],
    ['tmuxCaptureLines', 'tmux_capture_lines'],
    ['tmuxAutoEnter', 'tmux_auto_enter'],
    ['tmuxEchoInput', 'tmux_echo_input'],
  ]);
  if (Object.keys(sessionPatch).length > 0) patch.session = sessionPatch;

  const runtimePatch: NonNullable<ConfigPatch['runtime']> = {};
  if (runtime.agent !== undefined) runtimePatch.agent = runtime.agent as never;
  const codexPatch = copyDefined<NonNullable<NonNullable<ConfigPatch['runtime']>['codex']>>(codex, [
    ['model', 'model'],
    ['yoloMode', 'yolo_mode'],
    ['provider', 'provider'],
    ['skipGitRepoCheck', 'skip_git_repo_check'],
    ['sandboxMode', 'sandbox_mode'],
    ['networkAccess', 'network_access'],
    ['reasoningEffort', 'reasoning_effort'],
  ]);
  if (Object.keys(codexPatch).length > 0) runtimePatch.codex = codexPatch;
  const claudePatch = copyDefined<NonNullable<NonNullable<ConfigPatch['runtime']>['claude']>>(claude, [
    ['model', 'model'],
    ['yoloMode', 'yolo_mode'],
    ['provider', 'provider'],
    ['executable', 'executable'],
    ['reasoningEffort', 'reasoning_effort'],
    ['idleTimeoutMinutes', 'idle_timeout_minutes'],
  ]);
  if (Object.keys(claudePatch).length > 0) runtimePatch.claude = claudePatch;
  const kimiPatch = copyDefined<NonNullable<NonNullable<ConfigPatch['runtime']>['kimi']>>(kimi, [
    ['model', 'model'],
    ['provider', 'provider'],
    ['thinkingMode', 'thinking_mode'],
  ]);
  if (Object.keys(kimiPatch).length > 0) runtimePatch.kimi = kimiPatch;
  const cursorPatch = copyDefined<NonNullable<NonNullable<ConfigPatch['runtime']>['cursor']>>(cursor, [
    ['model', 'model'],
    ['provider', 'provider'],
    ['force', 'force'],
    ['reasoningEffort', 'reasoning_effort'],
  ]);
  if (Object.keys(cursorPatch).length > 0) runtimePatch.cursor = cursorPatch;
  const zcodePatch = copyDefined<NonNullable<NonNullable<ConfigPatch['runtime']>['zcode']>>(zcode, [
    ['model', 'model'],
    ['provider', 'provider'],
    ['mode', 'mode'],
  ]);
  if (Object.keys(zcodePatch).length > 0) runtimePatch.zcode = zcodePatch;
  const doubaoPatch = copyDefined<NonNullable<NonNullable<ConfigPatch['runtime']>['doubao']>>(doubao, [
    ['model', 'model'],
    ['provider', 'provider'],
    ['mode', 'mode'],
    ['reasoningEffort', 'reasoning_effort'],
  ]);
  if (Object.keys(doubaoPatch).length > 0) runtimePatch.doubao = doubaoPatch;
  const agyPatch = copyDefined<NonNullable<NonNullable<ConfigPatch['runtime']>['agy']>>(agy, [
    ['model', 'model'],
    ['provider', 'provider'],
    ['mode', 'mode'],
    ['reasoningEffort', 'reasoning_effort'],
  ]);
  if (Object.keys(agyPatch).length > 0) runtimePatch.agy = agyPatch;
  const acpPatch = copyDefined<NonNullable<NonNullable<ConfigPatch['runtime']>['acp']>>(acp, [
    ['agentId', 'agent_id'],
    ['model', 'model'],
    ['provider', 'provider'],
    ['mode', 'mode'],
    ['reasoningEffort', 'reasoning_effort'],
  ]);
  if (Object.keys(acpPatch).length > 0) runtimePatch.acp = acpPatch;
  if (Object.keys(runtimePatch).length > 0) patch.runtime = runtimePatch;

  const bridgePatch = copyDefined<NonNullable<ConfigPatch['bridge']>>(bridge, [
    ['defaultWorkspace', 'default_workspace'],
    ['uiAllowLan', 'ui_allow_lan'],
    ['uiAccessToken', 'ui_access_token'],
  ]);
  if (Object.keys(bridgePatch).length > 0) patch.bridge = bridgePatch;

  if (Array.isArray(root.channels)) {
    patch.channels = root.channels.map((entry) => {
      const channel = asRecord(entry);
      const config = asRecord(channel.config);
      return {
        ...copyDefined(channel, [
          ['id', 'id'],
          ['alias', 'alias'],
          ['provider', 'provider'],
          ['enabled', 'enabled'],
        ]),
        config: copyDefined(config, [
          ['historyMessageLimit', 'history_message_limit'],
          ['streamStatusIdleStartSeconds', 'stream_status_idle_start_seconds'],
          ['streamStatusCheckIntervalSeconds', 'stream_status_check_interval_seconds'],
          ['appId', 'app_id'],
          ['appSecret', 'app_secret'],
          ['site', 'site'],
          ['allowedUsers', 'allowed_users'],
          ['customerServiceChats', 'customer_service_chats'],
          ['threadReplyChats', 'thread_reply_chats'],
          ['customerServiceControlUsers', 'customer_service_control_users'],
          ['streamingEnabled', 'streaming_enabled'],
          ['feedbackMarkdownEnabled', 'feedback_markdown_enabled'],
          ['requireMention', 'require_mention'],
          ['groupAuthorized', 'group_authorized'],
        ]),
      };
    }) as ConfigPatch['channels'];
  }

  return configPatchSchema.parse(patch);
}

export function configToTomlShape(config: ConfigPatch): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (config.schemaVersion !== undefined) out.schema_version = config.schemaVersion;
  if (config.session) {
    out.session = {
      ...(config.session.workspace !== undefined ? { workspace: config.session.workspace } : {}),
      ...(config.session.requireMention !== undefined ? { require_mention: config.session.requireMention } : {}),
      ...(config.session.tmuxCaptureLines !== undefined ? { tmux_capture_lines: config.session.tmuxCaptureLines } : {}),
      ...(config.session.tmuxAutoEnter !== undefined ? { tmux_auto_enter: config.session.tmuxAutoEnter } : {}),
      ...(config.session.tmuxEchoInput !== undefined ? { tmux_echo_input: config.session.tmuxEchoInput } : {}),
    };
  }
  if (config.runtime) {
    out.runtime = {
      ...(config.runtime.agent !== undefined ? { agent: config.runtime.agent } : {}),
      ...(config.runtime.codex ? { codex: {
        ...(config.runtime.codex.model !== undefined ? { model: config.runtime.codex.model } : {}),
        ...(config.runtime.codex.yoloMode !== undefined ? { yolo_mode: config.runtime.codex.yoloMode } : {}),
        ...(config.runtime.codex.provider !== undefined ? { provider: config.runtime.codex.provider } : {}),
        ...(config.runtime.codex.skipGitRepoCheck !== undefined ? { skip_git_repo_check: config.runtime.codex.skipGitRepoCheck } : {}),
        ...(config.runtime.codex.sandboxMode !== undefined ? { sandbox_mode: config.runtime.codex.sandboxMode } : {}),
        ...(config.runtime.codex.networkAccess !== undefined ? { network_access: config.runtime.codex.networkAccess } : {}),
        ...(config.runtime.codex.reasoningEffort !== undefined ? { reasoning_effort: config.runtime.codex.reasoningEffort } : {}),
      } } : {}),
      ...(config.runtime.claude ? { claude: {
        ...(config.runtime.claude.model !== undefined ? { model: config.runtime.claude.model } : {}),
        ...(config.runtime.claude.yoloMode !== undefined ? { yolo_mode: config.runtime.claude.yoloMode } : {}),
        ...(config.runtime.claude.provider !== undefined ? { provider: config.runtime.claude.provider } : {}),
        ...(config.runtime.claude.executable !== undefined ? { executable: config.runtime.claude.executable } : {}),
        ...(config.runtime.claude.reasoningEffort !== undefined ? { reasoning_effort: config.runtime.claude.reasoningEffort } : {}),
        ...(config.runtime.claude.idleTimeoutMinutes !== undefined ? { idle_timeout_minutes: config.runtime.claude.idleTimeoutMinutes } : {}),
      } } : {}),
      ...(config.runtime.kimi ? { kimi: {
        ...(config.runtime.kimi.model !== undefined ? { model: config.runtime.kimi.model } : {}),
        ...(config.runtime.kimi.provider !== undefined ? { provider: config.runtime.kimi.provider } : {}),
        ...(config.runtime.kimi.thinkingMode !== undefined ? { thinking_mode: config.runtime.kimi.thinkingMode } : {}),
      } } : {}),
      ...(config.runtime.cursor ? { cursor: {
        ...(config.runtime.cursor.model !== undefined ? { model: config.runtime.cursor.model } : {}),
        ...(config.runtime.cursor.provider !== undefined ? { provider: config.runtime.cursor.provider } : {}),
        ...(config.runtime.cursor.force !== undefined ? { force: config.runtime.cursor.force } : {}),
        ...(config.runtime.cursor.reasoningEffort !== undefined ? { reasoning_effort: config.runtime.cursor.reasoningEffort } : {}),
      } } : {}),
      ...(config.runtime.zcode ? { zcode: {
        ...(config.runtime.zcode.model !== undefined ? { model: config.runtime.zcode.model } : {}),
        ...(config.runtime.zcode.provider !== undefined ? { provider: config.runtime.zcode.provider } : {}),
        ...(config.runtime.zcode.mode !== undefined ? { mode: config.runtime.zcode.mode } : {}),
      } } : {}),
      ...(config.runtime.doubao ? { doubao: {
        ...(config.runtime.doubao.model !== undefined ? { model: config.runtime.doubao.model } : {}),
        ...(config.runtime.doubao.provider !== undefined ? { provider: config.runtime.doubao.provider } : {}),
        ...(config.runtime.doubao.mode !== undefined ? { mode: config.runtime.doubao.mode } : {}),
        ...(config.runtime.doubao.reasoningEffort !== undefined ? { reasoning_effort: config.runtime.doubao.reasoningEffort } : {}),
      } } : {}),
      ...(config.runtime.agy ? { agy: {
        ...(config.runtime.agy.model !== undefined ? { model: config.runtime.agy.model } : {}),
        ...(config.runtime.agy.provider !== undefined ? { provider: config.runtime.agy.provider } : {}),
        ...(config.runtime.agy.mode !== undefined ? { mode: config.runtime.agy.mode } : {}),
        ...(config.runtime.agy.reasoningEffort !== undefined ? { reasoning_effort: config.runtime.agy.reasoningEffort } : {}),
      } } : {}),
      ...(config.runtime.acp ? { acp: {
        ...(config.runtime.acp.agentId !== undefined ? { agent_id: config.runtime.acp.agentId } : {}),
        ...(config.runtime.acp.model !== undefined ? { model: config.runtime.acp.model } : {}),
        ...(config.runtime.acp.provider !== undefined ? { provider: config.runtime.acp.provider } : {}),
        ...(config.runtime.acp.mode !== undefined ? { mode: config.runtime.acp.mode } : {}),
        ...(config.runtime.acp.reasoningEffort !== undefined ? { reasoning_effort: config.runtime.acp.reasoningEffort } : {}),
      } } : {}),
    };
  }
  if (config.bridge) {
    out.bridge = {
      ...(config.bridge.defaultWorkspace !== undefined ? { default_workspace: config.bridge.defaultWorkspace } : {}),
      ...(config.bridge.uiAllowLan !== undefined ? { ui_allow_lan: config.bridge.uiAllowLan } : {}),
      ...(config.bridge.uiAccessToken !== undefined ? { ui_access_token: config.bridge.uiAccessToken } : {}),
    };
  }
  if (config.channels) {
    out.channels = config.channels.map((channel) => ({
      ...(channel.id !== undefined ? { id: channel.id } : {}),
      ...(channel.alias !== undefined ? { alias: channel.alias } : {}),
      ...(channel.provider !== undefined ? { provider: channel.provider } : {}),
      ...(channel.enabled !== undefined ? { enabled: channel.enabled } : {}),
      ...(channel.config ? { config: {
        ...(channel.config.historyMessageLimit !== undefined ? { history_message_limit: channel.config.historyMessageLimit } : {}),
        ...(channel.config.streamStatusIdleStartSeconds !== undefined ? { stream_status_idle_start_seconds: channel.config.streamStatusIdleStartSeconds } : {}),
        ...(channel.config.streamStatusCheckIntervalSeconds !== undefined ? { stream_status_check_interval_seconds: channel.config.streamStatusCheckIntervalSeconds } : {}),
        ...(channel.config.appId !== undefined ? { app_id: channel.config.appId } : {}),
        ...(channel.config.appSecret !== undefined ? { app_secret: channel.config.appSecret } : {}),
        ...(channel.config.site !== undefined ? { site: channel.config.site } : {}),
        ...(channel.config.allowedUsers !== undefined ? { allowed_users: channel.config.allowedUsers } : {}),
        ...(channel.config.threadReplyChats !== undefined ? { thread_reply_chats: channel.config.threadReplyChats } : {}),
        ...(channel.config.customerServiceChats !== undefined ? { customer_service_chats: channel.config.customerServiceChats } : {}),
        ...(channel.config.customerServiceControlUsers !== undefined ? { customer_service_control_users: channel.config.customerServiceControlUsers } : {}),
        ...(channel.config.streamingEnabled !== undefined ? { streaming_enabled: channel.config.streamingEnabled } : {}),
        ...(channel.config.feedbackMarkdownEnabled !== undefined ? { feedback_markdown_enabled: channel.config.feedbackMarkdownEnabled } : {}),
        ...(channel.config.requireMention !== undefined ? { require_mention: channel.config.requireMention } : {}),
        ...(channel.config.groupAuthorized !== undefined ? { group_authorized: channel.config.groupAuthorized } : {}),
      } } : {}),
    }));
  }
  return out;
}
