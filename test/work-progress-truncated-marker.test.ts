import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

/**
 * 「已截断」标记（`truncated`）：`report_to_user` 的 `progress` / `plan_change` 超过 500 码点时，平台截成
 * 500 码点并补一个 `…` 再写进 `app.work-progress`。卡片上只有一个省略号会被读成「人手写的省略号」，所以写出
 * 的 entry 同时带 `truncated: true`，投影成 `ThreadEntry.truncated`，前端据此挂「已截断」小标记。
 *
 * 三条不变量：① 截断过 → 落库与投影都带标记 ② 没截断 → 这个字段一个都不写 ③ 老数据没有它时按「没截断」读，
 * 不报错也不误标（脏值同理）。
 */
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-truncated-marker-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { platform } = await import('../src/server.js');
const { conversationIdOf } = await import('../src/domain/conversation-id.js');
const { formatWorkProgressEntry } = await import('../src/runtime/live-view-entry-helpers.js');

const ctx = BACKGROUND_CONTEXT;
const noModel = { provider: 'nope', modelId: 'nope' };
const bot = platform.store.createBot({ name: 'TRUNC-MARK', model: noModel });
const dm = String((await platform.ensureDmThread(bot.id)).id);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor<T>(read: () => T | undefined | '' | null, what: string): Promise<T> {
  for (let i = 0; i < 120; i += 1) {
    const value = read();
    if (value) return value as T;
    await sleep(50);
  }
  throw new Error(`timed out waiting for ${what}`);
}

const spawned = await platform.work.spawnSubagent({
  conversationId: dm,
  spec: 'WP-TRUNC 截断标记',
  title: '截断标记测试',
});
assert.equal(spawned.ok, true, spawned.message);
const subagentConversation = await waitFor(
  () => platform.db.getSubagent(spawned.runId!)?.subagentConversationId,
  'subagent conversation',
);

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

/** 码点口径，跟服务端一样（`Array.from`），不按 UTF-16 数。 */
const points = (text: string): number => Array.from(text).length;

interface RawProgress {
  kind: string;
  data?: { text?: string; truncated?: unknown };
}

/** 一条 entry 的原始记录：看落库的 `data`，也就是导出 / 体检这些别的读者看到的那一份。 */
async function rawProgress(): Promise<RawProgress[]> {
  const conversation = await platform.harnessInstance.conversation(conversationIdOf(dm), ctx);
  if (!conversation) return [];
  const page = await conversation.entries({ order: 'ascending' }, 500, undefined, ctx);
  return (page.items as unknown as RawProgress[]).filter((record) => record.kind === 'app.work-progress');
}

/** 投影后的 entry：UI 真正收到的那一份。 */
async function projectedProgress() {
  return (await platform.transcript(dm, 500)).filter((entry) => entry.role === 'work-progress');
}

const report = (input: Record<string, unknown>, now: number) =>
  platform.reportToUser({ fromBotId: bot.id, conversationId: subagentConversation, ...input } as never, { now });

const T0 = Date.now();

test('超长进展：写 500 码点 + 一个 …，落库带 truncated: true，回执说明已截断', async () => {
  const result = await report({ text: '字'.repeat(600), kind: 'progress' }, T0);
  assert.equal(result.code, 'written');
  assert.match(result.message, /已截断/);

  const [raw] = await rawProgress();
  assert.ok(raw?.data, 'entry 没写出来');
  const written = String(raw.data.text);
  assert.equal(points(written), 500, '截断后是 500 码点');
  assert.ok(written.endsWith('…'), '末尾要能看出被截断');
  assert.equal(raw.data.truncated, true);

  const [entry] = await projectedProgress();
  assert.equal(entry?.truncated, true, '投影要把它带给前端');
  assert.equal(entry?.text, written);
});

test('没超长的进展：不写这个字段，投影里也没有标记', async () => {
  const short = '短进展';
  const result = await report({ text: short, kind: 'plan_change' }, T0 + 120_000);
  assert.equal(result.code, 'written');
  assert.doesNotMatch(result.message, /已截断/);

  const raw = await rawProgress();
  const last = raw[raw.length - 1];
  assert.equal(last?.data?.text, short);
  assert.equal(
    Object.prototype.hasOwnProperty.call(last?.data ?? {}, 'truncated'),
    false,
    '没截断就不该有 truncated 这个字段',
  );

  const entries = await projectedProgress();
  const projected = entries[entries.length - 1];
  assert.equal(projected?.progressKind, 'plan_change');
  assert.equal(projected?.truncated, undefined);
});

test('老数据没有 truncated 字段：投影按「没截断」读，脏值也不误标', () => {
  const base = { id: 'e-1', conversationId: dm, kind: 'app.work-progress', ts: 1, seq: 1, taskId: undefined };
  const legacy = formatWorkProgressEntry(base, { kind: 'progress', text: '老 entry…' }, () => undefined);
  assert.equal(legacy.truncated, undefined);
  const flagged = formatWorkProgressEntry(
    base,
    { kind: 'progress', text: '新 entry…', truncated: true },
    () => undefined,
  );
  assert.equal(flagged.truncated, true);
  const garbage = formatWorkProgressEntry(
    base,
    { kind: 'progress', text: '脏数据…', truncated: 'yes' },
    () => undefined,
  );
  assert.equal(garbage.truncated, undefined);
});
