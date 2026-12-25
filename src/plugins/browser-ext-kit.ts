/**
 * 浏览器扩展工具里跨文件共用的东西：`callBrowser`（调扩展的统一入口）与所有工具共用的
 * `tabId` / `assetId` 参数描述。放在单独文件里，是为了让 `browser-ext.ts`（单步工具）和
 * `browser-ext-net.ts`（抓请求工具）共用同一份实现，既不互相 import 成环，也给
 * check:arch 的 800 行上限留余量。纯格式化的东西在 `browser-ext-format.ts`。
 */
import { defineTool } from '@earendil-works/pi-durable';
import { num, opt, str } from '@earendil-works/pi-schema';
import { conversationKey } from '../domain/conversation-id.js';
import type { PluginServices } from '../runtime/services.js';
import { browserExtBuiltinVersion } from '../runtime/browser-ext-package.js';
import { BROWSER_EXT_CODE_EXTENSION_ERROR } from '../runtime/browser-ext-relay.js';
import { asRecord, formatBrowserExtOutdatedHint, formatExtensionError } from './browser-ext-format.js';

type ToolApi = Parameters<Parameters<typeof defineTool>[0]['execute']>[1];
type EnvApi = NonNullable<ToolApi['env']>;
type ToolCtx = Parameters<Parameters<typeof defineTool>[0]['execute']>[2];

/** 实时读取当前资产的扩展版本：只在失败且确认为 outdated 时返回提示行，其余返回空串。 */
function browserExtOutdatedHintForAsset(services: PluginServices, assetId: string | undefined): string {
  const reported = assetId ? services.browserExtAssetVersion?.(assetId) : undefined;
  return reported ? formatBrowserExtOutdatedHint(reported, browserExtBuiltinVersion()) : '';
}

/** 给扩展下发一条命令；`timeoutMs` 由调用方按命令耗时期望给（批量/等待比单步久）。 */
async function callBrowser(
  services: PluginServices,
  api: ToolApi,
  tool: string,
  params: Record<string, unknown>,
  options?: { timeoutMs?: number },
): Promise<{ ok: true; result: Record<string, unknown> } | { ok: false; message: string }> {
  if (!services.browserExtCall) return { ok: false, message: '浏览器扩展服务未启用。' };
  const res = await services.browserExtCall({
    conversationId: conversationKey(api.conversationId),
    tool,
    params,
    ...(options?.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
  });
  if (!res.ok) {
    // 错误码得原样带到回执里（见 formatExtensionError），模型才能复用已有应对策略。
    const base = formatExtensionError(res.code, res.message, res.code === BROWSER_EXT_CODE_EXTENSION_ERROR);
    // 实时读取当前资产的扩展版本：只在失败且确认为 outdated 时追加提示，避免成功回执刷屏或误导。
    const hint = browserExtOutdatedHintForAsset(services, res.assetId);
    return {
      ok: false,
      message: hint ? `${base}\n${hint}` : base,
    };
  }
  return { ok: true, result: { ...asRecord(res.result), _assetId: res.assetId, _assetLabel: res.label } };
}

/** 工具参数：标签页与浏览器资产选择（所有浏览器工具共用同一份描述）。 */
const tabIdParam = opt(num({ description: '可选。标签页 ID；省略时用本对话的工作标签页。' }));

const assetIdParam = opt(
  str({
    description:
      '可选。浏览器名称或资产 ID；留空且只有一个已连接浏览器时直接用它。多个浏览器连接时用名称指定（见快照里的「浏览器名称」或报错列出的名字）。',
  }),
);

export type { ToolApi, EnvApi, ToolCtx };
export { browserExtOutdatedHintForAsset, callBrowser, tabIdParam, assetIdParam };
