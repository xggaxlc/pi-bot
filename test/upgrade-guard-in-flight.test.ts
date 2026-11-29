import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { after } from 'node:test';

import { cleanupUpgradeGuardTemps, makeDataDir, tempDirs } from './helpers/upgrade-guard-harness.js';

// `src/config.ts` 在 `PI_BOT_TEST=1` 下拒绝以 `~/.pi-bot` 为数据目录，所以先给它一个自己的临时目录，
// 再动态 import 任何会走到 `PATHS` 的模块（静态 import 会被提升到这一行之前）。
const envDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-upgrade-guard-env-'));
process.env.PI_BOT_DATA = envDataDir;
tempDirs.push(envDataDir);

after(cleanupUpgradeGuardTemps);

const {
  IN_FLIGHT_STATUSES,
  checkInFlightWork,
  formatInFlightReport,
  isFollowUpAlarm,
  isRoutineAlarm,
  normalizeTaskKind,
} = await import('../src/cli/upgrade-guard.js');
const { BotDb } = await import('../src/db.js');

// ---------------------------------------------------------------- 在途检查

test('在途检查: sleeping / waiting 都算在途，并用工单标题和 Bot 名字命名（不是一串 id）', async () => {
  const dataDir = await makeDataDir({
    bots: [{ id: 'b-doujian', name: '豆见' }],
    boardTasks: [
      // 板上还写着 running，harness 已经睡了：判定必须跟 harness 走。
      { id: 't-night', title: '夜间巡检', status: 'running', botId: 'b-doujian', runtimeTaskId: '7' },
      { id: 't-done', title: '早就完事的工单', status: 'completed', botId: 'b-doujian', runtimeTaskId: '8' },
    ],
    tasks: [
      { id: 7, status: 'sleeping', kind: 'pi.agent' },
      { id: 8, status: 'terminal', kind: 'pi.agent' },
      { id: 9, status: 'waiting', kind: 'tool' },
    ],
  });

  const report = checkInFlightWork({ dataDir });
  assert.equal(report.blocked, true);
  assert.equal(report.total, 2, 'terminal 的不算在途');
  assert.equal(report.items.length, 2);

  const named = report.items.find((item) => item.runtimeTaskId === '7');
  assert.ok(named, '在途清单里要有 7 号任务');
  assert.equal(named.type, 'task');
  assert.equal(named.label, '任务');
  assert.equal(named.title, '夜间巡检');
  assert.equal(named.botName, '豆见');
  assert.equal(named.status, 'sleeping');

  // 板上没有的 harness 任务照样算在途，只是叫不出名字。
  const unnamed = report.items.find((item) => item.runtimeTaskId === '9');
  assert.ok(unnamed);
  assert.equal(unnamed.type, 'runtime');
  assert.equal(unnamed.status, 'waiting');

  const lines = formatInFlightReport(report);
  assert.ok(lines[0]!.includes('有 2 项工作还在途'));
  assert.ok(lines.some((line) => line.includes('夜间巡检') && line.includes('豆见') && line.includes('sleeping')));

  // 清单过长时只列前 N 条，剩下的只报数量（对话框不能因为 100 个工单而刷屏）。
  const truncated = formatInFlightReport(report, { limit: 1 });
  assert.ok(truncated.some((line) => line.includes('另有 1 项未列出')));

  // 数据目录里根本没有 runtime.db：没有在途工作，不该拦。
  const fresh = await makeDataDir({ withoutRuntimeDb: true });
  assert.equal(checkInFlightWork({ dataDir: fresh }).blocked, false);
});

test('在途检查: 状态清单与 durable 的 tasks.status 约束一致（sleeping 必须在，blocked 不存在）', () => {
  const statuses: readonly string[] = IN_FLIGHT_STATUSES;
  for (const status of ['pending', 'running', 'waiting', 'sleeping', 'completing']) {
    assert.ok(statuses.includes(status), `${status} 必须算在途`);
  }
  assert.equal(statuses.includes('terminal'), false, 'terminal 是唯一结算状态，不能算在途');
  assert.equal(statuses.includes('blocked'), false, 'runtime.db 的 CHECK 约束里没有 blocked 这个状态');
});

// ---------------------------------------------------------------- G-alarm：`tasks.kind` 是 JSON 编码的

/** 生产 runtime.db 里一只 `app.routine` 的 `record`（190523 那一行的形状，逐字段照抄）。 */
function alarmRecord(phase: string, dueAt = 1_794_459_600_000): Record<string, unknown> {
  return {
    id: 1,
    conversationId: 1,
    kind: 'app.routine',
    version: 1,
    input: { scheduleId: 'st_72b13060' },
    background: true,
    abortRequested: false,
    state: { status: 'sleeping', checkpoint: { phase, dueAt }, until: dueAt },
    startedAt: 1_794_455_331_726,
  };
}

