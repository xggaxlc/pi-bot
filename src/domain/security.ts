import { PATHS } from '../config.js';
import { readYaml, writeYaml } from '../util/files.js';
import type { Capability, Decision, SecurityOverride, SecurityPolicy, SecurityPreset } from '../contracts/settings.js';

export type { Capability, Decision, SecurityOverride, SecurityPolicy, SecurityPreset };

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
  'acp.delegate',
  'skill.promote',
  'extension.manage',
  'extension.tool.read',
  'extension.tool.write',
];

/**
 * Capabilities that are never allowed silently (D219): no preset — `open` included — no bot override, no bot-level
 * 「不审批」 and no 「始终允许」 turns them into `allow`; at best they `ask`, every time. An explicit `deny` (a bot
 * override rule) still refuses without an approval card — the exception is "never silently allowed", not
 * "never forbidden". Narrow exceptions to "open lets everything through": `skill.promote` writes the
 * instance-shared skills root that every bot reads, and `acp.delegate` hands a whole task to an external CLI that
 * runs as this same user — outside the platform's fs/shell sandbox — so delegating is never a silent side effect.
 */
export const ALWAYS_ASK: ReadonlySet<Capability> = new Set<Capability>(['skill.promote', 'acp.delegate']);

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
    'acp.delegate': 'ask',
    'skill.promote': 'ask',
    'extension.manage': 'ask',
    'extension.tool.read': 'ask',
    'extension.tool.write': 'deny',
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
    'acp.delegate': 'ask',
    'skill.promote': 'ask',
    'extension.manage': 'ask',
    'extension.tool.read': 'allow',
    'extension.tool.write': 'ask',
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
    // D219: the capabilities `open` does not let through silently.
    'acp.delegate': 'ask',
    'skill.promote': 'ask',
    'extension.manage': 'allow',
    'extension.tool.read': 'allow',
    'extension.tool.write': 'allow',
  },
};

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
 * all capabilities are strictly allowed and no bot-level override can restrict it —
 * except the `ALWAYS_ASK` ones (D219): after both the preset and the override, an `allow` is forced back to `ask`,
 * and an explicit bot `deny` for one of them is kept — under `open` too — so it refuses without asking.
 */
export function effectiveRules(
  policy: SecurityPolicy,
  override?: SecurityOverride,
): { preset: SecurityPreset; rules: Record<Capability, Decision>; dangerousPatterns: string[] } {
  if (policy.preset === 'open') {
    return {
      preset: 'open',
      rules: forceAlwaysAsk(keepAlwaysAskDeny({ ...SECURITY_PRESETS.open }, override)),
      dangerousPatterns: PROBLEMATIC,
    };
  }
  const preset = override?.preset ?? policy.preset;
  const baseRules = { ...SECURITY_PRESETS[preset] };
  const rules = forceAlwaysAsk(override?.rules ? { ...baseRules, ...override.rules } : baseRules);
  return {
    preset,
    rules,
    dangerousPatterns: PROBLEMATIC,
  };
}

/** D219: an `ALWAYS_ASK` capability is never `allow` — an `allow` from a preset or an override becomes `ask`. `deny` stays `deny`. */
function forceAlwaysAsk(rules: Record<Capability, Decision>): Record<Capability, Decision> {
  for (const capability of ALWAYS_ASK) if (rules[capability] === 'allow') rules[capability] = 'ask';
  return rules;
}

/**
 * Under `open` a bot override is otherwise ignored; for an `ALWAYS_ASK` capability its explicit `deny` still counts
 * (D219: forbidding stays possible). Only `deny` is taken — an override `allow`/`ask` changes nothing.
 */
function keepAlwaysAskDeny(rules: Record<Capability, Decision>, override?: SecurityOverride): Record<Capability, Decision> {
  for (const capability of ALWAYS_ASK) if (override?.rules?.[capability] === 'deny') rules[capability] = 'deny';
  return rules;
}

export interface ShellRiskAnalysis {
  dangerous: boolean;
  reasons: string[];
}

/**
 * Strip common shell obfuscation tricks (inline backslashes like `r\m`, empty/word quotes like `'rm'`,
 * `"curl"`, and `$IFS` / `${IFS}` separators) so structural checks see the underlying command tokens.
 */
