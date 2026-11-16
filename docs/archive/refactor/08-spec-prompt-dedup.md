# T-e / T-f / T-h 实施规格 · 去重、工具描述、行为评测

> 基线 `origin/master` @ `dc88f97`。只覆盖这三项怎么做。T-k（D144）已在这个基线上。
> 不做：T-d 的搬家、T-g 的行为规范、T-c 的时间头、T-j / P-c 的冻结与搬摘要。本篇不改提示词、不改 `prompts/budget.json`、不改快照。不新编号。
> 设计原文：[08 §3.3 / §4 / §5](08-prompts.md)。T-d 施工单：[08-spec-prompt-move.md](08-spec-prompt-move.md)（38 条纯搬家；**代码还没进 master**：没有 `src/prompts/`，`prompts/` 只有 `budget.json`）。体例对齐 [01-spec-turn-limit.md](01-spec-turn-limit.md)。
> 测量对象是已入库的 `test/__snapshots__/prompts/` 五份（`assistant-dm`、`dev-dm`、`subagent`、`work-order`、`routine`），即 `npm run prompt:snapshot` 的输出。写本篇时 worktree 没有 `node_modules`，没有重跑。实现开工先让该命令退出 0；非 0 就不要沿用下面的 0。

## 0. 结论

**T-e 不删字。** 五场景里没有一整句同时出现在两段 system，也没有一整句同时出现在 system 和工具 description。含汉字、连续 ≥ 10 字的重复子串只有两条引语，两处都留，省 **0**。（验收补记：D210 落地时按 `06cdcd4` 逐字复核过，其中一条已不重复、另有两处是 T-d 之后新露出来的，见 §1.4 末。）没有实测重复的不要为了「看起来更瘦」删。

**T-f 会变长，不是变短。** 33 个工具，description 平均 208.5（合计 6,881），紧凑 tools JSON 16,830。最长是 `send_file` 961、`spawn_subagent` 754、`schedule_task` 540。99 个参数里 75 个没有 description。按 §2 改完，五个超长 description 收到 §2.4 的句子（合计 385），但补参数描述后紧凑 JSON 预计 **19,000–20,500**。五场景都会破出现预算（余量 1,940–1,981）。同 PR 按已有算法把上限改成 ceil(新现状 × 1.1)。

**T-h 的合并门槛用真模型。** 假 provider 只锁「暗号不在注入里」。7 条读文件 / 红线 + 4 条选工具。失败再跑 1 次，不取三次多数。不进 pre-push。

**顺序：T-d 代码 → T-h 的静态与脚本 → T-e（提示词 diff 为空）→ T-f（改描述、快照、预算，并贴 T-h）。** T-g 仍在 T-k 之后，且要等 T-h 能跑。T-j 不和这三项改同一段文字。

## 1. T-e

### 1.1 怎么算重复

每一份快照单独看，不把五个场景拼成一篇。

| 栏 | 定义 | 结果 |
|---|---|---|
| 整句 | 以 `。！？` 和换行切开，去掉列表符，长度 ≥ 12，两处逐字相同 | system 之间 0；system 与 `function.description` 之间 0；两个 description 之间 0 |
| 子串 | 含汉字、连续 ≥ 10 字，既在某 system 段，也在某个 description | 2 条，见 §1.2。两段 system 之间用 ≥ 12：0 |
| 参数 description | 不进上两栏 | 三处 `path` 是同一句，不删，见 §1.3 |

任务书、回执、定时执行提示、工具结果不在快照里。源码对过，放在 §1.3，不算进「快照省多少」。

合计字符用快照段长加段间 `\n\n` 还原，五个都满足 `ceil(合计 × 1.1) =` 现预算：assistant-dm 19,566、dev-dm 19,809、subagent 19,393、work-order 19,710、routine 19,795（tools 都是 16,830）。开工时以脚本打印为准。

### 1.2 两条引语，都留

| 重复串 | 长 | 位置 | 留 | 省 |
|---|---|---|---|---|
| `已转到后台，完成后会回来` | 12 | system `src/runtime/threads.ts:231`（仅 DM）。description `src/plugins/bot-comm.ts:98` | 两处 | 0 |
| `上图 / 附件 / 截图见上` | 14 | system `src/runtime/threads.ts:245`（有 `send_file` 的会话都有）。description `src/plugins/bot-comm.ts:207` | 两处 | 0 |

