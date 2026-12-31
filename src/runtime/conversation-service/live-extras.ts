import type { BackgroundJobView } from '../../contracts/background-jobs.js';
import type { FollowUpView } from '../../contracts/followup.js';
import type { LiveStateView } from '../../contracts/thread.js';
import { conversationIdOf } from '../../domain/conversation-id.js';
import { AppTodos, type TodosDoc } from '../../domain/docs.js';
import { normalizeTodoItems } from '../todos.js';
import type { ConversationServiceState } from './internal.js';
import { ctx } from './shared.js';

interface TodosReadToken {
  invalidated: boolean;
  latestDoc: TodosDoc | undefined;
  notifyOnColdLoad: boolean;
}

export interface TodosLoadResult {
  ok: boolean;
  doc: TodosDoc | undefined;
}

interface InFlightTodosRead {
  promise: Promise<TodosLoadResult>;
  token: TodosReadToken;
}

/**
 * Per-conversation caches for live-state extras (`todos`, `followUps`, `backgroundJobs`) so high-frequency ACP
 * streaming frames never trigger per-frame async document snapshots or SQLite scans.
 *
 * - `todosCache` is only populated while the global commit observer is active and the conversation is retained
 *   (subscribed or has an active ACP run). Every `app.todos` commit updates it synchronously and invalidates any
 *   in-flight async snapshot read via `TodosReadToken`, preventing stale snapshots from overwriting newer commits.
 * - `followUpsCache` and `bgJobsCache` are updated synchronously from `FollowUpService.onChanged` and
 *   `BackgroundJobService.onChanged`, lazily seeded on first miss, and refreshed on `liveState()` reads.
 */
export interface LiveExtrasCache {
  todosCache: Map<string, TodosDoc | undefined>;
  followUpsCache: Map<string, FollowUpView[]>;
  bgJobsCache: Map<string, BackgroundJobView[]>;
  inFlightTodos: Map<string, InFlightTodosRead>;
}

export function createLiveExtrasCache(): LiveExtrasCache {
  return {
    todosCache: new Map(),
    followUpsCache: new Map(),
    bgJobsCache: new Map(),
    inFlightTodos: new Map(),
  };
}

function isCacheRetained(state: ConversationServiceState, conversationId: string): boolean {
  return state.deps.subscriptions.has(conversationId) || state.acpDirect.hasActiveRun(conversationId);
}

export function getCachedTodos(state: ConversationServiceState, conversationId: string): TodosDoc | undefined {
  if (!state.commitObserverDetach) return undefined;
  return state.liveExtras.todosCache.get(conversationId);
}

export function recordTodosCommit(
  state: ConversationServiceState,
  conversationId: string,
  todosDoc: TodosDoc | undefined,
): void {
  const { inFlightTodos, todosCache } = state.liveExtras;
  const inFlight = inFlightTodos.get(conversationId);
  if (inFlight) {
    inFlight.token.invalidated = true;
    inFlight.token.latestDoc = todosDoc;
  }
  if (isCacheRetained(state, conversationId)) {
    todosCache.set(conversationId, todosDoc);
  } else {
    todosCache.delete(conversationId);
  }
}

export function noteFollowUpsChanged(
  state: ConversationServiceState,
  conversationId: string,
  followUps: readonly FollowUpView[],
): void {
  const { followUpsCache } = state.liveExtras;
  if (isCacheRetained(state, conversationId)) {
    followUpsCache.set(conversationId, followUps.slice());
  } else {
    followUpsCache.delete(conversationId);
  }
}

export function noteBackgroundJobsChanged(
  state: ConversationServiceState,
  conversationId: string,
  jobs: readonly BackgroundJobView[],
): void {
  const { bgJobsCache } = state.liveExtras;
  if (isCacheRetained(state, conversationId)) {
    bgJobsCache.set(conversationId, jobs.slice());
  } else {
    bgJobsCache.delete(conversationId);
  }
}

export function releaseLiveExtrasIfIdle(state: ConversationServiceState, conversationId: string): void {
  if (isCacheRetained(state, conversationId)) return;
  state.liveExtras.todosCache.delete(conversationId);
  state.liveExtras.followUpsCache.delete(conversationId);
  state.liveExtras.bgJobsCache.delete(conversationId);
}

