import path from 'node:path';
import { PATHS } from '../config.js';
import { isPosixPathInside, realpathIfExists } from './path-normalize.js';

/**
 * Sensitive file/path matching rules for `RiskClassifier`.
 * Remote file tools (`remote_read` / `remote_edit` / `remote_write` / `remote_grep` / `remote_glob`)
 * use their own narrower secret list (`REMOTE_FILE_SECRET_RULES` / `matchRemoteFileSecretPath`).
 */
export interface SensitivePathRule {
  readonly label: string;
  readonly re: RegExp;
}

export const SENSITIVE_PATH_RULES: readonly SensitivePathRule[] = [
  { label: 'SSH private key or config', re: /(?:^|[\\/])\.ssh(?:[\\/]|$)|\bid_(?:rsa|ed25519|ecdsa|dsa)\b/i },
  { label: 'system shadow/sudoers file', re: /^\/etc\/(?:shadow|gshadow|sudoers(?:\.d\/.*)?)$/i },
  { label: 'cloud credentials (.aws/.kube/.gnupg)', re: /(?:^|[\\/])\.(?:aws|gnupg|kube)(?:[\\/]|$)/i },
  { label: 'package/net credentials (.netrc/.npmrc)', re: /(?:^|[\\/])\.(?:netrc|npmrc|pypirc|docker\/config\.json)$/i },
  {
    label: 'environment secret file (.env)',
    re: /(?:^|[\\/])\.env(?:\.(?!example$|sample$|template$)[a-z0-9._-]+)?$/i,
  },
  { label: 'private key/certificate material', re: /\.(?:pem|key|p12|pfx)$/i },
  { label: 'git credentials (.git-credentials)', re: /(?:^|[\\/])\.git-credentials(?:[\\/]|$)/i },
  { label: 'pi-bot secrets (.pi-bot/secrets)', re: /(?:^|[\\/])\.pi-bot[\\/]secrets(?:[\\/]|$)/i },
  { label: 'pi-bot password file (auth.password)', re: /(?:^|[\\/])auth\.password$/i },
];

export interface RemoteFileSecretHit {
  readonly displayName: string;
  readonly label: string;
  readonly why: string;
  readonly reason: string;
}

export interface RemoteFileSecretRule {
  readonly label: string;
  readonly why: string;
  readonly match: (cleanedPosixPath: string) => string | undefined;
}

const SSH_PRIVATE_KEY_EXACT_RE = /^id_(?:rsa|ed25519|ecdsa|dsa)$/i;
const SSH_PRIVATE_KEY_VARIANT_RE = /^id_(?:rsa|ed25519|ecdsa|dsa)(?:[._-].*)?$/i;

function matchSshPrivateKeySegment(cleaned: string): string | undefined {
  const normalized = path.posix.normalize(cleaned);
  const segments = normalized.split('/').filter(Boolean);
  if (segments.length === 0) return undefined;
  const fileName = segments[segments.length - 1]!;
  if (fileName.toLowerCase().endsWith('.pub')) return undefined;
  const insideSshDir = segments.slice(0, -1).some((segment) => segment.toLowerCase() === '.ssh');
  const pattern = insideSshDir ? SSH_PRIVATE_KEY_VARIANT_RE : SSH_PRIVATE_KEY_EXACT_RE;
  return pattern.test(fileName) ? fileName : undefined;
}

/**
 * Dedicated secret-only rules for `remote_read` / `remote_edit` / `remote_write` / `remote_grep` / `remote_glob`.
 * Intentionally separate from `SENSITIVE_PATH_RULES` so `RiskClassifier` keeps flagging `.env`, `.npmrc`, etc.,
 * while remote file tools only reject definite credential/private-key files.
 */
export const REMOTE_FILE_SECRET_RULES: readonly RemoteFileSecretRule[] = [
  {
    label: 'SSH 私钥',
    why: '远程文件工具不读写私钥',
    match: matchSshPrivateKeySegment,
  },
  {
    label: 'GPG 私钥目录（.gnupg/private-keys-v1.d/）',
    why: '远程文件工具不读写 GPG 私钥',
    match: (cleaned) => (/(?:^|\/)\.gnupg\/private-keys-v1\.d(?:\/|$)/i.test(cleaned) ? '.gnupg/private-keys-v1.d/' : undefined),
  },
  {
    label: 'GPG 私钥环（.gnupg/secring.gpg）',
    why: '远程文件工具不读写 GPG 私钥',
    match: (cleaned) => (/(?:^|\/)\.gnupg\/secring\.gpg$/i.test(cleaned) ? '.gnupg/secring.gpg' : undefined),
  },
  {
    label: 'Git 凭据文件（.git-credentials）',
    why: '远程文件工具不读写保存的认证凭据',
    match: (cleaned) => (/(?:^|\/)\.git-credentials(?:\/|$)/i.test(cleaned) ? '.git-credentials' : undefined),
  },
  {
    label: '网络凭据文件（.netrc）',
    why: '远程文件工具不读写保存的认证凭据',
    match: (cleaned) => (/(?:^|\/)\.netrc(?:\/|$)/i.test(cleaned) ? '.netrc' : undefined),
  },
  {
    label: 'AWS 凭据文件（.aws/credentials）',
    why: '远程文件工具不读写保存的云认证凭据',
    match: (cleaned) => (/(?:^|\/)\.aws\/credentials(?:\/|$)/i.test(cleaned) ? '.aws/credentials' : undefined),
  },
  {
    label: '系统密码哈希文件（/etc/shadow 或 /etc/gshadow）',
    why: '远程文件工具不读写系统密码哈希',
    match: (cleaned) => {
      const m = /^\/etc\/(shadow|gshadow)$/i.exec(cleaned);
      return m ? `/etc/${m[1]}` : undefined;
    },
  },
  {
    label: 'Pi-Bot 凭据目录（.pi-bot/secrets/）',
    why: '远程文件工具不读写平台隔离凭据',
    match: (cleaned) => (/(?:^|\/)\.pi-bot\/secrets(?:\/|$)/i.test(cleaned) ? '.pi-bot/secrets/' : undefined),
  },
  {
    label: 'Pi-Bot 登录密码文件（auth.password）',
    why: '远程文件工具不读写平台登录密码',
    match: (cleaned) => (/(?:^|\/)auth\.password$/i.test(cleaned) ? 'auth.password' : undefined),
  },
];

