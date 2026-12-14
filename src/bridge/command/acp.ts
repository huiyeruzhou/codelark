import { createConfigService } from '../../configuration/service.js';
import type { BridgeSession, BridgeStore, ChannelChat, InboundMessage, OutboundRichCard } from '../../domain/index.js';
import { getSessionActiveRuntime, getSessionAcpAgentId, getSessionWorkingDirectory } from '../../domain/session-runtime.js';
import { formatAcpProbeSummary, probeAcpAgent } from '../../runtime/acp/probe.js';
import {
  getRegisteredAcpAgent,
  listBuiltinAcpPresets,
  listRegisteredAcpAgents,
  redactAcpAgent,
  removeRegisteredAcpAgent,
  updateRegisteredAcpAgentProbe,
  upsertRegisteredAcpAgent,
  type AcpRegisteredAgent,
} from '../../runtime/acp/registry.js';
import * as router from '../session/channel-router.js';
import { buildCommandCallbackData } from './callbacks.js';
import { buildCommandFields } from './presentation.js';
import type { RuntimeSettingsCommandDeps } from './runtime-bootstrap.js';
import {
  buildRuntimeSwitchWhileRunningResponse,
  createRuntimeSessionForChat,
  mappedRuntimeSessionId,
  scheduleMirrorSubscriptionsBestEffort,
  sessionHasActiveRuntimeTurn,
} from './runtime-session.js';

export const ACP_ADD_FORM_COMMAND = '/acp add-form';
export const ACP_SAVE_FORM_COMMAND = '/acp save';

function formatMaskedEnvInline(agent: AcpRegisteredAgent): string {
  const entries = Object.entries(redactAcpAgent(agent).envMasked);
  if (entries.length === 0) return '-';
  return entries.map(([k, v]) => `${k}=${v}`).join(', ');
}

function formatMaskedEnvLines(agent: AcpRegisteredAgent): string {
  const entries = Object.entries(redactAcpAgent(agent).envMasked);
  if (entries.length === 0) return '';
  return entries.map(([k, v]) => `${k}=${v}`).join('\n');
}

function parseEnvText(raw: string): Record<string, string> {
  const result: Record<string, string> = {};
  const tokens = raw
    .split(/\r?\n/)
    .flatMap((line) => line.trim() ? splitCommandLine(line.trim()) : [])
    .filter(Boolean);
  for (const token of tokens) {
    const eqIdx = token.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = token.slice(0, eqIdx).trim();
    const value = token.slice(eqIdx + 1).trim();
    if (!key) continue;
    if (value) result[key] = value;
  }
  return result;
}

function splitCommandLine(raw: string): string[] {
  const out: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (ch === '\\' && quote === '"' && i + 1 < raw.length) {
        i += 1;
        current += raw[i]!;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current) {
        out.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current) out.push(current);
  return out;
}

