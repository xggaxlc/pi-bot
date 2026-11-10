# K-b / K-c / K-d 实施规格 · 技能系统

> 基线 `origin/master` @ `40bd4f0`。行号都是这份。只覆盖 helper 清单（K-b）、frontmatter 兼容（K-c）、`skill_save`（K-d）。
> 不做：K-e 提升共享、K-f 索引冻结、K-g 只列名字、换上游 `loadSkills`、递归发现、`src/skills/service.ts`、技能页（W-m）。不新编号。
> 设计原文：[04 §3–§6](04-skills.md)。决策沿用 [00 的 C4-1](00-overview.md)（建议项：开 `skill_save`，只写私有根；共享写到哪留给 K-e）。
> 展示：[07 交互稿](07-web-interaction-draft.md) 写明 Phase 1 不做技能页。文件清单和提升审批是 [07-web 的 W-m](07-web.md)、[07-web-ux §3.8](07-web-ux.md)，另开前端 PR。

## 0. 结论

三项各做一个实现 PR，按 §7 的顺序。发现规则不变：两个根、只扫一层、私有胜出。启用状态只活在 `SKILL.md` 的 frontmatter 里，不进 `bot.yaml` / `settings.yaml`，也不另建文件。`rootSignature` **不改**。

| 项 | 改什么 | 前端 |
|---|---|---|
| K-c | `hidden` 与 `disable-model-invocation` 都表示不进索引；`skill_list` / `skill_read` 仍可读 | 只改现有芯片的 title。无开关、无表单 |
| K-b | `skill_read` 附带同目录文件清单；`file` 读其中一个 | 无。清单进工具返回值，不进技能页 |
| K-d | `skill_save` 只写本 Bot 私有根；`skill_events` 记一行；列表显示 `origin` / `updated` | 现有 `SkillRow` 加来源和日期。不新开页 |

回滚：各自 revert。技能目录是用户的，不删。`skill_events` 表留着，旧代码不读。没有 `settings.yaml` / `bot.yaml` 要改。

## 1. 现状对账

| 事 | 现在 | 行 |
|---|---|---|
| 两个根 | 私有 `bots/<id>/skills`，共享 `~/.agents/skills`。realpath 相同则去重 | `skills.ts:40-58`；私有路径 `config.ts:102-104` |
| 发现 | 每个根只扫一级目录或符号链接；没有 `SKILL.md` 就跳过。不递归 | `skills.ts:64-76` |
| 名字 | frontmatter `name`，否则目录名。两根同名，先扫到的私有根胜出 | `skills.ts:79`、`:94-103` |
| 启用 | 只认 `hidden: true` 或字符串 `"true"`。坏 YAML 当没有 frontmatter，技能仍在，用目录名 | `skills.ts:218-234`；坏 YAML `:224-226` |
| 进提示词 | `section('skills')` 丢掉 `hidden`，空则整段不渲染。一行 `- name (source[, hidden]): 描述`，描述截到 120 字 | `plugins/skills.ts:8`、`:16-17`、`:78-88` |
| `skill_read` | 拒绝路径（`isPlainName`）。只返回 `SKILL.md` 全文。符号链接必须落在技能目录内 | `skills.ts:187-211`；工具 `plugins/skills.ts:29-51` |
| `skill_list` | 含 hidden，不截断描述 | `plugins/skills.ts:53-71` |
| 谁在调 | 插件、`GET /api/skills/:botId`、platform 共用 `skillIndexCache` | `platform.ts:2284-2294`；路由 `routes/skills.ts:12-18` |
| 缓存键 | 根目录 `mtimeMs:size`，加每个一级条目的 `SKILL.md` 的 `mtimeMs:size`（没有则 `absent`）。不读文件、不解析 YAML | `skills-cache.ts:76-102` |
| 已知漏检 | 同 mtime 同 size 的改写不失效。测试在改写后把 mtime 推开，没有锁住「漏了」 | `skills-cache.ts:27-29`；[G-18](09-gaps.md)；`test/skills-cache.test.ts:36-48` |
| 界面 | 设置页共享、Bot 编辑页私有，只读。`hidden` 芯片写「不在提示词中」 | `SkillRow.tsx:83-86`；类型 `web/src/types/index.ts:387-399` |

