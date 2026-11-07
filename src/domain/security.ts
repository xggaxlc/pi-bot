import { PATHS } from '../config.js';
import { readYaml, writeYaml } from '../util/files.js';

/**
 * Capabilities are what a tool needs, not which tools a bot has. A plugin says "I need shell";
 * the policy says whether that is allowed, needs approval, or is forbidden.
 */
export type Capability =
  | 'fs.read.inside'
  | 'fs.read.outside'
  | 'fs.write.inside'
  | 'fs.write.outside'
  | 'shell'
  | 'shell.dangerous'
  | 'network'
  | 'bot.message'
  | 'memory.write.user';

export const CAPABILITIES: Capability[] = [
  'fs.read.inside',
  'fs.read.outside',
  'fs.write.inside',
  'fs.write.outside',
  'shell',
  'shell.dangerous',
  'network',
  'bot.message',
  'memory.write.user',
];

export type Decision = 'allow' | 'ask' | 'deny';

export type SecurityPreset = 'strict' | 'standard' | 'open';

/** The three presets from the architecture review; individual rules override them. */
export const SECURITY_PRESETS: Record<SecurityPreset, Record<Capability, Decision>> = {
  strict: {
    'fs.read.inside': 'allow',
    'fs.read.outside': 'ask',
    'fs.write.inside': 'allow',
    'fs.write.outside': 'deny',
    shell: 'ask',
    'shell.dangerous': 'deny',
    network: 'ask',
    'bot.message': 'allow',
    'memory.write.user': 'allow',
  },
  standard: {
    'fs.read.inside': 'allow',
    'fs.read.outside': 'ask',
    'fs.write.inside': 'allow',
    'fs.write.outside': 'deny',
    shell: 'allow',
    'shell.dangerous': 'ask',
    network: 'allow',
    'bot.message': 'allow',
    'memory.write.user': 'allow',
  },
  open: {
    'fs.read.inside': 'allow',
    'fs.read.outside': 'allow',
    'fs.write.inside': 'allow',
    'fs.write.outside': 'allow',
    shell: 'allow',
    'shell.dangerous': 'ask',
    network: 'allow',
    'bot.message': 'allow',
    'memory.write.user': 'allow',
  },
};

export interface SecurityPolicy {
  preset: SecurityPreset;
  rules: Partial<Record<Capability, Decision>>;
  /** Commands matching these are `shell.dangerous` regardless of the rest. */
  dangerousPatterns: string[];
  askTimeoutSec: number;
  /** When true, any decision that evaluates to `ask` is automatically downgraded to `deny`. */
  unattended?: boolean;
}

/** A bot's own override: extra rules and extra dangerous patterns, everything else inherited. */
export interface SecurityOverride {
  rules?: Partial<Record<Capability, Decision>>;
  dangerousPatterns?: string[];
  preset?: SecurityPreset;
}

const PROBLEMATIC = ['rm -rf', 'sudo ', 'git push --force', 'git push -f', 'docker rm', 'mkfs', 'shutdown', 'reboot', 'dd if='];

export const DEFAULT_SECURITY: SecurityPolicy = {
  preset: 'standard',
  rules: { 'fs.read.outside': 'ask', 'fs.write.outside': 'deny', 'shell.dangerous': 'ask' },
  dangerousPatterns: PROBLEMATIC,
  askTimeoutSec: 600,
  unattended: false,
};

/** Global policy, read fresh so a hand edit of `data/security.yaml` takes effect without a restart. */
export function loadSecurityPolicy(): SecurityPolicy {
  const raw = readYaml<Partial<SecurityPolicy>>(PATHS.security, {});
  return {
    preset: (raw.preset as SecurityPreset) ?? DEFAULT_SECURITY.preset,
    rules: { ...DEFAULT_SECURITY.rules, ...(raw.rules ?? {}) },
    dangerousPatterns: raw.dangerousPatterns ?? DEFAULT_SECURITY.dangerousPatterns,
    askTimeoutSec: raw.askTimeoutSec ?? DEFAULT_SECURITY.askTimeoutSec,
    unattended: raw.unattended ?? DEFAULT_SECURITY.unattended ?? false,
  };
}

export function saveSecurityPolicy(policy: SecurityPolicy): void {
  writeYaml(PATHS.security, {
    preset: policy.preset,
    rules: policy.rules,
    dangerousPatterns: policy.dangerousPatterns,
    askTimeoutSec: policy.askTimeoutSec,
    unattended: Boolean(policy.unattended),
  });
}

/** Global policy, then the bot's override. Later wins; unset capabilities inherit. */
export function effectiveRules(
  policy: SecurityPolicy,
  override?: SecurityOverride,
): { preset: SecurityPreset; rules: Record<Capability, Decision>; dangerousPatterns: string[]; unattended: boolean } {
  const preset = override?.preset ?? policy.preset;
  const base = { ...SECURITY_PRESETS[preset] };
  for (const [capability, decision] of Object.entries(policy.rules) as [Capability, Decision][]) {
    if (decision) base[capability] = decision;
  }
  for (const [capability, decision] of Object.entries(override?.rules ?? {}) as [Capability, Decision][]) {
    if (decision) base[capability] = decision;
  }
  return {
    preset,
    rules: base,
    dangerousPatterns: [...policy.dangerousPatterns, ...(override?.dangerousPatterns ?? [])],
    unattended: Boolean(policy.unattended),
  };
}

export function isDangerousCommand(command: string, patterns: string[]): boolean {
  const normalized = command.toLowerCase();
  return patterns.some((pattern) => normalized.includes(pattern.toLowerCase()));
}

/**
 * Path containment after `realpath`, so `..` and symlinks cannot escape the root. A target that
 * does not exist yet resolves through its nearest existing ancestor.
 */
export function isInside(root: string, target: string, realpath: (p: string) => string | undefined): boolean {
  const realRoot = realpath(root);
  if (!realRoot) return false;
  let probe = realpath(target);
  if (!probe) {
    const parent = target.replace(/\/[^/]*$/, '') || '/';
    if (parent === target) return false;
    probe = realpath(parent);
    if (!probe) return false;
  }
  const withSep = realRoot.endsWith('/') ? realRoot : `${realRoot}/`;
  return probe === realRoot || probe.startsWith(withSep);
}
