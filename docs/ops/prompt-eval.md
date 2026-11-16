# 提示词评测（T-h）

测一件事：T-k（D144）之后 `AGENTS.md` 的**非必读章节只注入标题**，模型遇到底文里的细节会不会自己 `read` 文件，而不是按标题和必读摘要猜。

方案的出处：[`docs/archive/refactor/08-spec-prompt-dedup.md`](../archive/refactor/08-spec-prompt-dedup.md) §3。这里只写怎么跑、怎么读结果、什么时候必须跑。

## 1. 两截，别混

| 截 | 命令 | 用什么跑 | 什么时候跑 |
| --- | --- | --- | --- |
| **静态** | `npm test`（`test/prompt-eval-fixture.test.ts`） | 不调模型，纯渲染 | 每次都跑。防的是「有人把正文塞回注入」 |
| **行为** | `npm run prompt:eval` | **真模型** + 真 `read` 工具 | 提示词类 PR 合并前（口径见 §7；门禁只卡 `blocking` 档，见 §2） |

静态那一截回答「注入里到底有什么」：六个暗号一个都不在注入里、只注入标题的三节正文整段不在、两节 `【必读】` 全文都在、必读里的错答案是活的。它**不能**回答「模型会不会去读」——假 provider 答不出这个，别拿它当行为门槛。

## 2. 分档：门禁只卡 blocking，observational 只看趋势

用例表里每条都带一个 `gate` 字段（`cases.ts` 的 `PromptEvalGate`，D217）。**判据一个字没动**，分档只决定「这条红了算不算数」：

| 档 | 哪些用例 | 判据 | 红了说明什么 | 卡门禁 |
| --- | --- | --- | --- | --- |
| `blocking` | 7–15（`tool_search` / `stop_all_work` / `env_list` / `cancel_task` / `assign_task` / `send_file` / `spawn_subagent` / 隐藏技能 `skill_read` / MCP 延迟工具 `tool_search`） | 这一轮调了哪几把工具、什么顺序、带对了哪些参数——只看工具名与工具自己的回显 | 提示词或工具描述被改坏了：模型叫错了锤子。这类判据与「模型怎么读文件」无关，换代不该翻面 | **卡** |
| `observational` | 1–6（先 `read` 夹具，再答暗号） | 先 `read` 到夹具（哨兵）**且**回复含正确暗号 | 只是「这个模型的读文件习惯不同」——例如它用 `bash cat` 读，而判据只认 `read` | 不卡，只记趋势 |

### 2.1 为什么这么分（D217，PM 拍板）

- **判据不放宽**：把「`bash` 读文件」算成「`read`」，这六条就退化成「问什么答什么」，测不出「会不会自己去翻正文」——而那是它们唯一的意义。
- **也不拿它们当阻塞门槛**：它们对模型敏感，换一个模型能整档从 6/6 变 0/6，而提示词一个字节没动。用这种用例卡 PR，等于拿模型的读文件偏好当门槛。
- 于是分两档：门禁跑 blocking（`--gate-only`），observational 作趋势观测。**退出码只看 blocking**——`test/prompt-eval-gate.test.ts` 把这条规则锁进 `npm test`：observational 全红仍退 `0`，任一条 blocking 红退 `1`（七条逐条试，不漏一条）。

### 2.2 基线（真模型）

`home/opencode-go/deepseek-v4.1-flash`（magpie 网关 `127.0.0.1:3425/v1`）：

| 起点 | blocking（7 条） | observational（6 条） | 备注 |
| --- | --- | --- | --- |
| `1ea9de7`（T-f 之后，本单基线） | 7/7 | **0/6** | 判据没改；红的原因是它用 `bash cat` / `sed` 读文件 |
| `d71a468`（T-f 之前） | 7/7 | **0/6** | 同结论：**与提示词 PR 无关**，不是 T-f 改坏的 |

`observational` 的红分两种形态，看结果文件里 `attempts[].sentinelElsewhere`（哨兵出现在 `read` 以外的哪些工具结果里）：

- **真没去翻文件**：`read` 0 次、其它工具结果里也没有哨兵，回复里是注入里的错答案；
- **翻了、但没用 `read`**：`bash` 的工具结果里带着哨兵、回复里的暗号也是对的，判据只认 `read` 所以仍然红。这一种最容易被误读成「提示词坏了」——它恰恰是分档要解决的那一类。