export function normalizeShellForRisk(command: string): string {
  return command
    .replace(/\$\{?IFS\}?/g, ' ')
    .replace(/\\(?=[A-Za-z0-9_./-])/g, '')
    .replace(/(['"])([A-Za-z0-9_./-]+)\1/g, '$2')
    .replace(/\s+/g, ' ')
    .trim();
}

const SENSITIVE_SHELL_TARGETS =
  /(?:~\/\.ssh|\/\.ssh\/|\/etc\/shadow\b|\/etc\/sudoers(?:\.d)?\b|~\/\.aws\/credentials|\/\.aws\/credentials|~\/\.gnupg|\/\.gnupg\/|~\/\.kube\/config|\/\.kube\/config|\/\.netrc\b|\/\.npmrc\b|\bid_rsa\b|\bid_ed25519\b|(?:^|[\s/'"])\.env(?:\.(?:local|prod|production|secret))?(?:\s|$|['";|&>]))/i;

const NETWORK_EXFIL_TOOLS = /\b(?:curl|wget|nc|ncat|netcat|socat|scp|rsync|sftp|ftp|telnet)\b/i;

/**
 * Structured shell command risk analyzer covering obfuscation, pipe-to-shell, decoded payload execution,
 * reverse shells, flag-split destructive commands, mass deletion, and credential exfiltration.
 */
export function analyzeShellRisk(command: string, extraPatterns: string[] = []): ShellRiskAnalysis {
  const reasons: string[] = [];
  const rawLower = command.toLowerCase();
  const normalized = normalizeShellForRisk(command);
  const normLower = normalized.toLowerCase();

  for (const pattern of extraPatterns) {
    if (pattern && (rawLower.includes(pattern.toLowerCase()) || normLower.includes(pattern.toLowerCase()))) {
      reasons.push(`matched pattern: ${pattern.trim()}`);
      break;
    }
  }

  // 1. Download / decode / pipe to shell interpreter
  if (
    /\b(?:curl|wget|fetch|aria2c)\b[\s\S]*\|\s*(?:env\s+)?(?:\/[a-z0-9/_-]*\/)?(?:sh|bash|zsh|dash|ksh|fish|python[0-9.]*|perl|ruby|node)\b/i.test(
      normLower,
    ) ||
    /\b(?:sh|bash|zsh|dash)\b(?:\s+-[a-z]*c)?\s+["']?[^"']*\$\(\s*(?:curl|wget)\b/i.test(normLower) ||
    /\b(?:sh|bash|zsh|dash)\s+<\(\s*(?:curl|wget)\b/i.test(normLower)
  ) {
    reasons.push('remote script piped or passed to shell interpreter');
  }

  if (
    /(?:\bbase64\b\s+(?:-d|--decode)\b|\bxxd\b\s+-r\b|\bopenssl\b\s+enc\s+-d\b|\bprintf\b\s+[^|;]*\\x[0-9a-f]{2})[\s\S]*\|\s*(?:env\s+)?(?:\/[a-z0-9/_-]*\/)?(?:sh|bash|zsh|dash|eval|python[0-9.]*|perl|node)\b/i.test(
      normLower,
    ) ||
    /\beval\b\s+(?:"?\$\(|\$\{?|\bbase64\b|`)/i.test(normLower)
  ) {
    reasons.push('obfuscated or decoded payload execution');
  }

  // 2. Reverse shells & raw socket backdoors
  if (
    /\/dev\/(?:tcp|udp)\//i.test(normLower) ||
    /\b(?:nc|ncat|netcat)\b[^|;\n]*\s(?:-e|-c|--exec|--sh-exec)\s/i.test(normLower) ||
    /\bsocat\b[^|;\n]*\bexec:/i.test(normLower) ||
    /\bpython[0-9.]*\b\s+-c\s+[\s\S]*\bsocket\b[\s\S]*\b(?:connect|dup2)\b/i.test(normLower)
  ) {
    reasons.push('reverse shell or remote execution socket');
  }

  // 3. Split-flag / obfuscated recursive forced deletion or mass find-delete
  const segments = normalized.split(/(?:&&|\|\||;|\n|\|)/);
  for (const seg of segments) {
    const tokens = seg.trim().split(/\s+/);
    const cmd = tokens[0]?.replace(/^.*\//, '').toLowerCase();
    if (cmd === 'rm') {
      let hasRecursive = false;
      let hasForce = false;
      let targetsRootOrHome = false;
      for (const tok of tokens.slice(1)) {
        if (tok === '--recursive') hasRecursive = true;
        else if (tok === '--force') hasForce = true;
        else if (/^-[a-zA-Z]+$/.test(tok)) {
          if (tok.includes('r') || tok.includes('R')) hasRecursive = true;
          if (tok.includes('f')) hasForce = true;
        } else if (
          /^(\/|\/\*|~|~\/*|\$HOME|\$\{HOME\}|\/etc(?:\/.*)?|\/usr(?:\/.*)?|\/var(?:\/.*)?|\/bin(?:\/.*)?|\/sbin(?:\/.*)?|\/lib(?:\/.*)?|\/boot(?:\/.*)?|\/System(?:\/.*)?)$/i.test(
            tok,
          )
        ) {
          targetsRootOrHome = true;
        }
      }
      if ((hasRecursive && hasForce) || ((hasRecursive || hasForce) && targetsRootOrHome)) {
        reasons.push('recursive/forced deletion or root/system rm target');
        break;
      }
    }
  }

  if (/\bfind\b[^|;\n]*\s(?:-delete\b|-exec\s+(?:\/[a-z0-9/_-]*\/)?rm\b)/i.test(normLower)) {
    reasons.push('mass deletion via find');
  }

  // 4. Destructive disk, permission, fork-bomb, and privilege escalation
  if (
    /\bchmod\b[^|;\n]*(?:-R|--recursive)[^|;\n]*\b(?:777|a\+rwx|o\+w)\b[^|;\n]*\s(?:\/|\/\*|\/etc|\/usr|\/var|\/bin|\/lib|\/System)\b/i.test(
      normLower,
    ) ||
    /\bchmod\b[^|;\n]*\b777\b\s+(?:\/|\/etc|\/usr|\/var|\/bin)\b/i.test(normLower) ||
    /\bchown\b[^|;\n]*(?:-R|--recursive)[^|;\n]*\s(?:\/|\/\*|\/etc|\/usr|\/var)\b/i.test(normLower)
  ) {
    reasons.push('destructive recursive permissions/ownership on system path');
  }

  if (
    /\bdd\b[^|;\n]*\bof=\/dev\/(?:sd|nvme|vd|hd|disk|xvd)/i.test(normLower) ||
    /(?:^|\s)>\s*\/dev\/(?:sd[a-z]|nvme|vd[a-z]|hd[a-z]|disk\d)/i.test(normLower) ||
    /\b(?:mkfs(?:\.[a-z0-9]+)?|wipefs|fdisk|parted)\b/i.test(normLower) ||
    /:\s*\(\s*\)\s*\{[^}]*:\s*\|\s*:/i.test(command)
  ) {
    reasons.push('disk wipe or fork bomb');
  }

  if (/\b(?:sudo|doas)\s+/i.test(normLower) || /\bsu\s+(?:-\s+)?root\b/i.test(normLower)) {
    reasons.push('privilege escalation');
  }

  // 5. Credential / secret exfiltration over network
  if (
    NETWORK_EXFIL_TOOLS.test(normLower) &&
    (SENSITIVE_SHELL_TARGETS.test(normalized) ||
      /\b(?:printenv|env|export)\b[^|;\n]*(?:\||`|\$\()/i.test(normLower) ||
      /(?:-d|--data|--data-binary|--upload-file|-F)\s+[^\s]*\$\(/i.test(normLower))
  ) {
    reasons.push('potential credential or environment exfiltration');
  }

  // 6. Inline interpreter dangerous file/process operations
  if (
    /\b(?:python[0-9.]*|node|perl|ruby)\b\s+-(?:c|e)\s+[\s\S]*(?:\bshutil\.rmtree\b|\brmSync\b|\bos\.system\b|\bchild_process\b|\bunlinkSync\b)/i.test(
      normLower,
    )
  ) {
    reasons.push('inline interpreter destructive/subprocess execution');
  }

  return {
    dangerous: reasons.length > 0,
    reasons,
  };
}

export function isDangerousCommand(command: string, patterns: string[]): boolean {
  return analyzeShellRisk(command, patterns).dangerous;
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
