import { execFileSync } from 'node:child_process';
import { CC_REMOTE_ASSETS, type CcRemoteAssetSpec } from '../shared/constants.js';
import type { PlatformInfo } from '../shared/types.js';

export interface DetectPlatformOptions {
  platform?: NodeJS.Platform;
  arch?: string;
  assets?: Readonly<Record<string, CcRemoteAssetSpec>>;
  runSysctl?: () => string;
}

function defaultRunSysctl(): string {
  try {
    return execFileSync('sysctl', ['-n', 'sysctl.proc_translated'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
    });
  } catch {
    return '';
  }
}

/**
 * Matches `cc-remote`'s `installer.sh`: detect OS/arch and transparently map
 * Intel-emulated Node running under Rosetta 2 on Apple Silicon back to `arm64`.
 */
export function detectHostPlatform(opts: DetectPlatformOptions = {}): PlatformInfo {
  const os = opts.platform ?? process.platform;
  const rawArch = opts.arch ?? process.arch;
  const assets = opts.assets ?? CC_REMOTE_ASSETS;

  let normalizedArch = rawArch === 'amd64' ? 'x64' : rawArch === 'aarch64' ? 'arm64' : rawArch;
  let translatedFromRosetta = false;

  if (os === 'darwin' && normalizedArch === 'x64') {
    const out = (opts.runSysctl ?? defaultRunSysctl)().trim();
    if (out === '1') {
      normalizedArch = 'arm64';
      translatedFromRosetta = true;
    }
  }

  const key = `${os}-${normalizedArch}`;
  const asset = assets[key];
  if (!asset) {
    return { os, arch: normalizedArch, translatedFromRosetta, supported: false };
  }

  return {
    os,
    arch: normalizedArch,
    translatedFromRosetta,
    supported: true,
    assetName: asset.assetName,
    binaryName: asset.binaryName,
    expectedSha256: asset.sha256,
    expectedBytes: asset.expectedBytes,
  };
}
