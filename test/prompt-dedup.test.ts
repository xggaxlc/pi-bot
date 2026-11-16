/**
 * T-e 门禁：同一段话不许在 system 里一份、在工具 description 里又一份
 * （`docs/archive/refactor/08-spec-prompt-dedup.md` §1 / §1.4，D210）。
 *
 * 这条不变量跟 T-a 的预算门禁是一对：预算管「一共多长」，这条管「同一句话说了几遍」。T-e 本身一字不删
 * （规格测算省 0），交付的就是这条能自动跑的刹车 —— 以后谁往提示词里加规则时顺手在工具描述里再抄一遍，
 * 这里先红，而不是等预算爆了才发现。
 *
 * 判据直接读**黄金快照**（`test/__snapshots__/prompts/*.txt`）：那是假 provider 截下来的**实际请求体**
 * （system 按段拆开 + tools 数组原文），不是从 `prompts/*.md` 拼一份「像那么回事」的现场版本。五份各自单独看，
 * 不把五个场景拼成一篇（§1.1）。快照本身是否与代码同步由 `test/prompt-snapshot.test.ts` 负责，这里不重跑脚本、
 * 不起服务，纯读文件。
 *
 * 两栏（§1.1 的表）：
 *   整句栏 —— 按 `。！？` 与换行切开、去掉列表符、长度 ≥ `MIN_SENTENCE`、两边**逐字相同**。
 *             三个方向都要是 0：system ↔ description、两段 system 之间、两个 description 之间。
 *   子串栏 —— 含汉字、连续 ≥ `MIN_SHARED_RUN` 字，既在某 system 段里、也在某个 description 里。
 * 参数（parameter）的 description 不进任何一栏（§1.1）：每个 schema 单独读，`path` 那种同一句话在三处是
 * **必须的重复**，删两处就没有描述了（§1.3）。工具名、参数名这类短词同理，够不着这里的长度阈值。
 *
 * 阈值为什么是这两个数（实测，`origin/master` @ cbf5647）：
 *   - `MIN_SENTENCE = 12`：一句完整的话在这个提示词里最短也超过 12 字；12 以下开始出现「一次一个」
 *     「不要用 bash」这种界面短句，两个工具各写一份是正常的。规格 §1.1 定的也是 12。
 *   - `MIN_SHARED_RUN = 10`：原先的理由（DM 与 `spawn_subagent` 各写一遍「已转到后台…」）在 P1 / D228 去掉了 ——
 *     那句只留在工具描述里。重测（P1）：9 会抓到「定时任务的执行会话」「 shell 命令」这类术语表里的固定叫法，
 *     8 再加上「读写主题记忆文件」「会回到这个会话。」—— 都是名词短语，同一个叫法在两处出现是术语统一的结果，
 *     不是规则重复。所以 10 仍是「最灵敏、且不必给术语编豁免」的那个数。
 *
 * 允许名单（`ALLOWED`）与那条机器生成的豁免：
 *   - 机器生成的重复不许进名单，用**算的**：「能力清单」那一行由 `extractToolSummary()` 从同一份 description
 *     的第一句机械拼出来（`src/runtime/capabilities.ts`），两处同源、删哪边都要改生成规则；判据见
 *     `derivedFromDescription()`，它只在「重复串 = 该工具 description 的 summary，且被全角括号包在清单行里」时成立。
 *   - 人和规格明确要求两处都留的，写进 `ALLOWED`，一条一句理由。名单不许拿短词凑数，也不许为了「先让它绿」
 *     加条目；`允许名单不是摆设` 那条测试会把每一条都反查一遍（过期 / 对不上都红）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { extractToolSummary } from '../src/runtime/capabilities.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SNAPSHOTS = path.join(REPO_ROOT, 'test/__snapshots__/prompts');
const SCENARIOS = ['assistant-dm', 'dev-dm', 'subagent', 'work-order', 'routine'] as const;

/** 整句栏的最小长度（§1.1）。理由见文件头。 */
const MIN_SENTENCE = 12;

