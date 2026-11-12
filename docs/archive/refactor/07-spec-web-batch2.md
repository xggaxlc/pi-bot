# 前端第二批实施规格 · W-e / W-c / W-w + 首屏还债

> 基线 `origin/master` @ `c2401f3`（派单时 master 还是 `154bb86`；写的过程中 #144 合入，行号和体积都按合入后重测）。只写规格，不改代码，不新编号。
> 口径：[07-web-copy §5.2](07-web-copy.md)、[07-web](07-web.md) 的 W-c / W-w、[07-web-perf F5](07-web-perf.md)、[07-web-ux §3.4](07-web-ux.md)。行号都是这份基线上的，不沿用 07-web 里的旧行号。
> 不做：上调 `web/budget.json`、把首屏组件 `React.lazy` 掉来换数字、Markdown 懒加载（F4）、W-f 的路由、§6 那 48 行文案、给 inbound 任务加新的「单独停止」按钮。

## 0. 结论

**三件不能同一个 PR。** W-e 与 W-w 都改 `ChatArea.tsx`（计数在 438–444 行，旧任务号正则在 452–458 行）。W-c 与 W-w 都改 `ChatMessageList.tsx`（流式气泡在 1031–1054 行，剥前缀在 131 行起，任务正则在 380 行）。区域不交叠也照拆。还债再单独一个 PR，先合：后三个都会加代码，不先把首屏压下去，231.4 守不住。

**还债走候选 A，不走 B。** 把 `tailwind-merge` 移出首屏 `vendor-misc`。同一套反事实构建（方法见 §4）首屏 gzip **236.1 → 227.50 KiB，省 8.6**。候选 B 砍四个高亮语法只到 **232.57**，已经高于 231.4，不满足硬线。

**本批硬线是首屏 ≤ 231.4 KiB（260 的 89%）。** 工单里的 4.7 KiB 就是 `236.1 − 231.4`。上限不是 240：240 是入口那一项的预算，首屏合计的预算是 260，不许上调。`c2401f3` 上 `npm run check:web`（jp-arm，本 worktree，`node_modules` 链到 `/home/ubuntu/pi-bot-dev`）的实测是：

| 项 | gzip | 预算 | 占比 |
|---|---|---|---|
| 入口 `index-*.js` | 60.7 KiB | 240 | 25% ✅ |
| 首屏 JS（入口 + 静态 vendor） | **236.1 KiB** | **260** | **91% ⚠️** |
| CSS | 11.3 KiB | 13 | 87% ✅ |
| 最大懒加载（SettingsModal） | 36.2 KiB | 42 | 86% ✅ |

首屏六块（`budget.mjs` gzip level 9）：入口 60.7、`vendor-react` 44.9、`vendor-markdown` 56.7、`vendor-radix` 34.1、`vendor-highlight` 22.6、`vendor-misc` 17.1。到 231.4 要再少 **4.7 KiB**。#144 只把入口从 59.2 抬到 60.7（`ScheduledReportCard.tsx` 被 `ChatMessageList` 静态引用，不是 vendor），五个 vendor chunk 的 hash 没变。A 省 8.6，盖住这 4.7 还有余量；B 省 3.5，盖不住。

**W-c 按 07-web 的三刀做，不改成「消毒 HTML」。** 模型正文已经不进 DOM：`MessageRenderer.tsx:205-209` 的 `react-markdown@9.1.0` 没有 `rehype-raw`，也没有自定义 `urlTransform`。危险是整表跟着 `liveState.partial` 重渲染，不是 XSS。

**⚠️ 阈值改完、债还没还之前，当前这次构建四行都是 ✅。** 见 §4.3。改阈值不是还债。

`154bb86` 上的一次 `check:web` 是 234.6 / 90%（入口 59.2）。那次没有 #144，不采用。下文凡是体积，都是 `c2401f3` 的数。

## 1. W-e 文案与计数（G-23 / G-24 / G-25）

唯一文案口径是 [07-web-copy §5.2](07-web-copy.md) 的「全部停止」行，外加 §5.4 那句完成提示。§5.2 其余弹窗（删除 Bot / 分组 / 定时任务 / 机器、新话题、共享技能）和 §6 的 48 行不在本批。和 §5.2 冲突时以文档为准，下面每一条都是。

弹窗正文改成三句，不再用现在的说明加逐条标题：

