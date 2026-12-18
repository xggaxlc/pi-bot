// // 导航就绪等待（issue #829）：只回答「导航的目标文档到了没、页面渲染出东西了没」。
// 依赖（调用时）：不直接碰 chrome.*——取标签页、探测页面、可取消睡眠都由 commands.js 用 deps 注入，
// 因此 node 单测能原样执行本文件、用假 deps 驱动同一份状态机（见 test/browser-ext-nav-wait.test.ts）。
//
// 为什么不能只看 chrome.tabs 的 status === 'complete'：
// 新建标签页时它先停在初始 about:blank（那个文档天生就是 complete），复用标签页时它先是上一页；
// 只看 status 就会在「新文档还没提交 / 还没渲染」时返回，紧接着的 browser_snapshot 于是拿到空列表。
// 这里的判据是：① 当前文档不是初始空白页；② 新文档已提交（webNavigation 提交事件）或 URL 已对得上目标；
// ③ 文档 readyState=complete；④ 已经有可见内容且 DOM 静默 ≥ NAV_QUIET_MS（或者确实是个空文档，
// 且静默 ≥ NAV_EMPTY_QUIET_MS）。窗口内没等到就如实报「还没渲染出元素」，不静默返回空成功。

/** 导航后最多等多久（毫秒）。与 master 原来的 10s 预算对齐：慢站点不被判失败，就绪即刻返回。 */
const NAV_READY_WINDOW_MS = 10000;
/** 轮询间隔（毫秒）。探测是注入一小段页面脚本，100ms 对页面负担可忽略。 */
const NAV_POLL_MS = 100;
/** 已经有可见内容后，要求 DOM 静默多久才算渲染稳定（避免拿到「刚换了一半」的 DOM）。 */
const NAV_QUIET_MS = 150;
/** 页面上什么都没有时，要求更长的静默才认定「这就是个空页」（不是还没渲染）。 */
const NAV_EMPTY_QUIET_MS = 600;
/** 页面里连续探测不到（不允许扩展注入的页面等）几次后，按「探测不可用」放行，不把导航卡死。 */
const NAV_PROBE_FAIL_TOLERANCE = 3;

// 地址归一：同 URL 比较用（去掉首尾空白、走 URL 规范化；非 URL 就按原串比）。
function navNormalizeUrl(raw) {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return '';
  try {
    return new URL(text).href;
  } catch {
    return text;
  }
}

// 空白页：扩展唯一支持的「没有文档内容」的地址（about:blank / about:srcdoc）。
function navIsBlankUrl(raw) {
  const norm = navNormalizeUrl(raw);
  return norm === 'about:blank' || norm === 'about:srcdoc';
}

function navUrlMatches(a, b) {
  const left = navNormalizeUrl(a);
  const right = navNormalizeUrl(b);
  return !!left && !!right && left === right;
}

/**
 * 纯函数：一次采样 → 「就绪 / 继续等」。
 *
 * input:
 * - targetUrl       目标地址
 * - tabStatus       chrome.tabs 的 status（loading / complete）
 * - tabUrl          chrome.tabs 的 url（可能是上一页，也可能是初始 about:blank）
 * - commitUrl       webNavigation 观察到的「本次导航提交」地址（没观察到就是空串；SPA/hash 不会触发）
 * - probe           页面探测结果；null 表示探测不到（初始空白页 / 不允许注入的页面）
 * - probeFailed     连续探测失败次数
 */
