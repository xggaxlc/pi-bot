/**
 * #568 review P2 的「小修」两条（第三条 `onViewClick` 缺省见 `web-schedule-detail-clock.test.ts`）：
 *
 * 1. 运行指标卡的**缩写阈值**（`web/src/index.css` 的容器查询）钉死。移动端抽屉宽 340px，落在
 *    `< 350px` 里 → 三项指标默认显示缩写「缓存 / 首字 / 速度」，完整标签只在宽容器出现。
 *    这是 reviewer 提出的**信息降级**，建议由维护者拍板后再动默认值 —— 本次不动，只把 179 / 235 / 274 / 319 / 350
 *    五个阈值与 340px 面板宽一起钉住，任何一边改动都得先想清楚这件事。
 * 2. `ui/InspectorSkeleton.tsx` 的层级要和真面板 `features/board/RightTaskPanel.tsx` 一致（z-40 抽屉 / z-30 遮罩），
 *    否则懒加载骨架那一下会盖住 `z-40` 以下的所有东西，chunk 到达时再来一次层级跳变。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { importWeb, readWebSource, renderUi, h } from './helpers/web.js';

/** 从某一行里抓 `z-*` token（`md:z-20` 归一成 `z-20` 但保留前缀标记，避免把断点变体当成同一个）。 */
function zTokens(source: string, marker: string): string[] {
  const line = source.split('\n').find((candidate) => candidate.includes(marker));
  assert.ok(line, `源码里找不到包含「${marker}」的那一行`);
  return [...line!.matchAll(/(?<![\w-])((?:md:)?z-\d+)/g)].map((match) => match[1]!).sort();
}

/** 取 `@container runtime-metrics (query)` 这个块的正文（配对大括号）。 */
function containerRule(css: string, query: string): string {
  const at = css.indexOf(`@container runtime-metrics (${query})`);
  assert.notEqual(at, -1, `index.css 缺少容器查询 (${query})`);
  const open = css.indexOf('{', at);
  let depth = 0;
  for (let i = open; i < css.length; i += 1) {
    if (css[i] === '{') depth += 1;
    else if (css[i] === '}') {
      depth -= 1;
      if (depth === 0) return css.slice(open + 1, i);
    }
  }
  throw new Error(`容器查询 (${query}) 的块没有闭合`);
}

test('运行指标卡：五个容器查询阈值与面板宽度一起钉住（默认缩写是有意的信息降级）', () => {
  const css = readWebSource('styles/forms.css');

  // 移动端 / 不支持容器查询时：默认显示 shortLabel（缓存 / 首字 / 速度）
  assert.match(
    css,
    /\.runtime-metric-label-full\s*\{\s*display:\s*none;/,
    '默认（窄容器）应隐藏完整标签',
  );
  assert.match(css, /\.runtime-metric-label-short\s*\{\s*display:\s*inline;/);

  // 179px：挤到一列，并且切回完整标签（一列宽度够）
  const single = containerRule(css, 'max-width: 179px');
  assert.match(single, /grid-template-columns:\s*minmax\(0,\s*1fr\)/, '179px 以下应塌成一列');
  assert.match(single, /\.runtime-metric-label-full\s*\{\s*display:\s*inline;/, '一列时切回完整标签');

  // 235px：先收掉右上角的 meta（TTFT / TPS / 上下文 token 数）
  assert.match(
    containerRule(css, 'max-width: 235px'),
    /\.runtime-metric-meta\s*\{\s*display:\s*none;/,
    '235px 以下应收掉 meta',
  );

  // 274px：再收掉小图标
  assert.match(
    containerRule(css, 'max-width: 274px'),
    /\.runtime-metric-icon\s*\{\s*display:\s*none;/,
    '274px 以下应收掉指标小图标',
  );

  // 319px：字号微调
  const tight = containerRule(css, 'max-width: 319px');
  assert.match(tight, /\.runtime-metric-value\s*\{\s*font-size:\s*11px;/);
  assert.match(tight, /\.runtime-metric-unit\s*\{\s*font-size:\s*9px;/);

  // 350px：宽容器切回完整标签
  assert.match(
    containerRule(css, 'min-width: 350px'),
    /\.runtime-metric-label-full\s*\{\s*display:\s*inline;/,
    '350px 以上应切回完整标签',
  );

  // 已知信息降级：移动端抽屉宽 340px < 350px，所以面板里的三项指标默认是缩写。
  const panel = readWebSource('features/board/RightTaskPanel.tsx');
  assert.ok(panel.includes('w-[340px]'), '移动端抽屉宽应是 340px');
  assert.ok(
    panel.includes('md:w-[var(--inspector-w,360px)]'),
    '桌面端面板默认 360px（> 350px，所以桌面显示完整标签）',
  );
});

test('InspectorSkeleton 的层级与真面板一致（抽屉 z-40 / 遮罩 z-30，桌面 md:z-20）', async () => {
  const panel = readWebSource('features/board/RightTaskPanel.tsx');
  const skeleton = readWebSource('ui/InspectorSkeleton.tsx');

  const panelBackdrop = zTokens(panel, 'fixed inset-0 bg-black/45');
  const skeletonBackdrop = zTokens(skeleton, 'fixed inset-0 bg-black/45');
  assert.deepEqual(skeletonBackdrop, panelBackdrop, '骨架遮罩层级必须和真面板遮罩一致');

  const panelAside = zTokens(panel, 'fixed inset-y-0 right-0 z-');
  const skeletonAside = zTokens(skeleton, 'fixed inset-y-0 right-0 z-');
  assert.deepEqual(skeletonAside, panelAside, '骨架抽屉层级必须和真面板抽屉一致');

  // 抽屉要压在遮罩上面，且都低于 z-50 的弹窗（弹窗必须能盖住移动端抽屉）
  const backdropZ = Number(panelBackdrop.find((token) => !token.startsWith('md:'))!.slice(2));
  const asideZ = Number(panelAside.find((token) => !token.startsWith('md:'))!.slice(2));
  assert.ok(asideZ > backdropZ, '抽屉应压在遮罩上面');
  assert.ok(asideZ < 50, '移动端抽屉必须低于 z-50 弹窗');

  // 行为面：骨架真能渲染出来（不是只改了字符串）
  const { InspectorSkeleton } = await importWeb<{ InspectorSkeleton: any }>('ui/InspectorSkeleton');
  const html = await renderUi(h(InspectorSkeleton));
  assert.ok(html.includes('正在加载工作台面板'), '骨架应带 aria-label');
  assert.ok(html.includes('z-40') && html.includes('z-30'));
});
