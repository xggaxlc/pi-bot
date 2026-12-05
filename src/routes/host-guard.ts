// Host 白名单闸门（G-1a，D185）：挂在 app 层、所有路由之前，静态资源与 `/api/*` 都过（`/health` 豁免）。
//
// 为什么还要这一道：DNS rebinding 的攻击页把域名先解析到攻击者、再解析到本机，此时**页面与目标是同源** ——
// `Origin` 与 `Host` 都是攻击者的域名，D132 的写请求闸门（比 Origin 与 Host 是否一致）看不出异常；而 GET
// （含 `/api/events`）本来就不经过那道闸门。唯一挡得住的是「Host 必须是本机自己的名字」。
//
// 口径：
// 1. **IP 字面量一律放行**（IPv4 / IPv6，带端口、带方括号都行）：rebinding 必须借一个域名，地址就是 IP 的
//    请求不可能是 rebinding；生产 / 局域网 / Tailscale 都是用 IP 直连的（C9-3：监听地址不变）。
// 2. **名字只认本机自己的名字**：`os.hostname()` 的短名、系统解析出的 FQDN、短名 + `.local`（mDNS，macOS 的
//    Bonjour 名），以及 `localhost`。不认任何网段，也不认没配过的域名。
// 3. `PI_BOT_ALLOWED_HOSTS`（逗号分隔，可带端口）追加。两边规范化后比较：小写、去端口、去 FQDN 末尾的点。
// 4. 命中不了 → **421**（Misdirected Request），响应体带当前放行清单与「怎么加」，让人照着做。
// 5. 没有 `Host` 头时放行：HTTP/1.1 与 HTTP/2 的真实请求一定带 Host（或 `:authority`），只有进程内
//    `app.request()`（测试）和手工 HTTP/1.0 客户端才会缺 —— rebinding 造不出这种请求。
import child_process from 'node:child_process';
import net from 'node:net';
import os from 'node:os';
import type { MiddlewareHandler } from 'hono';
import { createLogger } from '../log.js';

const log = createLogger('host-guard');

/**
 * 豁免路径。`/health` 是探活与升级流水线的入口（`runUpgrade()` 的 `waitForHealth` 走 `127.0.0.1`，外部监控
 * 却可能用任何名字访问），`/healthz` 是同一个 router 的别名。这一段正文里没有路径 / pid，也没有能改状态的
 * 动作，豁免不会漏出东西；不豁免反而会让「监控用域名、升级用 127.0.0.1」这种组合出现一半红一半绿。
 */
export const HOST_GUARD_EXEMPT_PATHS: readonly string[] = ['/health', '/healthz'];

