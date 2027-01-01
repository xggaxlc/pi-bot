import child_process from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Hono } from 'hono';
import { serveStatic } from '@hono/node-server/serve-static';
import { PATHS } from '../config.js';
import { readBackupRetentionCounts } from '../domain/settings.js';
import { createHealthRouter, getHealthStatus } from '../health.js';
import { resolveGitExecutable } from '../ops/git-executable.js';
import { registerAcp } from '../routes/acp.js';
import { registerApprovals } from '../routes/approvals.js';
import { registerAudit } from '../routes/audit.js';
import { canViewHealthDetails, registerAuth, type createLoginRateLimiter } from '../routes/auth.js';
import { registerBackups } from '../routes/backups.js';
import { registerBotTransfer } from '../routes/bot-transfer.js';
import { registerBots } from '../routes/bots.js';
import { registerBrowserExt } from '../routes/browser-ext.js';
import { registerEditor } from '../routes/editor.js';
import { registerEnvironments } from '../routes/environments.js';
import { registerEvents } from '../routes/events.js';
import { registerExternalMcp } from '../routes/external-mcp.js';
import { registerGroups } from '../routes/groups.js';
import { registerKernelPlugins } from '../routes/kernel-plugins.js';
import { registerMcp } from '../routes/mcp.js';
import { registerMemory } from '../routes/memory.js';
import { registerPlugins } from '../routes/plugins.js';
import { registerProviderAuth } from '../routes/provider-auth.js';
import { registerProviders } from '../routes/providers.js';
import { registerSchedules } from '../routes/schedules.js';
import { registerSecrets } from '../routes/secrets.js';
import { registerSettings } from '../routes/settings.js';
import { registerSkills } from '../routes/skills.js';
import { registerSwarms } from '../routes/swarms.js';
import { registerSystemChangelog } from '../routes/system-changelog.js';
import { registerSystemStaleWork } from '../routes/system-stale.js';
import { registerSystemUpgrade } from '../routes/system-upgrade.js';
import { registerTasks } from '../routes/tasks.js';
import { registerTemplates } from '../routes/templates.js';
import { registerThreads } from '../routes/threads.js';
import { registerTrash } from '../routes/trash.js';
import { registerWorkDecisions } from '../routes/work-decisions.js';
import { activeImportBackupCount } from '../runtime/backup-activity.js';
import { sweepTransferTmpOnStartup } from '../runtime/bot-transfer-import.js';
import type { Platform } from '../runtime/platform.js';
import { createUpdateStatusHandler, updateStatusCache } from '../runtime/update-status.js';
import { findRepoRoot, formatUptime } from '../util/runtime-info.js';
import { registerBootstrapRoute } from './bootstrap-route.js';
import type { ServerMonitors } from './monitors.js';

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

export interface ServerRoutesOptions {
  readonly platform: Platform;
  readonly monitors: ServerMonitors;
  readonly authRateLimiter: ReturnType<typeof createLoginRateLimiter>;
}

/** 注册所有 HTTP 路由、`/health` 与静态资源服务。 */
export function registerServerRoutes(app: Hono, options: ServerRoutesOptions): void {
  const { platform, monitors, authRateLimiter } = options;
  const { maintenance, staleWork, healthProbes } = monitors;

  registerAuth(app, {
    rateLimiter: authRateLimiter,
    browserPair: (instanceId, label, baseLabel) =>
      platform.browserExt.issueBrowserLoginToken(instanceId, label, baseLabel),
  });
  registerProviderAuth(app, platform.models);
  registerBootstrapRoute(app, platform);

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

  app.get('/api/system/update-status', createUpdateStatusHandler(updateStatusCache));
  registerSystemChangelog(app);
  registerSystemUpgrade(app);
  registerSystemStaleWork(app, { provider: () => staleWork.refresh() });
  app.get('/api/models', (c) => c.json(platform.models.list()));

  app.get('/api/system/backup', (c) => {
    const state = maintenance.lastBackup();
    return c.json({
      at: state?.at ?? null,
      ok: state?.ok ?? null,
      attemptAt: state?.attemptAt ?? null,
      includesUploads: state?.includesUploads ?? null,
      uploadsOmittedReason: state?.uploadsOmittedReason ?? null,
      note: state?.note ?? null,
      errorCode: state?.errorCode ?? null,
      space: state?.space ?? null,
      retention: { keep: readBackupRetentionCounts(PATHS.data).dailyKeep },
    });
  });

  registerBackups(app, {
    dataDir: PATHS.data,
    isBackupRunning: () => maintenance.isRunning() || activeImportBackupCount() > 0,
  });

  registerProviders(app, platform);
  registerMcp(app, platform);
  registerAcp(app, platform);
  registerSettings(app, platform);
  registerBots(app, platform);

  // 启动清理（m7）：重启后清理上一轮落在 `<data>/tmp/import/` 的迁移包。
  sweepTransferTmpOnStartup();
  registerBotTransfer(app, platform);
  registerEnvironments(app, platform);
  registerTemplates(app, platform);
  registerSkills(app, platform);
  registerGroups(app, platform);
  registerEditor(app, platform);
  registerThreads(app, platform);
  registerTrash(app, platform);
  registerTasks(app, platform);
  registerWorkDecisions(app, platform);
  registerSecrets(app, platform);
  registerSwarms(app, platform);
  registerSchedules(app, platform);
  registerApprovals(app, platform);
  registerAudit(app, platform);
  registerMemory(app, platform);
  registerPlugins(app, platform);
  registerKernelPlugins(app, platform);
  registerBrowserExt(app, { relay: platform.browserExt });
  registerExternalMcp(app, platform, { auth: { rateLimiter: authRateLimiter } });

  registerEvents(app, platform);

  app.route(
    '/',
    createHealthRouter({
      probes: healthProbes,
      canViewDetails: (c) => canViewHealthDetails(c, { rateLimiter: authRateLimiter }),
    }),
  );

  app.use('/*', async (c, next) => {
    await next();
    const reqPath = c.req.path;
    if (reqPath.startsWith('/api/') || reqPath === '/api' || reqPath === '/health' || reqPath === '/healthz') return;
    if (c.res && c.res.status < 400 && !c.res.headers.has('Cache-Control')) {
      if (reqPath.startsWith('/assets/')) {
        c.res.headers.set('Cache-Control', 'public, max-age=31536000, immutable');
      } else {
        c.res.headers.set('Cache-Control', 'no-cache');
      }
    }
  });
  app.use('/*', serveStatic({ root: './public', precompressed: true }));
}
