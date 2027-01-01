import os from 'node:os';
import path from 'node:path';
import { PATHS } from '../config.js';
import type { ApprovalRequest, ApprovalSource } from '../contracts/work.js';
import type { BotDb } from '../db.js';
import { BROWSER_WRITE_TOOLS, summarizeBrowserActSteps } from './browser-ext/approval.js';
import { getEnvironment } from '../domain/environments.js';
import {
  POSIX_BACKSLASH_ESCAPE,
  expandToolPath,
  isPathInside,
  isVolumeCaseInsensitive,
  relativePathKey,
  resolveCanonicalPath,
  resolveCanonicalPathChecked,
} from '../domain/path-normalize.js';
import type { Capability } from '../domain/security.js';
import {
  expandShellBracesWithStatus,
  hasGlobMeta,
  matchGlobComponent,
  scanShellPathCandidates,
} from '../domain/shell-secrets-scan.js';
import { createLogger } from '../log.js';
import type { BackgroundApprovalPolicy } from '../domain/security.js';
import { precheckPromote } from '../domain/skill-promote.js';
import { isLocalEnvId, resolveConversationEnvId } from './conversation-env.js';
import {
  SWARM_SKILL_PROMOTE_REFUSAL,
  isAssignmentSession,
  isRoutineWorkerSession,
  isSubagentSession,
  isSwarmCoordinatorSession,
  isSwarmMemberSession,
} from './session-kind.js';

/**
 * What the security policy says about one tool call. `refused` is set when a read-only precheck or policy
 * already knows the call cannot proceed: it is a `deny` with no approval card, and `refused` is the error text
 * the model gets instead of 「策略禁止」.
 */
export type Decision = { decision: 'allow' | 'ask' | 'deny'; capability: string; reason: string; refused?: string };

export type ApprovalSessionKind = 'dm' | 'subagent' | 'assignment' | 'routine' | 'swarm' | 'swarm_coordinator';

export function approvalSessionKindOf(thread?: { taskId?: string } | null): ApprovalSessionKind {
  if (isRoutineWorkerSession(thread)) return 'routine';
  if (isSwarmMemberSession(thread)) return 'swarm';
  if (isSwarmCoordinatorSession(thread)) return 'swarm_coordinator';
  if (isSubagentSession(thread)) return 'subagent';
  if (isAssignmentSession(thread)) return 'assignment';
  return 'dm';
}

/**
 * Shared auto-allow decision for `deferApproval`: returns the audit detail string when a non-`forcePrompt`
 * call may bypass creating an approval card, or `undefined` when it must fall through to grants/prompting.
 * Reuses {@link applyBackgroundApprovalPolicy} so `swarm` / `swarm_coordinator` match `evaluateCall`.
 */
export function resolveDeferredAutoAllowDetail(input: {
  forcePrompt?: boolean;
  effectivePreset: string;
  rule: 'allow' | 'ask' | 'deny' | undefined;
  alwaysAllowed: boolean;
  sessionKind: ApprovalSessionKind;
  backgroundApproval: BackgroundApprovalPolicy;
  reason: string;
}): string | undefined {
  if (input.forcePrompt) return undefined;
  if (input.effectivePreset === 'open' && input.rule !== 'ask' && input.rule !== 'deny') {
    return `全局 open 预设免审放行：${input.reason}`;
  }
  if (input.alwaysAllowed && input.rule === 'allow') {
    return `已记住始终允许免审放行：${input.reason}`;
  }
  if (input.rule !== 'deny') {
    const bg = applyBackgroundApprovalPolicy({
      decision: { decision: 'ask', capability: '', reason: input.reason },
      sessionKind: input.sessionKind,
      backgroundApproval: input.backgroundApproval,
    });
    if (bg.autoAllowed) {
      return `后台会话边界内自动放行（${approvalSessionKindLabel(input.sessionKind)}）：${input.reason}`;
    }
  }
  return undefined;
}

export function approvalSessionKindLabel(kind: ApprovalSessionKind): string {
  switch (kind) {
    case 'subagent':
      return '分身';
    case 'assignment':
      return '任务';
    case 'routine':
      return '定时任务';
    case 'swarm':
      return 'Swarm 成员';
    case 'swarm_coordinator':
      return 'Swarm 协调者';
    default:
      return '主对话';
  }
}

