/**
 * T-k / P-g / C8-3：`workspace-rules` 段的按章节注入（`docs/archive/refactor/08-prompts.md` §3.7）。
 *
 * 规则照抄仓库 `AGENTS.md` 顶部的「阅读约定」：
 *   ① 带 `【必读】` 的章节全文注入（章节范围 = 标题到下一个同级或更高级标题之前）；
 *   ② 其余章节只注入标题一行，编号保持原样；
 *   ③ `#` 标题下、第一个 `##` 之前的导语始终全文注入；
 *   ④ 存在 `AGENTS.local.md` 时整份追加，**和 AGENTS 共用同一个 8,000 字符上限**（local 不支持 `【必读】`）。
 *
 * 超限一律降级不抛错：丢其余标题 + local → 按顺序截红线 → 兜底硬截；末尾始终留一行省略说明，并且只
 * `log.warn` 一次（同一份文件不按请求刷日志）。
 *
 * 全部用临时目录 + 纯函数，不碰 `~/.pi-bot`，也不需要起服务。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  AGENTS_PROMPT_LIMIT,
  INSTANCE_AGENTS_PROMPT_LIMIT,
  AgentsPromptCache,
  LOCAL_FILE,
  parseAgentsDoc,
  renderWorkspacePrompt,
} from '../src/domain/agents-md.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-agents-sections-'));

after(() => {
  fs.rmSync(scratch, { recursive: true, force: true });
});

/** 每个用例一个干净的工作目录。 */
function workspace(name: string, files: Record<string, string> = {}): string {
  const dir = path.join(scratch, name);
  fs.mkdirSync(dir, { recursive: true });
  for (const [file, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, file), body);
  return dir;
}

/** 一份结构完整的 AGENTS：导语 + 一条红线 + 两条普通章节 + 一个带 `###` 的子结构。 */
const DOC = `# 仓库规则

写给在这个目录里干活的 Bot。导语里的每一行都要进提示词。

## 1. 【必读】红线

- RED-ONE 生产目录只读。
- RED-ONE 提交前跑 \`npm run check\`。

## 2. 常用命令

- COMMAND-BODY 这一行不该进提示词。

\`\`\`bash
# 这个是代码块里的注释，不是标题
npm test
\`\`\`

### 2.1 子章节

- NESTED-BODY 更深一层的标题属于上一节的正文，既然是普通章节就也不该出现。

## 3. 目录

- DIR-BODY 这一行不该进提示词。
`;

/** 取提示词里的一段（`（来自 X）` 之后）。 */
const bodyOf = (text: string) => text.slice(text.indexOf('\n') + 1);

/** 跑一段渲染并把 stderr 收走：故意超限的用例不该把 warning 刷进 `npm test` 的输出。 */
function captureWarnings<T>(run: () => T): { result: T; warnings: string[] } {
  const warnings: string[] = [];
  const original = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: unknown) => {
    warnings.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    return { result: run(), warnings };
  } finally {
    process.stderr.write = original;
  }
}

test('a+b. 红线章节全文、其余只留标题、导语始终全文', () => {
  const root = workspace('shape', { 'AGENTS.md': DOC });
  const cache = new AgentsPromptCache({ windowMs: 0 });
  const prompt = cache.promptFor(root);
  assert.ok(prompt, '有 AGENTS.md 就该有 workspace-rules 段');

  assert.equal(prompt.degraded, 'none');
  assert.equal(prompt.files.join(','), 'AGENTS.md');

  // a. 红线章节：标题 + 正文一字不少。
  assert.match(prompt.text, /^（来自 AGENTS\.md）$/m);
  assert.ok(prompt.text.includes('## 1. 【必读】红线'));
  assert.ok(prompt.text.includes('- RED-ONE 生产目录只读。'));
  assert.ok(prompt.text.includes('- RED-ONE 提交前跑 `npm run check`。'));

  // a. 其余章节：只有标题一行，编号原样，正文（含 `###` 子节、代码块）一律不出现。
  assert.ok(prompt.text.includes('\n## 2. 常用命令\n'));
  assert.ok(prompt.text.includes('\n## 3. 目录'));
  assert.ok(!prompt.text.includes('COMMAND-BODY'), '普通章节的正文不该进提示词');
  assert.ok(!prompt.text.includes('NESTED-BODY'), '`###` 子节属于普通章节，也不该进');
  assert.ok(!prompt.text.includes('DIR-BODY'));
  assert.ok(!prompt.text.includes('## 2.1 子章节'), '`###` 子节标题不该单独成行');
  assert.ok(!prompt.text.includes('代码块里的注释'), 'fenced code block 里的 `#` 不是标题');

  // b. 导语（含 `#` 标题行）始终全文。
  assert.ok(prompt.text.includes('# 仓库规则'));
  assert.ok(prompt.text.includes('写给在这个目录里干活的 Bot。导语里的每一行都要进提示词。'));

  // 字符数口径：不含 `（来自 …）` 标签；注入总长 = 标签 + 正文。
  assert.equal(prompt.sectionsChars, bodyOf(prompt.text).length);
  assert.equal(prompt.totalChars, prompt.text.length);
  assert.equal(prompt.fullChars, prompt.totalChars);
});

