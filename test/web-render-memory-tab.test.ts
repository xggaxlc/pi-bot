/**
 * R-10 段 2（W-l 记忆页 / D216）的口径。
 *
 * 基座是 W-c0 的 `test/helpers/web.ts`（`react-dom/server.renderToStaticMarkup`：不跑 effect、不处理点击），
 * 所以这里测的是**纯展示**那一层 `MemoryTabView`（三态进、HTML 出）。连服务的 `MemoryTab` 只多一个
 * `useEffect` + 两个只读请求，挂的就是这个组件，显示口径一模一样。
 *
 * 五条判据，四条是**反控**（写错就红）：
 * 1. **注释原文一个字符都不进 DOM**（R-10 判据 ④）：`<!-- m:… -->` / `src:tool` / `<!-- topics -->` 三条都不许出现。
 *    注意 SSR 会把 `<` 转义成 `&lt;`，所以断言前要先**还原实体**，否则这条永远是绿的（假绿）。
 * 2. **journal 按日期倒序**：夹具按升序给，页面必须把新的排前面。
 * 3. **空目录给人话**，不白屏、不「undefined」。
 * 4. `src` 缺省（M-c 之前的老条目根本没有注释）显示 `—`，不是 `undefined`。
 * 5. **半截注释**（只有 `day` 没 `src` / 只有 `src` 没 `day`）：段 1 已拍板「不算注释、不剥、不崩」——
 *    这里只断言照常渲染、不抛错，**不断言**它被剥掉。
 *
 * 夹具里的 journal 行是 `m:<day> src:<src>` 形状（组件能剥的那种）。真实 journal 行是
 * `m:<ISO 时间戳> src:<src>`（`appendJournalLine` 写的），段 1 的正则**不认**它 —— 那个形状由**后端**剥，
 * 判据钉在 `test/memory-journal-route.test.ts` 里（`GET /api/memory/:scope/journal` 的响应逐行无注释）。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, readWebSource, renderUi } from './helpers/web.js';

const { MemoryTab, MemoryTabView, memoryEntriesOf, sortJournalByDayDesc } = await importWeb<{
  MemoryTab: any;
  MemoryTabView: any;
  memoryEntriesOf: (text: string) => any[];
  sortJournalByDayDesc: (days: readonly { day: string; lines: string[] }[]) => { day: string; lines: string[] }[];
}>('features/settings/MemoryTab');

const { memoryBodyLength } = await importWeb<{ memoryBodyLength: (text: string) => number }>('lib/memoryMeta');

// --------------------------------------------------------------------------- 夹具

/** M-c 之后的一条：日期 + 来源 + pin。 */
const ENTRY_PINNED = '偏好中文回复，时间用 UTC+8。 <!-- m:2026-11-10 src:tool pin -->';
/** M-c 之后、没 pin 的一条。 */
const ENTRY_UI = '生产端口是 3210。 <!-- m:2026-11-08 src:ui -->';
/** 老条目：没有注释，`meta` 必须是 `undefined`，页面上 `day` / `src` 都得是 `—`。 */
const ENTRY_LEGACY = '老条目，M-c 之前写的，没有注释。';
/** 主文件末尾的主题索引段：不占配额，也不许画进页面。 */
const TOPICS_INDEX = '<!-- topics -->\n- [备份与回收站](topics/backup.md)：每天 03:00 备份';

const PROFILE_TEXT = [ENTRY_PINNED, ENTRY_UI, `${ENTRY_LEGACY}\n\n${TOPICS_INDEX}`].join('\n§\n');

/** journal：升序给（11-09 在前），页面必须倒过来。两行的注释都是 `m:<day> src:<src>`。 */
const JOURNAL = [
  { day: '2026-11-09', lines: ['09:02 记忆 add：生产端口是 3210。 <!-- m:2026-11-09 src:tool -->'] },
  { day: '2026-11-10', lines: ['08:31 定时运行完成 <!-- m:2026-11-10 src:routine/abc -->'] },
];

const profileOf = (text: string): any => ({
  file: '/home/dev/.pi-bot/bots/bot-dj7z/memory/MEMORY.md',
  chars: memoryBodyLength(text),
  limit: 4500,
  entries: memoryEntriesOf(text),
});

const readyState = (over: Record<string, unknown> = {}): any => ({
  status: 'ready',
  profile: profileOf(PROFILE_TEXT),
  journal: JOURNAL,
  journalDir: '/home/dev/.pi-bot/bots/bot-dj7z/memory/journal',
  ...over,
});

const render = (state: any): Promise<string> => renderUi(h(MemoryTabView, { state, botName: '豆见' }));

const countOf = (html: string, needle: string): number => html.split(needle).length - 1;

