# C1-c 实施规格 · 全部停止

> 基线 `origin/master` @ `010049d`。只覆盖这一次实现（API + 可选工具 + `test/stop-all.test.ts`）。
> 不做：前端菜单（W-g）、C1-d 进展、C1-e 续用、C1-f/f2 账本、T-d 提示词。决策沿用已拍板的 C1-1 = B、C1-1b = A+C、D131.4、D118、D42，不新编号。
> 设计原文：[01 §3.6](01-bot-session-collab.md)、[00 的 C1-c 行](00-overview.md)。用户可见的句子以 [07-web-copy](07-web-copy.md) 为准；[07 §7.5](07-web-interaction-draft.md) 的平铺数组由前端从本规格的分组响应映射，后端不另做一套字段。

## 0. 结论

新增 `GET/POST /api/bots/:id/stop-all`，编排放在 `Platform.stopAllWork`，列举和取消放在 `WorkService`。顺序固定：**停 DM 当前回合（普通 abort，不带 `background`）→ 按工作树逐项 `cancelTask` / `cancelSubagent` → 再扫一遍**。默认跳过定时运行。预览和执行共用一个列举函数。

不调用 `conversation.abort(ctx, { background: true })`。它会连带停掉挂在 DM 上的定时运行（`scheduler.ts` 创建 run 时 `background: true`），并且不走 `cancelTask` / `cancelSubagent`，看板行停在「运行中」。

回滚：revert 实现 PR。无表结构、无配置、无新 entry kind。`abortThread`（停这一轮）保持现状。

## 1. 接口

路由写在 `src/routes/bots.ts`，只校验和转发。Bot 不存在与 `GET /api/bots/:id` 一样：404 `{ error: 'Bot 不存在' }`。

`conversationId` 必填，且必须是该 Bot 的 DM（`ensureDmThread` 的 id）。不是 DM → 400 `{ error: '全部停止只作用于这个 Bot 的主会话' }`，不写库。

```ts
type StopAllKind = 'task' | 'subagent';

interface StopAllTask {
  id: string;
  title: string;
  status: 'queued' | 'running' | 'cancelled' | 'failed';
  toBotId: string;
  notStarted: boolean; // runtimeTaskId == null
}

interface StopAllSubagent {
  id: string;
  title: string;
  status: 'queued' | 'running' | 'cancelled' | 'failed';
  parentConversationId: string;
}

interface StopAllRoutine {
  id: string;       // scheduled_tasks.id
  runId: string;    // 正在跑的 scheduled_task_runs.id
  title: string;
  nextRunAt: number | null;
}

interface StopAllInbound {
  id: string;
  title: string;
  fromBotId: string;
  status: 'queued' | 'running';
}

/** GET /api/bots/:id/stop-all/preview?conversationId= */
interface StopAllPreview {
  botId: string;
  conversationId: string;
  turn: boolean; // 该 DM 的 live.running
  willStop: { tasks: StopAllTask[]; subagents: StopAllSubagent[] };
  kept: { routines: StopAllRoutine[]; inbound: StopAllInbound[] };
  queuedUserMessages: number; // 只数排队的 app.chat 用户消息
  truncated: boolean;
}

/** POST /api/bots/:id/stop-all  body */
interface StopAllRequest {
  conversationId: string;
  reason?: string; // 缺省「全部停止」，传给 cancelTask / cancelSubagent
}

interface StopAllResult {
  ok: true;
  stopped: {
    tasks: StopAllTask[];       // 落库后的 status：cancelled，或 D42 的 failed
    subagents: StopAllSubagent[];
    routines: [];               // 恒为空。C1-1 = B，不要加「连带停定时」开关
  };
  kept: { routines: StopAllRoutine[]; inbound: StopAllInbound[] };
  failed: Array<{ id: string; kind: StopAllKind; title: string; error: string }>;
  left: Array<{ id: string; kind: StopAllKind; title: string }>; // 补扫之后仍非终态
  requeuedUserMessages: number;
  requeueFailed: boolean;
  truncated: boolean;
}
```

单项失败不升成 5xx：HTTP 200，该项进 `failed`，其余继续。只有「Bot/DM 校验通过之后、第一笔取消之前」编排自己抛错，才 500，此时树还没动，可以安全重试。

`queuedUserMessages` 只数收件箱里 `entry.kind === 'app.chat'` 的用户消息。派发、回执、`message_task`、`send_message` 不进这个数字，也仍按现有规则处理（见 §6），不要为了这个计数字段改过滤条件。

系统提示是 DM 上的 display-only `type:'write'` / `app.note`（与 `noteInterruptedHandoffs` 相同，不进模型，不用 `report_to_user`）：

- 停到了任务或分身：`已停止：{n} 个任务、{m} 个后台任务。定时任务没有停。`（n、m 为 0 也写上）
- 只停了这一轮：`已停止这一轮回答。定时任务没有停。`
- 什么都没停（幂等再点）：不写 note

### 1.1 工具 `stop_all_work`（与 UI 同一实现）

