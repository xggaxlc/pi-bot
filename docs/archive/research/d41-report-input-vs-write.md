> **归档说明**：2026-11-07 Tester 产出的 D41 实测报告，同日原样入库到 `docs/research/`，
> 供 `docs/archive/decisions-history.md` D41（已撤回）引用；**正文未做任何修改**。

# D41 决策依据：任务回执用 `input` 还是 `write`

> 调研日期 2026-11-07。实验环境：临时实例（`PI_BOT_DATA=$(mktemp -d)` + `PI_BOT_NO_SERVE=1`），
> 用一个本地假的 OpenAI 兼容 provider（`HOME=/tmp/d41` 下的 `models.json`）把发起方会话**真的**卡在一轮里。
> 不改产品代码、不碰 live。

## 1. 回执到底会不会插队 —— **不会。原提案的前提是错的**

**底座默认语义**（`harness/submissions.js`，`admitSubmission` 忙碌分支）：

```js
const mode = draft.whenBusy === "steer" ? "steer" : "followUp";
items.push({ id, mode, content, entry });
```

`report` 阶段 `parent.submit({ type:'input', requestId:'report:<id>' })` **没有** `whenBusy` → 忙时按 **`followUp`** 入队。

**实测**（发起方正在跑一轮，此时一个任务完成）：

```
[1] PM 是否在跑=true
[2] 任务终态=failed；PM 仍在跑=true
[2] 回执已入队=[{"id":29,"mode":"followUp","peek":"[任务 #tmw5t7rf0wpt 未完成] D…"}]
[2] 回执 entry 是否已出现在会话里=false      ← 没有插进当前轮
[3] 放行第一轮后回执 entry 出现=true        ← 本轮结束后被 place，并开了新的一轮（模型请求 #2）
```

结论：

- **回执不会插进当前轮**（`followUp` 只在**最终 boundary** 被 place；`steer` 才会在工具轮边界插入）。
- 但它**确实会在本轮结束后立刻抢占下一轮的起跑权**：排在它后面的用户消息要再等一轮。
  所以 `docs/archive/architecture-roadmap.md:89` 的「用户对话被回执**插队**」措辞不准，应改成「本轮结束后抢占下一轮」。
- **PRD §7「回执会唤醒发起方」是对的**：实测第 3 步确实开了新一轮（模型请求从 1 次变 2 次）。

## 2. 一轮回执的成本 —— 每次 ≈ 3.5k~4k input tokens（小 Bot），且**与回执正文无关**

同一个实例，一次任务完成带来的一次模型请求：

```
#1（用户说一句）      msgs=2  body=11393 chars
#2（回执那一轮）      msgs=4  body=11524 chars   ← 只多了 131 字符的回执正文
系统提示(msgs[0])     667 汉字 + 737 其它 ≈ 1.4k chars
工具 schema           9782 chars  ← 占 body 的 86%
```

- **成本几乎全是「上下文重读」**：系统提示 + **工具 schema**（9.8k 字符）+ 历史。回执正文（131 字符）可以忽略。
- 换算 token（按 CJK≈0.7~1.0 token/字、ASCII≈3.5~4 字符/token 估）：**每次回执轮 ≈ 3.5k~4k input tokens**；
  输出通常很小（一句确认），但**模型可能继续调工具**（`list_tasks` / `report_to_user` / 再派一个），那就不是一轮了。
- 对长会话按上下文线性放大：PM 的 DM 堆到 10 万 token 时，**每完成一个任务就重读 10 万 token**；10 个任务 = 10 次。
- `cost` 列无法在假 provider 上测（没有定价），但 token 量级已由请求体直接量出；`turns` 与「模型请求次数」一一对应（实测 2 次）。

## 3. 改成 `write` 之后，PM 还能不能知道任务完成？—— **只能靠用户，等于断流**

`write` 是 display-only：**不进模型上下文**（已有单测锁住：`test/report-entry.test.ts` 断言执行方 `context().messages` 搜不到该任务号）。

可能的替代机制，逐条评估：

