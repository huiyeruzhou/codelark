import { parentPort } from 'node:worker_threads';
import type { MarkdownMathTable } from './math.js';
import { renderMathPng } from './math-renderer.js';
import { renderMathTablePng } from './math-table-renderer.js';

export type MathWorkerPayload =
  | { kind: 'formula'; tex: string; display: boolean }
  | { kind: 'table'; table: MarkdownMathTable };

export type MathWorkerRequest = MathWorkerPayload & { id: number };

export type MathWorkerResponse =
  | { id: number; png: Uint8Array }
  | { id: number; error: string };

if (parentPort) {
  const port = parentPort;
  port.on('message', (request: MathWorkerRequest) => {
    try {
      const png = request.kind === 'table'
        ? renderMathTablePng(request.table)
        : renderMathPng(request.tex, request.display);
      const copy = new Uint8Array(png.buffer, png.byteOffset, png.byteLength).slice();
      port.postMessage({ id: request.id, png: copy } satisfies MathWorkerResponse, [copy.buffer]);
    } catch (error) {
      port.postMessage({
        id: request.id,
        error: error instanceof Error ? error.message : String(error),
      } satisfies MathWorkerResponse);
    }
  });
}
