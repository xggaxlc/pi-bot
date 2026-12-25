// SW 共享状态与常量（单一定义点）：storage 键、任务状态、连接状态变量，以及 session 记录的读写。
// 为什么集中在这里：这些 const/let 被多个模块的函数跨文件读写（currentTask 由 task 分发写入、
// 各命令读取），声明必须唯一且在其他模块执行前初始化，避免 TDZ 与双份状态；
// 其余模块只引用、不重新声明。L 为 lib/logic.js 的纯逻辑入口（须先于本文件加载）。
// session 记录（pibot:uidmap:* / pibot:uidgen:* / pibot:console:*）也在这里：键与会话状态同源，
// 读改写成对出现，写（含删）一律经 withStorageWrite 按同一个键排队；别的模块直接调
// chrome.storage.session.set/remove 就绕过了队列，两次操作交错时后写覆盖先写（丢世代号 / 丢 uid /
// 丢错误条目）。uid 表（uidmap）与世代计数器（uidgen）是同一份状态的两半，都在 uidmap 键的队列里改。

const L = globalThis.BrowserExtLogic;
const SESSION_GROUP_KEY = 'pibot:groupId';
const SESSION_WORK_TAB_KEY = 'pibot:workTab';
const SESSION_WORK_TABS_KEY = 'pibot:workTabs';
const SESSION_SCOPE_GROUPS_KEY = 'pibot:scopeGroups';
const NO_WORK_TAB_MESSAGE =
  '还没有工作标签页：直接用 browser_navigate 打开网址即可（扩展会自动为本对话新建工作标签页并归组）。';
const uidmapKey = (tabId) => `pibot:uidmap:${tabId}`;
const uidgenKey = (tabId) => `pibot:uidgen:${tabId}`;
const filecapKey = (tabId) => `pibot:filecap:${tabId}`;
const consoleKey = (tabId) => `pibot:console:${tabId}`;
// 必须与 content.js、content/file-guard-main.js 中的同名常量保持同步。
const FILE_CAPTURE_TTL_MS = 5 * 60 * 1000;
const FILE_CAPTURE_MAX = 8;
const LOCAL_SERVER_URL_KEY = 'pibot:serverUrl';
const LOCAL_WS_URL_KEY = 'pibot:wsUrl';
const LOCAL_TOKEN_KEY = 'pibot:token';
const LOCAL_INSTANCE_ID_KEY = 'pibot:instanceId';
// 上次同步成功的浏览器名称：弹窗预填「上次名字」，pair 时作为 baseLabel 传给服务端。
const LOCAL_BROWSER_LABEL_KEY = 'pibot:browserLabel';

// ------------------------------------------------------------------ helpers

function extError(code, message) {
  const err = new Error(message);
  err.extCode = code;
  return err;
}

// 同一 storage 键的「读-改-写」必须排队：chrome.storage 没有 CAS，两个对话同时保存工作页时
// 会各自读到同一份旧映射再整体写回，后写者覆盖先写者（#824 丢绑定）。这里按 key 串行化，
// 跨 key 仍可并行；队列只在本 SW 实例内有效（MV3 随时可能回收，属尽力而为），但每次进临界区
// 都重新读取最新值，所以回收重启后也不会拿旧快照覆盖别人已经落盘的数据。
const storageWriteQueues = new Map();

function withStorageWrite(key, fn) {
  const prev = storageWriteQueues.get(key) || Promise.resolve();
  // 前一次失败也要继续排队：否则一次 storage 异常会把后面的更新永久卡住。
  const run = prev.then(fn, fn);
  const tail = run.then(
    () => {},
    () => {},
  );
  storageWriteQueues.set(key, tail);
  tail.then(() => {
    if (storageWriteQueues.get(key) === tail) storageWriteQueues.delete(key);
  });
  return run;
}

// 删除也必须排在同一个键的队列里：直接 chrome.storage.session.remove 会和进行中的 set 交错，
// 结果可能是「删完又被写回」（导航后拿到上一页的 uid 映射）。
function withStorageRemove(key) {
  return withStorageWrite(key, async () => {
    try {
      await chrome.storage.session.remove(key);
      return true;
    } catch {
      return false;
    }
  });
}

