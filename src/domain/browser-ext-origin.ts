/**
 * 浏览器扩展连接来源判定（只用于设置页展示，不参与鉴权与路由）。
 *
 * 中继在 WebSocket upgrade 时拿到对端地址，这里负责把 Node 的
 * `socket.remoteAddress` 归一化并派生「本机 / 远程」；远程机器名匹配沿用
 * 现有 environments 注册信息里的 host。
 */

export type BrowserExtConnectionOrigin = 'local' | 'remote';

export interface BrowserExtRemoteMachine {
  name: string;
  host: string;
}

function stripBrackets(value: string): string {
  return value.startsWith('[') && value.endsWith(']') ? value.slice(1, -1) : value;
}

/** 归一化对端地址：IPv4-mapped IPv6（`::ffff:127.0.0.1`）还原成 IPv4，统一小写。 */
export function normalizeBrowserExtPeerAddress(raw: string | null | undefined): string | undefined {
  let address = stripBrackets((raw ?? '').trim());
  if (!address) return undefined;
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address);
  if (mapped) address = mapped[1]!;
  return address.toLowerCase();
}

/** loopback 判定：IPv4 `127.0.0.0/8`、IPv6 `::1`（含完整写法）。 */
export function isBrowserExtLoopbackAddress(address: string | null | undefined): boolean {
  const normalized = normalizeBrowserExtPeerAddress(address);
  if (!normalized) return false;
  if (normalized === '::1' || /^(0:){7}1$/.test(normalized)) return true;
  return normalized.startsWith('127.');
}

/** 由对端地址派生来源；没有地址时返回 undefined（未连接资产不展示来源）。 */
export function browserExtConnectionOrigin(
  address: string | null | undefined,
): BrowserExtConnectionOrigin | undefined {
  const normalized = normalizeBrowserExtPeerAddress(address);
  if (!normalized) return undefined;
  return isBrowserExtLoopbackAddress(normalized) ? 'local' : 'remote';
}

/** 远程地址命中已注册机器时返回机器名；只做字面 host 匹配，不做 DNS 反查。 */
export function matchBrowserExtRemoteMachine(
  address: string | null | undefined,
  machines: readonly BrowserExtRemoteMachine[],
): string | undefined {
  const normalized = normalizeBrowserExtPeerAddress(address);
  if (!normalized) return undefined;
  const hit = machines.find(
    (machine) => normalizeBrowserExtPeerAddress(machine.host) === normalized,
  );
  return hit?.name;
}