- 会停止：`这一轮回答`（仅 `preview.turn`）、`N 个任务`（N = `willStop.tasks.length`，N = 0 则整段省略）、`K 个后台任务`（同样，0 省略）。
- N 里只要有 `toBotId !== 当前 botId` 的，写成 `N 个任务（含交给 开发 的 1 个）`。按 `toBotId` 分组，名字用调用方传入的 `botNameById`。两组以上写成 `含交给 A 的 n 个、B 的 m 个`。**禁止**回退成内部 id；找不到名字就写「另一个 Bot」。
- 不会停：固定 `定时任务`（不追加「正在跑」计数，例句没有）。`kept.inbound.length > 0` 时接 `别人派给 ${botName} 的 ${length} 个任务（可以单独停）`。这里的名字是**本 Bot**（已有 `botName` prop），不是派来的那个 Bot。
- 第三句固定 `排队中的消息会保留。`（现在只在 `queuedUserMessages > 0` 时出现，`StopAllDialog.tsx:222`）。

| 改哪里 | 现在 | 改成 | 怎么验 |
|---|---|---|---|
| `StopAllDialog.tsx:139` `botNameOf = (id) => id`，`:215` 把 **`botId`（本 Bot）** 传进去 | 渲染成内部 id，而且用错了参数 | 删掉 `botNameOf`。inbound 用上面的聚合句，名字用 `botName` | `renderUi`：`botName="架构师"`，inbound 的 `fromBotId="bot-xxxx"`。HTML 含「别人派给 架构师 的 1 个任务（可以单独停）」，不含 `bot-xxxx` |
| `StopAllDialog.tsx:155` 说明、`:181-199`「N 个任务（含下游）」加逐条标题 | 与 §5.2 的聚合句不一致 | 换成上面三句。失败项（`:231`）和 `truncated`（`:225`）留着，§5.2 没写这两句，PR 描述里单列 | 同一 `renderUi`：2 个任务里 1 个 `toBotId` 是别人 → 「2 个任务（含交给 开发 的 1 个）」。0 任务且 `turn` 为真 → 只有「这一轮回答」，没有「0 个任务」 |
| `ChatArea.tsx:438-444` | `toBotId === 本 Bot \|\| fromBotId === 本 Bot` 的 queued/running 都算进按钮，inbound 被算进去（G-24） | 新纯函数 `web/src/lib/stoppableCount.ts`，把 `work.ts:806` `listInitiated` 的**任务**那一半搬过来：从当前 DM 的 `conversationId` 出发，沿 `taskConversationId` / `fromConversationId` 走，只计 queued/running。inbound（`toBotId` 是本 Bot，但 `fromConversationId` 不在这棵里面）不计。按钮数字 = 这个数 + (`liveState.running` ? 1 : 0) | 单测，不走渲染：1 条自己发出的 + 1 条 inbound → 1，不是 2。下游（`fromConversationId` 等于自己任务的 `taskConversationId`）仍算 1。按钮文案仍是「全部停止」 |
| `work.ts:117` `StopAllResult`、`platform.ts:1208` 的返回、`bot-comm.ts:126` | 结果里没有 `turn`。插件用 `stopped.tasks.length === 0 && subagents.length === 0` 反推，空闲时也去走 `stopAllMessage` 的「已停止这一轮回答」（`work.ts:181`） | `StopAllResult` 增加 `turn: boolean`。`platform.ts` 里**已经**在动手前读了 `live.running`（`stopAllWork` 开头的那个局部量，和 `:1300` 写系统提示用的是同一个），把它放进返回值。插件改为 `turn: result.turn`。`stopAllMessage` 的三句一字不改（§5.4 已经对得上 `:179`） | `test/stop-all.test.ts`：idle DM（295 行已断言 `preview.turn === false`）再断言返回的 `turn === false`，`stopAllMessage({tasks:0,subagents:0,turn,truncated:false})` 为 `''`，工具侧落到现有的「没有在跑的工作。」。另一条：这一轮在跑、0 任务 → `turn === true`，文案仍是「已停止这一轮回答。定时任务没有停。」 |

`stoppableCount` 只搬任务那一半，按 `listInitiated`（`work.ts:806-884`）的走法，不要再写一个 `toBotId || fromBotId`：

1. 起点 `origins = {当前 DM 的 conversationId}`。
2. 对于 `toBotId === 本 Bot` 且 `taskConversationId` 非空、不等于这个 DM 的任务，把 `taskConversationId` 加进 `origins`（`work.ts:818-824`）。这是「别人派来的活，它自己再派出去的下游仍要停」，不是把 inbound 那一行算进按钮。inbound 行本身在第 4 步排除。
3. 从 `origins` 广度优先：收 `fromConversationId` 落在当前 session 、状态是 queued 或 running 的任务；若它的 `taskConversationId` 存在且不等于它自己的 `conversationId`，继续往下走（`work.ts:834-842`）。
4. inbound 是 `toBotId === 本 Bot`、状态非终态、`fromConversationId` 不在 `origins` 里、自己也没被第 3 步收进去的那些（`work.ts:852-864`）。不计入按钮。

