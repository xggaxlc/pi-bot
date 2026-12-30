/**
 * 最小 ZIP 写入器（deflate / store），**不引依赖**。
 *
 * 用途只有一个：Bot 导出（R-17 段 1 / G-12）要把一堆文本文件打成一个双击就能解开的 zip。仓库里没有 zip 库
 * （`package.json` 的依赖表只有运行时必需的那几个），`node:zlib` 已经给了 `deflateRawSync`，差的就是 CRC32
 * 与 ZIP 的头部编排 —— 这一百行比多一个依赖便宜，也没有版本漂移。
 *
 * 只写 ZIP32、不写 data descriptor、不加密、不建目录项（目录由路径里的 `/` 隐式创建，常见解压器都会建）。
 * 单文件或总量超过 4 GiB 直接抛错：那种体量不该由一个 HTTP 请求在内存里拼。
 */
import zlib from 'node:zlib';

export interface ZipEntry {
  /** 包内路径，`/` 分隔，不带开头的 `./`。 */
  path: string;
  data: string | Buffer;
}

/** MS-DOS 时间戳（ZIP 头里的 2×16 位）。1980 年之前夹到 1980，秒按 2 秒粒度。 */
export function dosStamp(at: Date): { time: number; date: number } {
  const year = Math.max(1980, at.getUTCFullYear());
  const date = ((year - 1980) << 9) | ((at.getUTCMonth() + 1) << 5) | at.getUTCDate();
  const time = (at.getUTCHours() << 11) | (at.getUTCMinutes() << 5) | Math.floor(at.getUTCSeconds() / 2);
  return { time: time & 0xffff, date: date & 0xffff };
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    table[index] = value >>> 0;
  }
  return table;
})();

/**
 * `node:zlib` 的 `crc32`（Node ≥ 22.2）。特性检测而不是版本号：同一个进程里有没有这个函数是唯一的事实。
 * 有它时 64 MiB 的校验从 ~1.3 s 降到毫秒级 —— 迁移包上限 512 MiB，那 10 秒全卡在事件循环上。
 */
const nativeCrc32: ((data: Uint8Array) => number) | undefined = (() => {
  const candidate = (zlib as unknown as { crc32?: unknown }).crc32;
  return typeof candidate === 'function' ? (candidate as (data: Uint8Array) => number) : undefined;
})();

/** 标准 CRC-32（ZIP 用的那个多项式），返回无符号 32 位。 */
export function crc32(buffer: Buffer): number {
  if (nativeCrc32) return nativeCrc32(buffer) >>> 0;
  return crc32Fallback(buffer);
}

/**
 * 表驱动的 CRC-32：Node 没有 `zlib.crc32` 时的兜底，也是测试对拍的参照。
 *
 * 逐字节走表在 64 MiB 上是秒级的（实测约 1.3 s），迁移包的上限是解压后 512 MiB —— 所以只要运行时
 * 有原生实现就用原生的（Node ≥ 22.2），没有才回到这里。
 */