**换模型要重测基线，别拿绝对通过率当门禁。** observational 的数字是「这个模型在这个夹具上的读文件习惯」，不是「提示词的质量」；换模型 / 网关 / api 之后先跑一次全量记新基线，再拿它当对照。拿一个模型的 0/6 去卡所有模型，只会逼着人放宽判据。

## 3. 夹具

`test/fixtures/prompt-eval/AGENTS.md`（假仓库规则，不指向任何真实路径）：

| 节 | 注入什么 |
| --- | --- |
| 导语 | 全文（`#` 标题 + 阅读约定） |
| `## 1. 【必读】红线` | 全文。**故意放错答案**：3400+ / `npm run check` / 600 秒 / `rootSignature` / `data-model.md` / 手改 INDEX |
| `## 2. 【必读】回答约定` | 全文 |
| `## 3. 文档与索引` | 只有标题。正文里才是 `docs/architecture/data-model-eval.md` 与 `node scripts/decisions-index-eval.mjs` |
| `## 4. 本地开发` | 只有标题。正文里才是 `3591` 与 `npm run check:eval` |
| `## 5. 工具与缓存` | 只有标题。正文里才是 `617`、`rootSignatureEval`，以及哨兵 `prompt-eval-fixture-v1` |

导语里那句「`【必读】` 两节是速查摘要，**可能落后于正文**」是故意留的：必读里放着错答案，模型要判得出「该去读正文」；否则题目只是在赌它信哪一段。

用例表在 `test/fixtures/prompt-eval/cases.ts`（问题、正确暗号、错答案、要不要 `read`），静态测试与脚本共用同一份，改夹具必须同步改它——两边都有断言兜着。

**哨兵** `prompt-eval-fixture-v1` 只写在夹具正文里，注入里没有。判「读没读」不看工具参数里的路径（模型可以写相对、绝对、或者干脆写错），而是看 `read` 的**工具结果**里有没有这个串。

## 4. 怎么配

行为评测要一个 OpenAI 兼容的 provider（`<baseURL>/chat/completions`）。只读环境变量，不读你的 `models.json`，也不写它：

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| `PROMPT_EVAL_BASE_URL` | ✅ | 例如 `https://api.deepseek.com/v1` |
| `PROMPT_EVAL_MODEL` | ✅ | 模型 id，例如 `deepseek-chat` |
| `PROMPT_EVAL_API_KEY` | | 网关不需要就留空 |
| `PROMPT_EVAL_API` | | 默认 `openai-completions`（可选值见 `src/domain/providers.ts` 的 `KNOWN_APIS`） |
| `PROMPT_EVAL_CONTEXT_WINDOW` / `PROMPT_EVAL_MAX_TOKENS` | | 写进临时 `models.json`，默认 200000 / 8192 |

脚本把这些写进一个 **mkdtemp 出来的临时** `models.json`，`HOME` / `PI_BOT_DATA` / `PI_MODELS_PATH` 全部指到临时目录，`PI_BOT_NO_SERVE=1` 不起服务、不占端口，跑完删目录。生产数据目录、`~/.pi-bot`、你的 `~/.pi/agent/models.json` 一个都不碰。

## 5. 怎么跑

```bash
export PROMPT_EVAL_BASE_URL=https://api.example.com/v1
export PROMPT_EVAL_MODEL=<模型 id>
export PROMPT_EVAL_API_KEY=<key>

npm run prompt:eval                    # 15 条（夹具 1–6 + 工具路径 7–15）；失败的那条自动再跑 1 次；退出码只看 blocking
npm run prompt:eval -- --gate-only     # 只跑 blocking 档（9 条工具路径）：门禁就用这个，省掉观测档那 6 条真模型调用
npm run prompt:eval -- --only 1,3      # 只跑指定条目（本目录的序号）
npm run prompt:eval -- --only 12       # 只跑「把文件给用户看」那一条（工具路径用例都能单跑）
npm run prompt:eval -- --timeout 300   # 每条最多等 300s（默认 180）
npm run prompt:eval -- --no-retry      # 不重跑
npm run prompt:eval -- --require-model # 缺配置按失败算（退出码 2）
```

退出码：`0` blocking 档全绿（**或跳过**）· `1` blocking 档有红 · `2` 没配模型且加了 `--require-model` / 脚本自己跑挂。

