import { PATHS } from '../config.js';
import { readYaml, writeYaml } from '../util/files.js';
import { FileStampCache } from './file-cache.js';
import { shellIsolationEnabled } from './path-normalize.js';
import type { BackgroundApprovalPolicy, Capability, Decision, SecurityOverride, SecurityPolicy, SecurityPreset } from '../contracts/settings.js';

export type { BackgroundApprovalPolicy, Capability, Decision, SecurityOverride, SecurityPolicy, SecurityPreset };

export const BACKGROUND_APPROVAL_POLICIES = ['auto_allow', 'ask', 'deny'] as const;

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
  'skill.promote',
  'extension.manage',
  'extension.tool.read',
  'extension.tool.write',
];

export const SECURITY_PRESET_LIST = ['readonly', 'strict', 'standard', 'open'] as const;

/** The four presets from the unified security model (`readonly <= strict <= standard <= open`). */
export const SECURITY_PRESETS: Record<SecurityPreset, Record<Capability, Decision>> = {
  readonly: {
    'fs.read.inside': 'allow',
    'fs.read.outside': 'ask',
    'fs.write.inside': 'deny',
    'fs.write.outside': 'deny',
    shell: 'deny',
    'shell.dangerous': 'deny',
    network: 'ask',
    'bot.message': 'ask',
    'memory.write.user': 'deny',
    'platform.write': 'deny',
    'skill.promote': 'deny',
    'extension.manage': 'deny',
    'extension.tool.read': 'ask',
    'extension.tool.write': 'deny',
  },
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
    'skill.promote': 'allow',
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
  backgroundApproval: 'auto_allow',
};

function normalizeBackgroundApproval(raw: unknown): BackgroundApprovalPolicy {
  return (BACKGROUND_APPROVAL_POLICIES as readonly string[]).includes(String(raw))
    ? (raw as BackgroundApprovalPolicy)
    : 'auto_allow';
}

/**
 * `data/security.yaml`, cached by its own stamp (`file-cache.ts`) — it is read on every approval decision.
 * `saveSecurityPolicy` invalidates the entry it replaced, so the next `loadSecurityPolicy()` is the new value;
 * a hand edit is caught by the stamp, so it still takes effect without a restart.
 */
const securityYaml = new FileStampCache<Partial<SecurityPolicy>>((file) =>
  readYaml<Partial<SecurityPolicy>>(file, {}),
);

/** Global policy. A hand edit of `data/security.yaml` takes effect on the next call, without a restart. */
export function loadSecurityPolicy(): SecurityPolicy {
  const raw = securityYaml.get(PATHS.security) ?? {};
  const preset: SecurityPreset = (SECURITY_PRESET_LIST as readonly string[]).includes(String(raw.preset))
    ? (raw.preset as SecurityPreset)
    : DEFAULT_SECURITY.preset;
  return {
    preset,
    backgroundApproval: normalizeBackgroundApproval(raw.backgroundApproval),
  };
}

export function saveSecurityPolicy(policy: SecurityPolicy): void {
  const preset: SecurityPreset = (SECURITY_PRESET_LIST as readonly string[]).includes(String(policy.preset))
    ? policy.preset
    : DEFAULT_SECURITY.preset;
  const current = loadSecurityPolicy();
  const backgroundApproval =
    policy.backgroundApproval !== undefined
      ? normalizeBackgroundApproval(policy.backgroundApproval)
      : (current.backgroundApproval ?? 'auto_allow');
  writeYaml(PATHS.security, {
    preset,
    backgroundApproval,
  });
  securityYaml.invalidate(PATHS.security);
}

const VALID_PRESETS = new Set<SecurityPreset>(SECURITY_PRESET_LIST);
const VALID_DECISIONS = new Set<Decision>(['allow', 'ask', 'deny']);
const CAPABILITY_SET = new Set<string>(CAPABILITIES);

/**
 * Global policy, then the bot's override.
 * Both loosening (e.g. global `standard` + bot `open`) and tightening (e.g. global `open` + bot `strict` /
 * explicit `deny` rules) take effect uniformly across all capabilities.
 * Unknown legacy keys (e.g. removed `acp.delegate`) in stored `bot.yaml` are ignored so they cannot leak
 * into resolved rules or falsely trigger `hasTightenedSecurityRules`.
 */
