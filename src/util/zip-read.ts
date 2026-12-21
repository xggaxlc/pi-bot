/**
 * 导入包读取器（Bot 批量导出 / 导入 v1）：**整个包在内存里解开，不落盘**。
 *
 * 为什么不直接用 `util/zip.ts` 的 `readZip()`：那个读取器服务的是「用户从外面拿来的扩展包」，
 * 口径是**尽量读得动**——反斜杠归一成 `/`、跳过 `__MACOSX` 与 `.DS_Store`、默认上限 128 个文件 / 8 MiB。
 * 迁移包是我们自己写出来的格式，口径要反过来：**只认规范内的东西**，多一个反斜杠都算坏包；
 * 上限也不同（5000 文件 / 单文件 64 MiB / 总量 512 MiB / 压缩比 200:1）。两套口径写在一个函数里
 * 必然要靠一堆开关分叉，所以这里是独立的一份，公共的只有 CRC32（同一份实现，见 `zip.ts`）。
 *
 * 校验项（任何一条不满足都抛 {@link ZipReadError}）：
 *
 * 1. **结构**：EOCD、Central Directory、Local Header 三段签名与边界；不支持 ZIP64 / 分卷 / 加密。
 * 2. **路径**：不含 `..`、不以 `/` 开头、不出现盘符、不含反斜杠与 NUL；规范化后不得为空；重复路径拒绝。
 *    **目录项**（名字以 `/` 结尾，或外部属性是 `S_IFDIR`）直接跳过、不产出 entry：它们是标准工具（`zip -r` /
 *    Python zipfile / macOS 归档）写出来的目录声明，不是文件；当成 0 字节文件会让导入端 `ensureDir` 撞 EEXIST（M1）。
 * 3. **符号链接**：`versionMadeBy` 的 host 是 Unix 且外部属性是 `S_IFLNK` 时拒绝（不跟链接）。
 * 4. **体量**：文件数、单文件、解压总量、压缩包本身大小（{@link TRANSFER_ZIP_MAX_BYTES}）。
 * 5. **zip 炸弹**：单文件压缩比超过 {@link TRANSFER_MAX_RATIO}（200:1）即拒绝——总量上限只能拦住
 *    「一次炸完」，拦不住「一个 300 KiB 的条目膨胀到 60 MiB」这种刚好卡在上限内的。
 * 6. **完整性**：解压后长度与 CRC32 必须与 Central Directory 一致（坏包不能只坏一半）。
 */
import zlib from 'node:zlib';
import { BOT_TRANSFER_LIMITS } from '../contracts/bot-transfer.js';
import { crc32 } from './zip.js';

/** 上限的唯一定义在 `contracts/bot-transfer.ts`（前后端共用），这里只做别名。 */
/** 压缩包本身的体积上限。超过它连解都不解（`preview` 路由先看 `Content-Length` 也会拦一次）。 */
export const TRANSFER_ZIP_MAX_BYTES = BOT_TRANSFER_LIMITS.zipMaxBytes;
/** 包内文件数上限。 */
export const TRANSFER_MAX_FILES = BOT_TRANSFER_LIMITS.maxFiles;
/** 单个文件解压后的上限。 */
export const TRANSFER_MAX_FILE_BYTES = BOT_TRANSFER_LIMITS.maxFileBytes;
/** 全部文件解压后的总量上限。 */
export const TRANSFER_MAX_TOTAL_BYTES = BOT_TRANSFER_LIMITS.maxTotalBytes;
/** 单文件压缩比上限：解压后 / 压缩后超过它按 zip 炸弹处理。 */
export const TRANSFER_MAX_RATIO = BOT_TRANSFER_LIMITS.maxRatio;

/** 读包失败的三类原因，路由原样映射成 400 的 `code`。 */
export type ZipReadErrorCode = 'bad_zip' | 'zip_too_large' | 'too_many_files';

export class ZipReadError extends Error {
  constructor(
    readonly code: ZipReadErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'ZipReadError';
  }
}

export interface BundleZipEntry {
  /** 包内路径，`/` 分隔，不带开头的 `./`。 */
  path: string;
  data: Buffer;
}

const LOCAL_SIG = 0x04034b50;
const CENTRAL_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;

/**
 * 规范化包内路径。**拒绝**而不是修正：`..`、绝对路径、盘符、反斜杠、NUL 都是坏包的特征，
 * 修正它们等于替攻击者把路径改成能落地的样子。
 */