/**
 * 后台会话（分身 / 工单 / Swarm 成员 / 定时任务）审批策略（作用于所有 `'ask'` 决策，硬性 `'deny'` 永不放行；Swarm 成员复用该策略，默认 `auto_allow` 生效）：
 * - `auto_allow`（默认）：在策略 `deny` 边界内自动放行 `'ask'`，避免后台无人值守挂起或超时；
 * - `ask`：分身/任务保持 `'ask'` 并带来源弹窗；定时任务因无人值守，fail-fast 返回 `'deny'`；
 * - `deny`：后台会话一律自动拒绝需审批操作。
 */
export function applyBackgroundApprovalPolicy(input: {
  decision: Decision;
  sessionKind: ApprovalSessionKind;
  backgroundApproval: BackgroundApprovalPolicy;
}): { decision: Decision; autoAllowed?: boolean } {
  if (input.sessionKind === 'dm' || input.decision.decision !== 'ask') {
    return { decision: input.decision };
  }
  const { decision, sessionKind, backgroundApproval } = input;
  if (sessionKind === 'routine') {
    const refused = `定时任务无人值守，无法等待人工审批（${decision.capability}）。`;
    return {
      decision: {
        ...decision,
        decision: 'deny',
        reason: refused,
        refused,
      },
    };
  }
  if (backgroundApproval === 'auto_allow') {
    return {
      decision: {
        ...decision,
        decision: 'allow',
      },
      autoAllowed: true,
    };
  }
  if (backgroundApproval === 'deny') {
    const refused = `后台会话安全策略禁止执行需审批操作（${decision.capability}）：${decision.reason}`;
    return {
      decision: {
        ...decision,
        decision: 'deny',
        reason: refused,
        refused,
      },
    };
  }
  return { decision };
}

/**
 * Derive human-readable origin metadata for an approval card so the UI can show whether it came from
 * a subagent, a cross-bot assignment, a routine run, or the main DM.
 */
export type ApprovalSourceDb = Pick<
  BotDb,
  'subagentByConversation' | 'taskByConversation' | 'scheduledRunByWorkerConversation' | 'getScheduledTask'
> &
  Partial<Pick<BotDb, 'swarmMemberByConversation' | 'swarmByWorkConversation' | 'getSwarm'>>;

export function resolveApprovalSource(
  db: ApprovalSourceDb,
  conversationId: string,
): ApprovalSource {
  const swarmMember = db.swarmMemberByConversation?.(conversationId);
  if (swarmMember) {
    const swarmTitle = db.getSwarm?.(swarmMember.swarmId)?.title?.trim();
    return {
      kind: 'swarm',
      id: `${swarmMember.swarmId}:${swarmMember.name}`,
      title: swarmTitle ? `${swarmTitle} · ${swarmMember.name}` : swarmMember.name,
    };
  }
  const workSwarm = db.swarmByWorkConversation?.(conversationId);
  if (workSwarm) {
    const swarmTitle = workSwarm.title?.trim();
    return {
      kind: 'swarm',
      id: `${workSwarm.id}:coordinator`,
      title: swarmTitle ? `${swarmTitle} · 协调者` : '协调者',
    };
  }
  const subagent = db.subagentByConversation(conversationId);
  if (subagent) {
    return {
      kind: 'subagent',
      id: subagent.id,
      ...(subagent.title ? { title: subagent.title } : {}),
    };
  }
  const task = db.taskByConversation(conversationId);
  if (task) {
    return {
      kind: 'assignment',
      id: task.id,
      ...(task.title ? { title: task.title } : {}),
    };
  }
  const run = db.scheduledRunByWorkerConversation(conversationId);
  if (run) {
    const schedule = db.getScheduledTask(run.scheduleId);
    return {
      kind: 'routine',
      id: run.id,
      ...(schedule?.title ? { title: schedule.title } : {}),
    };
  }
  return { kind: 'dm' };
}