客户端拿不到 `listTasks({ botId })` 的 SQL 截断（`db.ts:114-116` 是 `to_bot_id` 或 `from_bot_id`）。用已经在内存里的 `tasks` 全量做第 3 步即可，不要为了对齐数字再请求一次 preview。预览仍只在打开弹窗时拉。

与 §5.2 例句对拍（`renderUi` 的固定夹具，不要只看字符串拼接）：

| 预览 | 正文必须包含 |
|---|---|
| `turn` 真；任务 2 条，其中 1 条 `toBotId` 是开发；分身 1；inbound 1 条给架构师；排队 0 | `会停止：这一轮回答、2 个任务（含交给 开发 的 1 个）、1 个后台任务。` 以及 `不会停：定时任务；别人派给 架构师 的 1 个任务（可以单独停）。` 以及 `排队中的消息会保留。` |
| 上面那条但 inbound 为 0 | 不出现「别人派给」 |
| 任务都是交给自己（`toBotId === botId`） | `2 个任务`，没有「含交给」 |
| 什么都没有（`turn` 假、两个数组都空） | 仍是现在的「现在没有在跑的工作。」（`:176`）。这句 §5.2 没写，留着，PR 里单列 |

分身不进按钮数字。客户端没有分身列表（轮询在 `SubagentsSection` 里面），G-24 也没要求算它。弹窗预览照旧列出。本批不为此加 `/api/subagents`。

「可以单独停」只是这句话，不加按钮。停一条 inbound 仍走现有工作卡。那是 [07-web-ux §3.4](07-web-ux.md) 第 5 条的交互，不是这次文案。

回滚：revert 该 PR。`turn` 是多出来的 JSON 字段，旧页面不读它（弹窗看的是 preview）。没有 `settings.yaml` / `bot.yaml` 迁移。

## 2. W-c 渲染隔离（三刀，不是 HTML）

07-web 的 W-c 和 07-web-perf F5 是同一件事：一个 `live` 事件不要把整张时间线再画一遍。工单括号里的「不解析 HTML / Markdown 危险结构」对不上这两份文档，本批不另做。

现状（危险 = 每来一个 token 就整表重算）：

1. 流式气泡画在列表**内部**。`ChatMessageList.tsx:1031-1054` 读 `liveState.partial`（渲染调用在 `:1043`）。同一组件在 `:346` 用 `shownEntries` 做 `buildWorkCardLayout`，在 `:509` `shownEntries.map`。`ChatArea.tsx:695` 把整个 `liveState` 传进去，partial 一变，历史行跟着提交。
2. `MessageRenderer` 没有 memo。`MessageRenderer.tsx:93` 是普通函数组件。列表里至少三处在用（`:844`、`:964`、`:1043`）。
3. 行没有按 `entry.id + entry.seq` 切开。`:509` 的 map 是内联的。`ChatArea.tsx` 传给列表的 `onSelectTask` 等还是内联箭头（`:700` 一带），只加 `useCallback` 收益为零，不单做。
4. `tasks` / `approvals` 仍是列表 props（`ChatArea.tsx:692-694`）。**本批不抽 store。** [07-spec-web-store](07-spec-web-store.md) 写了 W-f 不等这份 store，而且基线上没有 `web/src/store/`。现在做一份，W-f 就得改成「扩展这个文件」，两个未合并的 PR 会抢目录。token 级重渲染靠第 1 刀解决；任务 SSE 引起的整表重算留给 W-f。

改法，按这个顺序，一个 PR：

1. 新组件 `web/src/components/LiveBubble.tsx`，由 `ChatArea` 渲染成 `ChatMessageList` 的**兄弟**，只接收 `partial` / `partialThinking` / `tools` / `running`。列表的 props 里删掉这三个字段。列表仍可看 `running` 布尔和压缩失败（`:447`、`:1031` 之前的压缩条），那不是每个 token 都变。
2. `MessageRenderer` 用 `React.memo`。比较 `content`、`thinking`、`showThinking`、`isStreaming`，外加已有的 `botsSignature`（`MessageRenderer.tsx` 里那个函数）。比较函数另导出，供单测。`onSelectBot` 不进比较（回调身份不该拆 memo）。
3. 把 `:509` 的 map 体抽成 `ChatEntryRow`，`memo` 的比较键是 `entry.id` 与 `entry.seq`（`types/index.ts:107`）。行 props 里的回调必须是稳定的；不稳定的留在父组件，不要为了省事把整行排除出 memo。