function normalizePath(rawName: string): string | null {
  if (!rawName || rawName.includes('\0')) {
    throw new ZipReadError('bad_zip', '压缩包里有一个没有名字或名字含 NUL 的条目');
  }
  if (rawName.includes('\\')) {
    throw new ZipReadError('bad_zip', `压缩包里有反斜杠路径（Windows 风格），拒绝：${rawName}`);
  }
  if (rawName.startsWith('/') || /^[a-zA-Z]:/.test(rawName)) {
    throw new ZipReadError('bad_zip', `压缩包里有绝对路径，拒绝：${rawName}`);
  }
  const segments = rawName.split('/');
  const clean: string[] = [];
  for (const segment of segments) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      throw new ZipReadError('bad_zip', `压缩包里有路径穿越（..），拒绝：${rawName}`);
    }
    clean.push(segment);
  }
  if (clean.length === 0) return null; // 规范化后什么都不剩（`./` 这种）
  return clean.join('/');
}

/** 从尾部找 EOCD（注释最长 65535 字节）。 */
function findEocd(buffer: Buffer): number {
  const minOffset = Math.max(0, buffer.length - 22 - 65535);
  for (let offset = buffer.length - 22; offset >= minOffset; offset -= 1) {
    if (buffer.readUInt32LE(offset) !== EOCD_SIG) continue;
    const commentLen = buffer.readUInt16LE(offset + 20);
    if (offset + 22 + commentLen === buffer.length) return offset;
  }
  return -1;
}

/**
 * 解开一个迁移包。**同步**：`node:zlib` 的 raw inflate 是同步的，而包体上限 100 MiB 已经足够小，
 * 为它引一条异步管线只会让调用方多一层 await 而不省任何 CPU。
 */