/** Host 头里的杂质：空白、路径、userinfo、查询串、片段。带这些的不是主机名。 */
const HOST_JUNK = /[\s/\\@?#]/;

export interface HostGuardOptions {
  /** `PI_BOT_ALLOWED_HOSTS` 解析后的额外名字（可带端口，进来会再规范化一次）。 */
  allowedHosts?: readonly string[];
  /** 默认集合；不传就用 `defaultAllowedHosts()`。测试里注入固定值，避免依赖跑测试那台机器。 */
  defaults?: readonly string[];
  /** 豁免路径，默认 `HOST_GUARD_EXEMPT_PATHS`。 */
  exemptPaths?: readonly string[];
}

/**
 * 把 Host 头或白名单项规范化成「可比较的名字」：小写、去端口、去 FQDN 末尾的点。
 * IPv6 保留方括号（`[::1]`），因为 URL 就是这么给回来的；判断 IP 时再剥。
 * 带路径 / userinfo / 空白等杂质的返回 `null`（宁可不认，也不要按前缀放行）。
 */
export function normalizeHostToken(raw: string): string | null {
  const value = raw.trim();
  if (!value || HOST_JUNK.test(value)) return null;
  let host: string;
  try {
    host = new URL(`http://${value}`).hostname.toLowerCase();
  } catch {
    return null;
  }
  return host.endsWith('.') ? host.slice(0, -1) : host;
}

function isIpLiteral(host: string): boolean {
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  return net.isIP(bare) !== 0;
}

/**
 * 解析 `PI_BOT_ALLOWED_HOSTS`：**只按逗号分隔**（每项自己 trim），可带端口；非法项告警后跳过。
 * 不再按空白拆分：那样 `PI_BOT_ALLOWED_HOSTS="my host"` 会被拆成 `my` 与 `host` 两个名字悄悄放行，
 * 而写错的人以为放行的是「my host」。
 */
export function parseAllowedHosts(raw: string | undefined): string[] {
  if (!raw) return [];
  const out: string[] = [];
  for (const item of raw.split(',')) {
    const value = item.trim();
    if (!value) continue;
    const normalized = normalizeHostToken(value);
    if (normalized) out.push(normalized);
    else log.warn(`PI_BOT_ALLOWED_HOSTS 忽略非法项：${value}`);
  }
  return out;
}

/**
 * 本机 FQDN：`os.hostname()` 已经带点就直接用；否则问系统（`hostname -f`，再退到 `hostname -d` 拼一次）。
 * 拿不到就返回 `null`（只用短名），**不抛** —— 解析失败不该让服务起不来，也不该让每个请求都去 spawn。
 */
export function resolveSystemFqdn(hostname: string): string | null {
  const short = normalizeHostToken(hostname);
  if (!short) return null;
  if (short.includes('.')) return short; // macOS 常见 `xxx.local`：系统给的已经是限定名

  const run = (flag: string): string => {
    try {
      return child_process
        .execFileSync('hostname', [flag], {
          encoding: 'utf8',
          timeout: 2000,
          stdio: ['ignore', 'pipe', 'ignore'],
          windowsHide: true,
        })
        .trim();
    } catch {
      return ''; // 没有这个 flag、或系统解析失败：只用短名
    }
  };

  const full = normalizeHostToken(run('-f'));
  if (full && full !== short) return full;
  const domain = run('-d').replace(/^\.+|\.+$/g, '');
  if (domain) return normalizeHostToken(`${short}.${domain}`);
  return null;
}

export interface DefaultHostsInput {
  /** 默认取 `os.hostname()`。 */
  hostname?: string;
  /** `undefined` = 按系统解析；`null` = 明确不要 FQDN（测试用）。 */
  fqdn?: string | null;
}

/**
 * 默认放行集合：本机短名、FQDN、短名 + `.local`、`localhost`。**必须含 hostname 与它的 FQDN** ——
 * 生产机在 tailnet 里，用户可能用 MagicDNS 名访问 UI，只放行 IP 会让升级后直接 421。
 */
export function resolveDefaultAllowedHosts(input: DefaultHostsInput = {}): string[] {
  const hostname = input.hostname ?? os.hostname();
  const names = new Set<string>();
  const short = normalizeHostToken(hostname);
  if (short) {
    names.add(short);
    const label = short.split('.')[0];
    if (label) {
      names.add(label);
      // mDNS：`http://<名>.local:3210` 是同一条机器在 Bonjour 里的名字，攻击者拿不到。
      names.add(`${label}.local`);
    }
  }
  const fqdn = 'fqdn' in input ? input.fqdn : resolveSystemFqdn(hostname);
  const normalizedFqdn = fqdn ? normalizeHostToken(fqdn) : null;
  if (normalizedFqdn) names.add(normalizedFqdn);
  names.add('localhost');
  return [...names];
}

let cachedDefaults: readonly string[] | undefined;

/** 进程内算一次（要 spawn `hostname`），之后的每个请求只查集合。 */
export function defaultAllowedHosts(): readonly string[] {
  cachedDefaults ??= resolveDefaultAllowedHosts();
  return cachedDefaults;
}

export function toAllowedHostSet(...groups: ReadonlyArray<readonly string[] | undefined>): Set<string> {
  const set = new Set<string>();
  for (const group of groups) {
    for (const item of group ?? []) {
      const host = normalizeHostToken(item);
      if (host) set.add(host);
    }
  }
  return set;
}

/** 命中判定：IP 字面量直接放行，其余必须在集合里。 */
export function isHostAllowed(rawHost: string, allowed: ReadonlySet<string>): boolean {
  const host = normalizeHostToken(rawHost);
  if (!host) return false;
  return isIpLiteral(host) || allowed.has(host);
}

export type HostHeaderCheckResult =
  | { ok: true }
  | { ok: false; host: string; allowedHosts: string[] };

/**
 * 校验 HTTP/WS 请求的 Host 头是否在允许集合内；缺失 Host 头时放行（与 HTTP 中间件口径一致）。
 */
export function verifyHostHeader(rawHost: string | undefined, allowed: ReadonlySet<string>): HostHeaderCheckResult {
  // 没有 Host 头：见文件头第 5 条，不是浏览器能造出来的请求。
  if (rawHost === undefined) return { ok: true };
  if (isHostAllowed(rawHost, allowed)) return { ok: true };
  return { ok: false, host: rawHost, allowedHosts: [...allowed].sort() };
}

export function hostGuard(options: HostGuardOptions = {}): MiddlewareHandler {
  const allowed = toAllowedHostSet(options.defaults ?? defaultAllowedHosts(), options.allowedHosts);
  const exempt = new Set(options.exemptPaths ?? HOST_GUARD_EXEMPT_PATHS);

  return async (c, next) => {
    if (exempt.has(c.req.path)) return next();

    const check = verifyHostHeader(c.req.header('host'), allowed);
    if (check.ok) return next();

    log.warn(`Host 不在允许列表（${c.req.method} ${c.req.path}）：${check.host}`);
    return c.json(
      {
        error: `Host 不在允许列表里：${check.host}`,
        code: 'host_not_allowed',
        host: check.host,
        allowedHosts: check.allowedHosts,
        hint:
          `当前允许：${check.allowedHosts.join('、')}（用 IP 直连一律放行）。` +
          '如果你是用域名访问，把域名加进 PI_BOT_ALLOWED_HOSTS 后重启 pi-bot，' +
          '例如 PI_BOT_ALLOWED_HOSTS=bot.example.ts.net,my-mac.local（逗号分隔，可带端口，比较时忽略端口与大小写）。',
      },
      421,
    );
  };
}
