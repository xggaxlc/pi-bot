// // 页面内执行脚本（第 18 个工具 browser_eval）：经现有 CDP 通道在标签页主世界执行脚本。
// 职责边界：这条命令能读页面数据、能改页面、能以页面身份发请求，所以平台侧默认不注册、走写入审批
// （开关与审批都在平台侧，见 src/plugins/browser-ext-eval.ts）；这里只做执行与结果回传，不另判权限。
// 依赖（调用时）：state（extError、currentTask）、cdp（cdpWithSession/cdpSend 引用计数会话）、
// groups（resolveTargetTab 作用域校验：模型点名的 tabId 必须属于本对话标签组）。
// 关键约束：
//   - 用 CDP `Runtime.evaluate`（expression / awaitPromise / returnByValue / userGesture:false），
//     不用 chrome.scripting.executeScript，也不用 new Function —— 那两条会被页面 CSP 拦；
//     userGesture 不模拟用户手势，所以不承诺能过任何需要真实手势的限制（弹窗/剪贴板等）；
//     主世界执行意味着页面里的脚本能看到本次执行本身，这一点在工具描述里如实写明。
//   - 执行期限 = 当前命令的回执期限（currentTask.deadlineAt，#844）：把剩余毫秒传给 CDP 的
//     `timeout`，到点由 CDP 中止并映射成 `eval_timeout`。CDP timeout 实测能打断同步死循环
//     （以 Internal error 回来），但打不断未 settle 的 Promise，所以同一期限再加一层本地竞速
//     （期限 + 宽限）兜底，免得 `cdpSend` 永远不回、把串行命令队列占死。
//   - 返回值按 JSON 回传：不可序列化时在回执里说明原因（类型/描述/`unserializableValue`），
//     不假装成功回了值；undefined 明确写「(无返回值)」；太长时截断并带总长度
//     （与平台侧读文本同一档上限）。
//   - 脚本异常映射成 `eval_error`，错误信息（含栈里的行号线索）原样带回；超时映射成 `eval_timeout`。

const EVAL_CDP_OWNER = 'eval';
/** 返回值文本上限：与平台侧 `MAX_PAGE_TEXT_CHARS`（browser-ext-format.ts）对齐，超长截断并报总长度。 */
const EVAL_RESULT_MAX_CHARS = 20000;
/**
 * 本地竞速的宽限毫秒：CDP 的 `timeout` 到点打断同步死循环后，回执要再走一小段；
 * 给它这段时间先回来并被映射成 `eval_timeout`（含 Internal error）。宽限到点仍没回執，
 * 本地竞速直接抛 `eval_timeout` 放行队列 —— 未 settle 的 Promise 正是靠这一步兜底。
 */
const EVAL_TIMEOUT_GRACE_MS = 1000;

/** 执行超时错误：到点中止（同步死循环靠 CDP timeout、未 settle 的 Promise 靠本地竞速），码进错误码清单。 */
function evalTimeoutError(timeoutMs) {
  return extError(
    'eval_timeout',
    `脚本执行超时：已超过命令回执期限（timeout=${Math.max(0, Math.ceil(timeoutMs || 0))}ms），执行已中止。` +
      '死循环或未 settle 的 Promise 请拆短后重试；页面可能已被部分改动。',
  );
}

/** 当前命令的剩余回执预算（毫秒）：deadlineAt 由 task 分发换算成本地时刻；老平台不带期限时为 null。 */
function evalRemainingMs() {
  if (!currentTask || typeof currentTask.deadlineAt !== 'number' || !Number.isFinite(currentTask.deadlineAt)) return null;
  return currentTask.deadlineAt - Date.now();
}

/** CDP `Runtime.evaluate` 的返回 → 线协议对象；脚本抛错时抛 `eval_error`（由上层原样回给模型）。 */
function formatEvalCdpResult(response) {
  const res = response && typeof response === 'object' ? response : {};
  if (res.exceptionDetails) {
    const details = res.exceptionDetails;
    const exception = details.exception && typeof details.exception === 'object' ? details.exception : {};
    const message = String(exception.description || details.text || '脚本执行时抛错。').trim();
    throw extError('eval_error', `脚本执行失败：${message || '脚本执行时抛错。'}`);
  }
  const result = res.result && typeof res.result === 'object' ? res.result : null;
  if (!result || result.type === 'undefined') {
    return { hasValue: false, valueText: null, truncated: false, totalChars: 0 };
  }
  // NaN / Infinity / -Infinity / -0 / BigInt 这类值 CDP 不放进 `value`，原文在 `unserializableValue`
  // 里（如 "NaN"、"10n"）：先按这个字段报清具体是什么，不要笼统说成「无法序列化」就把值丢了。
  if (typeof result.unserializableValue === 'string' && result.unserializableValue) {
    const uv = result.unserializableValue;
    return {
      hasValue: true,
      valueText: null,
      truncated: false,
      totalChars: 0,
      unserializableReason: `返回值 ${uv} 无法序列化为 JSON（unserializableValue: ${uv}；类型 ${evalResultTypeLabel(result)}）`,
    };
  }
  let valueText;
  try {
    valueText = JSON.stringify(result.value);
  } catch (e) {
    const detail = e && e.message ? String(e.message) : String(e);
    return {
      hasValue: true,
      valueText: null,
      truncated: false,
      totalChars: 0,
      unserializableReason: `返回值无法序列化为 JSON（${evalResultTypeLabel(result)}：${detail}）`,
    };
  }
  if (typeof valueText !== 'string') {
    // function / symbol 这类 JSON.stringify 返回 undefined：如实说清类型与 CDP 描述，不回空值假装成功。
    return {
      hasValue: true,
      valueText: null,
      truncated: false,
      totalChars: 0,
      unserializableReason: `返回值类型 ${evalResultTypeLabel(result)} 无法序列化为 JSON`,
    };
  }
  const totalChars = valueText.length;
  if (totalChars > EVAL_RESULT_MAX_CHARS) {
    return {
      hasValue: true,
      valueText: valueText.slice(0, EVAL_RESULT_MAX_CHARS),
      truncated: true,
      totalChars,
    };
  }
  return { hasValue: true, valueText, truncated: false, totalChars };
}

