import { createLogger } from '../log.js';

const log = createLogger('alarm-audit');

/**
 * 定时任务闹钟自检的周期（S-d 收尾 / D175 的补完）。
 *
 * 一只启用的计划本该有一只在睡的 `app.routine`；它要是没了（崩溃在「建任务」与「写缓存列」之间、harness 重开、
 * 人或旧版本 abort 掉），`enabled=1` + `next_run_at` 在未来 + 没有活着的闹钟，中间每一档都静默漏掉，只有下一次
 * 进程启动才认领回来。半分钟一轮：这种漂移不是秒级事件，一轮也只读一次 harness。
 */
export const ALARM_AUDIT_INTERVAL_MS = 30_000;
/**
 * 第一轮晚一点：启动时 harness 刚 resume，别和 `ensureRoutines()` 的认领抢。
 *
 * 这是**健康巡检**的节拍，不是定时任务的时钟：D175 之后叫醒完全靠每只计划自己的 `app.routine`，`scheduler.ts` 里
 * 一个进程定时器都没有（`test/routine-durable.test.ts` 的 E 用例钉着这一条）。所以这个循环放在这里，
 * 与 G-31 的 `StaleWorkMonitor` 同一个形状：判据在别处，这里只负责「隔一会儿问一次」。
 */
export const ALARM_AUDIT_FIRST_DELAY_MS = 3_000;

export interface AlarmAuditLoopOptions {
  /** 跑一轮自检并把结果存到自己快照里的那个函数（`SchedulerService.auditAlarms()`）。 */
  collect: () => Promise<unknown>;
  intervalMs?: number;
  firstDelayMs?: number;
  logger?: Pick<typeof log, 'warn'>;
}

export interface AlarmAuditLoop {
  /** 停掉：不 abort 任何 `app.routine`（那些任务就是要跨重启活下来的）。 */
  stop(): void;
}

/**
 * 只 arm 一个 `unref()` 的定时器（与 `StaleWorkMonitor` 同一思路）：不挡监听，也不挡进程退出。
 *
 * 一轮失败（`inspect()` 读不到 / 库锁）只记一行日志然后照常排下一轮：自检本身不能把服务拖坏；读不到的那批
 * 会由 `auditAlarms()` 计进 `unknown`，不会折成「没有闹钟」。
 */
export function startAlarmAuditLoop(options: AlarmAuditLoopOptions): AlarmAuditLoop {
  const collect = options.collect;
  const intervalMs = options.intervalMs ?? ALARM_AUDIT_INTERVAL_MS;
  const firstDelayMs = options.firstDelayMs ?? ALARM_AUDIT_FIRST_DELAY_MS;
  const logger = options.logger ?? log;
  let timer: NodeJS.Timeout | null = null;
  let stopped = false;

  const arm = (delayMs: number): void => {
    if (stopped) return;
    timer = setTimeout(() => {
      timer = null;
      void collect()
        .catch((error) => logger.warn('auditing routine alarms failed', error))
        .finally(() => arm(intervalMs));
    }, delayMs);
    timer.unref?.();
  };

  arm(firstDelayMs);
  return {
    stop(): void {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}
