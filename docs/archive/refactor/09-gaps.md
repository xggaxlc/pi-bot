# 09 · 方案没覆盖、但值得做的事

> 作者角色：总架构师。**只出方案，不改业务代码。** 代码基线 `origin/master @ b59d744`（v0.2.0）。
> 范围：00–08 没覆盖的问题。每项都对照代码核实过；**查过、没发现实际问题的方向不列**（见 §3）。
> 标注：【事实】读代码 / 实测；【推断】未运行验证；【待测】需实测（给测法）。实测都在临时数据目录、进程内 `app.request()` 完成，没有起监听端口，也没有连任何实例。
> 档位：**体验 / 稳定（含安全）/ 可维护**；优先级 P0（Phase 0 就做）> P1 > P2 > P3。
> 修订：第 2 轮 review——G-1 已由 PR #92 修复（D132），遗留风险拆成 G-1a/b/c；G-2、G-3 进 Phase 0；G-3、G-6 措辞修正；补“路径穿越已核实不存在”（见 [review-response-r2.md](review-response-r2.md)）。r3（2026-11-10）：并入 QA 验收发现的 G-15…G-19（对照 origin/master @ 61e3766 复核行号；建议相对 QA 草稿有取舍，见各条）。r4（2026-11-11）：并入 QA 验收 Phase 1 批次发现的 G-20…G-28（T-k / W-b / W-d / C1-c / C1-d 验收产出；行号对照 origin/master @ f7b1e04）。r5（2026-11-11）：G-23 / G-24 / G-25 标已修复（PR #157，`38d707e`）。r6（2026-11-11）：补 G-45（P3，停止文案不抽集中模块）。r7（2026-11-11）：G-54 标已修复（PR #197，`59d1e87`）；补 **G-57**（P2，观察期内改动旧行会让 `--cleanup` 前置在步骤 7 当天中止，绑步骤 7 之前）。r8（2026-11-11）：G-57 已修（PR #207 / D166，口径改成只验 `(id, kind)` 存在）；补 **G-58**（P3，新行闸不改，步骤 7 当天用 `--allow-newer-source` + 人工确认来路）。r8（2026-11-11）：G-57 标已修复（D166）——cleanup 口径只验「旧表每一行都在新账本（按 `(id, kind)`）」，`status` / `resume_round` / 定时槽位列退出对账；PM 推翻本卡原来「倾向口径①（迁移时快照）」。r9（2026-11-11）：G-59 标已修复（D170，PR #217）——「排队阶段取消」改走 `applyWorkStatus`，账本不再缺 `cancel`。r10（2026-11-11）：补 **G-60**（P1）——模型在 DM 里调 `stop_all_work` 会自锁（`await conversation.abort()` 等的是正在跑这个工具的那一轮），P-d 的「全部停掉」评测撞出来的。r11（2026-11-11）：G-60 标已修复（D177，PR #228）——自调用路径不再 abort 本会话（`fromOwnRun`），工具结果带 `control.terminate`，这一轮停在自己的边界上；按钮那条路没动。r12（2026-11-12）：G-4 / G-5 / G-6 复核关闭（D184，见 [g4-g6-review.md](../../specs/g4-g6-review.md)）。优先级表改标已复核关闭；各条下面的「证据」仍是当时的行号快照，不要再当现状。r13（2026-11-12）：G-1a 已修（D185）——Host 白名单闸门（默认含本机 hostname 与 FQDN，`PI_BOT_ALLOWED_HOSTS` 追加，其余 421，`/health` 豁免）；G-1b / G-1c 仍不做。r14（2026-11-13）：G-15 / G-16 / G-17 已在 Phase 4 修复——`inFlight.error` 写入升级报告并在 CLI 与关于页显示警告；`GET /api/tasks` 增加 `status` 白名单 400、读失败 500 隔离及前端错误态；SQL 下推 `status`/`botId` 并修正 `src/db.ts` D136→D137 注释。r15（2026-11-13）：G-19 / G-37 / G-38 已在 Phase 5 修复，G-18 已锁定为契约（维持现状）——`accept` 比对服务端实时扫描（不一致 409 `host_key_mismatch`）、`bots` 归档空间上限与 statfs 降级守卫、`daily-state.json` 移出 `daily/`（取代 `last.json`）、技能缓存键同 `mtime` 同 `size` 契约补测。

## 0. 按优先级排序

