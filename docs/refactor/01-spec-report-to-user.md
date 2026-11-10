# C1-d 实施规格 · `report_to_user` 改实现

> 基线 `origin/master` @ `a2d3c26`。只覆盖这一次实现：工具、写入、决定回答 API、`test/report-to-user.test.ts`。
> 不做：前端工作卡（W-h）、提示词搬家（T-d / T-f）、分身续用（C1-e）、送达账本（C1-h）。不新编号。
> 设计原文：[01 §3.1 / C1-d 行](01-bot-session-collab.md)、[00 的 C1-d 行](00-overview.md)。卡片怎么画以 [07 交互稿](07-web-interaction-draft.md) 为准（[D140](../archive/decisions-history.md)）。冲突见 §9。

## 0. 结论

保留工具名 `report_to_user`。子会话里的调用改成只写**上一级会话**的 display-only `app.work-progress`，不写用户的主会话。主会话里的调用仍写在主会话，但也不再写 `app.note`（那种 entry 的正文现在画不出来，见 §8）。

`progress` 和 `plan_change` 按工作限频，60 秒一条。`result`、`decision`、`blocked` 不限频。决定的回答只改卡片投影，不在时间线插气泡；正在跑的工作才把回答送进提问的那个会话。

回滚：revert 实现 PR。没有旧数据要迁。新表留着也行，旧代码不读。回退后 `app.work-progress` 没有 `model`，`toThreadEntry` 落到 `live-view.ts:644` 的 `undefined`，时间线上消失；已经写下的 `app.work-answer` 有 `model`，旧代码会把它画成用户气泡。回滚前先等在途决定答完，或接受这几条气泡。

## 1. 工具

`src/plugins/bot-comm.ts` 的 `report_to_user`。`level` 留在 schema 里，`execute` 不读、不校验、不入库。description 换成下面这一段（仍写在这个文件里，不抽到 `prompts/`）：

> 向用户报一条短进展，不结束当前回合。kind 省略时是 progress，只能是 progress、result、decision、blocked、plan_change。在主会话里写到这条聊天；在工单或分身会话里写到上一级会话的工作卡，不直接写到用户的聊天。decision 要带 2 到 4 个 options（label，最多一个 recommended）。定时运行里不要用 decision。level 已废弃，传了也会被忽略。

```ts
kind?: 'progress' | 'result' | 'decision' | 'blocked' | 'plan_change'; // 省略 = progress
options?: Array<{ id?: string; label: string; recommended?: boolean }>; // 仅 decision
```

校验失败：`isError: true`，不 `submit`。下表是句干，返给模型的正文是句干再加「这次没有写出。」。顺序：空 `text` → 非法 `kind` → 非 decision 却带了 `options` → decision 的选项 → 再解析会话。字数按 Unicode 码点（`Array.from`），不用 UTF-16。

| 条件 | 文案 |
|---|---|
| `text` trim 后为空，或超过 500 | `text 不能为空。` / `text 最长 500 字。` |
| `kind` 不是上面五个 | `kind 只能是 progress、result、decision、blocked、plan_change。` |
| 非 decision 带了 options | `只有 kind 为 decision 时才能带 options。` |
| decision 的选项不是 2–4 个 | `决定卡需要 2 到 4 个选项。` |
| 选项不是对象、label 为空或超过 40、id 重复或不是 `^[a-z0-9][a-z0-9_-]{0,31}$`、`recommended` 不是布尔 | `第 {n} 个选项不合法。`（n 从 1） |
| label trim 后是 `其他`、`其他…` 或 `其他...` | `不要自己加「其他…」，平台会加。` |

多个 `recommended: true`：不失败。只保留第一项，其余写成没有推荐，成功文案末尾加 `多个推荐只保留了第一项。` 缺 id 时平台写成 `o1`…`o4`。