export function buildAcpListCard(
  agents: AcpRegisteredAgent[],
  activeAgentId?: string,
): OutboundRichCard {
  const presets = listBuiltinAcpPresets();
  const rows = agents.map((agent, index) => {
    const isActive = activeAgentId === agent.id;
    const capText = agent.probeSnapshot?.capabilities
      ? [
          agent.probeSnapshot.capabilities.loadSession ? 'load' : 'no-load',
          agent.probeSnapshot.capabilities.sessionList ? 'list' : 'bridge-list',
        ].join('/')
      : '未探测';
    const status = !agent.enabled
      ? '已禁用'
      : agent.probeSnapshot?.error
        ? `异常: ${agent.probeSnapshot.error.slice(0, 28)}`
        : capText;
    return {
      index: isActive ? `**${index + 1} (当前)**` : String(index + 1),
      id: agent.id,
      name: agent.name || agent.id,
      cmd: `${agent.command} ${(agent.args || []).join(' ')}`.trim(),
      approval: agent.approvalPolicy,
      steer: agent.steerStrategy,
      status,
    };
  });

  const selects: NonNullable<OutboundRichCard['selects']> = [];
  if (agents.length > 0) {
    const enabledAgents = agents.filter((a) => a.enabled);
    if (enabledAgents.length > 0) {
      selects.push({
        id: 'acp_use_select',
        placeholder: '切换当前聊天到 ACP 框架',
        selectedCallbackData: activeAgentId
          ? buildCommandCallbackData(`/acp use ${activeAgentId}`)
          : undefined,
        options: enabledAgents.map((a) => ({
          text: `切换到 ${a.name || a.id} (${a.id})`,
          callbackData: buildCommandCallbackData(`/acp use ${a.id}`),
        })),
      });
    }
    selects.push({
      id: 'acp_edit_select',
      placeholder: '编辑已有 ACP 配置（命令/环境变量/策略）',
      options: agents.map((a) => ({
        text: `编辑 ${a.name || a.id} (${a.id})`,
        callbackData: buildCommandCallbackData(`/acp edit ${a.id}`),
      })),
    });
    selects.push({
      id: 'acp_probe_select',
      placeholder: '重新探测 ACP 能力',
      options: agents.map((a) => ({
        text: `探测 ${a.name || a.id} (${a.id})`,
        callbackData: buildCommandCallbackData(`/acp probe ${a.id}`),
      })),
    });
  }

  return {
    title: `ACP 框架中心（${agents.length}）`,
    subtitle: '配置集中保存在 ~/.codelark/acp-agents.json；支持 `/runtime <id>` 直接切换。',
    template: 'blue',
    table: {
      pageSize: 8,
      rowHeight: 'low',
      columns: [
        { name: 'index', displayName: '#', width: '80px', dataType: 'lark_md', horizontalAlign: 'center' },
        { name: 'id', displayName: 'ID', width: '110px', dataType: 'text' },
        { name: 'name', displayName: '名称', width: '130px', dataType: 'text' },
        { name: 'cmd', displayName: '启动命令', width: '200px', dataType: 'text' },
        { name: 'approval', displayName: '审批', width: '95px', dataType: 'text' },
        { name: 'steer', displayName: 'Steer', width: '120px', dataType: 'text' },
        { name: 'status', displayName: '探测状态', width: '160px', dataType: 'text' },
      ],
      rows,
    },
    sections: agents.length === 0
      ? [{ markdown: '暂无自定义 ACP 框架。点击「新增 ACP 框架」打开集中配置表单，或发送 `/acp add <id> <cmd> [args...] [KEY=VAL...]`。' }]
      : [],
    selects,
    actions: [[
      {
        text: '新增 ACP 框架',
        callbackData: buildCommandCallbackData(ACP_ADD_FORM_COMMAND),
        type: 'primary',
      },
      {
        text: '刷新列表',
        callbackData: buildCommandCallbackData('/acp list'),
        type: 'default',
      },
    ]],
    footer: [
      `快捷一行注册：\`/acp add <id> <cmd> [args...] [KEY=VALUE...]\`（支持自动探测）。`,
      `内置预设模板：${presets.map((p) => p.id).join(' / ')}（可发 \`/acp add <模板名>\` 快速预填）。`,
    ],
  };
}