/**
 * Ripgrep `--glob` exclusion arguments for `remote_grep` / `remote_glob`.
 * Excludes only exact secret files/directories that cannot shadow allowed files (e.g. `*.pub` variants,
 * `.ssh/config`, `.env`, `.aws/config`, `id_rsa.bak` outside `.ssh/`); suffix variants inside `.ssh/`
 * (e.g. `.ssh/id_ed25519_work`, `.ssh/id_rsa.bak`) are filtered by `createRemoteSensitiveGuard` and
 * `sanitizeRemoteGrepStderr` so `id_ed25519_work.pub` and `id_rsa.pub` stay searchable.
 */
export const REMOTE_FILE_SECRET_RG_SKIP_GLOBS: readonly string[] = [
  '--glob', '!.gnupg/private-keys-v1.d',
  '--glob', '!.gnupg/private-keys-v1.d/**',
  '--glob', '!**/.gnupg/private-keys-v1.d',
  '--glob', '!**/.gnupg/private-keys-v1.d/**',
  '--glob', '!.gnupg/secring.gpg',
  '--glob', '!**/.gnupg/secring.gpg',
  '--glob', '!.aws/credentials',
  '--glob', '!**/.aws/credentials',
  '--glob', '!.pi-bot/secrets',
  '--glob', '!.pi-bot/secrets/**',
  '--glob', '!**/.pi-bot/secrets',
  '--glob', '!**/.pi-bot/secrets/**',
  '--glob', '!.git-credentials',
  '--glob', '!.netrc',
  '--glob', '!auth.password',
  '--glob', '!id_rsa',
  '--glob', '!id_ed25519',
  '--glob', '!id_ecdsa',
  '--glob', '!id_dsa',
];

export function matchSensitivePath(candidate: string): { label: string; reason: string } | undefined {
  const cleaned = candidate.replace(/^~(?=\/|$)/, '/HOME').replace(/\\/g, '/');
  for (const rule of SENSITIVE_PATH_RULES) {
    if (rule.re.test(cleaned)) {
      return { label: rule.label, reason: `${rule.label}: ${candidate}` };
    }
  }
  return undefined;
}

const HOST_SECRETS_LABEL = 'pi-bot secrets (host PI_BOT_DATA)';

/**
 * Builds a matcher for the host's exact `PATHS.secrets` POSIX root (and its realpath when present)
 * so custom `PI_BOT_DATA` vaults are protected without blanket-banning every project `secrets/` dir.
 */
export function createHostSecretsPathMatcher(): (candidate: string) => { label: string; reason: string } | undefined {
  const resolved = path.resolve(PATHS.secrets);
  const real = realpathIfExists(resolved);
  const roots = [...new Set([resolved, ...(real ? [real] : [])])]
    .map((root) => root.replace(/\\/g, '/'))
    .filter((root) => root.startsWith('/'));
  if (roots.length === 0) return () => undefined;
  return (candidate: string) => {
    const cleaned = candidate.replace(/\\/g, '/');
    if (!cleaned.startsWith('/')) return undefined;
    for (const root of roots) {
      if (isPosixPathInside(root, cleaned)) {
        return { label: HOST_SECRETS_LABEL, reason: `${HOST_SECRETS_LABEL}: ${candidate}` };
      }
    }
    return undefined;
  };
}

/**
 * Matches the dedicated remote file tool secret list plus the host's exact `PATHS.secrets`
 * POSIX root and subpaths (for custom `PI_BOT_DATA`).
 */
export function matchRemoteFileSecretPath(
  candidate: string,
  matchHostSecrets?: (candidate: string) => { label: string; reason: string } | undefined,
): RemoteFileSecretHit | undefined {
  const cleaned = candidate.replace(/^~(?=\/|$)/, '/HOME').replace(/\\/g, '/');
  for (const rule of REMOTE_FILE_SECRET_RULES) {
    const displayName = rule.match(cleaned);
    if (displayName) {
      return {
        displayName,
        label: rule.label,
        why: rule.why,
        reason: `${displayName} 是${rule.label}，${rule.why}`,
      };
    }
  }
  const hostHit = (matchHostSecrets ?? createHostSecretsPathMatcher())(cleaned);
  if (hostHit) {
    const displayName = path.posix.basename(cleaned) || cleaned;
    return {
      displayName,
      label: hostHit.label,
      why: '远程文件工具不读写平台隔离凭据',
      reason: `${displayName} 位于本机 ${hostHit.label} 内，远程文件工具不读写平台隔离凭据`,
    };
  }
  return undefined;
}

export function formatRemoteFileSecretRefusal(
  hit: RemoteFileSecretHit,
  safeMachineId: string,
  safeTarget: string,
  suffix = '',
): string {
  return `已拒绝：${hit.displayName} 是${hit.label}，${hit.why}${suffix}（[ssh:${safeMachineId}] ${safeTarget}）。`;
}