/** 不可序列化时的类型标签：带上 CDP 的 subtype 与描述（比如 HTMLDivElement），模型才知道拿到了什么。 */
function evalResultTypeLabel(result) {
  const type = result && typeof result.type === 'string' && result.type ? result.type : 'unknown';
  const subtype = result && typeof result.subtype === 'string' && result.subtype ? `/${result.subtype}` : '';
  const description =
    result && typeof result.description === 'string' && result.description ? `，CDP 描述：${result.description}` : '';
  return `${type}${subtype}${description}`;
}

/**
 * 发一次 `Runtime.evaluate`：timeoutMs 非空时把剩余期限同时交给 CDP 的 `timeout` 和本地竞速。
 * - 同步死循环：CDP 到点打断执行、以 Internal error 回来（真机实测约在期限处返回）；
 *   已跑满 timeout 才把这条映射成 `eval_timeout`，提前的 Internal error 仍按原错误透传。
 * - 未 settle 的 Promise：CDP timeout 打不断（真机实测不回），本地在期限+宽限处竞速抛
 *   `eval_timeout`，由外层 cdpWithSession 的 finally 释放会话、放行串行队列后面的命令。
 */
async function evalCdpEvaluate(tabId, script, timeoutMs) {
  const startedAt = Date.now();
  const sendPromise = cdpSend(tabId, 'Runtime.evaluate', {
    expression: script,
    awaitPromise: true,
    returnByValue: true,
    userGesture: false,
    ...(timeoutMs != null ? { timeout: timeoutMs } : {}),
  });
  // 本地竞速胜出后原 promise 可能迟到 reject（detach / Internal error）：先挂 catch 防未处理拒绝。
  sendPromise.catch(() => {});
  if (timeoutMs == null) return sendPromise;
  let timer = null;
  const deadlinePromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(evalTimeoutError(timeoutMs)), timeoutMs + EVAL_TIMEOUT_GRACE_MS);
  });
  try {
    return await Promise.race([sendPromise, deadlinePromise]);
  } catch (err) {
    if (err && err.extCode === 'eval_timeout') throw err;
    const elapsedMs = Date.now() - startedAt;
    if (/internal error/i.test(String((err && err.message) || err || '')) && elapsedMs >= Math.max(0, timeoutMs - 100)) {
      throw evalTimeoutError(timeoutMs);
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function cmdEval(params) {
  const script = params && typeof params.script === 'string' ? params.script : '';
  if (!script.trim()) {
    throw extError('bad_eval', 'browser_eval 缺少 script：给一段要在页面里执行的 JavaScript 脚本。');
  }
  const tab = await resolveTargetTab(params);
  if (currentTask && !currentTask.tabId) currentTask.tabId = tab.id;
  // 剩余期限在真正执行前算（resolveTargetTab 也耗时间）：已经过点就不再下发执行。
  const remainingMs = evalRemainingMs();
  const timeoutMs = remainingMs == null ? null : Math.ceil(remainingMs);
  if (timeoutMs != null && timeoutMs <= 0) throw evalTimeoutError(timeoutMs);
  // cdpWithSession 的 finally 会释放本次会话（本地竞速超时抛错也走这条路径），队列不会被占死。
  const wire = await cdpWithSession(tab.id, EVAL_CDP_OWNER, async () => {
    const response = await evalCdpEvaluate(tab.id, script, timeoutMs);
    return formatEvalCdpResult(response);
  });
  return { tabId: tab.id, ...wire };
}

// oxlint：以下符号由 sw.js 经 importScripts 引入的其它模块（或注入页面的调用方）跨文件使用，
// 单文件分析看不到引用；这里显式引用一次，仅为消除 no-unused-vars 误报，不改变行为。
void [cmdEval];
