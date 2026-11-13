import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import * as contracts from '../src/contracts/index.js';
import type * as WebTypes from '../web/src/types/index.js';
import {
  executionConversationId,
  SCHEDULED_DELIVERIES,
  scheduledDeliveryOf,
  THINKING_LEVELS,
  WORK_PROGRESS_KINDS,
} from '../src/domain/types.js';
import { MAX_EVERY_MS, MIN_EVERY_MS } from '../src/domain/cron.js';
import { importWeb, repoRoot } from './helpers/web.js';

const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-contracts-'));
process.env.PI_BOT_DATA = tempDataDir;
process.env.PI_BOT_NO_SERVE = '1';

const {
  CAPACITY_REPLACE_ONLY_RATIO,
  ENTRY_META_SOURCE,
  MEMORY_LIMITS,
  PIN_REQUEST,
} = await import('../src/memory/store.js');

test.after(() => {
  fs.rmSync(tempDataDir, { recursive: true, force: true });
});

const contractsDir = path.join(repoRoot, 'src', 'contracts');

test('src/contracts/* 保持纯 TypeScript：不引入 node:*、hono 或 @earendil-works/*', () => {
  const files = fs.readdirSync(contractsDir).filter((f) => f.endsWith('.ts'));
  assert.ok(files.length >= 11, `expected at least 11 contract files, got ${files.length}`);

  const forbidden = /(?:from|import)\s+['"](?:node:|hono(?:\/|$)|@earendil-works\/)/;
  for (const file of files) {
    const content = fs.readFileSync(path.join(contractsDir, file), 'utf8');
    assert.equal(forbidden.test(content), false, `src/contracts/${file} must not import runtime/server packages`);
  }
});

test('contracts 与后端 barrel、前端 memoryMeta 共用同一份运行时常量引用', async () => {
  assert.strictEqual(ENTRY_META_SOURCE, contracts.ENTRY_META_SOURCE);
  assert.strictEqual(MEMORY_LIMITS, contracts.MEMORY_LIMITS);
  assert.strictEqual(PIN_REQUEST, contracts.PIN_REQUEST);
  assert.strictEqual(CAPACITY_REPLACE_ONLY_RATIO, contracts.CAPACITY_REPLACE_ONLY_RATIO);

  assert.strictEqual(THINKING_LEVELS, contracts.THINKING_LEVELS);
  assert.strictEqual(WORK_PROGRESS_KINDS, contracts.WORK_PROGRESS_KINDS);
  assert.strictEqual(SCHEDULED_DELIVERIES, contracts.SCHEDULED_DELIVERIES);
  assert.strictEqual(executionConversationId, contracts.executionConversationId);
  assert.strictEqual(scheduledDeliveryOf, contracts.scheduledDeliveryOf);
  assert.strictEqual(MIN_EVERY_MS, contracts.MIN_EVERY_MS);
  assert.strictEqual(MAX_EVERY_MS, contracts.MAX_EVERY_MS);

  const { MEMORY_META_SOURCE } = await importWeb<{ MEMORY_META_SOURCE: string }>('lib/memoryMeta');
  assert.strictEqual(MEMORY_META_SOURCE, contracts.ENTRY_META_SOURCE);
});

test('漂移字段与前后端兼容形状在编译期和运行期均保持一致', () => {
  const watchKind: WebTypes.ScheduleKind = 'watch';
  const deliver: WebTypes.ScheduleDeliver = 'if_needed';
  assert.equal(watchKind, 'watch');
  assert.equal(scheduledDeliveryOf(deliver), 'if_needed');

  const bot: WebTypes.BotConfig = {
    id: 'b1',
    name: 'Bot 1',
    title: 'Assistant',
    avatar: { color: '#000' },
    createdAt: 1,
    updatedAt: 2,
    hidden: true,
    defaultEnv: 'dev-box',
  };
  assert.equal(bot.hidden, true);
  assert.equal(bot.defaultEnv, 'dev-box');

  const subagent: WebTypes.SubagentRun = {
    id: 'sa-1',
    botId: 'b1',
    parentConversationId: 'conv-1',
    subagentConversationId: null,
    runtimeTaskId: null,
    continueOf: null,
    round: 1,
    title: 'sub',
    spec: 'do work',
    status: 'queued',
    progress: '',
    result: '',
    error: '',
    createdAt: 1,
    updatedAt: 1,
    completedAt: null,
  };
  assert.equal(subagent.round, 1);

  const schedule: WebTypes.ScheduledTask = {
    id: 'sched-1',
    botId: 'b1',
    title: 'watch',
    prompt: 'check',
    kind: watchKind,
    cronExpr: '',
    everyMs: 60_000,
    atMs: null,
    timezone: 'UTC',
    scheduleSummary: 'every 1m',
    enabled: true,
    deleteAfterRun: false,
    runningRunId: null,
    runtimeTaskId: null,
    routineTaskId: null,
    checkRunId: null,
    nextRunAt: null,
    lastRunAt: null,
    lastStatus: null,
    lastResult: '',
    lastError: '',
    runCount: 0,
    consecutiveFailures: 0,
    createdBy: 'user',
    createdAt: 1,
    updatedAt: 1,
    deliver,
    context: 'fresh',
  };
  assert.equal(schedule.kind, 'watch');

  const partialLive: WebTypes.LiveStateView = {
    conversationId: 'conv-1',
    running: false,
    partial: '',
    tools: [],
  };
  const partialQueue: WebTypes.QueuedSubmission = {
    id: 'q-1',
    text: 'hi',
    mode: 'steer',
  };
  assert.equal(partialLive.compactions, undefined);
  assert.equal(partialQueue.origin, undefined);

  const convId = executionConversationId({
    conversationId: 'dm-1',
    taskConversationId: 'task-1',
  });
  assert.equal(convId, 'task-1');
});
