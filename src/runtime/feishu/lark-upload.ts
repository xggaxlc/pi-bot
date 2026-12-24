/** Uploading an image, which has to happen before it can be sent. */
import type { LarkCore } from './lark-core.js';
import {
  RETRYABLE_FEISHU_CODES,
  TOKEN_INVALID_FEISHU_CODES,
  classifyTokenError,
  isRecord,
  numericCode,
} from './lark-errors.js';
import type { FeishuPlatform } from './platform.js';
import { FeishuScopeMissing, FeishuSendRejected } from './transport.js';

const UPLOAD_IMAGE_SCOPE = 'im:resource:upload';
const SCOPE_MISSING_CODE = 99991672;

function extractErrorDetails(err: unknown): { code?: number; status?: number } {
  if (!isRecord(err) || !isRecord(err.response)) return {};
  const status = numericCode(err.response.status);
  const rawCode = isRecord(err.response.data) ? numericCode(err.response.data.code) : undefined;
  const code = rawCode !== undefined && rawCode !== 0 ? rawCode : undefined;
  return {
    ...(code !== undefined ? { code } : {}),
    ...(status !== undefined ? { status } : {}),
  };
}

function uploadRejection(kind: 'retry' | 'permanent', status?: number, code?: number): FeishuSendRejected {
  if (code !== undefined) return new FeishuSendRejected(kind, `feishu image upload rejected (${kind}, code ${code})`);
  if (status !== undefined) return new FeishuSendRejected(kind, `feishu image upload rejected (${kind}, http ${status})`);
  return new FeishuSendRejected(kind, `feishu image upload rejected (${kind})`);
}

function classifyUploadError(err: unknown): { error: Error; code?: number } {
  const { code, status } = extractErrorDetails(err);
  if (code === SCOPE_MISSING_CODE) {
    return { error: new FeishuScopeMissing(UPLOAD_IMAGE_SCOPE), code };
  }
  if (status === 429 || (status !== undefined && status >= 500 && status <= 599)) {
    return { error: uploadRejection('retry', status, code), code };
  }
  if (code !== undefined && RETRYABLE_FEISHU_CODES.has(code)) {
    return { error: uploadRejection('retry', status, code), code };
  }
  if (code !== undefined || (status !== undefined && status >= 400 && status <= 499)) {
    return { error: uploadRejection('permanent', status, code), code };
  }
  return { error: new Error('feishu image upload failed') };
}

export function createLarkUpload(core: LarkCore): Pick<FeishuPlatform, 'uploadImage'> {
  const { resolveSendClient } = core;

  return {
    async uploadImage(input: { appId: string; data: Buffer }): Promise<string> {
      if (!Buffer.isBuffer(input.data) || input.data.length === 0) {
        throw new Error('feishu image upload empty data');
      }
      const uploadOnce = async (attempt: number): Promise<string> => {
        const cached = await resolveSendClient(input.appId);
        let token: string;
        try {
          const fetched: unknown = await cached.sendClient.tokenManager.getTenantAccessToken();
          if (typeof fetched !== 'string' || !fetched) {
            throw new FeishuSendRejected('retry', 'feishu token fetch failed (retry)');
          }
          token = fetched;
        } catch (err) {
          if (err instanceof FeishuSendRejected) throw err;
          throw classifyTokenError(err);
        }
        const reqOpts = cached.sdk.withTenantToken(token);
        let res: unknown;
        try {
          // Use Client.request instead of im.image.create so non-zero business codes on HTTP 200 are preserved.
          res = await cached.sendClient.request(
            {
              url: '/open-apis/im/v1/images',
              method: 'POST',
              data: { image_type: 'message', image: input.data },
              headers: { 'Content-Type': 'multipart/form-data' },
            },
            reqOpts,
          );
        } catch (err) {
          const { error, code } = classifyUploadError(err);
          if (code !== undefined && TOKEN_INVALID_FEISHU_CODES.has(code)) {
            if (attempt === 0) {
              cached.cache.values.clear();
              return uploadOnce(1);
            }
            throw uploadRejection('retry', undefined, code);
          }
          throw error;
        }
        if (!isRecord(res)) throw new Error('feishu image upload invalid response');
        const code = numericCode(res.code);
        if (code === undefined) throw new Error('feishu image upload invalid response');
        if (code === 0) {
          const key = isRecord(res.data) ? res.data.image_key : undefined;
          if (typeof key !== 'string' || !key) throw new Error('feishu image upload invalid response');
          return key;
        }
        if (code === SCOPE_MISSING_CODE) {
          throw new FeishuScopeMissing(UPLOAD_IMAGE_SCOPE);
        }
        if (TOKEN_INVALID_FEISHU_CODES.has(code)) {
          if (attempt === 0) {
            cached.cache.values.clear();
            return uploadOnce(1);
          }
          throw uploadRejection('retry', undefined, code);
        }
        const kind = RETRYABLE_FEISHU_CODES.has(code) ? 'retry' : 'permanent';
        throw uploadRejection(kind, undefined, code);
      };
      return await uploadOnce(0);
    },
  };
}