export function crc32Fallback(buffer: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

const MAX_ZIP32 = 0xffffffff;

/** 打一个 zip。同一条路径出现两次是调用方的 bug，这里直接抛错（覆盖会让解压结果依赖顺序）。 */
export function createZip(entries: readonly ZipEntry[], options: { now?: Date } = {}): Buffer {
  const { time, date } = dosStamp(options.now ?? new Date());
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  const seen = new Set<string>();
  let offset = 0;

  for (const entry of entries) {
    const entryPath = entry.path.replace(/^\.?\//, '');
    if (!entryPath) throw new Error('zip: 空的条目路径');
    if (seen.has(entryPath)) throw new Error(`zip: 重复的条目路径 ${entryPath}`);
    seen.add(entryPath);

    const name = Buffer.from(entryPath, 'utf8');
    const raw = typeof entry.data === 'string' ? Buffer.from(entry.data, 'utf8') : entry.data;
    if (raw.length > MAX_ZIP32) throw new Error(`zip: ${entryPath} 超过 4 GiB，不支持`);
    const deflated = zlib.deflateRawSync(raw, { level: 9 });
    // 压不动的（已经压缩过的附件、极短的文本）原样存：zip 允许同一个包里两种方法混用。
    const method = deflated.length < raw.length ? 8 : 0;
    const body = method === 8 ? deflated : raw;
    const sum = crc32(raw);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // bit 11：文件名是 UTF-8
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(sum, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(date, 14);
    central.writeUInt32LE(sum, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30); // extra
    central.writeUInt16LE(0, 32); // comment
    central.writeUInt16LE(0, 34); // disk
    central.writeUInt16LE(0, 36); // internal attrs
    central.writeUInt32LE(0, 38); // external attrs
    central.writeUInt32LE(offset, 42);

    locals.push(local, name, body);
    centrals.push(central, name);
    offset += local.length + name.length + body.length;
    if (offset > MAX_ZIP32) throw new Error('zip: 包体超过 4 GiB，不支持');
  }

  const centralSize = centrals.reduce((sum, chunk) => sum + chunk.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);

  return Buffer.concat([...locals, ...centrals, end]);
}

export interface ReadZipOptions {
  maxEntries?: number;
  maxEntryBytes?: number;
  maxTotalBytes?: number;
  /**
   * Optional predicate evaluated on the normalized entry path before symlink,
   * count, duplicate, size, encryption, compression, and CRC checks.
   */
  entryFilter?: (entryPath: string) => boolean;
}

export interface ExtractedZipEntry {
  path: string;
  data: Buffer;
}

const DEFAULT_MAX_ENTRIES = 128;
const DEFAULT_MAX_ENTRY_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_BYTES = 8 * 1024 * 1024;

function normalizeZipPath(rawName: string): string | null {
  if (!rawName || rawName.includes('\0')) {
    throw new Error('zip: 非法的文件路径');
  }
  const normalized = rawName.replace(/\\/g, '/');
  if (normalized.endsWith('/')) return null; // directory entry
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) {
    throw new Error(`zip: 禁止绝对路径：${rawName}`);
  }
  const segments = normalized.split('/');
  const clean: string[] = [];
  for (const seg of segments) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      throw new Error(`zip: 禁止路径穿越：${rawName}`);
    }
    clean.push(seg);
  }
  if (clean.length === 0) return null;
  // Ignore macOS Finder metadata entries automatically added when compressing folders
  if (clean[0] === '__MACOSX' || clean[clean.length - 1] === '.DS_Store') return null;
  return clean.join('/');
}

/**
 * 最小安全 ZIP 读取器（store / deflate），不引依赖。
 * 校验 EOCD、Central Directory、Local Header、CRC32，并拦截路径穿越、符号链接、加密包与 zip bomb。
 */