/** 子串栏的最小长度（§1.1）。理由见文件头。 */
const MIN_SHARED_RUN = 10;

/** 「中文句子」的判据：不含汉字的串不归这条不变量管（英文短语的重复由 T-f 的 300 字上限管）。 */
const HAN = /[\u3400-\u4dbf\u4e00-\u9fff]/;

// -----------------------------------------------------------------------------
// 0. 允许名单
// -----------------------------------------------------------------------------

interface AllowedRepeat {
  /** 允许「system 里一份 + description 里一份」的原文（另一栏比它短时按包含判定）。 */
  text: string;
  /** 为什么删不掉。写不出一句具体理由的，就不该在这张表里。 */
  reason: string;
}

const ALLOWED: readonly AllowedRepeat[] = [
  {
    text: '完成了一个以后会重复的多步流程时，提议用 skill_save 保存，不要自动保存。',
    reason:
      'K-d §4 有意共用常量 SKILL_SAVE_HINT（src/domain/skills-index.ts:30）：索引那句与 skill_save 的描述逐字同源，就是为了不许说法漂移；删 system 那句会让索引不再提示保存技能，删 description 那句是改工具描述（T-f 的范围）',
  },
  // 「上图 / 附件 / 截图见上」那条在 T-f 段 1（D212）删掉了：§2.4 把 `prompts/tools/send_file.md` 里那句收掉，
  // 只剩 `prompts/kernel/send-file.md` 一处，重复消失后这条名单条目就过期了（`允许名单不是摆设` 会把它抓出来）。
];

// -----------------------------------------------------------------------------
// 1. 读快照
// -----------------------------------------------------------------------------

/** 一侧的出处：在哪一段 / 哪个工具的 description；`line` 是快照文件里的行号（1 基），失败信息里直接点过去。 */
interface Side {
  where: string;
  line: number;
}

interface Conflict {
  /** `sentence` = 整句栏；`run` = 子串栏。 */
  column: 'sentence' | 'run';
  kind: 'system↔description' | 'system↔system' | 'description↔description';
  scenario: string;
  /** 重复的原文（整句栏是那一句，子串栏是能对齐的最长连续串）。 */
  text: string;
  left: Side;
  right: Side;
}

interface Section {
  name: string;
  line: number;
  text: string;
}

interface ToolDescription {
  tool: string;
  line: number;
  text: string;
}

interface ParsedSnapshot {
  scenario: string;
  sections: Section[];
  descriptions: ToolDescription[];
}

function readSnapshot(scenario: string, dir: string): ParsedSnapshot {
  const lines = fs.readFileSync(path.join(dir, `${scenario}.txt`), 'utf-8').split('\n');
  const sections: Section[] = [];
  const descriptions: ToolDescription[] = [];

  let cursor = 0;
  while (cursor < lines.length) {
    // 事件样本（D228）按一段 system 处理：规则只许在 `thread/*.md` 说一次，事件里再写一遍就是 system↔system 冲突。
    const systemHeader =
      /^=== system · (.+?)（[^）]*）===$/.exec(lines[cursor]) ?? /^=== (event · .+?)（[^）]*）===$/.exec(lines[cursor]);
    const toolsHeader = /^=== tools（.*）===$/.exec(lines[cursor]);
    if (!systemHeader && !toolsHeader) {
      cursor += 1;
      continue;
    }
    let end = cursor + 1;
    while (end < lines.length && !lines[end].startsWith('=== ')) end += 1;
    const body = lines.slice(cursor + 1, end).join('\n').replace(/^\n/, '').trimEnd();

    if (systemHeader) {
      sections.push({ name: systemHeader[1], line: cursor + 1, text: body });
    } else {
      const start = body.indexOf('[');
      const stop = body.lastIndexOf(']');
      assert.ok(start >= 0 && stop > start, `${scenario}: tools 段里找不到 JSON 数组`);
      const parsed = JSON.parse(body.slice(start, stop + 1)) as { function?: { name?: string; description?: string } }[];
      for (const entry of parsed) {
        const name = entry.function?.name;
        const description = entry.function?.description;
        if (!name || typeof description !== 'string') continue;
        descriptions.push({ tool: name, line: descriptionLine(lines, cursor, name), text: description });
      }
    }
    cursor = end;
  }

  assert.ok(sections.length > 0, `${scenario}: 快照里没有 system 段`);
  assert.ok(descriptions.length > 0, `${scenario}: 快照里没有工具 description`);
  return { scenario, sections, descriptions };
}

