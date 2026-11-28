import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  isAssignmentSession,
  isRoutineWorkerSession,
  isSubagentSession,
  isTaskOrSubagentSession,
  sessionTaskId,
} from '../src/runtime/session-kind.js';

/**
 * D260 审稿：会话种类只有一个判据。这里钉两件事——
 * 1. 真值表（主对话 / 定时运行 / 定时检查 / 分身 / 工单）；
 * 2. `src/` 里不再出现第二套 `sched:` / `sa` 前缀判定（改前缀时不会有一处漂）。
 */

interface Row {
  readonly label: string;
  readonly thread: { taskId?: string } | null;
  readonly taskId: string;
  readonly routine: boolean;
  readonly subagent: boolean;
  readonly assignment: boolean;
  readonly taskOrSubagent: boolean;
}

const rows: readonly Row[] = [
  { label: '主对话（null 线程）', thread: null, taskId: '', routine: false, subagent: false, assignment: false, taskOrSubagent: false },
  { label: '主对话（无 taskId）', thread: {}, taskId: '', routine: false, subagent: false, assignment: false, taskOrSubagent: false },
  { label: '主对话（空 taskId）', thread: { taskId: '' }, taskId: '', routine: false, subagent: false, assignment: false, taskOrSubagent: false },
  { label: '定时运行', thread: { taskId: 'sched:abc' }, taskId: 'sched:abc', routine: true, subagent: false, assignment: false, taskOrSubagent: false },
  { label: '定时检查', thread: { taskId: 'sched:check:abc' }, taskId: 'sched:check:abc', routine: true, subagent: false, assignment: false, taskOrSubagent: false },
  { label: '分身', thread: { taskId: 'sa1bsp1' }, taskId: 'sa1bsp1', routine: false, subagent: true, assignment: false, taskOrSubagent: true },
  { label: '工单', thread: { taskId: 'wo-123' }, taskId: 'wo-123', routine: false, subagent: false, assignment: true, taskOrSubagent: true },
];

test('会话种类判定的真值表', () => {
  for (const row of rows) {
    assert.equal(sessionTaskId(row.thread), row.taskId, `${row.label}: taskId`);
    assert.equal(isRoutineWorkerSession(row.thread), row.routine, `${row.label}: 定时执行会话`);
    assert.equal(isSubagentSession(row.thread), row.subagent, `${row.label}: 分身会话`);
    assert.equal(isAssignmentSession(row.thread), row.assignment, `${row.label}: 工单会话`);
    assert.equal(isTaskOrSubagentSession(row.thread), row.taskOrSubagent, `${row.label}: 工单或分身会话`);
  }
});

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

test('src/ 里没有第二套 sched: / sa 前缀判定', () => {
  const src = path.join(process.cwd(), 'src');
  const definition = path.join(src, 'runtime', 'session-kind.ts');
  const pattern = /startsWith\(\s*['"](?:sched:|sa)['"]\s*\)/;
  const offenders: string[] = [];
  for (const file of sourceFiles(src)) {
    if (file === definition) continue;
    fs.readFileSync(file, 'utf-8')
      .split('\n')
      .forEach((line, index) => {
        if (pattern.test(line)) offenders.push(`${path.relative(src, file)}:${index + 1}: ${line.trim()}`);
      });
  }
  assert.deepEqual(offenders, [], '会话种类只认 session-kind.ts 这一处判定，改了前缀别处会漂');
});
