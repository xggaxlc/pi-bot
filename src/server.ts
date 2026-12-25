import child_process from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { compress } from 'hono/compress';
import { HTTPException } from 'hono/http-exception';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { streamSSE } from 'hono/streaming';
import { DEFAULTS, PATHS } from './config.js';
import { createHealthRouter, getHealthStatus, schedulesSection, staleWorkSection } from './health.js';
import { startAlarmAuditLoop } from './runtime/alarm-audit.js';
import type { HealthDbCheck, HealthProbes } from './health.js';
import { findRepoRoot } from './cli/update.js';
import { resolveGitExecutable } from './cli/git-executable.js';
import { formatUptime } from './cli/status.js';
import { createUpdateStatusHandler, updateStatusCache } from './runtime/update-status.js';
import { Platform, TRANSCRIPT_WINDOW_DEFAULT } from './runtime/platform.js';
import type { LiveStateView, ThreadEntry } from './runtime/platform.js';
import { projectClientThreadEntries } from './runtime/client-entry.js';
import { projectClientWorkEvent } from './runtime/client-work.js';
import { resolveDmWindowMeta } from './runtime/dm-window-meta.js';
import { readSafeSinceSeqDelta, SINCE_SEQ_DELTA_MAX_PAGES } from './runtime/since-seq-safety.js';
import { listAcpAgentsStatus } from './runtime/acp-manager.js';
import { registerAcp } from './routes/acp.js';
import { registerApprovals } from './routes/approvals.js';
import { authGuard, isAuthEnabled, registerAuth } from './routes/auth.js';
import { registerAudit } from './routes/audit.js';
import { registerBotTransfer } from './routes/bot-transfer.js';
import { registerBrowserExt } from './routes/browser-ext.js';
import { registerBots } from './routes/bots.js';
import { attachDesktopWebSocket, registerDesktop, type DesktopWebSocketHandle } from './routes/desktop.js';
import { registerEditor } from './routes/editor.js';
import { registerEnvironments } from './routes/environments.js';
import { registerExtensions } from './routes/extensions.js';
import { registerKernelPlugins } from './routes/kernel-plugins.js';
import { registerExternalMcp } from './routes/external-mcp.js';
import { registerGroups } from './routes/groups.js';
import { registerMcp } from './routes/mcp.js';
import { registerMemory } from './routes/memory.js';
import { registerPlugins } from './routes/plugins.js';
import { registerProviders } from './routes/providers.js';
import { registerProviderAuth } from './routes/provider-auth.js';
import { registerSchedules } from './routes/schedules.js';
import { registerSecrets } from './routes/secrets.js';
import { registerSettings } from './routes/settings.js';
import { registerSkills } from './routes/skills.js';
import { registerSwarms } from './routes/swarms.js';
import { registerSystemChangelog } from './routes/system-changelog.js';
import { registerSystemUpgrade } from './routes/system-upgrade.js';
import { registerSystemStaleWork } from './routes/system-stale.js';
import { registerTasks } from './routes/tasks.js';
import { registerTemplates } from './routes/templates.js';
import { registerThreads } from './routes/threads.js';
import { registerTrash } from './routes/trash.js';
import { registerWorkDecisions } from './routes/work-decisions.js';
import { registerFeishu } from './routes/feishu.js';
import { registerWebhooks } from './routes/webhooks.js';
import { defaultAllowedHosts, hostGuard, parseAllowedHosts } from './routes/host-guard.js';
import { parseAllowedOrigins, writeGuard } from './routes/write-guard.js';
import { loadCompactionSettings } from './domain/compaction.js';
import { resolveSettings } from './domain/settings.js';
import { resolveDefaultTimezone } from './domain/cron.js';
import { assertPrompts } from './prompts/render.js';
import { BOT_DB_SCHEMA_VERSION } from './db.js';
import { WorkItemsBootError } from './runtime/work-items-boot.js';
import { createGracefulShutdown, installCrashHandlers } from './runtime/crash.js';
import { DAILY_KEEP, DAILY_KEEP_DAYS, MaintenanceService } from './runtime/maintenance.js';
import { sweepTransferTmpOnStartup } from './runtime/bot-transfer-import.js';
import { DesktopService } from './runtime/desktop/service.js';
import { StaleWorkMonitor } from './runtime/stale-work.js';
import { migrationStatus } from './runtime/migration-status.js';
import { createLogger, runWithLogContext } from './log.js';

const log = createLogger('server');
const app = new Hono();

