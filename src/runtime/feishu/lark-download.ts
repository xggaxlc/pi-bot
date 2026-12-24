/** Downloading the images of a received message. */
import type { LarkCore } from './lark-core.js';
import type { FeishuPlatform } from './platform.js';

export function createLarkDownload(_core: LarkCore): Pick<FeishuPlatform, 'downloadImage'> {
  return {
    async downloadImage(): Promise<Buffer> {
      throw new Error('feishu image download is not implemented yet');
    },
  };
}
