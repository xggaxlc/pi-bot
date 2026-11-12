# 04 · 核心四：Skill 系统

> 代码基线 `b59d744`。【事实】=读代码验证；【推断】=未运行验证；【待测】=需实测。

## 0. 结论

1. **“技能 = 磁盘目录 + SKILL.md + frontmatter”的模型正确，保留**（D32/D33/D34）：两个来源（Bot 私有 `bots/<id>/skills` 优先、共享 `~/.agents/skills`），名字冲突私有胜出，`hidden` 只是不进索引。
2. **对标 Grok 的缺口是“只能读、不能长”**：没有让 Bot 把一次成功的多步流程**保存成技能**的工具（D34 明确“只读”），也没有“读技能时列出 helper 文件”；技能只能由人手工在磁盘上建。Grok 体验的核心之一是“做过一次就会了”。
3. **性能问题明确且便宜**：技能索引段每次渲染提示词都同步 `readdirSync + readFileSync` 两个根目录下的全部 SKILL.md（plugins/skills.ts:77-88 → domain/skills.ts:61-85）【事实】，同时它在提示词里的位置靠后但内容会随磁盘变化，影响前缀缓存。改为 **mtime 缓存** 即可。
4. **重名逻辑与上游重复**：项目已依赖 `@earendil-works/pi-coding-agent`，其中有标准的 `loadSkills / formatSkillsForPrompt`（Agent Skills 标准，`disable-model-invocation`）【事实：dist/core/skills.d.ts】。本项目自写了一套（234 行）。是否切换到上游需要权衡（§5）。

---

## 1. 现状【事实】

| 组件 | 位置 | 说明 |
|---|---|---|
| 根目录解析 | domain/skills.ts:40-60 | `bot` → `botSkillsDir(botId)`；`agents` → `~/.agents/skills`；realpath 去重（软链） |
| 扫描 | domain/skills.ts:61-98 | 每个根只扫一层子目录；必须有 `SKILL.md`；YAML frontmatter（`name/description/hidden`） |
| 提示词索引 | plugins/skills.ts:77-88 | `section('skills')`：每个技能一行 `- name (source): 描述≤120字` |
| 工具 | plugins/skills.ts:29-71 | `skill_list`、`skill_read(name)`（只返回 SKILL.md 正文，拒绝路径） |
| UI | `GET /api/skills/:botId`（routes/skills.ts:12） | 设置页列共享、Bot 编辑页列私有；只读 |
| 实测规模 | 开发/QA 实例所在机器的 `~/.agents/skills` 当前 **0 个**；D32 记录用户本机曾为 48 个 | `ls | wc -l`（本次）；DECISIONS.md:238 |

数据流：`每次构建提示词 → listSkills(botId) → 两个 readdir + N 次 readFile + YAML 解析 → 渲染索引`。`skill_read` 再全量扫描一次后按名字查。（K-a 已落地：扫描结果按根目录缓存，命中只做 `readdir + stat`，见 §4 进度。）

---

## 2. 问题

### 2.1 体验

| # | 问题 | 证据 |
|---|---|---|
| E1 | **不能沉淀技能**：模型要“把刚才的流程存成技能”只能用通用 `write` 工具写到 `bots/<id>/skills/<name>/SKILL.md`——前提是它知道路径与格式；没有校验（frontmatter、名字合法性、重名覆盖共享技能） | D34 “不提供新建/删除/编辑技能”；无 `skill_save` 工具 |
| E2 | **helper 文件不可发现**：技能目录里的脚本 / 模板 / 参考文档，`skill_read` 不列出，模型只能自己 `ls` | plugins/skills.ts:42-45 只返回 SKILL.md 文本 |
| E3 | **技能不跨 Bot 流动**：A Bot 沉淀的私有技能，B Bot 看不到；“提升为共享”只能人工拷目录 | 两根模型；无 promote |
| E4 | 索引里技能多时（D32：48+32），每条 120 字 × N 进入每个会话的提示词，没有“按需检索” | INDEX_DESCRIPTION_LIMIT=120（plugins/skills.ts:8） |

### 2.2 性能与稳定