export function effectiveRules(
  policy: SecurityPolicy,
  override?: SecurityOverride,
): { preset: SecurityPreset; rules: Record<Capability, Decision>; dangerousPatterns: string[] } {
  const preset = override?.preset ?? policy.preset;
  const rules = { ...SECURITY_PRESETS[preset] };
  if (override?.rules) {
    for (const [cap, dec] of Object.entries(override.rules)) {
      if (CAPABILITY_SET.has(cap) && typeof dec === 'string' && VALID_DECISIONS.has(dec as Decision)) {
        rules[cap as Capability] = dec as Decision;
      }
    }
  }
  return {
    preset,
    rules,
    dangerousPatterns: PROBLEMATIC,
  };
}

/** True when any effective capability rule is stricter than `'allow'` (so CLI bypass modes must stay off). */
export function hasTightenedSecurityRules(rules: Record<Capability, Decision>): boolean {
  return Object.values(rules).some((decision) => decision !== 'allow');
}

/**
 * Strip removed/invalid capability keys and invalid presets from stored `bot.yaml` security overrides.
 * Returns `undefined` when nothing valid remains.
 */
export function sanitizeSecurityOverride(raw: unknown): SecurityOverride | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const preset =
    typeof rec.preset === 'string' && VALID_PRESETS.has(rec.preset as SecurityPreset)
      ? (rec.preset as SecurityPreset)
      : undefined;
  let rules: Partial<Record<Capability, Decision>> | undefined;
  if (rec.rules && typeof rec.rules === 'object' && !Array.isArray(rec.rules)) {
    const filtered: Partial<Record<Capability, Decision>> = {};
    for (const [cap, dec] of Object.entries(rec.rules as Record<string, unknown>)) {
      if (CAPABILITY_SET.has(cap) && typeof dec === 'string' && VALID_DECISIONS.has(dec as Decision)) {
        filtered[cap as Capability] = dec as Decision;
      }
    }
    if (Object.keys(filtered).length > 0) rules = filtered;
  }
  if (!preset && !rules) return undefined;
  return {
    ...(preset ? { preset } : {}),
    ...(rules ? { rules } : {}),
  };
}