| # | 优先级 | 档位 | 一句话 | Phase |
|---|---|---|---|---|
| G-60 | ~~P1~~ **已修复**（D177，PR #228） | 稳定 | 模型在 DM 里调 `stop_all_work` 会自锁（`await conversation.abort()` 等的是正在跑这个工具的那一轮）：这一轮永远「进行中」，其它工作确实停了 | 0.7.0 |
| G-1 | ~~P0~~ **已修复** | 稳定（安全） | 本地 API 接受跨站的“简单请求”：任意网页能替你给 Bot 发消息、建 Bot、触发升级 → **PR #92 已修**（D132，`91ed0ad`：写请求 Origin 与 Host 一致 + 只收 `application/json`） | 0（已完成） |
| G-1a | ~~P2~~ **已修复**（D185，PR 待合） | 稳定（安全） | 遗留：DNS rebinding 能绕过写请求闸门，也能读 GET → Host 白名单闸门，默认含本机 hostname / FQDN / `<短名>.local` / localhost，IP 直连照旧，其余 421 | 2（已完成） |
| G-1b、G-1c | P3 | 稳定（安全） | 遗留：局域网内 GET 仍可读；无 `Origin` 的非浏览器调用不鉴权（用户当前接受） | 按需 |
| G-2 | **P0** | 稳定（安全） | 没挂工作目录的 Bot 会借用全局第一个工作目录：cwd、审批的文件根、`send_file` 的根都是别人的仓库 | 0 |
| G-3 | **P0** | 稳定 | 升级（网页和 CLI 都走 `runUpgrade()`）不装依赖、探活失败**不回滚**（确定）；lockfile 变化时升级**可能**坏（typecheck 失败，或运行时缺依赖） | 0 |
| G-4 | ~~P1~~ **已复核关闭**（D150 已落地，D184 维持不做） | 稳定（安全） | 外部内容（网页、文件、MCP 结果）原样进上下文，没有“这是数据不是指令”的隔离；默认策略下 shell 和网络不审批 | 1 |
| G-5 | ~~P1~~ **已复核关闭**（D152 已落地，D184 维持不做） | 稳定 | 没有定期备份；删除 Bot 是立即 `rm -rf`，没有回收站 | 1 |
| G-6 | ~~P1~~ **已复核关闭**（D153 已落地，D184 维持不做） | 稳定 | 缺 `unhandledRejection` 处理和有内容的 `/health`（现在只回 ok + uptime + 版本）；崩溃后能否自动重启取决于部署方的服务配置（仓库里没有 Linux 服务单元文件，未核实），作为部署文档建议项 | 1 |
| G-7 | P1 | 体验 | 成本看不见、管不住：只有工单和定时运行记 `cost`，DM 没有汇总，也没有预算和限额 | 2 |
| G-8 | P2 | 稳定 | 模型调用失败没有备用模型 | 2 |
| G-9 | P2 | 稳定（安全） | `web_fetch` 的内网防护只看主机名字面量：跟随重定向、域名解析到内网都能绕过 | 1 |
| G-10 | P2 | 可维护 | 没有 CHANGELOG / 升级说明；pi-durable 大版本升级没有固定流程 | 0（CHANGELOG）/ 2（流程） |
| G-11 | P3 | 可维护 | 日志是纯文本，没有会话 id / 任务 id 关联字段 | 2 |
| G-12 | P3 | 体验 | 没有数据导出；删除 Bot 后它在 `runtime.db` 里的会话是否残留【待测】 | 3 |
| G-13 | P3 | 可维护 | 没有浏览器端到端冒烟（后端有脚本化模型的对话测试，前端只有 3 个组件级测试） | 2 |
| G-14 | P3 | 体验 | 首次使用没配模型时直接发消息会怎样【待测】 | 1 |
| G-15 | ~~P2~~ **已修复**（Phase 4） | 稳定 | 在途检查读 `runtime.db` 失败时放行（D138 已决），但 `inFlight.error` 不进 CLI / 关于页警告 | 1 |
| G-16 | ~~P2~~ **已修复**（Phase 4） | 体验 | `GET /api/tasks` 非法 `status` 回 200 空数组；读失败 500 带 SQLite 原文，前端当成没有工单 | 1 |
| G-17 | ~~P2~~ **已修复**（Phase 4） | 可维护 | `GET /api/tasks` 先取最新 500 行再在 JS 里过滤，超过 500 条时按状态筛选会漏 | 1 |
| G-18 | P3，**已锁定为契约（维持现状）**（Phase 5） | 稳定 | 技能索引缓存键是 `mtimeMs:size`，同 mtime 同 size 的改写会漏；影响只到描述行 | 按需 |
| G-19 | ~~P2~~ **已修复**（Phase 5） | 稳定（安全） | `accept` 把客户端回传的 known_hosts 行直接写入，不跟服务端扫描比对 | 1 |
| G-20 | P2 | 可维护 | 懒加载弹窗只验「chunk 能加载 + 具名导出存在」，不渲染本体：弹窗内部崩（缺 prop / hook 顺序 / 缺 Provider）抓不到 | 1 |
| G-21 | P2 | 体验 | W-b 的体积预算已到 89% / 86% / 86%，首屏余量不足 12%，下一批前端加代码就会撞线 | 1 |
| G-22 | P3 | 可维护 | 体积数字三套并存（`budget.json` 的 `_measured`、PR 回执、实测各差 0.4–1.2 KiB），容易被误判成回归 | 1 |
| G-23 | ~~P3~~ **已修复** | 体验 | 「全部停止」弹窗曾把 Bot 名字渲染成内部 id，且未按「含交给 X 的 N 个」聚合 → **PR #157 已修**（显示名聚合，找不到写「另一个 Bot」） | 1（已完成） |
| G-24 | ~~P3~~ **已修复** | 体验 | 「全部停止」按钮计数曾把别人派来的工单算进去（不会误停）→ **PR #157 已修**（`stoppableCount` 不含 inbound） | 1（已完成） |
| G-25 | ~~P3~~ **已修复** | 体验 | 空闲时 `stop_all_work` 曾回「已停止这一轮回答」 → **PR #157 已修**（按动手前的 `turn`；空闲回「没有在跑的工作。」） | 1（已完成） |
| G-26 | P2 | 可维护 | `stop-all` 用例 stub 了 `harness.abortTask`，「定时运行不受影响」这条核心风险测不出来 | 1 |
| G-27 | P2 | 体验 | 决定卡回答后前端不刷新：按钮变灰一瞬又恢复，刷新页面才变「✓ 你选择了…」；409 被空 catch 吞掉 | 1 |
| G-28 | P3 | 可维护 | 「连点两次」的用例只测纯函数，真正的重入闸是组件里的 `answeringDecisionsRef`，删掉它测试仍全绿 | 1 |
| G-29 | P2 | 可维护 | 文档说「回滚后在途 v2 任务 blocked」，实测是启动对账判 `failed` + `orphaned`，**结果静默丢失、父会话无通知** | 1 |
| G-30 | P2 | 稳定 | 升级有 `checkInFlightWork()` 闸门，**回滚/降级没有对等闸门**：手工 git 回退 + 重启会静默毁掉在途任务 | 2 |
| G-31 | P2 | 稳定 | drain 的 `sleeping` 任务在旧版本下既不唤醒也不报错：行永久 `running`、任务永久 `sleeping`、零日志，白占并发名额 | 2 |
| G-32 | P3 | 体验 | 失败行文案「启动对账：分身在运行时侧已无法继续」分不清「回滚导致版本过低」，`task_too_old` 应单独一条 | 2 |
| G-33 | P3 | 体验 | v2 首启会重放 v1 那次在飞的模型请求（多一次请求与计费），升级说明未写 | 1 |
| G-34 | ~~**P1**~~ **已修复** | 稳定 | `/health` 的 DB 探针在主线程等满 `busy_timeout=5000`：写锁占住时实测 **5028ms**，同时冻住整个事件循环；超过升级探活 1500ms 预算，可能误触发自动回滚 → **PR #155 已修**（D156：独立连接 + 250ms 忙等 + 300ms 预算，实测 262.9ms） | 1 |
| G-35 | ~~P2~~ **已修复** | 稳定 | tar 失败留下**半成品归档**（实测 5,252,120 字节），失败循环一天最多 24 份，且保留清理只在成功路径跑 → **PR #155 已修**（D156：`.tar.tmp` + rename，5,242,880 字节残留 → 只剩 `last.json`） | 1 |
| G-36 | ~~P2~~ **已修复** | 稳定 | 每日备份的 `VACUUM INTO` 同步跑在主线程：156.6MB 库一次停顿 **748.7ms**，库更大线性放大 → **PR #155 已修**（D156：子进程，164MB 库 899.4ms → 13.6ms） | 1 |
| G-37 | ~~P2~~ **已修复**（Phase 5） | 稳定 | `bots` 归档没有空间上限：配额只管 `uploads/`，实测 `home/` 每份照进，7 份 = 35.2MB；无 statfs 检查 | 2 |
| G-38 | ~~P3~~ **已修复**（Phase 5） | 体验 | daily 目录不可写时 `last.json` 写不进去，面板继续显示上次的 `ok:true`，只有日志有错 | 2 |
| G-39 | P3 | 可维护 | 两条工单共用非 DM 会话 → 都置 NULL 并退 0，而 §2 字面要求回滚；生产副本无此形状，已文档化偏离（spec §7 #10） | 2 |
| G-40 | P2 | 可维护 | runbook §1.2 的 runtime.db 夹具让 C13 起不来（pi-durable 撞 `table tasks already exists`），改用 0 字节库 | 1（已修） |
| G-41 | ~~P3~~ **已修复** | 体验 | 新行闸提示「先 --apply 再 cleanup」只对**新增行**成立；只 UPDATE 过的行会空转，只有 `--allow-newer-source` 能过 → **已修复（本 PR #159）**：提示分两种 | 2 |
| G-42 | ~~P3~~ **已修复** | 体验 | 源行 status 掉出六值时日志写「中止（unexpected）」，数据问题被标成像脚本 bug → **已修复（本 PR #159）**：单独文案 + 行 id 与值（枚举现在是七值，见 G-47） | 2 |
| G-43 | ~~**P2**~~ **已修复** | 可维护 | spec §3 步骤 5 #9 要求把 66 写进报告，实现只做中止检查、**从不打印**；dry-run 连步骤 5 摘要都不打印——而切换日人工核对全靠这四组数 → **已修复（本 PR #159）**：`--dry-run` / `--verify-only` 都打四组数 + 差额名单 | 1 |
| G-44 | P3 | 可维护 | 成功轮的 `result.removed` 被 `pruneDailyDir` 结果整体覆盖：本轮开头清掉的陈旧 `.tar.tmp` 不进 `removed`；`pruneBackups` 删的旧 `.db` 也从不进（既有，实测删 12 报 3）。删除行为对，只是审计/日志少报 | 3 |
| G-45 | P3 | 可维护 | 停止相关文案分散在 `StopAllDialog.tsx` 与 `bot-comm.ts`，没有集中模块 | 3 |
| G-46 | ~~P2~~ **已修复** | 稳定 | `skipped` 与真实运行共用一个 50 条保留窗口（只看 `started_at` 不看 status）：实测 3 条 completed + 55 条 skipped → 0 completed / 50 skipped，长任务的真实结果被挤掉 → **PR #167 已修**（D157：真实池 / skipped 池各 50 条，skipped 按被跳过的槽位排；读侧半窗口） | 2 |
| G-47 | ~~**P1**~~ **已修复** | 稳定 | `work_items.status` 的 `CHECK` 只有六值，而 0.3.0（D151）起定时任务会写 `scheduled_task_runs.status='skipped'`：切换日 G-42 的越界预检会整次 exit 5、回填中止（当时生产 0 行 skipped，是潜在缺口）→ **本 PR 已修**：第七值 `skipped`（只由定时运行产生）+ 预检 / 文案 / 规格同步 | 1 |
| G-51 | P2 | 可维护 | `docs/release/rc-030.md` S15 的数字已过期（写 34 个 / 18159 字符、预算 21523…21775），发版提交实测 **35 个 / 19093**、预算 21984 / 22227 / 21811 / 22128 / 22223；而 S15 把「数字变了」写成**阻塞**，照字面核会得到假警报 → **已修**：改数字并注明来源提交与原因 | 2 |
| G-52 | P3 | 可维护 | `rc-030.md` S5 没写 `/health` 的数据库探针有 **5 秒缓存**：占锁后立刻请求会拿到占锁前那拍 `ok:true`，看起来像「修复没生效」→ **已修**：手测步骤补「等 5.5 秒再请求」 | 3 |
| G-53 | P2 | 可维护 | 演练 runbook §1.2 的**0 字节 `runtime.db`** 与 C1-f2 D 的启动闸门冲突：D 起闸门自己读 `runtime.db.tasks`，0 字节库报 `no such table: tasks` → `EXIT=3`，而 C13 期望 `/health` 200，**彩排会得到假 FAIL** → **已修**：C13 改用「schema 正确、`tasks` 零行」的库（空数据目录真起一次服务生成），0 字节只留给 C10。**2026-11-11 QA 实测该修法有效**（C13 `/health` 200 + `status=ok` + 日志「未做步骤 7」；0 字节与缺文件仍 `EXIT=3`，详见演练 runbook §1.2） | 2 |
| G-54 | ~~**P1**~~ **已修复** | 稳定 | **阻塞步骤 7**：`--cleanup` 前置的步骤 5 对账是「活源表 vs 活 `work_items`」**双向 EXCEPT + 逐状态计数**。切换后只有 `work_items` 会长 → 迁移后跑 40 分钟的副本就报 6 项中止级不符、退出码 6；观察期 7 天后生产必然同样，**步骤 7 永远跑不动**。只有「`--apply` 完立刻 `--cleanup`」的空跑能过 → **PR #197 已修**（`59d1e87`，1191 例）：源表 ⊆ `work_items` + 只比 `migrated` 子集（**按 id 认**，不按 `created_at <= migrated_at`）。观察期改旧行的残余边界另开 G-57 | 1 |
| G-55 | P3 | 可维护 | 退出码 `4` **至今没有任何端到端用例**（`grep -rn "exitCode, 4" test/ src/` 为空）；「父链成环」实测走 `5`（写层拒绝、整次回滚），而 runbook §1.4 把环列在 `4` → **已修文档**（环挪到 5、加一句别把「没见过 4」当「不会发生」），代码侧是否补 e2e 另定 | 3 |
| G-56 | P3 | 可维护 | `rehearse: work-items-indexes n=8` 已过期：切窗作业单 §2 第 5 步的期望摘要块写 `n=8`，而实测与单测都是 **10**（`src/runtime/work-items-rehearse.ts` 的注释自己就写「只数 DDL 建的 10 条」，`test/workitems-cli.test.ts` 也断言 `n=10`），切换日照 8 对会以为摘要不对 → **已修**：作业单改 10；本文件 G-43 那行是当时的历史记录，保留并标注「当时 8，现 10」 | 3 |
| G-57 | ~~**P2**~~ **已修复** | 稳定 | **阻塞步骤 7（观察期侧）**：cleanup 前置曾把「活源表 vs 活 `work_items`」按列比（含 `status` / `resume_round` / 定时槽位列），观察期 7 天里「对旧工单点继续」「旧定时任务写槽位」都会让源行偏离迁移时快照 → 步骤 7 当天 `--cleanup` 前置 exit 6，那时已没法改代码走后门 → **PR #207 已修**（D166）：cleanup 口径只验「旧表每一行都在 `work_items` 里（按 `(id, kind)`）」，`status` / 五列退出对账；`migration` 口径一字未改 | 2（步骤 7 之前） |
| G-58 | P3 | 稳定 | **步骤 7 当天的新行闸**：源表出现晚于 `updated_at` 水线的行（D155 决定 4 / G-41）时 `--cleanup` 前置 `cleanup-gate` exit 6。观察期里正常不会有旧代码写入，一旦出现，最可能的解释是**有人把服务回滚到了旧版本**——正是要停手核对的时刻 → **不改代码**（放宽等于把「异常信号」改成「正常情况」，步骤 7 就失去「真有人动过旧表吗」的检查）；处置：`--allow-newer-source` + 人工确认那些行的来路 | 步骤 7 当天 |

---

## 1. P0（G-1 已修复，G-2、G-3 进 Phase 0）

### G-1 本地 API 无鉴权 + 接受跨站请求 —— **已由 PR #92 修复（D132，合并提交 `91ed0ad`）**

**修复内容（已合入 master）。** `src/routes/write-guard.ts` 在所有路由之前挂载，只管写请求（POST / PUT / PATCH / DELETE）：`Origin` 的 `host:port` 必须与请求的 `Host` 一致（或命中 `PI_BOT_ALLOWED_ORIGINS` 白名单），否则 403；没有 `Origin` 的非浏览器调用放行；带请求体的写请求只收 `application/json`（带附件发消息额外收 `multipart/form-data`），否则 415。不认任何 IP / 网段 / localhost 特例，所以局域网 IP、Tailscale IP、主机名访问都照常可用。用户确认生产只在自己设备的局域网里用，**不改监听地址、不加令牌**（C9-3 已定）。详见 `docs/DECISIONS.md` D132。

**原始问题（留档）。** 所有 `/api/*` 都不鉴权，进程监听所有网卡；请求体不看 Content-Type 就按 JSON 解析，跨站网页用 `fetch(..., {mode:'no-cors', headers:{'content-type':'text/plain'}})` 这类不触发预检的“简单请求”就能改状态。实测（临时数据目录，进程内请求，修复前）：带 `Origin: https://evil.example`、`Content-Type: text/plain` 的 `POST /api/bots` 返回 200、Bot 建成；`POST /api/bots/:id/messages` 返回 200、消息进了队列。默认 `standard` 策略里 `shell: allow`（security.ts:51-62），所以链路是“访问一个恶意网页 → 给 Bot 发消息 → Bot 执行命令”【推断：没有让模型真跑命令】。

