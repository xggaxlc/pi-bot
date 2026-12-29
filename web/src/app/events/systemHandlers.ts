import { reduceScheduleEvent } from '../../store/reducers';
import { applySwarmEvent, fetchSwarmsForConversation, refreshActiveSwarmDrawer } from '../../store/swarmStore';
import { markSubagentRealtimeReady } from '../../lib/subagentsFetch';
import { kernelClientPluginLoader } from '../../plugins/clientLoader';
import { applyMemoryEvent, parseEventData } from '../appEventHelpers';
import {
  bumpSseReconnectSeq,
  patchBotStatus,
  setBotStatuses,
  writeSchedules,
} from '../appStore';
import { markSseConnected, markSseReconnecting } from '../sseConnectionStore';
import type { ScheduledTask, SwarmEventPayload } from '../../types';
import type { EventScope, SseCtx } from './types';

export function handleOpen(_e: Event, ctx: SseCtx, scope: EventScope): void {
        if (ctx.live.disposed || ctx.live.currentEs !== scope.es) return;
        ctx.live.retryAttempt = 0;
        ctx.clearRetryTimer();
        ctx.touchActivity();
      }

export function handlePing(_e: Event, ctx: SseCtx, scope: EventScope): void {
        if (ctx.live.disposed || ctx.live.currentEs !== scope.es) return;
        ctx.touchActivity();
      }

export function handleActivity(_e: Event, ctx: SseCtx, scope: EventScope): void {
        if (ctx.live.disposed || ctx.live.currentEs !== scope.es) return;
        ctx.touchActivity();
      }

export function handleRead(_e: Event, ctx: SseCtx, scope: EventScope): void {
        if (ctx.live.disposed || ctx.live.currentEs !== scope.es) return;
        ctx.touchActivity();
      }

export function handleSchedule(e: MessageEvent, ctx: SseCtx, scope: EventScope): void {
        if (ctx.live.disposed || ctx.live.currentEs !== scope.es) return;
        ctx.touchActivity();
        const data = parseEventData<{
          botId?: string;
          schedule?: ScheduledTask;
          deletedId?: string;
        }>(e, 'schedule');
        if (data) writeSchedules((prev) => reduceScheduleEvent(prev, data));
      }

export function handleBotStatus(e: MessageEvent, ctx: SseCtx, scope: EventScope): void {
        if (ctx.live.disposed || ctx.live.currentEs !== scope.es) return;
        ctx.touchActivity();
        const patch = parseEventData<{ botId?: string; status?: string }>(e, 'bot_status');
        if (patch?.botId && typeof patch.status === 'string') {
          patchBotStatus(patch.botId, patch.status);
        }
      }

/**
 * 记忆落盘（模型用 `memory` 工具、整理记忆、UI 保存、撤销都会发一条）：只记账不取数，
 * 打开着「记忆与能力」卡片的那块自己防抖重取一次（`CapabilitiesSection`）。
 * 帧 → 计数器的判断在 `applyMemoryEvent`（`../appEventHelpers`），这里只接一行：那条逻辑必须能被
 * 行为断言（喂真事件体 / 喂坏帧），埋在监听闭包里就只能靠源码 grep 假装测过。
 */
export function handleMemory(e: MessageEvent, ctx: SseCtx, scope: EventScope): void {
        if (ctx.live.disposed || ctx.live.currentEs !== scope.es) return;
        ctx.touchActivity();
        applyMemoryEvent(e.data);
      }

export function handleSwarm(e: MessageEvent, ctx: SseCtx, scope: EventScope): void {
        if (ctx.live.disposed || ctx.live.currentEs !== scope.es) return;
        ctx.touchActivity();
        const data = parseEventData<SwarmEventPayload>(e, 'swarm');
        if (data) applySwarmEvent(data);
      }

const pendingPluginSync = new WeakSet<object>();