| # | 问题 | 证据 |
|---|---|---|
| S1 | 每次提示词渲染同步扫盘（阻塞事件循环）：2 个 readdir + N 个 existsSync + N 个 readFile + N 次 YAML 解析 | domain/skills.ts:61-85【事实】；耗时【待测：N=80 时对 `listSkills` 做 1000 次基准，记录 p50/p99】 |
| S2 | 磁盘上有人改了技能描述 → 下一轮提示词变化 → 前缀缓存失效。这是“正确的”，但没有冻结点概念（对比记忆的 D47 冻结） | 【推断】 |
| S3 | 远程机器（05）上的技能不可用：技能脚本只在服务器本地路径，Bot 在远程机器执行时要么不知道、要么路径不对 | resolveCwd 只考虑本机（domain/store.ts:623-628）【推断】 |

### 2.3 可维护

| # | 问题 | 证据 |
|---|---|---|
| M1 | 自写发现逻辑与上游 `pi-coding-agent` 的 `loadSkills` 并存，frontmatter 字段不一致（本项目 `hidden`，上游 `disable-model-invocation`） | domain/skills.ts:81-95；pi-coding-agent dist/core/skills.d.ts |
| M2 | 技能的设计说明散在 D32/D33/D34 与 `docs/archive/memory_design.md`（“L4 层”）里 | 见 06 |

---

## 3. 目标设计

### 3.1 模型

- **来源不变**：`bot`（私有，可写）→ `shared`（共享，人工或经批准写入）。共享根的位置是用户决策 C4-1：保持 `~/.agents/skills`（与其他 Agent 工具共享）或改为 `<PI_BOT_DATA>/skills`（随数据目录备份、迁移）。**建议**：读两者，写只写 `<PI_BOT_DATA>/skills`，`~/.agents/skills` 只读。
- **frontmatter 兼容上游**：同时认 `hidden` 与 `disable-model-invocation`；新增可选 `version`、`updated`、`origin`（`bot:<id>` / `user`）。

### 3.2 工具

| 工具 | 行为 |
|---|---|
| `skill_list(query?)` | 支持关键词过滤；技能 > 30 个时，提示词索引只放名字（不放描述），描述靠 `skill_list(query)` 取 |
| `skill_read(name)` | 返回 SKILL.md + **helper 文件清单**（相对路径、大小）；`skill_read(name, file)` 读 helper（限定在技能目录内，复用现有路径穿越防护） |
| `skill_save(name, description, body, files?)` **新** | 写私有根；校验名字（单段目录名）、frontmatter、大小上限；已存在则要求 `overwrite: true` 并在返回值里给出 diff 摘要；写 `memory_events` 式审计（`skill_events`） |
| `skill_promote(name)` **新，需审批** | 私有 → 共享。走现有 approvals 流程（与危险命令同一套审批 UI），因为共享技能会影响所有 Bot |

`skill_save` 的触发引导写进技能段提示词一句话：“完成了一个以后会重复的多步流程时，提议保存为技能”。**不自动保存**（与记忆蒸馏不同，技能是可执行流程，误存成本高）。

### 3.3 性能：缓存与冻结

- `SkillIndexCache`：按根目录缓存；校验键 = 根目录 `mtime` + 每个技能目录 `SKILL.md` 的 `mtime`（`statSync` 比 `readFile+YAML` 便宜一个量级【推断，待测】）。更进一步可用 `fs.watch` 失效，但 macOS/Linux 行为不一致，第一期只用 mtime。
- **索引冻结**：与记忆同一套冻结点（建会话、reset、压缩前）把渲染好的技能索引写进 `app.memory.snapshot` 同类文档（`app.skills.snapshot`），其余回合不变 → 前缀缓存稳定。`skill_save` 返回值告诉模型“本会话已可 `skill_read`，索引在下次重置后更新”。

### 3.4 远程机器上的技能

- `skill_read` 返回的是**内容**而非路径，模型照内容在任何环境执行即可；带脚本的技能：`skill_read(name, file)` 拿到脚本内容后用**会话绑定的执行环境**的 `write` 写进那台机器（R-e / D179 删掉了 `remote_write`，统一走执行环境）。第一期不做自动同步（见 05 §3）。

### 3.5 模块边界

`SkillService`（`src/skills/service.ts`）：`list(botId, query?) / read(botId, name, file?) / save / promote / indexFor(botId)`；插件和路由都只调它；`platform.listSkills/readSkill` 删除。

---

## 4. 迁移步骤