export function clearLiveExtras(state: ConversationServiceState): void {
  state.liveExtras.todosCache.clear();
  state.liveExtras.followUpsCache.clear();
  state.liveExtras.bgJobsCache.clear();
  for (const entry of state.liveExtras.inFlightTodos.values()) {
    entry.token.invalidated = true;
  }
  state.liveExtras.inFlightTodos.clear();
}

export function loadTodos(
  state: ConversationServiceState,
  conversationId: string,
  options?: { notifyOnColdLoad?: boolean },
): Promise<TodosLoadResult> {
  const { inFlightTodos, todosCache } = state.liveExtras;
  const existing = inFlightTodos.get(conversationId);
  if (existing) {
    if (options?.notifyOnColdLoad) existing.token.notifyOnColdLoad = true;
    return existing.promise;
  }

  const token: TodosReadToken = {
    invalidated: false,
    latestDoc: undefined,
    notifyOnColdLoad: Boolean(options?.notifyOnColdLoad),
  };

  let entry!: InFlightTodosRead;
  const promise = (async (): Promise<TodosLoadResult> => {
    try {
      const doc = await state.deps.harness().snapshot(AppTodos, conversationIdOf(conversationId), ctx);
      if (inFlightTodos.get(conversationId) === entry) inFlightTodos.delete(conversationId);
      if (token.invalidated) {
        return { ok: true, doc: token.latestDoc };
      }
      if (state.commitObserverDetach && isCacheRetained(state, conversationId)) {
        todosCache.set(conversationId, doc);
        if (token.notifyOnColdLoad && normalizeTodoItems(doc?.items).length > 0) {
          state.deps.subscriptions.get(conversationId)?.onTodosLoaded?.();
        }
      }
      return { ok: true, doc };
    } catch {
      if (inFlightTodos.get(conversationId) === entry) inFlightTodos.delete(conversationId);
      if (token.invalidated) {
        return { ok: true, doc: token.latestDoc };
      }
      return { ok: false, doc: undefined };
    }
  })();

  entry = { promise, token };
  inFlightTodos.set(conversationId, entry);
  return promise;
}

export function enrichAcpLive(
  state: ConversationServiceState,
  conversationId: string,
  live: LiveStateView,
  options?: {
    hasTodos?: boolean;
    todosDoc?: TodosDoc;
    refreshDbCaches?: boolean;
  },
): LiveStateView {
  const { todosCache, followUpsCache, bgJobsCache } = state.liveExtras;
  const retained = isCacheRetained(state, conversationId);
  const refreshDb = Boolean(options?.refreshDbCaches);

  let hasTodos = Boolean(options?.hasTodos);
  let todosDoc = options?.todosDoc;
  if (!hasTodos) {
    if (state.commitObserverDetach && todosCache.has(conversationId)) {
      hasTodos = true;
      todosDoc = todosCache.get(conversationId);
    } else if (state.commitObserverDetach && state.deps.subscriptions.has(conversationId)) {
      void loadTodos(state, conversationId, { notifyOnColdLoad: true });
    }
  }

  const useCachedFollowUps = !refreshDb && followUpsCache.has(conversationId);
  const useCachedBgJobs = !refreshDb && bgJobsCache.has(conversationId);

  const enriched = state.deps.live.enrichLiveState(conversationId, live, {
    hasTodos,
    ...(hasTodos ? { todosDoc } : {}),
    ...(useCachedFollowUps ? { followUps: followUpsCache.get(conversationId) } : {}),
    ...(useCachedBgJobs ? { backgroundJobs: bgJobsCache.get(conversationId) } : {}),
  });

  if (retained) {
    if (!useCachedFollowUps) {
      followUpsCache.set(conversationId, enriched.followUps ? enriched.followUps.slice() : []);
    }
    if (!useCachedBgJobs) {
      bgJobsCache.set(conversationId, enriched.backgroundJobs ? enriched.backgroundJobs.slice() : []);
    }
  }

  return enriched;
}