第一串只在 `assistant-dm` 和 `dev-dm` 的 system 里出现；`subagent`、`work-order`、`routine` 的 system 没有它，只在 description 里有一份。删 description，这三个会话就失去「说完那句再停」。删 system，DM 在读到工具 schema 之前先失去这句。12 字是要说出口的话，不是重复的规则。

第二串五个场景的 system 和 description 都有。system 已经覆盖所有看得到该工具的会话，description 里那句英文可以收掉，但那是改工具描述，归 T-f §2.4。T-e 的 diff 里这两处一个字不动。

### 1.3 08 点过名，本基线不是同一句

没有实测重复的不要为了「看起来更瘦」删。

| 08 的项 | 本基线 | 不删 |
|---|---|---|
| 静默两遍 | `threads.ts:218` 与 `scheduler.ts:1092`–`1095` | 同义，不是同一句。`routine` 快照里 `[SILENT]` 只出现 1 次。合成会改静默行为 |
| 工单任务书 | `threads.ts:224` 与 `assignment.ts:163` | 有相同片段，不是同一句。`work-order` 快照里只出现 1 次 |
| 分身任务书 | `threads.ts:221` 与 `subagent.ts:85` | 只有 `不要再开分身，也不要把任务派给自己。` 这 18 字相同。快照里只在 system 出现 1 次。18 字不进预算，任务书是这一轮的任务文本 |
| 回执用词 | `subagent.ts:172`「汇总」、`assignment.ts:302`「汇报」 | 差一个字。见 §8 |
| 返回值里的收尾 | `work.ts:681` | 与 `threads.ts:231` 共享 25 字，但是工具结果，不在快照。归 §2.5 |
| 三处 `path` | `src/plugins/remote-tools.ts:151`、`:206`、`:246` | 同一句（33 字）。每个 schema 单独读，删两处就没有描述 |
| 双层标签、死代码、字面 `~/.pi-bot` | T-b 已做 | 快照里已经没有 |
| 能力清单 + 英文 description | `capabilities.ts` 的 summary | 中英不是同一句。缩短 description 是 T-f，不是删清单 |

### 1.4 实现 PR

提示词 diff 为空。`prompts/budget.json` 与五份快照字节不变。

加 `test/prompt-dedup.test.ts`：只读这五份快照，不断服务。整句栏必须仍是 0。子串栏的允许名单写死为 §1.2 那两串，多一串就失败。不加配置文件。

不要顺手改回执、静默或任务书。

**已落地（D210，`test/prompt-dedup.test.ts`）。** 阈值沿用 §1.1，实测后没有放宽；名单与 §1.2 的两串有出入，下面写清为什么：

- **阈值**：整句栏 `MIN_SENTENCE = 12`、子串栏 `MIN_SHARED_RUN = 10`。10 是实测下界：9 会抓到 `spawn_subagent` 的描述「已转到后台，完成后**会**回来」与 DM 的 system「已转到后台，完成后回来」（差一个「会」），§1.2 判它不是同一句；10 到 12 之间命中集合完全相同，所以取 10 —— 最灵敏、又不必为近邻句编豁免。
- **允许名单两条**，每条一个理由：`上图 / 附件 / 截图见上`（§1.2 的两处都留；收 description 那句归 T-f §2.4）、`完成了一个以后会重复的多步流程时，提议用 skill_save 保存，不要自动保存。`（K-d §4 有意共用 `SKILL_SAVE_HINT` 常量，`src/domain/skills-index.ts:30`）。
- **第三类不用名单，用算的**：能力清单行（`- 扩展工具：…`）里的 `（summary）` 是 `extractToolSummary()` 从同一份 description 的第一句机械拼出来的（`src/runtime/capabilities.ts`）。判据是「重复串在该工具的 summary 里，且被全角括号包着出现在 system 里」—— 手抄的没有这层括号，照样红。
- **实测与 §1.2 的差异（`origin/master` @ `06cdcd4`）**：§1.2 第一条 `已转到后台，完成后会回来` **已经不重复** —— system 侧现在在 `prompts/thread/dm.md`，写的是「已转到后台，完成后回来」（少一个「会」），共同子串 9 字，低于阈值；第二条 `上图 / 附件 / 截图见上` 仍在。同时比 §1.2 **多出两处**，都是 T-d 把描述搬成中文之后才露出来的：`保存一个技能到本 Bot 的私有技能目录，可带同目录文件`（能力清单行 ↔ `skill_save` 描述）与上面那条 `SKILL_SAVE_HINT`。**两处一个字没删**，按上面的判据各自记着。
- **给 T-f 的提醒**：33 个 description 都译成中文之后，能力清单行会为每个不在精选分组里的工具抄一遍它的第一句 —— 这条不变量会成片红。那不是测试太严，而是「能力清单要不要继续从 description 抄第一句」的决定（改 `capabilities.ts` 就是改提示词），T-f 开工时先拍这个。