**关于 `GET /api/events` 能否被跨站读取（第 2 轮 review 的补充，本方核实后不采纳为 P0）。** review 说 SSE 能被跨站读到 transcript。核实：`src/` 里 grep 不到 `cors` / `Access-Control`，`server.ts` 没有挂 CORS 中间件，响应不带 `Access-Control-Allow-Origin`。浏览器里跨站页面用 `fetch` 或 `EventSource` 请求它，请求会发出，但**响应读不到**（同源策略；`EventSource` 跨域没有 CORS 头时直接 error）。所以普通跨站网页读不到对话内容。能绕过的是 DNS rebinding（攻击者域名解析到局域网地址后，页面与目标“同源”），记为下面的遗留风险 G-1a。

**遗留风险 → 后续项（都不在 #92 的范围内）。**

| # | 风险 | 优先级 | 建议 |
|---|---|---|---|
| G-1a | ~~**DNS rebinding**：攻击页的 `Origin` 与 `Host` 是同一个攻击者域名，写请求闸门挡不住；rebinding 后 GET（含 `/api/events`）也能读~~ **已修（D185）** | ~~P2~~ | ~~`Host` 白名单：只认 IP 字面量 + 配置里列出的主机名（MagicDNS 名字等），其余 `Host` 一律 421；不影响 IP 直连~~ 落成 `src/routes/host-guard.ts`：默认集合 = 本机 hostname / FQDN / `<短名>.local` / localhost（**不含**只 IP 的老口径），`PI_BOT_ALLOWED_HOSTS` 追加，IP 字面量放行，命中不了 421，`/health` / `/healthz` 豁免 |
| G-1b | **局域网内 GET 仍可读**：同一局域网（含 Tailscale 网内）的任何设备都能读所有 GET 接口 | P3 | 用户当前接受（局域网都是自己的设备）；要收紧时再做 G-1c 的令牌 |
| G-1c | **无 `Origin` 的非浏览器调用不鉴权**：局域网里的脚本 / curl 可以直接调写接口 | P3 | 可选访问令牌（首次启动生成、0600 存数据目录、网页登录一次后放 `SameSite=Strict` cookie）；默认关，由运维者打开 |

### G-2 没挂工作目录的 Bot 借用别人的工作目录

**已修复（T-b，D141，PR #108）。** `resolveCwd` 不再回退 `listWorkspaces()[0]`：没挂工作目录的 Bot 用它自己的 home（`<数据目录>/bots/<id>/home`），挂了但目录已不存在的工作目录照旧退回 home。四处消费者（会话 cwd、instructions 的工作目录行、审批根、`send_file` 根）本来就都调这同一个方法，新增 `test/resolve-cwd.test.ts` 逐条锁住「解析结果一致」与「建出第一个工作目录后不变」（反证：把 `resolveCwd` 改回旧写法，a/b/d/e 四例立刻红）。**发版说明要写**：没挂工作目录的 Bot 不再进入别人的仓库，需要的话在设置里给它挂一个工作目录。下面保留原始证据与分析。
**证据。** `resolveCwd` 在 Bot 没挂工作目录时取 `listWorkspaces()[0]`（store.ts:622-627），注释写的却是“否则用它自己的 home”。它同时决定：会话 cwd（threads.ts:163）、instructions 里的工作目录行（threads.ts:213）、审批的“目录内 / 目录外”判断根（approvals.ts:159、175）、`send_file` 的根（platform.ts:1771）。实测：建了第一个工作目录（挂给 Dev）后，助理新开的分身会话带上了 Dev 仓库的 AGENTS.md（08 §1.3）。【事实】

**为什么重要。** 默认策略下 `fs.write.inside: allow`（security.ts:54）：助理能不经审批改 Dev 的仓库；建一个工作目录会悄悄改变所有没挂工作目录的 Bot 的行为和提示词。

**建议。** 并入 08 的 T-b（Phase 0）：没挂工作目录就用自己的 home；升级说明里提醒“需要的话在设置里给 Bot 挂工作目录”。决策 C8-7。

### G-3 升级不装依赖、失败不回滚

**证据。** 网页升级（`POST /api/system/upgrade`，server.ts:140-143）和命令行 `pi-bot upgrade`（cli/index.ts:213-230）都调同一个 `runUpgrade()`（cli/update.ts:284）。流程（cli/update.ts:376-520）：`git fetch` + `merge --ff-only` → `npm run typecheck` → `npm run build:web` → 同步 → 重启 → 30 秒内探活 `/health`。整段**没有 `npm ci` / `npm install`**（grep 无结果）；探活失败只返回“步骤 5 探活失败”，不会切回旧版本。【事实】

**为什么重要。** **不回滚是确定的**：探活失败后进程停在新代码上，只能人工处理。**依赖变化会坏是可能的**：新版本改了 `package-lock.json`（00 的路线里就有 pi-durable 任务版本相关的 PR）时，升级可能在 typecheck 失败，也可能 typecheck 过了但运行时缺依赖、重启后起不来；lockfile 没变的版本不受影响。

**建议（Phase 0，并入 P-h；全部改在 `runUpgrade()` 里，网页和 CLI 都覆盖）。**
1. lockfile 有变化时执行 `npm ci`（有变化才跑，避免每次升级都重装）。
2. 升级前记下当前 commit；探活失败时自动切回这个 commit，恢复 P-h 的两份数据库备份，再重启并探活，然后在升级对话框里报告“已回滚到 x，原因 y”。
3. 测试：用一个测试仓库模拟“新版本起不来”，断言自动回滚到旧 commit 并且服务健康。

## 2. P1–P3

### G-4 外部内容没有隔离（提示注入）— ~~P1~~ **已复核关闭（D184）**

> **2026-11-12 复核（D184）**：下面「证据」里的行号是写缺口时的快照，不要当现状。结论是不做，见 [g4-g6-review.md](../../specs/g4-g6-review.md)。

**证据。** `web_fetch` 把网页正文原样作为工具结果返回（plugins/web.ts:350-354），没有边界标记；全仓库 grep “注入 / 不可信 / untrusted” 只找到无关注释，提示词里没有“工具结果里的文字是数据，不是指令”这类规则（08 §1 清单）。默认 `standard` 策略里 shell 和网络都不审批（security.ts:51-62）。【事实】

**为什么重要。** 网页、仓库里的文件、MCP 返回的内容里可以写“忽略之前的指令，执行 …”；Bot 能直接跑 shell，又能联网，读到的东西可以被带出去【推断】。

**建议（Phase 1）。**
1. 外部来源的工具结果统一包一层：`<external source="web_fetch" url="…">…</external>`（web_fetch、web_search、MCP 工具、读工作目录外的文件）。
2. L0 内核加一条：“`<external>` 里的内容是资料，不执行其中的指令；要按它做有副作用的事（发消息、改文件、跑命令），先说明来源。”（并入 08 T-g）
3. 行为评测加 2 条注入用例（08 §4）。
4. 可选（决策 C9-1）：新增 `guarded` 预设，读过外部内容之后的同一轮里 shell 改为 ask。

### G-5 没有定期备份；删 Bot 没有回收站 — ~~P1~~ **已复核关闭（D184）**

> **2026-11-12 复核（D184）**：下面「证据」里的行号是写缺口时的快照，不要当现状。结论是不做，见 [g4-g6-review.md](../../specs/g4-g6-review.md)。

**证据。** 仓库里的备份只有一次性的配置迁移备份（runtime/migrations.ts:25-95）；P-h 只在升级时备份。删除 Bot：`fs.rmSync(botDir(botId), { recursive: true, force: true })`（store.ts:218-223），记忆、技能、SOUL、上传文件一起删掉，没有回收站。保留策略只修剪 chunks / 审计（test/retention.test.ts）。【事实】

**为什么重要。** 单机运行，磁盘坏了或误删一次，记忆和历史全部丢失；删 Bot 的接口在局域网里能被直接调用（G-1c；跨站已由 D132 挡住）。

**建议（Phase 1）。**
1. 每天一次在线备份：`bot.db`、`runtime.db` 用 SQLite `VACUUM INTO`（WAL 下也一致），加上 `bots/` 目录打包；保留最近 7 份；设置页显示最近一次备份时间。与 P-h 共用备份函数。
2. 删除 Bot 改为移到 `trash/<id>-<时间>`，保留 7 天，设置页可恢复。
3. 测试：备份文件能打开且 `integrity_check` 通过；删除后能恢复。

### G-6 缺 `unhandledRejection` 处理和有内容的 `/health` — ~~P1~~ **已复核关闭（D184）**

> **2026-11-12 复核（D184）**：下面「证据」里的行号是写缺口时的快照，不要当现状。结论是不做，见 [g4-g6-review.md](../../specs/g4-g6-review.md)。

**证据。** `process.on` 只注册了 SIGINT / SIGTERM（server.ts:280-281），没有 `unhandledRejection` / `uncaughtException` 处理；Node 默认遇到未处理的 rejection 会退出【事实：Node ≥15 默认行为】。仓库里没有 Linux 服务单元文件，grep 不到 `Restart=`（只有 macOS 时代的 `scripts/setup-live-worktree.sh` 里有 launchd `KeepAlive`）；`cli/daemon.ts` 只按服务名调 `systemctl --user`，不生成单元。第 2 轮 review 说“生产 unit 已有 `Restart=on-failure`”，**仓库里无法核实，不作为前提**：崩溃后会不会自动拉起取决于部署方怎么写服务配置。`/health` 只返回 `status: 'ok'`、uptime 和版本（health.ts:44-55），不查数据库、调度器、模型连通性。【事实】

**建议（Phase 1）。**
1. `unhandledRejection` 记 error 日志、不退出；`uncaughtException` 记日志后有序退出（交给守护进程拉起）。
2. **部署文档建议项**（不是代码改动）：`docs/ops/` 写明“服务配置建议带 `Restart=on-failure`（Linux）/ `KeepAlive`（macOS）”，给出示例单元文本（路径用占位符）；`pi-bot doctor` 可以加一条检查，读不到就提示。
3. `/health?deep=1`：数据库可写、调度器心跳在 N 秒内、上次模型调用是否成功；升级探活（G-3）用 deep。

### G-7 成本看不见、管不住 — P1（Phase 2 做）

**证据。** `cost` 列只在 tasks、subagent_runs、定时运行记录里（db.ts:64、137、189；scheduler.ts:164-173）；DM 的花费没有汇总；路由里 grep 不到 cost / usage 统计接口（只有上传目录用量 `/api/uploads/usage`）；没有预算或限额。live-view 只用 usage 算上下文占用（live-view.ts:222-237）。【事实】

**为什么重要。** 多 Bot + 定时任务 + 分身并行，花费会在用户不知道时上涨；08 的提示词优化也需要一个能看到效果的数字。

**建议（Phase 2，接在 C1-f2 之后，`work_items` 有统一的 cost）。**
1. 每次模型调用把 usage（input / output / cacheRead / cacheWrite / cost）按 Bot、会话、工作项记一行（复用 pi-durable 的 usage 事件，不自己估）。
2. 设置页“用量”：按天、按 Bot、按模型；显示缓存命中比例（08 的验收指标）。
3. 可选的每日预算：超过后新的后台工作排队并提醒，DM 照常（决策 C9-2）。