| PR | 内容 | 数据迁移 | 回滚 | 生产影响 |
|---|---|---|---|---|
| K-a | `SkillIndexCache`（mtime 校验）+ 基准测试脚本 | 无 | 回退 | 无 |
| K-b | `skill_read` 返回 helper 清单 + 读 helper 文件 | 无 | 回退 | 工具返回值变长 |
| K-c | frontmatter 兼容 `disable-model-invocation` | 无 | 回退 | 无 |
| K-d | `skill_save` + `skill_events` 审计 + UI 私有技能列表显示 origin/updated | 新表 | 回退后表闲置 | 新能力；D34 需要被新决策取代（写进 DECISIONS） |
| K-e | `skill_promote`（审批） + 共享写入根（C4-1 拍板后） | 无 | 回退 | 新能力 |
| K-f | 索引冻结（`app.skills.snapshot`） | 无 | 回退 | 提示词稳定性提升 |
| K-g | 技能多时索引只列名字 + `skill_list(query)` | 无 | 回退 | 提示词变短 |

依赖：K-a/K-b/K-c 独立（Phase 0/1）；K-d 依赖 C4-1；K-f 依赖 02 的冻结点统一（M-g）。

**进度**：**K-a 已落地**（`perf/skills-index-cache`，2026-11-10）——`src/domain/skills-cache.ts` 的 `SkillIndexCache`，插件（`services.listSkills`）、路由（`GET /api/skills/:botId`）与 platform 共用同一个 domain 层实例（不挂在 `Platform` 单例上）。

- **校验键**：根目录 `mtimeMs:size` + 根目录下每个条目 `SKILL.md` 的 `mtimeMs:size`（`statSync`，不 `readFile`，不解析 YAML）；命中时只做一次 `readdir` + 每条目一次 `stat`。新增 / 删除技能目录、目录里新建 `SKILL.md`、改 `SKILL.md`、根目录消失，都会让键变化。
- **不做**：索引冻结（K-f）、frontmatter 字段兼容（K-c）、`skill_save`（K-d）、提示词文本改动。
- **基准**：`scripts/bench-skills.ts`（`npx tsx scripts/bench-skills.ts`，在 /tmp 造 80 个技能，只读不写仓库）。开发机本地口径、非生产规模：`hot` p50 0.74 ms / p99 0.88 ms，`baseline`（合入前的 `discoverSkills`）p50 7.33 ms / p99 11.80 ms，`cold` 与 baseline 相当。
- **测试**：`test/skills-cache.test.ts`（命中不 `readFile`、改描述失效、增删目录失效、私有根重名胜出）。

K-b ~ K-g 未开始。

---

## 5. 风险与取舍

1. **是否换用上游 `loadSkills`**：好处是与 pi 生态一致（递归发现、`.md` 直接作为技能、诊断信息）；坏处是发现规则不同（会递归、会把根目录里的散 `.md` 当技能），可能让现有目录多出意外技能。**建议**：只对齐 frontmatter 字段，不换实现；等上游规则稳定再评估。
2. **`skill_save` 让 Bot 能写可执行内容**：只写私有根、不自动执行、共享需审批；技能里的命令仍走现有 security 插件的命令审批。
3. **冻结索引**意味着用户在磁盘上新加的技能，当前会话要 reset 后才进索引；但 `skill_list/skill_read` 实时可用，可接受。
4. **不做**：技能市场 / 远程安装、技能版本管理（git 即可）、向量检索技能。

---

## 6. 验收标准

| 项 | 标准 | 测试 |
|---|---|---|
| 缓存 | 不改磁盘时连续两次 `indexFor` 不触发 `readFile`（spy）；改一个 SKILL.md 后下一次读到新描述 | `test/skills-cache.test.ts` |
| 性能 | 80 个技能，`indexFor` p99 记录在 PR 描述中（基线 vs 缓存）【待测】 | `scripts/bench-skills.ts`（只读，在 /tmp 构造技能目录） |
| helper | `skill_read` 列出 `scripts/a.sh`；`skill_read(name,'../x')` 被拒 | 扩展现有 skills 测试 |
| save | 新建成功；重名无 overwrite 被拒；非法名被拒；审计 1 行 | `test/skill-save.test.ts` |
| promote | 未审批不写共享根；审批后共享根出现目录，私有保留或移除按决策 | `test/skill-promote.test.ts` |
| 冻结 | 会话中途磁盘新增技能 → 当轮提示词不变；reset 后出现 | `test/skills-snapshot.test.ts` |