export function enrichApproval(
  db: ApprovalSourceDb,
  approval: ApprovalRequest,
): ApprovalRequest {
  if (approval.source) return approval;
  const source = resolveApprovalSource(db, approval.conversationId);
  return source.kind === 'dm' ? approval : { ...approval, source };
}

/** A conversation's non-local machine, resolved for the approval prompt. `cwd` is unknown when the id names nothing. */
export interface RemoteApprovalScope {
  readonly id: string;
  readonly cwd?: string;
}

/** The scope of one call when the conversation runs on another machine; `undefined` on this server. */
export function remoteApprovalScope(
  threadEnv: string | undefined,
  botDefaultEnv: string | undefined,
  threadCwd?: string,
): RemoteApprovalScope | undefined {
  const envId = resolveConversationEnvId(threadEnv, botDefaultEnv);
  if (isLocalEnvId(envId)) return undefined;
  const override = typeof threadCwd === 'string' && threadCwd.trim() ? threadCwd.trim() : undefined;
  // An id that names nothing keeps the tag but has no root: containment then reads as "outside", which asks the user
  // instead of approving against the wrong directory. The call itself fails in `buildConversationEnv` either way.
  return { id: envId, cwd: override ?? getEnvironment(envId)?.cwd };
}

/**
 * Optional read-only precheck before raising an `ask` approval card for `skill_promote`: returns the error text
 * when the call can only fail (bad name, missing private skill, symlink, duplicate without `overwrite`, …), so the
 * user is not prompted to approve a doomed call.
 */
export function precheckSkillPromote(
  botId: string,
  args: Record<string, unknown>,
  sessionKind?: ApprovalSessionKind,
): string | undefined {
  if (sessionKind === 'swarm' || sessionKind === 'swarm_coordinator') {
    return SWARM_SKILL_PROMOTE_REFUSAL;
  }
  const checked = precheckPromote({
    botId,
    name: typeof args.name === 'string' ? args.name : '',
    overwrite: args.overwrite === true,
  });
  return checked.ok === false ? checked.message : undefined;
}

export function formatApprovalResumePrompt(batch: ApprovalRequest[]): string {
  if (batch.length === 1) {
    const a = batch[0];
    if (a.status === 'allowed') {
      return `用户已批准工具调用审批（编号：${a.id}，工具：${a.tool}，能力：${a.capability}${
        a.remember ? '，并已记住同类操作始终允许' : ''
      }）。如该操作仍需执行，请直接使用相同参数重新调用 ${a.tool} 继续当前任务；若已完成或不再需要则直接继续，无需单独向用户回复“已收到审批”。`;
    }
    return `用户已拒绝工具调用审批（编号：${a.id}，工具：${a.tool}，能力：${a.capability}）。请尊重用户决定，不要再尝试执行该操作；可直接调整方案继续当前任务，仅在需要说明或无法继续时再回复用户。`;
  }
  const lines = batch.map((a) => {
    const verdict = a.status === 'allowed' ? (a.remember ? '已批准（并记住始终允许）' : '已批准') : '已拒绝';
    return `- 编号：${a.id}，工具：${a.tool}，能力：${a.capability}，结果：${verdict}`;
  });
  return `用户已处理挂起的工具调用审批：\n${lines.join('\n')}\n对已批准且仍需执行的调用，请直接使用相同参数重新调用工具继续当前任务；对已拒绝的调用不要再尝试执行，无需单独向用户回复“已收到审批”。`;
}

/**
 * 「这个路径是不是凭据目录」的硬规则：`<data>/secrets/` 与 `<data>/auth.password` 永不可读写。
 * 判定统一走 `domain/path-normalize.ts`（`realpathSync.native` 展开 8.3 短名 + 大小写归一 + `path.relative`），
 * 所以长名、短名、大写、正斜杠、长路径前缀指向的同一个文件收敛到同一个答案。导出供测试直接验证（审查 T2）。
 */
/** 进「隔离凭据目录」硬规则的文件读 / 写 / shell 工具集合。`remote` 会话不按本机判，先在调用方筛掉。 */
export const FS_READ_TOOLS: ReadonlySet<string> = new Set(['read', 'list_dir', 'grep', 'glob']);
export const FS_WRITE_TOOLS: ReadonlySet<string> = new Set(['write', 'edit']);
export const SHELL_TOOLS: ReadonlySet<string> = new Set(['bash', 'powershell', 'secret_bash', 'bg_job_start']);