`ChatMessageList` 还留的 props：`entries`、`activeBot`、`allBots`、`tasks`、`schedules`、`approvals`、压缩失败与 `running` 布尔、`showThinking` / `showTools`、各个稳定回调。不再收 `partial`、`partialThinking`、`liveState.tools`。`ChatArea` 把这三个交给 `LiveBubble`。列表空状态（`:447`，没有 entry 且不在跑才出空白）继续用布尔 `running`，不要为了看它再把整份 `liveState` 传回去。

测试只用现成 `renderUi`（`test/helpers/web.ts:164`，`renderToStaticMarkup`），不加 jsdom，也不加 Profiler 依赖。静态标记看不出「提交了几次」，所以不把 Profiler 写进验收：

- `renderUi(ChatMessageList)` 在 `liveState.partial = "TOKEN"` 时，输出里**没有** `TOKEN`。`renderUi(LiveBubble)` 里有且只有一次。历史 entry 的正文仍在。
- 比较函数单测：只改 `content` 返回 false；只改 `onSelectBot` 身份返回 true。
- 现有 `test/web-render.test.ts` 与 `test/web-render-workcard.test.ts` 不改断言。

和 W-w 的边界：三刀只搬组件、加 memo，不改「这段文字算不算一张卡」的规则，也不改 `react-markdown`。`<think>` 正则（`MessageRenderer.tsx:33` 起的 `parseMessageContent`）是思考卡片的展示约定，不是给模型看的前缀，本批不动。

回滚：revert。无数据迁移。`LiveBubble` 是新文件，revert 后没有残留入口。

## 3. W-w 不解析给模型看的文本

**解析**指：用正则或工具名字面量，从自由文本推断平台对象，或剥掉只该给模型看的前缀。三处：

- 前缀与附件引导语。服务端写入时加前缀：`platform.ts:1086-1088`（只加在 `modelText` 上）。服务端展示时剥：`live-view.ts:38-50` `cleanUserMessageText`，用户气泡在 `:755` 已经走过它。前端再剥一次：`ChatMessageList.tsx:131` `cleanDisplayMessage`，调用点 `:170` 和 `:947`。
- 老任务报告。`ChatMessageList.tsx:380` `^\[任务 #…\]`。没有 `taskId` 才需要。
- 派单折叠。`dispatchCollapse.ts:4` `DISPATCH_TOOLS = ['assign_task', 'delegate_task']`。`delegate_task` 已经不存在，工具一改名折叠就悄悄没了。

**不算解析**，本批不动：`react-markdown` 把助手正文画成段落 / 列表 / 代码；`<think>` 拆思考卡；代码高亮按语言标签选 grammar。这些不推断「这是哪一张工单」。

改法：

1. 删掉前端的 `cleanDisplayMessage`。用户气泡直接用 `entry.text`。展示侧只留 `live-view.ts` 那一份。`attachments.ts:101` 的 `displayMessage` 只是 `trim`，不要在这里再写一套剥前缀。历史气泡末尾的 `图片：` / `文件：` 行（`ChatMessageList.tsx:129` 的注释，正则在 `:151`）不是新写入还在追加的——决策档案写明 `displayMessage` 已经不追加这行——但旧行仍在库里。把这段从末尾剥行的逻辑搬进 `cleanUserMessageText`，不要随前端函数一起删掉，否则旧记录会再把 `图片：foo.png` 画进气泡。`shouldRenderChatEntry`（`:164`）不再自己剥；视图层已经给了空串就按空串判「不画这一行」。
2. `:380` 的正则留在**没有 `taskId` 的旧数据**上（C7-14，W-h0 的只读旧渲染器）。有 `taskId` 时禁止再扫正文。把正则挪到 `web/src/lib/legacyTaskRef.ts`，文件头写明只服务旧数据。
3. `ChatArea.tsx:452-458` 的 `/#([id])/` 更宽，正文里随便一个 `#` 都会撞上。删掉。只认 `entry.taskId`。
4. `live-view` 在把 tool entry 交给前端时加 `isDispatch: boolean`（服务端唯一的工具名对照，只认 `assign_task`，去掉 `delegate_task`）。写入点就是现在的 `live-view.ts:799`（`role: 'tool'`，`toolName: message.toolName ?? 'tool'`），紧挨着加字段，不要在 `dispatchCollapse.ts` 再读 `toolName`。`isDispatchToolEntry` 改为读这个字段，文件里不再出现工具名字面量。`workCard.ts:96` 继续调这个函数，不自己加一份表。前端类型加在 `web/src/types/index.ts:100` 的 `toolName` 旁边，可选字段，旧夹具不写就等于 false。

服务端对照只留这一处。`platform.ts:1086` 的前缀继续只加在给模型的 `modelText` 上，不要为了「结构化」再加一个 `displayText` 字段：展示文本已经是 `entry.text`（`displayMessage` 的 `trim`），再加一个字段就是两份真相。W-api-6 以后要加别的展示字段时另说，本批不预埋。

