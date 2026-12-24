import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

// `src/config.ts` reads the data dir when it is first imported, so both knobs come first.
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-uploads-settings-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const { PATHS } = await import('../src/config.js');
const { conversationIdOf } = await import('../src/domain/conversation-id.js');
const { SETTINGS, getSpec, resolveBotMaxAttachmentBytes, resolveSettings } = await import('../src/domain/settings.js');

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

const putSettings = (values: Record<string, unknown>) =>
  app.request('/api/settings', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ values }),
  });

/** Parse enough yaml for these assertions: flat `'a.b': value` lines under `keys:`. */
function keysInSettingsFile(): Record<string, unknown> {
  const text = fs.existsSync(PATHS.settings) ? fs.readFileSync(PATHS.settings, 'utf8') : '';
  const out: Record<string, unknown> = {};
  for (const line of text.split('\n')) {
    const match = /^\s+'?([\w.]+)'?:\s*(.+)$/.exec(line);
    if (match) out[match[1] as string] = (match[2] as string).trim();
  }
  return out;
}

test('设置项已注册：类型 / 默认值 / 范围 / 分组', () => {
  const retention = getSpec('uploads.retentionDays');
  assert.ok(retention, 'uploads.retentionDays is registered');
  assert.equal(retention!.type, 'int');
  assert.equal(retention!.default, 30);
  assert.equal(retention!.min, 1);
  assert.equal(retention!.max, 365);
  assert.equal(retention!.group, 'data');
  assert.equal(retention!.overridable, false, 'a disk budget is global, not per bot');
  assert.equal(retention!.outOfRange, 'reject');

  const quota = getSpec('uploads.quotaMb');
  assert.ok(quota, 'uploads.quotaMb is registered');
  assert.equal(quota!.type, 'int');
  assert.equal(quota!.default, 10240);
  assert.equal(quota!.min, 100);
  assert.equal(quota!.max, 102400);
  assert.equal(quota!.group, 'data');
  assert.equal(quota!.overridable, false);
  assert.equal(quota!.outOfRange, 'reject');

  const botMaxFile = getSpec('uploads.botMaxFileMb');
  assert.ok(botMaxFile, 'uploads.botMaxFileMb is registered');
  assert.equal(botMaxFile!.type, 'int');
  assert.equal(botMaxFile!.default, 1024);
  assert.equal(botMaxFile!.min, 1);
  assert.equal(botMaxFile!.max, 102400);
  assert.equal(botMaxFile!.group, 'data');
  assert.equal(botMaxFile!.overridable, false);
  assert.equal(botMaxFile!.outOfRange, 'reject');

  // Nothing else in the registry was disturbed by the new specs.
  assert.ok(SETTINGS.some((spec) => spec.key === 'runtime.maxTurns' && spec.outOfRange === undefined));
});

test('默认值：什么都没配时是 30 天 / 10240 MB（10 GB） / 1024 MB（1 GB）', () => {
  const values = resolveSettings().values;
  assert.equal(values['uploads.retentionDays'], 30);
  assert.equal(values['uploads.quotaMb'], 10240);
  assert.equal(values['uploads.botMaxFileMb'], 1024);
  assert.equal(resolveBotMaxAttachmentBytes(), 1024 * 1024 * 1024);
});

test('老 settings.yaml 缺字段：缺失即默认，未知 key 依旧被忽略', () => {
  fs.mkdirSync(PATHS.data, { recursive: true });
  fs.writeFileSync(
    PATHS.settings,
    ['keys:', '  runtime.maxTurns: 120', '  uploads.retentionDays: 7', '  some.removedKey: 1', ''].join('\n'),
  );
  const values = resolveSettings().values;
  assert.equal(values['uploads.retentionDays'], 7, 'a present value wins');
  assert.equal(values['uploads.quotaMb'], 10240, 'a missing value falls back to the default');
  assert.equal(values['uploads.botMaxFileMb'], 1024, 'missing botMaxFileMb falls back to 1 GB');
  assert.equal(values['runtime.maxTurns'], 120, 'other keys keep working');

  // A legacy `compaction:` block (no `keys` entry) still resolves, and the new keys do not disturb it.
  fs.writeFileSync(PATHS.settings, ['compaction:', '  enabled: false', '  keepRecentTokens: 12000', ''].join('\n'));
  const afterLegacy = resolveSettings().values;
  assert.equal(afterLegacy['compaction.enabled'], false, 'the legacy block still maps');
  assert.equal(afterLegacy['uploads.retentionDays'], 30);
  assert.equal(afterLegacy['uploads.quotaMb'], 10240);
  assert.equal(afterLegacy['uploads.botMaxFileMb'], 1024);
});

