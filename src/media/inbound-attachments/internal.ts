import {
  MAX_DOCUMENT_BYTES,
  MAX_IMAGE_INPUT_BYTES,
  MAX_TEXT_BYTES,
  MAX_TOTAL_ATTACHMENTS_BYTES,
} from './constants.js';
import type { StoreAttachmentOptions } from './types.js';

export function emptyAttachmentMessage(name: string): string {
  return `「${name || 'file'}」没有读到内容。如果你是从微信、邮件等应用里直接拖进来的，请先复制到本机（比如桌面），再拖一次。`;
}

export function unsupportedAttachmentMessage(name: string): string {
  return `不支持「${name || '未命名文件'}」。可以添加图片（png、jpeg、gif、webp、heic、bmp、tiff、avif）、文本文件和常用文档（PDF、PPT、Word、Excel、压缩包等）。`;
}

export function formatLimitLabel(limitBytes: number): string {
  const gib = 1024 * 1024 * 1024;
  if (limitBytes >= gib && limitBytes % gib === 0) {
    return `${limitBytes / gib}GB`;
  }
  const mb = Math.round((limitBytes / (1024 * 1024)) * 10) / 10;
  return `${mb}MB`;
}

export function oversizedAttachmentMessage(name: string, limitBytes: number): string {
  return `「${name || 'file'}」超过 ${formatLimitLabel(limitBytes)}，请缩小后再发。`;
}

export function batchTotalLimitMessage(maxTotalBytes: number): string {
  return `全部待发文件总计不能超过 ${formatLimitLabel(maxTotalBytes)}，请分批发送。`;
}

export function resolveFileLimits(limits?: StoreAttachmentOptions): {
  maxImageInputBytes: number;
  maxTextBytes: number;
  maxDocumentBytes: number;
  maxTotalBytes: number;
} {
  return {
    maxImageInputBytes: limits?.maxImageInputBytes ?? MAX_IMAGE_INPUT_BYTES,
    maxTextBytes: limits?.maxTextBytes ?? MAX_TEXT_BYTES,
    maxDocumentBytes: limits?.maxDocumentBytes ?? MAX_DOCUMENT_BYTES,
    maxTotalBytes: limits?.maxTotalBytes ?? MAX_TOTAL_ATTACHMENTS_BYTES,
  };
}