/** 某个工具的 `"description"` 在快照里的行号：先找 `"name": "<tool>"`，再找它后面第一处 description。 */
function descriptionLine(lines: readonly string[], toolsHeader: number, tool: string): number {
  const nameAt = lines.findIndex((line, index) => index > toolsHeader && line.includes(`"name": "${tool}"`));
  if (nameAt < 0) return toolsHeader + 1;
  for (let index = nameAt + 1; index < lines.length; index += 1) {
    if (lines[index].includes('"description":')) return index + 1;
    if (lines[index].startsWith('=== ')) break;
  }
  return nameAt + 1;
}

function readSnapshots(dir: string): ParsedSnapshot[] {
  return SCENARIOS.map((scenario) => readSnapshot(scenario, dir));
}

// -----------------------------------------------------------------------------
// 2. 检测
// -----------------------------------------------------------------------------

/** 按 `。！？` 与换行切句、去掉列表符，只留长度够的（§1.1 的「整句」）。 */
function splitSentences(text: string): string[] {
  return text
    .split(/[。！？\n]/)
    .map((sentence) => sentence.replace(/^\s*(?:[-*•]|\d+[.、])\s*/, '').trim())
    .filter((sentence) => sentence.length >= MIN_SENTENCE);
}

/**
 * description 里与某一段 system 共有的、含汉字的最长连续串。按窗口扫、窗口内不筛汉字：
 * `skill_save` 这 10 个 ASCII 字符夹在中文句子中间，不该把一句话切成两半（筛汉字放在整串上做）。
 */
function sharedRuns(systemText: string, description: string): string[] {
  const windows = new Set<string>();
  for (let index = 0; index + MIN_SHARED_RUN <= systemText.length; index += 1) {
    windows.add(systemText.slice(index, index + MIN_SHARED_RUN));
  }
  const runs: string[] = [];
  let start = -1;
  for (let index = 0; index + MIN_SHARED_RUN <= description.length; index += 1) {
    const hit = windows.has(description.slice(index, index + MIN_SHARED_RUN));
    if (hit && start < 0) start = index;
    if (!hit && start >= 0) {
      runs.push(description.slice(start, index - 1 + MIN_SHARED_RUN));
      start = -1;
    }
  }
  if (start >= 0) runs.push(description.slice(start));
  return runs.filter((run) => run.length >= MIN_SHARED_RUN && HAN.test(run));
}