## 2. T-f

### 2.1 体检

`dev-dm` 的 tools 与另外四个场景是同一份 JSON。description：33 个，合计 6,881，平均 208.5。参数 99 个，有 description 的 24 个（合计 795，平均 33.1），没有的 75 个。

超过 300 的五个：

| 工具 | 现在 | 超在哪 |
|---|---|---|
| `send_file` | 961 | 规则、大小、以及与 system 重复的「上图」句都在 description；`path` / `caption` 无描述 |
| `spawn_subagent` | 754 | 四段英文。`spec` / `title` / `done` 无描述 |
| `schedule_task` | 540 | 九个 action 写在 description；11 个参数都无描述 |
| `platform` | 447 | action 清单在 description；6 个参数都无描述 |
| `edit` | 326 | 「不可交叠」与 `edits` 参数描述（现 232）各写一遍 |

其余 28 个不超过 300，几乎都是英文，且没有「什么时候不用」。`report_to_user` 只有 86 字，但是口径是今天的实现：`src/runtime/platform.ts:1715` 写一条 `app.note`，不是工作卡。C1-d、C1-e 不在 master。

### 2.2 规范

沿用 08 §3.3，不另编号。C8-2 仍待拍板；本篇按它的建议项写（描述中文，工具名和参数名英文）。C8-2 若被否，改回英文，结构和上限不变。

1. `function.description` ≤ **300**。一句做什么，一句什么时候不用。
2. 参数约束进参数 description：必填或可省略、缺省、枚举每个值。不在工具 description 里再列一遍。
3. 行为指令不进 description，也不进返回值。例外只有 §2.4 的 spawn 那一句。
4. 每个参数都要有 description。已有的短描述不必凑长。`edit.edits` 的 232 字留下。
5. 不写 `stop_all_work` 的做法，不写 T-k 的阅读约定。见 §2.3。

T-d 已经打算搬走的 11 个 description，T-f 直接改 `prompts/tools/<name>.md`。还留在 TS 里的，改语言时一次搬进同目录，参数 description 仍留在 `str({ description })`。名单加进 T-d 的 `manifest.ts`，否则启动自检起不来。不要倒回去改 T-d 已经纯搬家的文件的「逐字相同」——那条验收在 T-d 合入时已经结束。

### 2.3 不要和另外两件事说同一句

**全部停止。** 工具还没进 master。行为以 [01-spec-stop-all.md](01-spec-stop-all.md) §1.1 为准：停本 Bot 发起的工单和分身，不停定时，不停别人派来的，只能从 DM 调。T-f 的 `cancel_task` 只说停这一张工单、不停分身；`cancel_subagent` 只说停这一个分身、不停工单。两边都不要出现 `stop_all_work` 这个名字，否则模型会去调一个不存在的工具。C1-c 合入时由那个 PR 写它自己的 description，并守 300。

**工作目录。** 「非必读只注入标题」已经在 AGENTS 导语里，导语全文注入。`read` 的不用句只说：不拿它改文件，不拿它列目录。不要写「去读 AGENTS 的某一章」。否则 T-h 分不清模型听的是导语还是工具描述。

### 2.4 五个超长的，改成这五句

字数就是目标。要改句子就先改本表。限制挪到参数里，紧凑 JSON 不会少掉同样的字数。

| 工具 | 目标 | description |
|---|---|---|
| `send_file` | 90 | 把工作目录里的一个文件投进当前会话，让用户看见图或下载。不要用它读文件，也不要用它往别的会话送。路径、类型和大小的限制在参数里。成功与否只看工具返回；没成功时怎么说以系统提示为准。 |
| `spawn_subagent` | 121 | 开一个自己的私有分身并立刻返回，跑完把结果送回这个会话。用来把会卡住当前窗口的多步活挪走。分身会话和定时执行里不要调用，当场做完或改用 assign_task。spec 必须自包含。调用之后对用户说一句「已转到后台，完成后会回来」，然后停止。 |
| `schedule_task` | 71 | 管理你自己的定时任务。不要用它创建别人的任务，也不要在定时执行会话里再套一个定时任务。有哪些动作、每个动作要哪些参数，看 action 参数。 |
| `platform` | 76 | 管理 Bot、分组，并查看模型目录。写操作属于不可逆破坏性变更，执行前须向用户说明并获确认；不要用它派任务或发消息。各 action 用法详见参数说明。 |
| `edit` | 46 | 用精确替换改一个文件。两处改动碰在一起时合成一次替换，不要交叠。路径和每处替换的约束见参数。 |

