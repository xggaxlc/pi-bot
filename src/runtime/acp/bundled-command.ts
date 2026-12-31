import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { AcpAgentConfig, AcpPermissionMode } from '../../contracts/acp.js';
import type { SecurityPreset } from '../../contracts/settings.js';
import { createLogger } from '../../log.js';

const log = createLogger('acp-manager');

export interface AcpSpawnSpec {
  command: string;
  args: string[];
  bundled?: boolean;
}

const CODEX_ACP_PKG_JSON = '@agentclientprotocol/codex-acp/package.json';
const require = createRequire(import.meta.url);

export function isBundledCodexCommand(command: string): boolean {
  return command.trim() === 'codex-acp';
}

export function isCodexAcpCommand(command: string): boolean {
  const base = path
    .basename(command.trim())
    .replace(/\.(exe|cmd|bat)$/i, '')
    .toLowerCase();
  return base === 'codex-acp';
}

export function isCodeBuddyAcpCommand(command: string): boolean {
  const base = path
    .basename(command.trim())
    .replace(/\.(exe|cmd|bat)$/i, '')
    .toLowerCase();
  return base === 'codebuddy';
}

export function isClaudeAcpCommand(command: string): boolean {
  const base = path
    .basename(command.trim())
    .replace(/\.(exe|cmd|bat)$/i, '')
    .toLowerCase();
  return base === 'cc-remote' || base === 'claude-agent-acp';
}

/**
 * CodeBuddy Code CLI `--permission-mode` 接受的六种模式。
 */
export const CODEBUDDY_PERMISSION_MODES = [
  'default',
  'acceptEdits',
  'plan',
  'auto',
  'dontAsk',
  'bypassPermissions',
] as const;

export type CodeBuddyPermissionMode = (typeof CODEBUDDY_PERMISSION_MODES)[number];

/** 平台按 `AcpPermissionMode` 映射给 CodeBuddy CLI 的 `--permission-mode` 值。 */
export type CodeBuddyPlatformPermissionMode = 'plan' | 'default' | 'bypassPermissions';

export function isCodeBuddyPermissionMode(value: string): value is CodeBuddyPermissionMode {
  return (CODEBUDDY_PERMISSION_MODES as readonly string[]).includes(value);
}

export function resolveCodeBuddyPermissionMode(
  permissionMode: AcpPermissionMode,
): CodeBuddyPlatformPermissionMode {
  switch (permissionMode) {
    case 'read_only':
    case 'deny_all':
      return 'plan';
    case 'follow_policy':
    case 'ask':
    // 工作区编辑档的判定在平台侧（要 realpath 后才知是否越界），CLI 自己不能代批，按 follow_policy 让每次调用都上来。
    case 'workspace_edits':
      return 'default';
    case 'auto_allow':
      return 'bypassPermissions';
    default: {
      const _exhaustive: never = permissionMode;
      return 'plan';
    }
  }
}

/**
 * When the ACP engine is configured to `follow_policy` (the default), align the CLI-level launch mode
 * (Codex `INITIAL_AGENT_MODE`, CodeBuddy `--permission-mode`) to the Bot's effective security preset:
 * - `readonly` → `read_only` (Codex `read-only`, CodeBuddy `plan`)
 * - `open` (UI: `YOLO`) → `auto_allow` (Codex `agent-full-access`, CodeBuddy `bypassPermissions`)
 * - `strict` / `standard` → `follow_policy` (Codex `workspace-write`, CodeBuddy `default`)
 *
 * Non-`follow_policy` engine modes (`read_only` / `deny_all` ceilings or legacy overrides) always take precedence.
 */
export function resolveEffectiveAcpLaunchPermissionMode(
  permissionMode: AcpPermissionMode,
  effectiveSecurityPreset?: SecurityPreset,
  options?: { hasTightenedRules?: boolean },
): AcpPermissionMode {
  if (permissionMode !== 'follow_policy' || !effectiveSecurityPreset) {
    return permissionMode;
  }
  if (effectiveSecurityPreset === 'readonly') return 'read_only';
  if (effectiveSecurityPreset === 'open' && !options?.hasTightenedRules) return 'auto_allow';
  return 'follow_policy';
}

