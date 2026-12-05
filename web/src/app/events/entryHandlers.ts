import { parseEventData } from '../appEventHelpers';
import { patchExtCardInEntries, patchExtState, setEntries } from '../appStore';
import type {
  ExtensionCardEventPayload,
  ExtensionStateEventPayload,
  SecretRequestStatus,
  WorkDecisionAnswer,
  WorkDecisionClosedReason,
} from '../../types';
import type { EventScope, SseCtx } from './types';

export function handleSecretResolved(e: MessageEvent, ctx: SseCtx, scope: EventScope): void {
        if (ctx.live.disposed || ctx.live.currentEs !== scope.es) return;
        ctx.touchActivity();
        const patch = parseEventData<{ id: string; conversationId: string; status: SecretRequestStatus; resolvedAt?: number }>(
          e,
          'secret_request_resolved',
        );
        if (!patch?.id || patch.conversationId !== ctx.conversationId) return;
        setEntries((prev) =>
          prev.map((entry) =>
            entry.role === 'secret-request' && entry.secretRequest?.id === patch.id
              ? {
                  ...entry,
                  secretRequest: {
                    ...entry.secretRequest,
                    status: patch.status,
                    resolvedAt: patch.resolvedAt ?? entry.secretRequest.resolvedAt,
                  },
                }
              : entry,
          ),
        );
      }

export function handleDecisionResolved(e: MessageEvent, ctx: SseCtx, scope: EventScope): void {
        if (ctx.live.disposed || ctx.live.currentEs !== scope.es) return;
        ctx.touchActivity();
        const patch = parseEventData<{
          conversationId: string;
          workId: string;
          progressId: string;
          answer?: WorkDecisionAnswer;
          closedReason?: WorkDecisionClosedReason;
        }>(e, 'decision_resolved');
        // 两种事件共用一个名字（D239）：点选回答带 `answer`，用户直接发文字消息只带 `closedReason`。
        if (!patch?.progressId || patch.conversationId !== ctx.conversationId) return;
        if (!patch.answer && !patch.closedReason) return;
        setEntries((prev) =>
          prev.map((entry) =>
            entry.id === patch.progressId && entry.role === 'work-progress' && entry.progressKind === 'decision'
              ? {
                  ...entry,
                  ...(patch.answer ? { answeredWith: patch.answer } : {}),
                  ...(patch.closedReason ? { closedReason: patch.closedReason } : {}),
                }
              : entry,
          ),
        );
      }

export function handleExtCard(e: MessageEvent, ctx: SseCtx, scope: EventScope): void {
        if (ctx.live.disposed || ctx.live.currentEs !== scope.es) return;
        ctx.touchActivity();
        const payload = parseEventData<ExtensionCardEventPayload>(e, 'ext_card');
        if (!payload?.card?.cardId || payload.card.conversationId !== ctx.conversationId) return;
        patchExtCardInEntries(payload.card);
      }

export function handleExtState(e: MessageEvent, ctx: SseCtx, scope: EventScope): void {
        if (ctx.live.disposed || ctx.live.currentEs !== scope.es) return;
        ctx.touchActivity();
        const payload = parseEventData<ExtensionStateEventPayload>(e, 'ext_state');
        if (!payload?.extId || !payload.scopeType || !payload.scopeId || !payload.key) return;
        patchExtState(
          payload.extId,
          payload.scopeType,
          payload.scopeId,
          payload.key,
          payload.value,
          payload.updatedAt,
        );
      }

