import { patchApprovalStatus, upsertApproval, upsertTask } from '../../lib/boardUpsert';
import { dispatchNotification } from '../../lib/notifications';
import { buildApprovalEventNotification, parseEventData } from '../appEventHelpers';
import { writeApprovalIncrement, writeTaskIncrement } from '../boardSnapshot';
import { upsertCollaborationTask, upsertSubagent } from '../../store/state';
import type { ApprovalRequest, BoardTask, SubagentRun } from '../../types';
import type { EventScope, SseCtx } from './types';

export function handleTask(e: MessageEvent, ctx: SseCtx, scope: EventScope): void {
        if (ctx.live.disposed || ctx.live.currentEs !== scope.es) return;
        ctx.touchActivity();
        const next = parseEventData<BoardTask>(e, 'task');
        if (next?.id) {
          // 走记账入口（`boardSnapshot.ts`）：看板快照在途期间被 SSE 改过的行，快照落地时要重放回来（#657）。
          writeTaskIncrement(next.id, (prev) => upsertTask(prev, next));
          upsertCollaborationTask(next);
        }
      }

export function handleSubagent(e: MessageEvent, ctx: SseCtx, scope: EventScope): void {
        if (ctx.live.disposed || ctx.live.currentEs !== scope.es) return;
        ctx.touchActivity();
        const next = parseEventData<SubagentRun>(e, 'subagent');
        if (next?.id && next.botId) upsertSubagent(next);
      }

export function handleApproval(e: MessageEvent, ctx: SseCtx, scope: EventScope): void {
        if (ctx.live.disposed || ctx.live.currentEs !== scope.es) return;
        ctx.touchActivity();
        const next = parseEventData<ApprovalRequest>(e, 'approval');
        if (next?.id) {
          writeApprovalIncrement(next.id, (prev) => upsertApproval(prev, next));
          const payload = buildApprovalEventNotification(next);
          if (payload) void dispatchNotification(payload);
        }
      }

export function handleApprovalResolved(e: MessageEvent, ctx: SseCtx, scope: EventScope): void {
        if (ctx.live.disposed || ctx.live.currentEs !== scope.es) return;
        ctx.touchActivity();
        const patch = parseEventData<{ id: string; status: ApprovalRequest['status'] }>(e, 'approval_resolved');
        if (patch?.id) writeApprovalIncrement(patch.id, (prev) => patchApprovalStatus(prev, patch));
      }