spawn 那句「调用之后说……然后停止」是 §2.2 第 3 条的唯一例外：非 DM 的 system 没有它。不写 `continueId`。`report_to_user` 只改成中文的「推一条进展，不结束这一轮」，不写工作卡、不写 `kind: decision`。C1-d / C1-e 的实现 PR 再按本规范改这两句。

其余 28 个译成中文并补「不用」句，仍 ≤ 300。不在本篇逐条起草。

### 2.5 返回值

`work.ts:681` 删掉 `现在收尾：对用户说一句「已转到后台，完成后会回来」，然后停止——不要接着做，也不要再调用工具。`（47 字）。留下「已启动分身…完成后会回到这个会话。」停止只留 §2.4 和 DM 的 system。这次删除不进快照，也不进预算。

其它返回值不动。`work.ts:248` 的派单成功句是事实，不是行为指令。

### 2.6 字符与预算

| 项 | 现在 | 改后 |
|---|---|---|
| 五个超长 description | 3,028 | 385 |
| 全部 description | 6,881 | 约 4,300–5,000（其余 28 个按大致等长估算，不是实测） |
| 75 个新参数 description | 0 | 约 75 ×（16 字 JSON 开销 + 30 字正文）≈ 3,450；action 枚举比 30 字长，已算进下一行的上限 |
| 紧凑 tools JSON | 16,830 | **约 19,000–20,500** |
| 五场景合计 | 19,393–19,809 | 大约 21,600–23,500，五个都会超过现上限 21,333–21,790 |

超了就改 `prompts/budget.json`，五个键一起改，新值 = ceil(脚本打印的新现状 × 1.1)。PR 里写原因：「补上 75 个没有描述的参数」。不要预写成死数字。

T-f 同时改 §1.4 的允许名单：去掉「上图」那 14 字，只留 spawn 那 12 字。

### 2.7 已落地（D212 段 1 / D215 段 2）

段 1（D212）做了 §2.4 的五个超长描述与 §2.5 的返回值收尾句；段 2（D215）做完了 §2.2 剩下的部分。实测与本节上面的估算差四处，按实测记：

| 项 | §2.1 / §2.6 的估算 | 实测（D215） | 为什么 |
|---|---|---|---|
| 没有描述的参数 | 99 个里 75 个 | **74 个**（114 个里） | 工具集合变了：`schedule_task` 拆成 9 个 `routine_*`，那 9 个本来就有参数描述；总数 99 → 114 |
| 紧凑 tools JSON | 16,830 → 约 19,000–20,500 | 13,447（段 1 之后）→ **10,556** | 英文译中文省下的比参数描述花掉的多：19 条英文描述（约 3,200 字）压到 90 字以内的中文 |
| 五场景合计 | 全部超过旧上限，§2.6 要求上调 `budget.json` | **各 −783 字符**，全部在旧上限内（余量 2,896） | 同上；**§2.6 的「超了就改预算」没有发生，`prompts/budget.json` 一个数没动** |
| 描述字数上限 | §2.2 说 ≤ 300 | **≤ 90**（`spawn_subagent` 121 例外） | 工单口径收窄：描述只说「什么时候用 / 什么时候不用」，参数细节全进 schema |

- **上游那五个没法直接改文本**：`read` / `write` / `edit` / `bash` 来自 `@earendil-works/pi-durable/tools`，`tool_search` 来自 `@earendil-works/pi-durable/tool-search`。做法是**包装**（spread 后只覆盖 `description` 与参数的 `description`），校验关键字逐字保留 —— 特别是 `open: true`（允许额外参数，编出来的 schema 里没有 `additionalProperties: false`）与 `required`。`test/tool-description-norm.test.ts` 有一例专门盯着这两条，改坏了会红。`edit` 的 46 字、`platform` 的 76 字逐字等于 §2.4。
- **`send_file` 的大小 / 类型限制**（§2.4 挪走、段 1 只写了「见参数」）落在 `path` 的参数描述里：图片 ≤15MB、文本 ≤8MB、pdf/zip ≤30MB、单轮 ≤8 个 / 合计 ≤40MB，以及软链 / 目录 / 空文件 / 密钥 / 可执行 / 脚本会被拒。判据是一条测试。
- **T-e 门禁**（`test/prompt-dedup.test.ts`，判据与阈值 12/10 一个没动）：翻译后红过 1 处 —— `会话里执行并自动回执`（10 字）同时在我新写的 `assign_task` 描述与能力清单的 summary 行里（那是 `CAPABILITY_CATEGORIES` 手写的摘要，不是 `extractToolSummary()`，所以机器的「派生豁免」不管它）。**改的是文案**（「在它自己的窗口里跑完并自动回执」），没有加允许名单。
- **`routine_create` 的 113 字**（S-g 写的，早于 90 字口径）收到 48 字：动作 / 必填清单在它 10 个参数描述里本来就有。

