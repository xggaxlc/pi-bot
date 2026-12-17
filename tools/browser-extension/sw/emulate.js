// // 设备模拟（第 17 个工具 browser_emulate）：CDP `Emulation.*` 覆盖视口 / DPR / 触摸 / UA。
// 职责边界：只改渲染与客户端能力上报，**不碰页面数据、不发请求**，所以不进写操作审批。
// 依赖（调用时）：state（extError）、cdp（引用计数会话 + 断连钩子）、groups（作用域目标页）、
// runtime（runInPage 回读）、logic（EMU 纯逻辑：参数校验与命令序列）。
// 关键约束：
//   - 会话：override 只在调试会话存活期间有效，所以这里**常驻**持有 `emulate` 这个 owner；
//     同一条标签页上只持有一份（连续换预设不重复计数），reset / tab 关闭 / 调试通道断开
//     （用户开 DevTools、急停）时释放，Chrome 随之丢弃 override。
//   - 隔离：模型传的 tabId 必须属于本对话标签组（resolveTargetTab 同一套校验），不改用户自己的页面。
//   - 只读：命令只来自 lib/logic.js 的 emulateNextState（clear/setDeviceMetrics/touch/UA），没有 Runtime.evaluate。

const EMULATE_CDP_OWNER = 'emulate';
/** tabId -> { device, label, width, height, deviceScaleFactor, mobile, orientation, userAgent, cleanupPending? } */
const emulateStore = new Map();
/**
 * 已持有「常驻模拟」租约的标签页。
 * 模拟要靠一条活着的调试会话才能生效；同一条标签页上的连续模拟命令是**同一份**常驻持有，
 * 不能每来一条命令就 cdpAcquire 一次（那样 reset 只 release 一次，计数永远剩一条、会话永久附着，#843）。
 * 临时并发操作（点击/截图等 'input' owner）仍然各自计数，两边互不影响。
 */
const emulateHeldTabs = new Set();

function emulateStateOf(tabId) {
  return emulateStore.get(tabId) || null;
}

/** 会话消失（tab 关闭 / DevTools 抢走调试通道 / 急停）：Chrome 已随会话丢弃 override，这里只清本地记录。 */
function emulateForgetTab(tabId) {
  emulateStore.delete(tabId);
  emulateHeldTabs.delete(tabId);
}

/** 取常驻模拟租约（已持有就不重复计数）；失败时向上抛，由调用方决定回执。 */
async function emulateAcquireResident(tabId) {
  if (emulateHeldTabs.has(tabId)) return;
  await cdpAcquire(tabId, EMULATE_CDP_OWNER);
  emulateHeldTabs.add(tabId);
}

/** 释放常驻模拟租约（只释放这一份；没持有过就是空操作）。
 *  顺序要紧：**先 release 成功、再从集合里删记录**。反过来的话 cdpRelease 抛错时集合里已经没它了，
 *  下次 reset 不再释放 → 调试会话永久留着一条附着。失败时保留记录，下次 reset 会重试。 */
async function emulateReleaseResident(tabId) {
  if (!emulateHeldTabs.has(tabId)) return;
  try {
    await cdpRelease(tabId, EMULATE_CDP_OWNER);
  } catch (e) {
    const detail = e && e.message ? String(e.message) : String(e);
    throw extError(
      'emulate_release_failed',
      `设备模拟的调试会话没释放成功（${detail}）：已保留记录，再调一次 reset:true 会重试释放。`,
    );
  }
  emulateHeldTabs.delete(tabId);
}

/** 回读页面真实生效值：注入一个固定的小函数（不是任意 JS），失败就返回 null 由上层如实说「没回读到」。 */
async function emulateProbe(tabId) {
  try {
    const probe = await runInPage(tabId, pibextEmulateProbePage, null);
    return probe && typeof probe === 'object' ? probe : null;
  } catch {
    return null;
  }
}

/**
 * 等回读稳定再返回：`clearDeviceMetricsOverride` 对桌面尺寸是**下一帧**才生效
 * （实测清完立刻读仍是旧宽度，约 300–500ms 后才回真实视口），直接读会把旧尺寸写进回执。
 */
