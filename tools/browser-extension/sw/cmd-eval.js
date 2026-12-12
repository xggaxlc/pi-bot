// // 页面内执行脚本（第 18 个工具 browser_eval）：经现有 CDP 通道在标签页主世界执行脚本。
// 职责边界：这条命令能读页面数据、能改页面、能以页面身份发请求，所以平台侧默认不注册、走写入审批
// （开关与审批都在平台侧，见 src/plugins/browser-ext-eval.ts）；这里只做执行与结果回传，不另判权限。
// 依赖（调用时）：state（extError、currentTask）、cdp（cdpWithSession/cdpSend 引用计数会话）、
// groups（resolveTargetTab 作用域校验：模型点名的 tabId 必须属于本对话标签组）。
// 关键约束：
//   - 用 CDP `Runtime.evaluate`（expression / awaitPromise / returnByValue / userGesture），
//     不用 chrome.scripting.executeScript，也不用 new Function —— 那两条会被页面 CSP 拦；
//     主世界执行意味着页面里的脚本能看到本次执行本身，这一点在工具描述里如实写明。
//   - 返回值按 JSON 回传：不可序列化时在回执里说明原因（类型/描述），不假装成功回了值；
//     undefined 明确写「(无返回值)」；太长时截断并带总长度（与平台侧读文本同一档上限）。
//   - 异常一律映射成 `eval_error`，错误信息（含栈里的行号线索）原样带回。

const EVAL_CDP_OWNER = 'eval';
/** 返回值文本上限：与平台侧 `MAX_PAGE_TEXT_CHARS`（browser-ext-format.ts）对齐，超长截断并报总长度。 */
const EVAL_RESULT_MAX_CHARS = 20000;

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

async function cmdEval(params) {
  const script = params && typeof params.script === 'string' ? params.script : '';
  if (!script.trim()) {
    throw extError('bad_eval', 'browser_eval 缺少 script：给一段要在页面里执行的 JavaScript 脚本。');
  }
  const tab = await resolveTargetTab(params);
  if (currentTask && !currentTask.tabId) currentTask.tabId = tab.id;
  const wire = await cdpWithSession(tab.id, EVAL_CDP_OWNER, async () => {
    const response = await cdpSend(tab.id, 'Runtime.evaluate', {
      expression: script,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
    return formatEvalCdpResult(response);
  });
  return { tabId: tab.id, ...wire };
}