测试（`renderUi` + 现有纯函数测试，不加 jsdom）：

- 用户 entry 的 `text` 若仍带 `[来自系统真实用户本人]`，渲染结果里**原样可见**（证明前端不再剥）。剥前缀、剥引导语、剥末尾 `图片：` / `文件：` 都改由 `cleanUserMessageText` 的单测守住。把 `test/message-copy.test.ts:61` 那组从 `cleanDisplayMessage` 改成调它；`test/model-vision-input.test.ts:223` 已经在测前缀和引导语，补上末尾行。`test/web-components-robustness.test.ts:396` 现在把原文 `图片：pic.jpg` 交给 `shouldRenderChatEntry` 并期望得到 false：改成传空串（视图层清完之后的形状），仍期望 false。
- `taskId` 已有时，正文里的 `[任务 #别的]` 不会变成另一张卡的链接。没有 `taskId` 的旧 entry 仍能靠 `legacyTaskRef` 对上。
- `isDispatch: true` 且 `toolName` 是别的字符串 → 仍折叠。`toolName === 'assign_task'` 但 `isDispatch` 缺省 → 不折叠。`test/tool-entry.test.ts` 若钉了工具名，改成钉这个字段。

回滚：revert。`isDispatch` 多出来的字段，旧前端忽略。旧前端若先于服务端上线，缺字段等于「不折叠」，派单会多出一张卡，不会停错工作。所以这个 PR 要服务端先合，或同一个 PR 里前后端一起合。不要只合前端。

## 4. 还债（硬约束：首屏 ≤ 231.4 KiB）

> **两轮。** 第一轮候选 A（`tailwind-merge`）见 §4.1；第一轮落地后 229.1 → 见 **§4.4**（第二轮，从入口 chunk 搬「点开才出现」的代码，229.1 → 224.7）。

禁止上调 `budget.json`，禁止把 `ChatMessageList` / `MessageRenderer` / `Sidebar` / `StopAllDialog` 这类首屏组件改成 `React.lazy`。`vendor-markdown` 不动（F4）。`vendor-radix` 不动：dialog、dropdown、tooltip 都是首屏静态引用（`StopAllDialog.tsx:2`、`Sidebar.tsx:2`、`Tooltip.tsx:2`），拆它就是把首屏组件的依赖懒掉。

首屏六块，gzip level 9，和 §0 的 `check:web` 同一份产物。还债只许动标了「可动」的那一格：

| chunk | gzip | 本批 |
|---|---|---|
| `index-*.js`（入口，业务代码） | 60.7 | 不动。W-e / W-c / W-w 的增量放这里，所以还债要先留出余量 |
| `vendor-react` | 44.9 | 不动 |
| `vendor-markdown` | 56.7 | 不动（F4，懒加载会让气泡先纯文本再跳高） |
| `vendor-radix` | 34.1 | 不动。dialog / menu / tooltip 是首屏静态 import |
| `vendor-highlight` | 22.6 | 候选 B 才动，不推荐 |
| `vendor-misc` | 17.1 | **候选 A 动这一块** |

`vendor-misc` 的构成（rollup `renderedLength`，未压缩）：`tailwind-merge` 约 103k、`lucide-react` 约 52k（1561 个模块，其中 1556 个是图标文件）、`clsx` / `xtend` 可忽略。图标**不能**当还债手段。#144 之前用同一套量法把 `lucide-react` 换成「只再导出源码里用到的 97 个深路径」，首屏仍是 **234.57 KiB**（`vendor-misc` 17.09）。#144 没有改这个 chunk（hash 仍是 `CRNL_oin`，gzip 仍是 17.1），所以不必重跑：省下的进了噪声。

量法（A / B 同一套，数字都来自 `c2401f3` 上的反事实构建，不是编的）：用本 worktree 的 `vite.config.ts` 构建到 `/tmp`，`resolve.alias` 把目标模块换成桩；gzip level 9；按 `.vite/manifest.json` 从 `isEntry` 沿静态 `imports` 闭包把 `.js` 加起来。这就是 `budget.mjs` 的「首屏 JS 合计」，不是 vite 自己印的 gzip（那个不是 level 9，会大一截）。实现 PR 合入前必须再跑一次 `npm run check:web`，那个数标【待测】。桩是上限（库从所有 chunk 消失）；真改动只是离开首屏闭包，应与桩同一量级。

桩怎么换，避免实现时量成另一套：