test('f. 没有 `【必读】` 标记 / 文件不存在 / 空文件', () => {
  const cache = new AgentsPromptCache({ windowMs: 0 });

  // 没有标记 → 只剩导语 + 全部标题，正文一行都不进（这是「阅读约定」的兜底形态）。
  const plain = workspace('plain', {
    'AGENTS.md': '# 无标记\n\n导语照旧。\n\n## 一\n\n- PLAIN-BODY-1\n\n## 二\n\n- PLAIN-BODY-2\n',
  });
  const prompt = cache.promptFor(plain);
  assert.ok(prompt);
  assert.equal(prompt.degraded, 'none');
  assert.ok(prompt.text.includes('导语照旧。'));
  assert.ok(prompt.text.includes('\n## 一\n'));
  assert.ok(prompt.text.includes('\n## 二'));
  assert.ok(!prompt.text.includes('PLAIN-BODY'));

  // 目录里什么都没有 → 整个段不出现（`identity` 段返回 undefined）。
  assert.equal(cache.promptFor(workspace('empty-dir')), undefined);

  // 空文件 / 只有空白 → 同上，不能注入一个空的 `（来自 …）`。
  assert.equal(cache.promptFor(workspace('blank', { 'AGENTS.md': '  \n\n\t\n' })), undefined);

  // 没有 AGENTS.md 时退回 CLAUDE.md（老仓库），规则一样。
  const claude = workspace('claude', { 'CLAUDE.md': '# 老仓库\n\n导语。\n\n## 1. 【必读】红线\n\n- CLAUDE-RED\n' });
  const fallback = cache.promptFor(claude);
  assert.ok(fallback);
  assert.deepEqual(fallback.files, ['CLAUDE.md']);
  assert.match(fallback.text, /^（来自 CLAUDE\.md）$/m);
  assert.ok(fallback.text.includes('CLAUDE-RED'));

  // 标题都不存在的纯文本：整段当导语，不崩。
  const parsed = parseAgentsDoc('  只有一行没有标题的文本  ');
  assert.deepEqual(parsed, { title: '', intro: '只有一行没有标题的文本', sections: [] });
});

test('c. 超过 8,000：保红线 → 保导语 → 追加省略说明，且不抛错、不静默', () => {
  // 五条红线各 2,500 字符：连「只留红线」都装不下 → 走到截断那一级。
  const fat = Array.from({ length: 5 }, (_, i) => `## ${i + 1}. 【必读】红线 ${i + 1}\n\n${`RED-${i + 1} `.repeat(400)}`).join(
    '\n\n',
  );
  const doc = `# 超长仓库\n\nINTRO-MARKER 这段导语优先级低于红线。\n\n${fat}\n\n## 9. 目录\n\n- 不该出现\n`;
  const root = workspace('oversize', { 'AGENTS.md': doc });

  const { result: prompt, warnings } = captureWarnings(() => {
    const cache = new AgentsPromptCache({ windowMs: 0 });
    const first = cache.promptFor(root);
    cache.promptFor(root); // 第二次渲染：同一份文件不该再吼一遍
    return first;
  });
  assert.ok(prompt, '超限也要给出一份能用的提示词，不能抛');
  assert.equal(prompt.degraded, 'truncated');
  assert.ok(prompt.text.length <= AGENTS_PROMPT_LIMIT, `注入文本 ${prompt.text.length} 超过了 ${AGENTS_PROMPT_LIMIT}`);
  assert.ok(prompt.fullChars > AGENTS_PROMPT_LIMIT, 'fullChars 要报未降级的长度');

  // 保红线：第一节按顺序留、最后一节截断；导语优先级更低，红线放不下时一并省略。
  assert.ok(prompt.text.includes('## 1. 【必读】红线 1'));
  assert.ok(prompt.text.includes('RED-1 RED-1'), '红线正文要尽量留到装不下为止');
  assert.ok(prompt.text.includes('…（本节因超预算截断）'));
  assert.ok(!prompt.text.includes('INTRO-MARKER'), '红线都放不完整时导语让位');
  assert.ok(!prompt.text.includes('## 9. 目录'), '其余章节的标题在降级时一律省略');

  // 末尾一行省略说明，指名去读原文件。
  const lines = prompt.text.trimEnd().split('\n');
  assert.equal(lines[lines.length - 1], '（其余章节因超预算省略，见 `AGENTS.md`）');

  // log.warn：一次，带实际字符数。
  const mentioned = warnings.filter((line) => line.includes('超过 8000 上限'));
  assert.equal(mentioned.length, 1, `应当只 warn 一次，实际 ${mentioned.length} 次：${warnings.join('')}`);
  assert.match(mentioned[0], new RegExp(`工作目录规则 ${prompt.fullChars} 字符，超过 8000 上限：降级为 truncated`));
});

