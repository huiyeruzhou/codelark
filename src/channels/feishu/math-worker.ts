import { parentPort } from 'node:worker_threads';
import type { MarkdownMathTable } from './math.js';
import { renderMathPng } from './math-renderer.js';
import { renderMathTablePng } from './math-table-renderer.js';

export type MathWorkerPayload =
  | { kind: 'formula'; tex: string; display: boolean }
  | { kind: 'table'; table: MarkdownMathTable };

export type MathWorkerRequest = MathWorkerPayload & { id: number; queuedAt: number };

export type MathWorkerResponse =
  | { id: number; png: Uint8Array; kind: MathWorkerPayload['kind']; queueMs: number; renderMs: number }
  | { id: number; error: string };

if (parentPort) {
  const port = parentPort;
  port.on('message', (request: MathWorkerRequest) => {
    const startedAt = Date.now();
    try {
      const png = request.kind === 'table'
        ? renderMathTablePng(request.table)
        : renderMathPng(request.tex, request.display);
      const copy = new Uint8Array(png.buffer, png.byteOffset, png.byteLength).slice();
      port.postMessage({ id: request.id, png: copy, kind: request.kind,
        queueMs: Math.max(0, startedAt - request.queuedAt), renderMs: Date.now() - startedAt,
      } satisfies MathWorkerResponse, [copy.buffer]);
    } catch (error) {
      port.postMessage({
        id: request.id,
        error: error instanceof Error ? error.message : String(error),
      } satisfies MathWorkerResponse);
    }
  });
}
