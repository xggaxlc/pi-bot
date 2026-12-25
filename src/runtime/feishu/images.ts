/** How the downloaded images of a message reach the model and the web. */
import fs from 'node:fs';
import path from 'node:path';
import { botUploadsDir } from '../../config.js';
import type { FeishuSavedImage } from '../../db/feishu.js';
import { modelContent, type SavedAttachment, type UserContent } from '../../media/inbound-attachments.js';

/** An image that was stored; the others were given up. */
export type StoredFeishuImage = FeishuSavedImage & { storedName: string };
export const isStoredImage = (image: FeishuSavedImage): image is StoredFeishuImage => Boolean(image.storedName);

export const savedImagePath = (botId: string, image: StoredFeishuImage): string => path.join(botUploadsDir(botId), path.basename(image.storedName));

/** The attachment shape of messages sent from the web. */
export function savedImageLink(botId: string, image: StoredFeishuImage): { name: string; kind: 'image'; url: string } {
  return {
    name: image.name || image.storedName,
    kind: 'image',
    url: `/api/bots/${encodeURIComponent(botId)}/uploads/${encodeURIComponent(image.storedName)}`,
  };
}

/** Native engine: the images go along with the text. One that is gone from the disk is only named. */
export function nativeContent(botId: string, text: string, images: readonly StoredFeishuImage[]): UserContent {
  const saved = images.map((image): SavedAttachment => {
    const file = savedImagePath(botId, image);
    let data: string | undefined;
    try {
      data = fs.readFileSync(file).toString('base64');
    } catch {
      data = undefined;
    }
    return { name: image.name || image.storedName, storedName: image.storedName, kind: 'image', mime: image.mime || 'image/png', bytes: image.bytes ?? 0, path: file, data };
  });
  return modelContent(text, saved).content;
}
