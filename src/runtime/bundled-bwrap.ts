import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 自带的静态 bwrap（D233 补充）：`vendor/bwrap/linux-{x64,arm64}/bwrap`，由 `scripts/build-bwrap.sh` 可复现地编出来、
 * 直接入库（网页升级只做 `git fetch` + `merge --ff-only`，lockfile 不变就不跑 `npm ci`，安装时下载的方案在升级时
 * 不会触发）。
 *
 * 只在系统 PATH 里没有能用的 `bwrap` 时才用它（Ubuntu 的 AppArmor 例外是按 `/usr/bin/bwrap` 这个路径给的，系统那份
 * 优先）。用之前、以及**每条命令执行前**都对下面钉死的 SHA256 校验一次：不对就不用；没有执行位就补上。
 *
 * 哈希写在源码里而不是只读 `SHA256SUMS`：两份要一起被改才能骗过；`test/bundled-bwrap.test.ts` 保证二者一致。
 * 目录本身还在硬禁区里（`protectedZones`），Bot 的工具读写不到，沙箱里也被遮掉。
 */
export const BUNDLED_BWRAP_VERSION = '0.13.1';

export const BUNDLED_BWRAP_SHA256: Readonly<Record<BundledArch, string>> = {
  x64: '8e1342d0d69f18c71ff006a9d71bba2fe3221dc7e5c91e275855c3cf03439078',
  arm64: '22e90d0b3ab074436e7791e192c6f9c35b1f6e302765eef53dbddbf477e7244e',
};

export type BundledArch = 'x64' | 'arm64';

/** 包根：`src/runtime/` 往上两层（tsx 直接跑源码，`import.meta.url` 就是这个文件）。 */
export function packageRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
}

/** `vendor/bwrap/`：整个目录在硬禁区里。 */
export function bundledBwrapDir(root: string = packageRoot()): string {
  return path.join(root, 'vendor', 'bwrap');
}

export function bundledArch(arch: string = process.arch): BundledArch | undefined {
  return arch === 'x64' || arch === 'arm64' ? arch : undefined;
}

/** 本机架构对应的自带二进制路径；架构不支持时 `undefined`。不检查存不存在。 */
export function bundledBwrapPath(arch: string = process.arch, root: string = packageRoot()): string | undefined {
  const which = bundledArch(arch);
  return which ? path.join(bundledBwrapDir(root), `linux-${which}`, 'bwrap') : undefined;
}

export type BundledCheck = { readonly ok: true } | { readonly ok: false; readonly reason: string; readonly missing?: boolean };

/**
 * 校验自带二进制：存在、是普通文件、SHA256 对得上；没有执行位就 `chmod 0755`（zip 包、某些拷贝方式会丢执行位）。
 * 150KB 左右，一次哈希不到 1 毫秒，所以每条命令前都调。
 */
export function verifyBundledBwrap(file: string, arch: string = process.arch, expected: Readonly<Record<string, string>> = BUNDLED_BWRAP_SHA256): BundledCheck {
  const which = bundledArch(arch);
  const want = which ? expected[which] : undefined;
  if (!want) return { ok: false, reason: `没有 ${arch} 架构的自带 bwrap`, missing: true };
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(file);
  } catch {
    return { ok: false, reason: '自带 bwrap 不存在（vendor/bwrap 缺文件）', missing: true };
  }
  if (!stat.isFile()) return { ok: false, reason: '自带 bwrap 不是普通文件（可能被换成了链接）' };
  const got = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  if (got !== want) return { ok: false, reason: `自带 bwrap 的 SHA256 不对（期望 ${want.slice(0, 12)}…，实际 ${got.slice(0, 12)}…），拒绝使用` };
  if ((stat.mode & 0o111) !== 0o111) {
    try {
      fs.chmodSync(file, 0o755);
    } catch (error) {
      return { ok: false, reason: `自带 bwrap 没有执行权限，补权限失败：${error instanceof Error ? error.message : String(error)}` };
    }
  }
  return { ok: true };
}