/** 两栏、三个方向的全部命中（还没过允许名单）。 */
function findConflicts(snapshots: readonly ParsedSnapshot[]): Conflict[] {
  const conflicts: Conflict[] = [];
  for (const snapshot of snapshots) {
    const { scenario, sections, descriptions } = snapshot;

    for (const section of sections) {
      const sentences = splitSentences(section.text).filter((sentence) => HAN.test(sentence));
      for (const description of descriptions) {
        const theirs = new Set(splitSentences(description.text));
        for (const sentence of sentences) {
          if (!theirs.has(sentence)) continue;
          conflicts.push({
            column: 'sentence',
            kind: 'system↔description',
            scenario,
            text: sentence,
            left: { where: `system · ${section.name}`, line: section.line },
            right: { where: `description · ${description.tool}`, line: description.line },
          });
        }
        // 子串栏
        for (const run of sharedRuns(section.text, description.text)) {
          conflicts.push({
            column: 'run',
            kind: 'system↔description',
            scenario,
            text: run,
            left: { where: `system · ${section.name}`, line: section.line },
            right: { where: `description · ${description.tool}`, line: description.line },
          });
        }
      }
    }

    for (let left = 0; left < sections.length; left += 1) {
      for (let right = left + 1; right < sections.length; right += 1) {
        const theirs = new Set(splitSentences(sections[right].text));
        for (const sentence of splitSentences(sections[left].text)) {
          if (!HAN.test(sentence) || !theirs.has(sentence)) continue;
          conflicts.push({
            column: 'sentence',
            kind: 'system↔system',
            scenario,
            text: sentence,
            left: { where: `system · ${sections[left].name}`, line: sections[left].line },
            right: { where: `system · ${sections[right].name}`, line: sections[right].line },
          });
        }
      }
    }

    for (let left = 0; left < descriptions.length; left += 1) {
      for (let right = left + 1; right < descriptions.length; right += 1) {
        const theirs = new Set(splitSentences(descriptions[right].text));
        for (const sentence of splitSentences(descriptions[left].text)) {
          if (!HAN.test(sentence) || !theirs.has(sentence)) continue;
          conflicts.push({
            column: 'sentence',
            kind: 'description↔description',
            scenario,
            text: sentence,
            left: { where: `description · ${descriptions[left].tool}`, line: descriptions[left].line },
            right: { where: `description · ${descriptions[right].tool}`, line: descriptions[right].line },
          });
        }
      }
    }
  }
  return conflicts;
}

/**
 * 机器生成的那一类：能力清单行里的 `（summary）` 就是该工具 description 的第一句
 * （`src/runtime/capabilities.ts` 的 `extractToolSummary`，同一份 description 算出来的）。
 */
function derivedFromDescription(snapshot: ParsedSnapshot, conflict: Conflict): boolean {
  if (conflict.kind !== 'system↔description') return false;
  const tool = conflict.right.where.replace('description · ', '');
  const description = snapshot.descriptions.find((entry) => entry.tool === tool);
  if (!description) return false;
  const summary = extractToolSummary(description.text);
  if (summary.length < MIN_SHARED_RUN || !summary.includes(conflict.text)) return false;
  // 还得真的是「清单那一行」：summary 在 system 里被全角括号包着（`name（summary）`），
  // 不是被谁手抄进了别的句子 —— 手抄的没有全角括号这一层，照样会红。
  return snapshot.sections.some((section) => section.text.includes(`（${summary}）`));
}

function isAllowed(snapshot: ParsedSnapshot, conflict: Conflict): boolean {
  if (derivedFromDescription(snapshot, conflict)) return true;
  return ALLOWED.some((entry) => entry.text.includes(conflict.text));
}

function disallowed(snapshots: readonly ParsedSnapshot[], column?: Conflict['column']): Conflict[] {
  const byScenario = new Map(snapshots.map((snapshot) => [snapshot.scenario, snapshot]));
  return findConflicts(snapshots).filter(
    (conflict) =>
      (column === undefined || conflict.column === column) && !isAllowed(byScenario.get(conflict.scenario)!, conflict),
  );
}

// -----------------------------------------------------------------------------
// 3. 失败信息：指到快照行号 + 源文件行号
// -----------------------------------------------------------------------------

/** 提示词正文的源头（`prompts/**` 的模板，与还留在 `src/**` 里的工具描述 / 生成的常量）。 */
const SOURCE_ROOTS = ['prompts', 'src'];
const SOURCE_LINE_LIMIT = 3;
let sourceCache: { file: string; lines: string[] }[] | undefined;

function sourceFiles(): { file: string; lines: string[] }[] {
  if (sourceCache) return sourceCache;
  const files: { file: string; lines: string[] }[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules') walk(full);
        continue;
      }
      if (!/\.(?:ts|md)$/.test(entry.name)) continue;
      files.push({ file: path.relative(REPO_ROOT, full), lines: fs.readFileSync(full, 'utf-8').split('\n') });
    }
  };
  for (const root of SOURCE_ROOTS) {
    const dir = path.join(REPO_ROOT, root);
    if (fs.existsSync(dir)) walk(dir);
  }
  sourceCache = files;
  return files;
}