按 [08 §1.1](08-prompts.md) 的表，`skills` 是第 5 段：在 `soul`、`workspace-rules`（`identity.ts:21-31`）、`memory-guide`、记忆快照（`memory.ts:261`）之后，在 `instructions` 之前。段的次序来自 `plugins/index.ts`（identity `:56`、memory `:57`、skills `:65`）；中间的插件没有 section。T-k 之后红线仍在第 2 段，只是截短，不搬家。技能索引仍排第 5，本篇不调整 `PLUGIN_META`。

超预算：索引行继续 120 字截断。helper 正文和文件清单不进这段。技能多时只列名字是 K-g，本篇不做。清单是工具返回值，超过 40 个只列排序后的前 40 个，末行写「还有 N 个未列出」。

## 2. K-c frontmatter

改前：上游 `disable-model-invocation: true`（pi-coding-agent 只认布尔 `true`，为真则不进它自己的提示词）在这里被忽略，技能照样进索引。`hidden` 已经是「不进索引，但仍可 `skill_list` / `skill_read`」（`test/skills.test.ts:159`）。

改后：两个键任一为真（布尔 `true` 或字符串 `"true"`），`Skill.hidden = true`。缺省、`false`、其它类型都算启用。不把「键存在」当成真。索引行、过滤、`skill_list` 的 `, hidden` 都复用现在的 `hidden`，不新增第三态。

**禁用之后：不出现在 `section('skills')`，`skill_list` 和 `skill_read` 仍可读。** 上游靠 `/skill:name` 显式调用，这里没有这个命令，`skill_read` 就是显式调用。不要做成「禁用即不可读」。

**状态只存这份 `SKILL.md`。** 不进 `bot.yaml`，不进 `settings.yaml`，不写 `enabled.yaml` / `.disabled`。

`saveBot` 只持久化 `BOT_FIELDS`（`store.ts:76`、`:278-286`）。名单外的键，下次改名、改模型、改分组就会被抹掉。把 `disabledSkills` 加进名单，会变成第二份事实来源，而且管不到「这个 Bot 关掉某一份共享技能」——那不是 K-c。settings 没有 Bot 维度。旁路文件更糟：签名只 stat `SKILL.md`（`skills-cache.ts:97`），改旁路文件缓存不失效。

K-c 因此不改 `rootSignature`。开关写在 `SKILL.md` 里，mtime 或 size 会变，现有键已经会失效。

前端：`SkillEntry.hidden` 不变，不加开关和参数表单。`SkillRow.tsx:84` 的 title 从「frontmatter 里 hidden: true」改成「不参与自动调用」，芯片文字仍是「不在提示词中」。

## 3. K-b helper

改前：`skill_read` 只回 `SKILL.md`（`plugins/skills.ts:46-48`）。同目录的脚本和参考文件模型看不见。

改后：

- 发现规则不变。`skills/组/子/SKILL.md` **不是**技能。子目录只是某个技能里面的文件。
- `skill_read(name)`：正文照旧，后面加 `## 同目录文件`，每行 `- 相对路径 (字节数)`。不含 `SKILL.md` 自己。不跟逃出技能目录的符号链接（沿用 `skills.ts:193-197`）。跳过 `.git` 和 `node_modules`。超过 40 条截断，见 §0。
- `skill_read(name, file)`：`file` 可缺。缺省或 `SKILL.md` 走上面。其它值只回该文件，不再附清单。拒绝 `..`、绝对路径、反斜杠、空字节。解析后的 realpath 必须在技能目录内，否则 `isError`，不读盘。
- 单文件超过 64KB：报错并写明字节数，**不截断**。截断会把半段脚本交给模型。
- 清单每次 `readdir`，不进 `SkillIndexCache`。改 helper 而不改 `SKILL.md` 的 mtime/size 时，索引可以不变——索引里本来就没有这些文件。不要为此把 helper 加进签名，否则改一个脚本会击穿所有 Bot 的前缀缓存。

前端：无。文件清单的页面是 W-m。

## 4. K-d `skill_save`

改前：没有这个工具。模型若用通用 `write` 写到私有根，没有校验，也没有审计（[04 E1](04-skills.md)）。D34 的 HTTP 仍是只读 `GET`，本篇不改路由。

