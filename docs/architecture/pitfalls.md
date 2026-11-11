# 已知坑

从 AGENTS 的「已知坑」原表迁出，并补上原来只在技术约定叙述里的「为什么」。规则条款在仓库根 `AGENTS.md` 的红线；这里记现象和处理。AGENTS 的坑表一节只留一张短索引。

新增坑：会让用户失联或数据不可逆的，写进 AGENTS 红线；其余写在这里，并在 AGENTS 索引加一行（如果忽略就会返工）。

## 原 §7 全表

| 坑 | 现象 | 处理 |
|---|---|---|
| 在开发机上把实例指到生产 | 改动/脏数据直抵用户，或 `npm run dev`（tsx watch）反复重载打断对话 | 开发实例必须显式指定与生产不同的 `PI_BOT_PORT` 和独立 `PI_BOT_DATA`（分配见 `AGENTS.local.md`），前端 dev 必须 `VITE_API_TARGET` 指到自己的端口 |
| 移动端 `/tmp` 图片审批 | 12 次 expired 死循环 | 不读工作区外文件。临时文件放仓库 `scratch/`，或只输出数字不回读图片。见 AGENTS 红线第 2 条 |
| 撞 `turn_limit` | 任务「未产出结果」但代码已改完 | 用 continue 续跑，别重派 |
| 前端 typecheck 盲区 | 根 `typecheck` 不覆盖 `web/` | 改前端跑 `npm run check:web`（本地 pre-push 也会跑） |
| **前端测试硬编码 `../web/src/...`** | `web/src` 目录一重排（W-f）就整批 ENOENT；`fs.readFileSync(path.join(cwd,'web/src',…))` 还依赖 cwd | 前端模块的 import / 源码读取 / 渲染一律走 `test/helpers/web.ts`：`importWeb()`、`readWebSource()`、`renderUi()`（`react-dom/server`，零新依赖、不需要 jsdom）。新测试不要再写 `../web/src`；样例见 `test/web-render.test.ts`（W-c0） |
| **从模型正文里解析出结构**（W-w） | 同一手规则写过两三份：服务端写入时加 `[来自系统真实用户本人]：` 前缀、服务端展示时剥（`cleanUserMessageText`）、前端又剥一遍（`cleanDisplayMessage`）；老任务报告拿 `^\[任务 #…\]` 扫正文、`ChatArea` 更狠，正文里随便一个 `#` 就当任务号；派单折叠读**工具名**字面量（`delegate_task` 早不存在，工具一改名就静默失效）。后果：用户在正文里写一句像指令的话，会被当成另一条工单的链接 / 被当成派单卡 | 判定只看结构化字段：`entry.taskId`（有就不许再扫正文）、服务端算好的 `entry.isDispatch`（工具名对照**只在** `src/runtime/live-view.ts` 一处）、已有的 `notice` / `direction` / `failed`。用户消息的前缀 / 附件引导语 / 旧「图片：」行只在 `cleanUserMessageText` 剔一次（前端不再剔；旧记录的末尾行裁切已搬进服务端）。老报告的 `[任务 #` 只服务**没有 `taskId`** 的旧数据（`web/src/lib/legacyTaskRef.ts`）。`<think>`、markdown、代码高亮、卡片的「首行即标题」是**显示**约定，不算解析。见 `docs/refactor/07-spec-web-batch2.md` §3 |
| **`React.lazy` 的具名导出写错没人报错**（W-b） | `lazy(() => import('./X').then((m) => ({ default: m.Y })))` 里 `Y` 写错时 `tsc` 和 `vite build` 都不报，只有用户**第一次点开那个弹窗**时才白屏（chunk 已经下完，控制台一句 `Cannot read properties of undefined`） | 拆包必须配接线测试：`test/web-lazy-modals.test.ts` 从源码抓每条 `lazy()` 接线、用 `importWeb()` 断言那个具名导出真的存在；同时检查挂载点被 `open` 条件包住（`{open ? <Suspense fallback={<ModalSkeleton/>}>…}`），否则一进页面就把所有 chunk 拉下来 |
| **懒加载弹窗只测接线，测不到本体**（G-20） | 接线（`React.lazy` 的具名导出）写对之后，剩下的失败面全在**弹窗本体**：缺一个必需 prop、hook 顺序、依赖只有 `App` 才提供的 Provider、内部抛错 —— 这些都被 `React.lazy` 掩盖，用户点开就是白屏。而 `renderToStaticMarkup` 下 Radix 的 `Dialog.Portal` **恒渲染 null**（`@radix-ui/react-portal` 的 `container = containerProp || mounted && globalThis?.document?.body`，`mounted` 靠 `useLayoutEffect` 置位，服务端不跑 effect），实测 9 个重弹窗全是 `len=0`；`renderToStaticMarkup` 本身也不支持 portal（抛 `Portals are not currently supported`） | 测本体前先 `installSsrDialogPortal()`（`test/helpers/web.ts` + `test/helpers/ssr-dialog-portal.mjs`：`module.registerHooks` 把 `@radix-ui/react-dialog` 指到「真 Radix + 直通 Portal」，进程内生效，`node:test` 每文件一个子进程所以不串台），再断言 `role="dialog"` + 关键地标；另配一条负控（删掉必需 prop 必须抛错）。样例见 `test/web-lazy-modals.test.ts`。**不要**把这条降级成 `typeof === 'function'`，也**不要**为此引入 jsdom / RTL |
| **猜底座 API** | 写了 `harness.submissionByRequest`（不存在）→ 编译失败 → live 崩溃、用户失联 | 涉及 pi-durable 的 API，**先读 `node_modules/@earendil-works/pi-durable/dist/**/*.d.ts` 确认签名**，再写代码 |
| **给技能目录加写入口**（K-d） | 技能目录是用户磁盘上的真相，写坏了没有第二次机会：① 只校验到「名字合法」就开写 → 中途失败留下半截目录（helper 有、`SKILL.md` 没），对发现不可见却占着名字；② 覆盖时把旧目录清空 → 用户自己放的脚本被删；③ 把写路径接到共享根 `~/.agents/skills` → 改到了别的 Bot / 用户手写的技能；④ 顺手往 `bot.yaml` 写个 `disabledSkills` → 变成第二份事实来源，改名/改模型就被 `BOT_FIELDS` 抹掉；⑤ 为了「立刻生效」把 helper 的 mtime 加进 `rootSignature` → 改一个脚本击穿所有 Bot 的前缀缓存 | 写路径只在 `src/domain/skill-save.ts` 一处：**校验全过才落盘**，helper 先写、`SKILL.md` **最后**写（半截技能对发现不可见），失败只删本次新建的文件；覆盖只写点名的文件、**不删**旧文件；只写 `bots/<id>/skills/<name>`，共享根与 `hidden` 一律不碰；启用状态只活在 `SKILL.md` 的 frontmatter（`hidden` / `disable-model-invocation` 都算，只有真正的 `true` 算开），索引键保持「根目录 + 一级目录 `SKILL.md` 的 `mtimeMs:size`」。审计只写 `bot.db` 的 `skill_events`（≤200 字、不含正文）。回滚 = revert，**不要删技能目录**。见 D159 |
| 在生产目录里跑构建或起服务 | `build:web` 的 `emptyOutDir` 清空 `public/` → 用户刷新白屏；脏工作区堵死 ff-only 发布 | 验证构建用 `npm run check:web`（产物在它自己 `mkdtemp` 出来的唯一临时目录，不写 `public/`）。不要用 `npm run build:web` 当检查。生产目录只读，服务只由 `AGENTS.local.md` 写明的进程托管拉起 |
| **并发跑 `check:web` 互删产物**（W-b 修） | 以前 outDir 固定为 `/tmp/pi-bot-web-check`，同机两个 worktree / Bot 同时跑时，后启动的 `rm -rf` 会让前一个构建 ENOENT，或者把 QA 正在验收的产物清空（响应半截） | `check:web` 现在走 `web/scripts/check-web.mjs`：`mkdtemp` 拿唯一目录，成功即删、失败保留（`--keep` 强制保留）。**不要**再把 outDir 写回固定路径 |
| 构建产物残留 | `public/assets` 堆积旧 hash | `emptyOutDir: true` 已处理。约定见 [`backend-structure.md`](backend-structure.md) |
| **长命令被默认超时杀掉**（D136） | `bash` / `remote_bash` 未传 `timeout` 时用 `tools.bashTimeoutSec`（默认 600s）→ 长编译 / `npm ci` / 数据处理会批量报「超时 600s，已终止进程组」 | 长任务在调用里显式传 `timeout`（秒）；某个 Bot 长期需要更长的值就在它自己的设置里覆盖，别改全局 |
| **`probe` 报 409 `host_key_unknown`**（R-b / D139） | 新加机器点「测试连接」不再自动信任，「在线」圆点保持灰色 | 这是有意的人为卡点：设置 → 远程机器 → 卡片里的指纹确认块，到服务器上 `ssh-keygen -lf <hostkey>.pub` 核对一致后点「我已核对，信任该主机」。**不要**改成自动信任。`host_key_changed` 说明远端密钥真的变了，先 `forget` 再重新核对。规则见 AGENTS 红线第 4 条，机制见 [`backend-structure.md`](backend-structure.md) |
| **老会话缺 `app.thread` 文档** | 早于 `conversationCreated` 钩子的会话没有该 doc → `liveFrom()` 取不到 `botId` → `contextWindow` 为 `undefined` → 前端上下文圆环整块不渲染 | 已有两层防护：`ThreadService.botIdOf()` 同步兜底（缓存由 `threads()` 填）+ 启动时 `backfillThreadDocs()` 幂等补写。**以后再加会话级文档，必须同时给同步兜底与启动补写**，否则老会话会静默缺字段 |
| **team 概念已移除** | 代码里没有 `TeamConfig` / `bot.team` / `teamId`；老数据在启动时一次性清理（`groups.yaml` 的 `teams` 段、`bot.yaml` 的 `team` 键、`plugins.json` 的 `team-comm` 键 → 备份后删除/改名；`tasks`/`approvals` 的 `team_id` 列 DROP；`app.thread` 老文档的 `teamId` 忽略不读） | 新代码**不得再引入 team**；别为老字段写 fallback（见下方「不留兼容层」、D22–D24） |
| **Radix `asChild` 里包了普通 FC** | 菜单点不开、键盘不可用、`aria-expanded` / `ref` 全丢（`Hint` 不会透传） | 子元素必须是真实 DOM 或 `forwardRef` 组件；`Hint` 只能放**外层**（见 D35） |
| **出站搜索不带浏览器 UA** | DDG 直接回 202 空页，搜索看起来「没结果」 | 一律带浏览器 UA；`202` 优先按拦截处理，别当成「没有结果」 |
| **消息没有 `data.at` 时用读取时刻补 `ts`** | 时间线乱序、翻页抖动、同一会话两次读取顺序不同 | 缺 `at` → `ts = 0`；排序与游标一律用 `seq`，**不许**用 `Date.now()` 回填 |
| **`npm install` 刷脏 lockfile** | npm 11 把两个 `package-lock.json` 顶层的 `"version"` 从 `1.0.0` 刷成 `package.json` 的版本号 → 工作区变脏 → 生产目录 `pi-bot update` 的 `merge --ff-only` 直接失败 | 装依赖一律 `npm ci`（实测不改 lock）；只有增删依赖才用 `npm install <pkg>` 并提交 lock；bump 版本时顺手对齐两个 lock 的 `"version"` |
| **共用工作区里跑依赖安装** | `npm ci` 会删/重建整个 `node_modules`，同一台机上正在跑的 `npm test` 立刻 `Cannot find module` 批量全红（实际踩过：开发机上 444 tests 跑到一半被打断） | 装依赖前先确认没人在这台机的工作区跑测试；能开 worktree 就在自己 worktree 里装。被干扰的中断不计 FAIL，但必须避开窗口重跑确认 |
| **在生产目录里开发** | 生产目录出现未提交改动 → `pi-bot update` 的 ff-only merge 失败、发布通道被堵 | 开发只在 `AGENTS.local.md` 标明的开发工作区做；生产目录只读，`git status` 必须干净 |
| **一个工单多个 worker（已废除，D112）** | 旧模型里并行两次 `continue_in_background` 会丢回执，启动方一直「进行中」 | 已被 2026-11-10 D131 废除。不要恢复 `claimWorkerRound`、`awaiting`、`worker-done`、`finish_task`。一个工单只有 `taskConversationId`；私有并行用 `spawn_subagent`。见 [`collab.md`](collab.md) |
| **把 uploads 的文件名当成可信输入** | `/api/bots/:id/uploads/:name` **无鉴权**：把用户/模型提供的原文件名当 storedName，等于「知道 botId 就能猜 URL 下载工作区里的文件」 | 写向 uploads 的文件名一律随机（`src/outbound-files.ts` 的 `randomStoredName`）；非图片响应 `Content-Disposition: attachment` + `nosniff` |
| **出站走 `storeAttachments`** | 图片被 base64 塞进模型上下文，一轮下来上下文爆掉，且 `uniqueName` 沿用原名 | 出站只用 `send_file`（`app.bot-file` 的只显示 write）；`modelContent` 仅用于入站 |
| **删附件时直接改写 entry 的 `data.attachments`** | durable 的 `EntryRecord` 不可变、`submit()` 只追加，没有编辑 API；硬改 sqlite 会破坏重放，「历史可审计」这条底线没了 | 删除 = 追加 `app.bot-file-removed` tombstone；渲染侧过滤（D115）。GC 同理：只 unlink 文件，不改历史（D116） |
| **把「全部停止」做成整树 `abort({background:true})`**（C1-c / D147） | 整树 abort 会连带停掉以 `background: true` 挂在同一条 DM 上的**定时运行**（C1-1 明确不停），而且它只停 harness 任务，**看板行与分身行仍停在「进行中」**——用户点了「全部停止」，界面上还是一片在跑 | 全部停止必须**显式逐项**走 `cancelTask` / `cancelSubagent`（`Platform.stopAllWork`，列举在 `WorkService.listInitiated`，两遍共用同一个 `seen`），最后再扫一遍补上停止过程中新派出的工作。`abortThread` 继续不带 `background`（只停这一轮）。不要在路由里写列举 SQL，也不要把 `stop_all_work` 写成第二份实现 |
| **「全部停止」的「不停定时运行」用 stub 验**（G-26） | `test/stop-all.test.ts` 里那条用例是手写 `scheduled_runs` 行 + stub `harness.abortTask`，**没有任何真 background task 在跑** —— 所以即使 `stopAllWork` 真的把定时运行 abort 掉，它也照样绿，而「不停定时运行」正是 C1-c 的核心约束（D147） | 真门在 `test/stop-all-scheduled.test.ts`：脚本化 SSE provider 把定时运行的**第一个模型请求挂住**（`POST /api/schedules` → `POST /api/schedules/:id/run` → 轮询 `listScheduledTaskRuns()[0].workerConversationId`），同一个 Bot 再派一张工单、开一个分身也各挂一条，然后 `stopAllWork`。断言 run 仍 `running` + worker 会话仍有 live run + provider 侧连接**没被掐**；工单/分身那两条必须**被掐**（负控，证明检测器不是瞎的）。别用 `provider: 'nope'`：run 会立刻失败归档，造不出「在跑」 |
| **改工具描述 / 加工具后忘了重跑提示词快照**（T-a） | `test/prompt-snapshot.test.ts` 变红：tools 列表与 system 里的「扩展工具」行都和入库快照不一致 | 改完跑 `npm run prompt:snapshot -- --update`，把 `test/__snapshots__/prompts/*.txt` 的 diff 提进 PR；超预算先在 PR 里说明理由再改 `prompts/budget.json` |
| **删引用就顺手 unlink** | 同一个 storedName 可能被多条 entry（转发）或排队中的 InboxDoc 条目引用，删了另一条消息的图就坏了 | 删前扫一遍会话 + inbox 数引用（`scanAttachmentReferences`），只有 0 引用才 unlink；命中扫描上限按「有人引用」处理 |
| **把 uploads 的大小当成无上限** | `send_file` + 入站上传只增不删：30 天记录 + 几张截图就能吃掉几 GB，用户不知道该清哪里 | 保留期 / 配额在全局设置（`uploads.retentionDays` / `uploads.quotaMb`，`group: 'data'`）；`UploadsGc` 每日跑一次；新增写 uploads 的路径不需要自己清理，但**不要**假设文件会永久存在（渲染必须过存在性检查） |
| **撞轮次上限报成「运行未产出结果」（2026-11 事故）** | 工单跑到 `runtime.maxTurns` 时界面只说「运行未产出结果」，开发丢了收尾工作：底座明明给了 `settled.reason === 'turn_limit'` + `detail: "N turns"`，`run` 读完又丢掉 | 判定只看 `settled.reason`，**不要数 `pi.generation` 条数**（条数不是 `pi.live.run.turns`，一轮工具才 +1；相等会把别的停法误标成可继续）。原因写 `tasks.failure_reason='turn_limit'`（状态仍是 `failed`，不加新状态），文案在 `src/runtime/turn-limit.ts`，续跑走 `WorkService.continueTask` → `type:'continue'`（新 run 的 `turns` 从 0 起）+ `app.assignment_resume`。`message_task` 只在这一列上放行。见 D146 |
| **把「运行未产出结果」当所有失败的兑底** | 同一句兑底吞掉了供应商真因：配额用尽 / 限流 / 配置错的 `errorMessage` 明明就在会话最后一条 `pi.assistant` 里（`stopReason: 'error'`），看板上却只有「运行未产出结果」 | `model_error` 的 `settled.detail` **就是**错误原文（`generation.js:334`），其它 reason 再退到会话里最后一条 `errorMessage`；写 `failure_reason='provider_error'` + `error='模型服务出错：<原文，截 300 字>'`。**只有 `turn_limit` 显示「继续」**；「重试」（重新派同一 spec）还没做，别在卡片上放一个半成品按钮。见 D146 决定 10/11 |
| **给 `type:'continue'` 补一条用户消息** | 轮次上限这一支用 `type:'input'` 或先 `message_task` 补一句，模型会把上下文当新任务重新读文件，白烧一轮；C1-e 的 `continueId` 也不适用（那是分身续用） | 工具已经跑完、上下文停在工具结果上，只能用 `{ type: 'continue', requestId: 'task-continue:<id>:<round>' }`；**不要**把它加进 `isHandoffRequest()`（否则打断会把它当派发撤回） |
| **回答决定卡后卡片不刷新**（G-27） | 点选项后按钮变灰一瞬又恢复、卡始终停在「需要你决定」，刷新页面才是「✓ 你选择…」：回答只改 `work_decisions` 一行、平台**不为此写 entry**（D148「派生不入库」），而 SSE 的 `entries` 事件只推**新增** entry —— 只有 `snapshot`（刷新 / 切会话）才带 `answeredWith` | 三种结局都由前端用 `POST` 的返回体落到卡片上（`web/src/lib/decisionAnswer.ts`，零 DOM、可测）：200 → 本地补丁成「✓ 你选择了…」；409 → 用返回体里**已有**的答案落到已回答 + 一行「已经回答过（你选了…）」；网络失败 → 按钮恢复可点 + 「没送出：…」。**不要**为了跨端同步往时间线插 entry —— 另开窗口看到别人的回答要重进会话（只有快照带投影字段），1 版接受；也不要把 409 丢进空 `catch` |
| **手工回滚/降级没有在途闸门**（G-29 / G-30） | 升级路径（`runUpgrade()` → `checkInFlightWork()`）早就拦在途工作，回滚却是手工 `git` 回退 + 重启：旧版本启动对账看不懂新版本写下的 `drain`/`sleeping`，把在途分身判 `failed` + `outcome={"status":"orphaned","reason":"task_too_old"}`，任务 → `terminal`，而**父会话 notices 一条都不多**——用户只看到一个永久失败的分身，不知道结果丢了。C1-e 真进程演练实测 | 回滚前跑 `npm run upgrade:rollback-check`（`src/cli/rollback-check.ts`，入口 `scripts/rollback-check.ts`）：**判据只有 `checkInFlightWork()` 一份**，别另列状态；`sleeping`/`waiting` 都算在途。退出码 `0/1/2` = 可以 / 有在途（列 id+kind+status+怎么清）/ **无法确认**（缺 `runtime.db` 或读失败）。第 2 种在升级方向会放行（D138 备份兜底），回滚没有兜底 → 拒绝。顺序：先停服务 → 再查 → 再回退；查完再停会把两次之间新派的活漏掉 |
| **看板 `running` 而运行时没人推进的行静默占名额**（G-31） | 回滚恰落在 v2 的 drain 睡眠窗口（每 2s 一轮）：旧版本既不唤醒也不报错——看板行永久 `running`、harness 任务永久 `sleeping`、**零日志**，白占 `runtime.concurrency`；C1-e 演练里启动对账 `0` 条、100 秒后仍一样 | 不再静默：`src/runtime/stale-work.ts` 每 60s 扫一次「看板说在跑、harness 已经推不动」的行（判据 = 任务不存在 / `blocked` / `sleeping` 的 `until` 已过点 60s / 没有运行时 id；`running`/`pending`/`waiting`/未到期 `sleeping` 一律不报——看板行一轮只写两次，光看年龄会把健康的长任务误伤）。报警位置：`/health.staleWork`（`status` → `degraded`，普通 `/health` 仍 200）、`GET /api/system/stale-work`、日志 `stale running row: kind=… id=… reason=…`。**`ok:false`（没查成）不能写成 `total:0`（没有）**；扫描失败 `/api` 回 500 |

## 不留兼容层（原 §9 全文）

开发阶段（用户明确）：**旧字段直接删、旧数据一次性迁移（迁移前备份），不要为「旧 bundle / 旧数据还能跑」写 fallback。** 提交前 grep 确认没有遗留的兼容分支（D24）。

边界：这约束的是**代码**——不为旧数据写兼容分支。它**不**要求主动删除用户数据。功能下线后残留的旧数据（例如 `settings.yaml` 里已废弃的 key）按需求方口径处理。`bot.primary` 的口径是「静默忽略、不迁移、不删除、不写回、不告警」，且不得因保存其他设置而被动抹掉。是否清理老数据由需求方决定，不由开发自行加清理逻辑。

## 工作方式里容易丢的两句

颗粒度和发布节奏的稍长版本在 [`collab.md`](collab.md) 末节，步骤在 [`../ops/dev-workflow.md`](../ops/dev-workflow.md)。这里只重复最容易被「顺便」违反的：

- 一个任务只做一个可验证的点。Tester 不 mock 整站、不起整站 E2E。
- `maxTurns` 默认 200，墙钟 180 分钟。撞 `turn_limit` 用 continue，不重派。
