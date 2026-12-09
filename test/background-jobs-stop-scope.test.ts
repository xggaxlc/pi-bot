/**
 * Regression test for #783: 「全部停止」 must align background-job scope with conversation ownership.
 *
 * Jobs are simulated in memory; `stopBackgroundJobsForConversation` only flips a status field. No process is
 * started and nothing is signalled.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BotDb } from '../src/db.js';
import { StopAll } from '../src/runtime/stop-all.js';
import type { StopAllBackgroundJob } from '../src/runtime/work.js';
import { createEmptyLedger } from './helpers/workitems-ledger.js';

const MAIN_BOT = 'bot-main';
const OTHER_BOT = 'bot-other';

const DM = '900001';
const ROUTINE_SESSION = '900002';
const OWN_WORK_SESSION = '900003';
const INBOUND_WORK_SESSION = '900004';
const SUBAGENT_SESSION = '900005';

interface SimulatedJob {
  id: string;
  conversationId: string;
  status: 'running' | 'cancelled';
}

function project(job: SimulatedJob): StopAllBackgroundJob {
  return {
    id: job.id,
    label: job.id,
    command: 'sleep 60',
    envId: 'local',
    status: job.status,
  };
}

test('#783 全部停止只停主对话与自有工作会话的后台作业，定时运行与入站工单保留', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-bg-stop-scope-'));
  const db = new BotDb(path.join(dir, 'bot.db'));
  createEmptyLedger(db.db);
  try {
    const now = Date.now();
    const task = (input: {
      id: string;
      fromBotId: string;
      fromConversationId: string;
      toBotId: string;
      conversationId: string;
      taskConversationId: string;
      status: 'running' | 'completed';
    }) =>
      db.upsertTask({
        id: input.id,
        title: input.id,
        spec: 'fixture',
        priority: 'normal',
        status: input.status,
        fromBotId: input.fromBotId,
        fromConversationId: input.fromConversationId,
        toBotId: input.toBotId,
        conversationId: input.conversationId,
        taskConversationId: input.taskConversationId,
        runtimeTaskId: null,
        depth: 1,
        progress: '',
        result: '',
        error: '',
        createdAt: now,
        updatedAt: now,
        completedAt: input.status === 'completed' ? now : null,
      });

    // Own work-order session that already finished but left a daemon behind.
    task({
      id: 'task-own-finished',
      fromBotId: MAIN_BOT,
      fromConversationId: DM,
      toBotId: MAIN_BOT,
      conversationId: DM,
      taskConversationId: OWN_WORK_SESSION,
      status: 'completed',
    });
    // Work another bot sent here: 「全部停止」 keeps it, so its session's job must keep running.
    task({
      id: 'task-inbound',
      fromBotId: OTHER_BOT,
      fromConversationId: 'other-dm',
      toBotId: MAIN_BOT,
      conversationId: DM,
      taskConversationId: INBOUND_WORK_SESSION,
      status: 'running',
    });
    // Finished private subagent: its leftover daemon belongs to this bot and is stopped.
    db.upsertSubagent({
      id: 'sa-finished',
      botId: MAIN_BOT,
      parentConversationId: DM,
      subagentConversationId: SUBAGENT_SESSION,
      runtimeTaskId: null,
      continueOf: null,
      round: 1,
      title: 'finished subagent',
      spec: 'fixture',
      status: 'completed',
      progress: '',
      result: 'ok',
      error: '',
      createdAt: now,
      updatedAt: now,
      completedAt: now,
    });

    const jobs: SimulatedJob[] = [
      { id: 'bg_dm', conversationId: DM, status: 'running' },
      { id: 'bg_routine', conversationId: ROUTINE_SESSION, status: 'running' },
      { id: 'bg_own_work', conversationId: OWN_WORK_SESSION, status: 'running' },
      { id: 'bg_inbound_work', conversationId: INBOUND_WORK_SESSION, status: 'running' },
      { id: 'bg_subagent', conversationId: SUBAGENT_SESSION, status: 'running' },
    ];
    const byId = new Map(jobs.map((job) => [job.id, job]));

    const stopAll = new StopAll({
      db,
      work: {
        listInitiated: () => ({
          origins: [],
          tasks: [],
          roots: [],
          subagents: [],
          kept: { routines: [], inbound: [] },
          truncated: false,
        }),
        stopInitiated: async () => ({ failed: [] }),
      } as never,
      conversations: {
        abortWithQueueRecovery: async () => ({ interrupted: [], withdrawn: [] }),
        requeueWithdrawn: async () => {},
        noteInterruptedHandoffs: async () => {},
        runWithRecovery: async (_conversationId: string, fn: () => Promise<unknown>) => await fn(),
        writeSystemNote: async () => {},
        queuedUserMessageCount: async () => 0,
      } as never,
      harness: () => ({ conversation: async () => ({}) }) as never,
      liveState: async () => ({ running: false }) as never,
      releaseApprovals: () => {},
      listRunningBackgroundJobsForConversation: (conversationId) =>
        jobs.filter((job) => job.conversationId === conversationId && job.status === 'running').map(project),
      stopBackgroundJobsForConversation: async (conversationId) => {
        const stopped: StopAllBackgroundJob[] = [];
        for (const job of jobs) {
          if (job.conversationId !== conversationId || job.status !== 'running') continue;
          job.status = 'cancelled';
          stopped.push(project(job));
        }
        return stopped;
      },
    });

    const preview = await stopAll.previewStopAll(MAIN_BOT, DM);
    assert.deepEqual(
      preview.willStop.backgroundJobs?.map((job) => job.id).sort(),
      ['bg_dm', 'bg_own_work', 'bg_subagent'],
    );

    const result = await stopAll.stopAllWork(MAIN_BOT, { conversationId: DM, reason: 'fixture stop' });
    assert.deepEqual(
      result.stopped.backgroundJobs?.map((job) => job.id).sort(),
      ['bg_dm', 'bg_own_work', 'bg_subagent'],
    );

    assert.equal(byId.get('bg_dm')?.status, 'cancelled');
    assert.equal(byId.get('bg_own_work')?.status, 'cancelled');
    assert.equal(byId.get('bg_subagent')?.status, 'cancelled');
    assert.equal(byId.get('bg_routine')?.status, 'running', 'scheduled-run session jobs must be kept');
    assert.equal(byId.get('bg_inbound_work')?.status, 'running', 'inbound work-order jobs must be kept');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
