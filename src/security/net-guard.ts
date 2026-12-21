import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import zlib from 'node:zlib';
import type { LookupFunction } from 'node:net';

/**
 * `web_fetch` 的出站防护（G-9）。
 *
 * 旧实现（`isPrivateHost`）只对 URL 里的主机名做字符串判断，于是有四个洞：公网 302 到 `127.0.0.1`、
 * 域名解析到内网 IP、十进制/十六进制 IP 字面量、以及 `startsWith('fc')` 误伤 `fc.example.com` 这种公网名字。
 *
 * 这里改成「每一跳都重新判，判在唯一一次 DNS 解析里」：
 * 1. 主机名是内网名字（`localhost` / `*.localhost` / `*.local` / `*.internal`）或本身就是 IP 字面量时，
 *    先按 IP 规则判，禁止的直接失败，不去 DNS。IP 字面量必须在这里判：`net.connect` 拿到字面量时**不会**
 *    调 `lookup`，连接层的检查会被绕过。
 * 2. 其余名字用**一次** `lookup`：解析结果里只要有任一地址落在拒绝段就整次拒绝（不挑一个公网地址去连），
 *    通过时把这次解析到的地址交回连接层（`http.request` 的 `lookup` 选项 → `net.connect`），连接用的就是
 *    这个地址，不会再解析第二次 —— 没有「先查通过、连接时又查一次」的窗口。
 * 3. `redirect: 'manual'` 的等价物：最多 5 跳，每一跳用 `new URL(location, current)` 重新做 1 和 2。
 *    没有 `Location` 的 3xx 算失败；重定向的正文不交给模型。
 *
 * `PI_BOT_ALLOW_PRIVATE_FETCH=1` 继续整段跳过（故意留的口子：本机开发要抓 127.0.0.1 的文档服务）。
 */

export const PRIVATE_FETCH_ENV = 'PI_BOT_ALLOW_PRIVATE_FETCH';

/** 与旧实现一致的最多 5 跳。 */
const DEFAULT_MAX_HOPS = 5;

/** 超过这个大小就断开：`web_fetch` 只要可读文本，抓一个几 GB 的镜像会把内存吃光。 */
const MAX_BODY_BYTES = 4 * 1024 * 1024;

const REQUEST_TIMEOUT_MS = 30_000;

/**
 * 拒绝的 IPv4 段。覆盖私网、回环、链路本地（含云元数据 `169.254.169.254`）、CGNAT、文档段、组播、保留段。
 * 每一行都是 CIDR，改这里就是改策略。
 */
const BLOCKED_IPV4: ReadonlyArray<readonly [string, number]> = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['127.0.0.0', 8],
  ['100.64.0.0', 10],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
];

/** `a.b.c.d` → 无符号 32 位。不合法（段数不对、>255、非数字）返回 `undefined`。 */
export function parseIpv4(value: string): number | undefined {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(value.trim());
  if (!match) return undefined;
  const parts = [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4])];
  if (parts.some((part) => part > 255)) return undefined;
  return parts.reduce((total, part) => total * 256 + part, 0) >>> 0;
}

/**
 * IPv6 文本 → 16 字节。支持 `::` 压缩、内嵌 IPv4（`::ffff:127.0.0.1`）、zone id（`fe80::1%eth0`）
 * 和方括号。注意 WHATWG URL 会把 `::ffff:127.0.0.1` 重新序列化成 `::ffff:7f00:1`，所以内嵌 IPv4
 * 和十六进制分组两种写法都必须认。
 */
export function parseIpv6(raw: string): number[] | undefined {
  let value = raw.trim().toLowerCase();
  if (value.startsWith('[') && value.endsWith(']')) value = value.slice(1, -1);
  const zone = value.indexOf('%');
  if (zone >= 0) value = value.slice(0, zone);
  if (!value.includes(':')) return undefined;

  const halves = value.split('::');
  if (halves.length > 2) return undefined;

  const parseGroups = (text: string): number[] | undefined => {
    if (text === '') return [];
    const groups = text.split(':');
    const bytes: number[] = [];
    for (const [index, group] of groups.entries()) {
      if (index === groups.length - 1 && group.includes('.')) {
        const embedded = parseIpv4(group);
        if (embedded === undefined) return undefined;
        bytes.push((embedded >>> 24) & 0xff, (embedded >>> 16) & 0xff, (embedded >>> 8) & 0xff, embedded & 0xff);
        continue;
      }
      if (!/^[0-9a-f]{1,4}$/.test(group)) return undefined;
      const groupValue = Number.parseInt(group, 16);
      bytes.push((groupValue >>> 8) & 0xff, groupValue & 0xff);
    }
    return bytes;
  };

  const head = parseGroups(halves[0] ?? '');
  if (!head) return undefined;
  if (halves.length === 1) return head.length === 16 ? head : undefined;
  const tail = parseGroups(halves[1] ?? '');
  if (!tail) return undefined;
  const missing = 16 - head.length - tail.length;
  if (missing < 1) return undefined;
  return [...head, ...Array.from({ length: missing }, () => 0), ...tail];
}

