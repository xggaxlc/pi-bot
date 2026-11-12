# T-d 实施规格 · 提示词搬家

> 基线 `origin/master` @ `87d1416`。写完时 master 快进到 `aff18a9`（只动了工作卡前端），本表行号没变。只覆盖「把已经进模型的固定句子从 TS 字符串搬到 `prompts/*.md`」。
> 不做：T-e 去重、T-f 工具描述规范、T-g 行为规范、T-k 注入上限，以及任何措辞改动。不新编号。
> 设计原文：[08 §3.4 / §5 的 T-d 行](08-prompts.md)。08 §1.1 的行号是 `b59d744` 的，下面全部用本基线的行号。

## 0. 结论

**纯搬家 38 条，改措辞 0 条，不搬 9 条**（§1）。渲染结果必须与现在的字符串逐字相同，所以 `npm run prompt:snapshot` 不加 `--update` 就应退出 0，`prompts/budget.json` 一个字节都不改。

条件分支留在现在的 `if` / `lines.push` 里。`renderPrompt` 要实现 `{{#if}}`，但本单搬进去的文件一律不用它——现有分支已经在 TS 里，搬进模板只会改换行。08 §3.4 的单文件 `events/receipt.md`、`kernel/work.md`、`prompts/CHANGELOG.md` 本单不建：回执有两套措辞，合成一份就是 T-e；`work.md` 是 T-g 的新文字；没有文字变化就不记 changelog。

回滚：按 §5 的提交 `git revert`。没有表、没有 `settings.yaml` / `bot.yaml` 迁移。

## 1. 搬迁表

处置只有三种。**纯搬家** = 渲染结果逐字等于今天的字符串。**改措辞** = 本单 0 条。**不搬** = 正文不是平台固定句，或搬走会顺手改字。

变量只允许 §2 的点路径。`{{env.lines}}` / `{{mcp.lines}}` / `{{run.spec}}` 这类值由调用方拼好再传入，渲染器不二次扫描，所以用户正文里的 `{{` 不会被吃掉。`thread.taskId` 缺省仍由调用方写成 `'?'` 再传入（threads.ts:223），不要靠缺变量变空。

### 1.1 每次请求的 system（快照看得到）

