export const CC_REMOTE_PLUGIN_ID = 'cc-remote';
export const CC_REMOTE_AGENT_ID = 'cc-remote';
export const CC_REMOTE_REPO = 'beansmile/cc-remote';
export const CC_REMOTE_VERSION = 'v0.2.1-beansmile.3';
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
 * https://github.com/beansmile/cc-remote/releases/tag/v0.2.1-beansmile.3
 */
export const CC_REMOTE_ASSETS: Readonly<Record<string, CcRemoteAssetSpec>> = {
  'linux-x64': {
    os: 'linux',
    arch: 'x64',
    assetName: 'cc-remote-linux-x64',
    binaryName: 'cc-remote',
    sha256: '64bed7f4240d138a59cb906b38e96ac5e744337d6c3c532786a405f0887843f6',
    expectedBytes: 163_867_152,
  },
  'linux-arm64': {
    os: 'linux',
    arch: 'arm64',
    assetName: 'cc-remote-linux-arm64',
    binaryName: 'cc-remote',
    sha256: '348b112dfd71ef2621be0d687bc61dafaa716a7c8940367e849755c2e4b492e3',
    expectedBytes: 147_312_048,
  },
  'darwin-arm64': {
    os: 'darwin',
    arch: 'arm64',
    assetName: 'cc-remote-darwin-arm64',
    binaryName: 'cc-remote',
    sha256: 'bd24fdb1e9e032181c8250950014b3e2b9e763773e30189e1f148ee5358b3f93',
    expectedBytes: 142_237_650,
  },
  'darwin-x64': {
    os: 'darwin',
    arch: 'x64',
    assetName: 'cc-remote-darwin-x64',
    binaryName: 'cc-remote',
    sha256: 'a6b34f010c420a51d3f701da3a133c2252d1293de6d09a1bc1f9e46c76d1e41b',
    expectedBytes: 153_436_688,
  },
  'win32-x64': {
    os: 'win32',
    arch: 'x64',
    assetName: 'cc-remote-windows-x64.exe',
    binaryName: 'cc-remote.exe',
    sha256: '9572a4f3bc57354ef6dc84d36df087fc9fbe66ca73d5644dc71bd46d39140860',
    expectedBytes: 165_273_088,
  },
  'win32-arm64': {
    os: 'win32',
    arch: 'arm64',
    assetName: 'cc-remote-windows-arm64.exe',
    binaryName: 'cc-remote.exe',
    sha256: '4f298ee005cd8dd50fb6b3f30636aa83dbeba2b0f4d498fe8f39a276fae0a32d',
    expectedBytes: 151_815_680,
  },
};
