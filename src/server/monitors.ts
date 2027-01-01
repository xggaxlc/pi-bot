import { BOT_DB_SCHEMA_VERSION } from '../db.js';
import { schedulesSection, staleWorkSection, type HealthDbCheck, type HealthProbes } from '../health.js';
import { startAlarmAuditLoop } from '../runtime/alarm-audit.js';
import { MaintenanceService } from '../runtime/maintenance.js';
import { migrationStatus } from '../runtime/migration-status.js';
import type { Platform } from '../runtime/platform.js';
import { StaleWorkMonitor } from '../runtime/stale-work.js';

export interface ServerMonitors {
  readonly maintenance: MaintenanceService;
  readonly staleWork: StaleWorkMonitor;
  readonly alarmAudit: ReturnType<typeof startAlarmAuditLoop>;
  readonly healthProbes: HealthProbes;
  stop(): void;
}

/**
 * 启动每日备份、卡住行扫描、闹钟自检后台监控，并构造 `/health` 探针数据源。
 * 均只 arm `unref()` 定时器，不阻塞端口监听。
 */
export function startServerMonitors(platform: Platform): ServerMonitors {
  // 每日备份与回收站保留（G-5，D152）。在 platform 就绪之后启动，但不挡监听。
  const maintenance = new MaintenanceService({
    botIds: () => platform.store.listBots().map((bot) => bot.id),
    workItemRetention: () => platform.applyWorkItemRetention(),
    uploadsRetention: () => platform.applyUploadsRetention(),
    botRetention: (entries) => platform.applyTrashRetention(entries),
    telemetryRetention: () => platform.telemetryDb.pruneRetention(),
    backgroundJobRetention: () => platform.backgroundJobs.pruneFinished(),
  });
  maintenance.start();

  // 「卡住的行」扫描（G-31）：每分钟扫一轮（第一轮在 5s 后），快照给 `/health`。
  const staleWork = new StaleWorkMonitor({ collect: () => platform.staleRunningWork() });
  staleWork.start();

  // 闹钟自检（S-d 收尾 / D175）：`/health.schedules` 只读它的内存快照。
  const alarmAudit = startAlarmAuditLoop({ collect: () => platform.scheduler.auditAlarms() });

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
    schedules: () => schedulesSection(platform.scheduler.alarmHealth()),
    backup: () => {
      const state = maintenance.lastBackup();
      return { at: state?.at ?? null, ok: state?.ok ?? null, note: state?.note };
    },
  };

  return {
    maintenance,
    staleWork,
    alarmAudit,
    healthProbes,
    stop() {
      maintenance.stop();
      staleWork.stop();
      alarmAudit.stop();
    },
  };
}
