import assert from 'node:assert/strict';
import test from 'node:test';

import { importWeb } from './helpers/web.js';

/**
 * 升级弹窗的「卡住了没有」判定（`web/src/features/settings/about/upgradePoll.ts`）。
 *
 * 以前是一个 120 秒的硬上限：升级本身（npm ci + 类型检查 + 前端编译 + 重启 + 300 秒探活）常常超过它，
 * 于是后台还在正常干活，弹窗已经报「更新超时」。现在按「有没有进展」判：报告不动 10 分钟、连续离线
 * 15 分钟、总计 40 分钟。长命令期间后端落心跳（`heartbeatAt`），「还在装依赖」不算没有进展。
 * 时钟全部注入，不依赖真实时间。
 */

const {
  UPGRADE_POLL_MAX_MS,
  UPGRADE_POLL_OFFLINE_KEY,
  UPGRADE_POLL_OFFLINE_TIMEOUT_MS,
  UPGRADE_POLL_STALL_TIMEOUT_MS,
  evaluateUpgradePoll,
  evaluateUpgradePollTimeout,
  upgradeProgressKey,
} = await importWeb<{
  UPGRADE_POLL_MAX_MS: number;
  UPGRADE_POLL_OFFLINE_KEY: string;
  UPGRADE_POLL_OFFLINE_TIMEOUT_MS: number;
  UPGRADE_POLL_STALL_TIMEOUT_MS: number;
  evaluateUpgradePoll: (
    deps: {
      preIdentity: { pid: number | null; commit: string | null; uptime: number | null; startedAt: number | null };
      upgradeStartedAt: number;
      fetchUpgradeStatus: () => Promise<{ report: any }>;
      probeHealth: () => Promise<boolean>;
      fetchVersion: () => Promise<any>;
    },
    state: { sawRestart: boolean },
  ) => Promise<any>;
  evaluateUpgradePollTimeout: (clock: {
    now: number;
    pollBeginAt: number;
    lastProgressAt: number;
    offlineSince: number | null;
  }) => { giveUp: boolean; reason?: string; message?: string };
  upgradeProgressKey: (report: any) => string;
}>('features/settings/about/upgradePoll');

const T0 = 1_700_000_000_000;
const PRE = { pid: 1001, commit: 'aaaa111', uptime: 500, startedAt: 1_700_000_000_000 };

test('进度一直在走就不放弃——哪怕总时长早就超过旧的 120 秒', () => {
  const verdict = evaluateUpgradePollTimeout({
    now: T0 + 10 * 60_000,
    pollBeginAt: T0,
    lastProgressAt: T0 + 10 * 60_000 - 30_000,
    offlineSince: null,
  });
  assert.equal(verdict.giveUp, false);
});

test('报告读得到但一直不动: 10 分钟后判卡住', () => {
  const before = evaluateUpgradePollTimeout({
    now: T0 + UPGRADE_POLL_STALL_TIMEOUT_MS - 1000,
    pollBeginAt: T0,
    lastProgressAt: T0,
    offlineSince: null,
  });
  assert.equal(before.giveUp, false);

  const after = evaluateUpgradePollTimeout({
    now: T0 + UPGRADE_POLL_STALL_TIMEOUT_MS,
    pollBeginAt: T0,
    lastProgressAt: T0,
    offlineSince: null,
  });
  assert.equal(after.giveUp, true);
  assert.equal(after.reason, 'stalled');
  assert.match(after.message ?? '', /没有任何变化/);
});

test('重启窗口里读不到报告: 15 分钟内不放弃，超过才判离线', () => {
  const within = evaluateUpgradePollTimeout({
    now: T0 + UPGRADE_POLL_OFFLINE_TIMEOUT_MS - 1000,
    pollBeginAt: T0,
    lastProgressAt: T0,
    offlineSince: T0,
  });
  assert.equal(within.giveUp, false);

  const beyond = evaluateUpgradePollTimeout({
    now: T0 + UPGRADE_POLL_OFFLINE_TIMEOUT_MS,
    pollBeginAt: T0,
    lastProgressAt: T0,
    offlineSince: T0,
  });
  assert.equal(beyond.giveUp, true);
  assert.equal(beyond.reason, 'offline');
  assert.match(beyond.message ?? '', /无法连接/);
});

test('绝对上限 40 分钟', () => {
  const verdict = evaluateUpgradePollTimeout({
    now: T0 + UPGRADE_POLL_MAX_MS,
    pollBeginAt: T0,
    lastProgressAt: T0 + UPGRADE_POLL_MAX_MS,
    offlineSince: null,
  });
  assert.equal(verdict.giveUp, true);
  assert.equal(verdict.reason, 'max');
});

test('进度指纹: 步骤推进会变，读不到报告是离线键', () => {
  const base = { ok: false, message: '', finished: false, startedAt: T0, steps: [] as unknown[] };
  const atBuild = upgradeProgressKey({ ...base, current: 'build' });
  const atRestart = upgradeProgressKey({ ...base, current: 'restart' });
  const moreSteps = upgradeProgressKey({ ...base, current: 'build', steps: [{}, {}] });
  const finished = upgradeProgressKey({ ...base, current: 'build', finished: true });
  // 心跳：`npm ci` 期间 current / steps 都不动，只有 heartbeatAt 在走——指纹必须跟着变，否则正常的慢安装会被判卡死。
  const beatEarly = upgradeProgressKey({ ...base, current: 'deps', heartbeatAt: T0 });
  const beatLate = upgradeProgressKey({ ...base, current: 'deps', heartbeatAt: T0 + 60_000 });

  assert.notEqual(atBuild, atRestart);
  assert.notEqual(atBuild, moreSteps);
  assert.notEqual(atBuild, finished);
  assert.notEqual(beatEarly, beatLate);
  assert.equal(upgradeProgressKey(null), UPGRADE_POLL_OFFLINE_KEY);
});

test('轮询结果带进度指纹: 读得到报告用它，读不到就是离线键', async () => {
  const report = { ok: false, message: '', finished: false, startedAt: T0 + 100, current: 'deps', steps: [] };
  const online = await evaluateUpgradePoll(
    {
      preIdentity: PRE,
      upgradeStartedAt: T0,
      fetchUpgradeStatus: async () => ({ report }),
      probeHealth: async () => true,
      fetchVersion: async () => null,
    },
    { sawRestart: false },
  );
  assert.equal(online.status, 'pending');
  assert.equal(online.progressKey, upgradeProgressKey(report));

  const offline = await evaluateUpgradePoll(
    {
      preIdentity: PRE,
      upgradeStartedAt: T0,
      fetchUpgradeStatus: async () => {
        throw new Error('ECONNREFUSED');
      },
      probeHealth: async () => false,
      fetchVersion: async () => null,
    },
    { sawRestart: false },
  );
  assert.equal(offline.status, 'pending');
  assert.equal(offline.progressKey, UPGRADE_POLL_OFFLINE_KEY);
});
