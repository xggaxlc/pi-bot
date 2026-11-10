/**
 * 「全部停止」按钮上的数字（W-e / G-24，07-spec-web-batch2 §1）。
 *
 * 按钮原来数的是 `toBotId === 本 Bot || fromBotId === 本 Bot` 的进行中工单，于是**别人派给这个 Bot 的工单**
 * （inbound）也被算进「会停几项」——可后端 `stopAllWork` 根本不碰它（那是派活方的资产）。数字比真正会停的多，
 * 用户按下去就发现有一项还在跑。
 *
 * 这里把后端 `WorkService.listInitiated`（`src/runtime/work.ts`）的**任务那一半**照搬成纯函数：口径只有一处，
 * 客户端不需要为了对齐数字再请求一次 preview，也不需要照抄「toBotId || fromBotId」这种近似。
 *
 * 走法（与 `listInitiated` 逐条对应）：
 * 1. 起点 `origins` = 当前 DM 的 conversationId；
 * 2. 本 Bot 自己发起的工单开出的工单会话（`taskConversationId`）也算起点 —— 别人派来的活它再派出去的下游仍要停；
 * 3. 从起点广度优先找 `fromConversationId` 落在当前会话、状态是 queued/running 的工单，沿 `taskConversationId`
 *    继续往下走；
 * 4. inbound（`toBotId` 是本 Bot，但 `fromConversationId` 不在起点里、自己也没被第 3 步收进来）不计入。
 *
 * 分身不进这个数字：客户端没有分身列表（轮询在 `SubagentsSection` 里），工单里也没有它。
 */

/** 这里只读这几个字段：后端 `BoardTask` 有，测试夹具可以不造整行。 */
export interface StoppableTaskSource {
  id: string;
  status: string;
  toBotId: string;
  fromConversationId: string;
  conversationId: string | null;
  /** 工单会话；空 / 等于 `conversationId` 表示这行没有独立会话。 */
  taskConversationId?: string | null;
}

const IN_FLIGHT = new Set(['queued', 'running']);

/**
 * 会停掉的**工单**数（不含这一轮回答、不含分身）。按钮数字 = 这个 + (`liveState.running` ? 1 : 0)。
 */
export function stoppableTaskCount(input: {
  botId: string;
  conversationId: string;
  tasks: readonly StoppableTaskSource[];
}): number {
  const { botId, conversationId, tasks } = input;
  if (!botId || !conversationId) return 0;

  const origins = new Set<string>([conversationId]);
  for (const task of tasks) {
    if (task.toBotId !== botId) continue;
    const session = task.taskConversationId;
    if (!session || session === conversationId) continue;
    origins.add(session);
  }

  const counted = new Set<string>();
  const visited = new Set<string>();
  const pending = [...origins];
  while (pending.length > 0) {
    const session = pending.shift()!;
    if (visited.has(session)) continue;
    visited.add(session);
    for (const task of tasks) {
      if (!IN_FLIGHT.has(task.status)) continue;
      if (task.fromConversationId !== session) continue;
      if (counted.has(task.id)) continue;
      counted.add(task.id);
      // 只有开出了独立工单会话的工单才继续往下走：跑在执行方 dm 里的行（没有会话）属于那个 dm 的主人。
      const next = task.taskConversationId;
      if (next && next !== task.conversationId) pending.push(next);
    }
  }
  return counted.size;
}

/** 「全部停止」按钮上的数字：会停的工单 + 这一轮回答（在跑时算 1）。 */
export function stoppableCount(input: {
  botId: string;
  conversationId: string;
  tasks: readonly StoppableTaskSource[];
  turn: boolean;
}): number {
  return stoppableTaskCount(input) + (input.turn ? 1 : 0);
}
