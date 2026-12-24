/** Uploading an image, which has to happen before it can be sent. */
import type { LarkCore } from './lark-core.js';
import type { FeishuPlatform } from './platform.js';

export function createLarkUpload(_core: LarkCore): Pick<FeishuPlatform, 'uploadImage'> {
  return {
    async uploadImage(): Promise<string> {
      throw new Error('feishu image upload is not implemented yet');
    },
  };
}