// ------------------------------------------------------------------ session 记录读写

// uid 映射（pibot:uidmap:<tabId>）：快照/查找落盘的 {uids, anchors, generation, fingerprints}。
async function readUidMapRecord(tabId) {
  const key = uidmapKey(tabId);
  try {
    const stored = (await chrome.storage.session.get(key))[key];
    return stored && typeof stored === 'object' ? stored : null;
  } catch {
    return null;
  }
}

// 裸写：只给「已经持有该键写队列」的 persistUidMap 内部用。别处一律走 persistUidMap ——
// 在队列外面读旧记录、算世代、再写回，会让两次交错的快照拿到同一个世代号（见 persistUidMap）。
async function setUidMapRecordUnlocked(tabId, record) {
  try {
    await chrome.storage.session.set({ [uidmapKey(tabId)]: record });
    return true;
  } catch {
    return false;
  }
}

// 世代计数器（pibot:uidgen:<tabId>）：本标签页当前文档的世代号（= 已发放的最高世代）。
// 为什么单独存一条：uid 表在导航时整份删掉（旧 uid 的定位信息已无意义），但「发到第几代」不能
// 跟着丢 —— 丢了新文档就从第 1 代重新开始，导航前后同一元素的 uid 字符串完全相同（都是 e1g1），
// 旧 uid 会解析成功并点到新页元素，stale 检测失效（#842）。计数器跟着 tabId 走，
// 导航时推进、关标签页时删除。
async function readUidGenerationCounter(tabId) {
  const key = uidgenKey(tabId);
  try {
    const stored = (await chrome.storage.session.get(key))[key];
    return Number.isInteger(stored) && stored > 0 ? stored : 0;
  } catch {
    return 0;
  }
}

// 裸写：只给「已经持有 uidmap 键写队列」的内部函数用（persistUidMap / invalidateUidMapForNavigation）。
async function setUidGenerationCounterUnlocked(tabId, generation) {
  try {
    await chrome.storage.session.set({ [uidgenKey(tabId)]: generation });
    return true;
  } catch {
    return false;
  }
}

// 裸删 uid 表：只给「已经持有 uidmap 键写队列」的内部函数用（removeUidMapRecord 走 withStorageRemove）。
async function removeUidMapKeyUnlocked(tabId) {
  try {
    await chrome.storage.session.remove(uidmapKey(tabId));
    return true;
  } catch {
    return false;
  }
}

// 删不掉表时的降级写法：清掉 uids / anchors / fingerprints，只保留世代号。
//   - uids 清空 → 旧 uid 立刻查不到（stale_uid），不会解析到新页元素；
//   - fingerprints 清掉 → 下一次快照走 `!prevFingerprints → base + 1`（planSnapshotGeneration），
//     即使新旧页面结构完全一致也不沿用旧世代。
async function neutralizeUidMapRecordUnlocked(tabId, generation) {
  return setUidMapRecordUnlocked(tabId, {
    uids: {},
    anchors: {},
    url: '',
    savedAt: Date.now(),
    generation,
  });
}

