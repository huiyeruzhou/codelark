import fs from 'node:fs';
import path from 'node:path';

export interface BrokenDoubaoProcess {
  pid: number;
  role: 'service' | 'crashpad-handler';
  deletedSocketDirs: string[];
}

export interface DoubaoServiceRecoveryDeps {
  platform?: NodeJS.Platform;
  procRoot?: string;
  getuid?: () => number;
  statUid?: (procDir: string) => number;
  readlinkSync?: (fdPath: string) => string;
  existsSync?: (targetPath: string) => boolean;
  kill?: (pid: number, signal: NodeJS.Signals | number) => void;
  sleep?: (ms: number) => Promise<void>;
}

const DELETED_DOUBAO_SOCKET_DIR = /^(\/tmp\/(?:c[0-9a-f]{3}|dcli)-([0-9]+))\s*\(deleted\)$/;

export function findBrokenDoubaoSharedProcesses(
  deps: DoubaoServiceRecoveryDeps = {},
): BrokenDoubaoProcess[] {
  const platform = deps.platform ?? process.platform;
  if (platform !== 'linux') return [];

  const procRoot = deps.procRoot ?? '/proc';
  const uid = deps.getuid ? deps.getuid() : (typeof process.getuid === 'function' ? process.getuid() : -1);
  if (uid < 0) return [];
  const statUid = deps.statUid ?? ((procDir: string) => fs.statSync(procDir).uid);
  const readlinkSync = deps.readlinkSync ?? ((fdPath: string) => fs.readlinkSync(fdPath));
  const existsSync = deps.existsSync ?? fs.existsSync;

  let entries: string[];
  try {
    entries = fs.readdirSync(procRoot);
  } catch {
    return [];
  }

  const results: BrokenDoubaoProcess[] = [];
  for (const entry of entries) {
    if (!/^[0-9]+$/.test(entry)) continue;
    const pid = Number(entry);
    if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) continue;

    const procDir = path.join(procRoot, entry);
    try {
      if (statUid(procDir) !== uid) continue;
    } catch {
      continue;
    }

    let args: string[];
    try {
      const rawCmdline = fs.readFileSync(path.join(procDir, 'cmdline'), 'utf8');
      args = rawCmdline.split('\0').filter(Boolean);
    } catch {
      continue;
    }
    if (args.length === 0) continue;

    const exeBase = path.basename(args[0]!);
    if (exeBase !== 'doubao') continue;

    const role: BrokenDoubaoProcess['role'] | undefined = args.includes('--type=service')
      ? 'service'
      : args.includes('--type=crashpad-handler')
        ? 'crashpad-handler'
        : undefined;
    if (!role) continue;

    let fdNames: string[];
    try {
      fdNames = fs.readdirSync(path.join(procDir, 'fd'));
    } catch {
      continue;
    }

    const deletedDirs = new Set<string>();
    for (const fdName of fdNames) {
      let target: string;
      try {
        target = readlinkSync(path.join(procDir, 'fd', fdName));
      } catch {
        continue;
      }
      const match = DELETED_DOUBAO_SOCKET_DIR.exec(target);
      if (!match) continue;
      const socketDir = match[1]!;
      const dirUid = Number(match[2]);
      if (dirUid !== uid) continue;
      if (!existsSync(socketDir)) {
        deletedDirs.add(socketDir);
      }
    }

    if (deletedDirs.size > 0) {
      results.push({
        pid,
        role,
        deletedSocketDirs: [...deletedDirs].sort(),
      });
    }
  }

  return results;
}

function isProcessAlive(pid: number, kill: (pid: number, signal: NodeJS.Signals | number) => void): boolean {
  try {
    kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}

/**
 * Reclaim orphaned `doubao --type=service` / `doubao --type=crashpad-handler` processes
 * whose `/tmp/<prefix>-<uid>` socket directory was externally deleted while they still
 * hold exclusive locks under `~/.local/share/doubao_cli/`, preventing new ACP launches.
 */
export async function reclaimBrokenDoubaoSharedProcesses(
  deps: DoubaoServiceRecoveryDeps = {},
): Promise<BrokenDoubaoProcess[]> {
  const broken = findBrokenDoubaoSharedProcesses(deps);
  if (broken.length === 0) return [];

  const kill = deps.kill ?? ((pid, signal) => process.kill(pid, signal));
  const sleep = deps.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  for (const proc of broken) {
    try {
      kill(proc.pid, 'SIGTERM');
    } catch {
      // Ignore already exited processes.
    }
  }

  const termDeadline = Date.now() + 2_000;
  let remaining = broken.filter((proc) => isProcessAlive(proc.pid, kill));
  while (remaining.length > 0 && Date.now() < termDeadline) {
    await sleep(50);
    remaining = remaining.filter((proc) => isProcessAlive(proc.pid, kill));
  }

  if (remaining.length > 0) {
    for (const proc of remaining) {
      try {
        kill(proc.pid, 'SIGKILL');
      } catch {
        // Ignore already exited processes.
      }
    }
    const killDeadline = Date.now() + 1_000;
    while (remaining.some((proc) => isProcessAlive(proc.pid, kill)) && Date.now() < killDeadline) {
      await sleep(50);
    }
  }

  return broken;
}