/** 命中凭据目录之后要返回的 deny（能力 + 模型看到的那句话）。 */
export interface SecretsRefusal {
  capability: Capability;
  refused: string;
}

/**
 * Kernel tool path-arg lookup: a plain list of path-like arg keys, or the keys plus the tool's declared
 * capability so a secrets hit keeps the tool's own capability (e.g. `bot.message`) instead of
 * degrading to `fs.read.outside`.
 */
export type KernelToolPathLookup = (tool: string) =>
  | readonly string[]
  | { pathArgs?: readonly string[]; capability?: Capability }
  | undefined;

/**
 * 一条硬规则、两份候选源：文件工具看 `path` 参数，shell 工具看命令行。命中就返回 deny 的形状。
 *
 * 为什么 shell 也要算进来：`bash` 一直在硬规则之外 —— 策略 `allow`（含全局 `open`、后台 `auto_allow`）时
 * `bash: command="cat ~/.pi-bot/secrets/xxx"` 直接读到明文。它不是「文件工具」但能读文件。
 * 为什么仍然只用一个归属实现：候选五花八门，但「这个路径是不是凭据目录」必须只有一个答案，
 * 否则 `read` 拒、`bash` 放行这种漂移迟早重演。
 */
function collectArgPathCandidates(args: Record<string, unknown>, keys: readonly string[]): string[] {
  const out: string[] = [];
  for (const key of keys) {
    const val = args[key];
    if (typeof val === 'string' && val.trim() !== '') {
      out.push(val);
    } else if (Array.isArray(val)) {
      for (const item of val) {
        if (typeof item === 'string' && item.trim() !== '') out.push(item);
      }
    }
  }
  return out;
}

export function protectedSecretsRefusal(
  tool: string,
  args: Record<string, unknown>,
  root: string,
  kernelToolPathArgs?: KernelToolPathLookup,
): SecretsRefusal | undefined {
  if (SHELL_TOOLS.has(tool)) {
    const rawCwd = tool === 'bg_job_start' && typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : '';
    if (rawCwd && isProtectedSecretsTarget(root, rawCwd)) {
      return {
        capability: 'shell.dangerous',
        refused: `策略禁止在 shell 命令里访问隔离凭据存储目录（secrets）：${rawCwd.slice(0, 160)}`,
      };
    }
    const commandRoot = rawCwd ? expandToolPath(root, rawCwd) : root;
    const hit = findProtectedSecretsInCommand(commandRoot, typeof args.command === 'string' ? args.command : '');
    if (!hit) return undefined;
    return {
      capability: 'shell.dangerous',
      refused: `策略禁止在 shell 命令里访问隔离凭据存储目录（secrets）：${hit.slice(0, 160)}`,
    };
  }
  const covered =
    FS_READ_TOOLS.has(tool) ||
    FS_WRITE_TOOLS.has(tool) ||
    tool === 'send_file' ||
    (tool === 'acp_run' && typeof args.cwd === 'string' && args.cwd.trim() !== '');
  if (covered) {
    const rawPath = tool === 'acp_run' ? String(args.cwd) : typeof args.path === 'string' ? args.path : '.';
    if (isProtectedSecretsTarget(root, rawPath)) {
      const capability: Capability = FS_WRITE_TOOLS.has(tool)
        ? 'fs.write.outside'
        : tool === 'send_file'
          ? 'bot.message'
          : tool === 'acp_run'
            ? 'acp.delegate'
            : 'fs.read.outside';
      return { capability, refused: '策略禁止访问隔离凭据存储目录（secrets）。' };
    }
  }
  const lookup = kernelToolPathArgs?.(tool);
  const info = lookup && !Array.isArray(lookup) ? (lookup as { pathArgs?: readonly string[]; capability?: Capability }) : undefined;
  const dynamicKeys = lookup ? (Array.isArray(lookup) ? (lookup as readonly string[]) : info?.pathArgs) : undefined;
  if (dynamicKeys && dynamicKeys.length > 0) {
    for (const rawPath of collectArgPathCandidates(args, dynamicKeys)) {
      if (isProtectedSecretsTarget(root, rawPath)) {
        return { capability: info?.capability ?? 'fs.read.outside', refused: '策略禁止访问隔离凭据存储目录（secrets）。' };
      }
    }
  }
  return undefined;
}