export function buildAcpFormCard(options?: {
  editing?: AcpRegisteredAgent;
  presetId?: string;
}): OutboundRichCard {
  const presets = listBuiltinAcpPresets();
  const preset = options?.presetId
    ? presets.find((p) => p.preset === options.presetId || p.id === options.presetId)
    : undefined;
  const existing = options?.editing;
  const isEdit = Boolean(existing);

  const defaultId = existing?.id || preset?.id || '';
  const defaultName = existing?.name || preset?.name || '';
  const defaultCommand = existing?.command || preset?.command || '';
  const defaultArgs = (existing?.args || preset?.args || []).join(' ');
  const defaultEnv = existing ? formatMaskedEnvLines(existing) : '';
  const defaultApproval = existing?.approvalPolicy || preset?.approvalPolicy || 'prompt';
  const defaultSteer = existing?.steerStrategy || preset?.steerStrategy || 'queue';
  const defaultStdinPipe = (existing?.stdinPipe ?? preset?.stdinPipe) ? 'on' : 'off';

  return {
    title: isEdit ? `编辑 ACP 框架：${existing!.id}` : preset ? `新增 ACP 框架（模板：${preset.name}）` : '新增 ACP 框架',
    subtitle: '命令、参数、环境变量与审批策略集中在此表单配置；提交后自动探测能力。',
    template: 'blue',
    sections: [
      {
        markdown: `内置预设：${presets.map((p) => `\`${p.id}\``).join('、')} · 已注册密钥回显为 \`abc***xyz\` 掩码，未改动时会自动保留原值。`,
      },
    ],
    form: {
      optionElementId: 'acp_save_option',
      layout: 'two_column',
      inputElementId: 'acp_id',
      inputLabel: '框架 ID',
      inputPlaceholder: '小写字母/数字/连字符，例如 opencode',
      inputDefaultValue: defaultId,
      selects: [
        {
          elementId: 'acp_approval',
          formName: 'acp_approval',
          label: '审批策略',
          placeholder: defaultApproval,
          selectedCallbackData: defaultApproval,
          options: [
            { text: 'prompt（飞书审批卡片 / yolo）', callbackData: 'prompt' },
            { text: 'auto_allow（自动放行）', callbackData: 'auto_allow' },
          ],
        },
        {
          elementId: 'acp_steer',
          formName: 'acp_steer',
          label: '插话策略 (Steer)',
          placeholder: defaultSteer,
          selectedCallbackData: defaultSteer,
          options: [
            { text: 'queue（安全排队，推荐）', callbackData: 'queue' },
            { text: 'concurrent_prompt（并发插话）', callbackData: 'concurrent_prompt' },
          ],
        },
        {
          elementId: 'acp_stdin_pipe',
          formName: 'acp_stdin_pipe',
          label: 'stdinPipe 模式',
          placeholder: defaultStdinPipe,
          selectedCallbackData: defaultStdinPipe,
          options: [
            { text: 'off（标准 stdio）', callbackData: 'off' },
            { text: 'on（兼容部分 Bun/Node CLI）', callbackData: 'on' },
          ],
        },
      ],
      extraInputs: [
        {
          elementId: 'acp_name',
          formName: 'acp_name',
          label: '显示名称',
          placeholder: '例如 OpenCode ACP',
          defaultValue: defaultName,
        },
        {
          elementId: 'acp_command',
          formName: 'acp_command',
          label: '可执行命令',
          placeholder: '例如 opencode、agy、npx 或绝对路径',
          defaultValue: defaultCommand,
        },
        {
          elementId: 'acp_args',
          formName: 'acp_args',
          label: '命令参数',
          placeholder: '例如 acp 或 --experimental-acp',
          defaultValue: defaultArgs,
        },
        {
          elementId: 'acp_env',
          formName: 'acp_env',
          label: '环境变量（KEY=VALUE，多个用空格或换行分隔）',
          placeholder: '例如 OPENAI_API_KEY=sk-xxx',
          defaultValue: defaultEnv,
        },
      ],
      submitText: isEdit ? '保存并探测' : '注册并探测',
      submitCallbackData: buildCommandCallbackData(ACP_SAVE_FORM_COMMAND),
      options: [],
    },
  };
}