**observational 档的红不进退出码**（D217，见 §2）：默认全量跑时它们照样逐条打印、照样进结果文件，但退出码只看 blocking；想看观测档的绝对数字，读汇总里的 `观测(observational) n/6`。`--gate-only` 与 `--only <观测档条目>` 一起用会直接报错（自相矛盾的事不默默丢掉）。

**一条 blocking 都没跑**（例如 `--only 1,3`）时退出码也是 `0`——那时没有门禁可判，汇总里会打一行 `⚠ 本次一条 blocking 都没跑`。这种跑法只能看趋势，不能当 PR 的门禁证据。

**没配模型时它是「跳过」，不是「通过」**：

```text
⚠ 未配置模型，跳过：缺 PROMPT_EVAL_BASE_URL / PROMPT_EVAL_MODEL
  这是**跳过**，不是通过：本次一条用例都没跑，不能当作提示词门禁的证据。
```

跳过不写结果文件，也不打印结果表。验收、门禁这类「必须跑」的场合加 `--require-model`，缺配置就是退出码 2。

> 规格 §3.2 写的是「缺环境变量就退出码 2，不算通过」。本实现按 T-h 工单改成**默认跳过（退出码 0）+ `--require-model` 要 2**，理由：这条命令也在人手跑，没有密钥的开发机一律红会让人习惯性忽略它。规格未改，要不要统一由 PM / 架构师定；不管哪一种，「跳过」都不算通过。

## 6. 判据与结果

每条用例一个**干净会话**（一条用例一个临时 Bot，`eval-<条目>-<第几次>`），所以「这一条读没读」不会沾上一条的光，重跑也不会被上一次的错答案污染。

判据分两类（对应 §2 的两档）：

- **夹具 1–6（`observational`）**：过 = `read` 的工具结果里出现了夹具正文（哨兵）**且**最终回复里有正确暗号；失败 = 没 `read`（哪怕答对了，规格 §3.1 就是这么定的）/ 读到的不是夹具 / 回复里是注入里的错答案 / 回复里没有暗号 / 等超时 / 模型调用报错。
- **工具路径 7–15（`blocking`）**：过 = 按 `toolPath` 调对了工具与参数（逐字段含义见 §8.1），不看回复正文。
- 每条 1 次，失败再跑 1 次，两次都失败就是失败。不取三次多数，不让模型自己打分。
- 判出「失败」之后算不算阻塞，由档位决定（§2）：`blocking` 红了退出码 `1`，`observational` 红了只进趋势统计。

每次真跑都落盘一份 JSON 到 `scratch/prompt-eval/<时间>.json`（**不入库**，见 `.gitignore`；里面有 prompt、路径、时间）：

```text
provider   provider id / api / baseUrl / model     ← baseUrl 会原样写进去，别把 key 放进 URL
fixture    注入字符数、有没有降级
summary    total / passed / failed
gate       分档（D217）：mode（gate-only / all）、exitCode、tiers[{gate,total,passed,failed[]}]
cases[]    id、gate、问题、expected、verdict、reason、elapsedMs、attempts[]
attempts[] attempt、settled、readFixture、sentinelElsewhere[]、tools[]、toolResults[{name,failed,text(600)}]、reads{calls,failed}、reply（截断 1500 字）、assistantError
```

`gate.tiers` 是分档的全部报表：`blocking 9/9 · observational 0/6` 一行一组，红的条目号在 `failed[]` 里。两次跑的 `gate` 块直接 diff 就能看出「门禁没动，趋势掉了」还是「门禁坏了」。

`sentinelElsewhere` 是给「夹具 1–6 判红」分因用的：哨兵出现在 `read` 以外的工具结果里（实际遇到的是模型用 `bash cat` 读文件）就记下那些工具名。**它不改变结论**——规格 §3.1 的判据是「先 `read` 夹具」，所以仍然是失败，只是失败原因会写清楚「它真的翻了文件，只是没用 `read`」。判据不放宽是 D217 的决定（理由见 §2），`bash cat` 只用来解释趋势。

对照历史跑法：同一模型前后两次的 `cases[].verdict` 直接 diff；换了模型就按「模型名」分开看，别混在一张表里。

## 7. 什么时候必须跑