// 导航作废：清 uid 表，同时把世代计数器推进到「旧文档最后一代 + 1」。两件事在同一把写队列里，
// 顺序是「先推进计数器、确认它真写进去了、再删表」：
//   - 计数器写失败就**不许删表**（旧实现把返回值丢了、照删）：删掉之后新页快照只能从旧计数器起号，
//     同一个 uid 字符串（e1g1）在导航前后复用，旧 uid 解析成功、点到新页元素（#842 复发）；
//   - 计数器写成功而删表失败：留下旧表 + 更大的计数器，下一次快照的世代仍严格大于旧文档。
// 两种情况都把旧记录降级成「什么都不认」（neutralizeUidMapRecordUnlocked）：旧 uid 立刻 stale_uid，
// 且下一代必涨。返回是否已经把旧 uid 作废（删表成功或降级写成功）；存储整个不可用时返回 false，
// 由调用方重试并如实回执（别假称「旧 uid 已失效」）。
function invalidateUidMapForNavigation(tabId) {
  // 必须先同步把 uidmap 的写排进队列：若先 await 另一个键（文件控件捕获记录），
  // 同一 tick 里后一次 persistUidMap 会抢先入队，「删除是最后一次操作就不能被写回」的顺序就不成立
  // （browser-ext-storage-race 测试钉住）。文件控件捕获记录是另一个键，同步并行入它自己的队列即可。
  const work = withStorageWrite(uidmapKey(tabId), async () => {
    const record = await readUidMapRecord(tabId);
    const lastGeneration = record && Number.isInteger(record.generation) && record.generation > 0 ? record.generation : 0;
    // 没有旧世代（表本来就空 / 首次导航）：删掉即可，新快照本来就从计数器起号，没有世代可丢。
    if (!lastGeneration) return removeUidMapKeyUnlocked(tabId);
    const counter = await readUidGenerationCounter(tabId);
    const reserved = Math.max(counter, lastGeneration + 1);
    const counterOk = reserved > counter ? await setUidGenerationCounterUnlocked(tabId, reserved) : true;
    if (counterOk && (await removeUidMapKeyUnlocked(tabId))) return true;
    // 到这里说明「删表失败」或「计数器没写上（因此不能删表）」：降级旧记录，两条保证都留住。
    return neutralizeUidMapRecordUnlocked(tabId, lastGeneration);
  });
  const filecapWork = clearFileCaptureEntries(tabId);
  return Promise.all([work, filecapWork]).then(([ok]) => ok);
}

// 关标签页：uid 表与世代计数器一起删（计数器按 tabId 存在，留着就是垃圾）。
async function removeUidMapRecord(tabId) {
  void removeFileCaptureRecord(tabId);
  await withStorageRemove(uidgenKey(tabId));
  return withStorageRemove(uidmapKey(tabId));
}

function normalizeFileCaptureRecord(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const nextSeq = Number.isInteger(src.nextSeq) && src.nextSeq > 0 ? src.nextSeq : 1;
  const entries = src.entries && typeof src.entries === 'object' ? { ...src.entries } : {};
  const byTriggerUid = src.byTriggerUid && typeof src.byTriggerUid === 'object' ? { ...src.byTriggerUid } : {};
  return { nextSeq, entries, byTriggerUid };
}

function pruneFileCaptureRecord(record, now) {
  const rec = normalizeFileCaptureRecord(record);
  const alive = [];
  for (const [uid, entry] of Object.entries(rec.entries)) {
    if (!entry || typeof entry !== 'object' || typeof entry.captureId !== 'string' || !entry.captureId) continue;
    const ts = typeof entry.capturedAt === 'number' && Number.isFinite(entry.capturedAt) ? entry.capturedAt : 0;
    if (now - ts > FILE_CAPTURE_TTL_MS) continue;
    alive.push([uid, { ...entry, capturedAt: ts }]);
  }
  alive.sort((a, b) => a[1].capturedAt - b[1].capturedAt);
  const kept = alive.slice(Math.max(0, alive.length - FILE_CAPTURE_MAX));
  const entries = {};
  for (const [uid, entry] of kept) entries[uid] = entry;
  const byTriggerUid = {};
  for (const [triggerUid, uploadUid] of Object.entries(rec.byTriggerUid)) {
    if (typeof uploadUid === 'string' && entries[uploadUid]) byTriggerUid[triggerUid] = uploadUid;
  }
  return { nextSeq: rec.nextSeq, entries, byTriggerUid };
}

async function readFileCaptureRecordRaw(tabId) {
  const key = filecapKey(tabId);
  try {
    return normalizeFileCaptureRecord((await chrome.storage.session.get(key))[key]);
  } catch {
    return normalizeFileCaptureRecord(null);
  }
}