export function switchChatToAcpAgent(options: {
  agentId: string;
  msg: InboundMessage;
  currentBinding: ChannelChat | null;
  store: BridgeStore;
  deps?: RuntimeSettingsCommandDeps;
  markdown: boolean;
  richCard?: (card: OutboundRichCard) => void;
  prepareSwitch?: (target: BridgeSession) => void;
  home?: string;
}): string {
  const agent = getRegisteredAcpAgent(options.agentId, { home: options.home });
  if (!agent) {
    return buildCommandFields(
      '未找到 ACP 框架',
      [['ID', options.agentId]],
      ['请先发送 `/acp`（或 `/acp add <id> <cmd> [args...]`）或在 Web 工作台「ACP 框架」页面注册。'],
      options.markdown,
    );
  }
  if (!agent.enabled) {
    return buildCommandFields(
      'ACP 框架已禁用',
      [['ID', agent.id], ['名称', agent.name || agent.id]],
      ['请在 Web 工作台启用该 ACP 框架后再切换。'],
      options.markdown,
    );
  }

  const binding = options.currentBinding || router.resolve(options.msg.address);
  const session = options.store.getSession(binding.bridgeSessionId);
  if (!session) {
    return '当前会话不存在，无法切换 ACP 框架。';
  }
  const currentRuntime = getSessionActiveRuntime(session) || 'codex';
  const currentAgentId = currentRuntime === 'acp' ? getSessionAcpAgentId(session) : undefined;
  if (currentRuntime === 'acp' && currentAgentId === agent.id) {
    return buildCommandFields(
      'ACP 框架未变化',
      [['Runtime', `acp (${agent.id})`], ['名称', agent.name || agent.id]],
      [`当前聊天已经绑定 ${agent.name || agent.id} BridgeSession。`],
      options.markdown,
    );
  }
  if (sessionHasActiveRuntimeTurn(options.deps, session)) {
    return buildRuntimeSwitchWhileRunningResponse({
      sessionId: session.id,
      richCard: options.richCard,
      commandLabel: `\`/runtime ${agent.id}\``,
      runtime: currentRuntime,
      markdown: options.markdown,
    });
  }

  const mappedId = mappedRuntimeSessionId(options.store, binding, 'acp', agent.id);
  let nextSession = mappedId ? options.store.getSession(mappedId) || null : null;
  let createdNewSession = false;
  if (!nextSession) {
    nextSession = createRuntimeSessionForChat({
      store: options.store,
      runtime: 'acp',
      acpAgentId: agent.id,
      acpAgentName: agent.name || agent.id,
      baseSession: session,
      chatId: options.msg.address.chatId,
      binding,
    });
    createdNewSession = true;
  } else {
    createConfigService({ migrate: false }).set(
      { kind: 'session', sessionId: nextSession.id },
      { runtime: { agent: 'acp', acp: { agentId: agent.id } } },
    );
  }

  const previousIds = binding.runtimeBridgeSessionIds || {};
  const previousAcpAgents = { ...(previousIds.acpAgents || {}) };
  if (currentRuntime === 'acp' && currentAgentId) {
    previousAcpAgents[currentAgentId] = session.id;
  }
  previousAcpAgents[agent.id] = nextSession.id;

  const runtimeBridgeSessionIds = {
    ...previousIds,
    ...(currentRuntime !== 'acp' ? { [currentRuntime]: session.id } : {}),
    acpAgents: previousAcpAgents,
  };
  options.prepareSwitch?.(nextSession);
  options.store.updateChannelChat(binding.id, {
    bridgeSessionId: nextSession.id,
    runtimeBridgeSessionIds,
  });
  scheduleMirrorSubscriptionsBestEffort(options.deps || {}, `acp:${agent.id} switch`);
  return buildCommandFields(
    createdNewSession ? '已创建并切换 ACP 框架' : '已切换 ACP 框架',
    [
      ['ACP ID', agent.id],
      ['名称', agent.name || agent.id],
      ['原 BridgeSession', session.id],
      ['新 BridgeSession', nextSession.id],
      ['审批策略', agent.approvalPolicy],
      ['Steer 策略', agent.steerStrategy],
      ['目录', getSessionWorkingDirectory(nextSession) || '-'],
    ],
    [
      `当前聊天已切到独立的 ${agent.name || agent.id} (\`${agent.id}\`) BridgeSession；再次发送 \`/runtime ${agent.id}\` 会切回本聊天记住的对应会话。`,
    ],
    options.markdown,
  );
}