app.onError((err, c) => {
  if (err instanceof HTTPException) {
    const customCode = (err as HTTPException & { code?: string }).code;
    const code = customCode || (err.status === 400 ? 'bad_request' : 'http_error');
    return c.json({ error: err.message, code }, err.status);
  }
  if (err instanceof SyntaxError || err.name === 'SyntaxError') {
    return c.json({ error: `Malformed JSON: ${err.message}`, code: 'bad_request' }, 400);
  }
  log.error('unhandled route error', err);
  return c.json({ error: '服务器内部错误，请稍后重试', code: 'internal_error' }, 500);
});

// Host 白名单（G-1a，D185）：同样在所有路由之前。DNS rebinding 的攻击页 `Origin` 与 `Host` 是同一个攻击者域名，
// 写请求闸门看不出异常、GET 更是完全不经它 —— 只有「Host 必须是本机自己的名字」这一条挡得住，命中不了 → 421。
// 默认集合 = 本机 hostname / FQDN / `<短名>.local` / localhost，IP 字面量一律放行；`/health` 与 `/healthz` 豁免
// （升级探活与外部监控的 Host 不可控）。启动时把实际集合打进日志，421 时照着加 `PI_BOT_ALLOWED_HOSTS` 就行。
const extraAllowedHosts = parseAllowedHosts(process.env.PI_BOT_ALLOWED_HOSTS);
app.use('*', hostGuard({ allowedHosts: extraAllowedHosts }));
log.info(`Host 白名单：${[...defaultAllowedHosts(), ...extraAllowedHosts].join(', ')}（IP 直连一律放行；/health 豁免）`);

// 写请求闸门（G-1，D132）：必须在所有路由之前注册。跨站 Origin → 403，非 JSON 请求体 → 415；GET / SSE 不受影响。
const allowedOrigins = parseAllowedOrigins(process.env.PI_BOT_ALLOWED_ORIGINS, process.env.PI_BOT_PUBLIC_ORIGIN);
app.use('*', writeGuard({ allowedOrigins }));

// 单密码访问闸门：未配置 PI_BOT_PASSWORD（及 auth.password）时完全透明放行；配置后保护所有 /api/*（除 /api/auth/*），
// 登录态通过 365 天签名 Cookie + 24 小时滑动续期保持，服务重启或升级不掉线。
app.use('*', authGuard());
if (isAuthEnabled()) {
  log.info('密码鉴权：已启用（单密码模式，Cookie 有效期 365 天并支持滑动续期）');
}

// 请求级 traceId（R-15 / D205）：一条 HTTP 请求一个 `randomBytes(4)` 的十六进制串，跟在这条请求的每一行日志后面，
// 这样一次点击产生的多行（路由 / 服务 / 交付）能串起来。
//
// 只放 traceId，**不放** botId / conversationId：这两个要由服务入口在真的知道会话之后进作用域，闸门日志（421）
// 因此跟以前一样没有会话字段。位置在 hostGuard / writeGuard 之后：被闸门挡掉的请求连 traceId 都不该有。
app.use('*', (c, next) => runWithLogContext({ traceId: randomBytes(4).toString('hex') }, next));

// /api/* 的 JSON 走 gzip（Hono 的默认过滤正则对 `text/event-stream` 有负向前瞻，SSE 既不会被压缩也不会被缓冲；
// 小于 1KB 的响应、206、已带 Content-Encoding 的响应也都会跳过）。静态资源不经过这里：它们由文件末尾的
// serveStatic 直接发磁盘上的预压缩文件（web/scripts/precompress.mjs 生成），再压一次是白烧 CPU。
app.use('/api/*', compress());

// 实现已搬进 `src/routes/http.ts`（D129）；保留同名导出，`import { parseJsonBody } from './server.js'` 不变。
export { parseJsonBody } from './routes/http.js';

const platform = new Platform();
// C1-f2 工单 D：启动闸门的退出码原样交出去。`bootWorkItems` 只抛 `WorkItemsBootError`（3 / 4 / 5），
// 日志里已经写好「哪一步、哪张表、下一步命令」；这里不吞成 1，也不继续 `models.init()` / `listen`
// （schedule 与对账都还没跑，旧表没被写过）。未捕获的其它错误仍然走顶层 await 失败（进程非 0）。
// 作业单与 D155 的判据认的就是这三个数。
try {
  await platform.start();
} catch (error) {
  if (error instanceof WorkItemsBootError) {
    log.error(error.message);
    process.exit(error.exitCode);
  }
  throw error;
}