async function emulateProbeSettled(tabId) {
  let prev = await emulateProbe(tabId);
  for (let i = 0; i < 8; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 120));
    const next = await emulateProbe(tabId);
    if (
      next &&
      prev &&
      next.innerWidth === prev.innerWidth &&
      next.innerHeight === prev.innerHeight &&
      next.devicePixelRatio === prev.devicePixelRatio
    ) {
      return next;
    }
    prev = next || prev;
  }
  return prev;
}

async function emulateRunCommands(tabId, commands) {
  for (const cmd of commands) {
    await cdpSend(tabId, cmd.method, cmd.params);
  }
}

/** 下发失败时把半套 override 擦干净：半开状态（尺寸改了、触摸没改）比不模拟更坑。 */
async function emulateRollback(tabId, state) {
  const plan = L.emulateNextState(state, null);
  for (const cmd of plan.commands) {
    await cdpSend(tabId, cmd.method, cmd.params).catch(() => undefined);
  }
  emulateStore.delete(tabId);
  // 回滚路径：释放失败不能盖住上面真正的失败原因（原错误在调用方继续 throw）。
  await emulateReleaseResident(tabId).catch(() => undefined);
}

async function cmdEmulate(params) {
  const normalized = L.normalizeEmulateParams(params);
  if (!normalized.ok) throw extError('bad_emulate', normalized.message);
  const tab = await resolveTargetTab(params);
  const tabId = tab.id;
  const prev = emulateStateOf(tabId);

  if (normalized.reset) {
    // 幂等：没在模拟时也允许调用（不报错、不白占调试通道），只把本地记录清掉并回读真实视口。
    if (prev) {
      const plan = L.emulateNextState(prev, null);
      try {
        await emulateRunCommands(tabId, plan.commands);
      } catch (e) {
        // 清理失败：保留记录（标记待清理）+ 保留常驻会话，下一次 reset 会重试整串清理命令。
        // 绝不能按「已清除」回执（#836）——否则本地记录没了，后续 UA/触摸清理永远不会再试。
        const detail = e && e.message ? String(e.message) : String(e);
        emulateStore.set(tabId, { ...prev, cleanupPending: true });
        throw extError(
          'emulate_cleanup_failed',
          `设备模拟只清理了一部分（${detail}）：已保留待清理状态、调试会话没有断开。` +
            '可以再次用 reset:true 重试；清理成功前不会报告已还原。',
        );
      }
      emulateStore.delete(tabId);
    }
    // 顺序要紧：**先等回读稳定再释放会话**（clear 生效要等下一帧，先 detach 页面就卡在旧视口）。
    const probe = await emulateProbeSettled(tabId);
    await emulateReleaseResident(tabId);
    // Chrome 对**后台标签页**不会立刻重排：override 已经清掉，但页面 JS 里还是旧尺寸，
    // 直到这个标签页被切到前台才按真实窗口重排（实测 clear/bringToFront 对照）。如实标注，别当成已恢复。
    const stillOld =
      !!prev &&
      !!probe &&
      probe.innerWidth === prev.width &&
      probe.innerHeight === prev.height &&
      tab.active === false;
    return { emulated: false, reset: true, tabId, previous: prev, probe, probePending: stillOld };
  }

  await emulateAcquireResident(tabId);
  const plan = L.emulateNextState(prev, normalized.spec);
  try {
    await emulateRunCommands(tabId, plan.commands);
  } catch (e) {
    await emulateRollback(tabId, plan.state);
    throw e;
  }
  emulateStore.set(tabId, plan.state);
  const probe = await emulateProbeSettled(tabId);
  return { emulated: true, reset: false, tabId, spec: plan.state, previous: prev, probe };
}

/** 标签页被关掉时清记录（sw.js 的 onRemoved 调；调试通道断开还有 onCdpDetach 兜一层）。 */
function emulateOnTabRemoved(tabId) {
  emulateForgetTab(tabId);
}

onCdpDetach((tabId) => emulateForgetTab(tabId));

// oxlint：以下符号由 sw.js 经 importScripts 引入的其它模块（或注入页面的调用方）跨文件使用，
// 单文件分析看不到引用；这里显式引用一次，仅为消除 no-unused-vars 误报，不改变行为。
void [cmdEmulate, emulateOnTabRemoved];
