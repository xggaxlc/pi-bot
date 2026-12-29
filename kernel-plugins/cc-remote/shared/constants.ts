export const CC_REMOTE_PLUGIN_ID = 'cc-remote';
export const CC_REMOTE_AGENT_ID = 'cc-remote';
export const CC_REMOTE_REPO = 'beansmile/cc-remote';
export const CC_REMOTE_VERSION = 'v0.2.1-beansmile.2';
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
 * https://github.com/beansmile/cc-remote/releases/tag/v0.2.1-beansmile.2
 */
export const CC_REMOTE_ASSETS: Readonly<Record<string, CcRemoteAssetSpec>> = {
  'linux-x64': {
    os: 'linux',
    arch: 'x64',
    assetName: 'cc-remote-linux-x64',
    binaryName: 'cc-remote',
    sha256: 'fb63a2b4a106cf7abdbb18333723e6a2afd3778cb7bf8b1e6ca51c5efa474017',
    expectedBytes: 163_498_512,
  },
  'linux-arm64': {
    os: 'linux',
    arch: 'arm64',
    assetName: 'cc-remote-linux-arm64',
    binaryName: 'cc-remote',
    sha256: '8e6f08065b96d3827c23a0169c4dee6d27861d1988cd23a21ac235d0db5347ca',
    expectedBytes: 146_918_832,
  },
  'darwin-arm64': {
    os: 'darwin',
    arch: 'arm64',
    assetName: 'cc-remote-darwin-arm64',
    binaryName: 'cc-remote',
    sha256: 'a499c04a88a86be349b544e02ff603945437c07fddd3ce7c82f1435736d437ad',
    expectedBytes: 141_857_874,
  },
  'darwin-x64': {
    os: 'darwin',
    arch: 'x64',
    assetName: 'cc-remote-darwin-x64',
    binaryName: 'cc-remote',
    sha256: '2f67da9f334239125558e742d76a70a50c3e905f3bd06322e1705195d16c12b6',
    expectedBytes: 153_059_856,
  },
  'win32-x64': {
    os: 'win32',
    arch: 'x64',
    assetName: 'cc-remote-windows-x64.exe',
    binaryName: 'cc-remote.exe',
    sha256: 'fa12f7b56351f9e5baab773be678860886b806bb99886a28d3419fcff98eb169',
    expectedBytes: 164_906_496,
  },
  'win32-arm64': {
    os: 'win32',
    arch: 'arm64',
    assetName: 'cc-remote-windows-arm64.exe',
    binaryName: 'cc-remote.exe',
    sha256: '76cdf876e16aee9101a843e02a652e87a8a3d49803517b167514b9d538f21fe4',
    expectedBytes: 151_449_088,
  },
};