成功时 `isError` 不设，正文用 §2 的「返回」。实现放在 `Platform.reportToUser`，工具只转发。签名改为返回 `{ ok, code, message, progressId? }`，不再是 `void`。`code`：`written` | `merged` | `bad_args` | `no_bot` | `no_work` | `no_parent` | `routine_decision` | `bad_session`。

## 2. 行为矩阵

工作 id 用现有的：工单 `t…`，分身 `sa…`，定时运行 `sr_…`。不新造 id，也不改前缀。

| 调用所在 | 写到哪 | 限频 | 返回 |
|---|---|---|---|
| 该 Bot 的主会话（`ensureDmThread` 的 id） | 主会话一条 `app.work-progress`。普通进展不带 `workId`；`decision` 的 `workId` 为 `dm:<主会话 id>` | 按这个主会话，§5 | 非决定：`已写到这条聊天。` 决定：`已在这条聊天挂出决定卡（{n} 个选项）。` |
| 工单会话（`taskConversationId` 就是这里，且不是执行方主会话） | **只**写派单方会话 `fromConversationId`。`workId` = 工单 id。不写执行方主会话，也不写工单会话自己 | 按 `workId` | 非决定：`已写到上一级会话的工作卡，没有直接出现在用户的聊天里。` 决定：`已在上一级会话挂出决定卡（{n} 个选项）。用户回答会送到这个会话，不要在正文里再问一遍。` |
| 分身会话 | **只**写 `parentConversationId`。`workId` = 分身 id。父会话是工单会话就写在工单会话，不要再往上送到主会话 | 按 `workId` | 同上 |
| 定时运行会话（`scheduledRunByWorkerConversation`，或 thread `taskId` 以 `sched:` 开头） | **只**写这次运行自己的会话。`workId` = `sr_…`。不写主会话 | 按这次运行 | `已留在这次定时运行里，不会出现在聊天。要给人看的结论写在最终回复里。` `decision` 不写，见 §6 |

判定顺序：主会话 → 分身 → 工单 → 定时运行 → §6 的 `bad_session`。执行会话就是主会话的历史工单算主会话。父工单已经终态也照写，不要用「终态工单不再叫醒」把进展拒掉。

每次成功写入都是新 entry：`type: 'write'`，只有 `kind` 和 `data`，没有 `model` / `head` / `edits`（display-only）。写完 `wait`，`progressId` 用返回记录的 `entry`。不要给进展写入加 `requestId`。

## 3. entry

持久 `data`（没有 `answeredWith`，entry 不能改）：

```ts
interface WorkProgressData {
  workId?: string;
  kind: 'progress' | 'result' | 'decision' | 'blocked' | 'plan_change';
  text: string;
  at: number;
  sourceConversationId: string; // 调用方会话
  options?: Array<{ id: string; label: string; recommended?: true }>;
  allowCustom?: true; // decision 恒为 true，不是参数
}
```

`toThreadEntry` 在 `app.note` 分支旁边加 `app.work-progress`，必须在 `if (!message) return undefined`（`live-view.ts:644`）之前。`role: 'work-progress'`，`text` = `data.text`，`ts` = `data.at`。再带上 `workId`、`progressKind`、`options`、`allowCustom`。`data.kind` 不在五者之内：仍然投影，`progressKind` 空着，不要丢掉。

`answeredWith` 和 `closedReason` 只在投影上，从 §4 的表查出来挂上。`LiveViewDeps` 加一个 `decisionOf(progressId)`，不要让 live-view 自己扫表。

`app.work-answer`（§4）在同一处直接 `return undefined`。它有 `model`，但不进时间线、也不进记忆索引。`app.work-progress` 仍走现有 `indexEntry`，不要单独排除。未读判定不加这个 role（里程碑未读是 W-h 的 `attention`）。

`ThreadEntry` 的联合类型加 `'work-progress'`。`web/src/types` 不改。

## 4. 决定卡

交互稿 §3：选项 2–4，平台另加「其他…」（`allowCustom: true`），没有单独超时。回答后卡片自己变成留痕，不另插气泡（D140：回执行不入库，所以这里也不写一条来抵消）。