挂在 `createBotCommPlugin`，和 `cancel_task` 并列。参数只有可选 `reason?: string`。Bot 与会话取 `whoIs(当前会话)`，不接 botId。

只允许从**该 Bot 的 DM** 调用。工单会话、分身会话、`sched:` 定时会话返回 `ok: false`，文案：`全部停止只能从主会话调用。要停当前工单用 cancel_task，要停一个分身用 cancel_subagent。` 不执行。

成功时 `details` 放 `StopAllResult`，`message` 用上面同一句系统提示。description 写明：停掉本 Bot 发起的工单（含下游）和自己的分身；不停定时运行；不停别人派来的工单。提示词正文本 PR 不改。

## 2. 算法

`listInitiated(botId)` 是预览和执行的唯一列举。执行开始时重算，不信预览响应，也不接受客户端传来的 id 列表。

**起源会话**（切换账本前）：

1. 该 Bot 的 DM。
2. 它自己的工单会话：`toBotId === botId` 且 `taskConversationId` 非空且不等于 `conversationId`（与 `cancelOwnedWork` 一样，执行会话就是 DM 的历史行没有私有会话，不拿来当起源）。

**该 Bot 发起的**（非终态 = `queued` | `running`）：

- 工单：`listTasks({ fromConversationId: 起源, status, limit: 1000 })`
- 分身：`listSubagents({ parentConversationId: 起源, status, limit: 1000 })`

然后按 `cancelOwnedWork` 的同一守卫往下展开：只从私有 `taskConversationId` 再查子工单和子分身。预览里的「含下游」靠这一步，不要另写一套条件。别人派来的工单（`toBotId === botId` 且 `fromConversationId` 不在起源里）放进 `kept.inbound`，不展开进 `willStop`；但它的工单会话若在起源里，从那个会话派出的下游仍算本 Bot 发起，要停。

定时运行：`listScheduledTasks({ botId })` 里 `runningRunId != null` 的进 `kept.routines`。未在跑的定时任务不列入。D121 把定时运行派出的工单的 `fromConversationId` 改写成 DM，那些工单算「从 DM 派出」，**会停**；定时运行本身不停。

`limit` 显式传 1000，不用默认的 `BOARD_PAGE`（200）。某次查询返回满页则 `truncated: true`，仍只处理取到的；note 追加「还有未列出的工作，停完请再点一次。」（与弹窗同一句，见 `07-web-copy.md` §5.4）。不要用 `until = createdAt - 1` 翻页：同一毫秒的行会被漏掉。

**POST 顺序**（不要调用 `abortThread`，它会立刻重投，模型可能在取消过程中又派活）：

1. `abortWithQueueRecovery(dm)`：快照队列、只在 `live.running` 时 `conversation.abort(ctx)`（不带 `background`）、`releaseApprovals`、`markInterruptedHandoffs`。拿到 `withdrawn`，先不重投。
2. 对**这一次** `listInitiated` 的根工单（从起源直接派出、仍非终态，不含展开出来的下游）调 `cancelTask`。整次停止共用一个 `seen`。下游和下游会话里的分身由现有递归取消。
3. 对起源上的分身调 `cancelSubagent`。`cancelOwnedWork` 扫的是**执行会话**，扫不到挂在 DM 上的分身，这一步不能省。
4. 再调一次 `listInitiated`。新出现的工单再 `cancelTask`，新出现的分身再 `cancelSubagent`（仍用同一个 `seen`）。只补扫这一轮；补扫过程中又出现的写入 `left`，不追第三轮。
5. `requeueWithdrawn` + `noteInterruptedHandoffs`，两个方法原样调用。然后写 §1 的系统提示。
6. 按落库状态填 `stopped`：`cancelTask` 成功是 `cancelled`；第 1 步里 D42 已写成 `failed` 的历史行保持 `failed`，不要改回 `cancelled`。同一 id 只出现一次。

`Platform.cancelTask` 不把 `seen` 露给工具。`seen` 只在 `WorkService` 内部从 `stopAll` 传给已有的 `cancelTask(input, seen)`。

## 3. 为什么不用整树 abort

`dm.abort(ctx, { background: true })` 会遍历整棵所有权树，但定时运行也以 `background: true` 挂在同一条 DM 上，会一起被停掉；整树 abort 也不更新看板行和分身行。所以全部停止必须显式逐项走现有取消路径。`abortThread` 继续不带 `background`（D131.4，停这一轮）。

## 4. 失败路径

| 情况 | 结果 |
|---|---|
| Bot 不存在 | 404 `{ error: 'Bot 不存在' }`。预览和执行相同 |
| `conversationId` 缺失或不是该 Bot 的 DM | 400，看板、分身、队列都不变 |
| 某一项 `cancelTask` / `cancelSubagent` 抛错 | 200，该项进 `failed`（`error` 用 `Error.message`，不给栈），其余继续。已经是终态的返回值不算失败，跳过 |
| 取消过程中新建的工作 | 第 4 步补扫取消，进 `stopped`。补扫期间再生的进 `left`，不报 5xx |
| 重复调用（已经停干净，DM 空闲） | 200，`stopped` 三个数组为空，`failed` 为空，不写第二条 note。空闲 DM 不 `abort`，队列不动（[D118](../archive/decisions-history.md) 第 4 条） |
| 重投中途抛错 | 200，`requeueFailed: true`，`requeuedUserMessages` 是已经放回去的用户消息数。withdrawn 列表只在内存里，重试补不回来。不要为此改 D118，也不要做持久化补投 |
| 两次 POST 重叠 | 不加锁。两次都 200；同一行只会被成功取消一次 |