// ---------------------------------------------------------------- maintenance
/**
 * 每日备份与回收站保留（G-5，D152）。在 platform 就绪之后启动，但**不挡监听**：`start()` 只 arm 一个
 * `unref()` 的定时器，第一轮在下一轮事件循环里跑。不放进 Bot 的 `Scheduler`：首用时没有 Bot 也没有模型，
 * 备份却必须跑。
 */
const maintenance = new MaintenanceService({
  botIds: () => platform.store.listBots().map((bot) => bot.id),
  // P-e 前半（D176）：终态工单 / 分身的回收站，跟 24 小时扫一起跑（启动时另有 `applyRetention()` 一次）。
  workItemRetention: () => platform.applyWorkItemRetention(),
  // P-e 后半（D180）：uploads 的回收站（扫一轮 + 物理删满 7 天的）。`MaintenanceService` 把这一步排在当轮备份
  // 成功之后，所以备份失败的那一轮一个文件都不会物理删；不另起定时器。
  uploadsRetention: () => platform.applyUploadsRetention(),
  // R-17 段 2（D204）：回收站过期时把库行一起处理（`runtime.db` 正文 + `bot.db` 标记）。
  botRetention: (entries) => platform.applyTrashRetention(entries),
  // #446 m8：扩展卡片 / entry telemetry 的 30 天保留期。只删行，放在哪一步之后都不影响备份完整性。
  extensionRetention: () => platform.extensionHost.db.pruneRetention(),
  backgroundJobRetention: () => platform.backgroundJobs.pruneFinished(),
});
maintenance.start();

/**
 * 「卡住的行」扫描（G-31）：看板写着 `running`、harness 那边却已经没人能推进的行，旧版本下会永久占着
 * `runtime.concurrency` 且零日志。这里每分钟扫一轮（第一轮在 5s 后），快照给 `/health`，`refresh()` 给
 * `GET /api/system/stale-work`。判据与阈值在 `src/runtime/stale-work.ts`；和每日备份一样只 arm 一个
 * `unref()` 定时器，不挡监听。
 */
const staleWork = new StaleWorkMonitor({ collect: () => platform.staleRunningWork() });
staleWork.start();

/**
 * 闹钟自检（S-d 收尾 / D175 的补完）：有启用的计划却没有一只活着的 `app.routine`，就会「永不触发」而不报错。
 * 判据在 `SchedulerService.auditAlarms()`（与 G-31 的 `stale-work.ts` 同一分工：判据不在这里，这里只管隔一会儿问一次）；
 * `/health.schedules` 只读它的内存快照。同样只 arm 一个 `unref()` 定时器，不挡监听。
 */
const alarmAudit = startAlarmAuditLoop({ collect: () => platform.scheduler.auditAlarms() });

/**
 * `/health` 的数据源（G-6，D152）。每项都是 O(1) 内存读或一条计数查询；DB 探针最贵，由路由层缓存
 * （`HEALTH_DB_PROBE_TTL_MS`）。`migrations` 复用同一个探针读到的 `user_version`，不再自己开连接
 * （探针自己那条短连接与其毫秒级 busy_timeout 见 D156 / `BotDb.probeHealth()`）。
 */
let lastDbProbe: HealthDbCheck = {
  ok: true,
  writable: true,
  ms: 0,
  schemaVersion: BOT_DB_SCHEMA_VERSION,
};
const healthProbes: HealthProbes = {
  inFlight: () => platform.db.countInFlightWork().total,
  db: () => {
    lastDbProbe = platform.db.probeHealth();
    return lastDbProbe;
  },
  migrations: () => migrationStatus(lastDbProbe.schemaVersion),
  scheduler: () => (platform.scheduler.isRunning() ? 'up' : 'down'),
  subscription: () => platform.models.subscriptionHealth,
  staleWork: () => staleWorkSection(staleWork.current()),
  // S-d 收尾：有启用的计划却没闹钟。与卡住的行一样是**内存快照**（每 30s 由 scheduler 自己刷）。
  schedules: () => schedulesSection(platform.scheduler.alarmHealth()),
  backup: () => {
    const state = maintenance.lastBackup();
    return { at: state?.at ?? null, ok: state?.ok ?? null, note: state?.note };
  },
};

// ---------------------------------------------------------------- bootstrap
registerAuth(app, {
  browserPair: (instanceId, label, baseLabel) =>
    platform.browserExt.issueBrowserLoginToken(instanceId, label, baseLabel),
});
registerProviderAuth(app, platform.models);