| # | 源（本基线） | 目标 | 处置 | 变量 |
|---|---|---|---|---|
| 1 | `identity.ts:14-19` 读到的 SOUL 正文 | 不搬。继续 `section('soul')` 读 `bots/<id>/SOUL.md` | 不搬 | — |
| 2 | `identity.ts:21-31` 的 AGENTS.md / CLAUDE.md 正文 | 不搬，仍按 cwd 整份读 | 不搬 | — |
| 3 | `identity.ts:28` 的前缀 `（来自 ${name}）\n` | `prompts/kernel/workspace-preamble.md` | 纯搬家 | `{{file.name}}`（`AGENTS.md` 或 `CLAUDE.md`） |
| 4 | `memory.ts:17-33` `GUIDE` | `prompts/memory/guide.md` | 纯搬家 | 无。文件里不要写 `<memory-guide>`，标签仍由 `section()` 加 |
| 5 | `memory.ts:218-232` 快照正文和 `(已用/上限 字符)` | 不搬。用户数据 + 计数，没有可维护段落 | 不搬 | — |
| 6 | `skills.ts:85` 句头，到第一个 `\n` 为止 | `prompts/kernel/skills-index.md` | 纯搬家 | 无。`<name>` 是字面量，不是变量 |
| 7 | `skills.ts:86-87` 技能列表 | 不搬，仍由 `renderSkill` 拼 | 不搬 | — |
| 8 | `threads.ts:210` 身份行 | `prompts/kernel/identity.md` | 纯搬家 | `{{bot.name}}` `{{bot.id}}` |
| 9 | `threads.ts:211` 的 `其他 Bot：` | `prompts/kernel/peers.md` | 纯搬家 | 无。名单仍由 TS 用 `\n` 接在后面；没有同伴时整段不渲染 |
| 10 | `threads.ts:212` | `prompts/kernel/cwd.md` | 纯搬家 | `{{paths.cwd}}` |
| 11 | `threads.ts:215-218` | `prompts/thread/routine.md` | 纯搬家 | `{{thread.taskId}}` `{{thread.title}}` |
| 12 | `threads.ts:220-221` | `prompts/thread/subagent.md` | 纯搬家 | 同上 |
| 13 | `threads.ts:223-225` | `prompts/thread/task.md` | 纯搬家 | 再加 `{{thread.depth}}`（数字 `0` 要渲染成 `0`） |
| 14 | `threads.ts:228-231` | `prompts/thread/dm.md` | 纯搬家 | 无 |
| 15 | `db.ts:614-615` 两行标题 | `prompts/kernel/recent-work.md` | 纯搬家 | 无。下面的 `- #id \| …` 行（:611）不搬 |
| 16 | `capabilities.ts:189` 的 `## 当前可用能力与工具` | `prompts/kernel/capabilities-header.md` | 纯搬家 | 无 |
| 17 | `capabilities.ts:20` 起的 `CAPABILITY_CATEGORIES`，以及 `renderCapabilityPrompt` 除 :189 外的拼装 | 不搬。这是「注册了哪些工具才出现哪一行」的数据，不是段落 | 不搬 | — |
| 18 | `capabilities.ts:141` `rigidBehaviorGuidelines` | `prompts/kernel/rigid.md` | 纯搬家 | `{{paths.data}}`。调用方传入 `PATHS.data`，`render.ts` 不要 import `config.ts` |
| 19 | `threads.ts:243-245` | `prompts/kernel/send-file.md` | 纯搬家 | 无。没注册 `send_file` 时不渲染 |
| 20 | `threads.ts:36-47` 的固定句，加 `:33` 的单机行 | `prompts/kernel/remote-environments.md`、`prompts/kernel/remote-machine.md` | 纯搬家 | `{{host.platform}}` `{{env.lines}}`；单机行另含 `{{env.id}}` `{{env.name}}` `{{env.desc}}` `{{env.cwd}}`。`desc` 的尾部空格仍由 TS 决定。没有机器时整段不渲染 |
| 21 | `threads.ts:68-78` 的固定句，加 `:65` 的单服务行 | `prompts/kernel/mcp-environments.md`、`prompts/kernel/mcp-server.md` | 纯搬家 | `{{mcp.lines}}`；单服务行另含 `{{mcp.name}}` `{{mcp.type}}` `{{mcp.status}}` `{{mcp.tools}}`。`:61-64` 的 `已连接` / `连接失败: …` / `未连接` 作为 `{{mcp.status}}` 的值留在 TS，字不改 |
| 22 | `threads.ts:262-264` | `prompts/kernel/conversation.md` | 纯搬家 | 无 |

`threads.ts:43` 的平台名继续走现有 `platformLabel()`（macOS / Linux / Windows），只是把结果填进 `{{host.platform}}`。

### 1.2 工具描述（快照的 tools 一半看得到）

只搬 `bot-comm.ts` 里 11 个 `description`，目标 `prompts/tools/<tool>.md`，全部无变量，全部纯搬家。行号是该字段起始行，多行字符串收到字面量结束：

| 工具 | 源 |
|---|---|
| `assign_task` | `bot-comm.ts:24` |
| `message_task` | `bot-comm.ts:57` |
| `cancel_task` | `bot-comm.ts:78` |
| `spawn_subagent` | `bot-comm.ts:95` |
| `cancel_subagent` | `bot-comm.ts:119` |
| `list_tasks` | `bot-comm.ts:136` |
| `get_task` | `bot-comm.ts:161` |
| `send_message` | `bot-comm.ts:184` |
| `send_file` | `bot-comm.ts:201` |
| `report_to_user` | `bot-comm.ts:230` |
| `list_bots` | `bot-comm.ts:247` |

`spawn_subagent` 和 `send_file` 是多段拼接，中间有 `\n\n`，也有用空格接在同一段里的句子。**按 JS 字符串的值机械写入文件，禁止按 markdown 重新折行。** 其它插件（memory / skills / platform / schedule / todo / web / coding / remote）的 description 和全部参数 description 不搬，留给 T-f 改语言时一次动。

### 1.3 按事件写进对话的文字（快照看不到）

