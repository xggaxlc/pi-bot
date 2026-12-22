/**
 * 一次性审批票据：在 `follow_policy` 交互式审批场景下，ACP 客户端先发 `session/request_permission`，
 * 用户批准后再进本地 MCP 桥执行同一工具调用。绑定 conversationId + botId + agentId + turnId（并记录
 * approvalId）以及精确参数指纹 + 短 TTL 消费一次，避免同一操作弹两次审批卡，同时确保参数被篡改、
 * 跨会话/跨工具/跨 bot/跨 agent 重放、重复调用、或 `permissionMode: 'auto_allow'` 时桥接层严格拦住。
 */

export const DEFAULT_ONE_SHOT_APPROVAL_TTL_MS = 60_000;
const MAX_TICKETS_PER_SCOPE = 32;

export interface OneShotApprovalScope {
  conversationId: string;
  botId: string;
  agentId: string;
  turnId?: string;
  approvalId?: string;
}

interface ApprovalTicket {
  conversationId: string;
  botId: string;
  agentId: string;
  turnId?: string;
  approvalId?: string;
  fingerprint: string;
  expiresAt: number;
}

function canonicalizeValue(value: unknown, seen: WeakSet<object>): unknown {
  if (value === null || typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string') {
    return value;
  }
  if (typeof value !== 'object') {
    return String(value);
  }
  if (seen.has(value)) {
    return '[Circular]';
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => (item === undefined ? null : canonicalizeValue(item, seen)));
    }
    // 使用无原型对象，防止 JSON.parse 生成的自有 "__proto__" 键落入 setter 被静默丢弃。
    const out = Object.create(null) as Record<string, unknown>;
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    for (const [k, v] of entries) {
      Object.defineProperty(out, k, {
        value: canonicalizeValue(v, seen),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

/** 递归排序对象键、保留自有 "__proto__" 键、丢弃 undefined、保留数组顺序，生成稳定指纹 `${tool}:${canonicalJson}`。 */
export function canonicalToolArgsFingerprint(tool: string, args: Record<string, unknown>): string {
  return `${tool}:${JSON.stringify(canonicalizeValue(args ?? {}, new WeakSet()))}`;
}

function isValidScope(scope: OneShotApprovalScope): boolean {
  return Boolean(scope.conversationId && scope.botId && scope.agentId);
}

function scopeKey(scope: OneShotApprovalScope): string {
  return JSON.stringify([scope.conversationId, scope.botId, scope.agentId]);
}

export class OneShotApprovalStore {
  private readonly ticketsByScope = new Map<string, ApprovalTicket[]>();

  constructor(
    private readonly now: () => number = () => Date.now(),
    private readonly ttlMs: number = DEFAULT_ONE_SHOT_APPROVAL_TTL_MS,
  ) {}

  record(scope: OneShotApprovalScope, tool: string, args: Record<string, unknown>): boolean {
    if (!isValidScope(scope) || !tool) return false;
    const now = this.now();
    const key = scopeKey(scope);
    const list = this.pruneList(key, now);
    list.push({
      conversationId: scope.conversationId,
      botId: scope.botId,
      agentId: scope.agentId,
      ...(scope.turnId !== undefined ? { turnId: scope.turnId } : {}),
      ...(scope.approvalId !== undefined ? { approvalId: scope.approvalId } : {}),
      fingerprint: canonicalToolArgsFingerprint(tool, args),
      expiresAt: now + Math.max(1, this.ttlMs),
    });
    if (list.length > MAX_TICKETS_PER_SCOPE) {
      list.splice(0, list.length - MAX_TICKETS_PER_SCOPE);
    }
    this.ticketsByScope.set(key, list);
    return true;
  }

  consume(scope: OneShotApprovalScope, tool: string, args: Record<string, unknown>): boolean {
    if (!isValidScope(scope) || !tool) return false;
    const now = this.now();
    const key = scopeKey(scope);
    const list = this.pruneList(key, now);
    if (list.length === 0) {
      this.ticketsByScope.delete(key);
      return false;
    }
    const target = canonicalToolArgsFingerprint(tool, args);
    const idx = list.findIndex(
      (item) =>
        item.fingerprint === target &&
        item.conversationId === scope.conversationId &&
        item.botId === scope.botId &&
        item.agentId === scope.agentId &&
        item.turnId === scope.turnId &&
        (scope.approvalId === undefined || item.approvalId === scope.approvalId),
    );
    if (idx === -1) return false;
    list.splice(idx, 1);
    if (list.length === 0) this.ticketsByScope.delete(key);
    else this.ticketsByScope.set(key, list);
    return true;
  }

  clearForConversation(conversationId: string): void {
    for (const [key, list] of this.ticketsByScope.entries()) {
      const remaining = list.filter((item) => item.conversationId !== conversationId);
      if (remaining.length === 0) this.ticketsByScope.delete(key);
      else if (remaining.length !== list.length) this.ticketsByScope.set(key, remaining);
    }
  }

  clearAll(): void {
    this.ticketsByScope.clear();
  }

  private pruneList(key: string, now: number): ApprovalTicket[] {
    const existing = this.ticketsByScope.get(key);
    if (!existing) return [];
    const alive = existing.filter((item) => item.expiresAt > now);
    if (alive.length === 0) this.ticketsByScope.delete(key);
    else if (alive.length !== existing.length) this.ticketsByScope.set(key, alive);
    return alive;
  }
}
