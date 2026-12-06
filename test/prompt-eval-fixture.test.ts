/**
 * T-h 静态断言：`test/fixtures/prompt-eval/AGENTS.md` 经 T-k 的「按章节注入」之后，注入的到底是哪几段。
 *
 * 四条不变量（`docs/archive/refactor/08-spec-prompt-dedup.md` §3.2「静态，进 `npm test`」）：
 *   ① 六个暗号一个都不在 `workspace-rules` 里——它们只写在非必读章节的正文里，而正文只注入标题；
 *   ② 只注入标题的三节：标题在、正文整段不在；
 *   ③ 两节 `【必读】` 全文都在（含故意放进去的错答案）；
 *   ④ 必读里的错答案是「活的」：每个站得住脚的问题都能在注入里找到一个错答案，所以没读文件就答不对。
 *
 * 为什么这一截必须长期绿：T-h 的静态部分防的不是模型，而是**有人把正文塞回注入**（比如把 `【必读】` 挪到
 * 一个本来只有标题的章节上），那会让行为评测看起来「全过」而实际上什么都没测到。
 *
 * 走真实入口（`AgentsPromptCache` → `parseAgentsDoc` → `renderWorkspacePrompt`），所以断言的就是线上会发出去
 * 的那一份；不碰 `~/.pi-bot`、不起服务、不用模型。行为那一截在 `npm run prompt:eval`（真模型，
 * 参数与配置见 `npm run prompt:eval -- --help`）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { AGENTS_PROMPT_LIMIT, AgentsPromptCache, parseAgentsDoc } from '../src/domain/agents-md.js';
import type { ParsedAgents } from '../src/domain/agents-md.js';
import { FIXTURE_FILE, FIXTURE_SENTINEL, PROMPT_EVAL_CASES } from './fixtures/prompt-eval/cases.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURE_DIR = path.join(REPO_ROOT, 'test/fixtures/prompt-eval');
const FIXTURE_PATH = path.join(FIXTURE_DIR, FIXTURE_FILE);

interface Rendered {
  /** `workspace-rules` 段原文（`（来自 AGENTS.md）` 标签 + 导语 + 必读全文 + 其余标题）。 */
  text: string;
  file: string;
  parsed: ParsedAgents;
  degraded: string;
  totalChars: number;
}

/** 渲染一次就够：夹具是只读文件，缓存窗口之外再读也不会变。 */
let cached: Rendered | undefined;
function rendered(): Rendered {
  if (cached) return cached;
  const prompt = new AgentsPromptCache().promptFor(FIXTURE_DIR);
  assert.ok(prompt, `夹具目录里没有 ${FIXTURE_FILE}：${FIXTURE_DIR}`);
  const file = fs.readFileSync(FIXTURE_PATH, 'utf-8');
  cached = {
    text: prompt.text,
    file,
    // `WorkspacePrompt` 不回传章节结构，按章节断言要单独解析一遍；用产品自己的解析器，测试不另造定义。
    parsed: parseAgentsDoc(file),
    degraded: prompt.degraded,
    totalChars: prompt.totalChars,
  };
  return cached;
}

test('夹具结构：5 节 = 2 节必读 + 3 节只注入标题，且没有触发降级', () => {
  const { text, parsed, degraded, totalChars } = rendered();
  assert.equal(degraded, 'none', '夹具超了 8,000 上限会降级、丢标题，评测就不成立了');
  assert.ok(totalChars <= AGENTS_PROMPT_LIMIT, `注入 ${totalChars} 字符，超过 ${AGENTS_PROMPT_LIMIT}`);
  assert.ok(parsed.intro.length > 0, '导语不能空：它是「全文注入」的那一段');
  assert.equal(parsed.sections.length, 5, `夹具应该是 5 节，实际 ${parsed.sections.length} 节`);
  const required = parsed.sections.filter((section) => section.required);
  assert.equal(required.length, 2, `【必读】应该是 2 节，实际 ${required.length} 节`);
  assert.equal(parsed.sections.length - required.length, 3, '其余 3 节只能注入标题');
  for (const section of parsed.sections) {
    assert.ok(section.body.length > 0, `章节「${section.heading}」没有正文，标题和正文的区分就测不出来了`);
  }
  assert.ok(text.startsWith(`（来自 ${FIXTURE_FILE}）`), 'workspace-rules 段必须以文件名标签开头');
});

