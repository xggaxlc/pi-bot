// SSE 事件流（`GET /api/events`）：原 src/server.ts 的 `// ---- SSE` 段整段搬来，行为不变。
// 约定：这里只做路由注册，不含业务逻辑；路径、方法、query 名、请求/响应形状与搬家前逐字一致。
// 顺序敏感：必须挂在 `app.use('/api/*', compress())` 之后（SSE 不能被压缩、不能被缓冲，见 test/web-precompressed.test.ts）。
import type { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import type { Cursor, Harness } from '@earendil-works/pi-durable';
import type { ConversationService } from '../runtime/conversation-service.js';
import type { EventBus } from '../runtime/events.js';
import type { LiveStateView, ThreadEntry, ThreadListener } from '../runtime/live-view.js';
import { TRANSCRIPT_WINDOW_DEFAULT } from '../runtime/thread-query.js';
import { projectClientThreadEntries } from '../runtime/client-entry.js';
import { projectClientWorkEvent } from '../runtime/client-work.js';
import { resolveDmWindowMeta } from '../runtime/dm-window-meta.js';
import { readSafeSinceSeqDelta, SINCE_SEQ_DELTA_MAX_PAGES } from '../runtime/since-seq-safety.js';

export interface EventsRouteDeps {
  readonly events: Pick<EventBus, 'subscribe'>;
  readonly harnessInstance: Harness;
  botStatuses(): Record<string, 'idle' | 'busy' | 'waiting'>;
  cursorBefore(conversationId: string, entryId: string): Promise<Cursor | null>;
  historyPage: ConversationService['historyPage'];
  liveState(conversationId: string): Promise<LiveStateView>;
  subscribe(conversationId: string, listener?: ThreadListener): () => void;
  topicStartSeq(conversationId: string): Promise<number | null>;
  transcriptWindow: ConversationService['transcriptWindow'];
}

export function registerEvents(app: Hono, platform: EventsRouteDeps): void {
  app.get('/api/events', async (c) => {
    const conversationId = c.req.query('conversationId');
    const botId = c.req.query('botId');
    const rawSinceSeq = c.req.query('sinceSeq');
    const parsedSinceSeq = rawSinceSeq !== undefined ? Number(rawSinceSeq) : NaN;
    const sinceSeq = Number.isSafeInteger(parsedSinceSeq) && parsedSinceSeq > 0 ? parsedSinceSeq : 0;

    return streamSSE(c, async (stream) => {
      // 客户端断了这条流要**真的结束**：`writeSSE` 在 socket 已经销毁时不保证抛（@hono/node-server 那一层会一直悬着），
      // 只退订而让循环继续转，就变成「每关一个标签页留一个永不 settle 的 handler」。开着 SSE 的测试进程也因此退不出去。
      let closed = false;
      let stopWait: (() => void) | undefined;
      let unsubscribeThread: (() => void) | undefined;
      let unsubscribeEvents: (() => void) | undefined;

      let initializing = true;
      const pendingEntries: ThreadEntry[] = [];
      let pendingLive: LiveStateView | undefined;
      const pendingEvents: Array<{ type: string; data: unknown }> = [];

      const cleanup = () => {
        if (closed) return;
        closed = true;
        initializing = false;
        pendingEntries.length = 0;
        pendingEvents.length = 0;
        pendingLive = undefined;
        stopWait?.();
        unsubscribeThread?.();
        unsubscribeThread = undefined;
        unsubscribeEvents?.();
        unsubscribeEvents = undefined;
      };
      stream.onAbort(cleanup);

      const send = async (type: string, data: unknown) => {
        if (closed) return;
        try {
          await stream.writeSSE({ event: type, data: JSON.stringify(data) });
        } catch {
          /* client gone */
        }
      };

      try {
        // W-q: Subscribe BEFORE awaiting initial transcript/live reads and buffer events during init so nothing
        // committed during the async read window is lost between snapshot/delta and live streaming.
        if (conversationId) {
          unsubscribeThread = platform.subscribe(conversationId, {
            onEntries: (entries: ThreadEntry[]) => {
              if (closed) return;
              if (initializing) {
                pendingEntries.push(...entries);
                return;
              }
              void send('entries', { conversationId, entries: projectClientThreadEntries(entries) });
            },
            onLive: (live) => {
              if (closed) return;
              if (initializing) {
                pendingLive = live;
                return;
              }
              void send('live', live);
            },
          });
        }

        // Subscribe to EventBus BEFORE initial reads so realtime updates during the async read window
        // are buffered and replayed right after snapshot/delta (never dropped in the gap).
        unsubscribeEvents = platform.events.subscribe((event) => {
          if (closed) return;
          // `plugin_event` is a server-side bus topic between kernel plugins: no browser client consumes it (the web
          // app has no handler and plugin clients have no event-subscription API), so it is not forwarded over SSE.
          if (event.type === 'plugin_event') return;
          // Global events go to every subscriber: one connection per tab carries this conversation *and* the
          // rest-of-app facts, so a page never needs a second EventSource (D45).
          if (botId && 'botId' in event.data && event.data.botId !== botId) return;
          const projected = projectClientWorkEvent(event.type, event.data);
          if (initializing) {
            // Only buffer events whose **only** delivery path is this connection. `followup` / `bg_job` / `swarm` /
            // `followup` / `memory` are like that: the client updates that piece of state from the frame alone
            // (`memory` → the workbench "记忆与能力" card's usage, #646), so a frame lost in the init window leaves
            // the UI stuck on a stale value until the next unrelated refresh.
            // Everything else (`task` / `subagent` / `approval` / …) is reconciled in bulk instead:
            // `loadTasksAndApprovals()` + `refreshActiveSubagents()` + `refreshActiveCollaborations()` run on
            // **every** `connected` (`useAppEvents.ts`), and transcript catch-up runs there too. Buffering those
            // frames as well would only reorder them against those refetches without adding coverage.
            //
            // #649: that bulk reconcile used to be skipped on the **first** `connected` (non-reconnect), which
            // relied on the mount-time `useAppBootstrap` fetch instead — and that fetch always finishes *before*
            // this window closes, so approvals / work orders created meanwhile were dropped on both paths. The
            // first connect now reconciles too; keep it that way before shrinking this buffer rule.
            if (
              event.type === 'followup' ||
              event.type === 'bg_job' ||
              event.type === 'swarm' ||
              event.type === 'memory'
            ) {
              pendingEvents.push({ type: event.type, data: projected });
            }
            return;
          }
          void send(event.type, projected);
        });

      let maxSentSeq = sinceSeq;
      const emitSnapshot = async (
        transcript: Awaited<ReturnType<ConversationService['transcriptWindow']>>,
        live: LiveStateView,
        fallbackDeltaFalse: boolean,
      ) => {
        if (closed) return;
        // Reset maxSentSeq so a stale sinceSeq past DB tip never suppresses live buffered entries.
        maxSentSeq = 0;
        for (const entry of transcript.entries) {
          if (entry.seq > maxSentSeq) maxSentSeq = entry.seq;
        }
        const initLive = pendingLive ?? live;
        pendingLive = undefined;
        const meta = await resolveDmWindowMeta(platform, conversationId!, transcript);
        if (closed) return;
        await send('snapshot', {
          conversationId,
          ...(fallbackDeltaFalse ? { delta: false } : {}),
          entries: projectClientThreadEntries(transcript.entries, { foldProcess: true }),
          truncated: transcript.truncated,
          live: initLive,
          entriesCursor: meta.entriesCursor,
          topicSeq: meta.topicSeq,
        });
      };

      if (conversationId && !closed) {
        if (sinceSeq > 0) {
          const [deltaResult, live] = await Promise.all([
            readSafeSinceSeqDelta(platform, conversationId, sinceSeq, { maxPages: SINCE_SEQ_DELTA_MAX_PAGES }),
            platform.liveState(conversationId),
          ]);
          if (!closed) {
            if (deltaResult.safe) {
              maxSentSeq = Math.max(maxSentSeq, deltaResult.maxScannedSeq);
              if (deltaResult.entries.length > 0) {
                await send('entries', {
                  conversationId,
                  entries: projectClientThreadEntries(deltaResult.entries, { foldProcess: true }),
                });
              }
              if (!closed) {
                const initLive = pendingLive ?? live;
                pendingLive = undefined;
                await send('live', initLive);
              }
            } else {
              const transcript = await platform.transcriptWindow(conversationId, TRANSCRIPT_WINDOW_DEFAULT, {
                sliceBySeq: true,
                unit: 'visible',
              });
              await emitSnapshot(transcript, live, true);
            }
          }
        } else {
          const [transcript, live] = await Promise.all([
            platform.transcriptWindow(conversationId, TRANSCRIPT_WINDOW_DEFAULT, {
              sliceBySeq: true,
              unit: 'visible',
            }),
            platform.liveState(conversationId),
          ]);
          await emitSnapshot(transcript, live, false);
        }
      }

      // Drain buffered events while `initializing` stays true so new arrivals cannot race ahead out of order.
      const seenBufferedIds = new Set<string>();
      while (
        !closed &&
        ((conversationId && (pendingEntries.length > 0 || pendingLive !== undefined)) || pendingEvents.length > 0)
      ) {
        if (conversationId && pendingEntries.length > 0) {
          const batch = pendingEntries.splice(0, pendingEntries.length);
          const buffered: ThreadEntry[] = [];
          for (const entry of batch) {
            if (entry.seq <= maxSentSeq || seenBufferedIds.has(entry.id)) continue;
            seenBufferedIds.add(entry.id);
            if (entry.seq > maxSentSeq) maxSentSeq = entry.seq;
            buffered.push(entry);
          }
          if (buffered.length > 0) {
            await send('entries', { conversationId, entries: projectClientThreadEntries(buffered) });
          }
        }
        if (!closed && conversationId && pendingLive !== undefined) {
          const latestLive = pendingLive;
          pendingLive = undefined;
          await send('live', latestLive);
        }
        if (!closed && pendingEvents.length > 0) {
          const eventBatch = pendingEvents.splice(0, pendingEvents.length);
          for (const ev of eventBatch) {
            if (closed) break;
            await send(ev.type, ev.data);
          }
        }
      }
      initializing = false;

      if (!closed) {
        await send('connected', {
          at: Date.now(),
          conversationId: conversationId ?? null,
          statuses: platform.botStatuses(),
        });
      }

      // 20 秒一次的 keep-alive（浏览器 / 反代靠它认出连接还活着）。等待本身可被 abort 打断，且定时器会清掉：
      // 留一个 20 秒的 timer 在那儿，进程就不会及时退出。
      while (!closed) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            stopWait = undefined;
            resolve();
          }, 20_000);
          stopWait = () => {
            clearTimeout(timer);
            resolve();
          };
        });
        if (closed) break;
        try {
          await stream.writeSSE({ event: 'ping', data: '1' });
        } catch {
          break;
        }
      }
      } finally {
        cleanup();
      }
    });
  });
}
