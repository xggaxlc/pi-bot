/**
 * 发版说明里的主题名与配色，必须指向**最终交付状态**。
 *
 * 事故（v0.40.34，issue #640）：这一版把同一个主题预设 `cool-slate` 改了名、也改了配色，中间还经过 #633 一版
 * 无彩石墨。CHANGELOG 于是写成「新增『工作室白』主题」，并把 #633 的中间色值（`#eef0f3` / `#e5e8ed` / `#181b20`）
 * 当成交付描述。用户升级后在主题列表里找不到叫「工作室白」的预设（列表里是「极简纯白」），中间那版配色也早被
 * #636 覆盖了。这类错没有任何门禁能发现：说明写什么都能编译、测试也全绿。
 *
 * 两条守卫都只认真值，不在测试里维护手写清单：
 * 1. 主题名：说明里**紧贴**「主题 / 预设 / 配色」出现的 `「…」`（写法见 {@link THEME_NAME_REF}）必须能在
 *    `web/src/lib/theme.ts` 的 `THEME_PRESETS[].label` 里找到。改名前的旧名登记在
 *    {@link RENAMED_THEME_LABELS}，并且只在这一段同时写出该预设**现在的**名字（「旧名 → 新名」那种写法）时放行。
 * 2. 色值：同一批句子里出现的 `#rrggbb` 必须在 `web/src` 里真实存在，中间提交的过渡色会被这条咬住。
 *
 * 适用范围：这两条只对「说明里真的提到了主题」的内容负责，**不要求每个版本都提主题** —— 绝大多数版本不碰
 * 主题，那一段就没有主题名和主题色值可查，守卫在这类版本上什么都不该断言（否则每发一版都会被卡住，然后被注释掉）。
 *
 * 为什么用「紧贴」而不是「段落里出现『主题』二字就整句扫一遍」：这条守卫第一版就是后一种写法，落地当天就在本仓
 * CHANGELOG 上误报——技术细节里有一句「钉住『说明里的主题名与色值必须是最终代码里的真值』」，句子含「主题」，
 * 引号里那句说明就被当成主题名。误报会让人把守卫注释掉，所以取紧贴式：`「X」主题` / `预设「X」` /
 * `改名「X」` 这类才是引用主题名，其它引号一概不管。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { splitChangelogSections } from '../src/contracts/changelog.js';
import { importWeb, repoRoot } from './helpers/web.js';

const themeMod = await importWeb<{ THEME_PRESETS: readonly { id: string; label: string }[] }>('lib/theme');

/** 当前真实存在的预设 —— 从 `web/src/lib/theme.ts` 读，不在测试里抄一份。 */
const presets: readonly { id: string; label: string }[] = themeMod.THEME_PRESETS;
const presetLabels: readonly string[] = presets.map((preset) => preset.label);

/** `web/src` 里出现过的全部颜色（小写、带 `#`）。 */
const webHexColors = collectHexColors(path.join(repoRoot, 'web', 'src'));

/**
 * 改名过的预设：旧名字 → 预设 id。旧名只在这一段同时给出该预设**现在**的名字时才算合格。
 *
 * v0.40.33 及更早：`cool-slate` 叫「锐利石墨」；#636 起叫「极简纯白」（同一个 id，用户的选中状态不变）。
 */
const RENAMED_THEME_LABELS: ReadonlyMap<string, string> = new Map([['锐利石墨', 'cool-slate']]);

/** 引用主题名的写法：引号必须紧贴主题词（前或后）。 */
const THEME_NAME_REF = /「([^」]+)」(?:主题|预设|配色)|(?:主题|预设|配色|改名|改叫|换成|叫作|名为)「([^」]+)」/g;

/** 描述主题的句子：色值守卫只在这些行上生效（名字守卫另按 {@link THEME_NAME_REF} 定位）。 */
const THEME_LINE = /主题|预设|配色/;

const changelog = fs.readFileSync(path.join(repoRoot, 'CHANGELOG.md'), 'utf8');
const newestSection = newestSectionText(changelog);

function newestSectionText(markdown: string): string {
  const [first] = splitChangelogSections(markdown);
  assert.ok(first, 'CHANGELOG 里至少要有一个 `## ` 段落');
  return first.raw;
}

function themeLines(text: string): string[] {
  return text.split('\n').filter((line) => THEME_LINE.test(line));
}

/** 紧贴主题词的 `「…」`（重复出现的名字只算一次，报错信息更好读）。 */
function themeNameRefs(text: string): string[] {
  const names = new Set<string>();
  for (const match of text.matchAll(THEME_NAME_REF)) names.add((match[1] ?? match[2])!);
  return [...names];
}

