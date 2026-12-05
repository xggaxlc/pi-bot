import type { ImageContent, TextContent } from '@earendil-works/pi-ai';

export interface IncomingFile {
  name: string;
  mime: string;
  bytes: Buffer;
}

export interface SavedAttachment {
  name: string;
  storedName: string;
  kind: 'image' | 'text' | 'file';
  mime: string;
  bytes: number;
  path: string;
  /** Set for images the model can see inline. */
  data?: string;
}

export type UserContent = string | Array<TextContent | ImageContent>;

export interface StoreAttachmentOptions {
  maxImageInputBytes?: number;
  maxTextBytes?: number;
  maxDocumentBytes?: number;
  maxTotalBytes?: number;
  quotaBytes?: number;
}

export interface ExistingAttachmentRef {
  name: string;
  kind: 'image' | 'video' | 'text' | 'file';
  url: string;
}

export interface StagedUploadMeta {
  stageId: string;
  botId: string;
  name: string;
  kind: 'image' | 'text' | 'file';
  mime: string;
  ext: string;
  bytes: number;
  createdAt: number;
}
