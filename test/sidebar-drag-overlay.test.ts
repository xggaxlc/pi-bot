/**
 * 侧栏拖拽提示浮层的纵向定位几何（#558 复审 M1 的回归防线）。
 *
 * 背景：窄屏（视口不够宽、浮层无法停靠侧栏外侧）时浮层跟着指针走。旧实现固定放在指针上方 64px，
 * 而悬停行中部时落点线就在指针上方 0–30px，浮层必然压住落点线与位次徽标
 * （375×800 实测重叠 2674 px²，徽标被盖 84%）。修法是把选边/夹取抽成纯函数 `computeOverlayTop`：
 * 落点线在指针上方就把浮层放到指针下方，反之放上方，两侧都塞不下时钉到离落点线更远的一端。
 *
 * 本文件守两件事：
 * 1. 纯函数在所有常见指针/落点线组合下都不与「落点线 ± 徽标」相交，且始终落在视口内；
 * 2. Sidebar 真的用这个函数定位（不是又写死一个偏移量），并且用的是落点线的**视口坐标**。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { importWeb, readWebSource } from './helpers/web.js';

const { computeOverlayTop, OVERLAY_CARD_HEIGHT } = await importWeb<
  typeof import('../web/src/features/sidebar/sidebarDragOverlay.js')
>('features/sidebar/sidebarDragOverlay');
const { evaluateSidebarDropPreview } = await importWeb<
  typeof import('../web/src/features/sidebar/useSidebarDrag.js')
>('features/sidebar/useSidebarDrag');
const { groupUnpinnedBots } = await importWeb<typeof import('../web/src/features/sidebar/sidebarHelpers.js')>(
  'features/sidebar/sidebarHelpers',
);

/** 落点线与位次徽标的半高（线元素实测 14px，按 16 算）+ 净空 4px。 */
const LINE_HALF_BAND = 8 + 4;
/** 视口上下边距，与 computeOverlayTop 默认一致。 */
const MARGIN = 8;

function overlapsLine(top: number, lineTop: number, cardHeight = OVERLAY_CARD_HEIGHT): boolean {
  const bandTop = lineTop - LINE_HALF_BAND;
  const bandBottom = lineTop + LINE_HALF_BAND;
  return top < bandBottom && top + cardHeight > bandTop;
}

test('浮层定位：落点线在指针上方 → 浮层放指针下方（375×800 实测场景）', () => {
  // 复刻复审实测：指针 y=656.1，落点线中线 629.6；旧算法 pointerY-64 让卡片 592.1–640.2 直接压线
  const pointerY = 656.1;
  const lineTop = 629.6;
  const top = computeOverlayTop({ pointerY, lineTop, viewportHeight: 800 });
  assert.equal(top, pointerY + 16, '线在上方时应放到指针下方 16px');
  assert.equal(overlapsLine(top, lineTop), false, '不得与落点线/徽标矩形相交');
  assert.ok(top >= MARGIN && top + OVERLAY_CARD_HEIGHT <= 800 - MARGIN + 0.01, '浮层必须整体在视口内');
});

test('浮层定位：落点线在指针下方 → 浮层放指针上方', () => {
  const pointerY = 400;
  const lineTop = 420;
  const top = computeOverlayTop({ pointerY, lineTop, viewportHeight: 800 });
  assert.equal(top, pointerY - 16 - OVERLAY_CARD_HEIGHT, '线在下方时应放到指针上方');
  assert.equal(overlapsLine(top, lineTop), false);
});

test('浮层定位：指针贴近视口底部时向下 clamp 且绕开落点线', () => {
  const pointerY = 780;
  const lineTop = 770;
  const top = computeOverlayTop({ pointerY, lineTop, viewportHeight: 800 });
  const maxTop = 800 - OVERLAY_CARD_HEIGHT - MARGIN;
  assert.ok(top >= MARGIN && top <= maxTop, `top=${top} 必须夹在 [${MARGIN}, ${maxTop}]`);
  assert.equal(overlapsLine(top, lineTop), false, '被 clamp 后也不能压到落点线');
});

test('浮层定位：指针贴近视口顶部时向上 clamp 后改放落点线下方', () => {
  const pointerY = 20;
  const lineTop = 40;
  const top = computeOverlayTop({ pointerY, lineTop, viewportHeight: 800 });
  assert.equal(top, lineTop + 16 / 2 + 4, '上方放不下时应落到落点线下方（含净空）');
  assert.ok(top >= MARGIN);
  assert.equal(overlapsLine(top, lineTop), false);
});

test('浮层定位：没有落点线（禁放区/取消态）沿用指针上方旧行为并 clamp', () => {
  assert.equal(computeOverlayTop({ pointerY: 400, lineTop: null, viewportHeight: 800 }), 400 - 16 - OVERLAY_CARD_HEIGHT);
  assert.equal(computeOverlayTop({ pointerY: 30, lineTop: null, viewportHeight: 800 }), MARGIN);
});