function inspectCodeBuddyPermissionArgs(args: readonly string[]): {
  skipPermissions: boolean;
  endOfOptionsIdx: number;
  occurrences: Array<{ start: number; end: number; equalsForm: boolean; rawValue?: string }>;
} {
  const endOfOptionsIdx = args.indexOf('--');
  const scanLimit = endOfOptionsIdx === -1 ? args.length : endOfOptionsIdx;
  const optionSlice = args.slice(0, scanLimit);
  if (optionSlice.includes('-y') || optionSlice.includes('--dangerously-skip-permissions')) {
    return { skipPermissions: true, endOfOptionsIdx, occurrences: [] };
  }
  const occurrences: Array<{ start: number; end: number; equalsForm: boolean; rawValue?: string }> = [];
  for (let i = 0; i < scanLimit; i += 1) {
    const arg = args[i]!;
    if (arg === '--permission-mode') {
      const next = i + 1 < scanLimit ? args[i + 1] : undefined;
      const hasValue = next !== undefined && !next.startsWith('-');
      occurrences.push({
        start: i,
        end: hasValue ? i + 2 : i + 1,
        equalsForm: false,
        rawValue: hasValue ? next : undefined,
      });
      if (hasValue) i += 1;
    } else if (arg.startsWith('--permission-mode=')) {
      occurrences.push({
        start: i,
        end: i + 1,
        equalsForm: true,
        rawValue: arg.slice('--permission-mode='.length),
      });
    }
  }
  return { skipPermissions: false, endOfOptionsIdx, occurrences };
}

/**
 * Silent, log-free key representing the permission mode injected into a CLI's launch args/env.
 * Returns `''` for CLIs where permission mode is enforced only via `session/request_permission`,
 * so switching presets does not needlessly evict/respawn warm sessions.
 */
export function computeAcpLaunchPermissionKey(
  config: Pick<AcpAgentConfig, 'command' | 'args' | 'env'>,
  launchPermissionMode: AcpPermissionMode,
): string {
  if (isCodeBuddyAcpCommand(config.command)) {
    const inspected = inspectCodeBuddyPermissionArgs(config.args ?? []);
    if (inspected.skipPermissions) return 'codebuddy:skip-permissions';
    const last = inspected.occurrences[inspected.occurrences.length - 1];
    const trimmed = last?.rawValue?.trim() ?? '';
    if (trimmed !== '' && isCodeBuddyPermissionMode(trimmed)) {
      return `codebuddy:${trimmed}`;
    }
    return `codebuddy:${resolveCodeBuddyPermissionMode(launchPermissionMode)}`;
  }
  if (isCodexAcpCommand(config.command)) {
    const explicit = config.env?.INITIAL_AGENT_MODE?.trim();
    if (explicit && isCodexAgentMode(explicit)) {
      return `codex:${explicit}`;
    }
    return `codex:${resolveCodexInitialAgentMode(launchPermissionMode)}`;
  }
  return '';
}

/**
 * 为 `codebuddy` 注入与平台 `permissionMode` 对齐的 `--permission-mode`，防止用户本机 `~/.codebuddy/settings.json`
 * 中的默认权限模式绕过平台管控或静默触发 AI `auto` 审批。
 *
 * 若用户已在 agent 级 `args` 显式传入 `-y` / `--dangerously-skip-permissions`，保持原样；若显式传入合法的
 * `--permission-mode <mode>` / `--permission-mode=<mode>` 则保留并 trim 规范化；传入非法值时告警并回退为平台映射。
 */