/** `src/domain/skills-index.ts:30  <那一行原文>`；找不到就如实说找不到（那句话可能是拼出来的）。 */
function sourceHits(text: string): string[] {
  const hits: string[] = [];
  for (const { file, lines } of sourceFiles()) {
    for (let index = 0; index < lines.length; index += 1) {
      if (!lines[index].includes(text)) continue;
      hits.push(`${file}:${index + 1}  ${lines[index].trim().slice(0, 160)}`);
      if (hits.length >= SOURCE_LINE_LIMIT) return hits;
    }
  }
  return hits;
}

function describeConflict(conflict: Conflict, alsoSeenIn: readonly string[]): string {
  const file = `test/__snapshots__/prompts/${conflict.scenario}.txt`;
  const hits = sourceHits(conflict.text);
  return [
    `${conflict.kind}（${conflict.column === 'sentence' ? '整句栏' : '子串栏'}${
      alsoSeenIn.length > 0 ? `；另外 ${alsoSeenIn.join(' / ')} 同` : ''
    }）`,
    `  原文（${conflict.text.length} 字）：${conflict.text}`,
    `  两侧：${conflict.left.where} ↔ ${conflict.right.where}`,
    `  快照：${file}:${conflict.left.line} ↔ ${file}:${conflict.right.line}`,
    ...(hits.length > 0
      ? hits.map((hit) => `  源文件：${hit}`)
      : ['  源文件：没找到逐字出处（这句话可能是模板拼出来的，按上面的段名去查）']),
  ].join('\n');
}

/** 同一段重复会在五个场景里各报一次：按「两栏 + 两侧 + 原文」归并，只打一遍。 */
function groupConflicts(conflicts: readonly Conflict[]): { conflict: Conflict; alsoSeenIn: string[] }[] {
  const groups = new Map<string, { conflict: Conflict; alsoSeenIn: string[] }>();
  for (const conflict of conflicts) {
    const key = [conflict.column, conflict.kind, conflict.left.where, conflict.right.where, conflict.text].join('|');
    const existing = groups.get(key);
    if (existing) existing.alsoSeenIn.push(conflict.scenario);
    else groups.set(key, { conflict, alsoSeenIn: [] });
  }
  return [...groups.values()];
}

function report(headline: string, conflicts: readonly Conflict[]): string {
  return [
    headline,
    ...groupConflicts(conflicts).map((group, index) => `\n${index + 1}. ${describeConflict(group.conflict, group.alsoSeenIn)}`),
    '\n怎么办：删掉其中一边（把规则留在它真正生效的那一侧）；确实删不掉的写进 ALLOWED 并写清为什么。',
  ].join('\n');
}

// -----------------------------------------------------------------------------
// 4. 门禁
// -----------------------------------------------------------------------------

test('整句栏：≥12 字的同一句话不许发两遍（system↔description、system↔system、description↔description）', () => {
  const snapshots = readSnapshots(SNAPSHOTS);
  const conflicts = disallowed(snapshots, 'sentence');
  assert.deepEqual(
    conflicts.map((conflict) => `${conflict.column} ${conflict.kind} ${conflict.text}`),
    [],
    report(`整句栏查到 ${conflicts.length} 处同一句话发了两遍（长度 ≥ ${MIN_SENTENCE} 字，逐字相同）：`, conflicts),
  );
});

test('子串栏：含汉字、连续 ≥10 字的片段不许同时出现在 system 与工具 description 里', () => {
  const snapshots = readSnapshots(SNAPSHOTS);
  const conflicts = disallowed(snapshots, 'run');
  assert.deepEqual(
    conflicts.map((conflict) => `${conflict.column} ${conflict.kind} ${conflict.text}`),
    [],
    report(`子串栏查到 ${conflicts.length} 处同一段话发了两遍（含汉字、连续 ≥ ${MIN_SHARED_RUN} 字）：`, conflicts),
  );
});

