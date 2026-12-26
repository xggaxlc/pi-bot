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
 *    主题包注册表（`getRegisteredThemePacks()` / `THEME_PRESETS` 与主题包留档 token）的 `label` 里找到。改名前的旧名登记在
 *    {@link RENAMED_THEME_LABELS}，并且只在这一段同时写出该预设**现在的**名字（「旧名 → 新名」那种写法）时放行。
 * 2. 色值：同一批句子里出现的 `#rrggbb` 必须在 `web/src` 里真实存在，中间提交的过渡色会被这条咬住。
 *
 * 适用范围：这两条只对「说明里真的提到了主题」的内容负责，**不要求每个版本都提主题** —— 绝大多数版本不碰
 * 主题，那一段就没有主题名和主题色值可查，守卫在这类版本上什么都不该断言（否则每发一版都会被卡住，然后被注释掉）。
 *
 * 引号：`「…」` 与 `『…』` **一视同仁**（两种都是四个字，实际有人在用，`『』` 多用于引号里再套一层）。
 * 这条是补的：守卫第一版只认 `「」`，而 issue #640 的事故原话恰好是 `『工作室白』` —— 把原话逐字写回去
 * 反而全部通过，等于漏检了自己要防的那个错；当时的「负对照」夹具又写成了 `「」`，制造了「已覆盖」的假象。
 * 现在两种引号都必须开闭配对（`「X』` 这种混用不算），前缀式（`主题「X」` / `主题『X』`）也认。
 *
 * 为什么用「紧贴」而不是「段落里出现『主题』二字就整句扫一遍」：这条守卫第一版就是后一种写法，落地当天就在本仓
 * CHANGELOG 上误报——技术细节里有一句「钉住『说明里的主题名与色值必须是最终代码里的真值』」，句子含「主题」，
 * 引号里那句说明就被当成主题名。误报会让人把守卫注释掉，所以取紧贴式：`「X」主题` / `预设「X」` /
 * `预设改名「X」` 这类才是引用主题名，其它引号一概不管。
 *
 * 边界（#647：**抽取的上下文只有主题词，没有通用改名动词**）：能拿来当「这是主题名」的证据只有
 * `主题` / `预设` / `配色` 三个词（外加它们和引号之间夹一个改名动词的桥接写法 `预设改名「X」`）。
 * `改叫` / `换成` / `叫作` / `名为` 单独出现时**不再抽名字** —— 本仓 CHANGELOG 里就有
 * 「『项目』改叫『工作区』」「『工单』统一改叫『任务』」这类完全正常的界面改名句，按通用改名动词抽名字会把它
 * 抽成主题名并报「主题预设里不存在」，而那会直接卡住下一版发版。
 *
 * 这条边界的代价写在明处：`- **改叫「极简纯白」**`（不带任何主题词）抽不到名字，因而**不被检查**。
 * **失败方向是漏检，不是误报** —— 宁可漏一种写法，也不要误伤正常措辞、让守卫替人做决定（2026-12-05 定）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { splitChangelogSections } from '../src/contracts/changelog.js';
import { importWeb, repoRoot } from './helpers/web.js';

const themeMod = await importWeb<{
  THEME_PRESETS: readonly { id: string; label: string }[];
  getRegisteredThemePacks: () => readonly { id: string; label: string }[];
}>('lib/theme');

/**
 * 主题预设已迁移到运行时主题包插件通过 `registerThemePack` 注册（内核 `THEME_PRESETS` 仅保留兼容项）。
 * 本守卫读取三处真值（不在测试里手写清单）：
 * 1. 当前进程内已注册的主题包 `getRegisteredThemePacks()`（主题包插件可在测试环境注册后参与校验）；
 * 2. `theme.ts` 兼容导出 `THEME_PRESETS`；
 * 3. `docs/theme-presets-legacy-tokens.json` 留档的 5 套主题包预设（由官方主题包插件提供）。
 */