app.get('/api/bootstrap', async (c) => {
  const [bots, dmThreads] = await Promise.all([
    Promise.resolve(platform.store.listBots()),
    platform.listThreads(),
  ]);
  const dmConversationIds: Record<string, string> = {};
  for (const thread of dmThreads) {
    if (!thread.archived && thread.botId && thread.conversationId && !dmConversationIds[thread.botId]) {
      dmConversationIds[thread.botId] = thread.conversationId;
    }
  }
  return c.json({
    version: getHealthStatus().version,
    auth: {
      enabled: isAuthEnabled(),
    },
    bots,
    groups: platform.store.listGroups(),
    templates: platform.store.listTemplates().map((template) => ({
      id: template.id,
      name: template.name,
      title: template.title,
      description: template.description,
      avatar: template.avatar,
    })),
    models: platform.models.list(),
    settings: {
      compaction: loadCompactionSettings(),
      values: resolveSettings().values,
    },
    statuses: platform.botStatuses(),
    dmConversationIds,
    schedules: platform.listScheduledTasks(),
    extensions: platform.extensionHost.listExtensions(),
    acpAgents: listAcpAgentsStatus(),
    defaultTimezone: resolveDefaultTimezone(),
  });
});

// ---------------------------------------------------------------- system
const SERVER_STARTED_AT = Date.now();
let cachedRepoCommit: string | undefined;

function resolveServerCommit(): string {
  const fromEnv = process.env.PI_BOT_COMMIT || process.env.GIT_COMMIT || process.env.COMMIT_SHA;
  if (fromEnv) return fromEnv;
  if (cachedRepoCommit !== undefined) return cachedRepoCommit;

  const repoRoot = findRepoRoot();
  let commit = 'unknown';
  try {
    const out = child_process.spawnSync(resolveGitExecutable(), ['rev-parse', '--short', 'HEAD'], {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: 2000,
      windowsHide: true,
    });
    if (out.status === 0 && out.stdout.trim()) {
      commit = out.stdout.trim();
    }
  } catch {
    // ignore
  }
  if (commit === 'unknown') {
    try {
      const commitFile = path.join(repoRoot, '.commit');
      if (fs.existsSync(commitFile)) {
        const text = fs.readFileSync(commitFile, 'utf8').trim();
        if (text) commit = text.slice(0, 7);
      }
    } catch {
      // ignore
    }
  }
  cachedRepoCommit = commit;
  return commit;
}

app.get('/api/system/version', (c) => {
  const dataDir = process.env.PI_BOT_DATA ?? path.join(os.homedir(), '.pi-bot');
  const port = Number(process.env.PI_BOT_PORT ?? 3210);
  const health = getHealthStatus();
  const commit = resolveServerCommit();

  return c.json({
    version: health.version,
    commit,
    nodeVersion: process.version,
    uptime: health.uptime,
    uptimeFormatted: formatUptime(health.uptime),
    dataDir: path.resolve(dataDir),
    platform: process.platform,
    arch: process.arch,
    pid: process.pid,
    port,
    startedAt: SERVER_STARTED_AT,
  });
});

// 走进程内缓存（成功 10min / 失败 60s）：这个接口每次回源都要 git fetch，见 `runtime/update-status.ts`。
// `?force=1`（或 `?refresh=1`）绕过缓存，只给关于页的「检查更新」按钮用。
app.get('/api/system/update-status', createUpdateStatusHandler(updateStatusCache));

// 完整历史更新说明：设置 → 关于页常驻展示全量版本历史（本地直读，不依赖 git fetch）。
registerSystemChangelog(app);
// 网页升级入口：实现在 `runUpgrade()`（与 CLI 共用），拒绝 / 备份 / 回滚都由它决定（P-h、G-3）。
registerSystemUpgrade(app);
// 卡住的行（G-31）：面板「设置 → 关于」与排查脚本读这一条；`refresh()` 走与 `/health` 同一个扫描器。
registerSystemStaleWork(app, { provider: () => staleWork.refresh() });

app.get('/api/models', (c) => c.json(platform.models.list()));

/**
 * 最近一次每日备份的结果（G-5）：`{ at, ok, note, includesUploads }`。**不返回绝对路径**（与 `/health`
 * 同一条口径），设置「数据」页只用它显示时间和结果。`at` 是最后一次**成功**的时间。
 */