test('在途检查: 真库的 kind 是 JSON 编码的 `"app.routine"` —— 睡着的闹钟不拦升级（S-d 回归）', async () => {
  // 生产实测：`tasks.kind` 存的是 `"app.routine"`（前后各一个双引号，length 13、hex 226170702E726F7574696E6522）。
  // 拿它跟 `'app.routine'` 等值比较恒为假，于是每只启用的定时计划都把升级永久拒掉。
  const dataDir = await makeDataDir({
    tasks: [
      { id: 21, status: 'sleeping', kind: 'app.routine', record: alarmRecord('wait') },
      { id: 22, status: 'sleeping', kind: 'app.routine', record: alarmRecord('wait') },
    ],
  });

  const raw = new DatabaseSync(path.join(dataDir, 'runtime.db'));
  try {
    const stored = raw.prepare('SELECT kind FROM tasks WHERE id = 21').get() as { kind: string };
    assert.equal(stored.kind, '"app.routine"', '夹具必须写 durable 的真实形状：JSON 编码的字符串');
    assert.equal(stored.kind.length, 13, '生产那一列的长度就是 13（含两个引号）');
  } finally {
    raw.close();
  }

  const report = checkInFlightWork({ dataDir });
  assert.equal(report.blocked, false, '只有睡着的闹钟时不该拦升级');
  assert.equal(report.total, 0);
  assert.equal(report.items.length, 0);
  assert.equal(report.message, '没有在途工作（harness 任务只有睡着的定时闹钟）');
});

test('在途检查: 归一化只放行 app.routine + wait —— 别的相位 / 别的 kind / 解不出来的照旧算在途', async () => {
  const dataDir = await makeDataDir({
    tasks: [
      // 同一个任务换到 run 相位：正在建 routine_run，照旧拒绝。
      { id: 31, status: 'sleeping', kind: 'app.routine', record: alarmRecord('run') },
      // 别的 kind 的 sleeping（工单 drain 之类）照旧算在途。
      { id: 32, status: 'sleeping', kind: 'app.assignment' },
      // 解不出来的 kind（老库 / 最小形状的怪值）：不能因为「不像闹钟」就当它没事。
      { id: 33, status: 'sleeping', rawKind: '{not json', record: alarmRecord('wait') },
      // 没有相位可读的 app.routine（record 里没有 checkpoint）：照旧算在途。
      { id: 34, status: 'sleeping', kind: 'app.routine' },
    ],
  });

  const report = checkInFlightWork({ dataDir });
  assert.equal(report.blocked, true);
  assert.equal(report.total, 4);
  assert.deepEqual(
    report.items.map((item) => item.runtimeTaskId),
    ['31', '32', '33', '34'],
  );
});

test('normalizeTaskKind: 解 durable 的 JSON 编码；解不出字符串就原样返回（不丢、也不放行）', () => {
  assert.equal(normalizeTaskKind('"app.routine"'), 'app.routine');
  assert.equal(normalizeTaskKind('"pi.tool"'), 'pi.tool');
  assert.equal(normalizeTaskKind('app.routine'), 'app.routine', '老库 / 最小形状的裸值照旧认');
  assert.equal(normalizeTaskKind('{not json'), '{not json', '解析失败原样返回：它不等于任何已知 kind，因此算在途');
  assert.equal(normalizeTaskKind('123'), '123', '能解析但不是字符串：原样返回');
  assert.equal(normalizeTaskKind('null'), 'null');
  assert.equal(normalizeTaskKind(''), '');
});

test('isRoutineAlarm: 两种编码都认，并且只认 wait 相位', () => {
  assert.equal(isRoutineAlarm({ kind: '"app.routine"', phase: 'wait' }), true, '真库形状');
  assert.equal(isRoutineAlarm({ kind: 'app.routine', phase: 'wait' }), true, '老库 / 最小形状');
  assert.equal(isRoutineAlarm({ kind: '"app.routine"', phase: 'run' }), false, 'run / check 相位是在干活');
  assert.equal(isRoutineAlarm({ kind: '"app.routine"', phase: 'check' }), false);
  assert.equal(isRoutineAlarm({ kind: '"app.routine"', phase: null }), false, '读不到相位 = 不知道，算在途');
  assert.equal(isRoutineAlarm({ kind: '"app.assignment"', phase: 'wait' }), false);
  assert.equal(isRoutineAlarm({ kind: '{not json', phase: 'wait' }), false);
});

test('在途检查: 拒绝清单里展示的 kind 是解码后的（用户不该看到 `"pi.tool"` 的引号）', async () => {
  const dataDir = await makeDataDir({ tasks: [{ id: 41, status: 'running', kind: 'pi.tool' }] });
  const report = checkInFlightWork({ dataDir });
  assert.equal(report.blocked, true);
  const item = report.items[0]!;
  assert.equal(item.type, 'runtime');
  assert.equal(item.label, '运行时任务');
  assert.equal(item.title, '会话 1 · pi.tool');
});