const legacyTokens = JSON.parse(
  fs.readFileSync(path.join(repoRoot, 'docs', 'theme-presets-legacy-tokens.json'), 'utf8'),
) as { presets: Array<{ id: string; label: string }> };
const byId = new Map<string, { id: string; label: string }>();
for (const item of [...themeMod.getRegisteredThemePacks(), ...themeMod.THEME_PRESETS, ...legacyTokens.presets]) {
  if (item && item.id && item.label && !byId.has(item.id)) byId.set(item.id, item);
}
const presets: readonly { id: string; label: string }[] = [...byId.values()];
const presetLabels: readonly string[] = presets.map((preset) => preset.label);

/** `web/src` 里出现过的全部颜色（小写、带 `#`）。 */
const webHexColors = collectHexColors(path.join(repoRoot, 'web', 'src'));

/**
 * 改名过的预设：旧名字 → 预设 id。旧名要放行必须**同一行**同时满足两个条件：
 * 1. 这一行出现了该预设**现在**的名字；
 * 2. 这一行有**改名语义**（{@link RENAME_SEMANTICS}：`改名` / `换成` / 箭头 …）。
 *
 * 为什么是「同一行」而不是「整段任意位置」：整段的写法太宽 —— 本仓 v0.40.34 的说明里有好几行都写着「极简纯白」，
 * 那么任何一句「新增『锐利石墨』主题」都会被那几行顺带放行，等于这个白名单能吞掉一整类假绿（和 `『』` 那个洞
 * 同一家族）。CHANGELOG 的每条 bullet 就是一行，「旧名 → 新名」这种写法本来就写在同一行里，收紧不会误伤。
 *
 * 为什么还要「改名语义」：只要求同一行出现现名仍然太松 —— `**新增「锐利石墨」主题**：与「极简纯白」是两套不同
 * 的配色` 这一行含现名，但它恰恰在宣称旧名还是个独立主题（跟 #640 同一类错：说了个不存在的交付项）。加上语义
 * 判定后这类写法会红。收紧的失败方向是「漏掉某种没写关键字的写法 → 红」，那是可见的、作者换个词就过；比静默
 * 放行安全得多。
 *
 * v0.40.33 及更早：`cool-slate` 叫「锐利石墨」；#636 起叫「极简纯白」（同一个 id，用户的选中状态不变）。
 */
const RENAMED_THEME_LABELS: ReadonlyMap<string, string> = new Map([['锐利石墨', 'cool-slate']]);

/**
 * 「这一行在说改名」的判据：中文说法与箭头（全角 `→`、ASCII `->` 都算）。
 *
 * 只用于**判断已抽到的旧名该不该放行**，不参与「哪个引号是主题名」的判定（见 {@link THEME_NAME_REF}）。
 * 唯一例外是前置式里主题词与引号之间可以夹一个：`预设改名「X」` —— 主题词仍在，所以它不是「看见改名动词就抽」。
 *
 * 故意只收这几种：判定失手的代价是「漏掉某种写法 → 红」，作者换个词就过；而放宽判据的代价是静默放行一句
 * 声称旧名还在的话，那正是这条守卫要防的错。
 */
const RENAME_SEMANTICS = /改名|改叫|换成|叫作|名为|→|->/;

/**
 * 引用主题名的写法：引号必须**紧贴**主题词（后置 `「X」主题` / 前置 `主题「X」`），且开闭必须配对。
 *
 * 三段备选依次是「后置 + 「」」「后置 + 『』」「前置 + 任一引号（必须同种开闭）」，共四个捕获组，取第一个非空的。
 * 后置式用后置断言 `(?=…)` 而不是把主题词吃进匹配里，是为了同一行里连着出现两处引用时两处都能匹配到
 * （吃进去后第二处的关键词会被前一处消耗掉）。
 *
 * 刻意**不**把箭头当成紧贴词：`「配置」→「环境」` 这类非主题写法在中文说明里很常见，按箭头抽名字会误报。
 * 代价是 `- 「旧名」→「新名」` 这种纯箭头行不被抽取（因而天然放行）——漏一种写法可以接受，误伤正常措辞不行。
 * 箭头仍然有用：它是 {@link RENAME_SEMANTICS} 的一员，用来给「旧名靠 预设/主题/配色 被抽到」的行提供改名语义。
 *
 * 前置式里主题词与引号之间**只允许夹一个改名动词**（`预设改名「X」`）：这样「说明先宣称一个代码里还没有的名字」
 * 仍然被检查（负对照 ③），而 `「项目」改叫「工作区」` 这种没有主题词做上下文的句子一律不抽（issue #647）。
 * 通用改名动词因此只在**有主题词兜底**时参与抽取，不是「看见改名动词就抽」。
 */