const log = createLogger('secrets-guard');

/** 拿不准而放行的原因码：只用于日志，不参与拦截判定。 */
type ShellSecretsUncertainReason = 'glob-could-reach' | 'brace-expansion-truncated' | 'scan-budget-truncated';

/**
 * shell 命令行的同一个硬规则：扫出命令里的路径候选，**确定落在凭据目录**（`isProtectedSecretsTarget` 命中，
 * 含锚在凭据目录内的通配符如 `<data>/secrets/*`）就返回谁（`undefined` = 没命中或拿不准而放行）。
 *
 * 分词与变量展开在 `domain/shell-secrets-scan.ts`（可单测的纯函数），归属判定复用上面的
 * `isProtectedSecretsTarget` —— 所以「路径是不是 secrets」永远只有一个答案，文件工具与 shell 不会漂移。
 *
 * 口径：「100% 知道是敏感的就拦，无法确认的就全部不拦」。只靠通配符“可能碰到”凭据目录
 * （`globCouldReachProtectedSecrets`）、花括号展开溢出、扫描预算截断等拿不准的情况不拦，只记一条日志
 * （只写原因码，不带完整命令或任何凭据值），不弹审批卡也不影响策略裁决。
 *
 * 变量表只给「与位置有关」的那几个：`HOME`（bash 的 `$HOME` 与 `~` 是同一个目录）、`PI_BOT_DATA`（凭据目录的
 * 父目录）、`USERPROFILE`（Windows 的 `%USERPROFILE%`）。其余变量留给「挡不住的形态」清单。
 */
export function findProtectedSecretsInCommand(cwd: string, command: string): string | undefined {
  if (!command) return undefined;
  const scan = scanShellPathCandidates(command, {
    env: { HOME: os.homedir(), USERPROFILE: os.homedir(), PI_BOT_DATA: PATHS.data },
  });
  const uncertain = new Set<ShellSecretsUncertainReason>();
  for (const candidate of scan.candidates) {
    if (shellCandidateHitsProtectedSecrets(cwd, candidate, uncertain)) return candidate;
  }
  if (scan.truncated) uncertain.add('scan-budget-truncated');
  if (uncertain.size > 0) {
    log.info('shell 命令存在可能触及凭据目录但无法确认的形态，已按规则放行', { reasons: [...uncertain] });
  }
  return undefined;
}

/**
 * 一个 token 的「shell 会怎么读它」：原样写法、正常花括号展开后的每个分支（已枚举出的）、以及（POSIX）
 * 反斜杠去掉之后的拼写（bash 引号外 `\x` 就是 `x`；Windows 上 `\` 是分隔符，不能去）。
 *
 * 任一拼写经 `isProtectedSecretsTarget` 明确命中就命中；只有通配符“可能碰到”
 * （`globCouldReachProtectedSecrets`）或花括号展开溢出（`truncated`）时只记为拿不准，不拦。
 * `~user/` 无法确认家目录归属，不再当作 `~/` 保守命中。
 */
function shellCandidateHitsProtectedSecrets(
  cwd: string,
  candidate: string,
  uncertain: Set<ShellSecretsUncertainReason>,
): boolean {
  const braceResult = expandShellBracesWithStatus(candidate);
  if (braceResult.truncated) uncertain.add('brace-expansion-truncated');
  const spellings = new Set<string>(braceResult.variants);
  spellings.add(candidate);
  // 先拍快照：循环里还会往里加去转义的变体，直接迭代 Set 会连新加的也走一遍。
  const present = Array.from(spellings);
  for (const variant of present) {
    if (POSIX_BACKSLASH_ESCAPE && variant.includes('\\')) {
      spellings.add(variant.replace(/\\(.)/gs, '$1'));
    }
  }
  for (const variant of spellings) {
    if (isProtectedSecretsTarget(cwd, variant)) return true;
    if (hasGlobMeta(variant) && globCouldReachProtectedSecrets(cwd, variant)) {
      uncertain.add('glob-could-reach');
    }
  }
  return false;
}

