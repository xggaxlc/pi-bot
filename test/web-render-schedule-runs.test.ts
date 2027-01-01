import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, renderUi } from './helpers/web.js';

const {
  buildRunTranscriptView,
  formatRunClock,
  formatRunDateTime,
  formatRunDuration,
  isLongTriggerPrompt,
  isVisibleRunEntry,
} = await importWeb<{
  buildRunTranscriptView: (entries: any[], options?: { showThinking?: boolean }) => any;
  formatRunClock: (ts: number | null | undefined, timeZone?: string | null) => string;
  formatRunDateTime: (ts: number | null | undefined, timeZone?: string | null) => string;
  formatRunDuration: (startedAt: number, completedAt: number | null) => string;
  isLongTriggerPrompt: (text: string) => boolean;
  isVisibleRunEntry: (entry: any, options?: { showThinking?: boolean }) => boolean;
}>('features/board/lib/scheduleRunsView');

const { ScheduleRunTranscript, ScheduleRunMessageCard } = await importWeb<{
  ScheduleRunTranscript: any;
  ScheduleRunMessageCard: any;
}>('features/board/ScheduleRunTranscript');

const BOT = {
  id: 'bot-nightly',
  name: 'dev-box',
  icon: 'robot',
  color: 'emerald',
  group: 'default',
  soul: '',
  model: { provider: 'fake', modelId: 'fake-1' },
};

let seq = 0;
function entry(over: Record<string, unknown> = {}): any {
  seq += 1;
  return {
    id: `sr-e-${seq}`,
    conversationId: 'sched:run-1',
    kind: 'app.chat',
    role: 'assistant',
    text: '',
    ts: 1_763_047_800_000 + seq * 1000,
    seq,
    ...over,
  };
}

function visibleText(html: string): string {
  return html.replace(/<!--[\s\S]*?-->/g, '').replace(/<[^>]*>/g, '').trim();
}

test('isVisibleRunEntry 与 buildRunTranscriptView：过滤纯空占位并把连续工具折叠为过程组', () => {
  const prompt = '【定时任务触发】\n任务名称：dev-box 夜间巡检\n\n任务内容：\n1. 执行脚本\n2. 判据';
  const raw = [
    entry({ role: 'user', text: prompt }),
    entry({ role: 'assistant', text: '我先执行数据采集脚本。' }),
    entry({ role: 'tool', toolName: 'read', text: 'ok' }),
    entry({ role: 'tool', toolName: 'bash', text: 'ok' }),
    // 真实会话里工具调用回合产生的空正文 assistant 条目（截图里的空白框根源）
    entry({ role: 'assistant', text: '', thinking: '' }),
    entry({ role: 'tool', toolName: 'bash', text: 'ok' }),
    entry({ role: 'assistant', text: '   \n ' }),
    entry({ role: 'tool', toolName: 'routine_complete', text: 'ok' }),
    entry({ role: 'assistant', text: '夜间巡检：正常' }),
  ];

  const view = buildRunTranscriptView(raw, { showThinking: true });
  assert.equal(view.visibleEntries.length, 7, '两条空正文 assistant 回合必须被过滤');
  assert.equal(view.processLayout.anchors.size, 1, '4 个连续工具调用收拢为 1 个过程组');
  const group = Array.from(view.processLayout.anchors.values())[0] as any;
  assert.equal(group.toolCount, 4);
  assert.deepEqual(group.toolLabels, ['读取文件', '执行本地命令', '定时任务收尾汇报']);
});

test('ScheduleRunTranscript：复现现场结构时绝不出现空卡片，长触发指令默认折叠，步骤收拢为过程组', async () => {
  const prompt = [
    '【定时任务触发】',
    '任务名称：dev-box 夜间巡检 (每日 23:30)',
    '触发方式：计划触发（每天 23:30）',
    '当前时间：2026/11/13 23:30:00（Asia/Shanghai）',
    '',
    '任务内容：',
    '1. 执行巡检脚本',
    '2. 全部正常则只回一行「夜间巡检：正常」',
  ].join('\n');

  const html = await renderUi(
    h(ScheduleRunTranscript, {
      entries: [
        entry({ role: 'user', text: prompt }),
        entry({ role: 'assistant', text: '我先执行数据采集脚本。' }),
        entry({ role: 'tool', toolName: 'read', text: 'readme content' }),
        entry({ role: 'tool', toolName: 'bash', text: 'ok' }),
        entry({ role: 'assistant', text: '' }),
        entry({ role: 'tool', toolName: 'bash', text: 'ok 2' }),
        entry({ role: 'assistant', text: '' }),
        entry({ role: 'tool', toolName: 'routine_complete', text: 'done' }),
        entry({ role: 'assistant', text: '夜间巡检：正常' }),
      ],
      ownerBot: BOT,
      allBots: [BOT],
      timezone: 'Asia/Shanghai',
      showThinking: true,
      promptPreview: '1. 执行巡检脚本',
    }),
  );

  // 1. 触发指令默认折叠
  assert.match(html, /data-schedule-prompt=""/);
  assert.match(html, /aria-expanded="false"/);
  assert.match(html, /触发指令/);
  assert.equal(html.includes('2. 全部正常则只回一行'), false, '折叠态不平铺整段长指令');

  // 2. 过程组代替逐条工具卡
  assert.match(html, /data-process-group=""/);
  assert.match(html, /已执行 4 次操作/);

  // 3. 只有两个真实有正文的助手气泡，绝无空气泡
  const bubbles = html.match(/data-schedule-run-bubble="assistant"/g) ?? [];
  assert.equal(bubbles.length, 2, `应当只渲染 2 个助手气泡，实际：${bubbles.length}`);
  assert.match(html, /我先执行数据采集脚本。/);
  assert.match(html, /夜间巡检：正常/);
});

