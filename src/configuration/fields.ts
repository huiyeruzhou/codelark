import { z } from 'zod';
import {
  claudeExecutableSchema,
  claudeProviderSchema,
  claudeReasoningEffortSchema,
  codexProviderSchema,
  feishuSiteSchema,
  kimiProviderSchema,
  kimiThinkingModeSchema,
  cursorProviderSchema,
  cursorReasoningEffortSchema,
  zcodeModeSchema,
  zcodeProviderSchema,
  doubaoModeSchema,
  doubaoProviderSchema,
  doubaoReasoningEffortSchema,
  agyModeSchema,
  agyProviderSchema,
  agyReasoningEffortSchema,
  acpProviderSchema,
  reasoningEffortSchema,
  runtimeAgentSchema,
  sandboxModeSchema,
  yoloModeSchema,
} from './schema.js';

// 配置字段注册表：集中描述当前版本的 canonical path、TOML path、可写 scope、env/CLI 映射和 secret 标记。
// 旧字段只应在 migration/legacy adapter 中解释，运行时新增字段必须先进入这里。
export type ConfigSourceKind =
  | 'defaults'
  | 'home'
  | 'local'
  | 'env'
  | 'cli'
  | 'channel'
  | 'session'
  | 'request';

export type ConfigWriteScope = 'home' | 'local' | 'channel' | 'session' | 'env' | 'cli';
export type ConfigPath = string;

export interface ConfigField<T = unknown> {
  path: ConfigPath;
  tomlPath: string;
  scopes: readonly ConfigWriteScope[];
  schema: z.ZodType<T>;
  envKey?: string;
  cliOption?: string;
  commandAliases?: readonly string[];
  defaultWriteScope?: 'home' | 'local' | 'channel' | 'session';
  secret?: boolean;
  runtimeSettingsKey?: string;
  parseEnv?: (value: string) => unknown;
  formatEnv?: (value: unknown) => string | undefined;
}

export interface SourceRef {
  source: ConfigSourceKind;
  file?: string;
  env?: string;
  cli?: string;
}

export type ProvenanceMap = Map<ConfigPath, SourceRef>;

function boolFromEnv(value: string): boolean | undefined {
  const normalized = value.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  return undefined;
}

function positiveIntFromEnv(value: string): number | undefined {
  const parsed = Number(value.trim());
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
  return Math.floor(parsed);
}

function nonNegativeIntFromEnv(value: string): number | undefined {
  const parsed = Number(value.trim());
  if (!Number.isFinite(parsed) || parsed < 0) return undefined;
  return Math.floor(parsed);
}

function csvFromEnv(value: string): string[] {
  return value.split(',').map((entry) => entry.trim()).filter(Boolean);
}

function stringFromEnv(value: string): string {
  return value;
}

function enumFromEnv<T extends z.ZodEnum>(schema: T): (value: string) => z.infer<T> | undefined {
  return (value) => {
    const parsed = schema.safeParse(value.trim());
    return parsed.success ? parsed.data : undefined;
  };
}

const allScopes = ['home', 'local', 'channel', 'session', 'env', 'cli'] as const;
const globalScopes = ['home', 'local', 'env', 'cli'] as const;
const homeOnlyScopes = ['home'] as const;
const sessionScopes = ['home', 'local', 'channel', 'session', 'env', 'cli'] as const;

