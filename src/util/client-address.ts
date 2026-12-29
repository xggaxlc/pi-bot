/** 回环地址（含 IPv4-mapped IPv6）：只有这种对端才可能是本机反代。 */
export function isLoopbackAddress(address: string): boolean {
  const normalized = address.toLowerCase();
  if (normalized === '::1' || normalized === 'localhost') return true;
  if (normalized.startsWith('::ffff:')) return isLoopbackAddress(normalized.slice('::ffff:'.length));
  return normalized.startsWith('127.');
}

/**
 * 从 `x-forwarded-for` 取客户端地址：从右往左，跳过本机反代自己的回环地址，取第一个其它地址。
 *
 * 反代通常把真实对端**追加**在末尾，左边的内容由客户端随便写；取首段等于让客户端自报来源，
 * 换一个假地址就绕过限流，写 `127.0.0.1` 就冒充本机。
 * 代价：本机反代前面还有一层远端代理、且本机反代没有还原客户端地址时，得到的是那层代理的地址。
 *
 * 全是回环地址时返回回环地址；头缺失或为空返回 `undefined`。
 */
export function forwardedClientAddress(forwardedFor: string | undefined): string | undefined {
  const hops = (forwardedFor ?? '')
    .split(',')
    .map((hop) => hop.trim())
    .filter(Boolean)
    .reverse();
  return hops.find((hop) => !isLoopbackAddress(hop)) ?? hops[0];
}
