import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AcpClient, AcpRpcError, type AcpMessage } from '../acp/client.js';
import { cursorCliModel } from './acp-commands.js';
import { withCursorCompaction } from './compact-client.js';
import { withCursorGoalContinuation } from './goal-continuation.js';
import { cursorAcpSteeringOptions } from './acp-steering-patch.js';
import { clearCursorParentSessionEnv } from './environment.js';

export type CursorAcpMessage = AcpMessage;

export interface CursorAcpClientOptions {
  executable?: string;
  args?: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  requestTimeoutMs?: number;
}

export class CursorAcpRpcError extends AcpRpcError {
  constructor(code: number, message: string, data?: unknown) {
    super(code, message, data, 'Cursor ACP');
  }
}

export function resolveCursorAcpExecutable(): string {
  const configured = process.env.CURSOR_AGENT_EXECUTABLE || process.env.CODELARK_CURSOR_EXECUTABLE;
  if (configured?.trim()) return configured.trim();
  const local = path.join(os.homedir(), '.local', 'bin', 'agent');
  return fs.existsSync(local) ? local : 'agent';
}

/** Owns only its ACP process and the temporary CLI compactor it starts. */
export class CursorAcpClient extends AcpClient {
  static override async start(options: CursorAcpClientOptions): Promise<CursorAcpClient> {
    const baseEnv = clearCursorParentSessionEnv({ ...(options.env || process.env) }, options.env);
    // Prevent cursor-agent `authenticate` from silently launching a browser and blocking until RPC timeout when logged out.
    const env: NodeJS.ProcessEnv = { ...baseEnv, NO_OPEN_BROWSER: baseEnv.NO_OPEN_BROWSER ?? '1' };
    const start = () => AcpClient.start(cursorAcpSteeringOptions({
      executable: options.executable || resolveCursorAcpExecutable(),
      args: options.args || ['acp'],
      cwd: options.cwd,
      env,
      requestTimeoutMs: options.requestTimeoutMs,
      label: 'Cursor ACP',
    }), (code, message, data) => new CursorAcpRpcError(code, message, data));
    const client = withCursorCompaction(await start(), start, { executable: options.executable || resolveCursorAcpExecutable(), cwd: options.cwd, env, model: cursorCliModel(options.args) });
    return withCursorGoalContinuation(client, env) as CursorAcpClient;
  }
}
