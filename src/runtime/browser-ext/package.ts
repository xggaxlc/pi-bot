import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * 浏览器扩展安装包：把仓库里 `tools/browser-extension` 的**运行文件**打成 zip，
 * 供设置页在任意机器下载后「加载已解压的扩展程序」。
 *
 * 只允许白名单路径（manifest、popup、content、sw、lib、icons），不打包 README、
 * 测试文件或任何密钥/令牌。zip 用 store（不压缩）写入，避免引入运行时依赖；
 * 文件很小，下载成本可忽略。
 */

export const BROWSER_EXTENSION_PACKAGE_ROOT = path.resolve(import.meta.dirname, '..', '..', '..', 'tools', 'browser-extension');

export function browserExtensionPackageRoot(): string {
  const raw = process.env.PI_BOT_BROWSER_EXTENSION_DIR?.trim();
  return raw ? path.resolve(raw) : BROWSER_EXTENSION_PACKAGE_ROOT;
}

export interface BrowserExtPackageManifest {
  version: string;
  key: string;
  icons?: Record<string, string>;
  action?: { default_icon?: Record<string, string> | string };
}

export interface BrowserExtPackageInfo {
  version: string;
  extId: string;
  filename: string;
  localPath: string;
  downloadUrl: string;
}

export interface BrowserExtPackage {
  buffer: Buffer;
  version: string;
  extId: string;
  filename: string;
  localPath: string;
  files: string[];
}

export class BrowserExtPackageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BrowserExtPackageError';
  }
}

const FIXED_DOS_TIME = 0;
const FIXED_DOS_DATE = 0x21; // 1980-01-01

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(buffer: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) c = CRC_TABLE[(c ^ buffer[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Chrome 扩展 ID：manifest key（DER 公钥 base64）做 SHA-256，取前 16 字节，每 nibble 映射 a-p。 */
export function extensionIdFromManifestKey(key: string): string {
  let digest: Buffer;
  try {
    const der = Buffer.from(key, 'base64');
    if (der.length === 0) throw new Error('empty key');
    digest = createHash('sha256').update(der).digest();
  } catch {
    throw new BrowserExtPackageError('manifest key 不是合法的 base64 公钥');
  }
  const alphabet = 'abcdefghijklmnop';
  let id = '';
  for (let i = 0; i < 16; i += 1) {
    id += alphabet[digest[i]! >> 4] + alphabet[digest[i]! & 0x0f];
  }
  return id;
}

/** 白名单：仅扩展运行文件；icons 只接受常见图片扩展名。 */
export function isBrowserExtRuntimePath(relativePath: string): boolean {
  const normalized = relativePath.replace(/\\/g, '/');
  if (!normalized || normalized.startsWith('/') || normalized.split('/').some((part) => part === '..' || part === '.')) {
    return false;
  }
  if (normalized.split('/').some((part) => part.startsWith('.'))) return false;
  if (normalized === 'manifest.json') return true;
  if (['popup.html', 'popup.js', 'popup.css', 'sw.js', 'content.js'].includes(normalized)) return true;
  if (/^(?:sw|content|lib)\/[A-Za-z0-9._-]+\.js$/.test(normalized)) return true;
  if (/^icons\/[A-Za-z0-9._-]+\.(?:png|svg|jpe?g|webp)$/i.test(normalized)) return true;
  return false;
}

export function readBrowserExtManifest(root: string): BrowserExtPackageManifest {
  const file = path.join(root, 'manifest.json');
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    throw new BrowserExtPackageError(`扩展目录缺少可读的 manifest.json：${root}`);
  }
  if (!parsed || typeof parsed !== 'object') throw new BrowserExtPackageError('manifest.json 不是对象');
  const manifest = parsed as Record<string, unknown>;
  if (typeof manifest.version !== 'string' || !manifest.version.trim()) {
    throw new BrowserExtPackageError('manifest.json 缺少 version');
  }
  if (typeof manifest.key !== 'string' || !manifest.key.trim()) {
    throw new BrowserExtPackageError('manifest.json 缺少 key，无法加载已解压扩展');
  }
  return manifest as unknown as BrowserExtPackageManifest;
}

export function browserExtPackageInfo(root = browserExtensionPackageRoot()): BrowserExtPackageInfo {
  const manifest = readBrowserExtManifest(root);
  return {
    version: manifest.version.trim(),
    extId: extensionIdFromManifestKey(manifest.key),
    filename: `pi-bot-browser-extension-${manifest.version.trim().replace(/[^0-9A-Za-z._-]/g, '_')}.zip`,
    localPath: root,
    downloadUrl: '/api/ext/extension/download',
  };
}

/**
 * 当前平台**内置**的扩展版本（读 `tools/browser-extension/manifest.json` 的 `version`）。
 *
 * 设置页拿它和扩展连上来时上报的版本比：旧了提示更新，新的不催。读不到（目录不在 / manifest 坏了）
 * 返回 undefined 而不是抛：状态接口少一个版本号远比整张设置页打不开好。
 */
export function browserExtBuiltinVersion(root = browserExtensionPackageRoot()): string | undefined {
  try {
    return readBrowserExtManifest(root).version.trim();
  } catch {
    return undefined;
  }
}

function collectRuntimeFiles(root: string): string[] {
  const files: string[] = [];
  const walk = (dir: string, prefix: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(path.join(dir, entry.name), relative);
        continue;
      }
      if (entry.isFile() && isBrowserExtRuntimePath(relative)) {
        files.push(relative);
      }
    }
  };
  walk(root, '');
  return files.sort();
}