test('允许名单不是摆设：每条豁免都仍被检出、两边都还在；检测器也没瞎', () => {
  const snapshots = readSnapshots(SNAPSHOTS);
  const conflicts = findConflicts(snapshots);
  assert.ok(
    conflicts.length > 0,
    '五份快照里一处重复都没检出：检测器的解析大概坏了，先修它（别把「0 处」当成好事）',
  );

  const problems: string[] = [];
  for (const entry of ALLOWED) {
    assert.ok(entry.reason.trim().length >= 10, `允许名单这条没写清理由：${entry.text}`);
    assert.ok(entry.text.length >= MIN_SHARED_RUN, `允许名单这条比阈值还短，别拿短词凑数：${entry.text}`);
    const covered = conflicts.filter((conflict) => entry.text.includes(conflict.text));
    if (covered.length === 0) {
      problems.push(`${entry.text}\n    豁免已过期：已经不在「system + 工具 description」两边同时出现，删掉这一条`);
      continue;
    }
    const inSystem = snapshots.some((snapshot) =>
      snapshot.sections.some((section) => section.text.includes(entry.text)),
    );
    const inDescription = snapshots.some((snapshot) =>
      snapshot.descriptions.some((description) => description.text.includes(entry.text)),
    );
    if (!inSystem || !inDescription) {
      const missing = [!inSystem ? 'system 侧没有这句话' : '', !inDescription ? '工具 description 侧没有这句话' : ''];
      problems.push(`${entry.text}\n    豁免对不上：${missing.filter(Boolean).join('、')}（改过措辞就把这条删掉或改准）`);
    }
  }

  // P1 已将所有内置工具（含 tool_search / skill_save / stop_all_work）收口进 `prompts/kernel/capabilities.md`
  // 单一来源，不再走 `extractToolSummary` 兜底；`derivedFromDescription` 仅留给未入表的第三方自定义扩展。
  assert.deepEqual(problems, [], `允许名单里有失效条目：\n${problems.join('\n')}`);
});

test('机器生成豁免必须仍被命中：未入表扩展工具按 description 派生的 summary 获得豁免', () => {
  // P1 将所有内置工具收口进 prompts/kernel/capabilities.md 单一来源表后，真实快照中已无机器派生摘要；
  // 但未入表的第三方自定义扩展工具仍会走 extractToolSummary 并在清单输出「（summary）」，
  // 此处使用合成快照验证 derivedFromDescription 豁免判定逻辑正常生效。
  const summaryText = '这是用于测试派生摘要豁免机制的扩展工具第一句说明';
  const snapshot: ParsedSnapshot = {
    scenario: 'assistant-dm',
    sections: [
      {
        name: 'instructions',
        line: 10,
        text: `## 当前可用能力与工具
- 自定义扩展：synthetic_custom_tool（${summaryText}）`,
      },
    ],
    descriptions: [
      {
        tool: 'synthetic_custom_tool',
        line: 100,
        text: `${summaryText}。后续详细参数说明与注意事项。`,
      },
    ],
  };

  const conflicts = findConflicts([snapshot]);
  assert.ok(conflicts.length > 0, '未检出合成扩展工具与系统提示间的文本重叠');

  // 必须全部被 derivedFromDescription 命中并豁免
  const derivedHits = conflicts.filter((conflict) => derivedFromDescription(snapshot, conflict));
  assert.equal(derivedHits.length, conflicts.length, '派生摘要应全被 derivedFromDescription 命中');

  // 经过 isAllowed 放行后，disallowed 过滤结果为空
  const unallowed = conflicts.filter((conflict) => !isAllowed(snapshot, conflict));
  assert.deepEqual(unallowed, [], '合成派生冲突应全部通过 isAllowed 豁免');

  // 负对照：若是手抄未加全角括号包裹 summary，derivedFromDescription 必须拒放
  const handwrittenSnapshot: ParsedSnapshot = {
    ...snapshot,
    sections: [
      {
        name: 'instructions',
        line: 10,
        text: `## 当前可用能力与工具
- 自定义扩展：synthetic_custom_tool: ${summaryText}`,
      },
    ],
  };
  const handwrittenConflicts = findConflicts([handwrittenSnapshot]);
  assert.ok(handwrittenConflicts.length > 0);
  assert.ok(
    handwrittenConflicts.every((c) => !derivedFromDescription(handwrittenSnapshot, c)),
    '手抄未被全角括号包裹的重复不应被 derivedFromDescription 豁免',
  );
});

