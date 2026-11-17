import './helpers/hermetic-models.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-anti-pingpong-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { platform } = await import('../src/server.js');
const { BOT_MESSAGE_MAX_STREAK, BOT_MESSAGE_STREAK_WINDOW_MS } = await import('../src/runtime/collab-service.js');
const { SETTINGS, readGlobalSettings, writeGlobalSettings } = await import('../src/domain/settings.js');

const noModel = { provider: 'nope', modelId: 'nope' };
const botA = platform.store.createBot({ name: 'BotA' });
const botB = platform.store.createBot({ name: 'BotB' });
const botC = platform.store.createBot({ name: 'BotC' });
platform.store.saveBot({ ...botA, model: noModel });
platform.store.saveBot({ ...botB, model: noModel });
platform.store.saveBot({ ...botC, model: noModel });

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

test('sendBotMessage enforces BOT_MESSAGE_MAX_STREAK between a bot pair and does not block other pairs', async () => {
  const baseNow = 1_700_000_000_000;

  for (let i = 0; i < BOT_MESSAGE_MAX_STREAK; i += 1) {
    const fromBotId = i % 2 === 0 ? botA.id : botB.id;
    const toBotId = i % 2 === 0 ? botB.id : botA.id;
    const res = await platform.sendBotMessage(
      { fromBotId, toBotId, text: `ping-${i + 1}`, mode: 'followUp' },
      { now: baseNow + i * 1_000 },
    );
    assert.equal(res.ok, true, `round ${i + 1} should succeed: ${res.message}`);
    assert.match(res.message, /对方会在它自己的主对话里处理并向用户说明，传话到此结束，请不要重复发送或改派任务/);
  }

  const targetDm = String((await platform.ensureDmThread(botB.id)).id);
  const beforeEntries = await platform.transcript(targetDm);

  // 第 5 次连续互发触发代码级熔断，不写入目标主对话
  const blocked = await platform.sendBotMessage(
    { fromBotId: botA.id, toBotId: botB.id, text: '收到谢谢，顺便再给你提点建议', mode: 'followUp' },
    { now: baseNow + 5_000 },
  );
  assert.equal(blocked.ok, false);
  assert.match(blocked.message, new RegExp(`连续传话 ${BOT_MESSAGE_MAX_STREAK} 次`));

  const afterEntries = await platform.transcript(targetDm);
  assert.equal(afterEntries.length, beforeEntries.length, 'blocked message must not be submitted to target DM');

  // 反向（B -> A）共享同一对计数，同样被拦截
  const blockedReverse = await platform.sendBotMessage(
    { fromBotId: botB.id, toBotId: botA.id, text: '不客气', mode: 'followUp' },
    { now: baseNow + 6_000 },
  );
  assert.equal(blockedReverse.ok, false);

  // A 与另一只无关 Bot C 之间的传话不受影响
  const toC = await platform.sendBotMessage(
    { fromBotId: botA.id, toBotId: botC.id, text: '同步给 C', mode: 'followUp' },
    { now: baseNow + 7_000 },
  );
  assert.equal(toC.ok, true, toC.message);
});