test('c2. 只超一点点：丢掉其余标题和 local，红线 + 导语完整保留', () => {
  // 红线 + 导语很短，普通章节的标题很多，把总量顶过 8,000。
  const filler = Array.from({ length: 260 }, (_, i) => `## ${i + 100}. 章节标题占位 ${'标'.repeat(28)}`).join('\n\n');
  const doc = `# 边界仓库\n\nINTRO-KEEP 导语要留。\n\n## 1. 【必读】红线\n\n- RED-KEEP 只读。\n\n${filler}\n`;
  const root = workspace('oversize-headings', { 'AGENTS.md': doc });
  const { result: prompt, warnings } = captureWarnings(() => new AgentsPromptCache({ windowMs: 0 }).promptFor(root));
  assert.ok(prompt);
  assert.equal(prompt.degraded, 'no-extras');
  assert.ok(prompt.fullChars > AGENTS_PROMPT_LIMIT);
  assert.ok(prompt.text.length <= AGENTS_PROMPT_LIMIT);
  assert.equal(warnings.filter((line) => line.includes('降级为 no-extras')).length, 1, '降级要 log.warn 一次');

  assert.ok(prompt.text.includes('INTRO-KEEP'), '这一级导语必须留');
  assert.ok(prompt.text.includes('- RED-KEEP 只读。'), '红线必须完整');
  assert.ok(!prompt.text.includes('章节标题占位'), '其余章节的标题被省略');
  assert.ok(prompt.text.includes('（其余章节因超预算省略，见 `AGENTS.md`）'));
});

test('d. 存在 AGENTS.local.md：整份追加，和 AGENTS 共用同一个上限', () => {
  const small = `# 本部署\n\n- LOCAL-SMALL 开发机 dev-vps，端口 3211。\n`;
  const root = workspace('local', { 'AGENTS.md': DOC, [LOCAL_FILE]: small });
  const cache = new AgentsPromptCache({ windowMs: 0 });
  const prompt = cache.promptFor(root);
  assert.ok(prompt);
  assert.equal(prompt.degraded, 'none');
  assert.deepEqual(prompt.files, ['AGENTS.md', LOCAL_FILE]);
  assert.match(prompt.text, /^（来自 AGENTS\.local\.md）$/m);
  assert.ok(prompt.text.includes('LOCAL-SMALL 开发机 dev-vps'));
  assert.equal(prompt.totalChars, prompt.text.length);
  assert.equal(prompt.fullChars, prompt.totalChars);

  // local 不支持 `【必读】`：整份进，标记本身不改变行为（它只是正文里的几个字）。
  const marked = workspace('local-marked', {
    'AGENTS.md': DOC,
    [LOCAL_FILE]: '# 本部署\n\n## 1. 【必读】其实不解析\n\n- LOCAL-MARKED 全文进。\n',
  });
  const prompt2 = new AgentsPromptCache({ windowMs: 0 }).promptFor(marked);
  assert.ok(prompt2);
  assert.ok(prompt2.text.includes('- LOCAL-MARKED 全文进。'), 'local 整份注入，不看标记');
  assert.ok(prompt2.text.includes('## 1. 【必读】其实不解析'), 'local 的标题也原样进（没有「只留标题」这回事）');

  // 共用上限：local 自己就 9,000 字符 → 超限时优先保 AGENTS 的红线，local 整体让位。
  const fatLocal = `# 本部署\n\n- LOCAL-FAT ${'详'.repeat(9_000)}\n`;
  const fatRoot = workspace('local-fat', { 'AGENTS.md': DOC, [LOCAL_FILE]: fatLocal });
  const { result: prompt3 } = captureWarnings(() => new AgentsPromptCache({ windowMs: 0 }).promptFor(fatRoot));
  assert.ok(prompt3);
  assert.equal(prompt3.degraded, 'no-extras');
  assert.ok(prompt3.text.length <= AGENTS_PROMPT_LIMIT);
  assert.ok(prompt3.text.includes('- RED-ONE 生产目录只读。'), '红线优先');
  assert.ok(prompt3.text.includes('导语里的每一行都要进提示词'), '导语在这一级仍然保留');
  assert.ok(!prompt3.text.includes('LOCAL-FAT'), 'local 在超限时整体让位');
});