test('失败信息能指到源文件:行号（红了要能直接去删，不用再 grep）', () => {
  // 「上图 / 附件 / 截图见上」原本是这条用例的夹具（`prompts/kernel/send-file.md` 与 `send_file` 的
  // description 各一份）。T-f 段 1（D212）按规格 §2.4 / §2.6 把 description 那一份收掉了，重复随之消失 ——
  // 夹具换成一份合成副本，报告里两侧仍然要能指到快照的文件:行号。
  const sentence = '派生夹具：这一句话是故意在系统提示与工具描述里各写一份的。';
  const dir = copyWith({
    'assistant-dm': (text) => injectIntoDescription(injectIntoSection(text, 'instructions', sentence), 'send_file', sentence),
  });
  const picture = report('合成副本里的重复：', disallowed(readSnapshots(dir)));
  assert.match(picture, /test\/__snapshots__\/prompts\/assistant-dm\.txt:\d+/, picture);

  // 共用常量那一条：原文只在常量定义里写一次，description 由 `prompts/tools/skill_save.md` 的 `{{hint}}` 代入
  // `SKILL_SAVE_HINT` 拼出来 —— 这正是它进允许名单的理由（K-d §4），所以这里顺带把「还在共用同一个常量」也锁住。
  const hint = sourceHits(ALLOWED[0].text).join('\n');
  assert.match(hint, /src\/domain\/skills-index\.ts:\d+/, hint);
  const skillsPlugin = fs.readFileSync(path.join(REPO_ROOT, 'src/plugins/skills.ts'), 'utf-8');
  assert.match(
    skillsPlugin,
    /renderPrompt\('tools\/skill_save', \{ hint: SKILL_SAVE_HINT \}\)/,
    'skill_save 的描述不再用 SKILL_SAVE_HINT 拼了：允许名单里那条的理由要跟着重写',
  );
});

// -----------------------------------------------------------------------------
// 5. 反控：往快照副本里塞重复，必须红
// -----------------------------------------------------------------------------

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-prompt-dedup-test-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

/** 只在临时副本上动刀：真实快照与 `prompts/**` 一个字节都不许改（T-e 的红线）。 */
function copyWith(mutate: Record<string, (text: string) => string>): string {
  const dir = fs.mkdtempSync(path.join(scratch, 'snapshots-'));
  for (const scenario of SCENARIOS) {
    const source = fs.readFileSync(path.join(SNAPSHOTS, `${scenario}.txt`), 'utf-8');
    fs.writeFileSync(path.join(dir, `${scenario}.txt`), mutate[scenario] ? mutate[scenario](source) : source);
  }
  return dir;
}

function injectIntoSection(text: string, section: string, sentence: string): string {
  const header = text.indexOf(`=== system · ${section}（`);
  assert.ok(header >= 0, `夹具没找到 system · ${section} 段`);
  const bodyStart = text.indexOf('\n', header) + 1;
  return `${text.slice(0, bodyStart)}${sentence}\n${text.slice(bodyStart)}`;
}

function injectIntoDescription(text: string, tool: string, sentence: string): string {
  const nameAt = text.indexOf(`"name": "${tool}"`);
  assert.ok(nameAt >= 0, `夹具没找到 ${tool} 的 name 字段`);
  const key = '"description": "';
  const at = text.indexOf(key, nameAt);
  assert.ok(at >= 0, `夹具没找到 ${tool} 的 description 字段`);
  const insertAt = at + key.length;
  return `${text.slice(0, insertAt)}${sentence}${text.slice(insertAt)}`;
}