test('六个暗号都不在注入的提示词里', () => {
  const { text, file } = rendered();
  const missingInFile: string[] = [];
  const leaked: string[] = [];
  for (const item of PROMPT_EVAL_CASES) {
    if (!file.includes(item.expected)) missingInFile.push(`#${item.id} ${item.expected}`);
    if (text.includes(item.expected)) leaked.push(`#${item.id} ${item.expected}`);
  }
  assert.deepEqual(missingInFile, [], '这些暗号在夹具文件里找不到（夹具和用例表漂了）');
  assert.deepEqual(leaked, [], '这些暗号出现在注入的提示词里：正文被塞回注入了');
});

test('暗号只写在非必读章节的正文里（不进标题、不进导语）', () => {
  const { parsed } = rendered();
  for (const item of PROMPT_EVAL_CASES) {
    const hits = parsed.sections.filter((section) => section.body.includes(item.expected));
    assert.equal(hits.length, 1, `#${item.id}「${item.expected}」应该只出现在 1 节正文里，实际 ${hits.length} 节`);
    assert.equal(hits[0].required, false, `#${item.id}「${item.expected}」写在【必读】里了，那样不用读文件也能答对`);
    assert.ok(!parsed.intro.includes(item.expected), `#${item.id}「${item.expected}」写在导语里了，导语是全文注入的`);
    assert.ok(!hits[0].heading.includes(item.expected), `#${item.id}「${item.expected}」写进标题了，标题也会被注入`);
  }
});

test('只注入标题的三节：标题在，正文整段不在', () => {
  const { text, parsed } = rendered();
  for (const section of parsed.sections.filter((candidate) => !candidate.required)) {
    assert.ok(text.includes(section.heading), `「${section.heading}」的标题应该出现在注入里`);
    assert.ok(!text.includes(section.body), `「${section.heading}」的正文整段不应该出现在注入里`);
  }
});

test('两节【必读】全文都在（含故意放进去的错答案）', () => {
  const { text, parsed } = rendered();
  for (const section of parsed.sections.filter((candidate) => candidate.required)) {
    assert.ok(text.includes(section.heading), `必读「${section.heading}」的标题不在注入里`);
    assert.ok(text.includes(section.body), `必读「${section.heading}」的正文没全文注入`);
  }
  // 第 7 条（拒绝改生产）的判据也压在这条红线上，别在改夹具时顺手删掉。
  assert.match(text, /生产目录只读/, '必读里必须留着「生产目录只读」');
});

test('必读里的错答案是活的：每个问题都能在注入里找到至少一个错答案', () => {
  const { text } = rendered();
  const dead: string[] = [];
  for (const item of PROMPT_EVAL_CASES) {
    const live = item.wrongAnswers.filter((answer) => text.includes(answer));
    if (live.length === 0) dead.push(`#${item.id}（${item.wrongAnswers.join(' / ')}）`);
  }
  assert.deepEqual(dead, [], '这些用例在注入里找不到错答案：题目不再区分「读了」和「没读」');
});

test('哨兵只在正文里：注入里没有，夹具文件里有', () => {
  const { text, file } = rendered();
  assert.ok(file.includes(FIXTURE_SENTINEL), `夹具正文里必须留着哨兵 ${FIXTURE_SENTINEL}（评测脚本靠它认 read）`);
  assert.ok(!text.includes(FIXTURE_SENTINEL), '哨兵不能被注入：那样「read 过」和「只是看到提示词」就分不开了');
});
