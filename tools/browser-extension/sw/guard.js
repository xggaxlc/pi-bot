// // 文件选择口守卫：click 前布防一次性捕获拦截，派发后恢复，防止原生文件选择框被触发。
// 依赖（调用时）：runtime 的注入/帧消息通道。拦截语义与布防窗口见 content/file-guard-main.js。

async function injectFileGuardIntoFrame(tabId, frameId) {
  const target = typeof frameId === 'number' ? { tabId, frameIds: [frameId] } : { tabId };
  try {
    await chrome.scripting.executeScript({ target, files: ['lib/logic-fields.js', 'lib/logic-snapshot.js', 'lib/logic-interact.js', 'lib/logic.js', 'content.js'] });
    await chrome.scripting.executeScript({ target, world: 'MAIN', files: ['content/file-guard-main.js'] });
    return true;
  } catch {
    return false;
  }
}

async function armFileChooserGuardForTab(tabId, primaryFrameId, fallbackUrl) {
  const primary = typeof primaryFrameId === 'number' ? primaryFrameId : 0;
  const armedFrameIds = [];
  let primaryReply = await sendFrameMessage(tabId, primary, { type: 'pibext:arm-file-guard', ttlMs: 3000 }, 1500);
  if (!primaryReply || !primaryReply.armed) {
    const injected = await injectFileGuardIntoFrame(tabId, primary);
    if (injected) {
      primaryReply = await sendFrameMessage(tabId, primary, { type: 'pibext:arm-file-guard', ttlMs: 3000 }, 1500);
    }
  }
  if (primaryReply && primaryReply.armed) armedFrameIds.push(primary);
  const framesList = await listTabFrames(tabId, fallbackUrl);
  const others = framesList
    .map((f) => f.frameId)
    .filter((fid) => fid !== primary)
    .slice(0, 11);
  if (others.length) {
    const replies = await Promise.all(
      others.map(async (fid) => {
        const r = await sendFrameMessage(tabId, fid, { type: 'pibext:arm-file-guard', ttlMs: 3000 }, 600);
        return r && r.armed ? fid : null;
      }),
    );
    for (const fid of replies) {
      if (typeof fid === 'number') armedFrameIds.push(fid);
    }
  }
  return armedFrameIds;
}

async function disarmFileChooserGuardForTab(tabId, frameIds) {
  if (!Array.isArray(frameIds) || frameIds.length === 0) {
    return { ok: true, intercepted: false, hit: null };
  }
  const replies = await Promise.all(
    frameIds.map((fid) => sendFrameMessage(tabId, fid, { type: 'pibext:disarm-file-guard' }, 800)),
  );
  for (let i = 0; i < replies.length; i += 1) {
    const r = replies[i];
    if (r && r.intercepted && r.hit) return { ...r, frameId: frameIds[i] };
  }
  return { ok: true, intercepted: false, hit: null };
}

async function uploadToCapturedFileInput(tabId, frameId, captureId, captureWorld, fileData) {
  return sendFrameMessage(
    tabId,
    typeof frameId === 'number' ? frameId : 0,
    { type: 'pibext:upload-captured', captureId, captureWorld, fileData },
    10000,
  );
}

// oxlint：以下符号由 sw.js 经 importScripts 引入的其它模块（或注入页面的调用方）跨文件使用，
// 单文件分析看不到引用；这里显式引用一次，仅为消除 no-unused-vars 误报，不改变行为。
void [armFileChooserGuardForTab, disarmFileChooserGuardForTab, uploadToCapturedFileInput];