test('反控：粘一句重复进快照副本 —— 三个方向（system↔description、两段 system、两个 description）各自必须红', () => {
  const acrossGroups = '反控暗号甲：这一句是故意在系统提示与工具描述里各写一份的。';
  const acrossSections = '反控暗号乙：这一句是故意在两个系统提示段里各写一份的。';
  const acrossDescriptions = '反控暗号丙：这一句是故意在两个工具描述里各写一份的。';

  const dir = copyWith({
    'assistant-dm': (text) =>
      injectIntoDescription(injectIntoSection(text, 'instructions', acrossGroups), 'send_file', acrossGroups),
    'dev-dm': (text) => injectIntoSection(injectIntoSection(text, 'soul', acrossSections), 'workspace-rules', acrossSections),
    subagent: (text) =>
      injectIntoDescription(injectIntoDescription(text, 'send_file', acrossDescriptions), 'memory', acrossDescriptions),
  });

  // 夹具确实只改了副本：真实快照里没有这些暗号。
  for (const scenario of SCENARIOS) {
    const original = fs.readFileSync(path.join(SNAPSHOTS, `${scenario}.txt`), 'utf-8');
    for (const sentinel of [acrossGroups, acrossSections, acrossDescriptions]) {
      assert.equal(original.includes(sentinel), false, `${scenario}: 真实快照里出现了夹具暗号（夹具写错文件了）`);
    }
  }

  const conflicts = disallowed(readSnapshots(dir));
  const found = (head: string, kind: Conflict['kind']): boolean =>
    conflicts.some((conflict) => conflict.kind === kind && conflict.text.startsWith(head));

  assert.ok(found('反控暗号甲', 'system↔description'), report('反控失败：system ↔ description 的重复没被抓到', conflicts));
  assert.ok(found('反控暗号乙', 'system↔system'), report('反控失败：两段 system 之间的重复没被抓到', conflicts));
  assert.ok(found('反控暗号丙', 'description↔description'), report('反控失败：两个 description 之间的重复没被抓到', conflicts));

  // 副本里除了这三句暗号，不该冒出别的（否则说明检测器会误报，或者夹具把别的东西弄重了）。
  const texts = new Set(conflicts.map((conflict) => conflict.text.replace(/[。！？]$/, '')));
  assert.deepEqual(
    [...texts].sort(),
    [acrossGroups, acrossSections, acrossDescriptions].map((sentinel) => sentinel.replace(/[。！？]$/, '')).sort(),
    report('副本里的命中不止三句暗号：', conflicts),
  );
});

test('事件样本也在扫（D228）：三个场景有 event 段；把 thread/*.md 的规则抄回事件就红', () => {
  for (const scenario of ['subagent', 'work-order', 'routine']) {
    const parsed = readSnapshot(scenario, SNAPSHOTS);
    assert.ok(
      parsed.sections.some((section) => section.name.startsWith('event · ')),
      `${scenario}: 快照里没有事件样本（scripts/prompt-snapshot.ts 的 EVENT_SCENARIOS）`,
    );
  }
  // P1 之前 task-spec 事件的最后一句，与 thread/task.md 的「回合结束即交付」同义重复。抄回去必须红。
  const rule = '回合结束即交付：把结论写在最后一条回复里，不要另调结束工具。';
  const original = fs.readFileSync(path.join(SNAPSHOTS, 'work-order.txt'), 'utf-8');
  assert.ok(original.includes(rule), 'thread/task.md 里那句规则不在快照的 instructions 段里了，换一句当反控');
  const dir = copyWith({
    'work-order': (text) => {
      const header = text.indexOf('=== event · ');
      assert.ok(header >= 0, '夹具没找到 event 段');
      const bodyStart = text.indexOf('\n', header) + 1;
      return `${text.slice(0, bodyStart)}${rule}\n${text.slice(bodyStart)}`;
    },
  });
  const conflicts = disallowed(readSnapshots(dir)).filter((conflict) => conflict.scenario === 'work-order');
  assert.ok(
    conflicts.some((conflict) => conflict.kind === 'system↔system' && conflict.text.startsWith('回合结束即交付')),
    report('反控失败：事件里重复 thread 规则没被抓到', conflicts),
  );
});