/**
 * DOM 里的文本（SSR 已把 `<` / `>` / `&` / `"` 转义）。**判据 ④ 必须先还原实体**：不还原的话
 * `<!-- m:` 在 HTML 里长成 `&lt;!-- m:`，断言「不含 `<!-- m:`」对一份脏 DOM 也会通过 —— 假绿。
 */
const decodeEntities = (html: string): string =>
  html
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, '&');

/** 页面上的 journal 日（按 DOM 顺序）。 */
const journalDays = (html: string): string[] =>
  [...html.matchAll(/data-testid="memory-journal-day-label">([^<]*)</g)].map((match) => match[1] ?? '');

// --------------------------------------------------------------------------- 判据 ④

test('判据 ④：注释原文一个字符都不进 DOM（`<!-- m:` / `src:tool` / `<!-- topics -->`）', async () => {
  const html = await render(readyState());
  const text = decodeEntities(html);

  assert.equal(text.includes('<!-- m:'), false, `注释进了 DOM：${text.slice(0, 400)}`);
  assert.equal(text.includes('src:tool'), false, '`src:tool` 是注释原文，只该以「Bot 工具」这种人话出现');
  assert.equal(text.includes('<!-- topics -->'), false, '主题索引段的标记不许画出来');
  assert.equal(text.includes('<!--'), false, '一个 HTML 注释都不该出现在这一页');
  assert.equal(text.includes('topics/backup.md'), false, '索引段整体不画（切掉，不是只切标记）');

  // 反着来一条：剥注释不等于把条目删掉 —— 正文得在。
  assert.ok(text.includes('偏好中文回复，时间用 UTC+8。'), '剥完注释正文还在');
  assert.ok(text.includes('生产端口是 3210。'));
  assert.ok(text.includes('老条目，M-c 之前写的，没有注释。'));
});

test('条目显示 day / src / pin / 字符数：pin 只有那条上，字符数与 `memoryBodyLength` 同口径', async () => {
  const html = await render(readyState());

  assert.equal(countOf(html, 'data-testid="memory-entry"'), 3, '三条条目（索引段不是条目）');
  assert.equal(countOf(html, 'data-testid="memory-entry-pin"'), 1, '只有用户要求记住的那条带「已固定」');
  assert.ok(html.includes('data-testid="memory-entry-day">2026-11-10<'));
  assert.ok(html.includes('data-testid="memory-entry-src">Bot 工具<'), '`tool` 显示成人话');
  assert.ok(html.includes('data-testid="memory-entry-src">你（界面）<'));
  assert.ok(
    html.includes(`data-testid="memory-entry-chars">${memoryBodyLength(ENTRY_PINNED)} 字<`),
    '每条的字符数走段 1 的 `memoryBodyLength`',
  );
  assert.ok(
    html.includes(`data-testid="memory-profile-chars">${memoryBodyLength(PROFILE_TEXT)} / 4500 字符<`),
    '整份文件的字符数与后端 `bodyLength` 同口径（主题索引段不计）',
  );
});

test('`src` 缺省（M-c 之前的老条目）显示「—」，页面上一处 `undefined` 都没有', async () => {
  const html = await render(readyState());

  // 老条目没有注释 → `parseMemoryMeta` 返回 `meta: undefined` → day 与 src 都必须是「—」。
  assert.ok(html.includes('data-testid="memory-entry-day">—<'), 'day 缺省显示 —');
  assert.ok(html.includes('data-testid="memory-entry-src">—<'), 'src 缺省显示 —');
  assert.equal(html.includes('undefined'), false);
});

// --------------------------------------------------------------------------- 判据 ③

test('判据 ③：journal 按日期**倒序**（夹具是升序给的）', async () => {
  const html = await render(readyState());
  assert.deepEqual(journalDays(html), ['2026-11-10', '2026-11-09'], '新的在上面');

  // 同一件事在纯函数上也钉一遍：排序是展示层的事，不依赖后端给什么顺序。
  assert.deepEqual(
    sortJournalByDayDesc(JOURNAL).map((day) => day.day),
    ['2026-11-10', '2026-11-09'],
  );
  assert.deepEqual(
    sortJournalByDayDesc([...JOURNAL].reverse()).map((day) => day.day),
    ['2026-11-10', '2026-11-09'],
    '输入顺序换了，输出不变',
  );
  assert.deepEqual(sortJournalByDayDesc([]), []);
});

test('判据 ③：journal 空目录给人话 + 目录路径，不白屏、不「undefined」', async () => {
  const html = await render(readyState({ journal: [] }));

  assert.ok(html.includes('data-testid="memory-journal-empty"'));
  assert.ok(html.includes('还没有写过任何一天'), '空态要说明白「空的」');
  assert.ok(html.includes('/bots/bot-dj7z/memory/journal'), '空态里给目录，方便去核对');
  assert.equal(countOf(html, 'data-testid="memory-journal-day"'), 0, '空态不画空壳日期块');
  assert.equal(html.includes('undefined'), false);

  // profile 也空：一句人话，不画空 <ul>。
  const emptyProfile = await render(readyState({ profile: profileOf('') }));
  assert.ok(emptyProfile.includes('data-testid="memory-profile-empty"'));
  assert.equal(countOf(emptyProfile, 'data-testid="memory-entry"'), 0);
});