`kind: 'decision'` 写成功时插入 `work_decisions`（`src/db.ts` 的 `migrate()`，`CREATE TABLE IF NOT EXISTS`）：

| 列 | 含义 |
|---|---|
| `progress_id` | 主键，entry id |
| `work_id` | 与 entry 的 `workId` 相同 |
| `parent_conversation_id` | 卡片所在会话 |
| `asker_conversation_id` | 提问的会话，回答送到这里 |
| `closed_reason` | 只存 `superseded`，其余关闭原因现算 |
| `answer_option_id` / `answer_text` / `answered_at` | 未回答时都是空 |
| `created_at` | 写入时间 |

同一 `work_id` 上新的决定写下后：把同 `work_id`、未回答、`closed_reason` 为空的其他行标成 `superseded`。这一步失败只打日志，不让 `report_to_user` 失败。索引 `(work_id)`。

`POST /api/work/:id/decisions/:progressId`，body `{ optionId?: string, text?: string }`。挂在新文件 `src/routes/work-decisions.ts`，`server.ts` 里跟 `registerTasks` 一样注册。没有用户令牌，跟现有写路由一样只过 origin 写保护。`:id` 必须等于该行的 `work_id`（主会话决定就是 `dm:<会话 id>`）。

幂等键 `decision:<progressId>` 只用在提问会话的 `requestId`。表主键是不带前缀的 `progress_id`。同一张卡不插两行。

```ts
// 200，第一次和同一答案的重放都是它
{ answer: { optionId?: string; text?: string; at: number } }

// 409 另一答案
{ error: '已经回答过', answer: { optionId?: string; text?: string; at: number } }

// 409 不能再答
{ error: '已关闭', closedReason: 'stopped' | 'failed' | 'timeout' | 'superseded' }
```

关闭原因，未回答才算：行上的 `superseded`；否则工单/分身状态 `cancelled` → `stopped`，`failed` → `failed`，`timeout` → `timeout`。已回答的行永远不关闭，工作后来停了也保持留痕。工作行已经没了、又还没回答：按 `stopped`。主会话决定没有工作行，只有 `superseded`。

`optionId` 和 `text` 只能有一个。`optionId` 必须是 entry 上的选项。自由输入 trim 后 1–200 字。都不符 → 400，`error` 分别是 `选项和自由输入只能有一个` / `没有这个选项` / `自由输入最长 200 字` / `要选择一项或写一句`。行不存在，或 `:id` 对不上 → 404，`error` 分别是 `决定卡不存在` / `这张决定卡不属于这项工作`。

写入用 `BEGIN IMMEDIATE`：读到已有答案就按上面返回；否则插入。提交之后再决定要不要叫醒。状态是 `queued` 或 `running`：向 `asker_conversation_id` `submit`：

```ts
{
  type: 'input',
  requestId: `decision:${progressId}`,
  whenBusy: 'followUp',
  content: '用户选择了「{label}」。按这个继续，不要再问一遍。',
  // 自由输入：用户写了「{text}」。按这个继续，不要再问一遍。
  entry: { kind: 'app.work-answer', data: { progressId, workId, optionId, text, at } },
}
```

`completed`：只留痕，不 `submit`。`submit` 抛错：删掉刚插入的那一行，500 `{ error: '没送出' }`。重试会再用同一个 `requestId`，不会送出两条。不要把 sqlite 和 pi-durable 包进一个事务。entry 已经写上、行却插入失败：`ok: false`，文案 `决定卡没有挂上。这次没有写出。` 不回滚 entry。

父会话不写用户气泡，也不写 `app.note`。主会话自己提问、而主会话还在跑时，这条 input 会进主会话队列，现有队列芯片看得到这句。本 PR 不改队列 UI。

## 5. 限频

窗口 **60 秒**，常量 `PROGRESS_WINDOW_MS`。桶是 `work_progress_rate(bucket PRIMARY KEY, last_at)`，`bucket` = `<目标会话 id>:<工作键>`。主会话的工作键是 `dm:<id>`（entry 上可以没有 `workId`）。只统计真正写出的 `progress` 和 `plan_change`，两种共用一个桶。