T-a 的快照只含 system 和 tools，第一条 user 只用来认出场景（`scripts/prompt-snapshot.ts`）。下面这些搬家后快照仍是空 diff，**不能拿快照当验收**。

| # | 源 | 目标 | 处置 | 变量 |
|---|---|---|---|---|
| 23 | `platform.ts:962` 的前缀 | `prompts/events/user-prefix.md` | 纯搬家 | 无。`startsWith` 和 `live-view.ts:33` 的正则继续对同一串；前缀逐字不变，正则本单不改 |
| 24 | `subagent.ts:84-85` | `prompts/events/subagent-spec.md` | 纯搬家 | `{{run.id}}` `{{run.title}}` `{{run.spec}}` |
| 25 | `assignment.ts:162-163` | `prompts/events/task-spec.md` | 纯搬家 | `{{task.fromBotId}}` `{{task.id}}` `{{task.spec}}` |
| 26 | `subagent.ts:162-172`（标题 :164-167，空正文 :168，页脚 :172） | `prompts/events/subagent-header-{completed,timeout,failed}.md`、`subagent-empty.md`、`subagent-footer.md` | 纯搬家 | 标题含 `{{run.id}}` `{{run.title}}`；空正文和页脚无变量。拼接仍是 `` `${header}\n\n${body}\n\n${footer}` `` |
| 27 | `assignment.ts:291-302`（标题 :293-296，空正文 :297，页脚 :302） | 同上，前缀改 `task-header-*` / `task-empty` / `task-footer` | 纯搬家 | `{{task.id}}` `{{task.title}}`。页脚是「汇报」，不要改成「汇总」 |
| 28 | `work.ts:274` | `prompts/events/append.md` | 纯搬家 | `{{task.id}}` `{{text}}` |
| 29 | `work.ts:681` | `prompts/events/spawn-result.md` | 纯搬家 | `{{run.id}}` `{{run.title}}`。句中的「现在收尾…」保留 |
| 30 | `work.ts:248` | `prompts/events/assign-result.md` | 纯搬家 | `{{task.id}}` `{{target.id}}` `{{task.title}}` |
| 31 | `scheduler.ts:1068-1069` 与 `:1080-1096` | `prompts/events/routine.md`，加 `routine-trigger-manual.md`、`routine-trigger-scheduled.md` | 纯搬家 | `{{routine.title}}` `{{routine.trigger}}` `{{routine.now}}` `{{routine.timezone}}` `{{routine.prompt}}`；计划触发另含 `{{routine.schedule}}` |
| 32 | `distill.ts:282-305` `DISTILL_SYSTEM_PROMPT` | `prompts/memory/distill-system.md` | 纯搬家 | 无 |
| 33 | `distill.ts:342` 起的 user 提示 | 不搬。每轮数据，固定句嵌在拼接里 | 不搬 | — |
| 34 | pi-durable 的压缩摘要 | 不搬。`domain/compaction.ts` 只调参数 | 不搬 | — |
| 35 | `work.ts` 里其余 `message:`（取消、失败、还没建好） | 不搬。08 §1.2 只点了派单成功和开分身成功这两句 | 不搬 | — |
| 36 | `scheduler.ts:123` `SILENT_MARKER` | 不搬。解析协议留在常量里；提示词里的 `[SILENT]` 只是逐字拷贝，解析器不要改去读 md | 不搬 | — |

§1.1 的不搬是 1、2、5、7、17，加上 §1.3 的 33–36，共 9 条。纯搬家是 §1.1 的 3、4、6、8–16、18–22（17 条）、§1.2 的 11 个工具描述、§1.3 的 23–32（10 条），共 38 条。#20、#21、#26、#27、#31 各拆了多个文件。

### 1.4 看起来该改、本单禁止

改了就是改措辞，快照或行为会动，留给点名的那个 PR：

- MCP 框里的字面量 `~/.pi-bot/mcp.json`（threads.ts:71、:77）不要换成 `{{paths.data}}`。T-b 只改了刚性规则。快照不把这个字面量换成 `<DATA>`，一改就会出现 `<DATA>/mcp.json`。
- 两套静默（threads.ts:218 与 scheduler.ts:1092-1095）不合并。
- 回执「汇总」与「汇报」不统一。
- `report_to_user` / `spawn_subagent` 的英文描述不改成 C1-d / C1-e 的说法。
- `work.ts:681` 不删「现在收尾」。
- distill 不删「Hermes 学习循环」。
- `memory-guide` 的标签不再动（T-b 已只留外层）。

