import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function resolveAgyExecutable(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.CODELARK_AGY_EXECUTABLE || env.AGY_EXECUTABLE;
  if (configured?.trim()) return configured.trim();
  const home = env.HOME?.trim() || os.homedir();
  const localBin = path.join(home, '.local', 'bin', process.platform === 'win32' ? 'agy.exe' : 'agy');
  if (fs.existsSync(localBin)) return localBin;
  return 'agy';
}
