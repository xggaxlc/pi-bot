import assert from 'node:assert/strict';
import test from 'node:test';
import type { EntryRecord } from '@earendil-works/pi-durable';

import { formatThreadEntry } from '../src/runtime/live-view/entries.js';
import { h, importWeb } from './helpers/web.js';
import { installMinimalDom, renderElement, renderer } from './helpers/web-render.js';

const { FollowupNoticeRow } = await importWeb<{ FollowupNoticeRow: any }>('features/chat/entry/FollowupNoticeRow');
const { ChatEntryRow } = await importWeb<{ ChatEntryRow: any }>('features/chat/ChatEntryRow');
const { collapsesIntoDispatchCard } = await importWeb<{
  collapsesIntoDispatchCard: (entry: any, prev: any) => boolean;
}>('lib/dispatchCollapse');
const { workStageKind } = await importWeb<{
  workStageKind: (entry: any) => string | undefined;
}>('lib/workCard');
const { setLocalePreference } = await importWeb<{ setLocalePreference: (locale: string) => void }>('lib/i18n');

const SAMPLE_TS = Date.UTC(2026, 11, 26, 14, 5, 0);

const formatDeps = {
  attachmentsFor: () => undefined,
  markAttachmentHidden: () => {},
  decisionOf: () => undefined,
  dispatchToolName: 'assign_task',
};

function wakeRecord(id: number, data: unknown): EntryRecord {
  return {
    id,
    conversationId: 1,
    kind: 'app.followup-wake',
    data,
  } as unknown as EntryRecord;
}

function rowProps(entry: any, overrides: Record<string, unknown> = {}) {
  return {
    entry,
    rowKey: `row-${entry.id}`,
    index: 0,
    hidden: false,
    collapsedIntoPrev: false,
    showTurnHeader: false,
    turnStreaming: false,
    hideBubbleHeader: false,
    thinkingFolded: false,
    displayTs: entry.ts ?? 0,
    activeBot: null,
    allBots: [],
    showThinking: true,
    showTools: false,
    workCardExpanded: false,
    reportExpanded: false,
    onToggleWorkCard: () => {},
    onToggleReport: () => {},
    onSelectBot: () => {},
    onAnswerDecision: () => {},
    ...overrides,
  };
}

function nodeText(node: any): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(nodeText).join('');
  return nodeText(node.children ?? node.props?.children);
}

test('formatThreadEntry projects app.followup-wake with short text, standalone, and structured followupNotice', () => {
  const longReason =
    'Check CI run for commit fdc5d418c9e0a1b2c3d4e5f6 and verify `npm run check:web -- --strict` passed after rebase onto origin/master';
  const projected = formatThreadEntry(
    wakeRecord(10, {
      followUpId: 'fu_abc123',
      reason: `  ${longReason}  `,
      summary: `跟进提醒：${longReason}`,
      wake: true,
      at: SAMPLE_TS + 1000,
    }),
    formatDeps,
  );

  assert.ok(projected);
  assert.equal(projected.role, 'note');
  assert.equal(projected.kind, 'app.followup-wake');
  assert.equal(projected.standalone, true);
  assert.equal(projected.text, '跟进提醒');
  assert.equal(projected.text.includes('fdc5d418'), false);
  assert.deepEqual(projected.followupNotice, {
    reason: longReason,
    followUpId: 'fu_abc123',
    at: SAMPLE_TS + 1000,
  });

  // Never collapsed into dispatch cards or folded into work cards.
  const prevDispatch = { id: 't1', role: 'tool', isDispatch: true };
  assert.equal(collapsesIntoDispatchCard(projected, prevDispatch), false);
  assert.equal(workStageKind(projected), undefined);

  // Legacy record with only `summary` strips the prefix; `at` is populated from `data.at` when present.
  const legacyFull = formatThreadEntry(
    wakeRecord(11, { summary: '跟进提醒：检查任务状态' }),
    formatDeps,
  );
  assert.ok(legacyFull);
  assert.equal(legacyFull.text, '跟进提醒');
  assert.equal(legacyFull.standalone, true);
  assert.deepEqual(legacyFull.followupNotice, { reason: '检查任务状态' });

  const legacyWithAt = formatThreadEntry(
    wakeRecord(15, { summary: '跟进提醒：带时间旧记录', at: SAMPLE_TS }),
    formatDeps,
  );
  assert.deepEqual(legacyWithAt?.followupNotice, { reason: '带时间旧记录', at: SAMPLE_TS });

  const legacyAscii = formatThreadEntry(
    wakeRecord(12, { summary: '跟进提醒: verify deploy' }),
    formatDeps,
  );
  assert.deepEqual(legacyAscii?.followupNotice, { reason: 'verify deploy' });

  // Empty wake records produce no visible row.
  assert.equal(formatThreadEntry(wakeRecord(13, { wake: true }), formatDeps), undefined);
  assert.equal(formatThreadEntry(wakeRecord(14, { summary: '跟进提醒：   ' }), formatDeps), undefined);
});