export function handleGlobal(e: Event, ctx: SseCtx, scope: EventScope): void {
        if (ctx.live.disposed || ctx.live.currentEs !== scope.es) return;
        ctx.touchActivity();
        const data =
          'data' in e && typeof (e as MessageEvent).data === 'string'
            ? parseEventData<{ what?: string }>(e as MessageEvent, 'global')
            : null;
        if (!data?.what || data.what === 'extensions') {
          pendingPluginSync.add(ctx.live);
        }
        if (ctx.live.bootstrapTimer) clearTimeout(ctx.live.bootstrapTimer);
        ctx.live.bootstrapTimer = setTimeout(() => {
          ctx.live.bootstrapTimer = undefined;
          void ctx.loadBootstrapRef.current();
          if (pendingPluginSync.delete(ctx.live)) {
            void kernelClientPluginLoader.sync();
          }
        }, 250);
      }

export function handleConnected(e: MessageEvent, ctx: SseCtx, scope: EventScope): void {
  const {
    conversationId,
    touchActivity,
    clearRetryTimer,
    catchUpTranscriptRef,
    loadTasksAndApprovals,
    refreshActiveSubagents,
    refreshActiveCollaborations,
    loadBootstrapRef,
  } = ctx;

        if (ctx.live.disposed || ctx.live.currentEs !== scope.es) return;
        touchActivity();
        ctx.live.retryAttempt = 0;
        clearRetryTimer();
        markSseConnected();
        const first = !scope.sawConnected;
        scope.sawConnected = true;
        void catchUpTranscriptRef.current(conversationId);
        if (typeof e.data === 'string' && e.data.trim().startsWith('{')) {
          try {
            const payload = JSON.parse(e.data) as { statuses?: Record<string, string> };
            if (payload?.statuses && typeof payload.statuses === 'object') {
              setBotStatuses(payload.statuses);
            }
          } catch {
            /* ignore non-JSON test payloads */
          }
        }
        // 看板状态（审批 / 工单 / 分身 / 协作）每一条 `connected` 都要对一遍，**首连不例外**（#649）。
        //
        // 首连原先在这里早退（`if (first) return;`），把这件事交给挂载期 `useAppBootstrap` 那一发
        // `/api/tasks` + `/api/approvals`。但服务端 `/api/events` 的初始化窗口会丢 `task` / `approval` /
        // `subagent` 帧（`initializing` 期间只缓冲 followup / bg_job / swarm / memory），而挂载那一发
        // 必然早于窗口结束 —— 「首屏拉到之后、connected 之前」新建的审批、工单、分身两头都没兜住，
        // 卡片要等到下一次重连或用户手动刷新才出现。
        //
        // 分身 / 协作两条走 `fetchDeduplicated`：普通并发请求仍会合并；分身补拉额外带
        // `requirePostInitSnapshot`，窗口内发起的旧请求不再复用（#649）。
        // 这条 `connected` 表示服务端初始化窗口已经结束：把此前发出的列表请求全部标记为
        // 「快照可能早于实时流就绪」。紧跟着的分身补拉会带 `requirePostInitSnapshot`，
        // 因此不会复用窗口内的旧请求（#649）。
        markSubagentRealtimeReady();
        void loadTasksAndApprovals();
        void refreshActiveSubagents();
        void refreshActiveCollaborations();
        if (conversationId) void fetchSwarmsForConversation(conversationId);
        refreshActiveSwarmDrawer();
        // `bootstrap` 不是看板状态，初始化窗口也不影响它（窗口丢的是 `task` / `approval` / `subagent`）：
        // 只有重连才需要重拉一遍。首连不算重连，别凭空多打一轮 `/api/bootstrap`。
        // 浏览器对同一条 EventSource URL 的自动重连：只补增量，不再整窗 refreshTranscript（D264）。
        if (!first || scope.isReconnect) {
          bumpSseReconnectSeq();
          void loadBootstrapRef.current();
        }
      }

export function handleError(_e: Event, ctx: SseCtx, scope: EventScope): void {
        if (ctx.live.disposed || ctx.live.currentEs !== scope.es) return;
        // 立刻关掉这条 EventSource：浏览器原生重连会复用首次 URL（可能不带、或带着过期的 sinceSeq）。
        // 改由应用侧 scheduleClosedRetry → connect(true) 用当前水位重建（D264）。
        ctx.clearHeartbeatTimer();
        scope.es.close();
        if (ctx.live.currentEs === scope.es) ctx.live.currentEs = null;
        if (ctx.eventSourceRef.current === scope.es) ctx.eventSourceRef.current = null;
        markSseReconnecting();
        ctx.scheduleClosedRetry();
      }

