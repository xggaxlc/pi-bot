import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

import { importWeb } from './helpers/web.js';

// In-process server + throwaway data dir; no listener, no network (same harness as `topics.test.ts`).
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-tool-entry-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { platform } = await import('../src/server.js');
// The chat window calls the real predicate (type-only imports are erased), so this is the shipping condition.
// 前端模块路径走 `helpers/web`（W-c0）：W-f 重排 `web/src` 时只改那一个文件。
const { isDispatchFailure } = await importWeb<{
  isDispatchFailure: (entry: any, task: unknown) => boolean;
}>('lib/dispatchCollapse');

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

const bot = platform.store.createBot({ name: 'Dispatcher' });
const dm = await platform.ensureDmThread(bot.id);
const conversationId = String(dm.id);

/** A tool result exactly as the harness stores it: `model[0]` is the pi-ai `ToolResultMessage`. */
const addToolResult = async (
  details: Record<string, unknown> | undefined,
  isError: boolean,
  toolName = 'assign_task',
): Promise<string> => {
  const record = await platform.harnessInstance.commit(
    async (tx) =>
      tx.appendEntry(dm.id, {
        kind: 'pi.tool-result',
        model: [
          {
            role: 'toolResult',
            toolCallId: 'call-1',
            toolName,
            content: [{ type: 'text', text: '[任务 #tmw5tqfsymgv 已派给 dev] 等待接单' }],
            ...(details === undefined ? {} : { details }),
            isError,
            timestamp: Date.now(),
          },
        ],
      } as never),
    BACKGROUND_CONTEXT,
  );
  return String(record.id);
};

const entryById = async (entryId: string) => {
  const entries = await platform.transcript(conversationId, 500);
  const entry = entries.find((candidate) => candidate.id === entryId);
  assert.ok(entry, `entry ${entryId} is in the transcript`);
  return entry;
};

test('a successful assign_task keeps `failed: false` and its structured task id', async () => {
  const id = await addToolResult({ taskId: 'tmw5tqfsymgv', to: 'dev', title: '修复登录' }, false);
  const entry = await entryById(id);

  assert.equal(entry.role, 'tool');
  assert.equal(entry.toolName, 'assign_task');
  // The verdict comes from the tool result itself, so the UI never has to infer it (D44).
  assert.equal(entry.failed, false, 'a successful hand-off is not a failure');
  assert.equal(entry.isDispatch, true, 'the hand-off flag is decided on the server from the tool name (W-w)');
  assert.equal(entry.taskId, 'tmw5tqfsymgv', 'the dispatched task id comes from details.taskId');
  assert.equal(entry.to, 'dev', 'the target bot is structured, not parsed out of the text');
  assert.equal(entry.title, '修复登录');
});

test('a failed assign_task carries `failed: true` and no task id', async () => {
  // What `assign_task` returns when the dispatch is refused: the message says why, `details.taskId` is null.
  const id = await addToolResult({ taskId: null, to: null, title: null }, true);
  const entry = await entryById(id);

  assert.equal(entry.failed, true, 'isError is the failure signal');
  assert.equal(entry.isDispatch, true, 'a refused dispatch is still a dispatch: the flag is the tool, not the verdict');
  assert.equal(entry.taskId, undefined, 'a refused dispatch has no task row to point at');
});

test('a non-dispatch tool result gets the same verdict and no borrowed task id', async () => {
  // `bash` has no `details.taskId`; before D44 the entry inherited `byTaskId` (the task that *ran* the call),
  // which made the chat window match a board row that had nothing to do with this entry.
  const id = await addToolResult({ exitCode: 1 }, true, 'bash');
  const entry = await entryById(id);

  assert.equal(entry.failed, true);
  assert.equal(entry.isDispatch, false, 'bash is not a hand-off, so the banner predicate stays false');
  assert.equal(entry.taskId, undefined);
});

test('a missing board row is not a failure: only `failed` decides the card', () => {
  // The exact race that painted a red "失败" over a running hand-off: `entries` arrived before `tasks`.
  assert.equal(isDispatchFailure({ failed: false } as never, null), false, 'no row yet must not render as failed');
  assert.equal(isDispatchFailure({ failed: false } as never, { id: 'tmw5tqfsymgv' }), false, 'found row, not failed');
  assert.equal(isDispatchFailure({ failed: true } as never, null), true, 'a real failure has no row either');
  assert.equal(isDispatchFailure({ failed: true } as never, { id: 'x' }), true);
});