/** 把 IPv6 后 4 字节当成 IPv4 字面量。 */
function ipv4FromTail(bytes: number[]): string {
  return bytes.slice(12).join('.');
}

function inIpv4Block(value: number, base: string, prefix: number): boolean {
  const baseValue = parseIpv4(base);
  if (baseValue === undefined) return false;
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return ((value & mask) >>> 0) === ((baseValue & mask) >>> 0);
}

/**
 * 这个 IP 是否在拒绝清单里。既认 IPv4 字面量，也认 IPv6（含 IPv4-mapped / IPv4-compatible）。
 * 不是 IP 的形状一律返回 `false`：那种情况由调用方按主机名规则处理。
 */
export function isBlockedIp(address: string): boolean {
  const trimmed = address.trim();
  const ipv4 = parseIpv4(trimmed);
  if (ipv4 !== undefined) return BLOCKED_IPV4.some(([base, prefix]) => inIpv4Block(ipv4, base, prefix));

  const bytes = parseIpv6(trimmed);
  if (!bytes) return false;
  if (bytes.every((byte) => byte === 0)) return true; // `::` 未指定地址
  if (bytes.slice(0, 15).every((byte) => byte === 0) && bytes[15] === 1) return true; // `::1` 回环
  if ((bytes[0] & 0xfe) === 0xfc) return true; // fc00::/7 唯一本地地址
  if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0x80) return true; // fe80::/10 链路本地
  if (bytes[0] === 0xff) return true; // ff00::/8 组播
  // 64:ff9b::/96 是 NAT64 的 well-known 前缀：在只跑 IPv6 的网段里，它能映射到 IPv4 内网。
  if (bytes[0] === 0x00 && bytes[1] === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b && bytes.slice(4, 12).every((byte) => byte === 0)) {
    return true;
  }
  // IPv4-mapped `::ffff:0:0/96` 与 IPv4-compatible `::/96`：按 IPv4 规则判，否则 `::ffff:127.0.0.1` 是个洞。
  const firstTenAreZero = bytes.slice(0, 10).every((byte) => byte === 0);
  const mapped = firstTenAreZero && bytes[10] === 0xff && bytes[11] === 0xff;
  const compatible = bytes.slice(0, 12).every((byte) => byte === 0);
  if (mapped || compatible) return isBlockedIp(ipv4FromTail(bytes));
  return false;
}

/** 内网名字。末尾的点（`localhost.`）是合法 FQDN 写法，不能因为多了个点就放过。 */
export function isBlockedHostname(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/\.$/, '');
  if (host === '' || host === 'localhost' || host.endsWith('.localhost')) return true;
  return host.endsWith('.local') || host.endsWith('.internal');
}

/** 去掉方括号后，如果这个主机名本身就是 IP 字面量，返回它；否则 `undefined`。 */
export function ipLiteralOf(hostname: string): string | undefined {
  const host = hostname.trim().replace(/^\[/, '').replace(/\]$/, '');
  if (parseIpv4(host) !== undefined) return host;
  if (parseIpv6(host) !== undefined) return host;
  return undefined;
}

export interface LookupAddress {
  address: string;
  family: number;
}

/** 只要求 `all: true` 的解析器：注入点是它，测试不碰真实 DNS。 */
export type Resolver = (
  hostname: string,
  options: { all: true },
  callback: (error: NodeJS.ErrnoException | null, addresses?: LookupAddress[]) => void,
) => void;

const defaultResolver: Resolver = (hostname, options, callback) => {
  dns.lookup(hostname, options, (error, addresses) => {
    callback(error as NodeJS.ErrnoException | null, addresses as LookupAddress[] | undefined);
  });
};