export const configFields = [
  {
    path: 'session.requireMention',
    tomlPath: 'session.require_mention',
    scopes: ['session'],
    schema: z.boolean(),
    commandAliases: ['/require-at', '/require_at'],
    defaultWriteScope: 'session',
  },
  {
    path: 'session.workspace',
    tomlPath: 'session.workspace',
    scopes: ['local', 'channel', 'session', 'cli'],
    schema: z.string(),
    cliOption: '--workspace <path>',
    commandAliases: ['/cd'],
    defaultWriteScope: 'channel',
  },
  {
    path: 'session.tmuxCaptureLines',
    tomlPath: 'session.tmux_capture_lines',
    scopes: ['home', 'session', 'cli'],
    schema: z.number().int().positive(),
  },
  {
    path: 'session.tmuxAutoEnter',
    tomlPath: 'session.tmux_auto_enter',
    scopes: ['home', 'session', 'cli'],
    schema: z.boolean(),
  },
  {
    path: 'session.tmuxEchoInput',
    tomlPath: 'session.tmux_echo_input',
    scopes: ['home', 'session', 'cli'],
    schema: z.boolean(),
  },
  {
    path: 'runtime.agent',
    tomlPath: 'runtime.agent',
    scopes: allScopes,
    schema: runtimeAgentSchema,
    envKey: 'CODELARK_AGENT',
    runtimeSettingsKey: 'bridge_default_runtime',
    parseEnv: enumFromEnv(runtimeAgentSchema),
  },
  {
    path: 'bridge.defaultWorkspace',
    tomlPath: 'bridge.default_workspace',
    scopes: globalScopes,
    schema: z.string(),
    envKey: 'CODELARK_DEFAULT_WORKSPACE_ROOT',
    runtimeSettingsKey: 'bridge_default_workspace_root',
    parseEnv: stringFromEnv,
  },
  {
    path: 'bridge.uiAllowLan',
    tomlPath: 'bridge.ui_allow_lan',
    scopes: globalScopes,
    schema: z.boolean(),
    envKey: 'CODELARK_UI_ALLOW_LAN',
    parseEnv: boolFromEnv,
  },
  {
    path: 'bridge.uiAccessToken',
    tomlPath: 'bridge.ui_access_token',
    scopes: globalScopes,
    schema: z.string(),
    envKey: 'CODELARK_UI_ACCESS_TOKEN',
    parseEnv: stringFromEnv,
    secret: true,
  },
  {
    path: 'runtime.codex.model',
    tomlPath: 'runtime.codex.model',
    scopes: sessionScopes,
    schema: z.string(),
    envKey: 'CODELARK_CODEX_MODEL',
    runtimeSettingsKey: 'bridge_default_model',
    parseEnv: stringFromEnv,
    commandAliases: ['/model'],
    defaultWriteScope: 'channel',
  },
  {
    path: 'runtime.codex.yoloMode',
    tomlPath: 'runtime.codex.yolo_mode',
    scopes: sessionScopes,
    schema: yoloModeSchema,
    envKey: 'CODELARK_CODEX_YOLO_MODE',
    runtimeSettingsKey: 'bridge_default_mode',
    parseEnv: enumFromEnv(yoloModeSchema),
    commandAliases: ['/mode'],
    defaultWriteScope: 'channel',
  },
  {
    path: 'runtime.codex.provider',
    tomlPath: 'runtime.codex.provider',
    scopes: sessionScopes,
    schema: z.union([codexProviderSchema, z.literal('')]),
    envKey: 'CODELARK_CODEX_PROVIDER',
    runtimeSettingsKey: 'bridge_default_provider',
    parseEnv: (value) => {
      const normalized = value.trim();
      if (normalized === '') return '';
      const parsed = codexProviderSchema.safeParse(normalized);
      return parsed.success ? parsed.data : undefined;
    },
  },
  {
    path: 'runtime.codex.skipGitRepoCheck',
    tomlPath: 'runtime.codex.skip_git_repo_check',
    scopes: globalScopes,
    schema: z.boolean(),
    envKey: 'CODELARK_CODEX_SKIP_GIT_REPO_CHECK',
    runtimeSettingsKey: 'bridge_codex_skip_git_repo_check',
    parseEnv: boolFromEnv,
  },
  {
    path: 'runtime.codex.sandboxMode',
    tomlPath: 'runtime.codex.sandbox_mode',
    scopes: sessionScopes,
    schema: sandboxModeSchema,
    envKey: 'CODELARK_CODEX_SANDBOX_MODE',
    runtimeSettingsKey: 'bridge_codex_sandbox_mode',
    parseEnv: enumFromEnv(sandboxModeSchema),
    commandAliases: ['/sandbox'],
    defaultWriteScope: 'channel',
  },
  {
    path: 'runtime.codex.networkAccess',
    tomlPath: 'runtime.codex.network_access',
    scopes: sessionScopes,
    schema: z.boolean(),
    envKey: 'CODELARK_CODEX_NETWORK_ACCESS',
    runtimeSettingsKey: 'bridge_codex_network_access',
    parseEnv: boolFromEnv,
    commandAliases: ['/network'],
    defaultWriteScope: 'channel',
  },
  {
    path: 'runtime.codex.reasoningEffort',
    tomlPath: 'runtime.codex.reasoning_effort',
    scopes: sessionScopes,
    schema: reasoningEffortSchema,
    envKey: 'CODELARK_CODEX_REASONING_EFFORT',
    runtimeSettingsKey: 'bridge_codex_reasoning_effort',
    parseEnv: enumFromEnv(reasoningEffortSchema),
    commandAliases: ['/r'],
    defaultWriteScope: 'channel',
  },
  {
    path: 'runtime.claude.model',
    tomlPath: 'runtime.claude.model',
    scopes: sessionScopes,
    schema: z.string(),
    envKey: 'CODELARK_CLAUDE_MODEL',
    runtimeSettingsKey: 'bridge_claude_default_model',
    parseEnv: stringFromEnv,
  },
  {
    path: 'runtime.claude.yoloMode',
    tomlPath: 'runtime.claude.yolo_mode',
    scopes: sessionScopes,
    schema: yoloModeSchema,
    envKey: 'CODELARK_CLAUDE_YOLO_MODE',
    parseEnv: enumFromEnv(yoloModeSchema),
    commandAliases: ['/mode'],
    defaultWriteScope: 'channel',
  },
  {
    path: 'runtime.claude.provider',
    tomlPath: 'runtime.claude.provider',
    scopes: sessionScopes,
    schema: claudeProviderSchema,
    envKey: 'CODELARK_CLAUDE_PROVIDER',
    runtimeSettingsKey: 'bridge_claude_provider',
    parseEnv: enumFromEnv(claudeProviderSchema),
  },
  {
    path: 'runtime.claude.executable',
    tomlPath: 'runtime.claude.executable',
    scopes: globalScopes,
    schema: claudeExecutableSchema,
    envKey: 'CODELARK_CLAUDE_EXECUTABLE',
    runtimeSettingsKey: 'bridge_claude_executable',
    parseEnv: enumFromEnv(claudeExecutableSchema),
  },
  {
    path: 'runtime.claude.reasoningEffort',
    tomlPath: 'runtime.claude.reasoning_effort',
    scopes: sessionScopes,
    schema: claudeReasoningEffortSchema,
    envKey: 'CODELARK_CLAUDE_REASONING_EFFORT',
    parseEnv: enumFromEnv(claudeReasoningEffortSchema),
  },
  {
    path: 'runtime.claude.idleTimeoutMinutes',
    tomlPath: 'runtime.claude.idle_timeout_minutes',
    scopes: sessionScopes,
    schema: z.number().int().nonnegative(),
    envKey: 'CODELARK_CLAUDE_IDLE_TIMEOUT_MINUTES',
    runtimeSettingsKey: 'bridge_claude_idle_timeout_minutes',
    parseEnv: nonNegativeIntFromEnv,
  },
  {
    path: 'runtime.kimi.model',
    tomlPath: 'runtime.kimi.model',
    scopes: sessionScopes,
    schema: z.string(),
    envKey: 'CODELARK_KIMI_MODEL',
    runtimeSettingsKey: 'bridge_kimi_default_model',
    parseEnv: stringFromEnv,
  },
  {
    path: 'runtime.kimi.provider',
    tomlPath: 'runtime.kimi.provider',
    scopes: sessionScopes,
    schema: kimiProviderSchema,
    envKey: 'CODELARK_KIMI_PROVIDER',
    runtimeSettingsKey: 'bridge_kimi_provider',
    parseEnv: enumFromEnv(kimiProviderSchema),
  },
  {
    path: 'runtime.kimi.thinkingMode',
    tomlPath: 'runtime.kimi.thinking_mode',
    scopes: sessionScopes,
    schema: kimiThinkingModeSchema,
    envKey: 'CODELARK_KIMI_THINKING_MODE',
    runtimeSettingsKey: 'bridge_kimi_thinking_mode',
    parseEnv: enumFromEnv(kimiThinkingModeSchema),
  },
  {
    path: 'runtime.cursor.model',
    tomlPath: 'runtime.cursor.model',
    scopes: sessionScopes,
    schema: z.string(),
    envKey: 'CODELARK_CURSOR_MODEL',
    runtimeSettingsKey: 'bridge_cursor_default_model',
    parseEnv: stringFromEnv,
  },
  {
    path: 'runtime.cursor.provider',
    tomlPath: 'runtime.cursor.provider',
    scopes: sessionScopes,
    schema: cursorProviderSchema,
    envKey: 'CODELARK_CURSOR_PROVIDER',
    runtimeSettingsKey: 'bridge_cursor_provider',
    parseEnv: enumFromEnv(cursorProviderSchema),
  },
  {
    path: 'runtime.cursor.force',
    tomlPath: 'runtime.cursor.force',
    scopes: sessionScopes,
    schema: z.boolean(),
    envKey: 'CODELARK_CURSOR_FORCE',
    runtimeSettingsKey: 'bridge_cursor_force',
    parseEnv: boolFromEnv,
  },
  {
    path: 'runtime.cursor.reasoningEffort',
    tomlPath: 'runtime.cursor.reasoning_effort',
    scopes: sessionScopes,
    schema: z.union([cursorReasoningEffortSchema, z.literal('')]),
    envKey: 'CODELARK_CURSOR_REASONING_EFFORT',
    runtimeSettingsKey: 'bridge_cursor_reasoning_effort',
    parseEnv: (value) => {
      const normalized = value.trim();
      if (normalized === '') return '';
      const parsed = cursorReasoningEffortSchema.safeParse(normalized);
      return parsed.success ? parsed.data : undefined;
    },
    commandAliases: ['/reasoning'],
    defaultWriteScope: 'channel',
  },
  {
    path: 'runtime.zcode.model',
    tomlPath: 'runtime.zcode.model',
    scopes: sessionScopes,
    schema: z.string(),
    envKey: 'CODELARK_ZCODE_MODEL',
    runtimeSettingsKey: 'bridge_zcode_default_model',
    parseEnv: stringFromEnv,
    commandAliases: ['/model'],
    defaultWriteScope: 'channel',
  },
  {
    path: 'runtime.zcode.provider',
    tomlPath: 'runtime.zcode.provider',
    scopes: sessionScopes,
    schema: zcodeProviderSchema,
    envKey: 'CODELARK_ZCODE_PROVIDER',
    runtimeSettingsKey: 'bridge_zcode_provider',
    parseEnv: enumFromEnv(zcodeProviderSchema),
  },
  {
    path: 'runtime.zcode.mode',
    tomlPath: 'runtime.zcode.mode',
    scopes: sessionScopes,
    schema: zcodeModeSchema,
    envKey: 'CODELARK_ZCODE_MODE',
    runtimeSettingsKey: 'bridge_zcode_mode',
    parseEnv: enumFromEnv(zcodeModeSchema),
    commandAliases: ['/mode'],
    defaultWriteScope: 'channel',
  },
  {
    path: 'runtime.doubao.model',
    tomlPath: 'runtime.doubao.model',
    scopes: sessionScopes,
    schema: z.string(),
    envKey: 'CODELARK_DOUBAO_MODEL',
    runtimeSettingsKey: 'bridge_doubao_default_model',
    parseEnv: stringFromEnv,
    commandAliases: ['/model'],
    defaultWriteScope: 'channel',
  },
  {
    path: 'runtime.doubao.provider',
    tomlPath: 'runtime.doubao.provider',
    scopes: sessionScopes,
    schema: doubaoProviderSchema,
    envKey: 'CODELARK_DOUBAO_PROVIDER',
    runtimeSettingsKey: 'bridge_doubao_provider',
    parseEnv: enumFromEnv(doubaoProviderSchema),
  },
  {
    path: 'runtime.doubao.mode',
    tomlPath: 'runtime.doubao.mode',
    scopes: sessionScopes,
    schema: doubaoModeSchema,
    envKey: 'CODELARK_DOUBAO_MODE',
    runtimeSettingsKey: 'bridge_doubao_mode',
    parseEnv: enumFromEnv(doubaoModeSchema),
    commandAliases: ['/mode'],
    defaultWriteScope: 'channel',
  },
  {
    path: 'runtime.doubao.reasoningEffort',
    tomlPath: 'runtime.doubao.reasoning_effort',
    scopes: sessionScopes,
    schema: z.union([doubaoReasoningEffortSchema, z.literal('')]),
    envKey: 'CODELARK_DOUBAO_REASONING_EFFORT',
    runtimeSettingsKey: 'bridge_doubao_reasoning_effort',
    parseEnv: (value) => {
      const normalized = value.trim();
      if (normalized === '') return '';
      const parsed = doubaoReasoningEffortSchema.safeParse(normalized);
      return parsed.success ? parsed.data : undefined;
    },
    commandAliases: ['/reasoning'],
    defaultWriteScope: 'channel',
  },
  {
    path: 'runtime.agy.model',
    tomlPath: 'runtime.agy.model',
    scopes: sessionScopes,
    schema: z.string(),
    envKey: 'CODELARK_AGY_MODEL',
    runtimeSettingsKey: 'bridge_agy_default_model',
    parseEnv: stringFromEnv,
    commandAliases: ['/model'],
    defaultWriteScope: 'channel',
  },
  {
    path: 'runtime.agy.provider',
    tomlPath: 'runtime.agy.provider',
    scopes: sessionScopes,
    schema: agyProviderSchema,
    envKey: 'CODELARK_AGY_PROVIDER',
    runtimeSettingsKey: 'bridge_agy_provider',
    parseEnv: enumFromEnv(agyProviderSchema),
  },
  {
    path: 'runtime.agy.mode',
    tomlPath: 'runtime.agy.mode',
    scopes: sessionScopes,
    schema: agyModeSchema,
    envKey: 'CODELARK_AGY_MODE',
    runtimeSettingsKey: 'bridge_agy_mode',
    parseEnv: enumFromEnv(agyModeSchema),
    commandAliases: ['/mode'],
    defaultWriteScope: 'channel',
  },
  {
    path: 'runtime.agy.reasoningEffort',
    tomlPath: 'runtime.agy.reasoning_effort',
    scopes: sessionScopes,
    schema: z.union([agyReasoningEffortSchema, z.literal('')]),
    envKey: 'CODELARK_AGY_REASONING_EFFORT',
    runtimeSettingsKey: 'bridge_agy_reasoning_effort',
    parseEnv: (value) => {
      const normalized = value.trim();
      if (normalized === '') return '';
      const parsed = agyReasoningEffortSchema.safeParse(normalized);
      return parsed.success ? parsed.data : undefined;
    },
    commandAliases: ['/reasoning'],
    defaultWriteScope: 'channel',
  },
  {
    path: 'runtime.acp.agentId',
    tomlPath: 'runtime.acp.agent_id',
    scopes: sessionScopes,
    schema: z.string(),
    envKey: 'CODELARK_ACP_AGENT_ID',
    runtimeSettingsKey: 'bridge_acp_agent_id',
    parseEnv: stringFromEnv,
    defaultWriteScope: 'channel',
  },
  {
    path: 'runtime.acp.model',
    tomlPath: 'runtime.acp.model',
    scopes: sessionScopes,
    schema: z.string(),
    envKey: 'CODELARK_ACP_MODEL',
    runtimeSettingsKey: 'bridge_acp_default_model',
    parseEnv: stringFromEnv,
    commandAliases: ['/model'],
    defaultWriteScope: 'channel',
  },
  {
    path: 'runtime.acp.provider',
    tomlPath: 'runtime.acp.provider',
    scopes: sessionScopes,
    schema: acpProviderSchema,
    envKey: 'CODELARK_ACP_PROVIDER',
    runtimeSettingsKey: 'bridge_acp_provider',
    parseEnv: enumFromEnv(acpProviderSchema),
  },
  {
    path: 'runtime.acp.mode',
    tomlPath: 'runtime.acp.mode',
    scopes: sessionScopes,
    schema: z.string(),
    envKey: 'CODELARK_ACP_MODE',
    runtimeSettingsKey: 'bridge_acp_mode',
    parseEnv: stringFromEnv,
    commandAliases: ['/mode'],
    defaultWriteScope: 'channel',
  },
  {
    path: 'runtime.acp.reasoningEffort',
    tomlPath: 'runtime.acp.reasoning_effort',
    scopes: sessionScopes,
    schema: z.string(),
    envKey: 'CODELARK_ACP_REASONING_EFFORT',
    runtimeSettingsKey: 'bridge_acp_reasoning_effort',
    parseEnv: stringFromEnv,
    commandAliases: ['/reasoning'],
    defaultWriteScope: 'channel',
  },
  {
    path: 'channels[].enabled',
    tomlPath: 'channels[].enabled',
    scopes: homeOnlyScopes,
    schema: z.boolean(),
    envKey: 'CODELARK_ENABLED_CHANNELS',
    parseEnv: csvFromEnv,
  },
  {
    path: 'channels[].config.historyMessageLimit',
    tomlPath: 'channels[].config.history_message_limit',
    scopes: homeOnlyScopes,
    schema: z.number().int().positive(),
    envKey: 'CODELARK_HISTORY_MESSAGE_LIMIT',
    runtimeSettingsKey: 'bridge_history_message_limit',
    parseEnv: positiveIntFromEnv,
  },
  {
    path: 'channels[].config.streamStatusIdleStartSeconds',
    tomlPath: 'channels[].config.stream_status_idle_start_seconds',
    scopes: homeOnlyScopes,
    schema: z.number().int().nonnegative(),
    envKey: 'CODELARK_STREAM_STATUS_IDLE_START_SECONDS',
    runtimeSettingsKey: 'bridge_stream_status_idle_start_seconds',
    parseEnv: nonNegativeIntFromEnv,
  },
  {
    path: 'channels[].config.streamStatusCheckIntervalSeconds',
    tomlPath: 'channels[].config.stream_status_check_interval_seconds',
    scopes: homeOnlyScopes,
    schema: z.number().int().positive(),
    envKey: 'CODELARK_STREAM_STATUS_CHECK_INTERVAL_SECONDS',
    runtimeSettingsKey: 'bridge_stream_status_check_interval_seconds',
    parseEnv: positiveIntFromEnv,
  },
  {
    path: 'channels[].config.appId',
    tomlPath: 'channels[].config.app_id',
    scopes: homeOnlyScopes,
    schema: z.string(),
    envKey: 'CODELARK_FEISHU_APP_ID',
    runtimeSettingsKey: 'bridge_feishu_app_id',
    parseEnv: stringFromEnv,
  },
  {
    path: 'channels[].config.appSecret',
    tomlPath: 'channels[].config.app_secret',
    scopes: homeOnlyScopes,
    schema: z.string(),
    envKey: 'CODELARK_FEISHU_APP_SECRET',
    runtimeSettingsKey: 'bridge_feishu_app_secret',
    parseEnv: stringFromEnv,
    secret: true,
  },
  {
    path: 'channels[].config.site',
    tomlPath: 'channels[].config.site',
    scopes: homeOnlyScopes,
    schema: feishuSiteSchema,
    envKey: 'CODELARK_FEISHU_SITE',
    runtimeSettingsKey: 'bridge_feishu_site',
    parseEnv: enumFromEnv(feishuSiteSchema),
  },
  {
    path: 'channels[].config.allowedUsers',
    tomlPath: 'channels[].config.allowed_users',
    scopes: homeOnlyScopes,
    schema: z.array(z.string()),
    envKey: 'CODELARK_FEISHU_ALLOWED_USERS',
    runtimeSettingsKey: 'bridge_feishu_allowed_users',
    parseEnv: csvFromEnv,
    formatEnv: (value) => Array.isArray(value) ? value.join(',') : undefined,
  },
  {
    path: 'channels[].config.threadReplyChats',
    tomlPath: 'channels[].config.thread_reply_chats',
    scopes: homeOnlyScopes,
    schema: z.array(z.string().regex(/^oc_[a-zA-Z0-9]+$/)),
  },
  {
    path: 'channels[].config.customerServiceChats',
    tomlPath: 'channels[].config.customer_service_chats',
    scopes: homeOnlyScopes,
    schema: z.array(z.string().regex(/^oc_[a-zA-Z0-9]+$/)),
  },
  {
    path: 'channels[].config.customerServiceControlUsers',
    tomlPath: 'channels[].config.customer_service_control_users',
    scopes: homeOnlyScopes,
    schema: z.array(z.string().regex(/^ou_[a-zA-Z0-9]+$/)),
  },
  {
    path: 'channels[].config.streamingEnabled',
    tomlPath: 'channels[].config.streaming_enabled',
    scopes: homeOnlyScopes,
    schema: z.boolean(),
    envKey: 'CODELARK_FEISHU_STREAMING_ENABLED',
    runtimeSettingsKey: 'bridge_feishu_streaming_enabled',
    parseEnv: boolFromEnv,
  },
  {
    path: 'channels[].config.feedbackMarkdownEnabled',
    tomlPath: 'channels[].config.feedback_markdown_enabled',
    scopes: homeOnlyScopes,
    schema: z.boolean(),
    envKey: 'CODELARK_FEISHU_COMMAND_MARKDOWN_ENABLED',
    runtimeSettingsKey: 'bridge_feishu_command_markdown_enabled',
    parseEnv: boolFromEnv,
  },
  {
    path: 'channels[].config.requireMention',
    tomlPath: 'channels[].config.require_mention',
    scopes: homeOnlyScopes,
    schema: z.boolean(),
    envKey: 'CODELARK_FEISHU_REQUIRE_MENTION',
    runtimeSettingsKey: 'bridge_feishu_require_mention',
    parseEnv: boolFromEnv,
  },
  {
    path: 'channels[].config.groupAuthorized',
    tomlPath: 'channels[].config.group_authorized',
    scopes: homeOnlyScopes,
    schema: z.boolean(),
  },
] as const satisfies readonly ConfigField[];

export type KnownConfigPath = typeof configFields[number]['path'];

export function findConfigField(path: string): ConfigField | undefined {
  return configFields.find((field) => field.path === path);
}