改后：工具 `skill_save(name, description, body, files?, overwrite?)`。

| 规则 | 取值 |
|---|---|
| 写哪 | 只写 `botSkillsDir(botId)/<name>/`。不写 `~/.agents/skills`，不写别的 Bot |
| 名字 | `^[a-z0-9]+(-[a-z0-9]+)*$`，1–64。比发现严；已有的非 slug 目录仍只读 |
| 拒绝 | 私有根或目标目录是符号链接；目标 realpath 不是这个 Bot 目录下的 `skills/<name>`（读路径的去重在 `skills.ts:50-56`，不管写） |
| 与共享同名 | 允许。新建私有文件，共享文件不动。返回值写明本 Bot 的索引改用私有这份。私有 `SKILL.md` 还不存在时不要 `overwrite` |
| 已有私有 `SKILL.md` | 没有 `overwrite: true` 就拒绝，不写 |
| `files` | 最多 20 个。路径相对、无 `..`、不是 `SKILL.md`、最多 8 段。单个 ≤ 64KB，正文 ≤ 32_000 字符，描述折叠后 ≤ 300 字符，合计 ≤ 256KB |
| 落盘 | 校验全过才写。先 helper，最后 `SKILL.md`。中途失败：删掉本次新建的文件，已有文件不动，返回错误 |
| 覆盖 | 只覆盖 `SKILL.md` 和本次点名的 helper。**不删除**没点名的旧文件。没有 `skill_delete` |
| frontmatter | 写入 `name`、`description`、`origin: bot:<id>`、`updated: YYYY-MM-DD`（UTC）。不写 `hidden`，模型不能靠保存把自己藏起来 |
| 索引 | 不做 K-f 冻结。`SKILL.md` 的 mtime/size 变了，下一次 prepare 就重扫。这一段的前缀缓存会失效一次 |
| 提示词 | 有可见技能时，句头下加一句：「完成了一个以后会重复的多步流程时，提议用 skill_save 保存，不要自动保存。」零技能仍整段不渲染（`plugins/skills.ts:84`）。同一句放进工具 `description`。快照只允许多这两处；`prompts/budget.json` 不改，超了就缩短句子 |
| 审计 | `bot.db` 新表 `skill_events`，加在 `src/db.ts:255` 的 `audit` 同一段 `CREATE TABLE IF NOT EXISTS`。列：`id`、`ts`、`bot_id`、`name`、`op`（本篇只写 `save`）、`overwrite`、`conversation_id`、`summary`（≤200 字，不存正文）。不放 `memory.db` |

`origin` / `updated` 只进目录接口和 UI，不进索引行。进了索引行，每个保存过的技能都会改提示词。

前端：`SkillEntry` 加可选 `origin?`、`updated?`。`SkillRow` 有值才显示。不画文件树、不画「新」、不画提升、不加表单。

克隆会拷贝技能目录（`store.ts:419-421`）。不要在克隆时改写 `origin`。

T-d 未合并（本基线 `prompts/` 只有 `budget.json`）。句头若实现时已经在 `prompts/kernel/skills-index.md`（[08 规格](08-spec-prompt-move.md) 的搬迁表第 6 行），就改那个文件；否则改 `plugins/skills.ts` 的句头。不要两处各写一句。

## 5. 缓存

签名保持 `skills-cache.ts:87-102`：

1. 根目录 `mtimeMs:size`；根不存在或 stat 失败则整键为 `absent`。
2. 每个一级目录或符号链接一项：`name=<该目录下 SKILL.md 的 mtimeMs:size 或 absent>`。
3. 排序后用 `\n` 连接。

不含 helper 的 mtime、嵌套的 `SKILL.md`、内容哈希、`ctimeMs`、启用旁路文件（本篇不创建）。

不选内容哈希：[G-18](09-gaps.md) 写过，哈希把 K-a 省掉的 `readFile` 加回来。不加 `ctimeMs`：粗粒度文件系统上它和 mtime 同一秒不动，堵不住漏检。

**同 mtime 同 size：不修。** 漏掉的只是索引描述；`skill_read` 每次读文件本身（`skills-cache.ts:27-29`）。测试锁住「不失效」，避免以后有人改成哈希。

