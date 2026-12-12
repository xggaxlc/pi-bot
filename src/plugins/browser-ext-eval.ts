/**
 * 浏览器扩展「页面内执行脚本」工具（第 18 个，也是第一个高危工具）：
 * Bot 给一段 JavaScript，扩展用 CDP `Runtime.evaluate` 在页面主世界执行并回传 JSON 值。
 *
 * 两道门（口径已定，不在本文件另发明）：
 *   1. 功能开关 `browser.allowEval` 默认关闭：关时 `browser-ext.ts` **不注册**这个工具；
 *      这里在每次执行时再复检一次 —— 已载入工具的会话在开关关掉后再次调用，要明确报
 *      「去 设置 → 浏览器 打开」，不能悄悄执行。
 *   2. 审批完全走全局安全预设：工具在 `BROWSER_WRITE_TOOLS` 里，所以开放=不弹、标准=弹、
 *      严格=拒。这里不硬编码必弹、不加「记住本次」、不改审批文案。
 *
 * 脚本长度没有上限（审批卡展示完整脚本）；返回值的截断在扩展侧 `sw/cmd-eval.js` 做，
 * 平台侧只把截断信息如实转述（显示前多少字符、共多少字符）。
 */
import { defineTool, type ToolExecutionResult } from '@earendil-works/pi-durable';
import { obj, str } from '@earendil-works/pi-schema';
import { BROWSER_EVAL_DISABLED_MESSAGE } from '../contracts/browser-capability.js';
import { isBrowserEvalEnabled } from '../domain/browser-capability.js';
import { renderPrompt } from '../prompts/render.js';
import type { PluginServices } from '../runtime/services.js';
import { asString, errorResult, oneLine } from './browser-ext-format.js';
import { assetIdParam, callBrowser, tabIdParam } from './browser-ext-kit.js';

export { BROWSER_EVAL_DISABLED_MESSAGE };

/** 扩展回来的结果 → 给模型看的文本。纯函数（无 IO），命令层与工具层共用一份口径由测试盯。 */
export function formatEvalResult(result: Record<string, unknown>): ToolExecutionResult {
  const tabId = typeof result.tabId === 'number' ? result.tabId : null;
  const where = tabId != null ? `（tabId=${tabId}）` : '';

  if (result.hasValue === false) {
    return {
      output: [{ type: 'text' as const, text: `脚本已在页面执行${where}。(无返回值)` }],
      details: { tabId, hasValue: false, truncated: false, totalChars: 0 },
    };
  }

  const unserializableReason = asString(result.unserializableReason);
  if (unserializableReason) {
    return {
      output: [
        {
          type: 'text' as const,
          text: `脚本已在页面执行${where}，但返回值无法序列化为 JSON：${oneLine(unserializableReason, 400)}`,
        },
      ],
      details: { tabId, hasValue: true, serializable: false, truncated: false, totalChars: 0 },
    };
  }

  const valueText = asString(result.valueText);
  const truncated = result.truncated === true;
  const totalChars = typeof result.totalChars === 'number' ? Math.round(result.totalChars) : valueText.length;
  const note = truncated
    ? `\n（返回值过长，已截断：只显示前 ${valueText.length} 字符，共 ${totalChars} 字符。）`
    : '';
  return {
    output: [{ type: 'text' as const, text: `脚本已在页面执行${where}。返回值（JSON）：${valueText}${note}` }],
    details: { tabId, hasValue: true, serializable: true, truncated, totalChars },
  };
}

export function createBrowserExtEvalTool(services: PluginServices) {
  return defineTool({
    name: 'browser_eval',
    deferred: true,
    description: renderPrompt('tools/browser_eval'),
    parameters: obj({
      script: str({
        description:
          '要在页面里执行的 JavaScript 脚本，没有长度上限；在页面主世界运行，页面能看到脚本本身，能读页面数据、改页面、用页面身份发请求。返回值按 JSON 回传，不可序列化会说明原因；Promise 会被 await，但超过回执期限会被中止（eval_timeout）；抛错时回执带错误信息与行号。',
      }),
      tabId: tabIdParam,
      assetId: assetIdParam,
    }),
    execute: async (rawArgs, api) => {
      // 执行时复检开关：工具注册是启动时的快照，会话里缓存的调用要在关掉开关后被明确拒绝。
      if (!isBrowserEvalEnabled()) return errorResult(BROWSER_EVAL_DISABLED_MESSAGE);
      const args = (rawArgs ?? {}) as { script?: unknown; tabId?: number; assetId?: string };
      if (typeof args.script !== 'string' || args.script.trim() === '') {
        return errorResult('browser_eval 缺少 script：给一段要在页面里执行的 JavaScript 脚本（没有长度上限）。');
      }
      const res = await callBrowser(services, api, 'eval', {
        script: args.script,
        tabId: args.tabId,
        assetId: args.assetId,
      });
      return res.ok ? formatEvalResult(res.result) : errorResult(res.message);
    },
  });
}