// ---------------------------------------------------------------- app.followup：睡着的跟进提醒不拦升级

function followUpRecord(phase: string, fireAt = 1_794_459_600_000): Record<string, unknown> {
  return {
    id: 1,
    conversationId: 1,
    kind: 'app.followup',
    version: 1,
    input: { followUpId: 'fu_test1' },
    background: true,
    abortRequested: false,
    state: { status: 'sleeping', checkpoint: { phase, fireAt }, until: fireAt },
    startedAt: 1_794_455_331_726,
  };
}

test('isFollowUpAlarm: 仅放行 app.followup + sleeping + wait', () => {
  assert.equal(isFollowUpAlarm({ kind: '"app.followup"', status: 'sleeping', phase: 'wait' }), true);
  assert.equal(isFollowUpAlarm({ kind: 'app.followup', status: 'sleeping', phase: 'wait' }), true);
  assert.equal(isFollowUpAlarm({ kind: '"app.followup"', status: 'running', phase: 'wait' }), false, '正在投递中算在途');
  assert.equal(isFollowUpAlarm({ kind: '"app.followup"', status: 'pending', phase: 'wait' }), false);
  assert.equal(isFollowUpAlarm({ kind: '"app.followup"', status: 'completing', phase: 'wait' }), false);
  assert.equal(isFollowUpAlarm({ kind: '"app.followup"', status: 'sleeping', phase: null }), false, '读不到相位算在途');
  assert.equal(isFollowUpAlarm({ kind: '"app.followup"', status: 'sleeping', phase: 'other' }), false);
  assert.equal(isFollowUpAlarm({ kind: '"app.assignment"', status: 'sleeping', phase: 'wait' }), false);
});

test('在途检查: 睡着的 app.followup 不拦升级，与 app.routine 共存也不拦', async () => {
  const onlyFollowUpDir = await makeDataDir({
    tasks: [
      { id: 51, status: 'sleeping', kind: 'app.followup', record: followUpRecord('wait') },
      { id: 52, status: 'sleeping', kind: 'app.followup', record: followUpRecord('wait') },
    ],
  });
  const onlyReport = checkInFlightWork({ dataDir: onlyFollowUpDir });
  assert.equal(onlyReport.blocked, false, '只有睡着的 app.followup 不该拦升级');
  assert.equal(onlyReport.total, 0);
  assert.equal(onlyReport.items.length, 0);
  assert.equal(onlyReport.message, '没有在途工作（harness 任务只有睡着的跟进提醒）');

  const mixedDir = await makeDataDir({
    tasks: [
      { id: 61, status: 'sleeping', kind: 'app.routine', record: alarmRecord('wait') },
      { id: 62, status: 'sleeping', kind: 'app.followup', record: followUpRecord('wait') },
    ],
  });
  const mixedReport = checkInFlightWork({ dataDir: mixedDir });
  assert.equal(mixedReport.blocked, false, '睡着的定时闹钟与跟进提醒共存时不该拦升级');
  assert.equal(mixedReport.total, 0);
  assert.equal(mixedReport.message, '没有在途工作（harness 任务只有睡着的定时闹钟与跟进提醒）');
});

test('在途检查: running 态或无相位的 app.followup 照旧算在途，并从 follow_ups 账本命可读标题', async () => {
  const dataDir = await makeDataDir({
    bots: [{ id: 'b-fu', name: '小跟' }],
    tasks: [
      { id: 71, status: 'running', kind: 'app.followup', record: followUpRecord('wait') },
      { id: 72, status: 'sleeping', kind: 'app.followup' },
    ],
  });
  const db = new BotDb(path.join(dataDir, 'bot.db'));
  try {
    db.insertFollowUp({
      id: 'fu_active',
      botId: 'b-fu',
      conversationId: '1',
      reason: '检查发布流水线状态',
      fireAt: Date.now() + 60_000,
      createdAt: 1_700_000_000_000,
    });
    db.setFollowUpRuntimeTaskId('fu_active', '71');
  } finally {
    db.close();
  }

  const report = checkInFlightWork({ dataDir });
  assert.equal(report.blocked, true);
  assert.equal(report.total, 2);
  const runningItem = report.items.find((item) => item.runtimeTaskId === '71');
  assert.ok(runningItem);
  assert.equal(runningItem.id, 'fu_active');
  assert.equal(runningItem.label, '跟进提醒');
  assert.equal(runningItem.botName, '小跟');
  assert.equal(runningItem.title, '检查发布流水线状态');
  assert.equal(runningItem.status, 'running');
});