## 5. 测试

新文件 `test/stop-all.test.ts`。搭夹具照 `test/collaboration-v2.test.ts`（`PI_BOT_NO_SERVE=1`，`provider: 'nope'`，`assignTask` / `spawnSubagent` 走真 harness）。不要照 `test/stop-order.test.ts`，那个测的是进程 `stop()`。竞态不要 `sleep` 赌：`Platform.stopAllWork` 的第二参 `options.beforeRescan` 只给测试，HTTP 不接收、不转发。

| # | 场景 | 期望 |
|---|---|---|
| 1 | A 的 DM `assignTask` 给 B；等 B 的 `taskConversationId` 出现后，从**该工单会话**再派给 C；A 的 DM 再 `spawnSubagent`。`POST` A 的 stop-all | A→B、B→C 均为 `cancelled`；A 的分身 `cancelled`；C 的执行会话不再跑。`stopped.routines` 为 `[]` |
| 2 | 同上，`beforeRescan` 里从 A 的 DM 再派一单 D；钩子返回后又派一单 E | D 在 `stopped`；E 在 `left` 且仍非终态；没有第三轮取消 |
| 3 | A 有一条 `runningRunId != null` 的定时任务（运行行直接写入，参照 `test/scheduler.test.ts`）。同时有一张进行中的外派工单。stop-all | 运行行仍是 `running`，对应 harness task 未被 abort；`kept.routines` 含该 schedule id；外派工单 `cancelled` |
| 4 | 先 `GET` preview，再 `POST`（中途不新建） | preview 不改变任何 status。`willStop` 的 id 集合等于 `stopped` 的 id 集合；`kept.routines` 与 `kept.inbound` 的 id 不变；`turn` 与执行前的 `live.running` 一致 |
| 5 | 第 1 条成功后再 `POST` 一次，DM 空闲，队列里有一条用户 `app.chat` | 200；`stopped` 全空；不追加第二条「已停止」note；该用户消息仍在队列 |
| 6 | 三张外派里让中间那次 `cancelTask` 抛错（测试替身，测完卸掉） | 200；另外两张 `cancelled`；`failed.length === 1` 且 `error` 无栈 |
| 7 | 未知 bot id；以及 `conversationId` 传成另一个 Bot 的 DM | 404 与 400；对应用例的任务行 status 不变 |
| 8 | A 派给 B 的工单进行中，B 又从工单会话派给 C，并开了一个分身。对 **B** stop-all | A→B 仍 `running`，出现在 `kept.inbound`；B→C 与那个分身 `cancelled` |
| 9 | DM 队列有一条用户消息、一条非派发回执、一条仍排队的派发（照 `test/interrupt-handoff.test.ts` 的队列造法）。stop-all | 用户消息和回执按原顺序回到队列；派发不重投。不改 `interrupt-handoff.test.ts` 的既有断言 |

## 6. 与已落地实现对账

| 已有 | 本 PR |
|---|---|
| `WorkService.cancelTask`（`work.ts`，含 `seen`） | 复用。不改工具 `cancel_task` 的参数和文案 |
| `WorkService.cancelSubagent` | 复用。`fromBotId` 传本 Bot，权限判断不变 |
| `cancelOwnedWork` | 复用，当作下游取消。不删会话匹配，不改它的 `limit: 500` / `200`。按 `parent_work_id` 递归是 C1-f2 的事，本 PR 不建 `work_items` |
| `abortWithQueueRecovery` / `requeueWithdrawn` / `markInterruptedHandoffs` / `noteInterruptedHandoffs` | 原样调用。[D118](../archive/decisions-history.md) 的重投规则一行不改：非派发项按原 `mode` / `entry` 重投，派发不重投，空闲不 abort。不要给重投补上原来的 `requestId` |
| `abortThread` | 不改。停这一轮仍只停当前回合 |
| `queuedHandoffs` | 不改。它只匹配 `executionConversationId === 被停会话`。现行外派工单的执行会话不在 DM 上，DM abort 不会把它们收成 `failed`；终态来自后面的 `cancelTask`。执行会话就是 DM 的历史行仍由 D42 收成 `failed` |

新建：`listInitiated`、`WorkService` 上共用 `seen` 的一次取消、`Platform.stopAllWork` / `previewStopAll`、两条路由、`stop_all_work`。列举函数留一个注释缝：C1-f2 之后改读 `parent_work_id`，现在不要把 SQL 写死在路由里。

`services.ts` 的 `PluginServices` 增加 `stopAllWork`，供工具调用。路由不经过插件服务，直接调 `Platform`。

## 7. 待拍板

无。
