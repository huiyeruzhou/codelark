import type { ToolCallDetail } from '../../domain/progress.js';

function asRecord(value: unknown): Record<string, any> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, any>)
    : {};
}

export function mapAcpToolName(update: Record<string, any>, fallbackName = 'ACP Tool'): string {
  const kind = typeof update.kind === 'string' ? update.kind.toLowerCase() : '';
  const byKind: Record<string, string> = {
    execute: 'Shell',
    read: 'Read',
    edit: 'apply_patch',
    delete: 'apply_patch',
    search: 'Search',
    fetch: 'WebFetch',
    think: 'Thinking',
    switch_mode: 'SwitchMode',
  };
  if (kind && byKind[kind]) return byKind[kind]!;
  if (typeof update.title === 'string' && update.title.trim()) return update.title.trim();
  return fallbackName;
}

function splitLines(text: string): string[] {
  if (!text) return [];
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

export function buildAcpPatchDiffLines(beforeText: string, afterText: string): string[] {
  if (beforeText === afterText) return [];
  const before = splitLines(beforeText);
  const after = splitLines(afterText);
  let prefix = 0;
  let suffix = 0;
  while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) {
    prefix += 1;
  }
  while (
    suffix < before.length - prefix
    && suffix < after.length - prefix
    && before[before.length - suffix - 1] === after[after.length - suffix - 1]
  ) {
    suffix += 1;
  }
  if (prefix === before.length && prefix === after.length) prefix = Math.max(0, prefix - 1);
  const start = Math.max(0, prefix - 3);
  const tail = Math.min(3, suffix);
  const removed = before.slice(prefix, before.length - suffix).map((line) => `-${line}`);
  const added = after.slice(prefix, after.length - suffix).map((line) => `+${line}`);
  if (removed.length && !suffix && beforeText && !beforeText.endsWith('\n')) removed.push('\\ No newline at end of file');
  if (added.length && !suffix && afterText && !afterText.endsWith('\n')) added.push('\\ No newline at end of file');
  return [
    `@@ -${start + 1},${before.length - suffix + tail - start} +${start + 1},${after.length - suffix + tail - start} @@`,
    ...before.slice(start, prefix).map((line) => ` ${line}`),
    ...removed,
    ...added,
    ...before.slice(before.length - suffix, before.length - suffix + tail).map((line) => ` ${line}`),
  ];
}

export function buildAcpCompletedPatchInput(
  update: Record<string, any>,
  kind: string | undefined,
  cwd: string,
): { patch: string; workdir: string } | undefined {
  const diffs = (Array.isArray(update.content) ? update.content : [])
    .map(asRecord)
    .filter(
      (block) =>
        block.type === 'diff'
        && typeof block.path === 'string'
        && typeof block.newText === 'string'
        && (block.oldText === null || block.oldText === undefined || typeof block.oldText === 'string'),
    );
  if (!diffs.length) return undefined;
  const lines = ['*** Begin Patch'];
  for (const diff of diffs) {
    const action = kind === 'delete'
      ? 'Delete'
      : diff.oldText == null
        ? 'Add'
        : 'Update';
    lines.push(`*** ${action} File: ${diff.path}`);
    if (action === 'Update') {
      lines.push(...buildAcpPatchDiffLines(diff.oldText, diff.newText));
    } else if (!(action === 'Delete' && diff.oldText === diff.path)) {
      const sourceText = action === 'Delete' ? diff.oldText || '' : diff.newText;
      const prefix = action === 'Delete' ? '-' : '+';
      lines.push(...splitLines(sourceText).map((line) => `${prefix}${line}`));
    }
  }
  lines.push('*** End Patch');
  return { patch: lines.join('\n'), workdir: cwd };
}

export function buildAcpInitialToolInput(update: Record<string, any>, cwd: string): unknown {
  const input = asRecord(update.rawInput);
  if (['edit', 'delete'].includes(String(update.kind || '')) && typeof input.path === 'string') {
    return {
      ...input,
      patch: `*** Begin Patch\n*** ${update.kind === 'delete' ? 'Delete' : 'Update'} File: ${input.path}\n*** End Patch`,
      workdir: cwd,
    };
  }
  const locations = Array.isArray(update.locations) ? update.locations.map(asRecord) : [];
  if (update.rawInput !== undefined) {
    if (typeof update.rawInput === 'object' && update.rawInput !== null && !Array.isArray(update.rawInput)) {
      if (typeof update.title === 'string' && update.title.trim() && !input.description) {
        return { ...input, description: update.title.trim() };
      }
      return update.rawInput;
    }
    return update.rawInput;
  }
  if (locations.length > 0 && typeof locations[0]?.path === 'string') {
    return {
      path: locations[0].path,
      ...(typeof update.title === 'string' && update.title.trim() ? { description: update.title.trim() } : {}),
    };
  }
  if (typeof update.title === 'string' && update.title.trim()) {
    return { description: update.title.trim() };
  }
  return {};
}

