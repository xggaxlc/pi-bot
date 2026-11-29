import crypto from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

export const MAX_HOST_BODY_BYTES = 1024 * 1024;
export const MAX_CONFIG_JSON_BYTES = 32 * 1024;
export const MAX_REPLY_TEXT_LEN = 16_384;
export const MAX_TOOL_ERROR_LEN = 2_000;
/** Model-visible cap: text handed to the LLM is truncated to this many bytes (marker appended). */
export const MAX_TOOL_OUTPUT_BYTES = 256 * 1024;
/** Transport cap: a plugin response body larger than this is rejected outright, without being buffered. */
export const MAX_TOOL_RESPONSE_BYTES = 1024 * 1024;

export function timingSafeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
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
