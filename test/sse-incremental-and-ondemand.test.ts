/**
 * Batch 3 regression tests:
 * 1. P-b on-demand subscriptions: boot / ensureDmThread never pin dormant conversation watches,
 *    yet commits still index recall chunks and emit unread activity via global `observeCommits`.
 * 2. W-q SSE `?sinceSeq=`: incremental reconnect delivers only entries with `seq > sinceSeq`
 *    plus `live` + `connected` (skipping redundant full `snapshot`), falls back to `snapshot` on
 *    topic reset, and cleans up the SSE watch on disconnect.
 */
import './helpers/hermetic-models.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { serve } from '@hono/node-server';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-sse-inc-'));
const data = path.join(root, 'data');
fs.mkdirSync(data, { recursive: true });

process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');

const listener = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' });
await new Promise<void>((resolve, reject) => {
  listener.once('listening', () => resolve());
  listener.once('error', reject);
});
const port = (listener.address() as AddressInfo).port;

after(async () => {
  listener.closeAllConnections?.();
  await new Promise<void>((resolve) => listener.close(() => resolve()));
  await platform.stop();
  fs.rmSync(root, { recursive: true, force: true });
});

const subscriptions = () => (platform as unknown as { subscriptions: Map<string, unknown> }).subscriptions;

async function appendEntry(conversationId: string, kind: 'app.chat' | 'pi.assistant', text: string): Promise<number> {
  return platform.harnessInstance.commit(async (tx) => {
    const record =
      kind === 'app.chat'
        ? await tx.appendEntry(Number(conversationId) as never, {
            kind: 'app.chat',
            model: [{ role: 'user', content: text }],
            data: { author: 'user', text, at: Date.now() },
          } as never)
        : await tx.appendEntry(Number(conversationId) as never, {
            kind: 'pi.assistant',
            model: [{ role: 'assistant', content: [{ type: 'text', text }] }],
            data: { text, at: Date.now() },
          } as never);
    return Number(record.id);
  }, BACKGROUND_CONTEXT);
}

interface SseEvent {
  event: string;
  data: unknown;
}

async function readSseUntilConnected(urlPath: string, timeoutMs = 5000): Promise<SseEvent[]> {
  const raw = await new Promise<string>((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const req = http.get(`http://127.0.0.1:${port}${urlPath}`, (res) => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        buf += chunk;
        const idx = buf.indexOf('event: connected');
        if (idx >= 0 && /\ndata: \{[^\n]+\}\n\n/.test(buf.slice(idx))) {
          req.destroy();
          res.destroy();
          finish(() => resolve(buf));
        }
      });
      res.on('end', () => {
        finish(() => resolve(buf));
      });
      res.on('error', () => {
        if (buf.includes('event: connected')) finish(() => resolve(buf));
      });
    });
    const timer = setTimeout(() => {
      req.destroy();
      finish(() => reject(new Error(`readSseUntilConnected timed out after ${timeoutMs}ms for ${urlPath}`)));
    }, timeoutMs);
    req.on('error', (err) => {
      if (!req.destroyed) finish(() => reject(err));
    });
  });

  const events: SseEvent[] = [];
  for (const frame of raw.split(/\r?\n\r?\n/)) {
    const lines = frame.split(/\r?\n/).filter(Boolean);
    let event = 'message';
    const dataLines: string[] = [];
    for (const line of lines) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (dataLines.length === 0) continue;
    const joined = dataLines.join('\n');
    try {
      events.push({ event, data: JSON.parse(joined) });
    } catch {
      events.push({ event, data: joined });
    }
  }
  return events;
}