/** Normalize & validate `PATCH /api/bots/:id`'s `security` payload against `existing.security`. */
export function normalizeBotSecurityPatch(
  raw: unknown,
  existing?: SecurityOverride,
): { ok: true; value: SecurityOverride | undefined } | { ok: false; error: string } {
  if (raw === null) return { ok: true, value: undefined };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'security 必须是对象或 null' };
  }
  const rec = raw as Record<string, unknown>;
  const base = sanitizeSecurityOverride(existing);
  let preset = base?.preset;
  if ('preset' in rec) {
    if (rec.preset === null || rec.preset === '' || rec.preset === undefined) {
      preset = undefined;
    } else if (typeof rec.preset === 'string' && VALID_PRESETS.has(rec.preset as SecurityPreset)) {
      preset = rec.preset as SecurityPreset;
    } else {
      return { ok: false, error: 'security.preset 必须是 readonly、strict、standard 或 open' };
    }
  }

  let rules = base?.rules;
  if ('rules' in rec) {
    if (rec.rules === null || rec.rules === undefined) {
      rules = undefined;
    } else if (typeof rec.rules !== 'object' || Array.isArray(rec.rules)) {
      return { ok: false, error: 'security.rules 必须是键值对象或 null' };
    } else {
      const nextRules: Partial<Record<Capability, Decision>> = {};
      for (const [cap, dec] of Object.entries(rec.rules as Record<string, unknown>)) {
        if (!CAPABILITY_SET.has(cap)) {
          return { ok: false, error: `未知安全能力: ${cap}` };
        }
        if (typeof dec !== 'string' || !VALID_DECISIONS.has(dec as Decision)) {
          return { ok: false, error: `安全能力 ${cap} 的决策必须是 allow、ask 或 deny` };
        }
        nextRules[cap as Capability] = dec as Decision;
      }
      rules = Object.keys(nextRules).length > 0 ? nextRules : undefined;
    }
  }

  if (!preset && (!rules || Object.keys(rules).length === 0)) {
    return { ok: true, value: undefined };
  }
  return {
    ok: true,
    value: {
      ...(preset ? { preset } : {}),
      ...(rules && Object.keys(rules).length > 0 ? { rules } : {}),
    },
  };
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
  let normalized = command
    .replace(/\$\{?IFS\}?/g, ' ')
    .replace(/\\(?=[A-Za-z0-9_./-])/g, '');
  for (let pass = 0; pass < 3; pass += 1) {
    const next = normalized.replace(/(['"])([A-Za-z0-9_./-]*)\1/g, '$2');
    if (next === normalized) break;
    normalized = next;
  }
  return normalized.replace(/\s+/g, ' ').trim();
}

const SENSITIVE_SHELL_TARGETS =
  /(?:~\/\.ssh|\/\.ssh\/|\/etc\/shadow\b|\/etc\/sudoers(?:\.d)?\b|~\/\.aws\/credentials|\/\.aws\/credentials|~\/\.gnupg|\/\.gnupg\/|~\/\.kube\/config|\/\.kube\/config|\/\.netrc\b|\/\.npmrc\b|\bid_rsa\b|\bid_ed25519\b|(?:^|[\s/'"])\.env(?:\.(?:local|prod|production|secret))?(?:\s|$|['";|&>]))/i;

const NETWORK_EXFIL_TOOLS = /\b(?:curl|wget|nc|ncat|netcat|socat|scp|rsync|sftp|ftp|telnet)\b/i;

/**
 * Shell spellings that name a path outside the workspace (6C). This is a stop-and-ask filter, not a gate: `$VAR`
 * composition, aliases and programs that resolve their own paths cannot be judged statically, and command
 * substitution is caught only when its result is concatenated with a separator.
 *
 * Every alternate below is a bypass measured on a real Windows shell: drive letter + forward slashes, a wildcard in
 * a drive path, a relative `..` climb, the Cygwin `/cygdrive/` and WSL `/mnt/` spellings, and `cd /c && …`.
 */
const OUTSIDE_WORKSPACE_SHELL: readonly RegExp[] = [
  /%USERPROFILE%|%HOMEDRIVE%|%HOMEPATH%/i,
  // `~user` names another account's home; bare `~` is judged separately because P6 points it at the workspace.
  /(?:^|[\s;&|()'"=])~[\w._-]+(?:[\\/]|[\s;&|)'"]|$)/,
  // `C:\Users\…`, `C:/Users/…` and the bare `C:\Users` / `C:/Users`: a drive-absolute
  // path into a Users directory. No trailing separator is required — `dir C:\Users` lists the host accounts.
  /[A-Za-z]:[\\/]+Users(?![\w-])/i,

  // A drive-absolute path with a wildcard (`C:/Us*/x`): the literal spelling no longer names one file.
  /[A-Za-z]:[\\/][^\s;&|)'"]*\*/,
  // MSYS `/c/…`, Cygwin `/cygdrive/c/…`, WSL `/mnt/c/…` at the start of a word.
  /(?:^|[\s;&|()'"=])\/[A-Za-z]\//,
  /\/cygdrive\/[A-Za-z]\//i,
  /\/mnt\/[A-Za-z]\//i,
  // `cd /c`, `cd C:\`, `cd C:/` — a whole drive as the working directory.
  /(?:^|[\s;&|])cd\s+(?:\/[A-Za-z]|[A-Za-z]:[\\/]?)\s*(?:$|[;&|])/i,
];

/** The host home spelled explicitly. Only used when P6 did not repoint `HOME` at the workspace. */
const HOST_HOME_SHELL: readonly RegExp[] = [
  /(?:^|[\s;&|()'"=])~(?:[\\/]|[\s;&|)'"]|$)/,
  /\$\{?HOME\}?/,
];

/** `..` segments that climb above the working directory (the workspace root): `a/../b` is fine, `../b` is not. */
function escapesWithDotDot(command: string): boolean {
  for (const token of command.split(/[\s;&|()'"=,]+/)) {
    if (!/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(token)) continue;
    let depth = 0;
    for (const segment of token.split(/[\\/]+/)) {
      if (segment === '' || segment === '.') continue;
      if (segment !== '..') {
        depth += 1;
        continue;
      }
      depth -= 1;
      if (depth < 0) return true;
    }
  }
  return false;
}

/** `cat $(…) /x` builds a path from a command's output; only flagged when a separator follows the substitution. */
function buildsPathFromSubstitution(command: string): boolean {
  return /(?:\$\(|`)[\s\S]*?[\\/]/.test(command);
}

export interface ShellRiskOptions {
  /** Also treat "references a path outside the workspace" as dangerous (6C). */
  flagOutsideWorkspace?: boolean;
  /** P6 is in force (`HOME` is the workspace), so `~` and `$HOME` are no longer escapes. */
  homeIsWorkspace?: boolean;
  /**
   * The platform whose shell rules apply. Defaults to this process; only a test passes it, to assert that 6C stays off
   * on POSIX without having to run on POSIX. Windows alone is not enough — 6C also needs `PI_BOT_SHELL_ISOLATION=1`
   * (`shellIsolationEnabled`), because with P6 off `~` and `$HOME` are the host profile again and Windows has to
   * behave exactly like POSIX.
   */
  platform?: NodeJS.Platform;
}

function outsideWorkspaceReasons(command: string, raw: string, homeIsWorkspace: boolean): string[] {
  // Two spellings are judged. `normalizeShellForRisk` strips an escaped character's separator, so `cat "C:\Users\x"`
  // arrives here as `cat "C:Usersx"` — no drive-letter pattern can match that, which is why the measured
  // `cat "C:\Users\<user>\NTUSER.DAT"` bypass went unflagged. The raw command is therefore judged with every backslash
  // read as a separator as well: in MSYS bash a quoted `C:\Users\x` is a real, usable path.
  const spellings = [command, raw.replace(/\\+/g, '/')];
  const matches = (pattern: RegExp): boolean => spellings.some((spelling) => pattern.test(spelling));
  const reasons: string[] = [];
  if (OUTSIDE_WORKSPACE_SHELL.some(matches)) {
    reasons.push('references a path outside the workspace');
  }
  if (!homeIsWorkspace && HOST_HOME_SHELL.some(matches)) {
    reasons.push('references the host home directory');
  }
  if (spellings.some((spelling) => escapesWithDotDot(spelling))) {
    reasons.push('references a path outside the workspace via ..');
  }
  if (spellings.some((spelling) => buildsPathFromSubstitution(spelling))) {
    reasons.push('builds a path from a command substitution');
  }
  return reasons;
}

/**
 * Structured shell command risk analyzer covering obfuscation, pipe-to-shell, decoded payload execution,
 * reverse shells, flag-split destructive commands, mass deletion, and credential exfiltration.
 */
export function analyzeShellRisk(command: string, extraPatterns: string[] = [], opts?: ShellRiskOptions): ShellRiskAnalysis {
  const reasons: string[] = [];
  const rawLower = command.toLowerCase();
  const normalized = normalizeShellForRisk(command);
  const normLower = normalized.toLowerCase();

  // 6C: a command that names a path outside the workspace asks (or is refused under `strict`), before any other rule.
  // Windows shells with P6 shell isolation on (`PI_BOT_SHELL_ISOLATION=1`) only: on POSIX the pre-fix behaviour is the
  // acceptance baseline, and these spellings are ordinary there (`sed -i 's|/a/|/b/|'`, `tar -C /c/tmp`,
  // `node -e "console.log('..')"`, `~`/`$HOME`), so flagging them would change Linux/macOS approvals. Windows with
  // the switch off is in the same boat — the isolated home is what makes `~`/`$HOME` safe to ignore, and it is off
  // by default — so the gate asks the same predicate the HOME repoint does. `platform` is only overridden by tests.
  if (opts?.flagOutsideWorkspace === true && shellIsolationEnabled(opts.platform ?? process.platform)) {
    reasons.push(...outsideWorkspaceReasons(normalized, command, opts.homeIsWorkspace === true));
  }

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

export function isDangerousCommand(command: string, patterns: string[], opts?: ShellRiskOptions): boolean {
  return analyzeShellRisk(command, patterns, opts).dangerous;
}

/**
 * Path containment lives in `domain/path-normalize.ts`: that module is the single place that decides "inside", and
 * it is what makes the judgement work on Windows (`realpathSync.native` + case folding + `path.relative`). Re-exported
 * here because `isInside` has always been part of this module's surface; new code should import from the module.
 */
export { isInside } from './path-normalize.js';