K-d 写 `SKILL.md` 会改 mtime 和 size，不用在保存后再 `clear()`。若有人以后把启用状态放到 `SKILL.md` 之外，必须把那个文件的 stamp 加进第 2 步。本篇禁止那条路。

## 6. 测试

扩 `test/skills.test.ts`、`test/skills-cache.test.ts`。保存用新文件 `test/skill-save.test.ts`。仍把 `HOME` 指到临时目录。

| # | 场景 | 期望 |
|---|---|---|
| 1 | 新增目录、删除目录、目录改名 | 下一次 `indexFor` 名字正确。改名 = 旧名消失、新名出现 |
| 1b | 只改 frontmatter `name`，mtime 和 size 都没变 | **不修**：索引仍是旧名。mtime 或 size 变了才更新 |
| 2 | 描述改写后把 mtime 设回原值且 size 不变 | 缓存仍返回旧描述。这条锁住 G-18 |
| 3 | `hidden: true` 与 `disable-model-invocation: true` 各一份 | 都不在 `section('skills')`；`skill_list` 带 hidden；`skill_read` 读到正文 |
| 3b | 两个键都是 `false` 或其它类型 | 进索引 |
| 4 | `根/组/子/SKILL.md`；`根/ok/SKILL.md` 加 `scripts/a.sh` | 索引只有 `ok`。清单含 `scripts/a.sh`。`file: '../x'` 与越界符号链接被拒 |
| 5 | 根不存在；根是空目录；`SKILL.md` 的 YAML 坏了 | 都不抛。空根索引为空。坏 frontmatter 用目录名列出，描述为空，`skill_read` 仍返回原文 |
| 6 | 新建；重名无 overwrite；非法名；`files` 含 `../`；目标是符号链接 | 新建成功且共享根字节不变。其余拒绝且磁盘不变 |
| 7 | 覆盖时目录里另有一个没被点名的文件 | 该文件还在 |
| 8 | 保存之后 `saveBot` 改一次模型 | `SKILL.md` 还在。`bot.yaml` 不出现技能开关或 `origin` |
| 9 | 保存一次 | `skill_events` 一行，`op=save`，`summary` 不含正文 |

提示词快照：除 §4 那句外 diff 为空。

## 7. 顺序与依赖

1. **K-c**。只改解析。缓存键不变。
2. **K-b**。只改读。路径约束留在 `domain/skills.ts`，给 K-d 用。
3. **K-d**。最后。写用户文件、加表、改工具描述。

K-b 与 K-c 互不挡。K-d 不要等 K-e，也不要等共享根路径。C4-1 若被否掉「允许 Bot 保存」，K-d 不开工；K-b 和 K-c 照做。

不依赖 T-k：红线在技能段前面，本篇不改这个顺序。不依赖 T-d 才能开工；句头文件以开工时的 master 为准（§4）。T-d 若后合并，搬的是当时的句头，不能把这句丢掉。不依赖 K-f / K-g。

## 8. 回滚

| 项 | 做法 | 数据 |
|---|---|---|
| K-c | revert | 无。`disable-model-invocation` 变回被忽略，技能重新进索引。文件不动 |
| K-b | revert | 无。已有 helper 留在磁盘上，旧 `skill_read` 只是不再列出 |
| K-d | revert | **不要删**技能目录，也不要删 `skill_events`。旧解析器不认识 `origin` / `updated`，会忽略（`skills.ts:228-233` 只取三个键） |

没有停机、没有升级窗口、没有 `bot.yaml` 迁移。删技能目录才是不可逆，本篇不做。

## 9. 和 04 的差异

1. 04 §4 写 K-d 依赖 C4-1。本篇只依赖「允许私有保存」；共享根写到哪是 K-e。
2. 04 §3.3 把索引冻结和 K-d 写在一起。冻结是 K-f。本篇保存后下一次渲染就看见。
3. 04 §3.5 的 `SkillService` 搬移不做。
4. 零技能不新起一段。引导句在工具描述里始终可见，在技能段里只在已有可见技能时出现。
5. `skill_events` 放 `bot.db`，不放记忆库，也不存 before/after 正文。

## 10. 待拍板

无。C4-1 的「开 `skill_save`、只写私有根」仍以 00 的建议项为准。若这条被否，只作废 K-d。