| 机制 | 能不能补上 | 说明 |
|---|---|---|
| `list_tasks` 工具 | 部分 | `src/plugins/bot-comm.ts:78`，返回 status/progress/error，**不含 `result`** |
| `get_task` 工具 | 能 | 返回 result，但**得先知道 taskId 且主动去问** |
| 前端看板卡片 / `app.task-card` | ❌ 对模型无效 | `app.task-card` 是 `write`（`platform.ts:1291`），同样不进上下文 |
| `report_to_user` | 部分 | 执行方直接告诉**用户**，不是告诉发起方 Bot |
| 用户主动问 | 能 | 但需要用户先开口 |
| 下一轮用户消息里自动带上下文 | ❌ | 系统提示里没有任何「看板/任务状态」注入（`threads.ts` 只有一句工具说明） |

即：`write` 之后**没有任何主动唤醒**；编排者 Bot 只能被动等用户提问再 `list_tasks` → `get_task`。
对「以等子任务结果再继续」为主要工作方式的 PM，**这就是断流**：它派完活这一轮就结束了，永远不会自己接着干。

## 4. 三个选项

| | 方案 | 成本 | 收益 | 风险 |
|---|---|---|---|---|
| **A** | 保持现状（`input`） | 每个完成任务一次全上下文轮（小 Bot ≈3.5k~4k input tokens；长会话线性放大） | 编排链路自动接续，是当前**唯一**的唤醒机制 | 批量派活时轮次叠加（N 个任务=N 轮）；回执抢占本轮结束后的下一轮 |
| **B** | 默认 `write` + 显式 `narrate` 才 `input` | 默认 0 轮 | 省 token；回执只留痕 | **断流**（见 §3）：默认值下 PM 不再被唤醒，`narrate` 得靠开发者/模型自己记得开。另：D41 里「父会话 idle 才补 input」这个条件**没有意义** —— `input` 在忙时本来就是 `followUp`，真正的开关只有 `narrate` |
| **C** | 保持 `input`，改语义/成本 | 一轮，但**可以变少** | 保住工作流 | 需要新字段 + 合并窗口逻辑 |

C 的三个子项：

- **C1** 显式写 `whenBusy: 'followUp'`：行为不变，只把意图写进代码（防未来有人改成 steer）。
- **C2 合并回执（推荐）**：同一发起方短时间内多个任务完成 → **合并成一条 `input`**（N 轮 → 1 轮）。这是唯一真正省钱的杠杆（成本是上下文重读，不是正文长度）。
- **C3 缩短回执正文**：没有意义（正文只占 131/11524）。
- **C4 按任务声明**：`assign_task` 增加 `notify: 'wake' | 'quiet'`，**默认 `wake`**，`quiet` 走 `write`。要静默的显式声明，而不是让所有编排默认静默。

## 5. 推荐

**C（C4 字段 + C2 合并，短期先做 C4 + 文档订正）。**

- 默认 `wake`（= 现状 `input`）保住「派活→等报告→继续」；
- 需要 fire-and-forget 的任务显式 `quiet`；
- 合并回执放在第二期（需要窗口/flush 逻辑与测试）；
- 同时订正两处文档措辞（回执**不插队**）。

### 需要改的文件（若采纳 C4）

| 文件 | 改动 |
|---|---|
| `src/plugins/bot-comm.ts` | `assign_task` 增加可选 `notify: 'wake' \| 'quiet'`（默认 `wake`），透传 |
| `src/runtime/platform.ts` | `assignTask(input)` 接 `notify`，写进 board 行 |
| `src/domain/types.ts` | `BoardTask.notify?: 'wake' \| 'quiet'` |
| `src/runtime/assignment.ts` | report 阶段：`notify==='quiet'` → `type:'write'`，否则 `type:'input'`（现在就是）；`write` 分支仍要写执行方副本 |
| `docs/prd-bot-messaging.md` §7 | 把「待定」换成实测事实：**回执是 input；发起方 idle 时立即开一轮，忙时排到本轮结束后再开；不会插入当前轮** |
| `docs/archive/architecture-roadmap.md:89` | 「用户对话被回执插队」→「本轮结束后抢占下一轮」 |
| `docs/archive/decisions-history.md` | D41 标注**撤回**，新增决策（默认 wake + 可选 quiet + 合并回执待做） |

**PRD §7 需要改**（不只是措辞：现在的「待定」本身就是缺信息，实测已经把答案测出来了）。

## 6. 一句话

**D41 原提案（默认 `write`）应「撤回」**：它赖以成立的前提「回执插队」被实测推翻（回执是 `followUp`，不插队），而它默认的 `write` 会让编排者 Bot 断流（`write` 不进模型上下文，PM 只能等用户开口后 `list_tasks`+`get_task` 主动拉）。