test('ScheduleRunTranscript：纯思考回合跟随 showThinking 走，不产生空气泡', async () => {
  const thinkOnly = entry({ role: 'assistant', text: '', thinking: '先核对磁盘空间指标' });
  const toolStep = entry({ role: 'tool', toolName: 'bash', text: 'df -h' });
  const finalMsg = entry({ role: 'assistant', text: '一切正常', thinking: '无需告警' });

  const onHtml = await renderUi(
    h(ScheduleRunTranscript, {
      entries: [thinkOnly, toolStep, finalMsg],
      ownerBot: BOT,
      allBots: [BOT],
      showThinking: true,
    }),
  );
  assert.match(onHtml, /已完成思考与 1 次操作/, 'thinking-only 与工具合并为同一过程组');
  assert.equal((onHtml.match(/data-schedule-run-bubble="assistant"/g) ?? []).length, 1);
  assert.equal(onHtml.includes('已完成深度思考'), false, '末轮思考折叠进上一过程组，不重复画卡片');

  const offHtml = await renderUi(
    h(ScheduleRunTranscript, {
      entries: [thinkOnly, toolStep, finalMsg],
      ownerBot: BOT,
      allBots: [BOT],
      showThinking: false,
    }),
  );
  assert.match(offHtml, /执行本地命令/, '工具组照旧展示');
  assert.equal((offHtml.match(/data-schedule-run-bubble="assistant"/g) ?? []).length, 1);
  assert.equal(offHtml.includes('已完成思考'), false);
});

test('ScheduleRunMessageCard：空正文、错误、附件、纯思考边界与描述函数一致', async () => {
  assert.equal(
    await renderUi(h(ScheduleRunMessageCard, { entry: entry({ text: '', thinking: '' }), allBots: [BOT] })),
    '',
  );
  assert.equal(
    await renderUi(
      h(ScheduleRunMessageCard, {
        entry: entry({ text: '', thinking: '内部思考' }),
        allBots: [BOT],
        showThinking: false,
      }),
    ),
    '',
  );

  const thinkHtml = await renderUi(
    h(ScheduleRunMessageCard, {
      entry: entry({ text: '', thinking: '内部思考' }),
      allBots: [BOT],
      showThinking: true,
    }),
  );
  assert.match(thinkHtml, /已完成深度思考/);
  assert.ok(visibleText(thinkHtml).length > 0);

  const errHtml = await renderUi(
    h(ScheduleRunMessageCard, {
      entry: entry({ text: '', error: '模型服务超时 504' }),
      allBots: [BOT],
    }),
  );
  assert.match(errHtml, /模型服务超时 504/);

  const fileHtml = await renderUi(
    h(ScheduleRunMessageCard, {
      entry: entry({
        role: 'bot-file',
        text: '',
        attachments: [{ name: 'nightly.log', kind: 'file', url: '/uploads/nightly.log', bytes: 1024 }],
      }),
      allBots: [BOT],
    }),
  );
  assert.match(fileHtml, /nightly\.log/);
  assert.match(fileHtml, /投递文件/);
});

test('isVisibleRunEntry 与时间/耗时格式化边界', () => {
  assert.equal(isVisibleRunEntry(entry({ role: 'divider', kind: 'pi.reset', text: 'reset' })), false);
  assert.equal(isVisibleRunEntry(entry({ role: 'user', text: '   ' })), false);
  assert.equal(isVisibleRunEntry(entry({ role: 'bot-file', text: '', attachments: [] })), false);

  assert.equal(isLongTriggerPrompt('简短指令'), false);
  assert.equal(isLongTriggerPrompt('第一行\n第二行'), true);
  assert.equal(isLongTriggerPrompt('x'.repeat(97)), true);

  assert.equal(formatRunDateTime(null), '—');
  assert.equal(formatRunClock(0), '');
  assert.notEqual(formatRunDateTime(1_763_047_800_000, 'Invalid/Timezone'), '—');
  assert.equal(formatRunDuration(1000, null), '进行中');
  assert.equal(formatRunDuration(1000, 29_000), '28s');
  assert.equal(formatRunDuration(1000, 62_000), '1m 1s');
  assert.equal(formatRunDuration(0, 3_660_000), '1h 1m');
});