test('FollowupNoticeRow renders compact card without data-thread-note and toggles expand for long reasons', () => {
  setLocalePreference('zh-Hans');
  const restore = installMinimalDom();
  try {
    // Short reason: no expand button, uses data-followup-notice only.
    const shortEntry = {
      id: '20',
      conversationId: '1',
      kind: 'app.followup-wake',
      role: 'note',
      text: '跟进提醒',
      standalone: true,
      ts: SAMPLE_TS,
      seq: 20,
      followupNotice: { reason: '检查分身进展', followUpId: 'fu_short', at: SAMPLE_TS },
    };
    const shortRendered = renderElement(h(FollowupNoticeRow, { entry: shortEntry }));
    try {
      assert.equal(shortRendered.root.findAll((n: any) => n.props?.['data-followup-notice'] !== undefined).length, 1);
      assert.equal(shortRendered.root.findAll((n: any) => n.props?.['data-thread-note'] !== undefined).length, 0);
      assert.equal(shortRendered.root.findAllByType('button').length, 0);
      const text = nodeText(shortRendered.root.find((n: any) => n.props?.['data-followup-notice'] !== undefined));
      assert.ok(text.includes('跟进提醒已触发'));
      assert.ok(text.includes('检查分身进展'));
      assert.match(text, /\d{2}:\d{2}/);
    } finally {
      shortRendered.unmount();
    }

    // Long reason with commit hash & CLI flags: starts clamped to 2 lines and toggles via button.
    const longReason =
      'Check CI status for commit fdc5d418c9e0a1b2c3d4e5f6 and re-run `npm run check:web -- --strict && node scripts/check-arch.mjs` before reporting';
    const longEntry = {
      ...shortEntry,
      id: '21',
      seq: 21,
      followupNotice: { reason: longReason, followUpId: 'fu_long', at: SAMPLE_TS },
    };
    const longRendered = renderElement(h(FollowupNoticeRow, { entry: longEntry }));
    try {
      const pNode = longRendered.root.findByType('p');
      assert.match(String(pNode.props.className), /\bline-clamp-2\b/);
      assert.match(String(pNode.props.className), /\[overflow-wrap:anywhere\]/);

      const btn = longRendered.root.findByType('button');
      assert.equal(btn.props['aria-expanded'], false);
      assert.equal(nodeText(btn).trim(), '展开');

      renderer.act(() => {
        btn.props.onClick();
      });
      const expandedP = longRendered.root.findByType('p');
      assert.equal(/\bline-clamp-2\b/.test(String(expandedP.props.className)), false);
      const collapseBtn = longRendered.root.findByType('button');
      assert.equal(collapseBtn.props['aria-expanded'], true);
      assert.equal(nodeText(collapseBtn).trim(), '收起');

      renderer.act(() => {
        collapseBtn.props.onClick();
      });
      assert.match(String(longRendered.root.findByType('p').props.className), /\bline-clamp-2\b/);
    } finally {
      longRendered.unmount();
    }

    // Multi-line short text (> 2 lines) also triggers clamp & expand toggle.
    const multiLineRendered = renderElement(
      h(FollowupNoticeRow, {
        entry: {
          ...shortEntry,
          id: '22',
          seq: 22,
          followupNotice: { reason: 'Line 1\nLine 2\nLine 3', at: SAMPLE_TS },
        },
      }),
    );
    try {
      assert.match(String(multiLineRendered.root.findByType('p').props.className), /\bline-clamp-2\b/);
      assert.equal(multiLineRendered.root.findAllByType('button').length, 1);
    } finally {
      multiLineRendered.unmount();
    }
  } finally {
    restore();
  }
});

test('ChatEntryRow renders FollowupNoticeRow even when collapsedIntoPrev is true and preserves legacy fallback', () => {
  setLocalePreference('zh-Hans');
  const restore = installMinimalDom();
  try {
    const wakeEntry = {
      id: '30',
      conversationId: '1',
      kind: 'app.followup-wake',
      role: 'note',
      text: '跟进提醒',
      standalone: true,
      ts: SAMPLE_TS,
      seq: 30,
      followupNotice: { reason: '回查发布结果', followUpId: 'fu_30', at: SAMPLE_TS },
    };
    const rendered = renderElement(h(ChatEntryRow, rowProps(wakeEntry, { collapsedIntoPrev: true })));
    try {
      assert.equal(rendered.root.findAll((n: any) => n.props?.['data-followup-notice'] !== undefined).length, 1);
      assert.equal(rendered.root.findAll((n: any) => n.props?.['data-thread-note'] !== undefined).length, 0);
    } finally {
      rendered.unmount();
    }

    const legacyWake = {
      id: '31',
      conversationId: '1',
      kind: 'app.followup-wake',
      role: 'note',
      text: '跟进提醒：旧数据兼容展示',
      ts: SAMPLE_TS,
      seq: 31,
    };
    const legacyRendered = renderElement(h(ChatEntryRow, rowProps(legacyWake)));
    try {
      const box = legacyRendered.root.find((n: any) => n.props?.['data-followup-notice'] !== undefined);
      assert.ok(nodeText(box).includes('旧数据兼容展示'));
      assert.equal(legacyRendered.root.findAll((n: any) => n.props?.['data-thread-note'] !== undefined).length, 0);
    } finally {
      legacyRendered.unmount();
    }
  } finally {
    restore();
  }
});

test('app-skins structureCss softens [data-thread-note] > span radius and left-aligns wrapped notes', async () => {
  const { buildStructureCss } = await import('../kernel-plugins/app-skins/skins/structureCss.js');
  const css = buildStructureCss('[data-theme-preset="test"]');
  const match = /\[data-theme-preset="test"\] \[data-thread-note\] > span \{([\s\S]*?)\}/.exec(css);
  assert.ok(match, 'expected [data-thread-note] > span rule in generated structure CSS');
  const block = match[1]!;
  assert.match(block, /border-radius:\s*var\(--radius-md\)\s*!important/);
  assert.equal(block.includes('--radius-pill'), false);
  assert.match(block, /max-width:\s*85%\s*!important/);
  assert.match(block, /text-align:\s*left\s*!important/);
});