const THEME_NAME_REF =
  /「([^」]+)」(?=主题|预设|配色)|『([^』]+)』(?=主题|预设|配色)|(?:主题|预设|配色)(?:改名|改叫|换成|叫作|名为)?(?:「([^」』]+)」|『([^」』]+)』)/g;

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

interface ThemeNameRef {
  /** 引号里包着的名字。 */
  name: string;
  /** 这个名字所在的那一行：判「旧名 → 新名」只看同一行（见 {@link RENAMED_THEME_LABELS}）。 */
  line: string;
}

/** 紧贴主题词的 `「…」` / `『…』`，连同它所在的那一行；同一个名字在同一行只算一次。 */
function themeNameRefEntries(text: string): ThemeNameRef[] {
  const seen = new Set<string>();
  const entries: ThemeNameRef[] = [];
  for (const line of text.split('\n')) {
    for (const match of line.matchAll(THEME_NAME_REF)) {
      const name = (match[1] ?? match[2] ?? match[3] ?? match[4])!;
      const key = `${name}\u0000${line}`;
      if (seen.has(key)) continue;
      seen.add(key);
      entries.push({ name, line });
    }
  }
  return entries;
}

/** 紧贴主题词的 `「…」` / `『…』`（重复出现的名字只算一次，报错信息更好读）。 */
function themeNameRefs(text: string): string[] {
  return [...new Set(themeNameRefEntries(text).map((entry) => entry.name))];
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
  const violations: string[] = [];
  for (const entry of themeNameRefEntries(section)) {
    if (known.has(entry.name)) continue;
    const id = renamed.get(entry.name);
    if (id === undefined) {
      violations.push(entry.name);
      continue;
    }
    // 旧名：同一行必须既写出该预设现在的名字，又在说「改名」（`「旧名」→「新名」` / `预设改名「新名」`）。
    // 只出现现名不够：`新增「旧名」主题：与「新名」是两套配色` 也含现名，但它说的是旧名仍独立存在。
    const current = currentLabelOf(id);
    if (current === undefined || !entry.line.includes(current) || !RENAME_SEMANTICS.test(entry.line)) {
      violations.push(entry.name);
    }
  }
  return [...new Set(violations)];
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
  // 『』 与 「」 同权；混用开闭（`「X』`）不算引用；紧贴的判定不受引号种类影响。
  assert.deepEqual(themeNameRefs('新增『工作室白』主题'), ['工作室白'], '『』 后置式也要认');
  assert.deepEqual(themeNameRefs('主题『工作室白』'), ['工作室白'], '『』 前缀式也要认');
  assert.deepEqual(themeNameRefs('「工作室白』主题'), [], '开闭引号混用不算引用');
  assert.equal(themeNameRefs('检查器里「点右上角『新建』」这类引导语').length, 0, '嵌套的 『』 不能误判成主题名');
  assert.deepEqual(hexColors('画布 #FAFAFA、`#fafafa80`').sort(), ['#fafafa'], '大小写归一、带 alpha 按前 6 位');
  assert.ok(presetLabels.length > 0, 'theme.ts 里没读到预设名');
  assert.ok(webHexColors.size > 0, 'web/src 里没读到任何颜色');
  assert.equal(newestSection.startsWith('## '), true, '最新版本段要从标题行开始');
  // #647：上下文只有主题词，通用改名动词不再单独抽名字（下面每句都是本仓 CHANGELOG 里真实存在的界面改名写法）。
  for (const uiRename of [
    '- **「项目」改叫「工作区」**：每个 Bot 的工作区固定为自己的私有目录。',
    '- **「工单」统一改叫「任务」**，定时任务分巡检类和执行类。',
    '- **「喜爱」改名为「锁定」**：此前点过的 Bot 升级后失去删除保护。',
    '- **「刷新目录」改名「同步最新模型」**：重读本地目录，并强制拉一次增量目录。',
    '- 设置页结构有变化：页顶按钮改名「同步最新模型」。',
    '- 主题面板里的改名说明：把「项目」改叫「工作区」。',
  ]) {
    assert.deepEqual(themeNameRefs(uiRename), [], `界面改名句不该抽出主题名：${uiRename}`);
  }
});