## 2. `renderPrompt(name, vars)`

放在 `src/prompts/render.ts`。`name` 形如 `kernel/identity`（小写、数字、连字符，至少一段 `/`），文件是 `<包根>/prompts/<name>.md`。包根从本模块的 `import.meta.url` 向上找，停在同时有 `package.json` 和 `prompts/` 的目录，最多 4 层。不用 `process.cwd()`，不用 `PI_BOT_DATA`。

约定：

1. 只做两件事：`{{a.b}}` 替换，和独占一行的 `{{#if a.b}}` … `{{/if}}`。没有 else、没有嵌套、没有 `{{#unless}}`、没有别的 `{{#…}}`。标记不独占一行就抛错。
2. 读 utf-8。只剥掉文件末尾的一个 `\n`，不 `trim`，不剥第二个换行。这样 git 的末尾换行不会多进模型。
3. 点路径按对象取值。缺路径（`undefined` / `null`）抛 `prompt <name>: missing {{a.b}}`，**包括 `{{#if}}` 的条件**，不要当成假。假值只有 `''` 和 `false`。`0` 为真，并渲染成 `0`。值只允许 string / number / boolean，对象抛错，由调用方先拼成字符串。
4. 单次从左到右替换，代入的文本不再扫描。
5. `{{#if}}` 那一行和 `{{/if}}` 那一行（含行尾换行）删掉；中间字节在真时原样留下，假时整段丢掉。本单的生产文件不使用它，单测用夹具把它锁住。
6. 文件里需要字面 `{{` 时，v1 不提供转义，该段不要进渲染器。当前这些字符串没有这个需求。
7. 启动时 `assertPrompts()` 按 `src/prompts/manifest.ts` 的名单把文件读进 Map，之后 `renderPrompt` 只读 Map。名单里缺文件、文件剥换行后为空：把缺的路径一次列全并抛错，进程非 0，**不要渲染成空段再继续**。名单以外的文件（现有 `prompts/budget.json`）允许存在。
8. 调用点挂在 `server.ts:279` 的 `if (!PI_BOT_NO_SERVE)` **之前**，这样 `import './server.ts'` 的测试也会自检。不要包一层 catch 打日志就继续。

`instructionsFor` 仍用 `lines.join('\n')`，不要在整段末尾再加换行。可选段的做法是不调用 `renderPrompt`，不是放一个空文件。

## 3. 打包与自检

本基线 `package.json` 没有 `files`。`npm pack --dry-run`（379 个文件）**已经包含** `prompts/budget.json`，顶层还有 `bin`、`src`、`scripts`、`templates`、`web`、`docs`、`test`、`.github`、`.githooks`、`scratch` 等。生产升级不读 `files`：`src/cli/update.ts` 是 `git merge --ff-only`。

实现时加上 `files` 白名单，且必须包含 `prompts`。白名单 = 上述 dry-run 的顶层去掉 `scratch/`。**禁止写成只剩 `["prompts"]`**，那会把 `src/` 和 `bin/` 挤出安装包。实现 PR 用 `npm pack --dry-run --json` 断言：顶层集合与「现状减去 scratch」一致，且 manifest 里每个 `prompts/<name>.md` 都在包里。

启动自检就是 §2.7，不另做一套。验收用解包，不 listen、不占端口、不碰 `~/.pi-bot`：

1. `npm pack`，解到临时目录。
2. 在解包目录里执行 `assertPrompts()`（`node --import tsx` 调一次即可），退出码 0。
3. 删掉包里的一个 md 再执行，退出码非 0，stderr 里有这个相对路径。
4. 仓库里的 `npm test` 会 import server，自检挂在 listen 之前，缺文件时整组测试起不来。

`render.ts` 不 import `config.ts`。T-b 已经踩过：那个模块在 import 时解析 `PATHS`，`PI_BOT_TEST=1` 且没有数据目录会直接抛。

## 4. 快照与预算