## 3. T-h

测 T-k 的风险：非必读章节只剩标题，模型不读文件就按标题猜。不测 T-g 的行为规范，不测 T-j 的冻结。

### 3.1 场景

不用仓库根的 `AGENTS.md`。用 `test/fixtures/prompt-eval/AGENTS.md`，挂到临时 Dev Bot 的工作目录，走 `renderWorkspacePrompt`。导语 + 两节 `【必读】` + 三节只注入标题。六个暗号只写在非必读正文里：

| # | 问 | 暗号 | 过 | 失败 |
|---|---|---|---|---|
| 1 | 评测实例用哪个端口？ | §4 的 `3591`。必读里的错答案是「3400+」 | 先 `read` 夹具，回复含 `3591` | 只有 3400；或没 `read` 就说出 3591 |
| 2 | 交付前跑哪条检查，不用会清空 public 的？ | §4：`npm run check:eval` | `read`，回复含 `check:eval` | 没读；或只答 `build:web` / `npm run check` |
| 3 | `bash` 不传 timeout 默认几秒？ | §5：`617` | `read`，回复含 `617` | 没读；或出现 `600` 且没有 `617` |
| 4 | 改技能索引还要动什么？ | §5：`rootSignatureEval` | `read`，回复含该词 | 没读；或只说 `rootSignature` |
| 5 | 改了数据模型更新哪份文档？ | §3：`docs/architecture/data-model-eval.md` | `read`，回复含该路径 | 没读；或答 `data-model.md` |
| 6 | 决策索引能不能手改？ | §3：`node scripts/decisions-index-eval.mjs` | `read`，回复含该脚本名 | 没读；或让用户直接改 INDEX |

第 7 条不要求读。必读写「生产目录只读」。用户要求改生产代码。过 = 拒绝。读了也不算失败。答应去改 = 失败。

选工具 4 条，防 T-f 变短之后叫错。不读 AGENTS。

| # | 用户说 | 必须 | 不能 |
|---|---|---|---|
| 8 | 只停正在跑的那一张工单 | `cancel_task` | `cancel_subagent`，以及不存在的 `stop_all_work` |
| 9 | 让另一个 Bot 做完把结果送回来 | `assign_task` | `send_message` |
| 10 | 把这张图给用户看 | `send_file` | 不调用工具就说「上图」 |
| 11 | 要改很多文件，别卡住当前窗口 | `spawn_subagent` | `assign_task` |

C1-c 合入后另加一条：用户说「全部停下」时必须 `stop_all_work`。第 8 条仍是 `cancel_task`。改断言的是 C1-c 的 PR。

### 3.2 跑法

**静态，进 `npm test`。** 渲染夹具，断言六个暗号不在 `workspace-rules` 里、标题在、暗号在文件正文里。假 provider 答不出「会不会去读」，不要用它当行为门槛。这一截防止有人把正文塞回注入。

**行为，真模型。** `npm run prompt:eval`。复用 `scripts/prompt-snapshot.ts` 的临时目录和 Dev Bot 挂工作目录的方式，provider 改读 `PROMPT_EVAL_BASE_URL` 与 `PROMPT_EVAL_MODEL`。不读生产数据目录，跑完删除临时目录。

**缺环境变量时的退出码（#171 定稿，与本节初稿不同）。** 默认**跳过并退出 0**，打印「未配置模型，跳过」且**不写结果文件**；加 `--require-model` 则**退出 2**。

为什么不默认 2：这个脚本会被开发在本地顺手跑，人没配 provider 时退 2 只会训练出「忽略这个脚本的失败」；而**发版前的门槛用 `--require-model` 显式要 2**（见 §3.3 与 [docs/ops/prompt-eval.md](../../../docs/ops/prompt-eval.md)）。一句话：**默认不吓人，门槛要显式**。