app.get('/api/system/backup', (c) => {
  const state = maintenance.lastBackup();
  return c.json({
    at: state?.at ?? null,
    ok: state?.ok ?? null,
    attemptAt: state?.attemptAt ?? null,
    includesUploads: state?.includesUploads ?? null,
    uploadsOmittedReason: state?.uploadsOmittedReason ?? null,
    note: state?.note ?? null,
    retention: { keep: DAILY_KEEP, keepDays: DAILY_KEEP_DAYS },
  });
});

// ---------------------------------------------------------------- providers
registerProviders(app, platform);

// ---------------------------------------------------------------- mcp
registerMcp(app, platform);

// ---------------------------------------------------------------- acp
registerAcp(app, platform);

// ----------------------------------------------------------------- settings
registerSettings(app, platform);

// --------------------------------------------------------------------- bots
registerBots(app, platform);

// ------------------------------------------------------- bots 迁移（导出 / 导入）
// 启动清理（m7）：迁移包的 token 只活在进程内存里，重启后上一轮落在 `<data>/tmp/import/` 的包
// （解压前的会话明文）全是垃圾。显式放在启动序列里，而不是让 `registerBotTransfer()` 顺带删文件（NI-4）。
sweepTransferTmpOnStartup();
registerBotTransfer(app, platform);

// ----------------------------------------------------------- environments (SSH / pi-env)
registerEnvironments(app, platform);

// ---------------------------------------------------------------- templates
registerTemplates(app, platform);

// ------------------------------------------------------------------- skills
registerSkills(app, platform);

// --------------------------------------------------------- list groups
registerGroups(app, platform);


// ------------------------------------------------------------ editor (VS Code)
registerEditor(app, platform);

// ------------------------------------------------------------------ threads
registerThreads(app, platform);

// ---------------------------------------------------------------- trash
registerTrash(app, platform);

// -------------------------------------------------------------------- tasks
registerTasks(app, platform);

// ---------------------------------------------------------- work decisions
registerWorkDecisions(app, platform);

// ----------------------------------------------------------------- secrets
registerSecrets(app, platform);

// ------------------------------------------------------------------ swarms
registerSwarms(app, platform);

// ---------------------------------------------------------------- webhooks
registerWebhooks(app, platform);

// ------------------------------------------------------------------ feishu
registerFeishu(app, platform);

// --------------------------------------------------------- scheduled tasks
registerSchedules(app, platform);

// ---------------------------------------------------------------- approvals
registerApprovals(app, platform);

// -------------------------------------------------------------------- audit
registerAudit(app, platform);

// ------------------------------------------------------------------- memory
registerMemory(app, platform);

// ------------------------------------------------------------------ plugins
registerPlugins(app, platform);

// --------------------------------------------------------------- extensions
registerExtensions(app, platform);

// ----------------------------------------------------------- kernel plugins
registerKernelPlugins(app, platform);

// ------------------------------------------------------------------ desktop
const desktopService = new DesktopService();
registerDesktop(app, desktopService);

// 浏览器扩展：资产管理 HTTP 面（token 由 /api/auth/browser-pair 签发）；WS 中继在 listen 后 attach 到同一台 http server。
registerBrowserExt(app, { relay: platform.browserExt });

// 外部 MCP 接入：OAuth 2.1 授权服务器（/.well-known/*、/register、/oauth/*、/api/external-mcp/clients*）与 POST /mcp 资源服务端。
registerExternalMcp(app, platform);

// /api/security 属于设置屏，随 registerSettings 注册（src/routes/settings.ts）