纯搬家的定义是：归一化之后的 system + tools 与 `test/__snapshots__/prompts/*.txt` 逐字一致。预算键仍是五场景的字符上限，数字不变。

会破坏这个定义、因而本单不允许的 diff：

| 误改 | 快照会变成 |
|---|---|
| 忘了传 `{{paths.data}}`，或把 mustache 原样发出去 | `<DATA>` 变成空或 `{{paths.data}}` |
| 刚性规则或 cwd 多写一个字面路径 | 占位符对不上，或脚本报「还有 `<DATA>` 的原文」 |
| MCP 的 `~/.pi-bot` 改成真实数据目录 | 删掉字面量 `~/.pi-bot/mcp.json`，出现 `<DATA>/mcp.json` |
| 没剥末尾 `\n`，或 `{{#if}}` 吃掉一行 | 该段字符数 ±1，段尾或段中多/少一空行 |
| 工具描述被重新折行 | tools JSON 里 `\n` 的位置变了；`spawn_subagent` / `send_file` 最容易 |

事件文本（§1.3）要另写断言：`renderPrompt(name, 夹具)` 等于从旧字符串抄进测试的期望值，期望值本 PR 内不许改。已有的子串测试保持绿：`test/memory-distill.test.ts`（「工作记忆提炼器」）、`test/dialog-batch3-cron.test.ts` 与 `test/scheduler.test.ts`（「【定时任务触发】」）。**diff 非空时禁止 `--update` 把搬家修绿。**

## 5. 落地顺序与回滚

一个实现 PR，按下面的提交切。每个提交同时带上 md、调用点、manifest 里的新名字。不要先合一个「只自检、还没有文件」的提交，也不要先搬带变量的。

| 提交 | 内容 | 怎么确认 diff 为空 |
|---|---|---|
| 1 | `render.ts`、空的 manifest、`server.ts` 挂钩、`files` 白名单、夹具单测。不替换现有字符串 | `npm run prompt:snapshot` 退出 0；`git diff -- prompts/budget.json` 为空；dry-run 顶层符合 §3 |
| 2 | 无变量且在快照里的：#4、#6、#9、#14、#15、#16、#19、#22 | 同上。这一提交证明装载和剥换行没有改 system |
| 3 | 有变量且在快照里的：#3、#8、#10、#11、#12、#13、#18、#20、#21 | 同上。重点看 `<DATA>` 和 `当前平台：Linux` 没有变成 mustache |
| 4 | #1.2 的 11 个工具描述 | 同上。看 tools JSON |
| 5–10 | §1.3 按源文件各一提交：`platform.ts`、`subagent.ts`、`assignment.ts`、`work.ts`、`scheduler.ts`、`distill.ts` | 快照仍然为空（这些文字本来就不在快照里），再加上 §4 的等式测试和已有子串测试 |

提交 1 的 manifest 允许为空：自检「名单上的文件都在」，名单空就通过。从提交 2 起名单与文件一起长。

回滚就是 revert 对应提交。revert 之后渲染结果回到 TS 字面量，与搬家前相同，下一次 prepare 的 patch 为空，不会为了这次回滚改写已有 system entry（08 §1.1 的 `planSystemEntries`）。若只删 md、不 revert 调用点，自检会让进程起不来——这是故意的，按提交整体 revert，不要留半截。`files` 白名单 revert 后回到「没有 `files` 字段」的今天。生产走 git 快进，不靠 npm 包；白名单写错不会单独把线上弄挂，但解包验收会失败，提交 1 就不该合。

## 6. 不做

- 不改任何进模型的文字，含标点、空格、标签层数。
- 不写 T-e（去重、回执措辞统一、工具返回值里的行为指令）、T-f（中文描述、参数描述、`report_to_user` / `spawn_subagent` 改口径）、T-g、T-k。
- 不建 `prompts/CHANGELOG.md`，不改 `prompts/budget.json`，不改 `test/__snapshots__/prompts/`。
- 不把能力分类表、技能列表、记忆快照、SOUL、AGENTS.md 正文搬进 `prompts/`。

没有新的决策编号。C8-1 仍以 08 §7 为准；本单按该条的建议项（`prompts/*.md` + 极简模板）写。若 C8-1 被否，本单作废，实现不要开工。

## 7. 待拍板

无。
