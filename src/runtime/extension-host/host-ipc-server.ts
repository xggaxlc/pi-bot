import crypto from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import net from 'node:net';
import { MAX_HOST_BODY_BYTES } from './constants.js';

export function timingSafeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}
/** 端口被别人抢先监听：`/health` 回了 200，但回显的启动 nonce 不是我们这次生成的。 */
export class PortOwnerMismatchError extends Error {}

/** `/health` 正文里的启动 nonce；不是 JSON 对象、没有该字段或解析失败时返回 `undefined`（老式扩展）。 */
export async function readEchoedNonce(res: Response): Promise<string | undefined> {
  try {
    const body = (await res.json()) as unknown;
    if (!body || typeof body !== 'object') return undefined;
    const raw = (body as { nonce?: unknown }).nonce;
    return typeof raw === 'string' ? raw : undefined;
  } catch {
    return undefined;
  }
}
export function allocateFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close(() => reject(new Error('failed to allocate loopback port')));
        return;
      }
      const { port } = addr;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}
export async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return await new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_HOST_BODY_BYTES) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {});
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}
/**
 * Reads a plugin `Response` body as text while enforcing `maxBytes` of UTF-8 payload.
 * `content-length` is checked first so an oversized response is rejected before it is buffered.
 */
export async function readLimitedResponseText(
  res: Response,
  maxBytes: number,
): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
  const tooLarge = `扩展工具响应超过上限（${Math.round(maxBytes / 1024)} KiB）`;
  const declared = Number(res.headers.get('content-length') ?? '');
  if (Number.isFinite(declared) && declared > maxBytes) return { ok: false, error: tooLarge };
  if (!res.body) {
    const text = await res.text();
    return Buffer.byteLength(text, 'utf8') > maxBytes ? { ok: false, error: tooLarge } : { ok: true, text };
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false, error: tooLarge };
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* already released by cancel() */
    }
  }
  return { ok: true, text: Buffer.concat(chunks).toString('utf8') };
}
export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const raw = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(raw),
  });
  res.end(raw);
}
