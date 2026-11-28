/**
 * Project task / subagent rows for list endpoints and SSE events:
 * omit large `spec` and `result` bodies on list/event payloads and attach `specChars` / `resultChars`
 * when non-empty. Single-item detail endpoints (`GET /api/tasks/:id`, `GET /api/subagents/:id`)
 * keep the full `spec` and `result`.
 */
import type { BoardTask, SubagentRun } from '../contracts/work.js';

function slimWorkFields<T extends { spec: string; result: string; specChars?: number; resultChars?: number }>(
  row: T,
): T {
  const specTrimmed = typeof row.spec === 'string' ? row.spec.trim().length : 0;
  const resultTrimmed = typeof row.result === 'string' ? row.result.trim().length : 0;
  const hasRawSpec = typeof row.spec === 'string' && row.spec.length > 0;
  const hasRawResult = typeof row.result === 'string' && row.result.length > 0;
  if (!hasRawSpec && !hasRawResult) {
    return row;
  }
  const next: T = {
    ...row,
    spec: '',
    result: '',
  };
  if (specTrimmed > 0) {
    next.specChars = specTrimmed;
  } else {
    delete next.specChars;
  }
  if (resultTrimmed > 0) {
    next.resultChars = resultTrimmed;
  } else {
    delete next.resultChars;
  }
  return next;
}

export function projectClientBoardTask(task: BoardTask): BoardTask {
  return slimWorkFields(task);
}

export function projectClientSubagentRun(run: SubagentRun): SubagentRun {
  return slimWorkFields(run);
}

export function projectClientWorkEvent(type: string, data: unknown): unknown {
  if (!data || typeof data !== 'object') return data;
  if (type === 'task') {
    return projectClientBoardTask(data as BoardTask);
  }
  if (type === 'subagent') {
    return projectClientSubagentRun(data as SubagentRun);
  }
  return data;
}
