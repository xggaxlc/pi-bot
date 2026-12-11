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

async function handleCommand(cmd) {
  const task = { tool: cmd.tool, tabId: null, frameId: null, cancelled: false, startedAt: Date.now() };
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
}

// ------------------------------------------------------------------ connection