test('e. 缓存：窗口内不发 syscall，窗口外只 stat 不重读，缺文件不会被记成永久缺失', () => {
  const root = workspace('cached', { 'AGENTS.md': DOC });
  const file = path.join(root, 'AGENTS.md');
  let clock = 1_000_000;
  const cache = new AgentsPromptCache({ windowMs: 1_000, now: () => clock });

  const first = cache.promptFor(root);
  assert.ok(first);
  assert.equal(cache.readCount(), 1, '第一次要真的读文件');
  assert.equal(cache.statCount(), 2, 'AGENTS.md + 缺席的 AGENTS.local.md');
  assert.ok(first.text.includes('RED-ONE'));

  // 同一时刻再渲染（同一个请求循环里很常见）：一次 syscall 都不发。
  assert.deepEqual(cache.promptFor(root), first);
  assert.equal(cache.statCount(), 2);
  assert.equal(cache.readCount(), 1);

  // 窗口过了：重新 stat（stamp 没变）但不读文件。
  clock += 5_000;
  assert.deepEqual(cache.promptFor(root), first);
  assert.equal(cache.statCount(), 4);
  assert.equal(cache.readCount(), 1, 'mtime + size 没变就不该重读');

  // 内容变了（长度也变，保证 stamp 一定变）→ 重读一次。
  fs.writeFileSync(file, `${DOC}\n## 4. 新增章节\n\n- NEW-BODY\n`);
  clock += 5_000;
  const updated = cache.promptFor(root);
  assert.ok(updated?.text.includes('\n## 4. 新增章节'));
  assert.equal(cache.readCount(), 2);

  // 新建的 AGENTS.local.md 必须能被读到（缺失状态不是永久的）。
  fs.writeFileSync(path.join(root, LOCAL_FILE), '# 本部署\n\n- NEW-LOCAL 端口 3229。\n');
  clock += 5_000;
  const withLocal = cache.promptFor(root);
  assert.ok(withLocal?.text.includes('NEW-LOCAL 端口 3229'), '新建 local 文件不能因为缓存而读不到');
  assert.deepEqual(withLocal?.files, ['AGENTS.md', LOCAL_FILE]);

  // 删掉之后也要跟着消失。
  fs.rmSync(path.join(root, LOCAL_FILE));
  clock += 5_000;
  assert.deepEqual(cache.promptFor(root)?.files, ['AGENTS.md']);
});