/** 内网目标的错误码：调用方靠它把「拒绝」和「网络坏了」分开，给用户不同的提示。 */
export const PRIVATE_ADDRESS_CODE = 'EPRIVATEADDRESS';

export function privateAddressError(hostname: string, address?: string): NodeJS.ErrnoException {
  const error: NodeJS.ErrnoException = new Error(
    `拒绝抓取内网地址 ${hostname}${address ? `（解析到 ${address}）` : ''}（如确实需要，设置 ${PRIVATE_FETCH_ENV}=1）。`,
  );
  error.code = PRIVATE_ADDRESS_CODE;
  return error;
}

/**
 * 唯一一次解析：拿到全部地址，任一落在拒绝段就整次拒绝；通过时把清单交回连接层。
 * `http.request` 会把它当成 `dns.lookup` 用，所以连接用的地址就是这里判过的地址。
 *
 * `allowPrivate` 必须跟着 `PI_BOT_ALLOW_PRIVATE_FETCH` 一起放行，否则那道口子只能过字面量 IP：
 * 解析到内网的**名字**（`localhost:3000` 这种本机开发场景）仍会死在 lookup 里。
 */
export function createGuardedLookup(
  resolver: Resolver = defaultResolver,
  guard: { allowPrivate?: boolean } = {},
): LookupFunction {
  const allowPrivate = guard.allowPrivate ?? process.env[PRIVATE_FETCH_ENV] === '1';
  const guarded = (hostname: string, options: { all?: boolean; family?: number } | undefined, callback: (...args: any[]) => void): void => {
    resolver(hostname, { all: true }, (error, addresses) => {
      if (error) return callback(error);
      const list = addresses ?? [];
      if (list.length === 0) {
        const missing: NodeJS.ErrnoException = new Error(`DNS 解析 ${hostname} 没有返回任何地址`);
        missing.code = 'ENOTFOUND';
        return callback(missing);
      }
      const blocked = allowPrivate ? undefined : list.find((entry) => isBlockedIp(entry.address));
      if (blocked) return callback(privateAddressError(hostname, blocked.address));
      if (options?.all) return callback(null, list);
      return callback(null, list[0].address, list[0].family);
    });
  };
  return guarded as unknown as LookupFunction;
}

// ------------------------------------------------------------------ transport
// 一层薄封装：只做一次 GET，把状态、Location、正文交回去。重定向由下面的 `guardedFetch` 自己走。
// 用 `node:http(s)` 而不是全局 `fetch`，是因为只有前者的 `lookup` 选项能把解析结果钉到连接上
// （Node 24 的内置 fetch 不接受 `lookup`，外部 undici 的 Agent 也不能给内置 fetch 用）。

export interface HopResponse {
  status: number;
  location?: string;
  contentType: string;
  body: string;
}

export type HopRequest = (url: URL, context: { lookup: LookupFunction; headers: Record<string, string> }) => Promise<HopResponse>;

export function decodeBody(raw: Buffer, contentEncoding: string, maxOutputBytes = MAX_BODY_BYTES): string {
  const encoding = contentEncoding.trim().toLowerCase();
  const options = { maxOutputLength: maxOutputBytes };
  try {
    if (encoding === 'gzip' || encoding === 'x-gzip') return zlib.gunzipSync(raw, options).toString('utf8');
    if (encoding === 'deflate') return zlib.inflateSync(raw, options).toString('utf8');
    if (encoding === 'br') return zlib.brotliDecompressSync(raw, options).toString('utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === 'ERR_BUFFER_TOO_LARGE') {
      throw new Error(`响应解压后超过 ${Math.round(maxOutputBytes / 1024 / 1024)} MB，已中断`);
    }
    // 解压失败也要有东西给模型看：按原字节解 utf8，总比「抓取失败」好。
    return raw.toString('utf8');
  }
  return raw.toString('utf8');
}

