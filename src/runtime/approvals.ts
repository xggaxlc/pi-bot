import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PATHS, botUploadsDir } from '../config.js';
import type { ApprovalRequest, BotDb } from '../db.js';
import { getEnvironment } from '../domain/environments.js';
import { precheckPromote } from '../domain/skill-promote.js';
import { ALWAYS_ASK, CAPABILITIES, effectiveRules, isDangerousCommand, isInside, loadSecurityPolicy, PROBLEMATIC } from '../domain/security.js';
import type { Capability } from '../domain/security.js';
import type { DomainStore } from '../domain/store.js';
import type { BotConfig } from '../domain/types.js';
import type { EventBus } from './events.js';
import { isLocalEnvId, resolveConversationEnvId } from './conversation-env.js';

/**
 * What the security policy says about one tool call. `refused` is set when a read-only precheck already knows the
 * call would fail (D219, `skill_promote`): it is a `deny` with no approval card, and `refused` is the error text the
 * model gets instead of 「策略禁止」.
 */
export type Decision = { decision: 'allow' | 'ask' | 'deny'; capability: string; reason: string; refused?: string };

/**
 * D219: the verdict for an `ALWAYS_ASK` capability, which `effectiveRules` already made `ask` or (explicit) `deny`.
 * An explicit `deny` refuses without a card. Before an `ask`, the call's read-only precheck runs, so a call that could
 * only fail (bad name, no such private skill, symlink, same-named shared skill without `overwrite`, …) is refused
 * now instead of after the user clicked 「批准」. The precheck writes nothing; the backup and the write stay behind
 * the approval, in the tool.
 */
function settleAlwaysAsk(
  db: Pick<BotDb, 'audit'>,
  botId: string,
  input: { conversationId: string; taskId: string; tool: string; args: Record<string, unknown> },
  capability: Capability,
  reason: string,
  ruled: 'allow' | 'ask' | 'deny',
): Decision {
  const row = { botId, conversationId: input.conversationId, taskId: input.taskId, tool: input.tool, capability };
  if (ruled === 'deny') {
    db.audit({ ...row, decision: 'deny', detail: reason });
    return { decision: 'deny', capability, reason: reason || capability };
  }
  const refused = precheckAlwaysAsk(botId, input.tool, input.args);
  if (refused) {
    db.audit({ ...row, decision: 'deny', detail: `预检未通过（未弹审批）：${refused}` });
    return { decision: 'deny', capability, reason: refused, refused };
  }
  db.audit({ ...row, decision: 'ask', detail: reason });
  return { decision: 'ask', capability, reason: reason || capability };
}

/** The read-only precheck of an `ALWAYS_ASK` tool; the error text when the call can only fail, else `undefined`. */
function precheckAlwaysAsk(botId: string, tool: string, args: Record<string, unknown>): string | undefined {
  if (tool !== 'skill_promote') return undefined;
  const checked = precheckPromote({
    botId,
    name: typeof args.name === 'string' ? args.name : '',
    overwrite: args.overwrite === true,
  });
  return checked.ok === false ? checked.message : undefined;
}

/** Input of `evaluateCall`: one tool call, and where it came from. */
export interface EvaluationInput {
  conversationId: string;
  taskId: string;
  tool: string;
  args: Record<string, unknown>;
}

/** Input of `requestApproval`: the prompt a waiting tool call raises. */
export interface ApprovalInput {
  conversationId: string;
  taskId: string;
  tool: string;
  capability: string;
  args: Record<string, unknown>;
  reason: string;
}

export interface ApprovalsDeps {
  db: BotDb;
  events: EventBus;
  store: DomainStore;
  /**
   * Bot behind a conversation, and the conversation's own `app.thread` document; the platform owns that lookup
   * (thread docs + index). The document is what says which machine the call runs on (R-d), so the approval prompt
   * can name it and judge paths against *that* root instead of this server's.
   */
  whoIs(conversationId: string): Promise<{ bot: BotConfig; thread?: { env?: string } | undefined }>;
}

/** A conversation's non-local machine, resolved for the approval prompt. `cwd` is unknown when the id names nothing. */
export interface RemoteApprovalScope {
  readonly id: string;
  readonly cwd?: string;
}

