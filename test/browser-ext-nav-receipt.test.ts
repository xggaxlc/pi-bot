import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

// #850 回归：`browser_navigate` 的成功回执曾经自己拼一句固定文案（「已导航到 X。旧快照 uid 已失效…」），
// 把扩展上报的 created / waitedMs / blankPage / emptyPage 全丢了——读回执的人既判断不了这次导航成没成，
// 也不知道该不该再等等。这里从**工具入口**验：入口直接拼文案就必须红，只有走现成格式化才带得出事实。
//
// 同一口径：先设临时数据目录再动态 import（prompts 清单自检与 config 在 import 期读环境）。
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-browser-nav-receipt-'));
process.env.PI_BOT_DATA = dataDir;

const { createBrowserExtPlugin } = await import('../src/plugins/browser-ext.js');

after(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function textOf(result: { output?: Array<{ type?: string; text?: string }> }): string {
  return (result.output ?? [])
    .filter((block) => block.type === 'text')
    .map((block) => block.text ?? '')
    .join('\n');
}

/** 跑真身 browser_navigate：扩展那边只回一条 navigate 结果。 */
async function navigate(result: Record<string, unknown>) {
  const services = {
    browserExtCall: async () => ({ ok: true as const, assetId: 'asset_test', label: '测试资产', result }),
  };
  const plugin = createBrowserExtPlugin(services as never);
  const nav = plugin.tools!.find((tool) => tool.name === 'browser_navigate')!;
  return nav.execute({ url: 'https://a.test/requested' } as never, { conversationId: 'dm:x' } as never, {} as never);
}

test('#850 navigate 回执：新建标签页 / 等了多久 / 空页三条事实都要出现在正文里', async () => {
  const res = await navigate({
    urlAfter: 'https://a.test/x',
    created: true,
    tabId: 12,
    waitedMs: 850,
    emptyPage: true,
    uidInvalidation: 'ok',
  });
  assert.equal(res.isError, undefined, textOf(res));
  const text = textOf(res);
  assert.match(text, /已导航到 https:\/\/a\.test\/x/);
  assert.match(text, /新建工作标签页 tabId=12/);
  assert.match(text, /等了 850ms/);
  assert.match(text, /页面还是空的，可能还没渲染完/);
  assert.match(text, /旧快照 uid 已失效/);
  // 结构化字段进 details，正文只留给人看的事实。
  const details = res.details as Record<string, unknown>;
  assert.equal(details.url, 'https://a.test/x');
  assert.equal(details.created, true);
  assert.equal(details.waitedMs, 850);
  assert.equal(details.emptyPage, true);
  assert.equal(details.blankPage, false);
  assert.equal(details.uidInvalidation, 'ok');
});

test('#850 navigate 回执：只拿到空白页时同样要报出来', async () => {
  const res = await navigate({
    urlAfter: 'https://a.test/blank',
    created: false,
    tabId: 3,
    waitedMs: 1200,
    blankPage: true,
    emptyPage: false,
    uidInvalidation: 'ok',
  });
  const text = textOf(res);
  assert.match(text, /只拿到空白页，可能还没加载完/);
  assert.match(text, /等了 1200ms/);
  assert.equal(text.includes('新建工作标签页'), false, '没新建标签页就不许说新建');
});

test('#850 navigate 回执：事实全为假时不加噪音', async () => {
  const res = await navigate({
    urlAfter: 'https://a.test/y',
    created: false,
    waitedMs: 0,
    blankPage: false,
    emptyPage: false,
    uidInvalidation: 'ok',
  });
  assert.equal(textOf(res), '已导航到 https://a.test/y。旧快照 uid 已失效，请重新取快照再操作。');
  // urlAfter 缺失时退回请求的 URL，不能只剩一句「已导航到 」。
  const noUrl = await navigate({ created: false, waitedMs: 0, uidInvalidation: 'ok' });
  assert.match(textOf(noUrl), /已导航到 https:\/\/a\.test\/requested/);
});

test('#850 navigate 回执：uid 没能作废时保留原警告，且照样带导航事实', async () => {
  const res = await navigate({
    urlAfter: 'https://a.test/z',
    created: true,
    tabId: 9,
    waitedMs: 700,
    uidInvalidation: 'failed',
  });
  const text = textOf(res);
  assert.match(text, /没能作废/);
  assert.match(text, /不要复用导航前的 uid/);
  assert.match(text, /新建工作标签页 tabId=9/);
  assert.match(text, /等了 700ms/);
  assert.equal((res.details as Record<string, unknown>).uidInvalidation, 'failed');
});