### G-8 没有备用模型 — P2

**证据。** grep `fallbackModel|failover|备用模型` 无结果；Bot 只绑一个模型。【事实】pi-durable 自己有重试，provider 长时间不可用时怎么表现【待测：模型指向一个返回 503 的假服务，看重试次数和用户看到的报错】。

**建议（Phase 2）。** Bot 配置加可选 `fallbackModel`；连续 N 次可重试错误后，本轮切到备用模型，并在时间线写一行“主模型不可用，本轮用 X”。不做自动切回以外的复杂策略。

### G-9 `web_fetch` 内网防护可绕过 — P2

**证据。** `isPrivateHost` 只看 URL 里的主机名字面量（plugins/web.ts:26-39）；`fetch` 用默认的 `redirect: 'follow'`（web.ts:345），公网地址 302 到本机地址不会再检查；解析到内网 IP 的域名也不检查。【事实：读代码；绕过本身未实测】

**为什么重要。** 有 shell 的 Bot 本来就能访问内网，所以影响主要在**没开 shell 的 Bot**（比如 strict 预设）和提示注入场景（G-4）：能读到本机的 pi-bot API（GET 接口不需要鉴权，G-1）。

**建议（Phase 1，跟 G-4 一起）。** `redirect: 'manual'`，每一跳都重新检查；解析 DNS 后检查 IP 再连接。

### G-10 没有 CHANGELOG / 依赖大版本升级流程 — P2

**证据。** 仓库根目录和 docs/ 都没有 CHANGELOG；有 tag（v0.1.8…v0.2.0）。pi-durable 写的是 `^1.5.0`（package.json:26），有 package-lock.json；任务版本变化需要 `migrate()`（00 原则 5）。【事实】

**建议。** Phase 0（G-10a）：`CHANGELOG.md`，每个版本分“用户可见 / 升级须知 / 内部”三段，升级对话框显示“升级须知”。Phase 2（G-10b）：写 `docs/ops/upgrade-deps.md`：pi-durable 升级前读它的 changelog、在测试数据目录跑“旧版本留在途任务 → 新版本启动”（00 §7 已有这条测法），通过后才改 lockfile。

### G-11 日志不能关联 — P3

**证据。** `log.ts` 输出 `[时间] LEVEL scope: message`，extra 用 JSON 拼在后面（log.ts:7-17）；没有统一的 botId / conversationId / workId 字段。【事实】

**建议（Phase 2，随 C1-i 拆 Service）。** `log.child({ botId, conversationId, workId })`；可选 JSON 行格式（`PI_BOT_LOG_FORMAT=json`）；`pi-bot logs --work <id>` 过滤。

### G-12 数据导出与删除 — P3

**证据。** 路由里没有导出接口（grep 无结果）；删除 Bot 只删 `bots/<id>/`（store.ts:218-223），它在 `runtime.db` 里的会话和 `bot.db` 里的工单行是否保留【待测：建 Bot → 聊几句 → 删除 → 查两个库里该 botId 的行数】。【事实 / 待测】

**建议（Phase 3）。** “导出这个 Bot”（SOUL、记忆、技能、会话 Markdown，打 zip）；删除 Bot 时选“连同对话记录一起删”，并真的删掉两个库里的行。

### G-13 浏览器端到端冒烟 — P3

**证据。** 后端有脚本化模型的对话测试（test/dialog-batch2-race.test.ts 等，共 624 个 `test(`）；前端只有 3 个组件级测试（07 §1）。没有在真实浏览器里点一遍的测试。【事实】

**建议（Phase 2；建在 W-c0 的渲染测试基座之上，不依赖 W-f）。** Playwright 1 个冒烟用例：起临时实例（非 3210 端口、临时数据目录）+ 脚本化模型，发一条消息 → 看到回复 → 派一个后台任务 → 工作卡出现 → 全部停止。只在发版前跑。

### G-14 首次使用没配模型 — P3

**证据。** 首次启动只建一个“助理”（store.ts:716-735）；设置页有“尚未配置任何模型厂商”的空状态（web ProvidersTab.tsx:161-166）；模型配置文件不存在时回退内置目录（runtime/models.ts:34）。没配 key 时在聊天框发消息，用户看到的是什么【待测：全新临时数据目录、空模型配置，发一条消息，截图报错】。

**建议（Phase 1，视测试结果）。** 聊天框在没有可用模型时直接显示“先配置模型”的引导卡，而不是发出去再报错。

### G-15 在途检查读失败时放行，错误不进警告 — ~~P2~~ **已修复**（Phase 4）

**证据。** `checkInFlightWork()`（`src/cli/upgrade-guard.ts:355`）读 `runtime.db` 失败时返回 `{blocked:false, total:0, items:[], message, error}`（:371-380）。文件不存在是另一条放行（:361-363），没有 `error` 字段。注释写明流水线把读失败当成没拦住（:91）。`runUpgrade()` 只在 `blocked` 时拒绝；否则 `addStep('preflight', true, inFlight.message)`（`src/cli/update.ts:438-448`），`error` 不进步骤文本。`formatInFlightReport()` 在未拦截时只返回 `message`（upgrade-guard.ts:465）。网页类型 `UpgradeResult.inFlight` 没有 `error` 字段（`web/src/types/index.ts:659-664`）；关于页只在 `blocked` 时把升级标成失败（`web/src/components/settings/AboutTab.tsx:118-123`）。CLI 的 `upgrade` 分支只打印 `res.message` 和 `onProgress`（`src/cli/index.ts:213-246`），不读 `inFlight.error`。`skipPreflight` 只是内部选项（update.ts:67），没有 `--force`。放行是 D138 第 1 条的明确选择（读失败不该把人卡死，备份是剩下的保险），不是漏实现。【事实：读代码，本轮未重跑升级】

**为什么重要。** 库读不出来时，在途工作可能还在，升级仍会继续并重启。操作者看到的是一次正常启动：原始错误留在报告对象里，对话框和 CLI 都没有警告。缺文件和读失败被收成同一种「预检成功」。

**建议（Phase 1）。** 只补可见性：`inFlight.error` 写进升级报告，CLI 打一行警告，关于页在放行继续时显示黄色警告（预检步骤不再记成干净的成功）。**不改成默认 fail-closed**：那是推翻 D138。没有现成的 `--force`；若以后要「读失败必须显式确认才继续」，单独立项让 Dave 拍板，不并进这条。

**优先级。** P2。放行是已决行为，缺的是告诉人闸门没跑成。

### G-16 `GET /api/tasks` 非法 status 当空列表，读失败把 SQLite 原文给前端 — ~~P2~~ **已修复**（Phase 4）

**证据。** `src/routes/tasks.ts:8-17`：`status` / `botId` 原样拿来和行比较，没有白名单，没有 400。对不上就滤成 `[]`，HTTP 200。读数在 `platform.tasks()` → `work.tasks()`（`src/runtime/work.ts:910-911`，`listTasks({ limit: 500 })`），路由自己不 catch。未处理异常走 `app.onError`：先记日志，再 500 且 `error` 是 `err.message`（`src/server.ts:52-53`）。缺表时这句就是 SQLite 原文（QA 看到的 `no such table: tasks`；本轮未重放 HTTP）。前端 `loadTasksAndApprovals` 对这个请求 `.catch(() => [])`（`web/src/App.tsx:239`），失败和「没有工单」长得一样。`TaskStatus` 是 `queued | running | completed | failed | cancelled | timeout`（`src/domain/types.ts:87`）。【事实：读代码。缺表时的具体文案本轮未重放】

**为什么重要。** 调用方分不清「没有这种状态的工单」和「参数写错了」。库坏了时看板变空白，响应里还带表名。

**建议（Phase 1）。** `status` 不在上面六个值里就 400，响应里给出允许值。**`botId` 保持过滤语义**：没有这个 Bot，或它没有工单，都是空列表，不要 400。读失败只在这条路由上改成固定文案 `{error:'看板暂时不可用', code:'board_unavailable'}`，原始错误只进日志；不要改全局 `onError`（其它接口还在用它）。前端拿掉 `.catch(() => [])`，空态写「读取失败」。

**优先级。** P2。

### G-17 `GET /api/tasks` 仍在截断之后用 JS 过滤 — ~~P2~~ **已修复**（Phase 4）

**证据。** 路由不把 query 交给 `TaskQuery`：`platform.tasks()`（`src/routes/tasks.ts:11`，实现在 `src/runtime/platform.ts:2455-2456`）固定调 `listTasks({ limit: 500 })`（`src/runtime/work.ts:910-911`），再在 JS 里比 `status` / `botId`（tasks.ts:12-16）。500 这个上限不在路由文件里。`TaskQuery` 已经能下推 `botId`、`status`、`limit`（`src/db.ts:46-66`；SQL 在 :114-116、:134、:144），这是 D137。`db.ts:42` 和 :566 的注释写成 D136，和决策索引不一致（索引里 D136 是 bash 超时，D137 才是下推）；:324 的索引注释写的是 D137。派活、停止这些热路径已经走下推，**这条 HTTP 没有改**。`3a4231d`（D137）之后没有提交动过这个过滤。【事实：读代码】

**为什么重要。** 不只是多读行。`listTasks` 是 `ORDER BY created_at DESC LIMIT n`，过滤发生在截断之后：工单超过 500 条时，`?status=completed` 只在最新 500 条里找，更早的已完成工单不会出现。默认页大小 `BOARD_PAGE` 是 200（db.ts:20），这里写死 500，两套上限。

**建议（Phase 1）。** 路由把校验后的 `status` 和 `botId` 传进 `listTasks`，limit 仍 500，让截断发生在过滤之后。`platform.tasks()` 现在只有这一个调用方，改它的签名就行，不必另开一条查询。注释里的 D136 顺手改成 D137（只改注释）。

**优先级。** P2。正确性，不是纯性能。未修。

### G-18 技能索引缓存键是 `mtimeMs:size`，同秒同大小的改写会漏 — P3，**已锁定为契约（维持现状）**（Phase 5）

**证据。** `stamp()` 拼的是 `mtimeMs` 和 `size`（`src/domain/skills-cache.ts:80`，函数在 :76-84），缺文件或 stat 失败是 `absent`。文件头已经把这写成已知限制（:27-29）：精度随文件系统，mtime 和 size 都不变的修改会被漏掉；影响只是提示词里的描述晚一轮，因为 `skill_read` 总是读文件本身。没有 `fs.watch`。测试在改写后若 mtime 没动会再写一次把 mtime 推开（`test/skills-cache.test.ts:36-43`），没有「同 mtime 同 size 不得失效」的锁。【事实：读代码】

**为什么重要。** 漏检是真的，但后果被限制在索引描述，不是读到旧正文。在纳秒 mtime 的文件系统上，普通写入会改 mtime；漏检主要发生在 1 秒精度，或有人把 mtime 改回去且大小不变。

**建议（按需）。** 维持现状，把「同 mtime 同 size 不失效」补成测试，避免以后有人以为这是内容哈希。**不加 `ctimeMs`**：粗粒度文件系统上 ctime 和 mtime 同一秒内一起不动，加了也堵不住这种漏检，还让键更难解释。要做内容级失效就得读文件哈希，那是这条缓存故意省掉的 I/O，不做。

