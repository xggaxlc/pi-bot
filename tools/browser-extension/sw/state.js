// SW 共享状态与常量（单一定义点）：storage 键、任务状态、连接状态变量。
// 为什么集中在这里：这些 const/let 被多个模块的函数跨文件读写（currentTask 由 task 分发写入、
// 各命令读取），声明必须唯一且在其他模块执行前初始化，避免 TDZ 与双份状态；
// 其余模块只引用、不重新声明。L 为 lib/logic.js 的纯逻辑入口（须先于本文件加载）。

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

let currentTask = null;
let snapshotRevisionSeq = 0;
const lastCursorPos = new Map();

let ws = null;
let reconnectTimer = null;
let reconnectAttempt = 0;
let confirmedAssetId = '';
let confirmedLabel = '';
