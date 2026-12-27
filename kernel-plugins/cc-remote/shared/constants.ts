export const CC_REMOTE_PLUGIN_ID = 'cc-remote';
export const CC_REMOTE_AGENT_ID = 'cc-remote';
export const CC_REMOTE_REPO = 'beansmile/cc-remote';
export const CC_REMOTE_VERSION = 'v0.2.1-beansmile.1';
export const CC_REMOTE_RELEASE_BASE_URL =
  `https://github.com/${CC_REMOTE_REPO}/releases/download/${CC_REMOTE_VERSION}`;

export const CC_REMOTE_DOCTOR_TIMEOUT_MS = 45_000;
export const CC_REMOTE_AUTH_STATUS_TIMEOUT_MS = 10_000;
export const CC_REMOTE_INSTALL_TIMEOUT_MS = 10 * 60_000;
export const CC_REMOTE_MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024;
export const CC_REMOTE_MAX_OUTPUT_CHARS = 16 * 1024;

export interface CcRemoteAssetSpec {
  readonly os: 'linux' | 'darwin' | 'win32';
  readonly arch: 'x64' | 'arm64';
  readonly assetName: string;
  readonly binaryName: string;
  readonly sha256: string;
  readonly expectedBytes: number;
}

/**
 * SHA-256 digests copied verbatim from `SHA256SUMS` of
 * https://github.com/beansmile/cc-remote/releases/tag/v0.2.1-beansmile.1
 */
export const CC_REMOTE_ASSETS: Readonly<Record<string, CcRemoteAssetSpec>> = {
  'linux-x64': {
    os: 'linux',
    arch: 'x64',
    assetName: 'cc-remote-linux-x64',
    binaryName: 'cc-remote',
    sha256: '4373c72a0391470946cf59f75413cb3a1ade8f21d6b9f6a3076708b8aa9724d1',
    expectedBytes: 163_498_512,
  },
  'linux-arm64': {
    os: 'linux',
    arch: 'arm64',
    assetName: 'cc-remote-linux-arm64',
    binaryName: 'cc-remote',
    sha256: '80ecb59b5c79d3a089960f6fc2ead354dda45bd8def2ba07234d340f6aac53af',
    expectedBytes: 146_918_832,
  },
  'darwin-arm64': {
    os: 'darwin',
    arch: 'arm64',
    assetName: 'cc-remote-darwin-arm64',
    binaryName: 'cc-remote',
    sha256: '89d98fbc5839dc9ce5e9f3ed44a6c0753cb3b3847e582109d081c584db02a10b',
    expectedBytes: 141_857_874,
  },
  'darwin-x64': {
    os: 'darwin',
    arch: 'x64',
    assetName: 'cc-remote-darwin-x64',
    binaryName: 'cc-remote',
    sha256: '5045f9cdd3adbcdd10ce54f20a262a508aa654905787a5b6c33f4800b1e1ec42',
    expectedBytes: 153_059_856,
  },
  'win32-x64': {
    os: 'win32',
    arch: 'x64',
    assetName: 'cc-remote-windows-x64.exe',
    binaryName: 'cc-remote.exe',
    sha256: 'dded23a02f7ddbd8b96c92096ded91c1fb15a3c11dbfedaf3382dee40f24402f',
    expectedBytes: 164_906_496,
  },
  'win32-arm64': {
    os: 'win32',
    arch: 'arm64',
    assetName: 'cc-remote-windows-arm64.exe',
    binaryName: 'cc-remote.exe',
    sha256: '26f30fe2bbe73335884c1759ffda1e04a7897c42ffe0304f70549226fe425dd2',
    expectedBytes: 151_449_088,
  },
};