test('浮层定位：扫全视口，任何指针/落点线组合都不压线且不出视口', () => {
  const viewportHeight = 800;
  const minTop = MARGIN;
  const maxTop = viewportHeight - OVERLAY_CARD_HEIGHT - MARGIN;
  for (let lineTop = 20; lineTop <= 780; lineTop += 10) {
    for (let pointerY = Math.max(0, lineTop - 140); pointerY <= Math.min(viewportHeight, lineTop + 140); pointerY += 20) {
      const top = computeOverlayTop({ pointerY, lineTop, viewportHeight });
      assert.ok(
        Number.isFinite(top) && top >= minTop && top <= maxTop,
        `lineTop=${lineTop} pointerY=${pointerY} → top=${top} 越界`,
      );
      assert.equal(
        overlapsLine(top, lineTop),
        false,
        `lineTop=${lineTop} pointerY=${pointerY} → top=${top} 压住了落点线`,
      );
    }
  }
});

test('浮层定位：视口矮到两侧都放不下时仍返回视口内的结果', () => {
  const top = computeOverlayTop({ pointerY: 70, lineTop: 70, viewportHeight: 140 });
  assert.ok(top >= MARGIN && top <= 140 - OVERLAY_CARD_HEIGHT - MARGIN, `top=${top} 必须留在视口内`);
});

test('落点线矩形同时带容器相对坐标与视口坐标：滚动/偏移下两套坐标不能混用', () => {
  const groups = [
    { id: 'gp', name: '置顶组', pinned: true, createdAt: 1, updatedAt: 1 },
    { id: 'g1', name: '工作', createdAt: 2, updatedAt: 2 },
    { id: 'g2', name: '项目', createdAt: 3, updatedAt: 3 },
  ];
  const bots = [
    { id: 'p1', name: '置顶1', group: 'g1', pinned: true, createdAt: 1, updatedAt: 1 },
    { id: 'b1', name: '组1甲', group: 'g1', sortOrder: 0, createdAt: 2, updatedAt: 2 },
    { id: 'b2', name: '组2甲', group: 'g2', sortOrder: 0, createdAt: 3, updatedAt: 3 },
    { id: 'b3', name: '组2乙', group: 'g2', sortOrder: 1, createdAt: 4, updatedAt: 4 },
  ] as any[];
  const { groupMap } = groupUnpinnedBots(
    bots.filter((bot) => !bot.pinned),
    groups as any,
  );
  const rect = (top: number, height: number) => ({ top, bottom: top + height, left: 0, right: 240, height });
  const layout = {
    containerRect: rect(120, 600),
    scrollTop: 40,
    clientWidth: 250,
    pinnedSection: { rect: rect(130, 40), rowRects: [rect(150, 36)] },
    groupSections: [
      { group: groups[1] as any, rect: rect(180, 120), headerRect: rect(180, 28), rowRects: [rect(210, 36)] },
      { group: groups[2] as any, rect: rect(320, 120), headerRect: rect(320, 28), rowRects: [rect(350, 36), rect(386, 36)] },
    ],
    ungroupedSection: null,
    hiddenRect: null,
  };
  const drag = {
    kind: 'bot' as const,
    bot: bots[1]!,
    isPinned: false,
    sourceGroupId: 'g1',
    pointerId: 1,
    pointerX: 100,
    pointerY: 360,
    width: 220,
  };
  const { preview } = evaluateSidebarDropPreview({
    drag,
    clientX: 100,
    clientY: 350,
    layout,
    bots,
    groups: groups as any,
    groupMap,
    isGroupCollapsed: () => false,
  });
  assert.equal(preview?.kind, 'bot');
  const line = preview?.kind === 'bot' ? preview.line : null;
  assert.ok(line, '跨组悬停应算出落点线');
  // 落点线在 g2 首行上方 1px：视口坐标 349，容器相对坐标 349 - 120 + 40 = 269
  assert.equal(line.viewportTop, 349, 'viewportTop 必须是视口坐标（浮层选边用）');
  assert.equal(line.top, 349 - 120 + 40, 'top 仍是容器相对坐标（指示线渲染用）');
});

test('SidebarDragOverlayCard 浮层定位接线：必须走 computeOverlayTop 并读落点线的视口坐标', () => {
  const src = readWebSource('features/sidebar/SidebarDragOverlayCard.tsx');
  assert.ok(src.includes('computeOverlayTop('), '窄屏分支必须用 computeOverlayTop 计算 top');
  assert.ok(!src.includes('pointerY - 64'), '不许再写死「指针上方 64px」的旧偏移');
  assert.ok(src.includes('viewportTop'), '浮层必须拿落点线的视口坐标 line.viewportTop 来选边');
});