test('三态：加载态 / 读失败各给一句，都不画半张表', async () => {
  const loading = await render({ status: 'loading' });
  assert.ok(loading.includes('data-testid="memory-loading"'));
  assert.equal(countOf(loading, 'data-testid="memory-entry"'), 0);

  const failed = await renderUi(h(MemoryTabView, { state: { status: 'error', message: '读取记忆失败' }, onReload: () => {} }));
  assert.ok(failed.includes('data-testid="memory-error"'));
  assert.ok(failed.includes('读取记忆失败'));
  assert.ok(failed.includes('重新读取'));
  assert.equal(countOf(failed, 'data-testid="memory-entry"'), 0);
});

// --------------------------------------------------------------------------- 半截注释

test('半截注释（只有 day / 只有 src）：不算注释、不剥、不崩 —— 照常渲染', async () => {
  const half = ['只有 day 的半截注释 <!-- m:2026-11-07 -->', '只有 src 的半截注释 <!-- src:tool -->'].join('\n§\n');

  // 不抛错就是第一条：`parseMemoryMeta` 对半截注释返回 `meta: undefined`，正文原样。
  const html = await render(readyState({ profile: profileOf(half) }));

  assert.equal(countOf(html, 'data-testid="memory-entry"'), 2, '两条都还在');
  assert.ok(decodeEntities(html).includes('只有 day 的半截注释'));
  assert.ok(decodeEntities(html).includes('只有 src 的半截注释'));
  // 段 1 拍板「不剥」：这里**不断言**注释消失，只断言它没把页面搞崩、没吞掉正文。
  assert.ok(html.includes('data-testid="memory-entry-src">—<'), '半截注释不产生 meta，src 仍是 —');
});

// --------------------------------------------------------------------------- 接线

const { TABS } = await importWeb<{ TABS: Array<{ id: string; label: string }> }>('features/settings/modal/tabs');

test('页签接线：独立懒加载 chunk + Suspense，不静态 import；hash 路由认得这个页签', () => {
  const modal = readWebSource('features/settings/SettingsModal.tsx');
  const tabContent = readWebSource('features/settings/modal/SettingsTabContent.tsx');
  const route = readWebSource('store/route.ts');

  assert.match(
    tabContent,
    /const MemoryTab = lazy\(\(\) => import\('\.\.\/MemoryTab'\)\.then\(\(m\) => \(\{ default: m\.MemoryTab \}\)\)\);/,
    '必须走 React.lazy（否则整页进设置弹窗那个 chunk，最大懒加载体积顶到预算硬线）',
  );
  for (const src of [modal, tabContent]) {
    assert.doesNotMatch(src, /import\s*\{[^}]*\bMemoryTab\b[^}]*\}\s*from/, '不许静态 import');
  }
  assert.match(tabContent, /<Suspense fallback=\{<TabSkeleton label="正在读记忆…" \/>\}>/);
  assert.ok(tabContent.includes('<MemoryTab botId={activeBot?.id ?? null} botName={activeBot?.name} />'), '挂在 memory 页签里');
  assert.ok(
    TABS.some((item) => item.id === 'memory' && item.label === '记忆'),
    'TABS 里要有一项 memory',
  );
  assert.ok(route.includes("'memory'"), 'SETTINGS_TABS 也要有一项，否则 #/b/<id>/settings/memory 回不来');
});

// --------------------------------------------------------------------------- 容器

test('容器能静态渲染（SSR 不炸），首帧是加载态且不发请求', async () => {
  const original = globalThis.fetch;
  const calls: string[] = [];
  (globalThis as any).fetch = async (url: any) => {
    calls.push(String(url));
    return { ok: true, status: 200, json: async () => ({}), text: async () => '{}' };
  };
  try {
    const html = await renderUi(h(MemoryTab, { botId: 'bot-dj7z', botName: '豆见' }));
    assert.ok(html.includes('data-testid="memory-loading"'));
    assert.equal(calls.length, 0, 'SSR 不跑 effect：渲染本身不发请求');
  } finally {
    (globalThis as any).fetch = original;
  }

  // 没有选 Bot：首帧同样是加载态，一个请求都不发（effect 才把「先选一个 Bot」写进状态）。
  const noBot = await renderUi(h(MemoryTab, { botId: null }));
  assert.ok(noBot.includes('data-testid="memory-loading"'));
  assert.equal(calls.length, 0);
});
