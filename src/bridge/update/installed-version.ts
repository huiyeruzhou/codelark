import fs from 'node:fs';
import path from 'node:path';

export interface CodelarkRelease {
  version: string;
  highlights?: string[];
}

// Both the registry manifest and the installed package carry the same metadata.
export function readCodelarkRelease(manifest: unknown): CodelarkRelease | null {
  if (!manifest || typeof manifest !== 'object') return null;
  const { version, codelarkHighlights } = manifest as Record<string, unknown>;
  if (typeof version !== 'string' || !version.trim()) return null;
  const highlights: string[] = [];
  if (Array.isArray(codelarkHighlights)) {
    for (const item of codelarkHighlights) {
      if (typeof item !== 'string') continue;
      const line = item.replace(/\s+/gu, ' ').trim();
      if (!line) continue;
      const chars = Array.from(line);
      highlights.push(chars.length > 60 ? `${chars.slice(0, 59).join('')}…` : line);
      if (highlights.length === 3) break;
    }
  }
  return { version: version.trim(), ...(highlights.length ? { highlights } : {}) };
}

interface InstalledVersionOptions {
  entrypoint?: string;
  cwd?: string;
}

export function resolveInstalledCodelarkRelease(options: InstalledVersionOptions = {}): CodelarkRelease | null {
  const entrypoint = options.entrypoint || process.argv[1] || '';
  const candidates = [
    entrypoint ? path.resolve(path.dirname(entrypoint), '..', 'package.json') : '',
    path.resolve(options.cwd || process.cwd(), 'package.json'),
  ].filter(Boolean);

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(fs.readFileSync(candidate, 'utf-8'));
      if (parsed?.name !== 'codelark') continue;
      const release = readCodelarkRelease(parsed);
      if (release) return release;
    } catch {
      // Try the next package location.
    }
  }
  return null;
}

export function resolveInstalledCodelarkVersion(options: InstalledVersionOptions = {}): string | null {
  return resolveInstalledCodelarkRelease(options)?.version ?? null;
}