窗口内再来这两种：`now - last_at < 60_000` 就挡掉（刚好 60 秒允许写）。不写 entry，不改 `last_at`，`code: 'merged'`，返回 `这 60 秒内已有一条进展，这条没有另外写出。约 {秒} 秒后可以再写。结果、阻塞和需要决定不受这个限制。` 秒数 `max(1, ceil(剩余毫秒/1000))`。被挡住的正文丢掉，不拼进上一条（entry 不能改）。先写 entry，成功后再更新 `last_at`。崩溃可能多漏一条，接受，不上跨库事务。

`result`、`decision`、`blocked` 永远新写一条，也不读、不写这个桶。并发的两条 `progress` 可能都写出，不加锁；测试不赌这个。测试用 `reportToUser(input, { now })` 注入时钟，路由和工具没有 `now`。

## 6. 失败

| 情况 | 结果 |
|---|---|
| 无法确定 Bot，或 `fromBotId` 与会话不是同一个 Bot | `no_bot`：`无法确定当前 Bot。这次没有写出。` |
| 父会话的 `conversation()` 为空 | `no_parent`：`上一级会话已经不在了，进展没有写出。` 当前会话也不写 |
| 分身/工单/定时会话对不上行 | `no_work`：`当前会话没有对应的工作，进展没有写出。` |
| 四种都不是 | `bad_session`：`这个会话不能向用户报进展。这次没有写出。` |
| 定时运行里 `decision` | `routine_decision`：`定时运行不能向用户要决定。把需要拍板的事写进最终回复。这次没有写出。` |
| 回答时两条不同请求同时到 | 一行 `BEGIN IMMEDIATE`。先提交的 200，后到的不同答案 409，库里只有一个答案，input 只有一条 |
| `:id` 不是这张卡的 `workId` | 404 `这张决定卡不属于这项工作`。不写答案 |
| 同一 `optionId` 或同一自由输入再 POST | 200，body 与第一次相同。工作仍是 `queued` / `running` 时再 `submit` 同一个 `requestId`，不会多一条 input。`completed` 不 `submit` |

上面任一失败都不更新限频桶。

## 7. 测试

新文件 `test/report-to-user.test.ts`。夹具照 `test/collaboration-v2.test.ts`（`PI_BOT_NO_SERVE=1`，`provider: 'nope'`）。限频用 `{ now }`，不要 `sleep`。

| # | 场景 | 期望 |
|---|---|---|
| 1 | 主会话调用，不传 `kind` | 主会话一条 `app.work-progress`，`kind: 'progress'`，无 `model`，无 `workId`，无 `app.note`。返回「已写到这条聊天。」 |
| 2 | 主会话连续两条 `result`，`now` 只差 1 ms | 两条都在。`result` 不占窗口 |
| 3 | 主会话开分身，在分身会话里调用 | entry 只在父会话，`workId` 是分身 id。分身会话和「再写一份到主会话的 note」都没有 |
| 4 | A 派给 B，在 B 的工单会话里调用 | entry 只在 A 的会话，`workId` 是工单 id。B 的主会话和工单会话都没有 |
| 5 | 定时运行会话里 `progress`，以及一次 `decision` | `progress` 只在运行会话。`decision` 为 `routine_decision`，运行会话和主会话都不变 |
| 6 | 同一工作：`now` 为 0 的 `progress`，+1 s 的 `plan_change`，+2 s 的 `result`，+60 s 的 `progress` | 第二条 `merged` 且没有新 entry；`result` 写了且没改 `last_at`；+60 s 那条写出，`last_at` 改成它的时间 |
| 7 | 窗口内 `blocked` | 写出。接下来 1 秒的 `progress` 仍被合并 |
| 8 | decision：1 个选项、5 个、label 41 字、空 text、两个推荐 | 前四个不写 entry。两个推荐：写出，只有第一项 `recommended: true`，文案含「多个推荐只保留了第一项。」 |
| 9 | 分身里 `decision` 成功，然后 POST 选第一项；再 POST 同一项；再 POST 另一项 | 父会话 entry 数在回答后不变（无气泡、无 note）。提问会话的原始 entry 有 `app.work-answer`，`toThreadEntry` 不返回它。两次相同 → 200 且答案相同。不同 → 409 `已经回答过`，答案仍是第一次 |
| 10 | 同一决定并发两个不同 `optionId` | 一个 200，一个 409。一行答案。提问会话只有一条 `app.work-answer` |
| 11 | 工作已 `cancelled` 再答；已 `completed` 再答；先答再被第二条决定取代 | 取消：409 `closedReason: 'stopped'`，无 input。完成：200，无 input。已回答的那张保持答案；未回答的那张 409 `superseded` |
| 12 | POST 的 `:id` 换成另一项工作；分身的 `parentConversationId` 指一个不存在的会话 | 404 `这张决定卡不属于这项工作`。工具 `no_parent`，分身会话没有新 entry |
| 13 | 直接 `submit` 一条旧式 `app.note`（不经过本工具） | `toThreadEntry` 仍是 `role: 'note'`，`text` 还在 |