export async function handleAcpCommand(options: {
  msg: InboundMessage;
  args: string;
  currentBinding: ChannelChat | null;
  store: BridgeStore;
  deps?: RuntimeSettingsCommandDeps;
  markdown: boolean;
  formValue?: Record<string, unknown> | null;
  home?: string;
}): Promise<{ response: string; richCard?: OutboundRichCard }> {
  const tokens = splitCommandLine(options.args.trim());
  const subcommand = (tokens[0] || 'list').toLowerCase();
  const rest = tokens.slice(1);
  const currentSession = options.currentBinding
    ? options.store.getSession(options.currentBinding.bridgeSessionId)
    : null;
  const activeAgentId = getSessionActiveRuntime(currentSession) === 'acp'
    ? getSessionAcpAgentId(currentSession)
    : undefined;
  const presets = listBuiltinAcpPresets();

  if (subcommand === 'list' || subcommand === 'ls') {
    const agents = listRegisteredAcpAgents({ home: options.home });
    const fields: Array<[string, string]> = agents.length > 0
      ? agents.map((a) => [
          `${a.id}${activeAgentId === a.id ? ' (当前)' : ''}`,
          `${a.name || a.id} · \`${[a.command, ...(a.args || [])].join(' ')}\` · ${a.approvalPolicy}/${a.steerStrategy} · env: ${formatMaskedEnvInline(a)}`,
        ])
      : [['状态', '暂无已注册的 ACP 框架']];
    return {
      response: buildCommandFields(
        `ACP 框架中心（${agents.length}）`,
        fields,
        [
          '集中配置入口：发 `/acp add` 打开表单卡片（或 `/acp add <id> <cmd> [args...] [KEY=VAL...]` 一行注册）。',
          '切换会话：`/runtime <id>` 或 `/acp use <id>`；移除：`/acp rm <id>`。',
        ],
        options.markdown,
      ),
      richCard: buildAcpListCard(agents, activeAgentId),
    };
  }

  if (subcommand === 'add-form') {
    return {
      response: '请填写下方集中配置表单；提交后将保存并自动探测能力。',
      richCard: buildAcpFormCard(),
    };
  }

  if (subcommand === 'edit') {
    const id = (rest[0] || activeAgentId || '').toLowerCase();
    if (!id) return { response: '用法：`/acp edit <id>`' };
    const existing = getRegisteredAcpAgent(id, { home: options.home });
    if (!existing) return { response: `未找到已注册的 ACP 框架 "${id}"。` };
    return {
      response: `已打开 ${existing.name || existing.id} 集中配置表单，修改后提交即可保存并探测。`,
      richCard: buildAcpFormCard({ editing: existing }),
    };
  }

  if (subcommand === 'save' || subcommand === 'add-submit') {
    const form = options.formValue || {};
    const id = String(form.acp_id || '').trim().toLowerCase();
    const name = String(form.acp_name || '').trim() || id;
    const command = String(form.acp_command || '').trim();
    const argsRaw = String(form.acp_args || '').trim();
    const approvalPolicy = String(form.acp_approval || '').trim() === 'auto_allow' ? 'auto_allow' : 'prompt';
    const steerStrategy = String(form.acp_steer || '').trim() === 'concurrent_prompt' ? 'concurrent_prompt' : 'queue';
    const stdinPipe = String(form.acp_stdin_pipe || '').trim() === 'on';
    const envRaw = String(form.acp_env || '').trim();
    if (!id || !command) {
      return {
        response: '保存失败：框架 ID 和可执行命令不能为空。',
        richCard: buildAcpFormCard(),
      };
    }
    const parsedEnv = envRaw ? parseEnvText(envRaw) : {};
    try {
      const existing = getRegisteredAcpAgent(id, { home: options.home });
      const registered = upsertRegisteredAcpAgent({
        id,
        name,
        command,
        args: argsRaw ? splitCommandLine(argsRaw) : [],
        approvalPolicy,
        steerStrategy,
        stdinPipe,
        env: parsedEnv,
      }, { home: options.home, preserveMaskedEnv: true });
      const probe = await probeAcpAgent(registered);
      const saved = updateRegisteredAcpAgentProbe(registered.id, probe, {
        home: options.home,
        updateNameFromAgentInfo: true,
      }) || registered;
      return {
        response: buildCommandFields(
          existing ? '已更新并探测 ACP 框架' : '已注册并探测 ACP 框架',
          [
            ['ID', saved.id],
            ['名称', saved.name],
            ['命令', [saved.command, ...(saved.args || [])].join(' ')],
            ['审批/Steer', `${saved.approvalPolicy} / ${saved.steerStrategy}`],
            ['环境变量', formatMaskedEnvInline(saved)],
            ['探测结果', formatAcpProbeSummary(saved.id, probe).join('\n')],
          ],
          [`发送 \`/runtime ${saved.id}\` 即可切换到该 ACP 框架。`],
          options.markdown,
        ),
        richCard: buildAcpListCard(listRegisteredAcpAgents({ home: options.home }), activeAgentId),
      };
    } catch (error) {
      return { response: `保存 ACP 框架失败：${error instanceof Error ? error.message : String(error)}` };
    }
  }

  if (subcommand === 'add') {
    if (rest.length === 0) {
      return {
        response: '请填写下方集中配置表单，或直接发送 `/acp add <id> <cmd> [args...] [KEY=VAL...]`。',
        richCard: buildAcpFormCard(),
      };
    }
    // `/acp add <preset>` opens a pre-filled centralized form.
    if (rest.length === 1) {
      const preset = presets.find((p) => p.preset === rest[0]!.toLowerCase() || p.id === rest[0]!.toLowerCase());
      if (preset) {
        return {
          response: `已用预设模板「${preset.name}」预填集中表单，确认或补充环境变量后提交即可。`,
          richCard: buildAcpFormCard({ presetId: preset.id }),
        };
      }
      return { response: '用法：`/acp add <id> <cmd> [args...] [KEY=VAL...]`（不带参数打开表单；或传预设名如 `/acp add opencode`）' };
    }

    const [rawId, command, ...rawTail] = rest;
    const id = rawId!.toLowerCase();
    const cmdArgs: string[] = [];
    const env: Record<string, string> = {};
    let approvalPolicy: 'prompt' | 'auto_allow' | undefined;
    let steerStrategy: 'queue' | 'concurrent_prompt' | undefined;
    let stdinPipe: boolean | undefined;

    for (const token of rawTail) {
      if (token === '--auto-allow') {
        approvalPolicy = 'auto_allow';
        continue;
      }
      if (token === '--prompt') {
        approvalPolicy = 'prompt';
        continue;
      }
      if (token === '--concurrent' || token === '--concurrent-prompt') {
        steerStrategy = 'concurrent_prompt';
        continue;
      }
      if (token === '--queue') {
        steerStrategy = 'queue';
        continue;
      }
      if (token === '--stdin-pipe') {
        stdinPipe = true;
        continue;
      }
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
        const eqIdx = token.indexOf('=');
        const key = token.slice(0, eqIdx);
        const val = token.slice(eqIdx + 1);
        if (val) env[key] = val;
        continue;
      }
      cmdArgs.push(token);
    }

    try {
      const preset = presets.find((p) => p.id === id || p.preset === id);
      const registered = upsertRegisteredAcpAgent({
        id,
        name: preset?.name || id,
        command: command!,
        args: cmdArgs,
        approvalPolicy: approvalPolicy ?? preset?.approvalPolicy ?? 'prompt',
        steerStrategy: steerStrategy ?? preset?.steerStrategy ?? 'queue',
        stdinPipe: stdinPipe ?? preset?.stdinPipe,
        hostProfile: preset?.hostProfile,
        authenticateMethodId: preset?.authenticateMethodId,
        ...(Object.keys(env).length > 0 ? { env } : {}),
      }, { home: options.home, preserveMaskedEnv: true });
      const probe = await probeAcpAgent(registered);
      const saved = updateRegisteredAcpAgentProbe(registered.id, probe, {
        home: options.home,
        updateNameFromAgentInfo: true,
      }) || registered;
      return {
        response: buildCommandFields(
          '已注册并探测 ACP 框架',
          [
            ['ID', saved.id],
            ['命令', [saved.command, ...(saved.args || [])].join(' ')],
            ['审批/Steer', `${saved.approvalPolicy} / ${saved.steerStrategy}`],
            ['环境变量', formatMaskedEnvInline(saved)],
            ['探测结果', formatAcpProbeSummary(saved.id, probe).join('\n')],
          ],
          [
            '配置已集中保存到 `~/.codelark/acp-agents.json`。',
            `发送 \`/runtime ${saved.id}\` 即可切换到该 ACP 框架。`,
          ],
          options.markdown,
        ),
        richCard: buildAcpListCard(listRegisteredAcpAgents({ home: options.home }), activeAgentId),
      };
    } catch (error) {
      return { response: `注册 ACP 框架失败：${error instanceof Error ? error.message : String(error)}` };
    }
  }

  if (subcommand === 'probe') {
    const id = (rest[0] || activeAgentId || '').toLowerCase();
    if (!id) return { response: '用法：`/acp probe <id>`' };
    const agent = getRegisteredAcpAgent(id, { home: options.home });
    if (!agent) return { response: `未找到已注册的 ACP 框架 "${id}"。` };
    const probe = await probeAcpAgent(agent);
    updateRegisteredAcpAgentProbe(id, probe, { home: options.home, updateNameFromAgentInfo: true });
    return {
      response: buildCommandFields(
        `ACP 探测结果：${agent.name || agent.id}`,
        [
          ['ID', agent.id],
          ['命令', [agent.command, ...(agent.args || [])].join(' ')],
          ['结果', formatAcpProbeSummary(agent.id, probe).join('\n')],
          ...(probe.authMethods?.length
            ? [['认证方式', probe.authMethods.map((m) => m.name || m.id).join(' / ')] as [string, string]]
            : []),
        ],
        [
          probe.capabilities?.sessionList
            ? '支持原生 `session/list`。'
            : '未声明 `session/list`；`/t` 会回落显示 Bridge 持久化会话，`/his` 回落 Bridge 历史。',
        ],
        options.markdown,
      ),
      richCard: buildAcpListCard(listRegisteredAcpAgents({ home: options.home }), activeAgentId),
    };
  }

  if (subcommand === 'rm' || subcommand === 'remove' || subcommand === 'delete') {
    const id = (rest[0] || '').toLowerCase();
    if (!id) return { response: '用法：`/acp rm <id>`' };
    const removed = removeRegisteredAcpAgent(id, { home: options.home });
    if (!removed) return { response: `未找到已注册的 ACP 框架 "${id}"。` };
    return {
      response: buildCommandFields(
        '已移除 ACP 框架',
        [['ID', id]],
        ['已从 `~/.codelark/acp-agents.json` 删除；现有 Bridge 会话记录不会丢失。'],
        options.markdown,
      ),
      richCard: buildAcpListCard(listRegisteredAcpAgents({ home: options.home }), activeAgentId),
    };
  }

  if (subcommand === 'use') {
    const id = (rest[0] || '').toLowerCase();
    if (!id) return { response: '用法：`/acp use <id>`' };
    let richCard: OutboundRichCard | undefined;
    const response = switchChatToAcpAgent({
      agentId: id,
      msg: options.msg,
      currentBinding: options.currentBinding,
      store: options.store,
      deps: options.deps,
      markdown: options.markdown,
      richCard: (card) => { richCard = card; },
      home: options.home,
    });
    return { response, richCard };
  }

  return {
    response: [
      '用法（配置集中在卡片与 `/acp add` 中）：',
      '- `/acp` 打开 ACP 框架中心（查看列表、切换、编辑、重测、新增）',
      '- `/acp add` 打开集中配置表单（支持内置预设如 `/acp add opencode`）',
      '- `/acp add <id> <cmd> [args...] [KEY=VAL...]` 一行注册并自动探测',
      '- `/acp edit <id>` 编辑已有 ACP 配置（含环境变量与审批/Steer 策略）',
      '- `/acp use <id>` 或 `/runtime <id>` 切换当前聊天',
      '- `/acp rm <id>` 移除注册',
    ].join('\n'),
  };
}