test('PUT /api/settings：范围内可改，写入 settings.yaml', async () => {
  fs.rmSync(PATHS.settings, { force: true });
  const response = await putSettings({
    'uploads.retentionDays': 7,
    'uploads.quotaMb': 512,
    'uploads.botMaxFileMb': 256,
  });
  assert.equal(response.status, 200);
  const saved = keysInSettingsFile();
  assert.equal(saved['uploads.retentionDays'], '7');
  assert.equal(saved['uploads.quotaMb'], '512');
  assert.equal(saved['uploads.botMaxFileMb'], '256');
  const values = resolveSettings().values;
  assert.equal(values['uploads.retentionDays'], 7);
  assert.equal(values['uploads.quotaMb'], 512);
  assert.equal(values['uploads.botMaxFileMb'], 256);
  assert.equal(resolveBotMaxAttachmentBytes(), 256 * 1024 * 1024);
});

test('PUT /api/settings：越界与非法值返回 400，且不落盘', async () => {
  fs.rmSync(PATHS.settings, { force: true });
  for (const bad of [
    { 'uploads.retentionDays': 0 },
    { 'uploads.retentionDays': 366 },
    { 'uploads.retentionDays': 'abc' },
    { 'uploads.quotaMb': 99 },
    { 'uploads.quotaMb': 102401 },
    { 'uploads.quotaMb': 'lots' },
    { 'uploads.botMaxFileMb': 0 },
    { 'uploads.botMaxFileMb': 102401 },
    { 'uploads.botMaxFileMb': 'huge' },
  ]) {
    const response = await putSettings(bad);
    assert.equal(response.status, 400, `${JSON.stringify(bad)} must be refused`);
    const body = (await response.json()) as { error: string };
    assert.match(body.error, /需要是/, `${JSON.stringify(bad)} has a readable message`);
  }
  const values = resolveSettings().values;
  assert.equal(values['uploads.retentionDays'], 30, 'a refused value changes nothing');
  assert.equal(values['uploads.quotaMb'], 10240);
  assert.equal(values['uploads.botMaxFileMb'], 1024);
  assert.equal(fs.existsSync(PATHS.settings), false, 'nothing was written');
});

test('PUT /api/settings：未知 key 仍被忽略（既有容错不变）', async () => {
  fs.rmSync(PATHS.settings, { force: true });
  const response = await putSettings({ 'uploads.quotaMb': 4096, 'nope.unknown': 5 });
  assert.equal(response.status, 200);
  assert.equal(resolveSettings().values['uploads.quotaMb'], 4096);
  assert.equal(keysInSettingsFile()['nope.unknown'], undefined, 'the unknown key is not persisted');
});

test('uploads.botMaxFileMb 实时作用于 sendFile 上限，并支持直接投递视频', async () => {
  fs.rmSync(PATHS.settings, { force: true });
  const bot = platform.store.createBot({ name: 'MediaBot' });
  const conversation = await platform.ensureDmThread(bot.id);
  const cwd = platform.store.resolveCwd(bot);
  fs.mkdirSync(cwd, { recursive: true });

  const mp4Head = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00]);
  const videoPayload = Buffer.concat([mp4Head, Buffer.alloc(1_200_000, 0x22)]);
  fs.writeFileSync(path.join(cwd, 'clip.mp4'), videoPayload);

  // 全局上限调成 1 MB：1.2 MB 视频被拒绝，且不会写入会话。
  const set1Mb = await putSettings({ 'uploads.botMaxFileMb': 1 });
  assert.equal(set1Mb.status, 200);
  const rejected = await platform.sendFile({
    botId: bot.id,
    conversationId: String(conversation.id),
    rawPath: 'clip.mp4',
  });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.code, 'too_large');
  assert.match(rejected.message, /超过单文件上限 1 MB/);

  // 调高到 2 MB：同一个视频立即投递成功，且 entry 的 attachment.kind === 'video'。
  const set2Mb = await putSettings({ 'uploads.botMaxFileMb': 2 });
  assert.equal(set2Mb.status, 200);
  const accepted = await platform.sendFile({
    botId: bot.id,
    conversationId: String(conversation.id),
    rawPath: 'clip.mp4',
    caption: '演示录屏',
  });
  assert.equal(accepted.ok, true);
  assert.equal(accepted.code, 'ok');
  assert.match(accepted.message, /MP4 视频/);

  const transcript = await platform.transcript(String(conversation.id));
  const botFile = transcript.find((e) => e.role === 'bot-file');
  assert.ok(botFile, 'transcript contains bot-file entry');
  assert.equal(botFile!.attachments?.[0]?.kind, 'video');
  assert.equal(botFile!.attachments?.[0]?.name, 'clip.mp4');
  assert.equal(botFile!.attachments?.[0]?.bytes, videoPayload.length);
});