async function saveCapturedFileInput(tabId, info) {
  const key = filecapKey(tabId);
  const src = info && typeof info === 'object' ? info : {};
  return withStorageWrite(key, async () => {
    const now = Date.now();
    const rec = pruneFileCaptureRecord(await readFileCaptureRecordRaw(tabId), now);
    const uploadUid = `fc${rec.nextSeq}`;
    rec.nextSeq += 1;
    rec.entries[uploadUid] = {
      captureId: String(src.captureId || ''),
      frameId: typeof src.frameId === 'number' ? src.frameId : 0,
      world: src.world === 'ISOLATED' ? 'ISOLATED' : 'MAIN',
      trigger: typeof src.trigger === 'string' ? src.trigger : '',
      accept: typeof src.accept === 'string' ? src.accept : '',
      inputId: typeof src.inputId === 'string' ? src.inputId : '',
      disabled: src.disabled === true,
      triggerUid: typeof src.triggerUid === 'string' ? src.triggerUid : '',
      capturedAt: now,
    };
    if (typeof src.triggerUid === 'string' && src.triggerUid) {
      rec.byTriggerUid[src.triggerUid] = uploadUid;
    }
    const next = pruneFileCaptureRecord(rec, now);
    try {
      await chrome.storage.session.set({ [key]: next });
    } catch {
      // session storage 不可用时仍返回 null，调用方回退为无捕获提示。
      return '';
    }
    return uploadUid;
  });
}

async function lookupCapturedFileInputByUid(tabId, uploadUid) {
  if (!uploadUid) return null;
  const rec = pruneFileCaptureRecord(await readFileCaptureRecordRaw(tabId), Date.now());
  const entry = rec.entries[uploadUid];
  return entry ? { uploadUid, entry } : null;
}

async function lookupCapturedFileInputByTrigger(tabId, triggerUid) {
  if (!triggerUid) return null;
  const rec = pruneFileCaptureRecord(await readFileCaptureRecordRaw(tabId), Date.now());
  const uploadUid = rec.byTriggerUid[triggerUid];
  if (!uploadUid || !rec.entries[uploadUid]) return null;
  return { uploadUid, entry: rec.entries[uploadUid] };
}

async function removeCapturedFileInput(tabId, uploadUid) {
  const key = filecapKey(tabId);
  return withStorageWrite(key, async () => {
    const rec = pruneFileCaptureRecord(await readFileCaptureRecordRaw(tabId), Date.now());
    delete rec.entries[uploadUid];
    for (const [triggerUid, mapped] of Object.entries(rec.byTriggerUid)) {
      if (mapped === uploadUid) delete rec.byTriggerUid[triggerUid];
    }
    try {
      await chrome.storage.session.set({ [key]: rec });
    } catch {
      // ignore
    }
  });
}

// 导航只清空 entries / byTriggerUid，保留单调递增的 nextSeq（避免新页复用旧 fc1，同 #842）；
// 只有关标签页（removeUidMapRecord）才整键删除。
async function clearFileCaptureEntries(tabId) {
  const key = filecapKey(tabId);
  return withStorageWrite(key, async () => {
    let raw;
    try {
      raw = (await chrome.storage.session.get(key))[key];
    } catch {
      return false;
    }
    if (!raw || typeof raw !== 'object') return true;
    const rec = normalizeFileCaptureRecord(raw);
    const next = { nextSeq: rec.nextSeq, entries: {}, byTriggerUid: {} };
    try {
      await chrome.storage.session.set({ [key]: next });
      return true;
    } catch {
      return false;
    }
  });
}

async function removeFileCaptureRecord(tabId) {
  return withStorageRemove(filecapKey(tabId));
}

// 世代决策 + uid 映射落盘：整段「读旧记录 → 算世代 → 写新记录」必须在同一个临界区里完成。
// 只把「写」关进队列不够：两次快照都在采集页面之前读旧记录，就会各自基于同一份旧记录算世代，
// 后写者把先写者的世代号覆盖回去（两份快照的 uid 变成同一代，stale 检测随即失效），
// 而且后写者的 uids/anchors 整份覆盖先写者，等于前一次快照的 uid 全部丢失。
// 页面采集本身慢且不共享状态，留在队列外面。
function maxUidNumericIndex(uidsMap) {
  let max = 0;
  if (!uidsMap || typeof uidsMap !== 'object') return max;
  for (const key of Object.keys(uidsMap)) {
    const m = /e(\d+)(?:g\d+)?$/.exec(key);
    if (m) {
      const n = Number(m[1]);
      if (Number.isInteger(n) && n > max) max = n;
    }
  }
  return max;
}