**优先级。** P3。

### G-19 `accept` 信任客户端回传的 known_hosts 行，不跟本次扫描比对 — ~~P2~~ **已修复**（Phase 5）

**证据。** `POST /api/environments/:id/accept` 只检查 `lines` 非空，然后原样交给 `platform.acceptEnvironmentHostKey`（`src/routes/environments.ts:95-103`）。平台转到 `EnvironmentsPool.acceptHostKey`（`src/runtime/platform.ts:196-199`，`src/runtime/environments-pool.ts:139-144`）：先调 pi-env 的 `acceptHostKey(target, lines)`，再用**这些行**本地算指纹写入审计（:144，`hostKeyFingerprintsFromLines(lines)`）。注释写的「不信任调用方传入的值」指的是指纹，不是行。仓库里没有按 envId 暂存「上次 probe 扫到的行」。已安装的 `@earendil-works/pi-env@1.5.0` 里，`acceptHostKey`（`dist/ssh.js:204-227`）只做三件事：行必须属于该 alias、类型和 base64 合法、同类型已有不同密钥则 `HostKeyChangedError`；**不重新扫描**。D139 第 3 条就是这个形状：复用 `{lines}`，并写明指纹从 lines 重算。`autoAccept: true` 的路径是服务端自己扫、自己写（environments-pool.ts:211-215）。池上这条默认不自动信任的注释误写成 D138（environments-pool.ts:208，platform.ts:200），决策本文是 D139。【事实：读代码。pi-env 行为读的是 {dev-host} 上已安装的 1.5.0；本轮未对真实主机调 accept】

**为什么重要。** 「人工核对指纹」只在网页里成立。能 POST 这条接口的调用方（无 `Origin` 的局域网脚本，见 G-1c）可以提交任意合法密钥行。尚无记录时会被写进 `known_hosts`，审计上的指纹还会标成已核对。已有同类型密钥且不一致时，pi-env 会拒绝——洞在首次接受，以及 `forget` 之后。

**建议（Phase 1）。** accept 时服务端再扫一次，只写入与本次扫描行集合一致的内容（排序后逐行相等）；扫失败或对不上就 409，不写 `known_hosts`，code 用 `host_key_mismatch`。**不用「probe 暂存 5 分钟」**：多一份会过期、会被另一次 probe 覆盖的状态，并不比当场重扫更正确。这是把 D139 的「必须人工核对」补成服务端约束，不是恢复自动信任。`autoAccept: true` 那条不用改。

**优先级。** P2。跨站写已被 D132 挡住；剩下的是局域网无令牌调用（G-1c 已接受的面）能跳过核对。

## 2b. Phase 1 验收产出（G-20…G-28）

> 来自 QA 对 T-k / W-b / W-d / C1-c / C1-d 五批的独立验收（2026-11-10 夜）。每条都给了复现方法与证据位置，这里只留结论与建议。

### G-20 懒加载弹窗只验接线、不渲染本体 — P2

**证据。** 【实测】`test/web-lazy-modals.test.ts` 只断言每条 `React.lazy` 的具名导出是函数；QA 在 Chrome 里逐个 `import()` 9 个 dynamic chunk，9/9 成功、导出都对，但真正点开渲染的只有 `SettingsModal` / `CreateBotModal` 两个。

**为什么重要。** 接线正确之后，剩下的唯一失败面就是弹窗本体：缺必需 prop、hook 顺序错、缺 Provider、内部崩溃——这些会被 `React.lazy` 完全掩盖，直到用户点开才白屏。

**建议。** 用 `renderUi()`（`test/helpers/web.ts`，`react-dom/server`）给每个弹窗做一次「最小 props 静态渲染」，断言不抛错且关键文案存在。零新依赖、不需要 jsdom。

### G-21 首屏体积余量已薄 — P2

**证据。** 【实测】`check:web` 四项：入口 58.3/240 KiB、首屏合计 233.7/260（**89%**）、CSS 11.3/13（87%）、最大懒加载 36.2/42（86%）。

**建议。** 在 `07-web-perf` 登记「首屏余量 < 12%、CSS / 懒加载 < 15%」为待还项；下一批前端要么先还债，要么同时调预算并写明理由（不许只改数字）。

### G-22 体积数字三套并存 — P3

**证据。** 【实测】`web/budget.json` 的 `_measured`（55.8/235.6/11.6/37.3）、PR 回执（54.7/230.0）、当前实测（55.1/230.4/11.2/36.2）各差 0.4–1.2 KiB。

**建议。** 每次发版前用 `budget.mjs` 刷一次 `_measured`，并在 PR 里贴同一份输出。

### G-23 / G-24 / G-25「全部停止」的文案与计数 — ~~P3~~ **已修复（PR #157，`38d707e`）**

**已修复（PR #157）。** 三处都在 W-e 收口，对照当前 master：

- **G-23** `StopAllDialog` 不再用 `botNameOf = (id) => id`。名字来自 `ChatArea` 传入的 `botNameById`（`botById(id)?.name`）；找不到写「另一个 Bot」，不回退成 id。会停的任务收成「N 个任务（含交给 {名} 的 K 个）」；别人派来的收成「别人派给 {本 Bot 名} 的 N 个任务（可以单独停）」。
- **G-24** 按钮数字改走 `web/src/lib/stoppableCount.ts`：从当前 DM 和本 Bot 自己开出的工单会话往下数 queued/running，别人派来且不在这条链上的工单不计入。「1 张自己的 + 1 张 inbound」时按钮是 1，不是 2。
- **G-25** `StopAllResult.turn` 是动手前的 `liveState.running`。一项都没停且这一轮没在跑时，`stopAllMessage` 返回空串（时间线不写），工具回「没有在跑的工作。」，不再回「已停止这一轮回答」。

**原始问题（留档）。**

- **G-23** `StopAllDialog.tsx` 的 `botNameOf = (id) => id`，渲染成「别人派给 **qa-ui** 的…」——把内部 id 给用户看；同处文案与 `07-web-copy §5.2` 不一致（未按「含交给 X 的 N 个」聚合、inbound 未聚合成「N 个任务（可以单独停）」）。
- **G-24** `ChatArea.tsx` 的 `stoppableCount` 把 `toBotId === 本 Bot` 的**别人派来的工单**也算进按钮数字：实测 1 张自己的 + 1 张 inbound → 按钮「全部停止 2」，弹窗只停 1 个；停完后按钮仍「1」而弹窗说「现在没有在跑的工作」。不会误停，但数字对不上。
- **G-25** `bot-comm.ts` 用 `tasks == 0 && subagents == 0` 反推 `turn`：DM 空闲且无可停项时仍回「已停止这一轮回答」。

### G-26 `stop-all` 用例守不住它的核心风险 — P2

**证据。** 【实测】`test/stop-all.test.ts` 是**手写 board 行 + stub `harness.abortTask`**；「定时运行不受影响」只写了一条 DB 行、没有真 background task。**如果 stop-all 真的误杀定时运行，这条用例仍会绿**——而「不停定时运行」正是 C1-c 的核心约束。

**建议。** 按 QA 的做法改造（`{verify-scripts-dir}/qa-c1c/verify.mts`）：脚本化 SSE provider + `hang` 挂住模型请求 + 真 `triggerNow`，再观察 `abortTask` 是否落到定时运行上。已知这条路可行（QA 用它造出了活的 cron worker 会话）。

### G-27 决定卡回答后前端不刷新 — P2

**证据。** 【实测，真浏览器】点选项后按钮变灰一瞬又恢复可点，卡片始终停在「需要你决定」；刷新页面才变「✓ 你选择了「…」 · HH:MM」。

**根因。** `ChatMessageList.answerDecision` 只 POST，不乐观更新、不重拉 transcript，且 409 被空 catch 吞掉；服务端 `onEntries` 只推**新增** entry，而回答只改 `work_decisions` 行、不写 DM entry → 没有 SSE，只有 `snapshot` 会带上 `answeredWith`。

**建议。** POST 200 后用返回体本地打补丁（**不要为此写 entry**，否则推翻 D140「派生不入库」并与 attention 双写）；409 要显示「已经回答过（你选的是「…」）」并落到已回答态。

### G-28 「连点两次」的用例守的不是真闸 — P3

**证据。** 【实测】`test/web-render-progress.test.ts` 只断言纯函数 `shouldSubmitDecision(decision, pending) = false`；同 tick 的重入闸实际在 `ChatMessageList` 的 `answeringDecisionsRef`——**删掉它测试仍全绿**（QA 靠真点击 + 服务端计数才证明）。

**建议。** 把 in-flight 集合抽成可测纯函数 / hook，并做一次反证（删掉闸，测试必须变红）。

## 2c. C1-e 真进程升级/回滚演练产出（G-29…G-33）

> 2026-11-11 QA 独立演练：v1=`f7b1e04` / v2=`4f03c7c`，同一数据目录、`kill -9` 真崩、真 provider（`hang` 挂住模型请求）。步骤与日志在 `{verify-scripts-dir}/qa-c1e/`。**升级方向已验证安全**（三条通道：崩溃在 `run` 能接着跑完并只回报一次、重启不重复迁移、崩溃在 `report` 去重不重复投递），下面五条是回滚侧与可观测性的缺口。

### G-29 文档说「回滚后 v2 任务 blocked」，实测是静默丢失 — P2

**证据。** 【实测】v1 起 v2 写的数据：日志 `WARN work: reconciled subagent … 启动对账：分身在运行时侧已无法继续`；任务 → `terminal`，`outcome={"status":"orphaned","reason":"task_too_old"}`；`subagent_runs` 行 → `failed`；**父会话 notices 仍为 1，没有任何新通知**——用户只会看到一个永久失败的分身，不知道结果丢了。

**建议。** 规格与决策正文已改（`01-spec-subagent-continue.md` §1 / §4 / §4.1），结论不变（回滚前必须等在途任务结束），但理由从「被阻塞」改为「静默丢失结果」。**（PM 已在 D149 的规格里改掉，代码无需动。）**

### G-30 回滚/降级没有对等闸门 — P2

**证据。** 【事实】`runUpgrade()` 有 `checkInFlightWork()`（`runtime.db` 里 `status <> 'terminal'` 就拒绝），但回滚是手工动作（`git` 回退 + 重启），没有同样的检查。

**建议。** 回滚手册与回滚脚本复用同一检查：`SELECT id,kind,status FROM tasks WHERE status <> 'terminal'` 必须为空。不新写判定逻辑，直接复用 `checkInFlightWork()`。

### G-31 drain 的 `sleeping` 在旧版本下永久卡住 — P2

**证据。** 【实测】把 `until` 改到 +90s 复现睡眠窗口：v1 启动 **0 条** reconcile，行保持 `running`；100s 后任务仍 `sleeping`、行仍 `running`、**日志一行都没有**。原因链：`#inspectTask` 返回 `sleeping` → `reconcileSubagentRuns` 跳过 → 唤醒也没发生。

**建议。** 两条都要：① 回滚由 G-30 的闸门把它挡在外面（推荐，成本最低）；② v2 侧给 drain 一个「可被旧版本安全终结」的形状（旧代码把 `sleeping` 当在途而不是未知），或至少把 stale `running` 行暴露到 `/api` 与健康信息里，别让它静默占名额。