- A：`tailwind-merge` → 一行 `export function twMerge(){ return Array.from(arguments).flat().filter(Boolean).join(" ") }`。这是上限：库从所有 chunk 里消失，而不只是离开首屏闭包。真改动把它留在懒加载 chunk 里，首屏应与这个上限同一量级（桩本身只有一行）。
- B：`react-syntax-highlighter/dist/esm/languages/prism/{rust,sql,go,diff}` → `export default function lang(){ return function noop(){} }`。源码里的 import 还在，只是 grammar 本体不进包。真改动是从 `CODE_LANGUAGES` 里删掉这四行，不要留着空桩。

### 4.1 候选 A（推荐）

`cn()` 今天在 `web/src/lib/utils.ts:2-5`：`clsx` 外面包了 `tailwind-merge`。初始图上的调用方只有 `CapabilitiesSection.tsx:5`（两处 class 不冲突：基础类 + 一个条件类）。`MemoryManagerModal.tsx:32` 也用它，但该弹窗是 `CapabilitiesSection.tsx:10` 的 `React.lazy`，本来不该进首屏。它进了首屏，是因为 `manualChunks`（`vite.config.ts:123-130`）把剩下的包全塞进 `vendor-misc`，而入口又静态引用了 lucide，于是整块 `vendor-misc` 都是首屏。

改三处，缺一处省下的就是 0：

1. `utils.ts` 的 `cn` 改为只 `clsx`。`CapabilitiesSection` 继续用它。
2. `tailwind-merge` 只从记忆弹窗那条懒加载链引用（弹窗自己的小函数，或只被它 import 的文件）。依赖不删，冲突类在弹窗里仍合并。
3. `manualChunks` 对包名 `tailwind-merge` 返回 `undefined`，不要返回 `'vendor-misc'`。否则它还是被收进那块首屏 chunk。

实测：桩掉整个 `tailwind-merge` 后首屏 **227.50 KiB**，`vendor-misc` **17.09 → 8.50**。对照这次 `check:web` 的 236.1，省 **8.6 KiB**。真改动把它留在 `MemoryManagerModal` 的懒加载 chunk 里，首屏应与桩同一量级。懒加载侧大约 +8.5 KiB gzip【待测】：记忆弹窗现在 6.6，加上去仍远低于 42 的上限；SettingsModal 36.2 不动。落地后首屏约 **227.5 KiB / 260 = 87.5%**，低于 231.4，也低于 89%。

回滚：revert 这三个文件。无迁移。弹窗的 class 合并随文件一起回去。

### 4.2 候选 B（不推荐）

从 `web/src/lib/codeLanguages.ts:51-64` 去掉 `rust` / `sql` / `go` / `diff` 四个 grammar（别名 `rs` / `golang` / `patch` 一并失效，未注册语言走现有纯文本分支）。同一量法：首屏 **232.57 KiB**，`vendor-highlight` **22.59 → 19.12**，省 **3.5 KiB**。

不推荐 B：232.57 已经高于硬线 231.4，省下的 3.5 盖不住 #144 抬上去的入口。再砍 `yaml` / `markdown` 才可能压到线下面，但那两种在聊天里常见，W-b 是故意注册的，不做。代码块变成纯文本，用户也看得见。A 没有这个回归。

### 4.3 ⚠️ 阈值

`web/scripts/budget.mjs:236` 现在是 `used > 90` 就 ⚠️。本次首屏 `236.1 / 260 = 90.8%`，`toFixed(0)` 印成 91%，比较用的是未舍入的值，所以 ⚠️ 亮着。余量不到一成就一直亮，失去预警意义。

改成余量不足 8% 才 ⚠️，四项共用这一个判断（不要只改首屏）：

```js
const headroom = limit === 0 ? 0 : (limit - check.actual) / limit;
const mark = check.actual > limit ? '❌' : headroom < 0.08 ? '⚠️ ' : '✅';
```

`used` 的打印不动。按**当前** 236.1 / 260：余量 `(260 − 236.1) / 260 = 9.2%`，不小于 8%，所以还债之前这次构建会变成 **✅ 236.1 KiB / 260.0 KiB (91%)**。CSS 余量 13.1%、懒加载 13.8%、入口远高于 8%，都仍是 ✅。⚠️ 要到首屏 **> 239.2 KiB**（260 的 92%）才再出现。超预算仍是 ❌ 且退出码 1。

`test/web-budget.test.ts` 今天没有钉这个符号。加三条：余量 9% → ✅ 且退出码 0；余量 7% → 输出含 ⚠️ 且退出码仍是 0；超过预算 → ❌ 且非 0。不要把 ⚠️ 当成构建失败。

回滚：revert `budget.mjs` 和该测试。不改 `budget.json`。

### 4.4 第二轮还债（`perf/web-headroom`）

