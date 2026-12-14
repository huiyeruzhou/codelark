import { z } from 'zod';
import {
  acpApprovalPolicySchema,
  acpSteerStrategySchema,
  getRegisteredAcpAgent,
  listBuiltinAcpPresets,
  listRegisteredAcpAgents,
  redactAcpAgent,
  removeRegisteredAcpAgent,
  updateRegisteredAcpAgentProbe,
  upsertRegisteredAcpAgent,
  type AcpProbeSnapshot,
  type AcpRegisteredAgent,
} from '../../runtime/acp/registry.js';
import { formatAcpProbeSummary, probeAcpAgent } from '../../runtime/acp/probe.js';

const acpAgentPayloadSchema = z.object({
  id: z.string().trim().min(1),
  name: z.string().trim().min(1).max(80).optional(),
  description: z.string().trim().max(400).optional(),
  enabled: z.boolean().optional(),
  command: z.string().trim().min(1),
  args: z.array(z.string()).optional(),
  cwd: z.string().trim().optional(),
  env: z.record(z.string(), z.string()).optional(),
  stdinPipe: z.boolean().optional(),
  requestTimeoutMs: z.number().int().positive().max(600_000).optional(),
  approvalPolicy: acpApprovalPolicySchema.optional(),
  steerStrategy: acpSteerStrategySchema.optional(),
  authenticateMethodId: z.string().trim().optional(),
  hostProfile: z.string().trim().optional(),
  preset: z.string().trim().optional(),
  probeOnSave: z.boolean().optional(),
});

const acpProbePayloadSchema = z.object({
  id: z.string().trim().optional(),
  command: z.string().trim().optional(),
  args: z.array(z.string()).optional(),
  cwd: z.string().trim().optional(),
  env: z.record(z.string(), z.string()).optional(),
  stdinPipe: z.boolean().optional(),
  requestTimeoutMs: z.number().int().positive().max(600_000).optional(),
  authenticateMethodId: z.string().trim().optional(),
  saveProbe: z.boolean().optional(),
});

export type RedactedAcpAgent = ReturnType<typeof redactAcpAgent>;

export class UiAcpAgentsApplication {
  constructor(private readonly options: { home?: string } = {}) {}

  list(): {
    agents: RedactedAcpAgent[];
    presets: ReturnType<typeof listBuiltinAcpPresets>;
  } {
    const agents = listRegisteredAcpAgents({ home: this.options.home, includeDisabled: true });
    return {
      agents: agents.map(redactAcpAgent),
      presets: listBuiltinAcpPresets(),
    };
  }

  async upsert(
    payload: Record<string, unknown>,
    explicitId?: string,
  ): Promise<{ agent: RedactedAcpAgent; probe?: AcpProbeSnapshot; probeSummary?: string }> {
    const parsed = acpAgentPayloadSchema.parse({
      ...payload,
      ...(explicitId ? { id: explicitId } : {}),
    });
    const saved = upsertRegisteredAcpAgent(
      {
        id: parsed.id,
        name: parsed.name,
        description: parsed.description,
        enabled: parsed.enabled,
        command: parsed.command,
        args: parsed.args,
        cwd: parsed.cwd,
        env: parsed.env,
        stdinPipe: parsed.stdinPipe,
        requestTimeoutMs: parsed.requestTimeoutMs,
        approvalPolicy: parsed.approvalPolicy,
        steerStrategy: parsed.steerStrategy,
        authenticateMethodId: parsed.authenticateMethodId,
        hostProfile: parsed.hostProfile,
        preset: parsed.preset,
      },
      { home: this.options.home, preserveMaskedEnv: true },
    );

    if (parsed.probeOnSave === false) {
      return { agent: redactAcpAgent(saved) };
    }
    const probe = await probeAcpAgent(saved);
    const withProbe = updateRegisteredAcpAgentProbe(saved.id, probe, {
      home: this.options.home,
      updateNameFromAgentInfo: true,
    }) || saved;
    return {
      agent: redactAcpAgent(withProbe),
      probe,
      probeSummary: formatAcpProbeSummary(withProbe.id, probe).join('\n'),
    };
  }

  remove(id: string): boolean {
    return removeRegisteredAcpAgent(id, { home: this.options.home });
  }

  async probe(payload: Record<string, unknown>): Promise<{
    probe: AcpProbeSnapshot;
    summary: string;
    agent?: RedactedAcpAgent;
  }> {
    const parsed = acpProbePayloadSchema.parse(payload);
    const existing = parsed.id ? getRegisteredAcpAgent(parsed.id, { home: this.options.home }) : undefined;
    const command = parsed.command || existing?.command;
    if (!command) {
      throw new Error('探测 ACP 框架需要提供 command 或已注册的框架 ID。');
    }

    const mergedEnv: Record<string, string> = {};
    if (existing?.env) Object.assign(mergedEnv, existing.env);
    if (parsed.env) {
      for (const [k, v] of Object.entries(parsed.env)) {
        if (!v || v === '***' || /^[^\s*]{1,4}\*\*\*[^\s*]{1,4}$/.test(v)) {
          if (existing?.env?.[k]) mergedEnv[k] = existing.env[k]!;
        } else {
          mergedEnv[k] = v;
        }
      }
    }

    const probeTarget: Pick<AcpRegisteredAgent, 'command' | 'args' | 'cwd' | 'env' | 'stdinPipe' | 'requestTimeoutMs' | 'authenticateMethodId'> = {
      command,
      args: parsed.args ?? existing?.args ?? [],
      cwd: parsed.cwd ?? existing?.cwd,
      env: mergedEnv,
      stdinPipe: parsed.stdinPipe ?? existing?.stdinPipe,
      requestTimeoutMs: parsed.requestTimeoutMs ?? existing?.requestTimeoutMs,
      authenticateMethodId: parsed.authenticateMethodId ?? existing?.authenticateMethodId,
    };

    const probe = await probeAcpAgent(probeTarget);
    let updatedAgent: RedactedAcpAgent | undefined;
    if (existing && parsed.saveProbe !== false) {
      const updated = updateRegisteredAcpAgentProbe(existing.id, probe, {
        home: this.options.home,
        updateNameFromAgentInfo: true,
      });
      if (updated) updatedAgent = redactAcpAgent(updated);
    }
    return {
      probe,
      summary: formatAcpProbeSummary(parsed.id || command, probe).join('\n'),
      ...(updatedAgent ? { agent: updatedAgent } : {}),
    };
  }
}