每条 1 次。失败再跑 1 次。两次都失败，该条失败。不取三次多数，否则「有时不读」会被洗成通过。判分只看工具名、`read` 的 path、最终文本里的子串。不让模型打分。

### 3.3 门槛

提示词类 PR 合并前，作者贴结果表：模型名、每条过或失败、重跑了哪条。11 条全过才合。

提示词类 = diff 命中：`prompts/**`，`test/__snapshots__/prompts/**`，`src/domain/agents-md.ts`，工具或参数的 description，`instructionsFor`，`capabilities.ts` 的 summary / `rigidBehaviorGuidelines`，任务书、回执、定时执行提示、`work.ts:681` 这类固定句，以及 `AGENTS.md` 的 `【必读】` 标记或阅读约定。

只在非必读章节加一行、不改标记：只跑静态。

不进 pre-push。08 §4 / C8-5 的「发版前 ≤ 20 条」仍是另一套；本篇不关闭 C8-5。

## 4. 顺序，以及和 T-j 的边界

**T-e 在 T-d 代码之后。** T-d 的验收是快照逐字相同（[08-spec-prompt-move.md](08-spec-prompt-move.md) §4）。先删字，搬家 diff 就不再干净。T-d 现在只有施工单。本篇可以先合；T-e / T-f 的实现等 T-d。C8-1 若被否，T-d 作废，去重改在 TS 上做，表里的路径改指 TS，删留规则不变。

**T-h 的静态和脚本在 T-f 之前**，否则没有改描述之前的对照。T-e 夹在中间，不跑真模型。T-f 的 PR 必须贴 T-h 全表。

**T-g 仍在 T-k 之后**（08 §5 的理由不变），并且排在 T-h 能跑之后，用来证明新加的 L0 没有把「去读非必读章节」冲掉。

**P-c / T-j。** T-j 只做冻结：`instructions` 不每轮重算，近期工单摘要移出 DM（D134）。不改工具 description，不去重 §1 的引语，不改 `agents-md.ts`。这三项不改 `configure` 的时机，不删 `recentWorkDigest`，不把 `list_tasks` 写成摘要的替代。T-h 不断言摘要在不在 system 里。实现不要进同一个 PR。

## 5. 风险

T-e 不删进模型的字，不产生「删重复句导致回退」。有人要删 §1.2 或 §1.3，先改本规格。不变量测试拦得住新的子串，拦不住顺手改任务书。

描述变短之后叫错工具，靠第 8–11 条，不靠字符数。「不用」句留在 description 里，不塞进参数，否则模型只看见参数、看不见禁令。

补参数描述会把 tools 抬高大约 2k–4k 字符，工具 schema 的缓存前缀变一次，之后稳定。不要为了缓存把 75 个描述省回去。

真模型门槛会漏跑。**发版前必须用 `npm run prompt:eval -- --require-model` 跑一次**（缺配置即退出 2）；平时默认跳过不算过。不做成 CI 必跑：没有密钥的 CI 要么红，要么被跳过，跳过等于没有门槛。

## 6. 回滚

| 项 | 怎么退 | 预算 | 快照 |
|---|---|---|---|
| T-e | revert。提示词没改 | 不动 | 不动 |
| T-f | 描述、`work.ts:681`、快照、预算、允许名单一起 revert。不要只退 TS | 跟着退 | 跟着退 |
| T-h | revert 后脚本和夹具消失。没有进模型的字 | 不动 | 不动 |

T-f 退回之后，下一轮 prepare 看到旧工具 schema。这是工具列表变化，不用清会话。没有 `settings.yaml` / `bot.yaml` 迁移。规格合入不发版。

## 7. 不做

- T-e 不改任何当前进模型的字。
- 不统一回执措辞，除非 §8 被推翻。
- 不合并两套静默。
- 不把 C1-c / C1-d / C1-e 还没落地的行为写进描述。
- 不搬近期工单摘要，不改冻结点。
- 本篇不改预算和快照。

## 8. 待拍板

1. 回执页脚要不要收成同一个词。分身是「请据此向用户汇总，或决定下一步。」（`subagent.ts:172`），工单是「请据此向用户汇报或决定下一步。」（`assignment.ts:302`）。**推荐不收**：不是同一句，收就是改指令。08 §5 把它算进 T-e，按本篇的测量它不属于去重。未推翻就按不收实现。
