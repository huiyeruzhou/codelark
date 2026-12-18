// CodeLark starts independent Cursor CLI/ACP sessions and login flows, even when
// its own daemon was launched from inside a Cursor Agent worker shell. Worker
// environments set AGENT_CLI_CREDENTIAL_STORE=memory (causing `agent login` to
// discard newly authorized tokens on exit, triggering infinite re-login loops)
// and pin CURSOR_DATA_DIR / session metadata to the parent worker's sandbox.
export const CURSOR_PARENT_SESSION_ENV = [
  'CURSOR_AGENT',
  'CURSOR_AGENT_WORKER_EXTENSION',
  'CURSOR_AGENT_WORKER_ID',
  'CURSOR_INVOKED_AS',
  'CURSOR_CONVERSATION_ID',
  'CURSOR_REQUEST_ID',
  'CURSOR_AGENT_STORE_FILES_DIR',
  'CURSOR_AGENT_STORE_SHARED_PATHS',
  'CURSOR_WORKER_IDLE_RELEASE_TIMEOUT',
  'CURSOR_WORKER_RUN_SCRATCH_DIR',
  'CURSOR_RIPGREP_PATH',
  'AGENT_CLI_WORKER_SIGNAL_HANDLED',
  'AGENT_TRANSCRIPTS',
  '__CURSOR_SANDBOX_ENV_RESTORE',
] as const;

function isCursorWorkerDataDir(value: string | undefined): boolean {
  if (!value) return false;
  return /anysphere\.cursor-agent-worker[\\/]+worker-data/i.test(value);
}

export function clearCursorParentSessionEnv<T extends NodeJS.ProcessEnv>(
  env: T,
  explicitEnv?: Record<string, string | undefined>,
): T {
  const fromCursorWorker = Boolean(
    env.CURSOR_AGENT_WORKER_EXTENSION
    || env.CURSOR_AGENT_WORKER_ID
    || isCursorWorkerDataDir(env.CURSOR_DATA_DIR),
  );
  for (const key of CURSOR_PARENT_SESSION_ENV) {
    if (!explicitEnv || !(key in explicitEnv)) delete env[key];
  }
  if (
    (!explicitEnv || !('AGENT_CLI_CREDENTIAL_STORE' in explicitEnv))
    && (env.AGENT_CLI_CREDENTIAL_STORE === 'memory' || fromCursorWorker)
  ) {
    delete env.AGENT_CLI_CREDENTIAL_STORE;
  }
  if (
    (!explicitEnv || !('CURSOR_DATA_DIR' in explicitEnv))
    && (fromCursorWorker || isCursorWorkerDataDir(env.CURSOR_DATA_DIR))
  ) {
    delete env.CURSOR_DATA_DIR;
  }
  return env;
}