/** O(P×R) segment-level glob matcher supporting `**` as 0 or more directory segments. */
function matchGlobSegments(
  pattern: readonly string[],
  relParts: readonly string[],
  caseInsensitive: boolean,
  allowDescendant: boolean,
): boolean {
  const pLen = pattern.length;
  const rLen = relParts.length;
  const dp: boolean[][] = Array.from({ length: pLen + 1 }, () => Array<boolean>(rLen + 1).fill(false));
  dp[0]![0] = true;
  for (let p = 0; p < pLen; p += 1) {
    const pat = pattern[p]!;
    if (pat === '**') {
      for (let r = 0; r <= rLen; r += 1) {
        dp[p + 1]![r] = Boolean(dp[p]![r] || (r > 0 && dp[p + 1]![r - 1]));
      }
      continue;
    }
    for (let r = 1; r <= rLen; r += 1) {
      if (dp[p]![r - 1] && matchGlobComponent(pat, relParts[r - 1]!, caseInsensitive)) {
        dp[p + 1]![r] = true;
      }
    }
  }
  if (allowDescendant) {
    for (let p = 1; p <= pLen; p += 1) {
      if (dp[p]![rLen]) return true;
    }
    return false;
  }
  return Boolean(dp[pLen]![rLen]);
}

/**
 * 一条带通配符的 token “能不能”展开到凭据目录里：`<data>/secr*` + `/x` 词法上落在 `<data>` 下，展开后却是
 * `<data>/secrets/x`，所以单靠 `isProtectedSecretsTarget` 判不出来。
 *
 * 现在它只用来识别「拿不准而放行」的形态（记日志），**不再作为拒绝依据**。
 * 做法：取通配符之前那段（一定是个确定目录，`resolveCanonicalPath` 先把软链解掉），再把「从它到凭据路径的相对
 * 路径」逐段与通配符比对（支持 `**` 零或多段匹配）。
 */
function globCouldReachProtectedSecrets(cwd: string, token: string): boolean {
  const absolute = expandToolPath(cwd, token);
  const parsed = path.parse(absolute);
  const parts = absolute.slice(parsed.root.length).split(path.sep).filter(Boolean);
  const firstGlob = parts.findIndex((part) => hasGlobMeta(part));
  if (firstGlob < 0) return false;
  const prefix = resolveCanonicalPath(path.resolve(parsed.root, ...parts.slice(0, firstGlob)));
  const pattern = parts.slice(firstGlob);
  const compareOpts = { foldCaseOnUnknown: true };
  const fold = isVolumeCaseInsensitive(prefix, compareOpts);
  const targets: Array<[string, boolean]> = [
    [path.resolve(PATHS.secrets), true],
    [path.resolve(PATHS.data, 'auth.password'), false],
  ];
  for (const [target, isDir] of targets) {
    const rel = relativePathKey(prefix, resolveCanonicalPath(target), compareOpts);
    if (rel === '') return true;
    if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) continue;
    const relParts = rel.split(path.sep).filter(Boolean);
    if (matchGlobSegments(pattern, relParts, fold, isDir)) return true;
  }
  return false;
}

export function isProtectedSecretsTarget(cwd: string, rawPath: string): boolean {
  const compareOpts = { foldCaseOnUnknown: true };
  const secretsRoot = path.resolve(PATHS.secrets);
  const resolvedSecrets = resolveCanonicalPath(secretsRoot);
  const authPasswordFile = path.resolve(PATHS.data, 'auth.password');
  const resolvedAuthPassword = resolveCanonicalPath(authPasswordFile);
  const candidates = [rawPath, rawPath.trim()];
  for (const candidate of candidates) {
    const target = expandToolPath(cwd, candidate);
    if (isPathInside(secretsRoot, target, compareOpts) || isPathInside(authPasswordFile, target, compareOpts)) {
      return true;
    }
    const resolvedTarget = resolveCanonicalPath(target);
    if (
      isPathInside(resolvedSecrets, resolvedTarget, compareOpts) ||
      isPathInside(resolvedAuthPassword, resolvedTarget, compareOpts)
    ) {
      return true;
    }
    // 第三道：`resolveCanonicalPath` 会把 `..` 先按词法折叠，于是 `<cwd>/missing/../to-secrets/x`（`to-secrets`
    // 软链进凭据目录）解不到目标上。`resolveCanonicalPathChecked` 按内核顺序走、且解析悬空链接，只用来**多报**，
    // 不会把已判定的命中推翻。`!ok`（EACCES/ELOOP…）就跳过，不把“没权限看”当成“不是凭据”。
    const checkedTarget = resolveCanonicalPathChecked(target);
    if (
      checkedTarget.ok &&
      (isPathInside(resolvedSecrets, checkedTarget.path, compareOpts) ||
        isPathInside(resolvedAuthPassword, checkedTarget.path, compareOpts))
    ) {
      return true;
    }
  }
  return false;
}