export const httpHopRequest: HopRequest = (url, { lookup, headers }) =>
  new Promise<HopResponse>((resolve, reject) => {
    const transport = url.protocol === 'https:' ? https : http;
    const request = transport.request(url, { method: 'GET', headers, lookup, timeout: REQUEST_TIMEOUT_MS }, (response) => {
      const chunks: Buffer[] = [];
      let size = 0;
      let overflow = false;
      response.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
          overflow = true;
          request.destroy(new Error(`响应超过 ${Math.round(MAX_BODY_BYTES / 1024 / 1024)} MB，已中断`));
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => {
        if (overflow) return;
        let body: string;
        try {
          body = decodeBody(Buffer.concat(chunks), String(response.headers['content-encoding'] ?? ''));
        } catch (err) {
          reject(err);
          return;
        }
        resolve({
          status: response.statusCode ?? 0,
          location: typeof response.headers.location === 'string' ? response.headers.location : undefined,
          contentType: String(response.headers['content-type'] ?? ''),
          body,
        });
      });
      response.on('error', reject);
    });
    request.on('timeout', () => {
      request.destroy(new Error(`请求超时（${REQUEST_TIMEOUT_MS / 1000} 秒）`));
    });
    request.on('error', reject);
    request.end();
  });

export interface GuardedFetchOptions {
  /** 注入点：默认是 `createGuardedLookup()`（真实 DNS + 网段判定）。 */
  lookup?: LookupFunction;
  /** 注入点：默认走 `node:http(s)`。测试给假实现就不碰网络。 */
  request?: HopRequest;
  maxHops?: number;
  allowPrivate?: boolean;
  /** 额外的请求头，覆盖同名默认值（UA 由调用方决定）。 */
  headers?: Record<string, string>;
}

export type GuardedFetchResult =
  | { ok: true; url: string; status: number; contentType: string; body: string; hops: number }
  | { ok: false; kind: 'private' | 'http' | 'network'; message: string };

/** 默认请求头。`Accept-Encoding: identity` 是为了少写一条解压路径（真压缩了也能解，见 `decodeBody`）。 */
const REQUEST_HEADERS: Record<string, string> = {
  Accept: 'text/html,text/plain,*/*',
  'Accept-Encoding': 'identity',
};

/**
 * 抓一次 URL，自己跟重定向，每一跳都重新判目标。返回正文，不返回重定向的中间正文。
 * 失败分成三类：`private`（被防护拦下）、`http`（对端状态码/重定向有问题）、`network`（连不上、超时）。
 */
export async function guardedFetch(target: string, options: GuardedFetchOptions = {}): Promise<GuardedFetchResult> {
  const allowPrivate = options.allowPrivate ?? process.env[PRIVATE_FETCH_ENV] === '1';
  const lookup = options.lookup ?? createGuardedLookup(undefined, { allowPrivate });
  const request = options.request ?? httpHopRequest;
  const maxHops = options.maxHops ?? DEFAULT_MAX_HOPS;

  let current = target;
  for (let hops = 0; ; hops += 1) {
    let url: URL;
    try {
      url = new URL(current);
    } catch {
      return { ok: false, kind: 'http', message: 'invalid url' };
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return { ok: false, kind: 'http', message: 'url must start with http:// or https://' };
    }
    if (!allowPrivate) {
      const literal = ipLiteralOf(url.hostname);
      if (literal !== undefined) {
        if (isBlockedIp(literal)) return { ok: false, kind: 'private', message: privateAddressError(literal).message };
      } else if (isBlockedHostname(url.hostname)) {
        return { ok: false, kind: 'private', message: privateAddressError(url.hostname.toLowerCase().replace(/\.$/, '')).message };
      }
    }

    let hop: HopResponse;
    try {
      hop = await request(url, { lookup, headers: { ...REQUEST_HEADERS, ...options.headers } as Record<string, string> });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, kind: code === PRIVATE_ADDRESS_CODE ? 'private' : 'network', message };
    }

    if (hop.status >= 300 && hop.status < 400) {
      if (!hop.location) return { ok: false, kind: 'http', message: `重定向缺少 Location（HTTP ${hop.status}）` };
      if (hops >= maxHops) return { ok: false, kind: 'http', message: `重定向超过 ${maxHops} 跳` };
      // 相对 Location 也要按当前 URL 解析；下一轮循环会重新判主机名和 IP。
      current = new URL(hop.location, url).href;
      continue;
    }
    if (hop.status < 200 || hop.status >= 300) return { ok: false, kind: 'http', message: `HTTP ${hop.status}` };
    return { ok: true, url: url.href, status: hop.status, contentType: hop.contentType, body: hop.body, hops };
  }
}