function localHeader(name: Buffer, data: Buffer): Buffer {
  const header = Buffer.alloc(30 + name.length);
  header.writeUInt32LE(0x04034b50, 0);
  header.writeUInt16LE(20, 4);
  header.writeUInt16LE(0x0800, 6); // UTF-8 names
  header.writeUInt16LE(0, 8); // store
  header.writeUInt16LE(FIXED_DOS_TIME, 10);
  header.writeUInt16LE(FIXED_DOS_DATE, 12);
  header.writeUInt32LE(crc32(data), 14);
  header.writeUInt32LE(data.length, 18);
  header.writeUInt32LE(data.length, 22);
  header.writeUInt16LE(name.length, 26);
  header.writeUInt16LE(0, 28);
  name.copy(header, 30);
  return Buffer.concat([header, data]);
}

function centralHeader(name: Buffer, data: Buffer, offset: number): Buffer {
  const header = Buffer.alloc(46 + name.length);
  header.writeUInt32LE(0x02014b50, 0);
  header.writeUInt16LE(20, 4); // version made by
  header.writeUInt16LE(20, 6); // version needed
  header.writeUInt16LE(0x0800, 8);
  header.writeUInt16LE(0, 10);
  header.writeUInt16LE(FIXED_DOS_TIME, 12);
  header.writeUInt16LE(FIXED_DOS_DATE, 14);
  header.writeUInt32LE(crc32(data), 16);
  header.writeUInt32LE(data.length, 20);
  header.writeUInt32LE(data.length, 24);
  header.writeUInt16LE(name.length, 28);
  header.writeUInt16LE(0, 30); // extra
  header.writeUInt16LE(0, 32); // comment
  header.writeUInt16LE(0, 34); // disk
  header.writeUInt16LE(0, 36); // internal attrs
  header.writeUInt32LE(0, 38); // external attrs
  header.writeUInt32LE(offset, 42);
  name.copy(header, 46);
  return header;
}

/** 打包扩展运行文件；返回内存中的 zip。 */
export function buildBrowserExtPackage(root = browserExtensionPackageRoot()): BrowserExtPackage {
  readBrowserExtManifest(root);
  const info = browserExtPackageInfo(root);
  const files = collectRuntimeFiles(root);
  if (!files.includes('manifest.json')) throw new BrowserExtPackageError('扩展包缺少 manifest.json');
  const localChunks: Buffer[] = [];
  const centralChunks: Buffer[] = [];
  let offset = 0;
  for (const relative of files) {
    const data = fs.readFileSync(path.join(root, relative));
    const name = Buffer.from(relative, 'utf8');
    const local = localHeader(name, data);
    localChunks.push(local);
    centralChunks.push(centralHeader(name, data, offset));
    offset += local.length;
  }
  const central = Buffer.concat(centralChunks);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return {
    buffer: Buffer.concat([...localChunks, central, end]),
    version: info.version,
    extId: info.extId,
    filename: info.filename,
    localPath: root,
    files,
  };
}
