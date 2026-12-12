// SW 共享状态与常量（单一定义点）：storage 键、任务状态、连接状态变量，以及 session 记录的读写。
// 为什么集中在这里：这些 const/let 被多个模块的函数跨文件读写（currentTask 由 task 分发写入、
// 各命令读取），声明必须唯一且在其他模块执行前初始化，避免 TDZ 与双份状态；
// 其余模块只引用、不重新声明。L 为 lib/logic.js 的纯逻辑入口（须先于本文件加载）。
// session 记录（pibot:uidmap:* / pibot:console:*）也在这里：键与会话状态同源，读改写成对出现，
// 写（含删）一律经 withStorageWrite 按同一个键排队；别的模块直接调 chrome.storage.session.set/remove
// 就绕过了队列，两次操作交错时后写覆盖先写（丢世代号 / 丢 uid / 丢错误条目）。

const L = globalThis.BrowserExtLogic;
const SESSION_GROUP_KEY = 'pibot:groupId';
const SESSION_WORK_TAB_KEY = 'pibot:workTab';
const SESSION_WORK_TABS_KEY = 'pibot:workTabs';
const SESSION_SCOPE_GROUPS_KEY = 'pibot:scopeGroups';
const NO_WORK_TAB_MESSAGE =
  '还没有工作标签页：直接用 browser_navigate 打开网址即可（扩展会自动为本对话新建工作标签页并归组）。';
const uidmapKey = (tabId) => `pibot:uidmap:${tabId}`;
const consoleKey = (tabId) => `pibot:console:${tabId}`;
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

async function removeUidMapRecord(tabId) {
  return withStorageRemove(uidmapKey(tabId));
}

// 世代决策 + uid 映射落盘：整段「读旧记录 → 算世代 → 写新记录」必须在同一个临界区里完成。
// 只把「写」关进队列不够：两次快照都在采集页面之前读旧记录，就会各自基于同一份旧记录算世代，
// 后写者把先写者的世代号覆盖回去（两份快照的 uid 变成同一代，stale 检测随即失效），
// 而且后写者的 uids/anchors 整份覆盖先写者，等于前一次快照的 uid 全部丢失。
// 页面采集本身慢且不共享状态，留在队列外面。
async function persistUidMap(tabId, pageUrl, elements) {
  return withStorageWrite(uidmapKey(tabId), async () => {
    const previous = await readUidMapRecord(tabId);
    const plan = L.planSnapshotGeneration(previous, elements);
    const rows = L.applyUidGeneration(elements, plan.generation);
    const uids = {};
    const anchors = {};
    for (const el of rows) {
      uids[el.uid] = { cssPath: el.locatorPath, frameId: el.frameId };
      // 重锚锚点：uid 失效时按 role + 可访问名 + DOM 路径在当前页面重新找（见 resolveLocator）。
      anchors[el.uid] = L.snapshotAnchorForRow(el);
    }
    const saved = await setUidMapRecordUnlocked(tabId, {
      uids,
      anchors,
      url: pageUrl || '',
      savedAt: Date.now(),
      generation: plan.generation,
      fingerprints: plan.fingerprints,
    });
    return { rows, plan, saved };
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
