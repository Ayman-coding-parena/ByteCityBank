import { createServer } from '../src/server';

export interface WireResponse {
  status: number;
  body: Record<string, unknown>;
  text: string;
}

export async function withServer<T>(run: (baseUrl: string) => Promise<T>): Promise<T> {
  const server = createServer();
  try {
    const baseUrl = await server.listen({ host: '127.0.0.1', port: 0 });
    return await run(baseUrl);
  } finally {
    await server.close();
  }
}

export async function decide<T extends { seq: number }>(baseUrl: string, event: T): Promise<WireResponse> {
  return decideRaw(baseUrl, event.seq, JSON.stringify(event));
}

export async function decideRaw(baseUrl: string, seq: number, raw: string): Promise<WireResponse> {
  const response = await fetch(new URL('/decide', baseUrl), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: raw,
    signal: AbortSignal.timeout(8000),
  });
  const text = await response.text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error('seq ' + seq + ' returned HTTP ' + response.status + ' with invalid JSON: ' + text);
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new Error('seq ' + seq + ' returned a non-object JSON response: ' + text);
  }
  return { status: response.status, body: body as Record<string, unknown>, text };
}