/** `#rrggbb`（也接受带 alpha 的 `#rrggbbaa`，按前 6 位比较），小写带 `#`。 */
function hexColors(text: string): string[] {
  return [
    ...new Set(
      [...text.matchAll(/#([0-9a-fA-F]{6})(?:[0-9a-fA-F]{2})?(?![0-9a-fA-F])/g)].map(
        (match) => `#${match[1]!.toLowerCase()}`,
      ),
    ),
  ];
}

function collectHexColors(dir: string, out: Set<string> = new Set()): Set<string> {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectHexColors(full, out);
      continue;
    }
    if (!/\.(tsx?|jsx?|css)$/.test(entry.name)) continue;
    for (const color of hexColors(fs.readFileSync(full, 'utf8'))) out.add(color);
  }
  return out;
}

/** 说明里引到、但既不是现有预设名、也不是「旧名 → 新名」写法的主题名。 */
function unknownThemeNames(
  section: string,
  labels: readonly string[] = presetLabels,
  renamed: ReadonlyMap<string, string> = RENAMED_THEME_LABELS,
  catalog: readonly { id: string; label: string }[] = presets,
): string[] {
  const known = new Set(labels);
  const currentLabelOf = (id: string): string | undefined => catalog.find((preset) => preset.id === id)?.label;
  return themeNameRefs(section).filter((name) => {
    if (known.has(name)) return false;
    const id = renamed.get(name);
    if (id === undefined) return true;
    // 旧名：只有这一段把该预设现在的名字也写出来了（「旧名 → 新名」）才放行。
    const current = currentLabelOf(id);
    return current === undefined || !section.includes(`「${current}」`);
  });
}

/** 说明里引到、但 `web/src` 里根本不存在的颜色。 */
function unknownThemeColors(section: string, palette: ReadonlySet<string> = webHexColors): string[] {
  return themeLines(section)
    .flatMap(hexColors)
    .filter((color) => !palette.has(color));
}

test('抽取器自身可靠（抽不到东西时守卫会静默通过，所以先钉住夹具）', () => {
  const sample = [
    '## v9.9.9 — 2026-12-04',
    '',
    '### 更新内容',
    '',
    '- **「极简纯白」预设**：浅色画布 `#fafafa`。',
    '- **「锐利石墨」预设改名「极简纯白」**：同一个预设换名字与配色。',
    '- 斜杠指令用 `UserSlashCommand` 契约，`「存储层已归一化的指令」` 这类术语与主题无关。',
    '',
    '### 技术细节',
    '',
    '- `test/x.test.ts` 钉住「说明里的主题名与色值必须是最终代码里的真值」。',
    '',
  ].join('\n');

  assert.deepEqual(themeNameRefs(sample).sort(), ['极简纯白', '锐利石墨'], '只有紧贴主题词的引号算主题名');
  assert.equal(themeNameRefs('说明里的「主题名」与色值').length, 0, '与主题词无关的引号不参与对比');
  assert.deepEqual(hexColors('画布 #FAFAFA、`#fafafa80`').sort(), ['#fafafa'], '大小写归一、带 alpha 按前 6 位');
  assert.ok(presetLabels.length > 0, 'theme.ts 里没读到预设名');
  assert.ok(webHexColors.size > 0, 'web/src 里没读到任何颜色');
  assert.equal(newestSection.startsWith('## '), true, '最新版本段要从标题行开始');
});

test('最新版本段提到的主题名都真实存在（THEME_PRESETS 的 label，或「旧名 → 新名」写法）', () => {
  const unknown = unknownThemeNames(newestSection);
  assert.deepEqual(
    unknown,
    [],
    `说明里引到、但主题预设里不存在的名字：${unknown.join('、')}。` +
      '要么改成 THEME_PRESETS 里的 label，要么按「旧名 → 新名」的写法在 RENAMED_THEME_LABELS 里登记。',
  );
});

test('最新版本段描述的主题配色都能在 web/src 里找到（写的是最终交付，不是中间提交）', () => {
  const unknown = unknownThemeColors(newestSection);
  assert.deepEqual(
    unknown,
    [],
    `说明里引到、但 web/src 里不存在的颜色：${unknown.join('、')}。` +
      '发版说明要写最终交付的色值，中间提交的过渡配色请去掉。',
  );
});

