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
  | 'memory.write.user'
  | 'platform.write';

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
  'platform.write',
];

export type Decision = 'allow' | 'ask' | 'deny';

export type SecurityPreset = 'strict' | 'standard' | 'open';

/** The three presets from the architecture review. */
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
    'platform.write': 'deny',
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
    'platform.write': 'ask',
  },
  open: {
    'fs.read.inside': 'allow',
    'fs.read.outside': 'allow',
    'fs.write.inside': 'allow',
    'fs.write.outside': 'allow',
    shell: 'allow',
    'shell.dangerous': 'allow',
    network: 'allow',
    'bot.message': 'allow',
    'memory.write.user': 'allow',
    'platform.write': 'allow',
  },
};

export interface SecurityPolicy {
  preset: SecurityPreset;
}

/** A bot's own override: preset override, everything else inherited. */
export interface SecurityOverride {
  preset?: SecurityPreset;
  rules?: Partial<Record<Capability, Decision>>;
}

export const PROBLEMATIC = [
  'rm -rf',
  'sudo ',
  'git push --force',
  'git push -f',
  'docker rm',
  'mkfs',
  'shutdown',
  'reboot',
  'dd if=',
];

export const DEFAULT_SECURITY: SecurityPolicy = {
  preset: 'standard',
};

/** Global policy, read fresh so a hand edit of `data/security.yaml` takes effect without a restart. */
export function loadSecurityPolicy(): SecurityPolicy {
  const raw = readYaml<Partial<SecurityPolicy>>(PATHS.security, {});
  return {
    preset: (raw.preset as SecurityPreset) ?? DEFAULT_SECURITY.preset,
  };
}

export function saveSecurityPolicy(policy: SecurityPolicy): void {
  const preset: SecurityPreset = (['strict', 'standard', 'open'] as const).includes(policy.preset)
    ? policy.preset
    : DEFAULT_SECURITY.preset;
  writeYaml(PATHS.security, {
    preset,
  });
}

/**
 * Global policy, then the bot's override.
 * When the global policy preset is 'open', it has absolute highest priority:
 * all capabilities are strictly allowed and no bot-level override can restrict it.
 */
export function effectiveRules(
  policy: SecurityPolicy,
  override?: SecurityOverride,
): { preset: SecurityPreset; rules: Record<Capability, Decision>; dangerousPatterns: string[] } {
  if (policy.preset === 'open') {
    return {
      preset: 'open',
      rules: { ...SECURITY_PRESETS.open },
      dangerousPatterns: PROBLEMATIC,
    };
  }
  const preset = override?.preset ?? policy.preset;
  const baseRules = { ...SECURITY_PRESETS[preset] };
  const rules = override?.rules ? { ...baseRules, ...override.rules } : baseRules;
  return {
    preset,
    rules,
    dangerousPatterns: PROBLEMATIC,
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
