import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * browser_upload 的平台侧读文件：只读当前工作区内的普通文件（拒目录、拒越界含符号链接逃逸），
 * 超过 10MB 拒绝，然后把字节以 base64 交给中继下发给扩展（扩展不能直接读平台文件系统）。
 */
export const BROWSER_UPLOAD_MAX_BYTES = 10 * 1024 * 1024;

const MIME_BY_EXT: Record<string, string> = {
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.xml': 'application/xml',
  '.log': 'text/plain',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.pdf': 'application/pdf',
  '.rtf': 'application/rtf',
  '.zip': 'application/zip',
  '.tar': 'application/x-tar',
  '.gz': 'application/gzip',
  '.tgz': 'application/gzip',
  '.7z': 'application/x-7z-compressed',
  '.bz2': 'application/x-bzip2',
  '.xz': 'application/x-xz',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

export function mimeTypeForUploadFile(filename: string): string {
  return MIME_BY_EXT[path.extname(filename).toLowerCase()] ?? 'application/octet-stream';
}

export interface PreparedBrowserUpload {
  fileData: { filename: string; mimeType: string; size: number; dataBase64: string };
}

function oversizeError(filename: string, size: number): string {
  return `文件过大：${filename} 约 ${(size / 1024 / 1024).toFixed(1)}MB，超过 10MB 上限，请压缩或改用更小的文件。`;
}

const NOT_FOUND = '（在当前工作区内找不到，先确认路径或用 write 工具创建）';

export interface ValidatedBrowserUpload {
  root: string;
  resolved: string;
  realRoot: string;
  realFile: string;
  size: number;
}

/**
 * 与 `prepareBrowserUploadFile` 同源的只读校验（不把文件字节读进内存），
 * 供 ACP 桥在弹审批卡前直接拦截越界、不存在、目录、符号链接逃逸和超 10MB 文件。
 */
export async function validateBrowserUploadFile(input: {
  workspaceRoot: string;
  filePath: string;
}): Promise<ValidatedBrowserUpload | { error: string }> {
  const root = path.resolve(input.workspaceRoot);
  const resolved = path.resolve(root, input.filePath);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    return { error: `路径越界：${input.filePath} 不在当前工作区内，拒绝上传工作区外的文件。` };
  }
  let stat: Awaited<ReturnType<typeof fs.stat>>;
  try {
    stat = await fs.stat(resolved);
  } catch {
    return { error: `文件不存在：${input.filePath}${NOT_FOUND}。` };
  }
  if (!stat.isFile()) {
    return { error: `路径是目录：${input.filePath} 不是文件，不能上传目录。` };
  }
  if (stat.size > BROWSER_UPLOAD_MAX_BYTES) {
    return { error: oversizeError(path.basename(resolved), stat.size) };
  }
  let realRoot: string;
  let realFile: string;
  try {
    [realRoot, realFile] = await Promise.all([fs.realpath(root), fs.realpath(resolved)]);
    if (realFile !== realRoot && !realFile.startsWith(realRoot + path.sep)) {
      return { error: `路径越界：${input.filePath} 的真实路径在工作区外（符号链接指向外部），拒绝上传。` };
    }
  } catch {
    return { error: `文件不存在：${input.filePath}${NOT_FOUND}。` };
  }
  return { root, resolved, realRoot, realFile, size: stat.size };
}

export async function prepareBrowserUploadFile(input: {
  workspaceRoot: string;
  filePath: string;
}): Promise<PreparedBrowserUpload | { error: string }> {
  const validated = await validateBrowserUploadFile(input);
  if ('error' in validated) return validated;
  const fh = await fs.open(validated.realFile, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  let bytes: Buffer;
  try {
    bytes = await fh.readFile();
  } finally {
    await fh.close();
  }
  if (bytes.length > BROWSER_UPLOAD_MAX_BYTES) {
    return { error: oversizeError(path.basename(validated.resolved), bytes.length) };
  }
  const filename = path.basename(validated.resolved);
  return {
    fileData: {
      filename,
      mimeType: mimeTypeForUploadFile(filename),
      size: bytes.length,
      dataBase64: bytes.toString('base64'),
    },
  };
}