test('sendBotMessage streak resets after BOT_MESSAGE_STREAK_WINDOW_MS or when human user speaks / resets thread', async () => {
  const baseNow = 1_800_000_000_000;

  // 超过 10 分钟窗口后自动恢复并可再次发满 BOT_MESSAGE_MAX_STREAK 次
  for (let i = 0; i < BOT_MESSAGE_MAX_STREAK; i += 1) {
    const res = await platform.sendBotMessage(
      {
        fromBotId: i % 2 === 0 ? botA.id : botB.id,
        toBotId: i % 2 === 0 ? botB.id : botA.id,
        text: `window-round-${i + 1}`,
        mode: 'followUp',
      },
      { now: baseNow + BOT_MESSAGE_STREAK_WINDOW_MS + i * 1_000 },
    );
    assert.equal(res.ok, true, res.message);
  }

  const blockedAgain = await platform.sendBotMessage(
    { fromBotId: botA.id, toBotId: botB.id, text: 'extra', mode: 'followUp' },
    { now: baseNow + BOT_MESSAGE_STREAK_WINDOW_MS + 10_000 },
  );
  assert.equal(blockedAgain.ok, false);

  // 真实用户在 BotA 主对话发一条消息后，A↔B 的连续传话计数立即清零
  await platform.sendUserMessage({
    botId: botA.id,
    text: '我来看下情况',
    mode: 'followUp',
  });

  const afterUserMsg = await platform.sendBotMessage(
    { fromBotId: botA.id, toBotId: botB.id, text: '用户补充了新情况', mode: 'followUp' },
    { now: baseNow + BOT_MESSAGE_STREAK_WINDOW_MS + 11_000 },
  );
  assert.equal(afterUserMsg.ok, true, afterUserMsg.message);

  // 再次发满并触发熔断
  for (let i = 1; i < BOT_MESSAGE_MAX_STREAK; i += 1) {
    const res = await platform.sendBotMessage(
      {
        fromBotId: i % 2 === 0 ? botA.id : botB.id,
        toBotId: i % 2 === 0 ? botB.id : botA.id,
        text: `fill-to-limit-${i + 1}`,
        mode: 'followUp',
      },
      { now: baseNow + BOT_MESSAGE_STREAK_WINDOW_MS + 11_000 + i * 1_000 },
    );
    assert.equal(res.ok, true, res.message);
  }

  const blockedBeforeReset = await platform.sendBotMessage(
    { fromBotId: botA.id, toBotId: botB.id, text: 'should-be-blocked', mode: 'followUp' },
    { now: baseNow + BOT_MESSAGE_STREAK_WINDOW_MS + 20_000 },
  );
  assert.equal(blockedBeforeReset.ok, false);

  // 重置 BotA 的会话线程后，连续传话计数清零，额度恢复
  const dmA = String((await platform.ensureDmThread(botA.id)).id);
  await platform.resetThread(dmA);

  const afterResetThread = await platform.sendBotMessage(
    { fromBotId: botA.id, toBotId: botB.id, text: '线程重置后恢复', mode: 'followUp' },
    { now: baseNow + BOT_MESSAGE_STREAK_WINDOW_MS + 21_000 },
  );
  assert.equal(afterResetThread.ok, true, afterResetThread.message);
});

test('runtime.maxBotMessageStreak global setting dynamically controls the streak threshold', async () => {
  const spec = SETTINGS.find((s) => s.key === 'runtime.maxBotMessageStreak');
  assert.ok(spec, 'runtime.maxBotMessageStreak must be registered in SETTINGS');
  assert.equal(spec.group, 'limits');
  assert.equal(spec.overridable, false);
  assert.equal(spec.default, BOT_MESSAGE_MAX_STREAK);
  assert.equal(readGlobalSettings()['runtime.maxBotMessageStreak'], BOT_MESSAGE_MAX_STREAK);

  writeGlobalSettings({ 'runtime.maxBotMessageStreak': 2 });
  try {
    assert.equal(readGlobalSettings()['runtime.maxBotMessageStreak'], 2);
    const baseNow = 1_900_000_000_000;

    const r1 = await platform.sendBotMessage(
      { fromBotId: botB.id, toBotId: botC.id, text: 'custom-1', mode: 'followUp' },
      { now: baseNow },
    );
    assert.equal(r1.ok, true);

    const r2 = await platform.sendBotMessage(
      { fromBotId: botC.id, toBotId: botB.id, text: 'custom-2', mode: 'followUp' },
      { now: baseNow + 1_000 },
    );
    assert.equal(r2.ok, true);

    const r3 = await platform.sendBotMessage(
      { fromBotId: botB.id, toBotId: botC.id, text: 'custom-3', mode: 'followUp' },
      { now: baseNow + 2_000 },
    );
    assert.equal(r3.ok, false);
    assert.match(r3.message, /连续传话 2 次/);
  } finally {
    writeGlobalSettings({ 'runtime.maxBotMessageStreak': null });
  }
});