// --------------------------------------------------------------------- SSE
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

      // Subscribe to EventBus BEFORE initial reads so ext_card / ext_state updates during the async read window
      // are buffered and replayed right after snapshot/delta (never dropped in the gap).
      unsubscribeEvents = platform.events.subscribe((event) => {
        if (closed) return;
        // Global events go to every subscriber: one connection per tab carries this conversation *and* the
        // rest-of-app facts, so a page never needs a second EventSource (D45).
        if (botId && 'botId' in event.data && event.data.botId !== botId) return;
        const projected = projectClientWorkEvent(event.type, event.data);
        if (initializing) {
          // Only buffer events whose **only** delivery path is this connection. `ext_card` / `ext_state` /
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
            event.type === 'ext_card' ||
            event.type === 'ext_state' ||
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
      transcript: Awaited<ReturnType<Platform['transcriptWindow']>>,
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
            if (!closed) {
              const cards = platform.extensionHost.db.listRecentCardsForConversation(conversationId);
              for (const card of cards) {
                if (closed) break;
                await send('ext_card', { card });
              }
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

app.route('/', createHealthRouter({ probes: healthProbes }));

app.use('/*', async (c, next) => {
  await next();
  const path = c.req.path;
  if (path.startsWith('/api/') || path === '/api' || path === '/health' || path === '/healthz') return;

  if (c.res && c.res.status < 400 && !c.res.headers.has('Cache-Control')) {
    if (path.startsWith('/assets/')) {
      c.res.headers.set('Cache-Control', 'public, max-age=31536000, immutable');
    } else {
      c.res.headers.set('Cache-Control', 'no-cache');
    }
  }
});
// 预压缩文件（`.gz` / `.br`）由 `web/scripts/precompress.mjs` 在 `vite build` 之后生成并校验，构建缺了就失败；
// 它跟着产物一起在临时目录里做好，再由 `web/scripts/build-public.mjs` 原子换进 `public/`（中途被打断也不会
// 留下半份前端）。
// 注意：这里找不到对应的预压缩文件时**静默回退到未压缩的原文件**、不报错（@hono/node-server 2.1.6
// dist/serve-static.mjs:100-113），按 Accept-Encoding 优先 br、其次 zstd、最后 gzip，命中时带 `Vary: Accept-Encoding`。
app.use('/*', serveStatic({ root: './public', precompressed: true }));

// 提示词自检（T-d，08-spec-prompt-move §2.7）：名单上的 `prompts/*.md` 必须都在、剥换行后非空，缺一个就抛。
// 挂在 listen 之前（不是 try/catch 后继续），`import './server.ts'` 的测试也会跑到；进程宁可非 0 起不来，
// 也不要带着一段空提示词安静地跑。
assertPrompts();

const port = DEFAULTS.port;
let httpServer: ReturnType<typeof serve> | undefined;
let desktopWs: DesktopWebSocketHandle | undefined;
let browserExtWsClose: (() => Promise<void>) | undefined;
// In-process tests import this module and drive `app.request()` directly; listening would try to bind the
// live instance's port. Production never sets this.
if (!process.env.PI_BOT_NO_SERVE) {
  httpServer = serve({ fetch: app.fetch, port }, () => {
    log.info(`listening on http://localhost:${port} (data: ${PATHS.data})`);
  });
  // Allow 500 MB streaming uploads over slower/remote links without Node's default 5-minute requestTimeout
  // cutting off `/api/bots/:id/uploads/stage`, while preserving the 5-minute body timeout for every other route.
  if ('requestTimeout' in httpServer) {
    httpServer.requestTimeout = 30 * 60 * 1000;
  }
  const DEFAULT_BODY_TIMEOUT_MS = 5 * 60 * 1000;
  const STAGE_UPLOAD_URL_RE = /^\/api\/bots\/[^/]+\/uploads\/stage(?:[?]|$)/;
  httpServer.on('request', (req, res) => {
    const method = (req.method ?? 'GET').toUpperCase();
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return;
    const url = req.url ?? '';
    if (method === 'POST' && STAGE_UPLOAD_URL_RE.test(url)) return;
    const timer = setTimeout(() => {
      if (!res.headersSent) {
        res.statusCode = 408;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: '请求体超时', code: 'request_timeout' }));
      }
      req.destroy();
    }, DEFAULT_BODY_TIMEOUT_MS);
    timer.unref?.();
    const clear = () => clearTimeout(timer);
    req.once('end', clear);
    req.once('close', clear);
    res.once('close', clear);
  });
  desktopWs = attachDesktopWebSocket(httpServer, desktopService, {
    allowedHosts: extraAllowedHosts,
    allowedOrigins,
  });
  browserExtWsClose = platform.browserExt.attach(httpServer);
}

export { app, platform, maintenance, desktopService };

const stopAll = async () => {
  maintenance.stop();
  staleWork.stop();
  alarmAudit.stop();
  httpServer?.close();
  await desktopWs?.close();
  await browserExtWsClose?.();
  (httpServer as { closeIdleConnections?: () => void } | undefined)?.closeIdleConnections?.();
  await desktopService.stop();
  await platform.stop();
};
const gracefulShutdown = createGracefulShutdown({ stop: stopAll, logger: log });
process.on('SIGINT', () => void gracefulShutdown.trigger('SIGINT'));
process.on('SIGTERM', () => void gracefulShutdown.trigger('SIGTERM'));

// ------------------------------------------------------------ crash visibility (G-6, D152)
installCrashHandlers({ stop: stopAll, logger: log });