/**
 * 回归（issue #647）：**界面改名句不是主题引用**，守卫不许把它们报成「主题预设里不存在的名字」。
 *
 * 起因：上一版把 `改名` / `改叫` / `换成` / `叫作` / `名为` 当成了抽取上下文，于是本仓 CHANGELOG 里
 * 「『项目』改叫『工作区』」（第 623 行）、「『工单』统一改叫『任务』」（第 2545 行）两句正常的界面改名被抽成
 * 主题名并报违规。后果不是「多一条红」，而是**下一版发版说明只要照实写这种句子，守卫就红、发版被卡**——这正是
 * 用户最不想要的「守卫替人做决定」。
 *
 * 修法：抽取上下文只保留 `主题` / `预设` / `配色`；通用改名动词只在**有主题词兜底**时参与（`预设改名「X」`），
 * 单独出现一律不抽。下面同时钉住两个方向：界面改名必须绿，主题改名必须仍然红（否则守卫被改瘸了也看不出来）。
 */
test('回归（#647）：界面改名不被当成主题名，主题改名仍然报错', () => {
  // ① 界面改名：不抽名字、不报违规（本仓 CHANGELOG 原句）。
  const projectToWorkspace = [
    '## v9.9.9 — 2026-12-04',
    '',
    '### 更新内容',
    '',
    '- **「项目」改叫「工作区」**：每个 Bot 的工作区固定为自己的私有目录 `bots/<id>/home`。',
    '- **「工单」统一改叫「任务」**，定时任务分巡检类和执行类。',
    '',
  ].join('\n');
  assert.deepEqual(themeNameRefs(projectToWorkspace), [], '#647：界面改名句不该抽出任何主题名');
  assert.deepEqual(unknownThemeNames(projectToWorkspace), [], '#647：界面改名句不该报违规');

  // ② 同一类句子里只要真的在说主题，仍然必须红 —— 证明修正只收窄了抽取上下文，没关掉守卫。
  assert.deepEqual(unknownThemeNames('- **这款主题改叫「工作室白」**：整体重做。\n'), ['工作室白']);
  assert.deepEqual(unknownThemeNames('- **预设改名「工作室白」**：整体重做。\n'), ['工作室白']);
  // ③ 已知代价（写在文件头「边界」段）：不带主题词的纯改名句抽不到名字 → 不检查。漏检，不是误报。
  assert.deepEqual(unknownThemeNames('- **改叫「工作室白」**：整体重做。\n'), [], '无主题词上下文时故意漏检');
});