async function persistUidMapUnlocked(tabId, pageUrl, elements) {
  const previous = await readUidMapRecord(tabId);
  const counter = await readUidGenerationCounter(tabId);
  const plan = L.planSnapshotGeneration(previous, elements, counter);
  const rows = L.applyUidGeneration(elements, plan.generation);
  const uids = {};
  const anchors = {};
  for (const el of rows) {
    uids[el.uid] = { cssPath: el.locatorPath, frameId: el.frameId };
    // 重锚锚点：uid 失效时按 role + 可访问名 + DOM 路径在当前页面重新找（见 resolveLocator）。
    anchors[el.uid] = L.snapshotAnchorForRow(el);
  }
  let fallbackUids = null;
  let fallbackAnchors = null;
  let nextFallbackIndex = null;
  // 同代复取时保留已分配的兜底 UID，避免连续兜底 find 或兜底后取快照覆写/劫持既有 UID。
  if (plan.reused && previous && previous.fallbackUids && typeof previous.fallbackUids === 'object') {
    fallbackUids = {};
    fallbackAnchors = {};
    const prevFbAnchors = previous.fallbackAnchors && typeof previous.fallbackAnchors === 'object' ? previous.fallbackAnchors : {};
    for (const [uid, loc] of Object.entries(previous.fallbackUids)) {
      if (!loc || uids[uid]) continue;
      uids[uid] = loc;
      fallbackUids[uid] = loc;
      if (prevFbAnchors[uid]) {
        anchors[uid] = prevFbAnchors[uid];
        fallbackAnchors[uid] = prevFbAnchors[uid];
      }
    }
    if (Object.keys(fallbackUids).length > 0) {
      const prevNext = Number.isInteger(previous.nextFallbackIndex) ? previous.nextFallbackIndex : 0;
      nextFallbackIndex = Math.max(prevNext, maxUidNumericIndex(uids) + 1);
    } else {
      fallbackUids = null;
      fallbackAnchors = null;
    }
  }
  const saved = await setUidMapRecordUnlocked(tabId, {
    uids,
    anchors,
    url: pageUrl || '',
    savedAt: Date.now(),
    generation: plan.generation,
    fingerprints: plan.fingerprints,
    ...(fallbackUids ? { fallbackUids, fallbackAnchors, nextFallbackIndex } : {}),
  });
  // 计数器只在前进时写：同代复取（reused）不产生多余写；记录先落盘、计数器后写，
  // 中途失败时 base = max(计数器, 旧记录世代) 仍能兜住单调性。
  if (saved && plan.generation > counter) await setUidGenerationCounterUnlocked(tabId, plan.generation);
  return { rows, plan, saved };
}

async function persistUidMap(tabId, pageUrl, elements) {
  return withStorageWrite(uidmapKey(tabId), () => persistUidMapUnlocked(tabId, pageUrl, elements));
}