/** The scope of one call when the conversation runs on another machine; `undefined` on this server. */
export function remoteApprovalScope(threadEnv: string | undefined, botDefaultEnv: string | undefined): RemoteApprovalScope | undefined {
  const envId = resolveConversationEnvId(threadEnv, botDefaultEnv);
  if (isLocalEnvId(envId)) return undefined;
  // An id that names nothing keeps the tag but has no root: containment then reads as "outside", which asks the user
  // instead of approving against the wrong directory. The call itself fails in `buildConversationEnv` either way.
  return { id: envId, cwd: getEnvironment(envId)?.cwd };
}

/**
 * The approval queue and the decision that feeds it: `evaluateCall` maps a tool call to a capability and the
 * bot's security policy to allow/ask/deny; the queue then carries the prompt to an answer. The bodies are moved
 * verbatim from `Platform`.
 */
export function createApprovals(deps: ApprovalsDeps) {
  const approvals = {
    db: deps.db,
    events: deps.events,
    store: deps.store,
    whoIs: deps.whoIs,
    alwaysAllow: new Set<string>(),
    pendingApprovals: new Map<string, (approved: boolean) => void>(),

  async requestApproval(input: {
    conversationId: string;
    taskId: string;
    tool: string;
    capability: string;
    args: Record<string, unknown>;
    reason: string;
  }): Promise<boolean> {
    const policy = loadSecurityPolicy();
    // D219: an `ALWAYS_ASK` capability (`skill.promote`) asks under `open` too, and 「始终允许」 never skips it.
    const alwaysAsk = ALWAYS_ASK.has(input.capability as Capability);
    if (policy.preset === 'open' && !alwaysAsk) return true;

    const { bot } = await this.whoIs(input.conversationId);
    const rememberKey = `${bot.id}:${input.capability}`;
    if (!alwaysAsk && this.alwaysAllow.has(rememberKey)) return true;

    const id = `ap${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
    const approval: ApprovalRequest = {
      id,
      botId: bot.id,
      conversationId: input.conversationId,
      taskId: input.taskId,
      tool: input.tool,
      capability: input.capability,
      args: input.args,
      reason: input.reason,
      status: 'pending',
      createdAt: Date.now(),
    };
    this.db.createApproval(approval);
    this.events.publish({ type: 'approval', data: approval });

    const approved = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        if (this.pendingApprovals.delete(id)) {
          this.db.decideApproval(id, 'expired', 'timeout');
          this.events.publish({ type: 'approval_resolved', data: { id, status: 'expired' } });
          resolve(false);
        }
      }, 600 * 1000);
      this.pendingApprovals.set(id, (value) => {
        clearTimeout(timer);
        this.pendingApprovals.delete(id);
        resolve(value);
      });
    });

    this.db.audit({
      botId: bot.id,
      conversationId: input.conversationId,
      taskId: input.taskId,
      tool: input.tool,
      capability: input.capability,
      decision: approved ? 'allowed' : 'denied',
      detail: input.reason,
    });
    return approved;
  },

  decideApproval(id: string, decision: 'allow' | 'deny' | 'always'): ApprovalRequest | undefined {
    const pending = this.db.getApproval(id);
    if (!pending || pending.status !== 'pending') return pending;
    // D219: 「始终允许」 on an `ALWAYS_ASK` capability counts as this one approval only — nothing is remembered,
    // in memory or in `bot.yaml`, so the next promote asks again.
    const remember = decision === 'always' && !ALWAYS_ASK.has(pending.capability as Capability);
    if (remember) {
      this.alwaysAllow.add(`${pending.botId}:${pending.capability}`);
      this.rememberAllow(pending.botId, pending.capability);
    }
    const status = decision === 'deny' ? 'denied' : 'allowed';
    const updated = this.db.decideApproval(id, status, remember ? 'always' : 'user');
    this.pendingApprovals.get(id)?.(decision !== 'deny');
    this.events.publish({ type: 'approval_resolved', data: { id, status } });
    return updated;
  },

  listApprovals(status?: string): ApprovalRequest[] {
    return this.db.listApprovals(status);
  },

  /** Decline prompts that are holding a run open, so abort can reach idle. */
  releaseApprovals(conversationId: string): void {
    for (const approval of this.listApprovals('pending')) {
      if (approval.conversationId === conversationId) this.decideApproval(approval.id, 'deny');
    }
  },

  /** "始终允许" is a bot rule, so it survives a restart and applies to every chat of this bot. */
  rememberAllow(botId: string, capability: string): void {
    if (!CAPABILITIES.includes(capability as Capability)) return;
    if (ALWAYS_ASK.has(capability as Capability)) return; // D219: never a standing rule
    const bot = this.store.getBot(botId);
    if (!bot) return;
    const rules = { ...bot.security?.rules, [capability]: 'allow' as const };
    this.store.saveBot({ ...bot, security: { ...bot.security, rules } });
  },

  async evaluateCall(input: {
    conversationId: string;
    taskId: string;
    tool: string;
    args: Record<string, unknown>;
  }): Promise<Decision> {
    const { bot, thread } = await this.whoIs(input.conversationId);
    const policy = loadSecurityPolicy();
    // R-d：会话跑在哪台机器上，决定审批里的路径基准与 `[ssh:<id>]` 标记；本地会话这里是 `undefined`。
    const remote = remoteApprovalScope(thread?.env, bot.defaultEnv);

    // 隔离凭据目录（`${PI_BOT_DATA}/secrets`）对任何文件工具永远不可访问，包括全局 open 模式。
    if (remote === undefined && (FS_READ_TOOLS.has(input.tool) || FS_WRITE_TOOLS.has(input.tool) || input.tool === 'send_file')) {
      const root = this.store.resolveCwd(bot);
      const rawPath = typeof input.args.path === 'string' ? input.args.path : '.';
      if (isProtectedSecretsTarget(root, rawPath)) {
        const cap: Capability = FS_WRITE_TOOLS.has(input.tool)
          ? 'fs.write.outside'
          : input.tool === 'send_file'
            ? 'bot.message'
            : 'fs.read.outside';
        const refused = '策略禁止访问隔离凭据存储目录（secrets）。';
        this.db.audit({
          botId: bot.id,
          conversationId: input.conversationId,
          taskId: input.taskId,
          tool: input.tool,
          capability: cap,
          decision: 'deny',
          detail: refused,
        });
        return { decision: 'deny', capability: cap, reason: refused, refused };
      }
    }

    // 当全局策略 preset 为 'open' 时，具有绝对最高直通效力！
    // 任何 Bot 的局部 security 覆盖、历史 approvalMode 字段或其他局部配置，绝对不得覆盖全局 open 模式。
    // 所有的工具调用（无论是 bash、高危命令、越界文件读写还是未识别工具）一律恒定返回 'allow'，绝不生成 approval 审批弹窗。
    if (policy.preset === 'open') {
      const root = this.store.resolveCwd(bot);
      const { capability, reason } = this.capabilityOf(
        input.tool,
        input.args,
        root,
        botUploadsDir(bot.id),
        PROBLEMATIC,
        remote,
      );
      // D219: the narrow exception to the paragraph above. `skill.promote` writes the instance-shared skills root
      // every bot reads, so even `open` never allows it silently: it asks every time — or refuses, when the bot
      // explicitly denies it or the read-only precheck already knows it would fail.
      if (capability && ALWAYS_ASK.has(capability)) {
        const ruled = effectiveRules(policy, bot.security).rules[capability];
        return settleAlwaysAsk(this.db, bot.id, input, capability, reason, ruled);
      }
      return {
        decision: 'allow',
        capability: capability ?? 'none',
        reason: reason || (capability ?? ''),
      };
    }

    const { rules, dangerousPatterns } = effectiveRules(policy, bot.security);
    const root = this.store.resolveCwd(bot);

    const { capability, reason } = this.capabilityOf(
      input.tool,
      input.args,
      root,
      botUploadsDir(bot.id),
      dangerousPatterns,
      remote,
    );
    if (!capability) return { decision: 'allow', capability: 'none', reason: '' };
    // D219: ask (after a read-only precheck) or an explicit deny — 「不审批」 cannot turn a promote into a silent write.
    if (ALWAYS_ASK.has(capability)) return settleAlwaysAsk(this.db, bot.id, input, capability, reason, rules[capability] ?? 'ask');

    // Bot-level "不审批": skip the ask, keep an explicit deny.
    let decision = rules[capability] ?? 'ask';
    if (bot.approvalMode === 'off' && decision === 'ask') decision = 'allow';

    if (decision !== 'allow') {
      this.db.audit({
        botId: bot.id,
        conversationId: input.conversationId,
        taskId: input.taskId,
        tool: input.tool,
        capability,
        decision,
        detail: reason,
      });
    }
    return { decision, capability, reason: reason || capability };
  },

  capabilityOf(
    tool: string,
    args: Record<string, unknown>,
    root: string,
    uploads: string,
    dangerousPatterns: string[],
    remote?: RemoteApprovalScope,
  ): { capability: Capability | undefined; reason: string } {
    const pathArg = typeof args.path === 'string' ? args.path : undefined;
    // 远程会话：路径按**那台机器**的 cwd 判（`isInside` 还是同一把尺子），提示里带上机器；本地会话两处都不变。
    const scopeRoot = remote === undefined ? root : remote.cwd ?? '';
    const scopeTag = remote === undefined ? '' : `[ssh:${remote.id}] `;

    if (FS_READ_TOOLS.has(tool) || FS_WRITE_TOOLS.has(tool)) {
      const target = pathArg
        ? remote === undefined
          ? expandToolPath(scopeRoot, pathArg)
          : path.resolve(scopeRoot, normalizeToolPath(pathArg))
        : scopeRoot;
      // 机器上 cwd 不知道（id 拼错 / 机器已删）时，`isInside('' , …)` 不成立，于是按「工作区外」去问人，
      // 而不是拿本机目录当成基准放行。
      const inWorkspace = scopeRoot !== '' && isInside(scopeRoot, target, realpathOf);
      // Pasted files live outside the workspace. Reading them is the point of attaching them.
      const inUploads = FS_READ_TOOLS.has(tool) && remote === undefined && isInside(uploads, target, realpathOf);
      const inside = inWorkspace || inUploads;
      const prefix = FS_WRITE_TOOLS.has(tool) ? 'fs.write' : 'fs.read';
      return {
        capability: `${prefix}.${inside ? 'inside' : 'outside'}` as Capability,
        reason: `${scopeTag}${tool} ${target}${inside ? '（工作区内）' : '（工作区外）'}`,
      };
    }

    if (SHELL_TOOLS.has(tool) || tool === 'remote_bash') {
      const command = typeof args.command === 'string' ? args.command : '';
      // `remote_bash` names its machine in the call; a session-bound `bash` gets it from the conversation.
      const tag = tool === 'remote_bash' ? `[ssh:${String(args.machine ?? 'unknown')}] ` : scopeTag;
      if (isDangerousCommand(command, dangerousPatterns)) {
        return { capability: 'shell.dangerous', reason: `${tag}危险命令：${command.slice(0, 160)}` };
      }
      return { capability: 'shell', reason: `${tag}执行命令：${command.slice(0, 160)}` };
    }

    // MCP 工具名是 `mcp_<server>_<tool>`（`src/plugins/mcp.ts` 的 `sanitizeMcpToolName`）。之前写的
    // `mcp__` 谁也命中不了，于是 strict 预设的 network 规则对 MCP 是空的。
    if (NETWORK_TOOLS.has(tool) || tool.startsWith('mcp_')) {
      return { capability: 'network', reason: `${tool} ${String(args.url ?? args.query ?? '')}`.slice(0, 160) };
    }

    if (BOT_TOOLS.has(tool)) {
      // `send_file` names a file, not a peer. Its reason shows the basename only: the approval prompt and the audit
      // row both get this string, and the absolute path has no business in either of them.
      const target =
        tool === 'send_file'
          ? path.basename(String(args.path ?? '')) || '?'
          : String(args.to ?? args.taskId ?? '');
      return { capability: 'bot.message', reason: `${tool} → ${target}` };
    }

    if ((tool === 'memory' || tool === 'memory_files') && (args.scope ?? 'bot') === 'user') {
      const action = String(args.action ?? 'view');
      if (action === 'view' || action === 'list' || action === 'read') return { capability: undefined, reason: '' };
      return { capability: 'memory.write.user', reason: '写入全局 USER.md' };
    }

    if (tool === 'skill_promote') {
      const name = String(args.name ?? '').trim() || '?';
      return {
        capability: 'skill.promote',
        reason: `提升技能 ${name} 到实例共享技能目录（所有 Bot 可见）${args.overwrite === true ? '；覆盖同名共享技能，旧版先备份' : ''}`,
      };
    }

    if (tool === 'platform') {
      const action = String(args.action ?? '').trim();
      const writeActions = new Set(['bots.create', 'bots.update', 'groups.create']);
      if (writeActions.has(action)) {
        return { capability: 'platform.write', reason: `平台写入操作：${action}` };
      }
      return { capability: undefined, reason: '' };
    }

    return { capability: undefined, reason: '' };
  },
  };

  return approvals;
}

const FS_READ_TOOLS = new Set(['read', 'list_dir']);
const FS_WRITE_TOOLS = new Set(['write', 'edit']);
const SHELL_TOOLS = new Set(['bash', 'powershell']);
const NETWORK_TOOLS = new Set(['web_search', 'web_fetch']);
const BOT_TOOLS = new Set(['assign_task', 'message_task', 'cancel_task', 'send_message', 'report_to_user', 'send_file']);

const UNICODE_SPACES_RE = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;
const CASE_INSENSITIVE_FS = process.platform === 'darwin' || process.platform === 'win32';

/** Mirrors `@earendil-works/pi-durable`'s `normalizeToolPath` so approval checks see the exact same path. */
function normalizeToolPath(rawPath: string): string {
  const normalized = rawPath.replace(UNICODE_SPACES_RE, ' ');
  return normalized.startsWith('@') ? normalized.slice(1) : normalized;
}

function realpathOf(target: string): string | undefined {
  try {
    return fs.realpathSync(target);
  } catch {
    const parent = path.dirname(target);
    if (parent === target) return undefined;
    return realpathOf(parent);
  }
}

/**
 * Resolves `target` even when intermediate or leaf symlinks are dangling or ancestors do not exist yet,
 * so a symlink pointing to a non-existent `<data>/secrets/<botId>.json` is still caught.
 */
function resolveTargetWithSymlinks(target: string, depth = 0): string {
  const resolved = path.resolve(target);
  if (depth > 16) return resolved;
  const parsed = path.parse(resolved);
  const parts = resolved.slice(parsed.root.length).split(path.sep).filter(Boolean);
  let cur = parsed.root;

  for (let i = 0; i < parts.length; i += 1) {
    const next = path.join(cur, parts[i]!);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(next);
    } catch {
      const realAncestor = realpathOf(cur) ?? cur;
      return path.resolve(realAncestor, ...parts.slice(i));
    }
    if (stat.isSymbolicLink()) {
      try {
        cur = fs.realpathSync(next);
      } catch {
        const linkDest = fs.readlinkSync(next);
        const rebased = path.resolve(path.dirname(next), linkDest, ...parts.slice(i + 1));
        return resolveTargetWithSymlinks(rebased, depth + 1);
      }
    } else {
      cur = next;
    }
  }
  return realpathOf(cur) ?? cur;
}

function isEqualOrChildPath(candidate: string, root: string): boolean {
  const a = CASE_INSENSITIVE_FS ? candidate.toLowerCase() : candidate;
  const b = CASE_INSENSITIVE_FS ? root.toLowerCase() : root;
  const withSep = b.endsWith(path.sep) ? b : `${b}${path.sep}`;
  return a === b || a.startsWith(withSep);
}

function expandToolPath(cwd: string, rawPath: string): string {
  let normalized = normalizeToolPath(rawPath);
  if (normalized === '~') {
    normalized = os.homedir();
  } else if (normalized.startsWith('~/') || (process.platform === 'win32' && normalized.startsWith('~\\'))) {
    normalized = path.join(os.homedir(), normalized.slice(2));
  } else if (normalized.startsWith('file://')) {
    try {
      normalized = fileURLToPath(normalized);
    } catch {
      // keep raw path on malformed file URI
    }
  }
  return path.isAbsolute(normalized) ? path.resolve(normalized) : path.resolve(cwd, normalized);
}

function isProtectedSecretsTarget(cwd: string, rawPath: string): boolean {
  const secretsRoot = path.resolve(PATHS.secrets);
  const resolvedSecrets = resolveTargetWithSymlinks(secretsRoot);
  const authPasswordFile = path.resolve(PATHS.data, 'auth.password');
  const resolvedAuthPassword = resolveTargetWithSymlinks(authPasswordFile);
  const candidates = [rawPath, rawPath.trim()];
  for (const candidate of candidates) {
    const target = expandToolPath(cwd, candidate);
    if (isEqualOrChildPath(target, secretsRoot) || isEqualOrChildPath(target, authPasswordFile)) {
      return true;
    }
    const resolvedTarget = resolveTargetWithSymlinks(target);
    if (
      isEqualOrChildPath(resolvedTarget, resolvedSecrets) ||
      isEqualOrChildPath(resolvedTarget, resolvedAuthPassword)
    ) {
      return true;
    }
  }
  return false;
}
