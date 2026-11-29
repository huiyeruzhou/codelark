import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { maskMarkdownCode } from '../../shared/markdown/code-mask.js';
import { buildFencedCodeBlock } from '../../shared/markdown/fence.js';
import { inlineMathMarkdown } from './math-inline.js';
import { splitMathMarkdown } from './math-emphasis.js';
import type { MathWorkerPayload, MathWorkerRequest, MathWorkerResponse } from './math-worker.js';
import MarkdownIt from 'markdown-it';

export interface MarkdownFormula { start: number; end: number; tex: string; display: boolean }

export interface MarkdownMathTable {
  start: number; end: number; source: string; rows: string[][]; align: string[];
}
const tableMarkdown = new MarkdownIt({ html: false, linkify: false });

// GFM splits table cells before parsing backticks. Treat pipes in closed code
// spans as literal text, including multi-backtick spans and already escaped pipes.
function escapeTableCodePipes(source: string): string {
  return source.replace(/\\[\s\S]|(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/gu, (span, ticks: string | undefined) =>
    ticks ? span.replace(/(?<!\\)\|/gu, '\\|') : span);
}

/** Parse block boundaries before replacing math: images cannot live in Markdown cells. */
export function findMarkdownMathTables(source: string): MarkdownMathTable[] {
  const formulas = findMarkdownFormulas(source);
  if (!formulas.length || !source.includes('|')) return [];
  let prefix = 'CLKMATH';
  while (source.includes(prefix)) prefix += 'X';
  let masked = source;
  for (let i = formulas.length - 1; i >= 0; i--) {
    const f = formulas[i]!;
    // GFM splits pipes before inline parsing, including pipes inside TeX.
    masked = masked.slice(0, f.start) + prefix + i + 'END' + '\n'.repeat((source.slice(f.start, f.end).match(/\n/g) || []).length) + masked.slice(f.end);
  }
  const restore = (text: string) => text.replace(new RegExp(`${prefix}(\\d+)END`, 'g'), (_m, n) => {
    const f = formulas[Number(n)]!; return source.slice(f.start, f.end);
  });
  const lines = source.split('\n');
  const offsets = [0];
  for (const line of lines) offsets.push(offsets.at(-1)! + line.length + 1);
  const tokens = tableMarkdown.parse(escapeTableCodePipes(masked), {});
  const tables: MarkdownMathTable[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.type !== 'table_open' || !token.map) continue;
    const start = offsets[token.map[0]]!, end = Math.min(source.length, offsets[token.map[1]]!);
    const rows: string[][] = [], align: string[] = [];
    let row: string[] = [];
    for (i++; i < tokens.length && tokens[i]!.type !== 'table_close'; i++) {
      const t = tokens[i]!;
      if (t.type === 'tr_open') row = [];
      if (t.type === 'inline') row.push(restore(t.content));
      if (t.type === 'th_open') align.push(t.attrGet('style')?.replace('text-align:', '') || 'left');
      if (t.type === 'tr_close') rows.push(row);
    }
    if (formulas.some(f => f.start >= start && f.end <= end)) tables.push({ start, end, source: source.slice(start, end), rows, align });
  }
  return tables;
}