export function extractAcpToolOutput(update: Record<string, any>, name: string): string {
  const content = Array.isArray(update.content)
    ? update.content
        .map((item: unknown) => {
          const block = asRecord(item);
          if (block.type === 'content') return asRecord(block.content).text || '';
          if (block.type === 'diff') return block.newText || '';
          if (block.type === 'terminal' && typeof block.terminalId === 'string') {
            return `[terminal:${block.terminalId}]`;
          }
          return '';
        })
        .filter(Boolean)
        .join('\n')
    : '';
  const raw = asRecord(update.rawOutput);
  if (name === 'Shell' && (typeof raw.stdout === 'string' || typeof raw.stderr === 'string' || Number.isInteger(raw.exitCode))) {
    const output = [raw.stdout, raw.stderr].filter((v): v is string => typeof v === 'string' && v.length > 0).join('\n') || content;
    return `${Number.isInteger(raw.exitCode) ? `Process exited with code ${raw.exitCode}\n` : ''}Output:\n${output}`;
  }
  if (content) return content;
  for (const key of ['output', 'content', 'markdown', 'text']) {
    if (typeof raw[key] === 'string') return raw[key];
  }
  if (typeof update.rawOutput === 'string') return update.rawOutput;
  return update.rawOutput === undefined ? '' : JSON.stringify(update.rawOutput, null, 2);
}

export function buildAcpToolDetail(
  update: Record<string, any>,
  name: string,
  cwd: string,
  output?: string,
): ToolCallDetail | null {
  const kind = typeof update.kind === 'string' ? update.kind.toLowerCase() : '';
  const rawInput = asRecord(update.rawInput);
  const rawOutput = asRecord(update.rawOutput);
  const locations = Array.isArray(update.locations) ? update.locations.map(asRecord) : [];
  const firstPath = typeof rawInput.path === 'string'
    ? rawInput.path
    : typeof rawInput.file_path === 'string'
      ? rawInput.file_path
      : typeof locations[0]?.path === 'string'
        ? locations[0].path
        : undefined;

  if (kind === 'execute' || name === 'Shell') {
    const command = typeof rawInput.command === 'string'
      ? rawInput.command
      : typeof rawInput.cmd === 'string'
        ? rawInput.cmd
        : typeof update.title === 'string'
          ? update.title
          : undefined;
    return {
      kind: 'exec_command',
      ...(command ? { command } : {}),
      workdir: typeof rawInput.cwd === 'string' ? rawInput.cwd : cwd,
      ...(Number.isInteger(rawOutput.exitCode) ? { exitCode: rawOutput.exitCode } : {}),
      ...(output ? { output } : {}),
    };
  }
  if (kind === 'read' || name === 'Read') {
    return {
      kind: 'file_read',
      ...(firstPath ? { path: firstPath } : {}),
      ...(typeof rawInput.offset === 'number' ? { lineOffset: rawInput.offset } : {}),
      ...(typeof rawInput.limit === 'number' ? { lineCount: rawInput.limit } : {}),
      ...(output ? { output } : {}),
    };
  }
  if (kind === 'search' || name === 'Search') {
    const query = typeof rawInput.query === 'string'
      ? rawInput.query
      : typeof rawInput.pattern === 'string'
        ? rawInput.pattern
        : typeof update.title === 'string'
          ? update.title
          : undefined;
    return {
      kind: 'file_search',
      ...(query ? { query } : {}),
      ...(firstPath ? { path: firstPath } : {}),
      ...(output ? { output } : {}),
    };
  }
  if (kind === 'fetch' || name === 'WebFetch') {
    const url = typeof rawInput.url === 'string' ? rawInput.url : undefined;
    return {
      kind: 'url_fetch',
      ...(url ? { url } : {}),
      ...(output ? { output } : {}),
    };
  }
  if (kind === 'edit' || kind === 'delete' || name === 'apply_patch') {
    const patch = buildAcpCompletedPatchInput(update, kind, cwd);
    if (patch) {
      return {
        kind: 'patch_apply',
        patchText: patch.patch,
        workdir: patch.workdir,
        ...(output ? { output } : {}),
      };
    }
    return {
      kind: 'file_change',
      operation: 'edit',
      ...(firstPath ? { path: firstPath } : {}),
      ...(output ? { output } : {}),
    };
  }
  return null;
}