export function readBundleZip(buffer: Buffer): BundleZipEntry[] {
  if (buffer.length > TRANSFER_ZIP_MAX_BYTES) {
    throw new ZipReadError(
      'zip_too_large',
      `压缩包 ${Math.round(buffer.length / (1024 * 1024))} MB 超过上限 ${TRANSFER_ZIP_MAX_BYTES / (1024 * 1024)} MB`,
    );
  }
  if (buffer.length < 22) {
    throw new ZipReadError('bad_zip', '文件过短，不是有效的 ZIP 压缩包');
  }

  const eocdOffset = findEocd(buffer);
  if (eocdOffset < 0) {
    throw new ZipReadError('bad_zip', '找不到 ZIP 结束记录（EOCD）：文件损坏或不是 zip');
  }

  const diskNumber = buffer.readUInt16LE(eocdOffset + 4);
  const cdDisk = buffer.readUInt16LE(eocdOffset + 6);
  const totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  const cdSize = buffer.readUInt32LE(eocdOffset + 12);
  const cdOffset = buffer.readUInt32LE(eocdOffset + 16);

  if (diskNumber !== 0 || cdDisk !== 0) {
    throw new ZipReadError('bad_zip', '不支持分卷 ZIP 压缩包');
  }
  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new ZipReadError('bad_zip', '不支持 ZIP64 格式');
  }
  if (totalEntries > TRANSFER_MAX_FILES) {
    throw new ZipReadError('too_many_files', `包内文件数 ${totalEntries} 超过上限 ${TRANSFER_MAX_FILES}`);
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new ZipReadError('bad_zip', 'Central Directory 范围越界');
  }

  const entries: BundleZipEntry[] = [];
  const seen = new Set<string>();
  let totalBytes = 0;
  let cursor = cdOffset;

  for (let index = 0; index < totalEntries; index += 1) {
    if (cursor + 46 > cdOffset + cdSize) {
      throw new ZipReadError('bad_zip', 'Central Directory 条目损坏');
    }
    if (buffer.readUInt32LE(cursor) !== CENTRAL_SIG) {
      throw new ZipReadError('bad_zip', '无效的 Central Directory 签名');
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
      throw new ZipReadError('bad_zip', '条目头超出 Central Directory 边界');
    }
    const rawName = buffer.subarray(nameStart, nameEnd).toString('utf8');
    cursor = nextCursor;

    // Unix/Darwin 符号链接：host OS 3 = Unix、19 = OS X/Darwin（同时拦截伪造 hostOs = 0 的 S_IFLNK）。
    const hostOs = versionMadeBy >>> 8;
    const unixMode = (externalAttrs >>> 16) & 0o170000;
    if ((hostOs === 3 || hostOs === 19 || hostOs === 0) && unixMode === 0o120000) {
      throw new ZipReadError('bad_zip', `压缩包里有符号链接条目，拒绝：${rawName}`);
    }
    // 目录项：标准工具都会写（`zip -r` / Python zipfile / macOS 归档），名字以 `/` 结尾或外部属性是 S_IFDIR。
    // 它们不是文件：路径里的 `/` 会在写盘时隐式建目录，产出 0 字节 entry 反而会让 `ensureDir` 撞 EEXIST。
    if (rawName.endsWith('/') || ((hostOs === 3 || hostOs === 19) && unixMode === 0o040000)) continue;

    const entryPath = normalizePath(rawName);
    if (!entryPath) continue; // `./` 这种规范成空的条目：不是文件，也不是目录声明

    if (entries.length >= TRANSFER_MAX_FILES) {
      throw new ZipReadError('too_many_files', `包内文件数超过上限 ${TRANSFER_MAX_FILES}`);
    }
    if (seen.has(entryPath)) {
      throw new ZipReadError('bad_zip', `包内有重复路径：${entryPath}`);
    }
    seen.add(entryPath);

    if ((flags & 0x0001) !== 0) {
      throw new ZipReadError('bad_zip', `不支持加密压缩包：${entryPath}`);
    }
    if (method !== 0 && method !== 8) {
      throw new ZipReadError('bad_zip', `不支持的压缩算法（${method}）：${entryPath}`);
    }
    if (uncompressedSize > TRANSFER_MAX_FILE_BYTES) {
      throw new ZipReadError(
        'bad_zip',
        `单文件解压后 ${Math.round(uncompressedSize / (1024 * 1024))} MB 超过上限 ${TRANSFER_MAX_FILE_BYTES / (1024 * 1024)} MB：${entryPath}`,
      );
    }
    if (compressedSize > 0 && uncompressedSize / compressedSize > TRANSFER_MAX_RATIO) {
      throw new ZipReadError(
        'bad_zip',
        `压缩比 ${Math.round(uncompressedSize / compressedSize)}:1 超过 ${TRANSFER_MAX_RATIO}:1，按 zip 炸弹拒绝：${entryPath}`,
      );
    }
    if (totalBytes + uncompressedSize > TRANSFER_MAX_TOTAL_BYTES) {
      throw new ZipReadError(
        'zip_too_large',
        `解压总量超过上限 ${TRANSFER_MAX_TOTAL_BYTES / (1024 * 1024)} MB`,
      );
    }

    if (localHeaderOffset + 30 > buffer.length || buffer.readUInt32LE(localHeaderOffset) !== LOCAL_SIG) {
      throw new ZipReadError('bad_zip', `Local Header 损坏：${entryPath}`);
    }
    const localNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buffer.length) {
      throw new ZipReadError('bad_zip', `条目数据越界：${entryPath}`);
    }

    const compressed = buffer.subarray(dataStart, dataEnd);
    let raw: Buffer;
    if (method === 0) {
      raw = Buffer.from(compressed);
    } else {
      try {
        // `maxOutputLength` 是第二道闸：Central Directory 里的 `uncompressedSize` 是攻击者可写的字段，
        // 真解压时按上限兜住，免得一个谎报大小的条目把内存吃光。
        raw = zlib.inflateRawSync(compressed, { maxOutputLength: TRANSFER_MAX_FILE_BYTES });
      } catch (error) {
        throw new ZipReadError(
          'bad_zip',
          `解压失败（${entryPath}）：${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    if (raw.length !== uncompressedSize) {
      throw new ZipReadError('bad_zip', `解压长度与头部不一致（${entryPath}）`);
    }
    totalBytes += raw.length;
    if (totalBytes > TRANSFER_MAX_TOTAL_BYTES) {
      throw new ZipReadError('zip_too_large', `解压总量超过上限 ${TRANSFER_MAX_TOTAL_BYTES / (1024 * 1024)} MB`);
    }
    if (crc32(raw) !== expectedCrc) {
      throw new ZipReadError('bad_zip', `CRC32 校验失败：${entryPath}`);
    }

    entries.push({ path: entryPath, data: raw });
  }

  return entries;
}