test('实例规则：仅加载根 AGENTS.md，支持增删、同长度原子替换和缺失缓存刷新', () => {
  const root = workspace('instance-cache', { 'CLAUDE.md': DOC, [LOCAL_FILE]: DOC });
  const file = path.join(root, 'AGENTS.md');
  let clock = 0;
  const cache = new AgentsPromptCache({ now: () => clock });
  assert.equal(cache.instancePromptFor(root), undefined);

  fs.writeFileSync(file, DOC);
  assert.equal(cache.instancePromptFor(root), undefined, '缺失状态在窗口内也会缓存');
  clock += 1_000;
  const first = cache.instancePromptFor(root);
  assert.match(first ?? '', /RED-ONE/);
  assert.match(first ?? '', /## 2\. 常用命令/);
  assert.doesNotMatch(first ?? '', /COMMAND-BODY|CLAUDE\.md|AGENTS\.local\.md/);
  assert.equal(cache.readCount(), 1);

  const timestamps = fs.statSync(file);
  const next = `${file}.tmp`;
  fs.writeFileSync(next, DOC.replaceAll('RED-ONE', 'RED-TWO'));
  fs.utimesSync(next, timestamps.atime, timestamps.mtime);
  fs.renameSync(next, file);
  assert.equal(cache.instancePromptFor(root), first);
  clock += 1_000;
  assert.match(cache.instancePromptFor(root) ?? '', /RED-TWO/);
  assert.equal(cache.readCount(), 2);
  clock += 1_000;
  assert.match(cache.instancePromptFor(root) ?? '', /RED-TWO/);
  assert.equal(cache.readCount(), 2, '时间窗过后未修改的文件只探测不重读');

  fs.unlinkSync(file);
  clock += 1_000;
  assert.equal(cache.instancePromptFor(root), undefined);
});

test('实例规则：同一物理文件不重复注入，不跟随实例文件软链', () => {
  const data = workspace('instance-dedup', { 'AGENTS.md': DOC, [LOCAL_FILE]: 'LOCAL-ONLY' });
  const cache = new AgentsPromptCache();
  assert.equal(cache.instancePromptFor(data, data), undefined);
  assert.match(cache.promptFor(data)?.text ?? '', /LOCAL-ONLY/);
  const repo = workspace('instance-dedup-symlink');
  fs.symlinkSync(path.join(data, 'AGENTS.md'), path.join(repo, 'CLAUDE.md'), 'file');
  assert.equal(cache.instancePromptFor(data, repo), undefined);
  assert.match(cache.promptFor(repo)?.text ?? '', /RED-ONE/);
  assert.equal(cache.instancePromptFor(repo), undefined, '实例根不回退到 CLAUDE.md');

  fs.symlinkSync(path.join(data, 'AGENTS.md'), path.join(repo, 'AGENTS.md'), 'file');
  assert.equal(cache.instancePromptFor(repo), undefined);
});

test('实例规则超限只降级实例段，项目必读和 local 保持完整', () => {
  const data = workspace('instance-large', {
    'AGENTS.md': `# Shared\n\n## 【必读】Shared\n\n${'S'.repeat(INSTANCE_AGENTS_PROMPT_LIMIT + 100)}`,
  });
  const repo = workspace('instance-project-budget', {
    'AGENTS.md': `# Project\n\n## 【必读】Project\n\n${'P'.repeat(7_000)}PROJECT-END`,
    [LOCAL_FILE]: 'LOCAL-ONLY',
  });
  const cache = new AgentsPromptCache();
  const project = cache.promptFor(repo);
  assert.equal(project?.degraded, 'none');
  assert.match(project?.text ?? '', /PROJECT-END[\s\S]*LOCAL-ONLY/);

  const { result, warnings } = captureWarnings(() => {
    const first = cache.instancePromptFor(data, repo);
    cache.instancePromptFor(data, repo);
    return first;
  });
  assert.ok(result && result.length <= INSTANCE_AGENTS_PROMPT_LIMIT);
  assert.match(result, /本节因超预算截断/);
  assert.equal(warnings.filter((line) => line.includes('实例规则')).length, 1);
  assert.deepEqual(cache.promptFor(repo), project);
});

test('仓库真实 AGENTS.md：导语 + 红线全文 + 其余标题 ≤ 上限，非红线正文不进提示词', () => {
  const parsed = parseAgentsDoc(fs.readFileSync(path.join(REPO_ROOT, 'AGENTS.md'), 'utf-8'));
  const prompt = renderWorkspacePrompt({ name: 'AGENTS.md', parsed });
  assert.equal(prompt.degraded, 'none');
  assert.ok(prompt.sectionsChars <= AGENTS_PROMPT_LIMIT, `真实 AGENTS.md 渲染出 ${prompt.sectionsChars} 字符`);

  // 红线章节（标题 + 正文）逐行都要在，一字不能少。
  const required = parsed.sections.filter((section) => section.required);
  assert.ok(required.length >= 1, 'AGENTS.md 至少有一条红线章节');
  for (const section of required) {
    assert.ok(prompt.text.includes(section.heading), `缺红线标题 ${section.heading}`);
    for (const line of section.body.split('\n')) {
      if (line.trim()) assert.ok(prompt.text.includes(line), `红线正文缺行：${line.slice(0, 60)}`);
    }
  }

  // 其余章节：标题在、正文不在（用「全文只出现一次」的正文行断言，避开与红线重复的句子）。
  const others = parsed.sections.filter((section) => !section.required);
  assert.ok(others.length >= 1, 'AGENTS.md 至少有一条普通章节');
  for (const section of others) {
    assert.ok(prompt.text.includes(section.heading), `缺章节标题 ${section.heading}`);
    const probe = section.body
      .split('\n')
      .map((line) => line.trim())
      .find((line) => line.length > 20 && (section.body.split(line).length === 2));
    if (!probe) continue;
    assert.ok(!prompt.text.includes(probe), `普通章节的正文不该进提示词：${probe.slice(0, 60)}`);
  }

  console.log(
    `  真实 AGENTS.md：${prompt.sectionsChars} 字符（不含「（来自 AGENTS.md）」标签），上限 ${AGENTS_PROMPT_LIMIT}，` +
      `全文 ${fs.readFileSync(path.join(REPO_ROOT, 'AGENTS.md'), 'utf-8').length} 字符`,
  );
});