/** Keep a single table when images fail; never insert a fenced block into a cell. */
export function tableMathFallback(source: string): string {
  let result = source;
  for (const f of findMarkdownFormulas(source).reverse()) {
    const inline = inlineMathMarkdown(f.tex);
    const literal = f.tex.replace(/\s+/gu, ' ').replace(/[&\\`*_{}[\]()#+.!|<>:-]/gu, c => `&#${c.charCodeAt(0)};`);
    result = result.slice(0, f.start) + (inline ?? literal).replace(/\|/gu, '&#124;') + result.slice(f.end);
  }
  return escapeTableCodePipes(result);
}

export function formulaInlineMarkdown(formula: MarkdownFormula): string | null {
  return formula.display ? null : inlineMathMarkdown(formula.tex);
}

export function mathTableNeedsImage(table: MarkdownMathTable): boolean {
  return findMarkdownFormulas(table.source).some(formula => formulaInlineMarkdown(formula) === null);
}

/** Only paired delimiters outside code. Dollar math cannot start/end with whitespace. */
export function findMarkdownFormulas(text: string): MarkdownFormula[] {
  if (!/[\$\\]/u.test(text)) return [];
  const masked = maskMarkdownCode(text).replace(/https?:\/\/[^\s<>]+|!?\[[^\]\n]*\]\([^\n]*?\)/gu, match => ' '.repeat(match.length));
  const result: MarkdownFormula[] = [];
  const escaped = (i: number) => {
    let slashes = 0;
    while (i > 0 && masked[--i] === '\\') slashes++;
    return slashes % 2 === 1;
  };
  for (let i = 0; i < masked.length; i++) {
    const open = masked.startsWith('\\[', i) ? '\\[' : masked.startsWith('\\(', i) ? '\\('
      : masked.startsWith('$$', i) ? '$$' : masked[i] === '$' ? '$' : '';
    if (!open || escaped(i)) continue;
    const close = open === '\\[' ? '\\]' : open === '\\(' ? '\\)' : open;
    const start = i + open.length;
    if (open === '$' && (/\s/u.test(masked[start] || ' ') || /\d/u.test(masked[i - 1] || ''))) continue;
    let end = masked.indexOf(close, start);
    while (end >= 0 && escaped(end)) end = masked.indexOf(close, end + close.length);
    if (end < 0) {
      if (open.length > 1) break; // An unfinished streaming formula stays literal until it closes.
      continue;
    }
    const tex = text.slice(start, end).trim();
    if (!tex || (open === '$' && (/\s/u.test(masked[end - 1] || ' ') || /[\r\n]/u.test(tex)
      || /\d/u.test(masked[end + 1] || '') || /^\d[\d.,]*$/u.test(tex)))) continue;
    result.push({ start: i, end: end + close.length, tex, display: open === '$$' || open === '\\[' });
    i = end + close.length - 1;
  }
  return result;
}

type FormulaImage = { key: string; width: number; height: number };
type ImageCacheEntry = { promise: Promise<FormulaImage | null>; expiresAt: number };

const MATH_WORKER_IDLE_MS = 30_000;
type PendingWorkerJob = { resolve: (png: Buffer) => void; reject: (error: Error) => void };
let mathWorker: Worker | null = null;
let mathWorkerIdleTimer: ReturnType<typeof setTimeout> | null = null;
let nextMathWorkerRequestId = 1;
const pendingMathWorkerJobs = new Map<number, PendingWorkerJob>();

function resolveMathWorkerPath(): string | null {
  const here = path.dirname(fileURLToPath(import.meta.url));
  for (const candidate of [path.resolve(here, 'math-worker.mjs'), path.resolve(here, 'math-worker.ts')]) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function clearMathWorkerIdleTimer(): void {
  if (!mathWorkerIdleTimer) return;
  clearTimeout(mathWorkerIdleTimer);
  mathWorkerIdleTimer = null;
}

function scheduleMathWorkerIdleShutdown(): void {
  clearMathWorkerIdleTimer();
  if (!mathWorker || pendingMathWorkerJobs.size > 0) return;
  mathWorker.unref();
  mathWorkerIdleTimer = setTimeout(() => {
    mathWorkerIdleTimer = null;
    if (!mathWorker || pendingMathWorkerJobs.size > 0) return;
    const worker = mathWorker;
    mathWorker = null;
    void worker.terminate();
  }, MATH_WORKER_IDLE_MS);
  mathWorkerIdleTimer.unref();
}

function failPendingMathWorkerJobs(error: Error): void {
  const jobs = [...pendingMathWorkerJobs.values()];
  pendingMathWorkerJobs.clear();
  for (const job of jobs) job.reject(error);
}

function getMathWorker(): Worker | null {
  if (mathWorker) return mathWorker;
  const workerPath = resolveMathWorkerPath();
  if (!workerPath) return null;
  const worker = workerPath.endsWith('.ts')
    ? new Worker(
      `import('tsx/esm/api').then(({ register }) => { register(); return import(${JSON.stringify(pathToFileURL(workerPath).href)}); });`,
      { eval: true },
    )
    : new Worker(workerPath);
  worker.on('message', (response: MathWorkerResponse) => {
    const job = pendingMathWorkerJobs.get(response.id);
    if (!job) return;
    pendingMathWorkerJobs.delete(response.id);
    if ('error' in response) job.reject(new Error(response.error));
    else {
      console.log('[feishu-math] Render completed:', { event: 'perf.math.render', kind: response.kind,
        queue_ms: response.queueMs, render_ms: response.renderMs, png_bytes: response.png.byteLength });
      job.resolve(Buffer.from(response.png));
    }
    scheduleMathWorkerIdleShutdown();
  });
  worker.on('error', (error) => {
    if (mathWorker === worker) mathWorker = null;
    clearMathWorkerIdleTimer();
    failPendingMathWorkerJobs(error instanceof Error ? error : new Error(String(error)));
  });
  worker.on('exit', (code) => {
    if (mathWorker === worker) mathWorker = null;
    clearMathWorkerIdleTimer();
    if (pendingMathWorkerJobs.size > 0) {
      failPendingMathWorkerJobs(new Error(`Math worker exited unexpectedly (code=${code})`));
    }
  });
  mathWorker = worker;
  return worker;
}

async function renderMathInWorker(request: MathWorkerPayload): Promise<Buffer> {
  const worker = getMathWorker();
  if (!worker) {
    return request.kind === 'table'
      ? (await import('./math-table-renderer.js')).renderMathTablePng(request.table)
      : (await import('./math-renderer.js')).renderMathPng(request.tex, request.display);
  }
  clearMathWorkerIdleTimer();
  worker.ref();
  const id = nextMathWorkerRequestId++;
  return new Promise<Buffer>((resolve, reject) => {
    pendingMathWorkerJobs.set(id, { resolve, reject });
    const message: MathWorkerRequest = { ...request, id, queuedAt: Date.now() };
    worker.postMessage(message);
  });
}

/** One cache per bot: uploaded image keys cannot be shared between applications. */
export class FeishuCardMath {
  private readonly images = new Map<string, ImageCacheEntry>();
  constructor(private readonly upload: (png: Buffer) => Promise<string>,
    private readonly render = (tex: string, display: boolean) => renderMathInWorker({ kind: 'formula', tex, display })) {}

  private image(tex: string, display: boolean, table?: MarkdownMathTable): Promise<FormulaImage | null> {
    const key = `${table ? 'table' : display ? 'block' : 'inline'}:${tex}`;
    const cached = this.images.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached.promise;
    const entry: ImageCacheEntry = { promise: Promise.resolve(null), expiresAt: Infinity };
    const render = table ? renderMathInWorker({ kind: 'table', table }) : this.render(tex, display);
    entry.promise = render.then(async png => {
      const naturalWidth = png.readUInt32BE(16) / 2;
      const naturalHeight = png.readUInt32BE(20) / 2;
      const scale = Math.min(1, (table ? 560 : 320) / naturalWidth);
      return { key: await this.upload(png), width: Math.round(naturalWidth * scale), height: Math.round(naturalHeight * scale) };
    }).catch(() => {
      entry.expiresAt = Date.now() + 60_000;
      return null; // A failed formula must not prevent the answer/card from being delivered.
    });
    this.images.set(key, entry);
    if (this.images.size > 256) this.images.delete(this.images.keys().next().value!);
    return entry.promise;
  }

  async element(node: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (node.tag !== 'markdown' || typeof node.content !== 'string') return node;
    let source = node.content;
    // Simple math already has a lossless Markdown/Unicode representation.
    // Only formulas that require an image justify rasterizing a whole table.
    const mathTables = findMarkdownMathTables(source);
    const tables = mathTables.filter(mathTableNeedsImage);
    if (tables.length) {
      const elements: Record<string, unknown>[] = [];
      let offset = 0;
      const append = async (content: string) => {
        if (!content.trim()) return;
        const child = await this.element({ tag: 'markdown', content, text_size: node.text_size || 'normal' });
        if (child.tag === 'column_set') elements.push(...(child.columns as Array<{ elements: Record<string, unknown>[] }>)[0]!.elements);
        else elements.push(child);
      };
      for (const table of tables) {
        await append(source.slice(offset, table.start));
        const image = await this.image(table.source, true, table);
        if (image) elements.push({ tag: 'img', img_key: image.key, scale_type: 'crop_center',
          size: `${image.width}px ${image.height}px`, preview: true,
          alt: { tag: 'plain_text', content: `表格（${table.rows.length - 1} 行）：${table.rows[0]!.join(' / ').slice(0, 180)}` } });
        else elements.push({ tag: 'markdown', content: tableMathFallback(table.source), text_size: node.text_size || 'normal' });
        offset = table.end;
      }
      await append(source.slice(offset));
      return { tag: 'column_set', flex_mode: 'none', ...(node.element_id ? { element_id: node.element_id } : {}),
        columns: [{ tag: 'column', width: 'weighted', weight: 1, vertical_spacing: '4px', elements }] };
    }
    // Native tables still need escaped code-span pipes and inline math conversion.
    for (const table of mathTables.toReversed()) {
      source = source.slice(0, table.start) + tableMathFallback(table.source) + source.slice(table.end);
    }
    const found = findMarkdownFormulas(source);
    if (!found.length) return source === node.content ? node : { ...node, content: source };
    let text = '', offset = 0;
    const formulas: MarkdownFormula[] = [];
    for (const formula of found) {
      text += source.slice(offset, formula.start);
      const inline = formulaInlineMarkdown(formula);
      if (inline !== null) text += inline;
      else {
        const start = text.length;
        text += source.slice(formula.start, formula.end);
        formulas.push({ ...formula, start, end: text.length });
      }
      offset = formula.end;
    }
    text += source.slice(offset);
    if (!formulas.length) return { ...node, content: text };
    const slices = splitMathMarkdown(text, formulas);
    const elements: Record<string, unknown>[] = [];
    const appendText = (content: string) => {
      if (content.trim()) elements.push({ tag: 'markdown', content: content.trim(), text_size: node.text_size || 'normal' });
    };
    for (const [index, formula] of formulas.entries()) {
      appendText(slices[index]);
      const image = await this.image(formula.tex, formula.display);
      if (image) elements.push({ tag: 'img', img_key: image.key,
        alt: { tag: 'plain_text', content: formula.tex },
        scale_type: 'crop_center', size: `${image.width}px ${image.height}px`, preview: true });
      else appendText(buildFencedCodeBlock(formula.tex, 'latex'));
    }
    appendText(slices.at(-1)!);
    return { tag: 'column_set', flex_mode: 'none', ...(node.element_id ? { element_id: node.element_id } : {}),
      columns: [{ tag: 'column', width: 'weighted', weight: 1, vertical_spacing: '4px', elements }] };
  }

  /** Adapt card/element JSON only at delivery. Canonical conversation text stays unchanged. */
  async json(serialized: string): Promise<string> {
    if (!/[\$\\]/u.test(serialized)) return serialized;
    const value: unknown = JSON.parse(serialized);
    let changed = false;
    const visit = async (node: unknown): Promise<unknown> => {
      if (Array.isArray(node)) return Promise.all(node.map(visit));
      if (!node || typeof node !== 'object') return node;
      const record = node as Record<string, unknown>;
      if (record.tag === 'markdown' && typeof record.content === 'string') {
        const rendered = await this.element(record);
        if (rendered !== record) { changed = true; return rendered; }
      }
      // Do not reinterpret form values, callback payloads or URLs as Markdown.
      for (const key of ['body', 'elements', 'columns']) if (key in record) record[key] = await visit(record[key]);
      return record;
    };
    const rendered = await visit(value);
    return changed ? JSON.stringify(rendered) : serialized;
  }
}

/** The transport may replace a Markdown element with a formula container. */
export function renderedElementHasFormula(node: unknown, elementId: string): boolean {
  if (Array.isArray(node)) return node.some(child => renderedElementHasFormula(child, elementId));
  if (!node || typeof node !== 'object') return false;
  const record = node as Record<string, unknown>;
  if (record.element_id === elementId && typeof record.content === 'string') return findMarkdownFormulas(record.content).length > 0;
  return Object.values(record).some(child => renderedElementHasFormula(child, elementId));
}
