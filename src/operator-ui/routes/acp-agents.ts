import type { IncomingMessage, ServerResponse } from 'node:http';
import { UiAcpAgentsApplication } from '../application/acp-agents.js';

function json(response: ServerResponse, statusCode: number, body: unknown): void {
  response.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(body));
}

async function readJsonBody<T>(request: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString('utf-8').trim();
  return raw ? JSON.parse(raw) as T : {} as T;
}

export async function handleUiAcpAgentsRoute(options: {
  request: IncomingMessage;
  response: ServerResponse;
  url: URL;
  home?: string;
}): Promise<boolean> {
  const { request, response, url } = options;
  const app = new UiAcpAgentsApplication({ home: options.home });

  if (request.method === 'GET' && url.pathname === '/api/acp-agents') {
    json(response, 200, { ok: true, ...app.list() });
    return true;
  }

  if (request.method === 'POST' && url.pathname === '/api/acp-agents') {
    const payload = await readJsonBody<Record<string, unknown>>(request);
    try {
      const result = await app.upsert(payload);
      json(response, 200, { ok: true, ...result, ...app.list() });
    } catch (error) {
      json(response, 400, { error: error instanceof Error ? error.message : String(error) });
    }
    return true;
  }

  if (request.method === 'POST' && url.pathname === '/api/acp-agents/probe') {
    const payload = await readJsonBody<Record<string, unknown>>(request);
    try {
      const result = await app.probe(payload);
      json(response, 200, { ok: true, ...result });
    } catch (error) {
      json(response, 400, { error: error instanceof Error ? error.message : String(error) });
    }
    return true;
  }

  const itemMatch = /^\/api\/acp-agents\/([a-z0-9_-]+)$/i.exec(url.pathname);
  if (itemMatch) {
    const id = decodeURIComponent(itemMatch[1]!);
    if (request.method === 'PUT') {
      const payload = await readJsonBody<Record<string, unknown>>(request);
      try {
        const result = await app.upsert(payload, id);
        json(response, 200, { ok: true, ...result, ...app.list() });
      } catch (error) {
        json(response, 400, { error: error instanceof Error ? error.message : String(error) });
      }
      return true;
    }
    if (request.method === 'DELETE') {
      const removed = app.remove(id);
      if (!removed) {
        json(response, 404, { error: `未找到 ACP 框架 "${id}"。` });
        return true;
      }
      json(response, 200, { ok: true, removedId: id, ...app.list() });
      return true;
    }
  }

  return false;
}