export function applyCodeBuddyAcpArgDefaults(
  command: string,
  args: readonly string[],
  permissionMode: AcpPermissionMode,
): string[] {
  if (!isCodeBuddyAcpCommand(command)) {
    return [...args];
  }
  const { skipPermissions, endOfOptionsIdx, occurrences } = inspectCodeBuddyPermissionArgs(args);
  if (skipPermissions) {
    return [...args];
  }

  const platformMode = resolveCodeBuddyPermissionMode(permissionMode);

  if (occurrences.length === 0) {
    if (endOfOptionsIdx === -1) {
      return [...args, '--permission-mode', platformMode];
    }
    return [
      ...args.slice(0, endOfOptionsIdx),
      '--permission-mode',
      platformMode,
      ...args.slice(endOfOptionsIdx),
    ];
  }

  const last = occurrences[occurrences.length - 1]!;
  const trimmed = last.rawValue?.trim() ?? '';
  let resolvedValue: string;
  if (trimmed !== '' && isCodeBuddyPermissionMode(trimmed)) {
    resolvedValue = trimmed;
  } else {
    log.warn(
      `ACP 智能体（${command}）的 --permission-mode=${JSON.stringify(last.rawValue ?? '')} 不是 CodeBuddy 认识的模式，` +
        `已改用平台权限策略映射的 ${platformMode}（合法值：${CODEBUDDY_PERMISSION_MODES.join(' / ')}）`,
    );
    resolvedValue = platformMode;
  }

  const out: string[] = [];
  let occIdx = 0;
  for (let i = 0; i < args.length; i += 1) {
    const current = occurrences[occIdx];
    if (current && i === current.start) {
      if (current === last) {
        if (current.equalsForm) {
          out.push(`--permission-mode=${resolvedValue}`);
        } else {
          out.push('--permission-mode', resolvedValue);
        }
      }
      i = current.end - 1;
      occIdx += 1;
      continue;
    }
    out.push(args[i]!);
  }
  return out;
}

/**
 * `codex-acp` 2.13.0 `dist/index.js` 里 `_AgentMode.all()` 的四个内置档位（ReadOnly / WorkspaceWrite / Agent /
 * AgentFullAccess）。`agent` 带 Guardian auto_review，平台映射不使用，但用户在 agent 级 env 里显式设置它是合法输入。
 */
export const CODEX_BUILTIN_AGENT_MODES = [
  'read-only',
  'workspace-write',
  'agent',
  'agent-full-access',
] as const;

export type CodexBuiltinAgentMode = (typeof CODEX_BUILTIN_AGENT_MODES)[number];

/**
 * `INITIAL_AGENT_MODE` 的合法形态：四个内置档位，加上 README 声明的动态档位
 * `permission-profile:<profile-id>`（id 来自用户自己的 Codex 配置，平台无法提前枚举）。
 */
export type CodexAgentMode = CodexBuiltinAgentMode | `permission-profile:${string}`;

/** 平台按 `permissionMode` 映射时会用到的档位：不含 `agent`（带 Guardian auto_review 的默认档）。 */
export type CodexInitialAgentMode = Exclude<CodexBuiltinAgentMode, 'agent'>;

const PERMISSION_PROFILE_PREFIX = 'permission-profile:';

/**
 * `codex-acp` 的 `getInitialAgentMode()` 用精确匹配（`_AgentMode.find()`），接不住的值会静默回落到 `agent`
 * （Guardian）。这里提前判定一个值能否被接住，好在启动时告警，而不是让用户以为设上了。
 *
 * `permission-profile:<id>` 只能校验形状：profile 是否存在要到 `session/new` 拿到可用档位才知道。
 */
export function isCodexAgentMode(value: string): value is CodexAgentMode {
  if ((CODEX_BUILTIN_AGENT_MODES as readonly string[]).includes(value)) return true;
  if (!value.startsWith(PERMISSION_PROFILE_PREFIX)) return false;
  const profileId = value.slice(PERMISSION_PROFILE_PREFIX.length);
  return (
    profileId.length > 0 &&
    profileId.trim() === profileId &&
    !/\s/.test(profileId) &&
    // codex-acp 的档位 id 不含控制字符；带这些的值不可能被精确匹配。
    [...profileId].every((ch) => ch.codePointAt(0)! > 0x20 && ch.codePointAt(0) !== 0x7f)
  );
}

export function resolveCodexInitialAgentMode(
  permissionMode: AcpPermissionMode,
): CodexInitialAgentMode {
  switch (permissionMode) {
    // 语义就是不许写；deny_all 下平台已全拒，沙箱只读是最后一道防线（纵深防御），
    // 即使某条路径绕过审批也写不进。
    case 'read_only':
    case 'deny_all':
      return 'read-only';
    // 平台已按策略把关（该问的会问），Codex 需要能正常写工作区才可用；
    // 越界写和联网仍由 codex 自己拦一道。
    case 'follow_policy':
    case 'ask':
    // 沙箱只允许在工作区内写入，与 workspace_edits 的语义一致；越界写仍由 codex 自己拦一道。
    case 'workspace_edits':
      return 'workspace-write';
    // 平台全放行，沙箱也全放；保持原行为。
    case 'auto_allow':
      return 'agent-full-access';
    default: {
      // 穷尽断言：AcpPermissionMode 新增取值而这里没跟上时，编译期直接报错；
      // 运行时兜底取最严格的只读，绝不把未知档位透传给 codex-acp。
      const _exhaustive: never = permissionMode;
      return 'read-only';
    }
  }
}