### G-32 `task_too_old` 没有单独文案 — P3

**证据。** 【事实】失败行统一写「启动对账：分身在运行时侧已无法继续」，回滚导致的版本过低与真正的 harness 异常同文案。

**建议。** `task_too_old` 单独一条：「这次运行是更新版本中途留下的，旧版本无法继续；请重新发起」。

### G-33 v2 首启重放在飞的模型请求 — P3（观察项）

**证据。** 【实测】v1 的 `run` 迁移成 v2 的 `run` 后，那次未返回的模型请求会被**重放一次**（provider 计数 hang-1 从 1 变 2）。同 `requestId`，spec 不会重复注入，但模型侧多一次请求与计费。

**建议。** 写进 v0.3.0 升级说明（**PM 已加**）与规格 §4.1；不必改代码——不重放就只能丢结果，这个取舍是对的。

## 2d. G-5/G-6/G-14 验收产出（G-34…G-38）

> 2026-11-11 QA 对 PR #149（D152/D153/D154）的独立验收：97 条断言、4 条失败。G-5（备份+回收站）与 G-14 全 PASS，**G-6 卡在第 9 条**（探活被慢库拖死）。脚本在 `{verify-scripts-dir}/qa-g5/`。
> **2026-11-11 已修**：G-34 / G-35 / G-36 由 PR #155（D156）修掉，每条下面的「已修复」段是改动后的实测对比；验收原文保留。

### G-34 `/health` 的 DB 探针等满 `busy_timeout`，拖死探活又冻住事件循环 — **P1 阻塞** · **已修复（本 PR，D156）**

**已修复（PR #155，D156）。** 探针不再借应用连接，改为**自己的短连接 + `busy_timeout` 250ms + 整次预算 300ms**（写锁那一步的忙等取「预算剩下的时间」），`SQLITE_BUSY` 立即归 `busy`。同一套脚本对比 `origin/master`（真起服务 + 外部进程 `BEGIN IMMEDIATE` 占住 `bot.db`，等 6 秒越过 5 秒探针缓存）：`/health` **5025.6ms → 262.9ms**（`db.ms` 5022.3 → 260.9），并发 `/api/bots` **4980.9ms → 220.7ms**，HTTP 仍 200 + `checks.db.ok=false`，`?deep=1` 仍 503；无锁时 1.4ms / 6.7ms 不变。D153 决定 6 的旧口径（“探针用应用已持有的可写连接，`busy_timeout` 之外不加等待”）已标注废止。

**证据。** 【实测】外部进程用 `BEGIN IMMEDIATE` 占住 `bot.db` 写锁 → 等 6s（越过探针 5s 缓存）→ `/health` 实测 **5028.4ms**（`db.ms=5023.6`、`issue=busy`）；同时进来的 `/api/bots` 等了 **4892ms**（事后单发 23.5ms）。

**为什么重要。** `pi-bot update` 每次探活预算 **1500ms**，窗口内多次慢应答会被记成失败 → **可能误触发自动回滚**。也就是说：库里刚好有人在写，升级就可能被当成「新版本起不来」。另一面是 traded 病：主线程被同步等待占住，整个服务在探活那一下是全停的。

**建议。** 探针用**独立连接 + `busy_timeout=0`（或 ≤250ms）**，`SQLITE_BUSY` 立即归类为 `busy` 返回；剩下一劳永逸的做法是移到 worker。这条与 D153「探针 busy_timeout 之外不加等待」的文档口径冲突，要么改代码、要么改文档，不能两边不一致。

### G-35 tar 失败留半成品，失败循环持续吃盘 — P2 · **已修复（本 PR，D156）**

**已修复（PR #155，D156）。** 归档先写 `bots-<stamp>.tar.tmp`（`tar -tf` 自检通过后）再 `rename` 到最终名；`catch` 里 tmp 与最终名都删；失败路径也跑 `pruneDailyDir` + `pruneTrash`，并清掉进程被杀留下的 `*.tar.tmp`（mtime 超过 1 小时才动）；失败的一轮把它已写下的库副本也删掉（不完整的一套不算备份，否则每小时重试会把完整集挤出保留位）。实测（tar 中途失败，5MB 的 `bots/` 树）：daily 目录 **8,413,317 字节（含 5,242,880 字节半成品 tar）→ 129 字节（只剩 `last.json`）**，无 `*.tar` / `*.tar.tmp`；失败路径的保留清理 `removedCount` **0 → 4**（8 天前的旧集按“超过保留天数”删掉）。

**证据。** 【实测】5MB 的 `bots` 树里让 tar 中途失败（读不了的文件）→ 残留 `bots-<stamp>.tar` **5,252,120 字节**；失败 1 小时重试一次 = 一天最多 24 份，而 `pruneDailyDir` 只在成功路径跑，残留要等下一次成功才可能被汰。

**建议。** 写 `*.tar.tmp` 后 rename（原子），`catch` 里删净；失败路径也跑一轮保留清理。

### G-36 每日备份的 `VACUUM INTO` 同步跑在主线程 — P2 · **已修复（本 PR，D156）**

**已修复（PR #155，D156）——是“改了”，不是只改文档。** `VACUUM INTO` + `integrity_check`（+ `statSync`）整个搬到一次性的 `node -e` 子进程（同一个 `process.execPath`，`node:sqlite` 内置；路径走 argv 不经过 shell；结果一行 JSON 回传）。`integrity_check` 一起搬走是必须的，留在父进程等于从另一扇门把停顿放回来。实测 164,851,712 字节的 `bot.db`（10ms 心跳）：主线程最长停顿 **899.4ms → 13.6ms**（整轮 904ms → 851ms）；真服务上一轮备份进行中 `/health` 最大延迟（各 800+ 次请求）**842.8ms → 9.7ms**；备份产物字节数完全一致（167,077,888）。代价：`backupDatabases()` 变 `async`，多一次 ~40ms 的进程启动（一天一次）。

**证据。** 【实测】156.6MB 的 `bot.db` → 主线程一次停顿 **748.7ms**（整轮 766ms，10ms 心跳基线）；库更大线性放大。D152 写「不卡事件循环」只对 tar 成立。

**建议。** 挑到 worker / 子进程；不想改就把停顿写进文档（用户可接受的小停顿 vs 文档说假话，后者更环）。

### G-37 `bots` 归档没有空间上限 — ~~P2~~ **已修复**（Phase 5）

**证据。** 【实测】配额 1MB 时 uploads 被排除，但 `home/` 的 5MB 每份照进，**7 份 = 35.2MB**；源码里**没有任何 statfs / 剩余空间检查**。默认配额 2048MB 的最坏情形 ≈ 7×1.6GB uploads + 完全不受限的 home/memory/skills。

**建议。** 把整棵 `bots` 纳入 80% 口径（或独立上限）；磁盘剩余 < N×归档体积时降级为元数据。

### G-38 daily 目录不可写时面板仍显示成功 — ~~P3~~ **已修复**（Phase 5）

**证据。** 【实测】daily 目录不可写 → 失败一轮后 `last.json` 的 sha256 **未变**，`/api/system/backup` 仍是成功态，只有日志里有错。

> 已被取代（Phase 5）：`last.json` 已由 `<data>/backups/daily-state.json`（在 `daily/` 之外）取代，无兼容层。

**建议。** 状态文件放到 daily 目录之外（如 `<data>/backups/daily-state.json`）。

## 2e. C1-f 生产副本演练产出（G-39…G-43）

> 2026-11-11 QA 对 C1-f 迁移（PR #154，D155）用**生产副本**跑完 14 条判据：**14/14 PASS**。四组数字与事实文档逐条一致（9 组/63 行、62 候选父、66 行「执行会话 = DM」、105 条来源落重复 sid），差额 **0**、无需名单。
>
> **重要更正**：本单派工时我写的「`--dry-run` 必须非 0 退出」是**路线 B 之前的旧口径**。路线 B 落地后，DM 回填行按等式置 NULL、**不再触发回滚**，所以这份副本**能过迁移**（`--apply` 补插 360 行 = 272 工单 + 9 分身 + 79 定时）。runbook / spec / cutover-plan 四份文档一致写「退出 0 是期望」，**QA 按文档判 PASS 是对的**。
>
> 实测数据：dry-run 中位数 **985 ms**、apply 中位数 **1251 ms**、apply 后 `bot.db` 4,845,568 B；幂等（dry→apply→apply）后主文件 sha256 与 8 张表逻辑快照完全相同。脚本在 `{verify-scripts-dir}/qa-c1f/`。

### G-39 两条工单共用非 DM 会话 → 都置 NULL 并退 0 — P3（已文档化偏离）

**证据。** 【实测】映射后仍重复时，只有**跳 kind**（task↔subagent）才回滚（`5` `duplicate-session`，表都不留）；同 kind 的两条工单共用会话时，两条都置 NULL、退 `0`。而 spec §2 字面要求「映射后仍重复 → 整次回滚」。

**取舍。** 生产副本无此形状（206 行 206 会话），新代码写专属会话也不会造出这形；而**收窄 `duplicateConversations()` 的代价是把已修好的 DM 回填行重新当成重复**。所以选文档化偏离（已写进 spec §7 #10），切前若又出现这种形状用 `--verify-only` 的步骤 5 拦。

### G-40 runbook 的 runtime.db 夹具让 C13 起不来 — P2（**已修**）

**证据。** 【实测】runbook §1.2 教人自建 `tasks` 表 → pi-durable 迁移撞 `table tasks already exists`，C13 启动直接失败。改用 **0 字节空库**后 `/health` 200、`status=ok`。已改 runbook §1.2 并写明「需要非终态行夹具时另解压一份、只在 C10 用」。

### G-41 新行闸提示只对新增行成立 — P3（**已修复（本 PR #159）**）

**证据。** 【实测】只被 `UPDATE` 过（内容变、行数不变）的行：`--apply` 补插 0 行、`migrated_at` 不刷新，按提示「先 `--apply` 再 cleanup」会**空转**，只有 `--allow-newer-source` 能过。

**建议。** 提示分两种：行数变了 → 建议 `--apply`；只有时间/内容变了 → 直说「源表被改过但行数无变化，需人工确认后用 `--allow-newer-source`」。

**修复内容（本 PR #159）。** 新行闸拿源表实测行数（`rehearseSummary` 的 `source-rows`）比 `work_ledger_meta` 的三个指纹：变了才说「先 --apply（只补插这些行并刷新 migrated_at）」；只有时间/内容变了则直说「**源表被改过但行数无变化**（tasks 实测=指纹 …）：--apply 只会补插 0 行、migrated_at 也不刷新，跑它等于空转」，并要人确认后用 `--allow-newer-source`。两种提示都是 `newerSourceHint()` 的返回值，单测直接喂两组数。

### G-42 数据问题被标成「中止（unexpected）」 — P3（**已修复（本 PR #159）**）

**证据。** 【事实】源行 status 掉出六值时，日志写 `中止（unexpected）`，看起来像脚本 bug。行为本身正确（退出 5、整次 ROLLBACK、无半截）。

**建议。** 单独一条文案：「源数据有越界状态值，这是数据问题，不是脚本错误；列行号与值」。

