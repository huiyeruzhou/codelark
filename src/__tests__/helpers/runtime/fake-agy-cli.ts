import fs from 'node:fs';
import path from 'node:path';

// The provider invokes `<executable> acp <flags>` in the isolated workspace.
// With Node as the executable, `acp` is the entry script and all flags reach it
// unchanged, without relying on Windows to execute a script via its shebang.
export function installFakeAgyCli(workspace: string, script: string): string {
  fs.writeFileSync(path.join(workspace, 'acp'), script, { flag: 'wx' });
  return process.execPath;
}