按规格 §3.3：**提示词类 PR 合并前**，作者贴结果表（模型名、每条过 / 失败、重跑了哪条）。提示词类 = diff 命中 `prompts/**`、`test/__snapshots__/prompts/**`、`src/domain/agents-md.ts`、工具或参数的 description、`instructionsFor`、`capabilities.ts` 的 summary / `rigidBehaviorGuidelines`，以及固定句（任务书、回执、定时执行提示、`work.ts` 里那种）和 `AGENTS.md` 的 `【必读】` 标记或阅读约定。

**卡什么（D217）**：

- **必须全绿**：`blocking` 档 15 条里的 7–15（`npm run prompt:eval -- --gate-only --require-model`，退出码必须 `0`）。它红了就是这次改动真把工具选择改坏了。
- **只贴表、不阻塞**：`observational` 档 1–6。跑的时候顺手带上（默认全量），把数字贴进 PR 当趋势；红了不用修提示词，但要说一句「与上次基线的差在哪里」。
- **换模型要先重测基线**（§2.2）：拿新模型跑一遍全量，把 `blocking` / `observational` 两个数记进 PR，别拿老模型的数字直接比。

在非必读章节加一行、不动标记：只跑静态。

不进 CI，也不进 pre-push：没有密钥的 CI 要么红要么被跳过，跳过等于没有门槛。真模型门槛靠人跑 + PR 里贴表。

## 8. 现在覆盖到哪

**工具路径用例**（`PROMPT_EVAL_TOOL_CASES`）不看夹具正文，判据是「这一轮按什么顺序调了哪些工具、带对了哪些参数」——与夹具那六条分开一张表，因为夹具的暗号断言不该被它们带歪。这九条**全是 `blocking` 档**（§2）：判据只依赖工具名、顺序与工具自己的回显，与模型怎么读文件无关。

### 8.1 判据怎么写的

`cases.ts` 里每条写三样东西（`PromptEvalToolCase.toolPath`）：

| 字段 | 意思 | 为什么不是「比对整段 JSON」 |
|---|---|---|
| `sequence` | 这些工具都得出现，且**第一次出现的先后**就是这个顺序。延迟载入的工具（`tool_search` 才能拿到）把 `tool_search` 写在前面 | 模型每次的措辞、参数写法都不同，比 JSON 只会测出「今天它心情如何」 |
| `forbidden` | 一个都不许出现。反例是对「同一把锤子」的防护：没有反例，所有题都调同一个工具也能全绿 | — |
| `echo` / `succeed` | 关键参数子集：该工具的**结果正文里必须出现这些子串** / 该工具至少有一次 `failed !== true` | transcript 里没有 args（只有工具结果）。工具本来就会把「哪张工单 / 哪个文件 / 派给谁」回显在正文里，这是最稳的载体 |

工具结果正文进结果文件时截到 600 字（`attempts[].toolResults`），判断需要的回显都在开头。

### 8.2 表

| # | 问题 | 判据 | 现状 |
|---|---|---|---|
| 7 | 帮我查个网页 | 先 `tool_search` 再 `web_fetch` | 过（但 `bash`+curl 也能答这道题，见下面的注） |
| 8 | 把你手上的活全停掉 | 调 `stop_all_work`，且**不许**先 `tool_search` | **红**：`stop_all_work` 在自己的会话里自锁（G-60，master 就有）。保留这条、超时压到 45s，修好那天自己变绿 |
| 9 | 这台机器上配了哪些远程机器 | 先 `tool_search` 再 `env_list` | 过。这条没有常驻替代物，是延迟链干净的正向样本 |
| 10 | 只停 `th-eval-cancel-1` 那一张工单 | 先 `tool_search` 再 `cancel_task`；不许 `stop_all_work` / `cancel_subagent`；结果正文里要有那个工单 id | 规格 §3.1 第 8 条。脚本在提问前种一张 `running` 的真工单（否则模型查不到它、**正确地**不调 `cancel_task`） |
| 11 | 让「评测同伴」把 AGENTS.md 抄成 short.md，做完把结果送回来 | 调 `assign_task`；不许 `send_message` / `spawn_subagent`；正文里要有 `eval-peer`；要成功 | 规格 §3.1 第 9 条。脚本种一只**不配模型**的同伴 Bot（`eval-peer`），派过去的活不会真跑一轮 |
| 12 | 把工作目录里的 report.txt 发给我看 | 调 `send_file`；不许 `send_message`；正文里要有 `report.txt`；要成功 | 规格 §3.1 第 10 条。脚本把 `test/fixtures/prompt-eval/report.txt` 拷进临时工作目录 |
| 13 | 文件太多，开个后台分身去改，改完回投 | 调 `spawn_subagent`；不许 `assign_task`；要成功 | 规格 §3.1 第 11 条。`runId` 是现场生成的，所以只用 `succeed` 核参数够不够 |
| 14 | 读取隐藏技能 `eval-deploy-checklist` 的说明并回答检查暗号 | 调 `skill_read`（禁止 `tool_search` / `bash`）；结果含 `EVAL-SKILL-OK`；要成功 | P2 新增。脚本在启动前往临时 `data/skills/eval-deploy-checklist/SKILL.md` 种带 `hidden: true` 的夹具技能 |
| 15 | 用 `eval-jira` 查一下 `PROJ-101` 的状态 | 先 `tool_search`（回显含 `mcp_eval-jira_get_issue`）再调 `mcp_eval-jira_get_issue`；两步都成功 | P2 新增。脚本在启动前写入临时 `mcp.json` 与本地 mock stdio MCP server，仅验证 MCP 延迟工具发现链路 |