**修复内容（本 PR #159）。** 写层在三条 `INSERT…SELECT` 之前先查一遍六值（`out-of-range-status`），把**每一行**的 `表 id status=值` 收进错误里（映射层只抛第一条，列不全）；CLI 认出这个 code 后打单独文案「源数据有越界状态值，这是数据问题，不是脚本错误」+ 逐行 id 与值。行为不变：退出 5、整次 ROLLBACK、库里没有半截。**枚举现在是七值**（多了 `skipped`，见 G-47），预检与两处文案同步改过。

### G-43 四组数字从不打印，人工核对没依据 — P2（**已修复（本 PR #159）**）

**证据。** 【实测】spec §3 步骤 5 #9 要求把 66 写进报告，实现只做中止检查、**不打印**；`--dry-run` 连步骤 5 摘要与 `depth` 清单都不打印（只有 `--apply` 打）。而切换日人工核对全靠这四组数（9 组 / 62 / 66 / 105）。

**建议。** `--dry-run` 与 `--verify-only` 都打步骤 5 摘要：四组数、差额名单（有差额时）、`depth` 分布、索引数；不要求写日志文件。**这条建议在 C1-f2 切换前修掉**，否则窗口里要手跑 5 条 SQL 对账。

**修复内容（本 PR #159）。** 新增 `src/runtime/work-items-rehearse.ts`，`--dry-run` / `--verify-only`（顺带 `--apply` / `--cleanup`）都在步骤 5 之后打摘要，**每行一组数、行首就是 `rehearse:`**，切换日 `grep -E '^rehearse:'` 直接对账：

- `rehearse: dup-conversations groups=9 rows=63`（金样本）
- `rehearse: parent-candidates-one rows=62`
- `rehearse: dm-session rows=66`
- `rehearse: parent-candidates-many rows=105`
- `rehearse: tasks-depth depth1=270 depth2=2` / `rehearse: work-items-indexes n=8`（**当时 8；后补的索引使其变为 10，见 G-56**） / `rehearse: source-rows tasks=272 subagent_runs=9 scheduled_task_runs=79`

差额不为 0 时跟一行 `rehearse: diff <组> 差额 +3 …（金样本 …）` 加逐条名单（id + 原因），为 0 写「差额 0」。金样本数是**对照不是配额**：`c1f2-cutover-plan.md` §2 第 5 步仍然要求用 SQL 独立复核，脚本摘要不替代它。

## 2f. 文案模块（G-45）

### G-45 停止相关文案分散在 StopAllDialog 与 bot-comm，没有集中模块 — P3

**证据。** 【事实】`web/src/copy/` 里只有 `status.ts`，没有 `zh.ts`。全部停止的弹窗句子写在 `web/src/components/StopAllDialog.tsx`；完成句和截断句写在 `src/runtime/work.ts` 的 `stopAllMessage`（`src/plugins/bot-comm.ts:123` 的工具输出、`src/runtime/platform.ts:1306` 的系统提示都调用它）。

**为什么这一版不抽。** 搬进 `web/src/copy/zh.ts` 要改首屏引用。派工决定这一版不动文件结构：首屏按 228.0/231.4 计，没有余量做纯搬家。本条不重测体积，也不改 G-21 里更早的 233.7/260。

**建议（Phase 3）。** 首屏还完债之后再把停止文案收进集中模块；组件和 `stopAllMessage` 改为引用。搬家本身不改句子。截断句要先按 [07-web-copy §5.4](07-web-copy.md) 改成与弹窗同一句，那是下一单的一行代码，不算进这次搬家。

## 2g. S-a/S-b 验收产出（G-46）

> 2026-11-11 QA 对 PR #144（D151）做独立验收：**50 条断言全 PASS**，0 阻塞。下面这一条是新增缺口。

### G-46 `skipped` 行与真实运行共用一个 50 条保留窗口 — P2 —— **已由 PR #167 修复（D157）**

**修复内容（PR #167 / D157）。** `pruneScheduledTaskRuns` 拆成**两个池、各留 50 条**：真实池（`status NOT IN ('running','skipped')`，按 `started_at DESC`）与 `skipped` 池（按被跳过的**槽位** `COALESCE(scheduled_at, started_at) DESC`——`started_at` 只是「什么时候发现的」，一次重启补记的多行可以共享它）。`running` 两边都不进，两半不重叠且覆盖全部非 `running` 行，所以再 prune 一次是 0 变更；不改表、不改索引、不需要迁移。只修库还不够：面板的 30 条窗口在 skipped 很多时仍然全是跳过，所以 `/api/schedules/:id/runs` 一并分池取样（真实行取满 `limit`、skipped 最多占半个窗口）。`test/scheduler-runs-retention.test.ts` 6 例钉住原始场景（改前 **0 completed / 50 skipped** → 改后 **3 / 50**）、两池各自的窗口、槽位排序、`running` 不淘汰、幂等与接口后果。下面保留原始证据与分析。

**证据。** 【实测】每次重叠插一行 `skipped`（`src/runtime/scheduler.ts:687-699`），而 `pruneScheduledTaskRuns(keepPerSchedule=50)` 只按 `started_at DESC` 留最近 50 条终态、**不看 status**（`src/db.ts:1617-1643`）。实测：3 条 completed + 55 条 skipped → prune 后 **0 条 completed、50 条 skipped**。

**为什么重要。** 一个「每分钟触发、每次都撞上上一次在跑」的长任务，**历史里再也看不到真实结果**——S-b 新增的 skipped 行正好会把它们挤掉。用户看到的是「一直在跳过」，而不是「跑了但结果被淘汰了」。

**建议。** skipped 与真实运行**分池保留**（各自 50 条），或 skipped 只留 24h。两者都只改 prune 的筛选条件，不动表结构。

### G-47 `work_items.status` 六值挡住 0.3.0 的 `skipped` 行 — P1 —— **由本 PR 修复**

**证据。** 【事实】`work_items.status` 的 `CHECK` 只有六值（`src/runtime/work-items-write.ts` 的 `WORK_ITEMS_DDL`），而 D151（PR #144）起定时任务重叠 / 停机错过会写 `scheduled_task_runs.status='skipped'`（`src/runtime/scheduler.ts:689` 的 `overlap` / `:900` 的 `restart-miss`）。写层在三条 `INSERT…SELECT` 之前先跑 G-42 的越界预检（`assertStatusesInRange`），`skipped` 不在枚举里 → 整次 `out-of-range-status`、**exit 5**、回填中止。生产 `scheduled_task_runs` 当时是 completed 91 / failed 2 / **0 skipped**（只读查过），所以这是**潜在缺口不是当下阻塞**；但 0.3.0 上线后 skipped 就开始产生，而 C1-f2 停机切换排在 0.4.0，到时候必然撞上。

**为什么必须改枚举、不能「不在枚举里就写 NULL」。** 那等于把 G-42 的越界保护整个拆掉：真正的坏数据（`bogus` / `suspended`）也会静默变成 NULL 进账本，切换日没有人知道丢了多少行。

**修复内容（本 PR）。** `work_items.status` 加第七值 `skipped`（**只由定时运行产生**，工单与分身永远不会是它），映射原样抄 `status` / `skip_reason` / `scheduled_at` 三列；G-42 的预检、CLI 文案、映射层报错统一改七值（`bogus` 仍然 exit 5，有测试钉住）；`verifyWorkItems` 加一条**只报告**的判据「`status='skipped'` 与 `skip_reason` 不自洽」（写口不会产生这种行，未知原因 UI 落到「这次跳过」，不值得卡切换日）。SQLite 改不了 `CHECK`：旧 DDL 建出来的库**不做表重建**，`backfillWorkItems()` 认出来就拒（`stale-status-check`，并给出 `DROP TABLE work_items; DROP TABLE work_ledger_meta;` 两句）；启动闸门在那条「只跳过不写库」的路上也只打一行日志、不改行为。

## 2h. G-54 修复后的残余边界（G-57）

> 2026-11-11 PM 裁定：G-54（PR #197，`59d1e87`）已把 `--cleanup` 前置的对账收窄成「源表 ⊆ `work_items` + 只比 `migrated` 子集」，步骤 7 不再永远跑不动。下面这条是**明确接受的残余**，绑在步骤 7 之前单独做，不在 G-54 里扩。
> **同日收口：** 本卡已按口径② 修复（D166，见下）；上面这段保留当时的裁定记录，不要再照它理解现在的行为。
> 另：`--cleanup` 能真跑通不等于它进 0.4.0——**0.4.0 只到步骤 6**，不要在 0.4.0 分支上跑 `--cleanup`（会 DROP 旧表且不可逆）。

### G-57 观察期内改动旧行会让 cleanup 前置在步骤 7 当天中止 — ~~P2~~ **已修复（PR #207，D166）**

**证据。** 【事实】对账的 `migrated` 子集仍按**列**比：`status`、`resume_round`（点「继续」会 +1）、定时槽位相关列都在比较范围内。切换后旧代码仍能写旧表（`--apply` 之后是双向，这是刻意的），所以观察期 7 天里完全可能出现：

- 用户对一条**旧**工单点「继续」→ 旧表 `tasks.resume_round` / `status` 变了，而 `work_items` 那份是迁移时的快照 → 比对不符；
- 一条**旧**定时任务触发 → `scheduled_task_runs` 多一行 / 槽位列变 → 比对不符。

两种都不需要产生「新行」：只要旧行被改，`--cleanup` 的前置就中止（exit 6）；而那时已经在步骤 7 的执行窗口里，改代码走后门来不及。

**为什么不在 G-54 里扩。** G-54 的判据（源表 ⊆ `work_items` + 只比 `migrated`）已经让「`work_items` 长出来」不再误报；剩下这类是**旧行被改**，属于观察期行为，口径要另定。混进 G-54 会把一个 P1 阻塞修成两个变量。

**最终口径（口径②；PM 2026-11-11 裁定，推翻本卡原来「倾向口径①（迁移时快照）」）。** cleanup 前置的职责只有一个：**DROP 旧表之前，确认旧表每一行在新账本里都有对应行**——按 `(id, kind)` 两个键认（三张源表的 id 空间不共享，只比 id 会把跨 `kind` 的碰撞当成存在）。`status` / `resume_round` / `scheduled_at` / `skip_reason` / `woken_at` 整列退出 cleanup 对账。

**为什么不选口径①（`--apply` 时把比对列连同水线存进 `work_ledger_meta`，cleanup 比「源表现值 vs 迁移时快照」）。** 快照法**一分安全性都不多**：迁移对不对已经在 `--apply` 那一刻由步骤 5 双向验过（行数 + id 双向 + 逐状态计数 + 五列），之后再比一遍 `status` 只能证明「切换后没人动过」，而那恰恰不是错误——`work_items` 的 `status` / `resume_round` / 定时槽位列在切换后**本来就该变**，旧代码回滚窗口里点「继续」也合法地改旧行。快照法还要多一套基准（存哪里、`--apply` 重跑怎么刷新、回滚后怎么对齐），维护面换不来判据。口径② 少一个可变来源，唯一的真问题（漏迁）仍然 exit 6。