const PLATFORM_WRITE_ACTIONS = new Set([
  'bots.create',
  'bots.update',
  'bots.delete',
  'bots.clone',
  'groups.create',
  'groups.update',
  'groups.delete',
]);

const PLATFORM_BOT_UPDATE_FIELDS = [
  'name',
  'title',
  'soul',
  'group',
  'model',
  'fallbackModel',
  'thinkingLevel',
  'defaultEnv',
  'maxDepth',
  'plugins',
  'pinned',
] as const;

export function resolvePlatformCapability(
  args: Record<string, unknown>,
): { capability: Capability | undefined; reason: string } {
  const action = String(args.action ?? '').trim().toLowerCase();
  if (!PLATFORM_WRITE_ACTIONS.has(action)) {
    return { capability: undefined, reason: '' };
  }
  const targetId = String(args.id ?? '').trim();
  const targetName = String(args.name ?? '').trim();
  if (action === 'bots.delete') {
    return {
      capability: 'platform.write',
      reason: targetId
        ? `平台写入操作：bots.delete（删除智能体 ${targetId}，移入回收站）`
        : '平台写入操作：bots.delete',
    };
  }
  if (action === 'bots.update') {
    const patchFields = PLATFORM_BOT_UPDATE_FIELDS.filter((key) => args[key] !== undefined);
    const parts: string[] = [];
    if (targetId) parts.push(targetId);
    if (patchFields.length > 0) parts.push(`修改 ${patchFields.join('、')}`);
    const detail = parts.join('，');
    return {
      capability: 'platform.write',
      reason: detail ? `平台写入操作：bots.update（${detail}）` : '平台写入操作：bots.update',
    };
  }
  const detail = targetId || targetName;
  return {
    capability: 'platform.write',
    reason: detail ? `平台写入操作：${action}（${detail}）` : `平台写入操作：${action}`,
  };
}

export function resolveBrowserWriteCapability(
  tool: string,
  args: Record<string, unknown>,
): { capability: Capability; reason: string } | undefined {
  if (!BROWSER_WRITE_TOOLS.has(tool)) return undefined;
  const uid = typeof args.uid === 'string' ? args.uid : '';
  const url = typeof args.url === 'string' ? args.url : '';
  const fileBase = typeof args.filePath === 'string' ? args.filePath.split(/[\\/]/).pop() || '' : '';
  const tabId = typeof args.tabId === 'number' ? String(args.tabId) : '';
  const hasCoords =
    typeof args.x === 'number' && Number.isFinite(args.x) && typeof args.y === 'number' && Number.isFinite(args.y);
  const detail =
    tool === 'browser_act'
      ? summarizeBrowserActSteps(args.steps)
      : tool === 'browser_navigate'
        ? `导航到 ${url}`
        : tool === 'browser_upload'
          ? `上传 ${fileBase}`
          : tool === 'browser_close'
            ? tabId
              ? `标签页 ${tabId}`
              : '本对话工作标签页'
            : uid
              ? `元素 ${uid}`
              : tool === 'browser_click' && hasCoords
                ? `坐标 (${args.x}, ${args.y})`
                : '';
  return {
    capability: 'extension.tool.write',
    reason: `浏览器写操作：${tool}${detail ? `（${detail}）` : ''}`,
  };
}
