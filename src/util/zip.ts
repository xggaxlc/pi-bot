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

/** 标准 CRC-32（ZIP 用的那个多项式），返回无符号 32 位。 */
export function crc32(buffer: Buffer): number {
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