function navReadinessVerdict(input) {
  const i = input && typeof input === 'object' ? input : {};
  const targetUrl = navNormalizeUrl(i.targetUrl);
  const tabStatus = String(i.tabStatus || '');
  const tabUrl = navNormalizeUrl(i.tabUrl);
  const commitUrl = navNormalizeUrl(i.commitUrl);
  const probe = i.probe && typeof i.probe === 'object' ? i.probe : null;
  const probeFailed = Math.max(0, Number(i.probeFailed) || 0);
  const probeUrl = navNormalizeUrl(probe && probe.url);
  const docUrl = probeUrl || tabUrl;
  const facts = { docUrl, commitUrl, ready: false, blank: false, empty: false, probeUnavailable: false, reason: '' };

  // 目标本身就是空白页：只要标签页停在空白页上就算就绪（不需要探测，也没东西可探）。
  if (navIsBlankUrl(targetUrl)) {
    if (navIsBlankUrl(tabUrl) || navIsBlankUrl(docUrl)) {
      return { ...facts, ready: true, blank: true, empty: true, reason: 'blank_page' };
    }
    return { ...facts, reason: 'waiting_blank_navigation' };
  }
  // 目标不是空白页，但当前文档还是初始空白页 / 压根没地址 → 绝不能当成就绪（#829 的根因）。
  if (!docUrl || navIsBlankUrl(docUrl)) {
    return { ...facts, reason: 'initial_document' };
  }
  // 探测不到：初始空白页之外，连续几次都探不到（如浏览器商店页不允许注入）就放行，别把导航卡死。
  if (!probe) {
    if (tabStatus === 'complete' && probeFailed >= NAV_PROBE_FAIL_TOLERANCE) {
      return { ...facts, ready: true, probeUnavailable: true, reason: 'probe_unavailable' };
    }
    return { ...facts, reason: 'probe_pending' };
  }

  const readyState = String(probe.readyState || '');
  const elementCount = Math.max(0, Number(probe.elementCount) || 0);
  const visibleCount = Math.max(0, Number(probe.visibleCount) || 0);
  const textLength = Math.max(0, Number(probe.textLength) || 0);
  const quietMs = Math.max(0, Number(probe.quietMs) || 0);
  const hasContent = visibleCount > 0 || textLength > 0;
  const withFacts = { ...facts, elementCount, visibleCount, textLength, quietMs, hasContent };

  // 文档本身没加载完：继续等（tab.status 与页面里的 readyState 都要 complete）。
  if (tabStatus !== 'complete' || (readyState && readyState !== 'complete')) {
    return { ...withFacts, reason: 'document_loading' };
  }
  // 没有任何「本次导航」的证据：URL 没对上也还没看到提交事件 → 现在看到的多半是上一页，继续等。
  // 提交事件必须和这轮看到的东西对得上（#829 的竞态就在这条）：提交到别的地址、探针还停在旧文档时，
  // 「收到过提交」不等于「目标文档到了」。接受两种一致：与目标一致（正常导航），或与本轮探针看到的
  // location.href 一致（目标重定向到了别处，最终地址本来就不等于目标）。
  const commitMatchesTarget = navUrlMatches(commitUrl, targetUrl);
  const commitMatchesDoc = !!commitUrl && navUrlMatches(commitUrl, docUrl);
  const committed = commitMatchesTarget || commitMatchesDoc || navUrlMatches(docUrl, targetUrl);
  const commitFacts = { ...withFacts, commitMatches: commitMatchesTarget || commitMatchesDoc };
  if (!committed) {
    return { ...commitFacts, reason: 'not_committed' };
  }
  if (!hasContent && quietMs < NAV_EMPTY_QUIET_MS) {
    return { ...commitFacts, reason: 'no_content' };
  }
  if (hasContent && quietMs < NAV_QUIET_MS) {
    return { ...commitFacts, reason: 'still_rendering' };
  }
  return { ...commitFacts, ready: true, empty: !hasContent, reason: hasContent ? 'rendered' : 'empty_document' };
}

/**
 * 有界等待：按 NAV_POLL_MS 轮询，直到就绪或窗口用完。
 * deps: { now(), sleep(ms), getTab(), probe(tab), getCommitUrl() }——生产实现见 commands.js 的 waitForNavReady。
 * 返回最后一轮的事实 + polls/waitedMs；超时是 ready:false（由调用方如实报错，不在这里抛）。
 */
async function navWaitReady(deps, opts) {
  const d = deps && typeof deps === 'object' ? deps : {};
  const o = opts && typeof opts === 'object' ? opts : {};
  const windowMs = Math.max(0, Number.isFinite(Number(o.windowMs)) ? Number(o.windowMs) : NAV_READY_WINDOW_MS);
  const pollMs = Math.max(10, Number.isFinite(Number(o.pollMs)) ? Number(o.pollMs) : NAV_POLL_MS);
  const startedAt = d.now();
  let probeFailed = 0;
  let polls = 0;
  for (;;) {
    let tab = null;
    try {
      tab = await d.getTab();
    } catch {
      tab = null;
    }
    let probe = null;
    try {
      probe = await d.probe(tab);
    } catch {
      probe = null;
    }
    if (!probe) probeFailed += 1;
    polls += 1;
    const commitUrl = typeof d.getCommitUrl === 'function' ? d.getCommitUrl() : '';
    const verdict = navReadinessVerdict({
      targetUrl: o.targetUrl,
      tabStatus: tab && tab.status,
      tabUrl: tab && tab.url,
      commitUrl,
      probe,
      probeFailed,
    });
    const waitedMs = Math.max(0, d.now() - startedAt);
    const report = { ...verdict, polls, waitedMs, probeFailed };
    if (verdict.ready) return report;
    if (waitedMs >= windowMs) return { ...report, timedOut: true };
    await d.sleep(pollMs);
  }
}

// oxlint：以下符号由 sw.js 经 importScripts 引入的其它模块（或注入页面的调用方）跨文件使用，
// 单文件分析看不到引用；这里显式引用一次，仅为消除 no-unused-vars 误报，不改变行为。
void [navWaitReady];