同时改 `test/entries-page.test.ts` 里那次 `reportToUser`：期望从 `role: 'note'` 改成 `work-progress`，`ts` 仍来自 `data.at`。不要改 `test/web-render.test.ts`，也不要改 `test/capability-prompt.test.ts`。

## 8. 与已落地实现对账

| 已有 | 本 PR |
|---|---|
| `bot-comm.ts:228-243`：参数 `text` + `level`，成功一律「已推送给用户。」，`level` 没有传下去 | 加上 `kind` / `options`。`level` 继续忽略。返回改用 §2 |
| `platform.ts:1715-1723`：主会话和当前会话各写一条 `app.note`，Bot 不存在就静默返回 | 按 §2 只写一处 `app.work-progress`。失败改为 `ok: false`，不再静默 |
| `live-view.ts:545`：`app.note` → `role: 'note'` | 分支不动 |
| `live-view.ts:644`：没有 `model` 的未知 kind → `undefined` | 新 kind 必须加在这行之前 |
| `ChatMessageList.tsx:364`：一切 `role: 'note'` 都当派单横幅。`test/web-render.test.ts:186` 锁着「正文不渲染」 | **不改测试，不改渲染。** 新进展不是 note。现有列表不认识 `work-progress`，会把它画成普通机器人气泡；折进工作卡是 W-h |
| `capabilities.ts:87`「向用户推送进度简报」 | 不改。工具 description 与这句不一致，留给 T-f |
| 全部停止那句系统提示（[01-spec-stop-all](01-spec-stop-all.md) §1，平台自己的 `app.note`） | 不走 `report_to_user`，不改 |
| `services.ts` 的 `reportToUser` 返回 `Promise<void>` | 改成 §1 的结果对象。调用方只有这个工具 |

## 9. 差异

1. [01 §3.1](01-bot-session-collab.md) 只把 `blocked` 列为例外。交互稿未读里程碑还有结果和决定，所以 `result` 和 `decision` 同样不限频。`plan_change` 不计未读，跟 `progress` 共用 60 秒。
2. 交互稿 §3.1「多个推荐只认第一个」落在写入时，不只在渲染器。0 个推荐允许，不补一个。
3. 交互稿的决定卡挂在工作卡上。主会话没有工作项，`decision` 用 `workId = dm:<会话 id>` 走同一个 POST，不建 `work_items`。卡片折叠、回执行、「需要你处理」都不在本 PR。
4. 交互稿不在主会话给正在跑的定时任务放工作卡。01 没有单独写定时会话，本规格让定时进展只留在运行会话。
5. 「60 秒内被合并」做成不追加第二条，不是把两段正文拼起来。

## 10. 待拍板

无。