export function readZip(buffer: Buffer, options: ReadZipOptions = {}): ExtractedZipEntry[] {
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const maxEntryBytes = options.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES;
  const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;

  if (buffer.length < 22) {
    throw new Error('zip: 文件过短或不是有效的 ZIP 压缩包');
  }

  // Locate End of Central Directory (EOCD) record from the tail (comment max 65535 bytes)
  const minOffset = Math.max(0, buffer.length - 22 - 65535);
  let eocdOffset = -1;
  for (let offset = buffer.length - 22; offset >= minOffset; offset -= 1) {
    if (buffer.readUInt32LE(offset) === 0x06054b50) {
      const commentLen = buffer.readUInt16LE(offset + 20);
      if (offset + 22 + commentLen === buffer.length) {
        eocdOffset = offset;
        break;
      }
    }
  }
  if (eocdOffset < 0) {
    throw new Error('zip: 未找到有效的 ZIP 结束记录（EOCD）');
  }

  const diskNumber = buffer.readUInt16LE(eocdOffset + 4);
  const cdDisk = buffer.readUInt16LE(eocdOffset + 6);
  const totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  const cdSize = buffer.readUInt32LE(eocdOffset + 12);
  const cdOffset = buffer.readUInt32LE(eocdOffset + 16);

  if (diskNumber !== 0 || cdDisk !== 0) {
    throw new Error('zip: 不支持分卷 ZIP 压缩包');
  }
  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new Error('zip: 不支持 ZIP64 格式');
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new Error('zip: Central Directory 范围越界');
  }

  const entries: ExtractedZipEntry[] = [];
  const seen = new Set<string>();
  let totalBytes = 0;
  let cursor = cdOffset;

  for (let i = 0; i < totalEntries; i += 1) {
    if (cursor + 46 > cdOffset + cdSize) {
      throw new Error('zip: Central Directory 条目损坏');
    }
    if (buffer.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error('zip: 无效的 Central Directory 签名');
    }
    const versionMadeBy = buffer.readUInt16LE(cursor + 4);
    const flags = buffer.readUInt16LE(cursor + 8);
    const method = buffer.readUInt16LE(cursor + 10);
    const expectedCrc = buffer.readUInt32LE(cursor + 16);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameLen = buffer.readUInt16LE(cursor + 28);
    const extraLen = buffer.readUInt16LE(cursor + 30);
    const commentLen = buffer.readUInt16LE(cursor + 32);
    const externalAttrs = buffer.readUInt32LE(cursor + 38);
    const localHeaderOffset = buffer.readUInt32LE(cursor + 42);

    const nameStart = cursor + 46;
    const nameEnd = nameStart + nameLen;
    const nextCursor = nameEnd + extraLen + commentLen;
    if (nextCursor > cdOffset + cdSize) {
      throw new Error('zip: 条目头超出 Central Directory 边界');
    }
    const rawName = buffer.subarray(nameStart, nameEnd).toString('utf8');
    cursor = nextCursor;

    let filteredPath: string | null | undefined;
    if (options.entryFilter) {
      const trimmed = rawName.replace(/[\\/]+$/, '');
      const candidate = normalizeZipPath(trimmed || rawName);
      if (!candidate || !options.entryFilter(candidate)) continue;
      filteredPath = rawName.endsWith('/') || rawName.endsWith('\\') ? undefined : candidate;
    }

    // Reject Unix/Darwin symlinks (host OS 3 = Unix, 19 = OS X/Darwin; also reject spoofed hostOs 0 with S_IFLNK)
    const hostOs = versionMadeBy >>> 8;
    const unixMode = (externalAttrs >>> 16) & 0o170000;
    if ((hostOs === 3 || hostOs === 19 || hostOs === 0) && unixMode === 0o120000) {
      throw new Error(`zip: 禁止符号链接条目：${rawName}`);
    }

    const entryPath = filteredPath !== undefined ? filteredPath : normalizeZipPath(rawName);
    if (!entryPath) continue;

    if (entries.length >= maxEntries) {
      throw new Error(`zip: 文件数量超过上限（最多 ${maxEntries} 个）`);
    }
    if (seen.has(entryPath)) {
      throw new Error(`zip: 重复的文件路径：${entryPath}`);
    }
    seen.add(entryPath);

    if ((flags & 0x0001) !== 0) {
      throw new Error(`zip: 不支持加密压缩包：${entryPath}`);
    }
    if (method !== 0 && method !== 8) {
      throw new Error(`zip: 不支持的压缩算法 (${method})：${entryPath}`);
    }
    if (uncompressedSize > maxEntryBytes) {
      throw new Error(`zip: 单文件超过大小上限（${entryPath}）`);
    }
    if (totalBytes + uncompressedSize > maxTotalBytes) {
      throw new Error('zip: 解压总大小超过上限');
    }

    if (localHeaderOffset + 30 > buffer.length || buffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`zip: Local Header 损坏：${entryPath}`);
    }
    const localNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buffer.length) {
      throw new Error(`zip: 条目数据越界：${entryPath}`);
    }

    const compressed = buffer.subarray(dataStart, dataEnd);
    let raw: Buffer;
    if (method === 0) {
      if (compressed.length > maxEntryBytes) {
        throw new Error(`zip: 单文件超过大小上限（${entryPath}）`);
      }
      raw = Buffer.from(compressed);
    } else {
      try {
        raw = zlib.inflateRawSync(compressed, { maxOutputLength: maxEntryBytes });
      } catch (err) {
        throw new Error(
          `zip: 解压失败（${entryPath}）：${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    if (raw.length > maxEntryBytes) {
      throw new Error(`zip: 单文件超过大小上限（${entryPath}）`);
    }
    totalBytes += raw.length;
    if (totalBytes > maxTotalBytes) {
      throw new Error('zip: 解压总大小超过上限');
    }
    if (crc32(raw) !== expectedCrc) {
      throw new Error(`zip: CRC32 校验失败：${entryPath}`);
    }

    entries.push({ path: entryPath, data: raw });
  }

  return entries;
}