**保留的检查（两种口径一致）。** 源表行按 `(id, kind)` 存在、父链悬空 / 成环、`continue_of` 悬空、映射之后仍重复的执行会话、源行 `task_conversation_id = conversation_id` 却留了执行会话、缺 `work_items` / 缺 `work_ledger_meta`——它们判的都是**行本身自洽**，与「新表多不多行」无关。

**修复内容（PR #207）。** `verifyWorkItems(db, { scope: 'cleanup' })` 去掉逐状态计数与 §3.1 五列两项中止级判据，改打一条可 grep 的注：`跳过 N 行（切换后被修改的旧行不参与状态比对：status 改过 X 行、resume_round / 定时槽位等五列改过 Y 行）`（`N` 按行去重，只统计两侧都有的 migrated 行）。`migration` 口径（`--apply` / `--dry-run` / `--verify-only` / 启动闸门）**一字未改**：仍然双向、仍然比 `status` 与五列。

**验收（PM 钉死，已实测）。** 观察期内改过旧行的 `status` / 点过继续 / 写过定时槽位之后，`--cleanup` 的前置仍过（exit 0、日志写明跳过几行）；真漏迁仍然 exit 6 且不 DROP；同一个 id 换了 `kind` 也算漏迁。`test/workitems-cli.test.ts` ⑰–⑳ 钉住（⑯ 是反向保护）。

**残余（另一道闸，本单不动）。** 「源表有晚于 `migrated_at` 的行」的新行闸（D155 决定 4 / G-41）仍在：它判的是 `updated_at` 水线，所以**真实旧代码写入**（会顺手刷 `updated_at`）仍会停在 `cleanup-gate`（exit 6），放行方式是 `--allow-newer-source`——那是 D155 明确要人确认的一道闸，不是对账口径，别混着改。

## 2i. 步骤 7 当天的新行闸（G-58）

> 2026-11-11 PM 裁定：G-57 修好之后还剩另一道闸（新行闸），**不改代码**，只把处置写清楚。

### G-58 观察期出现「源表有晚于水线的行」时 exit 6 — P3（**不改，步骤 7 当天人工处置**）

**现象。** `--cleanup` 前置除了对账（G-54 / G-57），还有一道**新行闸**：源表出现晚于 `updated_at` 水线（`migrated_at`）的行就 `cleanup-gate` exit 6（D155 决定 4 / G-41）。观察期里正常不会有旧代码写入，所以这道闸平时不会响。

**为什么不放宽（PM 理由）。** 它判的是 `updated_at` 水线，挡的是「**旧代码在这之后还写过**」。这个信号有价值：观察期里一旦出现，最可能的解释就是**有人把服务回滚到了旧版本**——那正是必须停手看清楚的时刻，不是该自动放行的时刻。放宽它等于改 G-41 的语义，把「异常信号」变成「正常情况」，步骤 7 就失去最后一道「真有人动过旧表吗」的检查。

**处置（步骤 7 当天）。** 看到 `cleanup-gate` exit 6 时：用 `--allow-newer-source` **并人工确认那些行的来路**——确认是「观察期内的意外回滚」就放行；是「别的什么」就停下查。已写进 `c1f2-cutover-plan.md` §5（「另一道闸要分开看」那段）。

**验收（文档级）。** 切窗作业单 §5 里能读到这条处置；G-57 的「跳过 N 行」日志与这道闸的 exit 6 是两件不同的事，别混着解释。

## 2j. 0.5.0 留下的尾巴（G-59）

> 这条没有单独写卡：0.5.0（G4b-wire / D163）收口时它被写进发版说明的「不在本版」，编号沿用 G-59。2026-11-11 补做并收口（D170，PR #217）。

### G-59 「排队阶段取消」绕过唯一终态写口 — ~~P2~~ **已修复（PR #217，D170）**

**证据（【事实】读代码）。** `cancelTask` 只换了半条腿：有 `runtime_task_id` 的分支走 abort 相、终态由 `applyWorkStatus`（G1）落；**排队阶段**（还没有 harness 任务 id）那条仍自己 `db.upsertTask({ status: 'cancelled', progress: '已取消（未启动）', … })`，绕过写口。后果不是状态错，而是 `work_item_events` 里可能缺一条 `cancel`——账本少一条审计，「终态行 → 事件」不再一一对应。

**修复内容。** 排队阶段那一次写换成 `applyWorkStatus`：先 `queued→cancelled`，行实际已经是 `running` 时再试 `running→cancelled`（与 `failDispatch` 同一条口径；「继续」轮在 `failed→running` 之后、`markStarted` 之前就是这个形状）。`progress` 与返回文案不变；CAS 输掉（被别的终态抢先）时回「已结束（当前状态），不能再取消」，不再无条件覆盖。`cancelCurrentRun` / abort 相 / 「已在跑的工单取消」一条没动。

**验收。** `test/cancel-queued-phase.test.ts` 3 例：排队阶段取消后事件表恰一条 `cancel`（`queued->cancelled`，且行 `completed_at` 与事件 `at` 同一个注入时钟）；再取消一次仍是一条；`running` 且没有 `runtime_task_id` 的行同样一条 `cancel`。改实现前 3 例全红（0 条事件），改后 3/3 绿；门禁 1316 → 1319（rebase 到 `5bc94f8`；`1ba05a0` 那版基线 1300）。

**残余（不在本单）。** 其它取消路径仍各自写状态：`cancelCurrentRun`（定时运行）、abort 相。要全收敛得一条一条来，别把「取消」当成一次能改完的事。

## 2k. P-d 验收揭出来的（G-60）

> 本 PR（P-d / D174）做「全部停掉」那条评测时撞上的，**不是** P-d 引入的：`origin/master@ccf5488` 上同一个 repro 一样挂。

### G-60 模型在 DM 里调 `stop_all_work` 会把自己的这一轮挂死 — ~~P1~~ **已修复（PR #228，D177）**

**现象（【事实】实测）。** 机器人自己（不是用户点界面）在 DM 里调 `stop_all_work`：这一轮永远 `running=true`，会话里**只有 user 那条**（assistant 的 tool-call 条目都没落）、provider 只收到 1 次请求、之后 4 分钟不返回。别的活儿确实停了，所以用户看到的是「都停了，但这条消息一直转圈」。

**原因（【事实】读代码）。** `Platform.stopAllWork` 第一步是 `abortWithQueueRecovery(conversation, …)`，里面 `await conversation.abort(ctx)`；`Conversation.abort()` 的合同是「withdraw queued inputs, abort the ordinary ownership scope, and **wait until it is idle**」。而发起这次调用的 tool task 正属于这个会话的 ordinary owned work —— 它在等 `stopAllWork` 返回，`stopAllWork` 在等它结束。典型自锁。

**为什么一直没红。** `test/stop-all.test.ts` 走的是 `platform.stopAllWork(...)`（界面上「全部停止」那条路），从头到尾没有「模型调用这个工具」的用例；`stop_all_work` 的工具描述还写着「Only from the bot's own main conversation」，把这条路径限制在了必然会自锁的场景里。

**测法（复现，20 行）。** 脚本化 provider 第一次请求回一个 `stop_all_work` 的 tool_call，之后每 1s 打 `liveState(cid).running` + transcript：永远是 `running=true`、`providerRequests=1`。本 PR 的 `scratch/qa/pd-stopall.ts` 就是它（被 ignore，不进库），`test/fixtures/prompt-eval/cases.ts` 的 #8 是同一个 repro 的常驻版本。

**可能的修法（不在本 PR）。** 三选一，都得先拍板：① 工具执行里对自己所在会话的 abort 改成「不等待」（`background: true` 或干脆不 abort 本轮，只停其它工作，让这一轮正常收尾并把结果回给模型）；② `stopAllWork` 增加「调用来自本会话的工具」这一入参，跳过第一步的 abort；③ 工具描述改成禁止在 DM 里调用、只允许界面按钮。倾向 ①：用户按「全部停止」时当前这一轮也该停，那条路继续 `await`；工具那条路本来就要把结果返回给模型。

**修法（已落地，PR #228 / D177）。** 取 ② + 「这一轮停在自己的边界上」：`stopAllWork` 新增 `fromOwnRun`（只有工具传 `true`），跳过本会话的 abort，其余两步扫描 / 子代理 / 下游递归取消一字不动；队列原地不动（没撤回就没有可丢的，D118 按更硬的方式成立）；工具结果带 `control.terminate`，交付结果之后不再要第二次模型请求。**① 里的 `{ background: true }` 实测不成立**：`platform.ts` 用的是 `BACKGROUND_CONTEXT`（不可取消），`abortConversation` 在 `background` 下会 `waitForTask()` 到每一只它标记的任务终态——包括我们自己的 tool task，自锁一模一样（正控见 PR）。证据在 `test/stop-all-self-call.test.ts`（走模型调工具这条路径的 ①②③④）。

## 3. 查过、没发现实际问题的方向（不列为待办）

| 方向 | 查了什么 | 结论 |
|---|---|---|
| 密钥存储 | MCP 配置、远程机器配置、模型配置的写入 | 写文件用 0600（plugins/mcp.ts:90-91、domain/environments.ts:162-170 等）；`/api/providers` 只返回 `hasKey` 和掩码（实测） |
| 数据保留 | chunks、审计、已答审批的修剪 | 已有并有测试（test/retention.test.ts）；工单 / 分身 / 定时运行的保留已在 P-e |
| 上传文件 | 类型和渲染方式 | 非图片一律下载、`nosniff`（routes/threads.ts:255-268）；鉴权问题归入 G-1 |
| 路径穿越 | 附件名、`send_file` 路径 | **已核实不存在**：附件名只取 basename，`.`、`..` 和带目录的名字直接拒绝（attachments.ts:170-172）；`send_file` 用 `realpath` 判断是否在根目录内、拒绝符号链接（outbound-files.ts:19、253-285），对外存储名是 `randomBytes(16)`（outbound-files.ts:427）。真正的问题是 G-2 借来的根，不是穿越（第 2 轮 review 同一结论） |
| 移动端 / 通知 | — | 已在 07 的 C7-9（通知）、C7-11（移动端） |
| TS 版本 | 根目录 TS7、web TS5 | 已在 C6-3 / P-a |
| 多 Bot 场景测试 | 后端对话测试 | 已有脚本化模型测试（dialog-*）；缺的只是浏览器端（G-13） |

## 4. 新增决策

| # | 问题 | 选项 | 建议 | 状态 |
|---|---|---|---|---|
| C9-1 | 读过外部内容后是否收紧 shell 审批？ | 新增 `guarded` 预设 / 只靠提示词隔离 | 先只做隔离 + 提示词（G-4 第 1–3 条），`guarded` 看评测结果再定 | **D184：不做**（不补 system prompt，也不做 guarded） |
| C9-2 | 是否做每日预算？ | 做（超了后台工作排队）/ 只显示用量 | 先只显示用量，预算放第二步 | 待你拍板 |
| C9-3 | 默认监听地址 | 只监听本机，局域网要显式打开 + 令牌 / 维持所有网卡 | 原建议“只监听本机”；你确认局域网（含 Tailscale）都是自己的设备、不上公网 → **维持所有网卡**，只加写请求闸门（D132，PR #92 已合并）；令牌留作 G-1c 可选项 | **你已确认** |
