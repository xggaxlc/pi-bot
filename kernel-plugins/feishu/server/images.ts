/** How the downloaded images of a message reach the model and the web via `ctx.uploads`. */
import fs from 'node:fs';
import path from 'node:path';
import type { FeishuSavedImage } from './db.js';
import type { FeishuUploadsPort } from './hooks.js';

/** An image that was stored; the others were given up. */
export type StoredFeishuImage = FeishuSavedImage & { storedName: string };
export const isStoredImage = (image: FeishuSavedImage): image is StoredFeishuImage => Boolean(image.storedName);

export function savedImagePath(
  uploads: Pick<FeishuUploadsPort, 'uploadPath'>,
  botId: string,
  image: StoredFeishuImage,
): string | undefined {
  return uploads.uploadPath(botId, path.basename(image.storedName));
}

/** The attachment shape of messages sent from the web. */
export function savedImageLink(
  uploads: Pick<FeishuUploadsPort, 'uploadUrl'>,
  botId: string,
  image: StoredFeishuImage,
): { name: string; kind: 'image'; url: string } {
  return {
    name: image.name || image.storedName,
    kind: 'image',
    url: uploads.uploadUrl(botId, path.basename(image.storedName)),
  };
}

type BuildNativeContentInput = Parameters<FeishuUploadsPort['buildNativeContent']>[1];
type NativeContent = ReturnType<FeishuUploadsPort['buildNativeContent']>;

/** Native engine: the images go along with the text. One that is gone from the disk is only named. */
export function nativeContent(
  uploads: Pick<FeishuUploadsPort, 'uploadPath' | 'buildNativeContent'>,
  botId: string,
  text: string,
  images: readonly StoredFeishuImage[],
): NativeContent {
  const saved: BuildNativeContentInput = images.map((image) => {
    const file = savedImagePath(uploads, botId, image) ?? '';
    let data: string | undefined;
    if (file) {
      try {
        data = fs.readFileSync(file).toString('base64');
      } catch {
        data = undefined;
      }
    }
    return {
      name: image.name || image.storedName,
      storedName: image.storedName,
      kind: 'image' as const,
      mime: image.mime || 'image/png',
      bytes: image.bytes ?? 0,
      path: file,
      data,
    };
  });
  return uploads.buildNativeContent(text, saved);
}