/**
 * 回归（别把脆断言加回来）：**最新版本段完全不提主题时，守卫必须什么都不报，也不许「抽不到就红」**。
 *
 * 这一版就差点埋下这颗雷：曾经在真实最新段上断言「至少抽到一个主题名、至少抽到一个色值」。v0.40.34 恰好改了主题
 * 所以绿，但下一个不碰主题的版本（绝大多数）会立刻红 —— 那要么卡住发版，要么有人把守卫注释掉，比不加更糟。
 * 抽取器本身有没有坏，由上面那条夹具用例负责钉住。
 */
test('最新版本段完全不提主题时不报违规（不要求每个版本都提主题）', () => {
  const noTheme = [
    '## v9.9.9 — 2026-12-04',
    '',
    '### 更新内容',
    '',
    '- **聊天里的斜杠指令不再显示成一长串原始命令**：用户气泡里只显示指令徽章。',
    '- **Windows 上升级失败时，回滚不再谎报「已恢复」**。',
    '',
    '### 升级须知',
    '',
    '- 有在途工作不能升级，超过 10 分钟的命令会被杀。',
    '',
    '### 技术细节',
    '',
    '- `src/contracts/thread.ts` 新增 `UserSlashCommand`，`test/x.test.ts` 覆盖徽章渲染。',
    '',
  ].join('\n');

  // 前置：这一段确实没有任何主题词（否则「不报违规」可能是巧合）。
  assert.deepEqual(themeLines(noTheme), [], '夹具本身不能含主题词');
  assert.deepEqual(themeNameRefs(noTheme), [], '夹具本身不能含主题名');
  // 守卫对它的判定：两条都不报。
  assert.deepEqual(unknownThemeNames(noTheme), []);
  assert.deepEqual(unknownThemeColors(noTheme), []);
});

/** 负对照 ①：把 v0.40.34 事故里的原话写回去，守卫必须报出「工作室白」。 */
test('负对照：说明里写「新增『工作室白』主题」时守卫必须报错', () => {
  const regressed = [
    '## v9.9.9 — 2026-12-04',
    '',
    '### 更新内容',
    '',
    '- **新增「工作室白」主题，检查器同步精简**：更亮的画布配上更克制的分隔线。',
    '',
  ].join('\n');
  assert.deepEqual(unknownThemeNames(regressed), ['工作室白']);
});

/** 负对照 ②：把 #633 那版中间配色写回说明，色值守卫必须报出来（最终代码里已经没有了）。 */
test('负对照：说明里写中间提交的过渡色时色值守卫必须报错', () => {
  const regressed = [
    '## v9.9.9 — 2026-12-04',
    '',
    '### 更新内容',
    '',
    '- **「极简纯白」预设配色**：浅色画布 `#eef0f3`、侧栏 `#e5e8ed`，主按钮 `#181b20`。',
    '',
  ].join('\n');
  assert.deepEqual([...unknownThemeColors(regressed)].sort(), ['#181b20', '#e5e8ed', '#eef0f3']);
});

/**
 * 负对照 ③：把预设名集合换成 v0.40.33 那版（模拟 theme.ts 还没改名、说明先说改名了），
 * 守卫必须跟着红 —— 证明它比的是 theme.ts 的真值，不是测试里硬编码的清单。
 */
test('负对照：预设名在代码里改了，说明里的新名字会跟着报错（守卫读真值）', () => {
  const sample = [
    '## v9.9.9 — 2026-12-04',
    '',
    '### 更新内容',
    '',
    '- **「锐利石墨」预设改名「极简纯白」**：同一个预设换名字与配色。',
    '',
  ].join('\n');
  const labelsBeforeRename = ['暖调纸墨', '锐利石墨', '深海蔚蓝', '暮光紫韵'];
  const catalogBeforeRename = [
    { id: 'warm-neutral', label: '暖调纸墨' },
    { id: 'cool-slate', label: '锐利石墨' },
    { id: 'ocean-indigo', label: '深海蔚蓝' },
    { id: 'plum-violet', label: '暮光紫韵' },
  ];

  assert.ok(presetLabels.includes('极简纯白'), '前置：当前 theme.ts 里已有「极简纯白」');
  assert.deepEqual(unknownThemeNames(sample, labelsBeforeRename, RENAMED_THEME_LABELS, catalogBeforeRename), [
    '极简纯白',
  ]);

  // 反过来：只写旧名、不写现在名字的「新增旧名」也要红（旧名不能无条件放行）。
  assert.deepEqual(unknownThemeNames('- **新增「锐利石墨」主题**：去掉彩色倾向。\n'), ['锐利石墨']);
});