test('send_file 轮次配额：ACP 直连会话（无 model 条目）遇到新输入重新计数', async () => {
  const bot = platform.store.createBot({ name: 'AcpRoundBot' });
  const conversation = await platform.ensureDmThread(bot.id);
  const conversationId = String(conversation.id);
  const cwd = platform.store.resolveCwd(bot);
  fs.mkdirSync(cwd, { recursive: true });
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64',
  );
  fs.writeFileSync(path.join(cwd, 'one.png'), png);

  const ctx = BACKGROUND_CONTEXT;
  const conv = await platform.harnessInstance.conversation(conversationIdOf(conversationId), ctx);
  assert.ok(conv, 'the DM conversation exists');

  // 这一轮已经投了 7 个文件，中间夹着 ACP 自己的产出（都没有 `model`）：它们不是边界。
  for (let i = 0; i < 7; i += 1) {
    await conv!.submit(
      {
        type: 'write',
        entry: {
          kind: 'app.bot-file',
          data: {
            attachments: [
              { name: `old-${i}.png`, kind: 'image', url: `/api/bots/${bot.id}/uploads/old${i}.png`, bytes: 1 },
            ],
            at: Date.now(),
          },
        },
      },
      ctx,
    );
  }
  for (const entry of [
    { kind: 'app.acp-reply', data: { text: '已发 7 个', at: Date.now() } },
    { kind: 'app.acp-tool', data: { toolName: 'send_file', at: Date.now() } },
    { kind: 'app.work-progress', data: { workId: 'w1', kind: 'progress', text: '进展', at: Date.now() } },
  ]) {
    await conv!.submit({ type: 'write', entry }, ctx);
  }

  const eighth = await platform.sendFile({ botId: bot.id, conversationId, rawPath: 'one.png', caption: '' });
  assert.equal(eighth.ok, true, `第 8 个应该放行：${eighth.message}`);
  const ninth = await platform.sendFile({ botId: bot.id, conversationId, rawPath: 'one.png', caption: '' });
  assert.equal(ninth.ok, false);
  assert.equal(ninth.code, 'round_limit');

  // 轮内落下的展示类条目都没有 `model`，但不是新一轮输入：系统 note、定时报告卡片、任务卡片、以及 Bot 发给别人的
  // bot-message 在自己会话里的副本（from = 自己、to = 对方）。它们不能把这一轮已投满的配额清零。
  for (const entry of [
    { kind: 'app.note', data: { text: '任务 #w1 已取消', level: 'warn', at: Date.now() } },
    { kind: 'app.scheduled-report', data: { scheduleId: 'st_1', runId: 'sr_1', status: 'completed', at: Date.now() } },
    { kind: 'app.task-card', data: { taskId: 't1', direction: 'outbound', at: Date.now() } },
    { kind: 'app.bot-message', data: { from: bot.id, to: 'peer-bot', text: '回执', direction: 'request', at: Date.now() } },
  ]) {
    await conv!.submit({ type: 'write', entry }, ctx);
  }
  const stillBlocked = await platform.sendFile({ botId: bot.id, conversationId, rawPath: 'one.png', caption: '' });
  assert.equal(stillBlocked.ok, false, `轮内展示条目不应重置配额：${stillBlocked.message}`);
  assert.equal(stillBlocked.code, 'round_limit');

  // ACP 的新一轮用户输入（无 `model` 的 app.chat）截断扫描：上一轮的 8 个不再算进来。
  await conv!.submit(
    { type: 'write', entry: { kind: 'app.chat', data: { author: 'user', text: '新一轮', at: Date.now() } } },
    ctx,
  );
  const nextRound = await platform.sendFile({ botId: bot.id, conversationId, rawPath: 'one.png', caption: '' });
  assert.equal(nextRound.ok, true, `新一轮应该从 0 开始计数：${nextRound.message}`);

  // 带 `wake: true` 的 note（ACP Swarm 叫醒通知）也是一轮的新输入，配额从 0 重新计数。
  await conv!.submit(
    { type: 'write', entry: { kind: 'app.note', data: { text: 'Swarm 已结束', level: 'info', wake: true, at: Date.now() } } },
    ctx,
  );
  const afterWakeNote = await platform.sendFile({ botId: bot.id, conversationId, rawPath: 'one.png', caption: '' });
  assert.equal(afterWakeNote.ok, true, `带 wake 的 note 应开始新一轮：${afterWakeNote.message}`);
});
