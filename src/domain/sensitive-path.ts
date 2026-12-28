import path from 'node:path';
import { PATHS } from '../config.js';
import { isPosixPathInside, realpathIfExists } from './path-normalize.js';

/**
 * Sensitive file/path matching rules shared between `RiskClassifier`,
 * and remote file tool guards (`createRemoteSensitiveGuard`).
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

/**
 * Ripgrep `--glob` exclusion arguments for non-local environments.
 *
 * Intentionally excludes `.env` rather than `.env.*` so `.env.example` / `.env.sample` / `.env.template`
 * remain searchable; non-template `.env.*` files are still dropped by `secretsGuard.isHiddenRel`.
 */
export const REMOTE_SENSITIVE_RG_SKIP_GLOBS: readonly string[] = [
  '--glob', '!.ssh', '--glob', '!.ssh/**', '--glob', '!**/.ssh', '--glob', '!**/.ssh/**',
  '--glob', '!.aws', '--glob', '!.aws/**', '--glob', '!**/.aws', '--glob', '!**/.aws/**',
  '--glob', '!.gnupg', '--glob', '!.gnupg/**', '--glob', '!**/.gnupg', '--glob', '!**/.gnupg/**',
  '--glob', '!.kube', '--glob', '!.kube/**', '--glob', '!**/.kube', '--glob', '!**/.kube/**',
  '--glob', '!.pi-bot/secrets', '--glob', '!.pi-bot/secrets/**', '--glob', '!**/.pi-bot/secrets', '--glob', '!**/.pi-bot/secrets/**',
  '--glob', '!.docker/config.json', '--glob', '!**/.docker/config.json',
  '--glob', '!.env',
  '--glob', '!.git-credentials',
  '--glob', '!.netrc',
  '--glob', '!.npmrc',
  '--glob', '!.pypirc',
  '--glob', '!auth.password',
  '--glob', '!id_rsa',
  '--glob', '!id_ed25519',
  '--glob', '!id_ecdsa',
  '--glob', '!id_dsa',
  '--glob', '!*.pem',
  '--glob', '!*.key',
  '--glob', '!*.p12',
  '--glob', '!*.pfx',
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
 * Remote execution-time sensitive path check: combines shared `SENSITIVE_PATH_RULES` with the
 * host's exact `PATHS.secrets` POSIX path and subpaths (for custom `PI_BOT_DATA`).
 */
export function matchRemoteSensitivePath(candidate: string): { label: string; reason: string } | undefined {
  return matchSensitivePath(candidate) ?? createHostSecretsPathMatcher()(candidate);
}
