import assert from 'node:assert/strict';
import test from 'node:test';
import { importWeb } from './helpers/web.js';

const { applyTranscriptTopicWindow, applyTranscriptLoad } = await importWeb<any>('lib/transcriptSync');
const { applyExecutionWindow } = await importWeb<any>('features/chat/handoff/useBotHandoff');
const { mergeThreadEntries } = await importWeb<any>('store/reducers');

const CID = 'c-expand';

const entry = (over: Record<string, unknown>) => ({
  conversationId: CID,
  ts: 1_700_000_000_000,
  ...over,
});

test('snapshot / entries 刷新后，已展开的工具结果正文仍保留在窗口里', () => {
  const expanded = entry({
    id: '12',
    seq: 12,
    kind: 'pi.tool-result',
    role: 'tool',
    toolName: 'bash',
    text: '已经展开并加载的工具输出正文',
  });
  const slim = {
    ...expanded,
    text: undefined,
    textChars: '已经展开并加载的工具输出正文'.length,
  };
  const current = {
    entries: [expanded],
    truncated: false,
    live: null,
    entriesCursor: null,
    topicSeq: 0,
  };
  const afterSnapshot = applyTranscriptTopicWindow(current, { entries: [slim], truncated: false, topicSeq: 0 }, 1000);
  assert.equal(afterSnapshot.window.entries[0].text, '已经展开并加载的工具输出正文');
  assert.equal(afterSnapshot.window.entries[0].textChars, undefined);

  const afterEntries = applyTranscriptTopicWindow(afterSnapshot.window, { entries: [slim] }, 1001);
  assert.equal(afterEntries.window.entries[0].text, '已经展开并加载的工具输出正文');
});

test('工单 / 分身执行窗刷新后，已展开的详情正文仍保留', () => {
  const workText = '已经加载的工单执行详情正文';
  const subText = '已经加载的分身回复正文';
  const work = entry({
    id: '30',
    seq: 30,
    kind: 'app.work-progress',
    role: 'work-progress',
    progressKind: 'answer',
    text: workText,
  });
  const subagent = entry({
    id: '31',
    seq: 31,
    kind: 'pi.assistant',
    role: 'assistant',
    text: subText,
  });
  const slimWork = { ...work, text: undefined, textChars: workText.length };
  const slimSub = { ...subagent, text: undefined, textChars: subText.length };
  const merged = applyExecutionWindow([work, subagent], [slimWork, slimSub], 0);
  const byId = Object.fromEntries(merged.map((item: { id: string }) => [item.id, item]));
  assert.equal(byId['30'].text, '已经加载的工单执行详情正文');
  assert.equal(byId['30'].textChars, undefined);
  assert.equal(byId['31'].text, '已经加载的分身回复正文');
  assert.equal(byId['31'].textChars, undefined);
});

test('墓碑或 delta=false 全量回退后，窗口不得残留旧预览 / 缩略图 / blob URL', () => {
  const staleBlob = 'blob:http://localhost/old-preview';
  const staleThumb = 'blob:http://localhost/old-thumb';
  const current = {
    entries: [
      entry({
        id: '150',
        seq: 150,
        kind: 'app.bot-file',
        role: 'bot-file',
        text: '旧附件版本',
        attachments: [
          { name: 'old.png', kind: 'image', url: staleBlob },
          { name: 'thumb.png', kind: 'image', url: staleThumb },
        ],
      }),
      entry({
        id: '80',
        seq: 80,
        kind: 'app.chat',
        role: 'user',
        text: '已被墓碑裁掉的旧消息',
        attachments: [{ name: 'gone.jpg', kind: 'image', url: 'blob:http://localhost/gone' }],
      }),
    ],
    truncated: false,
    live: null,
    entriesCursor: null,
    topicSeq: 10,
  };
  const authoritative = entry({
    id: '150',
    seq: 150,
    kind: 'app.bot-file',
    role: 'bot-file',
    text: '墓碑后的权威版本',
    attachments: [{ name: 'kept.png', kind: 'image', url: '/api/bots/bot/uploads/kept.png' }],
  });

  const rolled = applyTranscriptLoad(
    current,
    {
      conversationId: CID,
      entries: [authoritative],
      truncated: false,
      delta: false,
      live: null,
      topicSeq: 10,
    },
    null,
    5000,
  );
  const urls = (rolled.entries ?? []).flatMap((item: { attachments?: Array<{ url: string }> }) =>
    (item.attachments ?? []).map((attachment) => attachment.url),
  );
  assert.deepEqual(urls, ['/api/bots/bot/uploads/kept.png']);
  assert.equal(urls.some((url: string) => url.startsWith('blob:')), false);
  assert.equal(rolled.entries.some((item: { id: string }) => item.id === '80'), false, '全量回退不得留下窗口外的旧附件消息');

  const afterTombstoneSnapshot = applyTranscriptTopicWindow(
    current,
    { entries: [authoritative], topicSeq: 10 },
    5001,
  );
  const snapshotUrls = afterTombstoneSnapshot.window.entries
    .filter((item: { id: string }) => item.id === '150')
    .flatMap((item: { attachments?: Array<{ url: string }> }) => (item.attachments ?? []).map((a) => a.url));
  assert.deepEqual(snapshotUrls, ['/api/bots/bot/uploads/kept.png']);
  assert.equal(
    snapshotUrls.concat(
      afterTombstoneSnapshot.window.entries
        .filter((item: { id: string }) => item.id === '80')
        .flatMap((item: { attachments?: Array<{ url: string }> }) => (item.attachments ?? []).map((a) => a.url)),
    ).some((url: string) => url.startsWith('blob:') && url.includes('old-')),
    false,
  );
});

test('mergeThreadEntries 在临时气泡被权威条替换后，把带 blob URL 的条目放进 dropped 供调用方回收', () => {
  const temp = entry({
    id: 'temp-send-1',
    seq: Number.MAX_SAFE_INTEGER,
    kind: 'app.chat',
    role: 'user',
    text: '刚发出去的图',
    attachments: [{ name: 'preview.png', kind: 'image', url: 'blob:http://localhost/pending' }],
  });
  const confirmed = entry({
    id: '200',
    seq: 200,
    kind: 'app.chat',
    role: 'user',
    text: '刚发出去的图',
    attachments: [{ name: 'preview.png', kind: 'image', url: '/api/bots/bot/uploads/preview.png' }],
  });
  const result = mergeThreadEntries([temp], [confirmed], Date.now());
  assert.equal(result.entries.some((item: { id: string }) => item.id === 'temp-send-1'), false);
  assert.equal(result.dropped.length, 1);
  assert.equal(result.dropped[0].attachments[0].url, 'blob:http://localhost/pending');
  assert.equal(
    result.entries.flatMap((item: { attachments?: Array<{ url: string }> }) =>
      (item.attachments ?? []).map((a) => a.url),
    ).some((url: string) => url.startsWith('blob:')),
    false,
  );
});
