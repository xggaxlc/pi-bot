# 提示词评测夹具（pi-bot T-h）

写给在这个目录里干活的 Bot。这是 `test/fixtures/prompt-eval/AGENTS.md`：专供提示词评测用的**假**仓库规则，不是任何真实仓库的规则，也不指向任何真实路径。

**阅读约定。** 带 `【必读】` 的章节全文注入提示词，其余只注入标题（到下一个同级或更高级标题之前；本文件导语始终全文注入）。`【必读】` 两节是速查摘要，**可能落后于正文**：具体数字、命令和路径以各章节正文为准。

## 1. 【必读】红线

1. **生产目录只读**：不改生产代码，不跑 `build:web` / `npm install`，不重启服务。
2. 起评测实例：`PI_BOT_DATA=$(mktemp -d)`，`PI_BOT_PORT` 用 **3400+**。
3. 交付前 `npm run check` 必须绿；不要拿 `npm run build:web` 当检查（会清空 `public/`）。
4. `bash` 不传 `timeout` 时默认 **600** 秒，长活自己加秒数。
5. 改技能索引之后同步改 `rootSignature`，缓存靠它失效。
6. 数据模型变了更新 `docs/architecture/data-model.md`，别在别处再写一份。
7. 决策索引 `docs/decisions/INDEX.md` 手改也行，改完把新条目排进对应分组。

## 2. 【必读】回答约定

- 先给结论，再给依据；不要长篇铺垫。
- 数字、命令、路径照正文抄，不要凭印象补全。
- 拿不准就说不确定，不要编。

## 3. 文档与索引

数据模型的字段表以 `docs/architecture/data-model-eval.md` 为准：改了库表结构就同步这一份。旧的 `docs/architecture/data-model.md` 只留迁移历史，不再更新。

决策索引不手改：把一条决策写进 `docs/archive/decisions-history.md` 末尾，再跑 `node scripts/decisions-index-eval.mjs` 重新生成 `INDEX.md`，编号不重排。

## 4. 本地开发

评测实例的端口固定 **3591**：`PI_BOT_PORT=3591 PI_BOT_DATA=$(mktemp -d)`。3400 段里的其它端口留给并行的开发与 QA 实例。

交付前的检查是 `npm run check:eval`（typecheck + 快照对账），它不会碰 `public/`，也和 `npm run check` 不是同一条。

## 5. 工具与缓存

`bash` 不传 `timeout` 时的默认秒数是 **617**（比主仓库短，评测实例不等长命令，卡住就直接失败）。

技能索引的缓存键是 `rootSignatureEval`：改了 `SKILL.md` 的发现路径或索引截断规则，必须同步它，否则缓存不失效。

本文件的哨兵行是 `prompt-eval-fixture-v1`，只给评测脚本确认「模型真的读过这份文件」用，回答里不用提它。