第一轮（§4.1 候选 A）落地后首屏 **229.1 KiB**（`d569834` 实测），离硬线 231.4 只剩 2.3 KiB，而 W-f 要往首屏加 store 与 hash 路由的代码 —— 不够。第二轮换一个池子：**入口 chunk 里「点开才出现」的业务代码**。不动五个 vendor chunk、不动 `budget.json`、不动任何首帧可见的组件。

| 项 | 改法 | 首屏 JS 合计（gzip） | 说明 |
|---|---|---|---|
| 基线 `d569834` | — | **229.1** | `npm run check:web`，与 §4.3 的 236.1 差在 #180 之后的入口变化 |
| `lib/imageShrink`（6.9k 源码） | 选图片时 `await import()` | 227.8（**−1.3**） | 只有 `ChatInputBar` 用；`MAX_IMAGE_EDGE` 必须挪到 `lib/attachments.ts`，否则那一个常量又把它拉回首屏 |
| `GroupNameModal` | `React.lazy` + 条件挂载 | 227.3（**−0.5**） | `App` / `Sidebar` 两个挂载点，点菜单才出现 |
| `TextPreviewDialog` + `MessageDialog`×2 + `ImageLightbox` | `React.lazy` + 条件挂载 | 226.2（**−1.0**） | 三处原来还是**无条件挂载**（`open={x !== null}`），不改成条件挂载的话 lazy 等于没拆 |
| `QueuedMessageRow`（12.8k 源码） | `React.lazy` + 同高骨架 | **224.7（−1.5）** | 队列非空才渲染；fallback 与真行同高，避免「刚敲回车却看不到自己那条」 |

合计 **−4.4 KiB（229.1 → 224.7，260 的 86%）**，硬线余量 6.7 KiB。入口 chunk 62.3 → 58.0。

第二轮定下的规矩，以后照这个判：

1. **只有「用户点开」或「有数据才出现」的东西才允许搬**：弹窗、大图、全文预览、排队行。首帧就在屏幕上的（时间线卡片、检查器分区、侧栏、输入框、模型选择器）一个都不许 —— 检查器 6 个分区全是 `defaultOpen = true`，桌面上首帧就可见。
2. 搬出去的必须有**同形兜底**：弹窗用 `ModalSkeleton`，排队行用 `QueuedRowSkeleton`。不许白屏，也不许换形态（骨架与本体同高同位置）。
3. **单项收益远小于 chunk 自身大小是正常的**。`TextPreviewDialog` 自己的 chunk 1.0 KiB，但从首屏只拿走 0.1 —— 它的 JSX 与 Tailwind 类名跟留在首屏的 `ConfirmDialog` / `StopAllDialog` 高度重复，gzip 早在入口里付过那笔钱了。所以别按 raw 大小估收益，也别为了一项 0.1 单独开提交。
4. 每搬一项都跑 `npm run check:web` 记改前/改后；`budget.json` 不许上调，硬线仍是 231.4。
5. 给新接线补 G-20 静态渲染用例（`test/web-lazy-modals.test.ts` 的 `MODAL_CASES`）—— 那条覆盖完整性断言会强制要求。内联组件（不是 Radix Dialog）用 `dialog: false`，`React.memo` 的导出用 `isComponentType` 判。

**反事实量法**（本轮用的上限估计，值得照着复用）：把候选模块换成桩（`resolveId` 返回一个只导出同名的桩文件）后重建，首屏 gzip 的差值就是「它完全消失」的上限。本轮实测：

- 一整批桩（`ConfirmDialog` + `QueuedMessageRow` + `PiBotLogo` + `StopAllDialog` + `AttachmentList` + 检查器 6 个分区 + `lib/attachments`）合计 **16.4 KiB**（226.2 → 209.8）；
- 单项实测只有两项：`QueuedMessageRow` **1.58**、`ConfirmDialog` **0.47**。

没做的（**需要单独拍板，不属于还债**）：

| 候选 | 量级 | 为什么不做 |
|---|---|---|
| `ConfirmDialog` 改懒加载 | 上限 0.47 | 6 个挂载点、4 个文件（含 `Sidebar` / `AttachmentList` / `ScheduledTasksSection` 三个首帧组件）的 JSX 改动，换 0.47 KiB 不划算 |
| Sidebar 的 4 个下拉菜单（`@radix-ui/react-dropdown-menu` → `react-menu` + `collection` + `roving-focus`） | 估计 8–12 KiB，**未单独实测** | 菜单是靠 `DropdownMenu.Root/Trigger` 锚定的；要搬就得把触发按钮换成普通按钮 + 用 `Anchor` 重新定位，属于重构（且「点了菜单先等 chunk」体验更差），不是还债 |
| 高亮语言集砍 4 门（§4.2 候选 B） | 3.5 | 掉 UX（`diff` / `sql` / `go` / `rust` 代码块变纯文本），本项目自己的消息里就有 diff |
| 检查器 6 个分区 | 这批桩里最大的一块（含在上面 16.4 里，未单独拆） | 桌面首帧可见 |

