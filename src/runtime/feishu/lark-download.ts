/** Downloading the images of a received message. */
import type { Readable } from 'node:stream';
import type { LarkCore } from './lark-core.js';
import { TOKEN_INVALID_FEISHU_CODES, isRecord, numericCode } from './lark-errors.js';
import { FeishuImageTooLarge } from './media-in.js';
import type { FeishuPlatform } from './platform.js';
import { FeishuScopeMissing } from './transport.js';

/**
 * "Access denied, one of the following scopes is required" for a tenant token (99991672) and a user token
 * (99991679), from Feishu's common error codes.
 */
const SCOPE_MISSING_FEISHU_CODES = new Set([99991672, 99991679]);
/** The smallest scope that may read the resources of a group message; the registration asks for it. */
const IMAGE_SCOPE = 'im:message:readonly';
/** An error answer is a small JSON object; nothing more of it is read. */
const ERROR_BODY_BYTES = 16 * 1024;

const isReadable = (value: unknown): value is Readable =>
  isRecord(value) && typeof value.on === 'function' && typeof value.destroy === 'function';

/**
 * Reads a stream into memory, counting as it goes: the stream is destroyed as soon as it is larger than `maxBytes`
 * or slower than `timeoutMs`, so no more than `maxBytes` is ever held.
 */
function readLimited(stream: Readable, maxBytes: number, timeoutMs: number, tooLarge: () => Error): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const settle = (finish: () => void, destroy: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (destroy) stream.destroy();
      finish();
    };
    const timer = setTimeout(() => settle(() => reject(new Error('feishu image download timed out')), true), timeoutMs);
    stream.on('data', (chunk: Buffer | string) => {
      const part = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      size += part.length;
      if (size > maxBytes) settle(() => reject(tooLarge()), true);
      else chunks.push(part);
    });
    stream.on('end', () => settle(() => resolve(Buffer.concat(chunks, size)), false));
    stream.on('error', () => settle(() => reject(new Error('feishu image download interrupted')), true));
    stream.on('close', () => settle(() => reject(new Error('feishu image download interrupted')), false));
  });
}

/** Feishu's own code of a refused request. With `responseType: 'stream'` the error body is a stream as well. */
async function refusalCode(body: unknown, timeoutMs: number): Promise<number | undefined> {
  if (isRecord(body) && !isReadable(body)) return numericCode(body.code);
  if (!isReadable(body)) return undefined;
  try {
    const raw = await readLimited(body, ERROR_BODY_BYTES, timeoutMs, () => new Error('feishu error answer too long'));
    const parsed: unknown = JSON.parse(raw.toString('utf8'));
    return isRecord(parsed) ? numericCode(parsed.code) : undefined;
  } catch {
    return undefined;
  }
}

export function createLarkDownload(core: LarkCore): Pick<FeishuPlatform, 'downloadImage'> {
  const { getCachedClient } = core;
  /** For the whole body; the adapter's own timeout only covers the wait for the first byte. */
  const readTimeoutMs = core.httpTimeoutMs * 2;

  const refused = (code: number | undefined, status: number | undefined): Error => {
    if (code !== undefined && SCOPE_MISSING_FEISHU_CODES.has(code)) return new FeishuScopeMissing(IMAGE_SCOPE);
    if (code !== undefined) return new Error(`feishu image download rejected (code ${code})`);
    if (status !== undefined) return new Error(`feishu image download rejected (http ${status})`);
    return new Error('feishu image download failed');
  };

  return {
    async downloadImage({ appId, messageId, fileKey, maxBytes }): Promise<Buffer> {
      const downloadOnce = async (attempt: number): Promise<Buffer> => {
        const cached = await getCachedClient(appId);
        const again = (code: number | undefined): boolean => {
          if (attempt !== 0 || code === undefined || !TOKEN_INVALID_FEISHU_CODES.has(code)) return false;
          cached.cache.values.clear();
          return true;
        };
        let res: Awaited<ReturnType<typeof cached.client.im.messageResource.get>>;
        try {
          res = await cached.client.im.messageResource.get({ path: { message_id: messageId, file_key: fileKey }, params: { type: 'image' } });
        } catch (err) {
          const response = isRecord(err) && isRecord(err.response) ? err.response : undefined;
          const code = await refusalCode(response?.data, readTimeoutMs);
          if (again(code)) return downloadOnce(1);
          throw refused(code, numericCode(response?.status));
        }
        const headers: Record<string, unknown> = isRecord(res.headers) ? res.headers : {};
        let stream: Readable;
        try {
          stream = res.getReadableStream();
        } catch {
          throw new Error('feishu image download failed');
        }
        // A refusal can also come with HTTP 200 and a JSON body instead of the image.
        if (String(headers['content-type'] ?? '').includes('application/json')) {
          const code = await refusalCode(stream, readTimeoutMs);
          if (again(code)) return downloadOnce(1);
          throw refused(code, undefined);
        }
        if (Number(headers['content-length']) > maxBytes) {
          stream.destroy();
          throw new FeishuImageTooLarge();
        }
        return await readLimited(stream, maxBytes, readTimeoutMs, () => new FeishuImageTooLarge());
      };
      return await downloadOnce(0);
    },
  };
}