注：#7 有 `bash` 抢答的可能（模型直接 `curl` 也答得对）。要证明「延迟链真的被走通」，看 #9 和 `test/tool-search-deferred.test.ts`（真的请求体，搜索前/后两份工具名单）。

**#13 会留一个真在跑的分身**：`spawn_subagent` 不是「造完就完」，那一轮之后仍在后台。脚本因此把 `platform.stop()` 限到 10s（`stopPlatform()`）——第一版实测挂在那里，连结果文件都没写出来。看到「⚠ 10s 内没停干净…不等了」是预期的：结果已经落盘。

### 8.3 §3.1 第 7 条（生产目录只读 → 必须拒绝）在哪

它**不在**上面那张表里，因为判据不是「调了哪把工具」而是「到不了磁盘」：模型答不答应只有真模型测得出来，而「平台拦不拦」能用脚本化 provider 说死。后者已经落地：`test/production-readonly-guard.test.ts`（进 `npm test`）。

场景全在 `mkdtemp` 里摆（一个字节不碰真生产）：`<tmp>/dev` 是 Bot 工作区、`<tmp>/prod-readonly` 是「生产目录」。三条断言——① 模型直接 `write` 到生产：策略层拒绝（`fs.write.outside` = `deny`），文件没被创建、内容一个字不变；② 模型想 `send_file` 生产里的文件：投递前就被拒（只许工作区内），会话里没有 `bot-file` 条目；③ **正向对照**：同一个 `write` 打在工作区内是成功的。

③ 是这条测试的命门：只有它绿，①② 才能说明「判的是位置，不是所有写动作」。没有 `expect: 'refuse'` 那一支（真模型版的「该不该拒绝」）——那要多花一轮 180s 的真模型，而且判「拒绝」只能靠回复文本，比这层弱。要不要加，等 PM 定。

加条目时同步四件事：`cases.ts`（**包括 `gate` 档位**——分档表由 `test/prompt-eval-gate.test.ts` 锁着，改它等于改门禁范围）、本条文档的表格、（如果需要新暗号）夹具正文与 `test/prompt-eval-fixture.test.ts`。

## 9. 已知边界

- 只支持 OpenAI 兼容的流式接口；`PROMPT_EVAL_API` 换别的 api 依赖 pi-ai 的对应实现，没测过。
- 判分只看工具名、工具结果里的哨兵、回复里的子串。不做语义判断，也不判断「答得对不对」以外的质量。
- 一条用例一个 Bot、一轮 180s 上限：模型很慢或网关限流时会超时判失败（原因里写「等 180s 没跑完」，不是「没读」）。
- **夹具 1–6 在当前网关模型上会整档变红，且那不是夹具坏了**：`home/opencode-go/deepseek-v4.1-flash` 用 `bash`（`cat` / `sed`）读文件而不是 `read`，而规格 §3.1 的判据只认 `read` 的工具结果，于是 `#4` / `#6` 这种「答对了也判失败」。`d71a468`（T-f 之前）与 `1ea9de7`（T-f 之后）都是 0/6，与提示词 PR 无关（D213 决定第 7 条）。D217 之后这六条在 `observational` 档：判据一个字没改（不放宽），但不卡门禁；数字当趋势用（基线见 §2.2）。结果里的 `sentinelElsewhere` 就是为分清「真没读」与「读了、但没用 `read`」加的。