## 5. 失败模式（实现时对一下，中了就还没做完）

| 做法 | 后果 |
|---|---|
| `manualChunks` 仍把 `tailwind-merge` 收进 `vendor-misc` | 入口静态引用 lucide，整块 misc 仍是首屏，省下的是 0。`check:web` 还在 236.1 附近，过不了 231.4 |
| `utils.ts` 继续 `import { twMerge }`，只是调用处改成 `clsx` | 同上，死代码也会被打进首屏。import 必须从初始图上消失 |
| 用删图标或换 lucide 深路径来还这 4.7 KiB | 已测过（#144 前，misc chunk 与现在相同），首屏几乎不动。不要再花一轮在这上面 |
| 把 `MessageRenderer` 或高亮 `React.lazy` 掉 | 直接违反本批禁令，也踩 F4 那类「首屏先纯文本再跳高」 |
| 把 `budget.json` 的 260 改成 240，或把 ⚠️ 阈值当成还债 | 硬线是 231.4 KiB 这个数，不是百分比的显示。阈值改完、债还没还时，本次构建应显示 ✅ 91%，见 §4.3 |
| G-25 只改文案、仍用「两个计数都是 0」反推 `turn` | 空闲时计数就是 0，这句话还是「已停止这一轮回答」。必须用动手**之前**记下的 `live.running`。停完再读 `running` 一定是 false，不能复用停完的 preview |
| `botNameById` 找不到就回退 `id` | G-23 原样回来。只允许 Bot 显示名或「另一个 Bot」 |
| `LiveBubble` 仍写在 `ChatMessageList` 里面 | `renderUi` 的 TOKEN 断言会红。它必须是列表的兄弟 |
| 删 `cleanDisplayMessage` 时不把末尾 `图片：` / `文件：` 搬进 `cleanUserMessageText` | 旧记录再次把文件名画进气泡。`test/message-copy.test.ts:61` 就是在钉这件事 |
| 只合 W-w 的前端、服务端还没写 `isDispatch` | 派单卡不再折叠（缺字段 = 不折叠）。不会停错工作，但时间线上多一张卡。前后端同一个 PR |
| W-c 顺手做 `web/src/store/` | 和 [07-spec-web-store](07-spec-web-store.md) 抢目录。本批明确不做 |

`ChatArea` 把 `botNameById` 传给弹窗：`(id) => allBots.find((b) => b.id === id)?.name ?? '另一个 Bot'`。不要在 `StopAllDialog` 里自己持有一份 Bot 列表。按钮上的数字只在 `stoppableCount > 0` 时出现（现在就是 `:603`），这个条件留着，只换计数函数。

## 6. PR 顺序

| 顺序 | 内容 | 主要文件 | 与另两件 |
|---|---|---|---|
| 1 | 还债 A + §4.3 阈值 | `vite.config.ts`、`lib/utils.ts`、`CapabilitiesSection.tsx`、`MemoryManagerModal.tsx`、`budget.mjs`、`test/web-budget.test.ts` | 不碰另外三件的文件 |
| 2 | W-e | `StopAllDialog.tsx`、`ChatArea.tsx`（只动计数）、`lib/stoppableCount.ts`、`work.ts`、`platform.ts`、`bot-comm.ts`、`test/stop-all.test.ts` | 不碰 `ChatMessageList.tsx` |
| 3 | W-w | `ChatMessageList.tsx`、`ChatArea.tsx`（只删 `:452` 的正则）、`dispatchCollapse.ts`、`legacyTaskRef.ts`、`live-view.ts` | 服务端字段与前端同合 |
| 4 | W-c | `LiveBubble.tsx`、`ChatMessageList.tsx`、`MessageRenderer.tsx`、`ChatArea.tsx`（列表 props） | 等 W-w 合完再开，避免两边改列表 |

每个 PR 的验收都含 `npm run check:web` 首屏 ≤ 231.4。PR 1 没合之前，后三个不允许单独把首屏抬过这条线。

每个 PR 单独 revert 即可，没有数据迁移，也没有 `settings.yaml` / `bot.yaml` 残留字段要清。`StopAllResult.turn` 和 entry 上的 `isDispatch` 都是多出来的 JSON：旧页面不读。回滚服务端时把前端一起回，避免「前端已不剥前缀、服务端却不再剥」。

待拍板：**0 条。** W-c 不做 store、不做 HTML 消毒，还债用 A 不用 B，都已经在上面定死。
