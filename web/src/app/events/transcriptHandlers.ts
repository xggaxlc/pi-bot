import { dispatchNotification, seedSeenEntries } from '../../lib/notifications';
import { applySnapshotEntries, collectEntriesNotifications, ingestTranscriptEntries, mergeLiveState, parseEventData } from '../appEventHelpers';
import { setLiveState } from '../appStore';
import type { BackgroundJobEventPayload, FollowUpEventPayload, LiveStateView, ThreadEntry } from '../../types';
import type { EventScope, SseCtx } from './types';

export function handleSnapshot(e: MessageEvent, ctx: SseCtx, scope: EventScope): void {
        if (ctx.live.disposed || ctx.live.currentEs !== scope.es) return;
        ctx.touchActivity();
        try {
          const data = JSON.parse(e.data);
          if (data && data.conversationId === ctx.conversationId) {
            const incoming: ThreadEntry[] = data.entries || [];
            seedSeenEntries(incoming);
            ctx.sseLiveRef.current = ctx.conversationId;
            applySnapshotEntries(incoming, Boolean(data.truncated), data.live, {
              entriesCursor: data.entriesCursor,
              topicSeq: data.topicSeq,
              ...(data.delta !== undefined ? { delta: Boolean(data.delta) } : {}),
            });
          }
        } catch (err) {
          console.error('Error parsing snapshot:', err);
        }
      }

export function handleEntries(e: MessageEvent, ctx: SseCtx, scope: EventScope): void {
        if (ctx.live.disposed || ctx.live.currentEs !== scope.es) return;
        ctx.touchActivity();
        try {
          const data = JSON.parse(e.data);
          if (data && data.conversationId === ctx.conversationId) {
            const incoming: ThreadEntry[] = data.entries || [];
            if (incoming.length === 0) return;
            ctx.sseLiveRef.current = ctx.conversationId;
            ingestTranscriptEntries(incoming);
            for (const payload of collectEntriesNotifications(incoming, ctx.conversationId)) {
              void dispatchNotification(payload);
            }
          }
        } catch (err) {
          console.error('Error parsing entries event:', err);
        }
      }

export function handleLive(e: MessageEvent, ctx: SseCtx, scope: EventScope): void {
        if (ctx.live.disposed || ctx.live.currentEs !== scope.es) return;
        ctx.touchActivity();
        const data = parseEventData<LiveStateView>(e, 'live');
        if (!data) return;
        ctx.sseLiveRef.current = ctx.conversationId;
        setLiveState((prev) => mergeLiveState(prev, data));
      }

export function handleFollowup(e: MessageEvent, ctx: SseCtx, scope: EventScope): void {
        if (ctx.live.disposed || ctx.live.currentEs !== scope.es) return;
        ctx.touchActivity();
        const data = parseEventData<FollowUpEventPayload>(e, 'followup');
        if (!data || data.conversationId !== ctx.conversationId) return;
        const nextFollowUps = Array.isArray(data.followUps) && data.followUps.length > 0 ? data.followUps : undefined;
        setLiveState((prev) => {
          if (!prev) {
            if (!nextFollowUps) return prev;
            return {
              conversationId: data.conversationId,
              running: false,
              partial: '',
              tools: [],
              followUps: nextFollowUps,
            };
          }
          if (prev.conversationId && prev.conversationId !== data.conversationId) return prev;
          return {
            ...prev,
            followUps: nextFollowUps,
          };
        });
      }

export function handleBgJob(e: MessageEvent, ctx: SseCtx, scope: EventScope): void {
        if (ctx.live.disposed || ctx.live.currentEs !== scope.es) return;
        ctx.touchActivity();
        const data = parseEventData<BackgroundJobEventPayload>(e, 'bg_job');
        if (!data || data.conversationId !== ctx.conversationId) return;
        const nextJobs = Array.isArray(data.jobs) && data.jobs.length > 0 ? data.jobs : undefined;
        setLiveState((prev) => {
          if (!prev) {
            if (!nextJobs) return prev;
            return {
              conversationId: data.conversationId,
              running: false,
              partial: '',
              tools: [],
              backgroundJobs: nextJobs,
            };
          }
          if (prev.conversationId && prev.conversationId !== data.conversationId) return prev;
          return {
            ...prev,
            backgroundJobs: nextJobs,
          };
        });
      }