/**
 * `@agentclientprotocol/codex-acp` 默认把会话模式写死成 `agent`（Auto review），即使外层已选 `auto_allow`
 * 也会额外触发 Guardian Review。这里按平台 `permissionMode` 补齐 `INITIAL_AGENT_MODE`。
 *
 * **只有 agent 级 `config.env` 里的 `INITIAL_AGENT_MODE` 算显式配置**：`env` 参数是全量继承宿主 `process.env`
 * 后合并出来的，部署机全局导出同名变量不能悄悄压过平台权限策略。显式值 trim 后写回；精确匹配不上的值
 * （空格、下划线拼错、乱写）覆盖为平台映射并告警——原样透传只会让 codex-acp 静默回落到 `agent`。
 */
export function applyBundledAcpEnvDefaults(
  config: Pick<AcpAgentConfig, 'command' | 'env'>,
  permissionMode: AcpPermissionMode,
  env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  if (!isCodexAcpCommand(config.command)) {
    return env;
  }
  const platformMode = resolveCodexInitialAgentMode(permissionMode);
  const explicit = config.env?.INITIAL_AGENT_MODE;
  if (explicit !== undefined && explicit.trim() !== '') {
    const trimmed = explicit.trim();
    if (isCodexAgentMode(trimmed)) {
      return { ...env, INITIAL_AGENT_MODE: trimmed };
    }
    log.warn(
      `ACP 智能体（${config.command}）的 INITIAL_AGENT_MODE=${JSON.stringify(explicit)} 不是 codex-acp 认识的档位，` +
        `已改用平台权限策略映射的 ${platformMode}（合法值：${CODEX_BUILTIN_AGENT_MODES.join(' / ')}，` +
        '或 permission-profile:<id>）',
    );
    return { ...env, INITIAL_AGENT_MODE: platformMode };
  }
  const inherited = env.INITIAL_AGENT_MODE?.trim();
  if (inherited) {
    log.warn(
      `忽略宿主环境变量继承的 INITIAL_AGENT_MODE=${JSON.stringify(env.INITIAL_AGENT_MODE)}：` +
        `只有 ACP 智能体的 agent 级 env 可以覆盖平台权限策略，已改用 ${platformMode}`,
    );
  }
  return { ...env, INITIAL_AGENT_MODE: platformMode };
}

function resolveBundledCodexEntry(): string | undefined {
  try {
    const pkgPath = require.resolve(CODEX_ACP_PKG_JSON);
    const raw = fs.readFileSync(pkgPath, 'utf8');
    const pkg = JSON.parse(raw) as { bin?: string | Record<string, string>; main?: string };
    const relBin =
      typeof pkg.bin === 'string'
        ? pkg.bin
        : typeof pkg.bin?.['codex-acp'] === 'string'
          ? pkg.bin['codex-acp']
          : typeof pkg.main === 'string'
            ? pkg.main
            : 'dist/index.js';
    const entryPath = path.resolve(path.dirname(pkgPath), relBin);
    return fs.existsSync(entryPath) ? entryPath : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 将 `codex-acp` 透明解析到随 `pi-bot` 一起安装的 `@agentclientprotocol/codex-acp` 入口脚本，
 * 避免依赖用户本机全局 PATH；其他命令（如 `agy`、绝对路径或测试脚本）保持原样。
 */
export function resolveAcpSpawnSpec(
  command: string,
  args: readonly string[],
  permissionMode?: AcpPermissionMode,
): AcpSpawnSpec {
  const resolvedArgs =
    permissionMode !== undefined
      ? applyCodeBuddyAcpArgDefaults(command, args, permissionMode)
      : [...args];
  if (!isBundledCodexCommand(command)) {
    return { command, args: resolvedArgs };
  }
  const entryPath = resolveBundledCodexEntry();
  if (!entryPath) {
    return { command, args: resolvedArgs, bundled: false };
  }
  return {
    command: process.execPath,
    args: [entryPath, ...resolvedArgs],
    bundled: true,
  };
}