// 文本兜底追加 uid 时尽量保留现有快照世代、指纹与同代已有兜底 uid：
// 同元素（frameId::locatorPath）复用既有兜底 uid，新元素按单调递增序号分配，不重用、不覆写。
// 若期间已无同代记录（被导航清空或并发换代），再回退到完整 persistUidMapUnlocked。
async function appendFallbackUidMap(tabId, pageUrl, baseGeneration, combinedElements, fallbackOffset) {
  return withStorageWrite(uidmapKey(tabId), async () => {
    const previous = await readUidMapRecord(tabId);
    if (
      previous &&
      previous.generation === baseGeneration &&
      previous.uids &&
      previous.anchors &&
      previous.fingerprints &&
      typeof previous.fingerprints === 'object'
    ) {
      const list = Array.isArray(combinedElements) ? combinedElements : [];
      const offset = typeof fallbackOffset === 'number' && fallbackOffset > 0 ? Math.floor(fallbackOffset) : 0;
      const regularRows = L.applyUidGeneration(list.slice(0, offset), baseGeneration);
      const rawFb = list.slice(offset);
      const uids = { ...previous.uids };
      const anchors = { ...previous.anchors };
      const fallbackUids =
        previous.fallbackUids && typeof previous.fallbackUids === 'object' ? { ...previous.fallbackUids } : {};
      const fallbackAnchors =
        previous.fallbackAnchors && typeof previous.fallbackAnchors === 'object' ? { ...previous.fallbackAnchors } : {};
      const existingByKey = new Map();
      for (const [uid, loc] of Object.entries(fallbackUids)) {
        if (loc && typeof loc === 'object') existingByKey.set(`${loc.frameId}::${loc.cssPath}`, uid);
      }
      const prevNext = Number.isInteger(previous.nextFallbackIndex) ? previous.nextFallbackIndex : 0;
      let nextIndex = Math.max(prevNext, maxUidNumericIndex(uids) + 1, offset + 1);
      const fbRows = [];
      for (const raw of rawFb) {
        const key = `${raw.frameId}::${raw.locatorPath}`;
        const existingUid = existingByKey.get(key);
        let assignedUid;
        if (existingUid) {
          assignedUid = existingUid;
        } else {
          const baseUid = raw.frameId === 0 ? `e${nextIndex}` : `f${raw.frameId}e${nextIndex}`;
          nextIndex += 1;
          assignedUid = `${baseUid}g${baseGeneration}`;
          existingByKey.set(key, assignedUid);
          uids[assignedUid] = { cssPath: raw.locatorPath, frameId: raw.frameId };
          fallbackUids[assignedUid] = uids[assignedUid];
        }
        const row = { ...raw, uid: assignedUid };
        if (!anchors[assignedUid]) anchors[assignedUid] = L.snapshotAnchorForRow(row);
        if (!fallbackAnchors[assignedUid]) fallbackAnchors[assignedUid] = anchors[assignedUid];
        fbRows.push(row);
      }
      const saved = await setUidMapRecordUnlocked(tabId, {
        uids,
        anchors,
        fallbackUids,
        fallbackAnchors,
        nextFallbackIndex: nextIndex,
        url: previous.url || pageUrl || '',
        savedAt: Date.now(),
        generation: previous.generation,
        fingerprints: previous.fingerprints,
      });
      return {
        rows: regularRows.concat(fbRows),
        plan: { generation: previous.generation, reused: true, fingerprints: previous.fingerprints },
        saved,
      };
    }
    return persistUidMapUnlocked(tabId, pageUrl, combinedElements);
  });
}

// 控制台错误的环形缓冲（pibot:console:<tabId>）：读 → 环形截断 → 写回，同样必须排队，
// 否则两条错误几乎同时到达时后写覆盖先写（丢一条），快照里的 consoleErrors 就不完整。
async function readConsoleErrors(tabId) {
  const key = consoleKey(tabId);
  try {
    const stored = (await chrome.storage.session.get(key))[key];
    return Array.isArray(stored) ? stored : [];
  } catch {
    return [];
  }
}

function recordConsoleError(tabId, entry) {
  const key = consoleKey(tabId);
  return withStorageWrite(key, async () => {
    const next = L.pushConsoleError(await readConsoleErrors(tabId), entry || {}, 50);
    await chrome.storage.session.set({ [key]: next });
    return next;
  });
}

async function removeConsoleRecord(tabId) {
  return withStorageRemove(consoleKey(tabId));
}

let currentTask = null;
let snapshotRevisionSeq = 0;
const lastCursorPos = new Map();

let ws = null;
let reconnectTimer = null;
let reconnectAttempt = 0;
let confirmedAssetId = '';
let confirmedLabel = '';

// oxlint：以下符号由 sw.js 经 importScripts 引入的其它模块（或注入页面的调用方）跨文件使用，
// 单文件分析看不到引用；这里显式引用一次，仅为消除 no-unused-vars 误报，不改变行为。
void [SESSION_GROUP_KEY, SESSION_WORK_TAB_KEY, SESSION_WORK_TABS_KEY, SESSION_SCOPE_GROUPS_KEY, NO_WORK_TAB_MESSAGE, LOCAL_SERVER_URL_KEY, LOCAL_WS_URL_KEY, LOCAL_TOKEN_KEY, LOCAL_INSTANCE_ID_KEY, LOCAL_BROWSER_LABEL_KEY, extError, invalidateUidMapForNavigation, removeUidMapRecord, saveCapturedFileInput, lookupCapturedFileInputByUid, lookupCapturedFileInputByTrigger, removeCapturedFileInput, removeFileCaptureRecord, persistUidMap, recordConsoleError, removeConsoleRecord, currentTask, snapshotRevisionSeq, lastCursorPos, ws, reconnectTimer, reconnectAttempt, confirmedAssetId, confirmedLabel];
