// // 任务状态机：当前浏览器任务登记、取消检查与可取消睡眠、急停（stopCurrentBrowserTask）、
// 命令分发入口 handleCommand。依赖（调用时）：runtime、cursor（取消时清理光标）。

function throwIfCancelled(task) {
  if (task && task.cancelled) throw extError('cancelled', '操作已停止。');
}

async function sleepCancellable(ms) {
  const endAt = Date.now() + Math.max(0, ms || 0);
  for (;;) {
    if (currentTask && currentTask.cancelled) throw extError('cancelled', '操作已停止。');
    const left = endAt - Date.now();
    if (left <= 0) return;
    await new Promise((r) => setTimeout(r, Math.min(25, left)));
  }
}

async function stopCurrentBrowserTask() {
  const task = currentTask;
  // 排队中的命令一并作废：急停之后不该再接着跑积压的命令。
  cancelQueuedCommands('stopped');
  if (!task) return { stopped: false };
  task.cancelled = true;
  if (typeof task.tabId === 'number') {
    // 急停：不管还有几个使用者，直接断开调试通道（抓包会话也因此结束）。
    await cdpForceDetach(task.tabId).catch(() => {});
    try {
      await runInPage(task.tabId, pibextCursorCleanupPage, { mode: 'all' }, typeof task.frameId === 'number' ? task.frameId : undefined);
    } catch {
      // ignore
    }
  }
  return { stopped: true, tool: task.tool };
}

// ------------------------------------------------------------------ 命令串行

// 同一时刻只允许一条命令在执行（队列按到达顺序跑）。
// 为什么必须串行：① currentTask 是单例，后到的命令会覆盖前一条的取消/标签页上下文；
// ② 调试通道按 owner 复用，两条 ''input'' 命令重叠时，先结束的那条会把另一条还在用的会话 detach 掉。
// 排队不是拒绝：后来的命令等前一条跑完就执行；但排队期间被急停/断连作废的命令，出队时直接返回 cancelled，不执行。
let commandChain = Promise.resolve();
/** 已入队、还没轮到执行的命令：急停/断连时在这里打上作废标记。 */
const queuedCommands = new Set();

/** 作废所有排队中的命令（急停 / 断连），返回作废条数。已经在跑的那条不受影响。 */
function cancelQueuedCommands(reason) {
  let count = 0;
  for (const task of queuedCommands) {
    task.cancelled = true;
    task.cancelReason = String(reason || 'cancelled');
    count += 1;
  }
  queuedCommands.clear();
  return count;
}

function enqueueCommand(run) {
  // 前一条失败也要继续排队：否则一次报错会把后面所有命令永久卡住。
  const next = commandChain.then(run, run);
  commandChain = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

/**
 * 平台下发的回执期限 → 本地时钟上的截止时刻。
 * 平台随命令下发 `sentAt` / `deadlineAt`（都是平台时钟）：两者之差就是预算时长，
 * 跟两端时钟是否同步无关；收到命令的那一刻按本地时钟换算成截止时刻。
 * 老平台不带这两个字段时返回 null（不做排队作废，保持原有行为）。
 * 只有 `deadlineAt` 没有 `sentAt` 也返回 null：那是平台的**绝对**时间，拿它跟本地 `Date.now()` 比
 * 相当于要求两端时钟同步，偏差一大就把排着队的命令误杀。宁可失效（提前执行）也不误杀。
 */
function commandDeadlineAt(cmd) {
  if (!cmd || typeof cmd.deadlineAt !== 'number' || !Number.isFinite(cmd.deadlineAt)) return null;
  const sentAt = cmd.sentAt;
  if (typeof sentAt !== 'number' || !Number.isFinite(sentAt)) return null;
  const budget = cmd.deadlineAt - sentAt;
  if (!(budget > 0)) return null;
  return Date.now() + budget;
}

/** 排队等过了回执期限：直接作废，一行命令都不执行。 */
function queuedTimeoutError(tool) {
  return extError(
    'queued_timeout',
    `排队超时：${tool} 还没开始执行就超过了回执期限（前面的命令一直占着队列），已作废、不会执行。` +
      '可以重试；如果前一条命令还在跑，先等它结束。',
  );
}

/** 命令分发入口：先排队，轮到了才认领 currentTask 并执行。 */
async function handleCommand(cmd) {
  const task = {
    tool: cmd.tool,
    tabId: null,
    frameId: null,
    cancelled: false,
    startedAt: Date.now(),
    // 收到命令时就把期限换算成本地时刻：排队期间平台可能已经按超时放弃等回执，出队时不能再执行。
    deadlineAt: commandDeadlineAt(cmd),
  };
  queuedCommands.add(task);
  return enqueueCommand(async () => {
    queuedCommands.delete(task);
    if (task.cancelled) {
      throw extError(
        'cancelled',
        task.cancelReason === 'disconnected' ? '连接已断开，排队中的操作没有执行。' : '操作已停止。',
      );
    }
    // 排队等到期：平台早已按 timeout 回执了，这时再执行只会白改页面（而且结果也送不回去）。
    if (task.deadlineAt != null && Date.now() > task.deadlineAt) {
      throw queuedTimeoutError(cmd.tool);
    }
    // 出队才开始算「当前任务」：排队期间它还没碰任何页面。
    task.startedAt = Date.now();
    currentTask = task;
    const run = async () => {
      const params = cmd.params || {};
      switch (cmd.tool) {
        case 'snapshot': return cmdSnapshot(params);
        case 'find': return cmdFind(params);
        case 'select': return cmdSelect(params);
        case 'click': return cmdClick(params);
        case 'press': return cmdPress(params);
        case 'hover': return cmdHover(params);
        case 'wait': return cmdWait(params);
        case 'act': return cmdAct(params);
        case 'fill': return cmdFill(params);
        case 'upload': return cmdUpload(params);
        case 'read': return cmdRead(params);
        case 'scroll': return cmdScroll(params);
        case 'navigate': return cmdNavigate(params);
        case 'close': return cmdClose(params);
        case 'screenshot': return cmdScreenshot(params);
        // 设备模拟（只读：只改渲染与客户端能力上报，不动页面数据）。命令名与平台侧 wire 的 tool 名一致。
        case 'emulate': return cmdEmulate(params);
        // 页面内执行脚本（高危；开关与审批都在平台侧，这里只执行并回传）。命令名与平台侧 wire 的 tool 名一致。
        case 'eval': return cmdEval(params);
        // 抓请求（只读）：列表 / 详情 / 导出 HAR。命令名与平台侧 wire 的 tool 名一致。
        case 'network': return cmdNetwork(params);
        case 'networkDetail': return cmdNetworkDetail(params);
        case 'har': return cmdHar(params);
        default: throw extError('unknown_tool', `未知命令：${cmd.tool}`);
      }
    };
    try {
      return await run();
    } finally {
      if (currentTask === task) currentTask = null;
    }
  });
}

// ------------------------------------------------------------------ connection

// oxlint：以下符号由 sw.js 经 importScripts 引入的其它模块（或注入页面的调用方）跨文件使用，
// 单文件分析看不到引用；这里显式引用一次，仅为消除 no-unused-vars 误报，不改变行为。
void [throwIfCancelled, sleepCancellable, stopCurrentBrowserTask, handleCommand];
