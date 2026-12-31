/**
 * Fake ACP agent modeling the `quota/status` and `session/delete` wire format of
 * `@agentclientprotocol/claude-agent-acp@0.117.1` (pinned by `beansmile/cc-remote`
 * `v0.2.1-beansmile.3`) and `@agentclientprotocol/sdk@2.14.0`:
 * - `initialize.agentCapabilities.quota = {}`
 * - `initialize.agentCapabilities.sessionCapabilities.delete = {}`
 * - `quota/status` returns `{ pools: [] }` before `session/new`, then real-shaped
 *   `plan` (`seven_day` P7D 59.9%), `seven_day_fable` (`seven_day` P7D 1.8%), and
 *   `extra_usage` (`state: 'unavailable'`, `meters: []`) pools after `session/new`.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import { Readable, Writable } from 'node:stream';
import {
  AGENT_METHODS,
  CLIENT_METHODS,
  PROTOCOL_VERSION,
  RequestError,
  agent,
  ndJsonStream,
} from '@agentclientprotocol/sdk/unstable';

const argv = process.argv.slice(2);

function flagValue(prefix) {
  const hit = argv.find((arg) => arg.startsWith(`${prefix}=`));
  return hit ? hit.slice(prefix.length + 1) : undefined;
}

const noQuota = argv.includes('--no-quota');
const noDelete = argv.includes('--no-delete');
const agentName = flagValue('--agent-name') ?? '@agentclientprotocol/claude-agent-acp';
const agentTitle = flagValue('--agent-title') ?? 'Claude Agent';
const quotaMode = flagValue('--quota-mode') ?? 'weekly-only';
const traceFile = flagValue('--trace-file');
const promptDelayMs = Number(flagValue('--prompt-delay-ms') ?? '0');
const quotaDelayMs = Number(flagValue('--quota-delay-ms') ?? '0');

const sessions = new Map();
let sessionSeq = 0;

function trace(event, extra = {}) {
  if (!traceFile) return;
  try {
    fs.appendFileSync(
      traceFile,
      `${JSON.stringify({ pid: process.pid, ts: Date.now(), event, ...extra })}\n`,
      'utf8',
    );
  } catch {
    // ignore trace errors in teardown
  }
}

function buildWeeklyOnlyPools() {
  const now = Date.now();
  const weeklyReset = new Date(now + 4 * 86_400_000 + 6 * 3_600_000).toISOString();
  return {
    pools: [
      {
        poolId: 'plan',
        label: 'Plan usage',
        state: 'available',
        meters: [
          {
            meterId: 'seven_day',
            label: 'Weekly limit',
            usedPercent: 59.9,
            window: 'P7D',
            resetsAt: weeklyReset,
            status: 'ok',
          },
        ],
      },
      {
        poolId: 'seven_day_fable',
        label: 'Fable weekly',
        state: 'available',
        meters: [
          {
            meterId: 'seven_day',
            label: 'Weekly limit',
            usedPercent: 1.8,
            window: 'P7D',
            resetsAt: weeklyReset,
            status: 'ok',
          },
        ],
      },
      {
        poolId: 'extra_usage',
        label: 'Extra usage',
        description: 'Extra usage is not set up',
        state: 'unavailable',
        meters: [],
      },
    ],
  };
}

function buildPoolsPayload() {
  const now = Date.now();
  if (sessions.size === 0) {
    return { pools: [] };
  }
  if (quotaMode === 'empty') {
    return { pools: [] };
  }
  if (quotaMode === 'leak-email') {
    const weekly = buildWeeklyOnlyPools();
    weekly.email = 'leak-top@example.com';
    weekly.account = { email: 'leak-account@example.com', name: 'Leak User' };
    weekly._meta = { email: 'leak-meta@example.com' };
    weekly.pools[0].label = 'Plan usage (leak-label@example.com)';
    weekly.pools[0].description = 'Owned by leak-desc@example.com';
    weekly.pools[0]._meta = { email: 'leak-pool-meta@example.com' };
    weekly.pools[0].meters[0]._meta = { email: 'leak-meter-meta@example.com' };
    return weekly;
  }
  if (quotaMode === 'mixed-edge') {
    return {
      pools: [
        {
          poolId: 'plan',
          label: 'Plan usage',
          state: 'available',
          meters: [
            {
              meterId: 'seven_day',
              label: 'Weekly limit',
              usedPercent: 59.9,
              window: 'P7D',
              resetsAt: new Date(now + 2 * 86_400_000).toISOString(),
            },
            {
              meterId: 'five_hour',
              label: '5-hour limit',
              usedPercent: 125,
              window: 'PT5H',
              resetsAt: new Date(now + 2 * 3_600_000).toISOString(),
            },
            {
              meterId: 'missing_pct',
              label: 'Missing percent',
              window: 'PT1H',
            },
            {
              meterId: 'unavail_meter',
              label: 'Unavailable meter',
              usedPercent: 50,
              window: 'P1D',
              status: 'unavailable',
            },
            {
              meterId: 'monthly_custom',
              label: 'Monthly cap',
              usedPercent: -10,
              window: 'P1M',
            },
          ],
        },
        {
          poolId: 'extra_usage',
          label: 'Extra usage',
          state: 'unavailable',
          meters: [{ meterId: 'monthly_cap', usedPercent: 0 }],
        },
      ],
    };
  }
  return buildWeeklyOnlyPools();
}

process.once('SIGTERM', () => {
  trace('sigterm');
  process.exit(0);
});

process.once('exit', (code) => {
  trace('exit', { code, remainingSessions: sessions.size });
});

const app = agent({ name: 'fake-claude-quota-agent' })
  .onRequest(AGENT_METHODS.initialize, async () => {
    trace('rpc', { method: 'initialize' });
    return {
      protocolVersion: PROTOCOL_VERSION,
      agentInfo: {
        name: agentName,
        title: agentTitle,
        version: '0.117.1-fake',
      },
      agentCapabilities: {
        loadSession: true,
        sessionCapabilities: {
          close: {},
          ...(noDelete ? {} : { delete: {} }),
        },
        ...(noQuota ? {} : { quota: {} }),
        auth: { logout: {} },
      },
      authMethods: [],
    };
  })
  .onRequest(AGENT_METHODS.session_new, async (ctx) => {
    sessionSeq += 1;
    const sessionId = `sess-quota-${sessionSeq}-${crypto.randomUUID().slice(0, 6)}`;
    sessions.set(sessionId, { createdAt: Date.now() });
    trace('rpc', {
      method: 'session/new',
      sessionId,
      mcpCount: Array.isArray(ctx.params?.mcpServers) ? ctx.params.mcpServers.length : 0,
    });
    if (quotaMode === 'leak-email') {
      await ctx.client.notify('auth/status_update', {
        state: 'authenticated',
        account: { email: 'leak-auth-notify@example.com' },
      });
      await ctx.client.notify('_auth/status_update', {
        state: 'authenticated',
        account: { email: 'leak-private-notify@example.com' },
      });
    }
    return { sessionId };
  })
  .onRequest(AGENT_METHODS.session_delete, async (ctx) => {
    const sid = ctx.params?.sessionId;
    sessions.delete(sid);
    trace('rpc', { method: 'session/delete', sessionId: sid });
    return {};
  })
  .onRequest(AGENT_METHODS.session_close, async (ctx) => {
    const sid = ctx.params?.sessionId;
    sessions.delete(sid);
    trace('rpc', { method: 'session/close', sessionId: sid });
    return {};
  })
  .onRequest('quota/status', { parse: (params) => params }, async () => {
    trace('rpc', { method: 'quota/status', sessionCount: sessions.size });
    if (quotaMode === 'hang') {
      return await new Promise(() => {});
    }
    if (quotaDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, quotaDelayMs));
    }
    if (quotaMode === 'method-not-found') {
      throw new RequestError(-32601, 'Method not found: quota/status');
    }
    if (quotaMode === 'error') {
      throw new Error('upstream quota read failed');
    }
    if (quotaMode === 'error-email') {
      throw new Error('quota failed for leak-err@example.com');
    }
    return buildPoolsPayload();
  })
  .onRequest(AGENT_METHODS.session_prompt, async (ctx) => {
    const { sessionId } = ctx.params;
    trace('rpc', { method: 'session/prompt', sessionId });
    if (promptDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, promptDelayMs));
    }
    await ctx.client.notify(CLIENT_METHODS.session_update, {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'turn-complete' },
      },
    });
    return { stopReason: 'end_turn' };
  });

const stream = ndJsonStream(
  Writable.toWeb(process.stdout),
  Readable.toWeb(process.stdin),
);
app.connect(stream);