test('最新版本段提到的主题名都真实存在（注册表 / THEME_PRESETS / 主题包留档 label，或「旧名 → 新名」写法）', () => {
  const unknown = unknownThemeNames(newestSection);
  assert.deepEqual(
    unknown,
    [],
    `说明里引到、但主题预设里不存在的名字：${unknown.join('、')}。` +
      '要么改成已注册主题包或主题包留档里的 label，要么按「旧名 → 新名」的写法在 RENAMED_THEME_LABELS 里登记。',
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

/**
 * 负对照 ①：把 v0.40.34 事故里的**原话**逐字写回去，守卫必须报出「工作室白」。
 *
 * 原话用的是 `『』`（issue #640 正文、以及本文件头引用的事故描述都是这个写法）。守卫第一版只认 `「」`，
 * 这条夹具当时也照着 `「」` 写，于是「负对照」验的是跟事故不同的写法 —— 原话真的写回去反而全绿。
 * 现在夹具用原话，并额外证明两种引号报出同一个名字。
 */
test('负对照：说明里写「新增『工作室白』主题」时守卫必须报错', () => {
  const regressed = [
    '## v9.9.9 — 2026-12-04',
    '',
    '### 更新内容',
    '',
    '- **新增『工作室白』主题，检查器同步精简**：更亮的画布配上更克制的分隔线。',
    '',
  ].join('\n');
  assert.deepEqual(unknownThemeNames(regressed), ['工作室白']);

  // 两种引号等价：同一句话换个引号，报出来的名字必须一模一样（只修好一种引号会在这里红）。
  const corner = regressed.replace('『工作室白』', '「工作室白」');
  assert.deepEqual(unknownThemeNames(corner), unknownThemeNames(regressed));
  assert.deepEqual(unknownThemeNames(corner), ['工作室白']);

  // 前缀式也要认：`主题『X』` / `主题「X」` 与后置式同权。
  assert.deepEqual(unknownThemeNames('- 这一版的主题『工作室白』整体重做。'), ['工作室白']);
  assert.deepEqual(unknownThemeNames('- 这一版的主题「工作室白」整体重做。'), ['工作室白']);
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

  // 旧名与现名分在两行（不同 bullet）不算「旧名 → 新名」：整段任意位置的放行会被一整类假绿吞掉。
  const splitAcrossLines = [
    '- **新增「锐利石墨」主题**：去掉彩色倾向。',
    '- 另外「极简纯白」这个名字也在这份说明里的别处出现。',
    '',
  ].join('\n');
  assert.deepEqual(unknownThemeNames(splitAcrossLines), ['锐利石墨'], '旧名与现名不同行时必须报错');

  // 同一行里写清「旧名 → 新名」才放行：v0.40.34 说明里就是这个写法（含「改名」）。
  assert.deepEqual(unknownThemeNames('- **「锐利石墨」预设改名「极简纯白」**：同一个预设换名字与配色。\n'), []);

  // 同一行出现现名、但**没说改名**：这是「旧名仍是个独立主题」的说法，与 #640 同一类错，必须红。
  assert.deepEqual(
    unknownThemeNames('- **新增「锐利石墨」主题**：与「极简纯白」是两套不同的配色。\n'),
    ['锐利石墨'],
    '同一行有现名但没有改名语义时必须报错',
  );

  // 纯箭头写法（把引号夹在箭头两边）不抽取名字，所以天然放行 —— 这是**故意**的，见 {@link THEME_NAME_REF}：
  // 箭头在中文里也常用于非主题场景（`「配置」→「环境」`），按箭头抽名字会误伤这类正常措辞。
  assert.deepEqual(themeNameRefs('- 「锐利石墨」→「极简纯白」'), [], '纯箭头行不当主题引用抽取');
  assert.deepEqual(unknownThemeNames('- 「锐利石墨」→「极简纯白」\n'), []);

  // 箭头作为**改名语义**真正起作用的场合：旧名靠「预设 / 主题 / 配色」紧贴被抽到，改名靠箭头表达。
  assert.deepEqual(unknownThemeNames('- 「锐利石墨」预设 → 「极简纯白」\n'), [], '箭头提供改名语义');
  assert.deepEqual(unknownThemeNames('- 「锐利石墨」预设 -> 「极简纯白」\n'), [], 'ASCII 箭头提供改名语义');
  assert.deepEqual(
    unknownThemeNames('- 「锐利石墨」预设「极简纯白」\n'),
    ['锐利石墨'],
    '只并排列两个名字、没有改名语义时必须报错',
  );
});

test('运行时 registerThemePack 注册的主题包进入 getRegisteredThemePacks() 真值源', async () => {
  const mod = await importWeb<{
    registerThemePack: (pack: { id: string; label: string; description: string; light: Record<string, string>; dark: Record<string, string> }) => () => void;
    getRegisteredThemePacks: () => readonly { id: string; label: string }[];
  }>('lib/theme');
  const dispose = mod.registerThemePack({
    id: 'changelog-label-probe',
    label: '测试探针主题',
    description: '',
    light: { '--bg-canvas': '#ffffff' },
    dark: { '--bg-canvas': '#000000' },
  });
  try {
    assert.ok(mod.getRegisteredThemePacks().some((p) => p.id === 'changelog-label-probe' && p.label === '测试探针主题'));
  } finally {
    dispose();
  }
  assert.ok(!mod.getRegisteredThemePacks().some((p) => p.id === 'changelog-label-probe'));
});
