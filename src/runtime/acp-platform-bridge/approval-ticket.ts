/**
 * 一次性审批票据：在 `follow_policy` 交互式审批场景下，ACP 客户端先发 `session/request_permission`，
 * 用户批准后再进本地 MCP 桥执行同一工具调用。用精确参数指纹 + 短 TTL 消费一次，避免同一操作弹两次审批卡，
 * 同时确保参数被篡改、重复调用、或 `permissionMode: 'auto_allow'`（不产生票据）时桥接层仍然严格拦住。
 */

export const DEFAULT_ONE_SHOT_APPROVAL_TTL_MS = 60_000;
const MAX_TICKETS_PER_CONV = 32;

interface ApprovalTicket {
  fingerprint: string;
  expiresAt: number;
}

function canonicalizeValue(value: unknown): unknown {
  if (value === null || typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : canonicalizeValue(item)));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    for (const [k, v] of entries) {
      out[k] = canonicalizeValue(v);
    }
    return out;
  }
  return String(value);
}

/** 递归排序对象键、丢弃 undefined、保留数组顺序，生成稳定指纹 `${tool}:${canonicalJson}`。 */
export function canonicalToolArgsFingerprint(tool: string, args: Record<string, unknown>): string {
  return `${tool}:${JSON.stringify(canonicalizeValue(args ?? {}))}`;
}

export class OneShotApprovalStore {
  private readonly ticketsByConversation = new Map<string, ApprovalTicket[]>();

  constructor(
    private readonly now: () => number = () => Date.now(),
    private readonly ttlMs: number = DEFAULT_ONE_SHOT_APPROVAL_TTL_MS,
  ) {}

  record(conversationId: string, tool: string, args: Record<string, unknown>): void {
    const now = this.now();
    const list = this.pruneList(conversationId, now);
    list.push({
      fingerprint: canonicalToolArgsFingerprint(tool, args),
      expiresAt: now + Math.max(1, this.ttlMs),
    });
    if (list.length > MAX_TICKETS_PER_CONV) {
      list.splice(0, list.length - MAX_TICKETS_PER_CONV);
    }
    this.ticketsByConversation.set(conversationId, list);
  }

  consume(conversationId: string, tool: string, args: Record<string, unknown>): boolean {
    const now = this.now();
    const list = this.pruneList(conversationId, now);
    if (list.length === 0) {
      this.ticketsByConversation.delete(conversationId);
      return false;
    }
    const target = canonicalToolArgsFingerprint(tool, args);
    const idx = list.findIndex((item) => item.fingerprint === target);
    if (idx === -1) return false;
    list.splice(idx, 1);
    if (list.length === 0) this.ticketsByConversation.delete(conversationId);
    else this.ticketsByConversation.set(conversationId, list);
    return true;
  }

  clearForConversation(conversationId: string): void {
    this.ticketsByConversation.delete(conversationId);
  }

  clearAll(): void {
    this.ticketsByConversation.clear();
  }

  private pruneList(conversationId: string, now: number): ApprovalTicket[] {
    const existing = this.ticketsByConversation.get(conversationId);
    if (!existing) return [];
    const alive = existing.filter((item) => item.expiresAt > now);
    if (alive.length === 0) this.ticketsByConversation.delete(conversationId);
    else if (alive.length !== existing.length) this.ticketsByConversation.set(conversationId, alive);
    return alive;
  }
}