async function waitFor(label: string, check: () => boolean, ms = 5000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) assert.fail(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test('P-b: ensureDmThread does not pin a watch, yet commits still index recall & emit unread activity', async () => {
  const bot = platform.store.createBot({ name: 'OnDemandBot', model: { provider: 'mock', modelId: 'mock' } });
  const dm = await platform.ensureDmThread(bot.id);
  const cid = String(dm.id);

  assert.equal(subscriptions().has(cid), false, 'ensureDmThread must not pin a permanent conversation watch');

  const activityEvents: Array<{ botId: string; latestSeq: number }> = [];
  const off = platform.events.subscribe((ev) => {
    if (ev.type === 'activity') {
      for (const row of ev.data.bots) {
        if (row.botId === bot.id) activityEvents.push({ botId: row.botId, latestSeq: row.latestSeq });
      }
    }
  });

  try {
    const assistantSeq = await appendEntry(cid, 'pi.assistant', '无需常驻 watch 也能索引和推未读');
    await waitFor('recall index + activity event via global commit observer', () => {
      return (
        platform.memoryDb.indexedEntries(cid).has(String(assistantSeq)) &&
        activityEvents.some((ev) => ev.latestSeq >= assistantSeq)
      );
    });
    assert.equal(subscriptions().has(cid), false, 'still zero pinned watches after commit');
  } finally {
    off();
  }
});

test('W-q: /api/events?sinceSeq= sends incremental entries + live without full snapshot and cleans up on disconnect', async () => {
  const bot = platform.store.createBot({ name: 'SseIncBot', model: { provider: 'mock', modelId: 'mock' } });
  const dm = await platform.ensureDmThread(bot.id);
  const cid = String(dm.id);

  const seq1 = await appendEntry(cid, 'app.chat', '第一条消息');
  const seq2 = await appendEntry(cid, 'pi.assistant', '第二条回复');

  // 1. Without sinceSeq: full snapshot
  const fullEvents = await readSseUntilConnected(`/api/events?conversationId=${encodeURIComponent(cid)}`);
  assert.ok(fullEvents.some((e) => e.event === 'snapshot'), 'initial connect without sinceSeq receives snapshot');
  const snap = fullEvents.find((e) => e.event === 'snapshot')!.data as { entries: Array<{ seq: number }> };
  assert.deepEqual(
    snap.entries.map((e) => e.seq),
    [seq1, seq2],
  );

  // 2. With sinceSeq=seq1: only seq2 via entries + live, NO full snapshot
  const deltaEvents = await readSseUntilConnected(
    `/api/events?conversationId=${encodeURIComponent(cid)}&sinceSeq=${seq1}`,
  );
  assert.equal(
    deltaEvents.some((e) => e.event === 'snapshot'),
    false,
    'incremental reconnect with sinceSeq must skip full snapshot when delta fits',
  );
  const deltaEntries = deltaEvents.find((e) => e.event === 'entries')?.data as
    | { conversationId: string; entries: Array<{ seq: number; text: string }> }
    | undefined;
  assert.ok(deltaEntries, 'delta reconnect must emit entries event for seq > sinceSeq');
  assert.deepEqual(
    deltaEntries.entries.map((e) => e.seq),
    [seq2],
  );
  assert.ok(deltaEvents.some((e) => e.event === 'live'), 'delta reconnect must emit live state');
  assert.ok(deltaEvents.some((e) => e.event === 'connected'), 'delta reconnect must emit connected');

  // 3. With sinceSeq=seq2 (up to date): no snapshot and no entries, just live + connected
  const caughtUpEvents = await readSseUntilConnected(
    `/api/events?conversationId=${encodeURIComponent(cid)}&sinceSeq=${seq2}`,
  );
  assert.equal(caughtUpEvents.some((e) => e.event === 'snapshot'), false);
  assert.equal(caughtUpEvents.some((e) => e.event === 'entries'), false);
  assert.ok(caughtUpEvents.some((e) => e.event === 'live'));
  assert.ok(caughtUpEvents.some((e) => e.event === 'connected'));

  // 4. Stale sinceSeq past DB tip (e.g. DB restore/reset): falls back to snapshot instead of stalling
  const staleEvents = await readSseUntilConnected(
    `/api/events?conversationId=${encodeURIComponent(cid)}&sinceSeq=${seq2 + 9999}`,
  );
  assert.ok(staleEvents.some((e) => e.event === 'snapshot'), 'stale sinceSeq past DB tip must fall back to snapshot');

  // 5. Attachment tombstone after sinceSeq: falls back to snapshot so client drops removed attachment
  await platform.harnessInstance.commit(async (tx) => {
    await tx.appendEntry(Number(cid) as never, {
      kind: 'app.bot-file-removed',
      data: { entryId: String(seq2), storedName: 'deleted.txt', at: Date.now() },
    } as never);
  }, BACKGROUND_CONTEXT);
  const tombstoneEvents = await readSseUntilConnected(
    `/api/events?conversationId=${encodeURIComponent(cid)}&sinceSeq=${seq2}`,
  );
  assert.ok(
    tombstoneEvents.some((e) => e.event === 'snapshot'),
    'sinceSeq reconnect must fall back to snapshot when app.bot-file-removed tombstone exists after sinceSeq',
  );

  // 6. After reset: falls back to snapshot even with sinceSeq
  await platform.resetThread(cid);
  const resetEvents = await readSseUntilConnected(
    `/api/events?conversationId=${encodeURIComponent(cid)}&sinceSeq=${seq2}`,
  );
  assert.ok(resetEvents.some((e) => e.event === 'snapshot'), 'sinceSeq reconnect must fall back to snapshot across pi.reset');

  // 7. After disconnect, SSE-only subscription is torn down automatically
  await waitFor('SSE watch teardown on disconnect', () => !subscriptions().has(cid));
});

test('W-q resilience: SSE initialization failure tears down thread subscription in finally without leaking', async () => {
  const bot = platform.store.createBot({ name: 'SseInitThrowBot', model: { provider: 'mock', modelId: 'mock' } });
  const dm = await platform.ensureDmThread(bot.id);
  const cid = String(dm.id);

  const origWindow = platform.transcriptWindow.bind(platform);
  (platform as unknown as { transcriptWindow: typeof platform.transcriptWindow }).transcriptWindow = async () => {
    throw new Error('simulated storage failure during SSE init');
  };
  try {
    await readSseUntilConnected(`/api/events?conversationId=${encodeURIComponent(cid)}`, 2000);
    await waitFor('SSE subscription cleaned up after init throw', () => !subscriptions().has(cid));
  } finally {
    (platform as unknown as { transcriptWindow: typeof platform.transcriptWindow }).transcriptWindow = origWindow;
  }
});

test('P-b resilience: throwing subscription listener does not detach global commit observer', async () => {
  const bot = platform.store.createBot({ name: 'ThrowGuardBot', model: { provider: 'mock', modelId: 'mock' } });
  const dm = await platform.ensureDmThread(bot.id);
  const cid = String(dm.id);

  const offBad = platform.subscribe(cid, {
    onEntries: () => {
      throw new Error('simulated bad listener');
    },
    onLive: () => {
      throw new Error('simulated bad live listener');
    },
  });
  try {
    const firstSeq = await appendEntry(cid, 'pi.assistant', '第一次触发坏监听器');
    await waitFor('first commit still indexed despite throwing listener', () =>
      platform.memoryDb.indexedEntries(cid).has(String(firstSeq)),
    );
    const secondSeq = await appendEntry(cid, 'pi.assistant', '第二次证明全局 observer 未被摘除');
    await waitFor('second commit still indexed after throwing listener', () =>
      platform.memoryDb.indexedEntries(cid).has(String(secondSeq)),
    );
  } finally {
    offBad();
  }
});

test('MCP OAuth store preserves fresh same-PID / foreign-host locks, and recovers once past LOCK_STALE_MS', async () => {
  const { FileMcpOAuthStore, mcpOAuthStatePath } = await import('../src/domain/mcp-oauth-store.js');
  const serverName = 'pid1_orphan_test';
  const statePath = mcpOAuthStatePath(serverName);
  const lockPath = `${statePath}.lock`;

  // 1. Fresh lock with same PID (e.g. another container running as PID 1 on shared volume, or active worker)
  // must NOT be broken before LOCK_STALE_MS.
  fs.writeFileSync(
    lockPath,
    JSON.stringify({
      pid: process.pid,
      host: 'other-container-hostname-xyz',
      token: 'foreign-container-active-token',
      createdAt: Date.now(),
    }),
    { mode: 0o600 },
  );
  const shortStore = new FileMcpOAuthStore(serverName, 120);
  await assert.rejects(
    () => shortStore.withRefreshLock(async () => {}),
    /Another process is refreshing/,
    'fresh lock with same PID must not be broken before LOCK_STALE_MS',
  );

  // 2. Once the orphan lock with same PID is older than LOCK_STALE_MS (60s), it is broken automatically.
  const staleTime = new Date(Date.now() - 65_000);
  fs.utimesSync(lockPath, staleTime, staleTime);

  const store = new FileMcpOAuthStore(serverName, 2000);
  let ran = false;
  await store.withRefreshLock(async () => {
    ran = true;
  });
  assert.equal(ran, true, 'must break stale orphan lock with same PID after LOCK_STALE_MS');
  assert.equal(fs.existsSync(lockPath), false, 'lock file must be cleaned up after withRefreshLock');
});
