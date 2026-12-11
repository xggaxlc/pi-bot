import { defineExtension, defineTool, type ToolExecutionResult } from '@earendil-works/pi-durable';
import { num, obj, opt, str } from '@earendil-works/pi-schema';
import { conversationKey } from '../domain/conversation-id.js';
import { renderPrompt } from '../prompts/render.js';
import type { PluginServices } from '../runtime/services.js';
import { wrapExternal } from '../security/external-content.js';
import { prepareBrowserUploadFile } from '../runtime/browser-ext-upload.js';
import { BROWSER_EXT_CODE_EXTENSION_ERROR } from '../runtime/browser-ext-relay.js';

/**
 * 浏览器扩展工具：Bot 的一次调用 = 给扩展下发一条单步命令（snapshot/click/fill/upload/read/scroll/navigate/screenshot/close）。
 * 没有批量原语——Bot 自己凭一次快照的 uid 组合单步。写操作（click/fill/navigate/upload/close）的审批不在这里拦，
 * 走平台既有 `beforeTool` 审批链（见 `approvals.ts` 的分类）；只读类直接执行。
 *
 * 页面回来的文本一律经 `wrapExternal` 包裹后进上下文，且结果只回摘要/片段，不回整页。
 */

const MAX_PAGE_TEXT_CHARS = 20_000;

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function oneLine(text: string, max = 120): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  return collapsed.length > max ? `${collapsed.slice(0, max)}…` : collapsed;
}

function errorResult(message: string): ToolExecutionResult {
  return { output: [{ type: 'text' as const, text: message }], isError: true };
}

type ToolApi = Parameters<Parameters<typeof defineTool>[0]['execute']>[1];

async function callBrowser(
  services: PluginServices,
  api: ToolApi,
  tool: string,
  params: Record<string, unknown>,
): Promise<{ ok: true; result: Record<string, unknown> } | { ok: false; message: string }> {
  if (!services.browserExtCall) return { ok: false, message: '浏览器扩展服务未启用。' };
  const res = await services.browserExtCall({
    conversationId: conversationKey(api.conversationId),
    tool,
    params,
  });
  if (!res.ok) {
    return {
      ok: false,
      message: res.code === BROWSER_EXT_CODE_EXTENSION_ERROR ? `浏览器扩展执行失败：${res.message}` : res.message,
    };
  }
  return { ok: true, result: { ...asRecord(res.result), _assetId: res.assetId, _assetLabel: res.label } };
}

function tabLine(tab: Record<string, unknown>): string {
  const title = oneLine(asString(tab.title), 80);
  const url = oneLine(asString(tab.url), 200);
  return `- tabId=${String(tab.tabId ?? '?')}「${title}」${url}${tab.active === true ? '（当前）' : ''}`;
}

// 快照标记字面量单点：与扩展侧带出的 kind/isValueSettable/readOnly/fileHidden 字段对应，改文案只改这里（逻辑测试有对齐守卫）。
const SNAPSHOT_FILE_MARKER = '[文件控件';
const SNAPSHOT_HIDDEN_MARKER = ' [隐藏]';
const SNAPSHOT_SENSITIVE_MARKER = ' [敏感]';
const SNAPSHOT_SETTABLE_MARKER = ' [可填]';
const SNAPSHOT_READONLY_MARKER = ' [只读]';

function elementLine(el: Record<string, unknown>): string {
  const name = oneLine(asString(el.name), 120);
  const type = asString(el.type);
  const fileNote =
    asString(el.kind) === 'file'
      ? ` ${SNAPSHOT_FILE_MARKER}${asString(el.accept) ? ` accept=${oneLine(asString(el.accept), 80)}` : ''}]`
      : '';
  const settableNote =
    el.isValueSettable === true ? SNAPSHOT_SETTABLE_MARKER : el.readOnly === true ? SNAPSHOT_READONLY_MARKER : '';
  const hiddenNote = asString(el.kind) === 'file' && el.fileHidden === true ? SNAPSHOT_HIDDEN_MARKER : '';
  const sensitiveNote = el.sensitive === true ? SNAPSHOT_SENSITIVE_MARKER : '';
  const frameNote = typeof el.frameId === 'number' && el.frameId !== 0 ? ` frame=${el.frameId}` : '';
  return (
    `- ${asString(el.uid)} ${asString(el.role) || asString(el.tag)}` +
    `${name ? `「${name}」` : ''}${type ? ` type=${type}` : ''}${fileNote}${hiddenNote}${sensitiveNote}${settableNote}${frameNote}` +
    ` disabled=${el.disabled === true ? 'true' : 'false'} viewport=${el.inViewport === true ? 'true' : 'false'}`
  );
}

function formatSnapshot(result: Record<string, unknown>): ToolExecutionResult {
  const elements = Array.isArray(result.elements) ? result.elements.map(asRecord) : [];
  const tabs = Array.isArray(result.tabs) ? result.tabs.map(asRecord) : [];
  const consoleErrors = Array.isArray(result.consoleErrors) ? result.consoleErrors.map(asRecord) : [];
  const url = asString(result.url);
  const lines: string[] = [
    `页面：${oneLine(asString(result.title), 120)} ${oneLine(url, 300)}`,
    `当前标签页 tabId=${String(result.currentTabId ?? '?')}`,
  ];
  if (asString(result._assetId)) {
    lines.push(`浏览器资产：${asString(result._assetLabel) || '?'} (${asString(result._assetId)})`);
  }
  if (asString(result.revision)) {
    lines.push(`快照版本（revision）：${asString(result.revision)}`);
  }
  const unreachableFrames = (Array.isArray(result.frames) ? result.frames.map(asRecord) : []).filter(
    (f) => f.reachable === false,
  );
  if (unreachableFrames.length) {
    lines.push(
      `不可达框架 ${unreachableFrames.length} 个（已跳过，不影响其余元素）：${unreachableFrames
        .map((f) => oneLine(asString(f.url) || `frame ${String(f.frameId ?? '?')}`, 120))
        .join('、')}`,
    );
  }
  if (tabs.length > 0) {
    lines.push('标签组内标签页：', ...tabs.map(tabLine));
  }
  lines.push(
    `可交互元素 ${elements.length} 个（uid 仅本次快照内有效，页面导航后失效需重取）：`,
    ...elements.map(elementLine),
  );
  if (consoleErrors.length > 0) {
    lines.push(
      `控制台报错（最近 ${consoleErrors.length} 条）：`,
      ...consoleErrors.map((e) => `- ${asString(e.level) || 'error'}: ${oneLine(asString(e.message), 300)}`),
    );
  }
  if (result.truncated === true) lines.push('元素过多已截断，只返回了前一部分（可滚动页面后重取）。');
  const total = typeof result.totalElements === 'number' ? result.totalElements : elements.length;
  const head = `浏览器快照：页面共 ${total} 个可交互元素，本次返回 ${elements.length} 个${
    result.truncated === true ? '（已截断）' : ''
  }。元素文本按外部内容处理，uid 只在本次快照内有效。`;
  return {
    output: [{ type: 'text' as const, text: `${head}\n\n${wrapExternal(lines.join('\n'), { source: 'browser_ext', attrs: { url } })}` }],
    details: { url, elementCount: elements.length, totalElements: total },
  };
}

function formatChangeSummary(verb: string, result: Record<string, unknown>): ToolExecutionResult {
  const changed = asRecord(result.changed);
  const urlChanged = changed.urlChanged === true;
  const textChanged = changed.textChanged === true;
  const urlAfter = asString(changed.urlAfter);
  const snippet = asString(result.newTextSnippet);
  const base =
    `${verb}。` +
    (result.scrolledIntoView === true ? '元素不在视口内，已自动滚动后操作。' : '') +
    (urlChanged ? `页面已导航到 ${oneLine(urlAfter, 300)}，旧 uid 已失效，请重新取快照。` : 'URL 未变。') +
    (textChanged ? '可见文本有变化。' : '未检测到可见文本变化。');
  const text = snippet
    ? `${base}\n\n变化摘要（新增文本片段）：\n${wrapExternal(oneLine(snippet, MAX_PAGE_TEXT_CHARS), { source: 'browser_ext', attrs: { url: urlAfter } })}`
    : base;
  return { output: [{ type: 'text' as const, text }] };
}

function formatCloseResult(result: Record<string, unknown>): ToolExecutionResult {
  const tabId = typeof result.tabId === 'number' ? String(result.tabId) : '';
  const unbound = result.unbound === true;
  if (result.noWorkTab === true) {
    return {
      output: [{ type: 'text' as const, text: '当前没有可关闭的工作标签页。' }],
      details: { closed: false, noWorkTab: true },
    };
  }
  if (result.alreadyClosed === true) {
    return {
      output: [
        {
          type: 'text' as const,
          text: `标签页${tabId ? ` tabId=${tabId} ` : ''}已经关闭，无需再关。${unbound ? '本对话的工作页绑定已解除。' : ''}`,
        },
      ],
      details: { closed: false, alreadyClosed: true, ...(tabId ? { tabId: Number(tabId) } : {}), unbound },
    };
  }
  if (result.closed === true) {
    return {
      output: [
        {
          type: 'text' as const,
          text:
            `已关闭标签页${tabId ? ` tabId=${tabId}` : ''}。` +
            (unbound
              ? '本对话的工作页绑定已解除，下次 browser_navigate 会新建工作标签页。'
              : '本对话的工作页绑定保持不变。'),
        },
      ],
      details: { closed: true, ...(tabId ? { tabId: Number(tabId) } : {}), unbound },
    };
  }
  return errorResult('浏览器扩展没有返回关闭结果。');
}

export function createBrowserExtPlugin(services: PluginServices) {
  const tabIdParam = opt(num({ description: '可选。标签页 ID；省略时用本对话的工作标签页。' }));
  const assetIdParam = opt(
    str({ description: '可选。浏览器资产 ID，多个资产连接时指定（见快照中的资产标识或报错列出的可选资产）；省略时用唯一已连接资产。' }),
  );

  const snapshotTool = defineTool({
    name: 'browser_snapshot',
    deferred: true,
    description: renderPrompt('tools/browser_snapshot'),
    parameters: obj({ tabId: tabIdParam, assetId: assetIdParam }),
    execute: async (rawArgs, api) => {
      const args = (rawArgs ?? {}) as { tabId?: number; assetId?: string };
      const res = await callBrowser(services, api, 'snapshot', { tabId: args.tabId, assetId: args.assetId });
      return res.ok ? formatSnapshot(res.result) : errorResult(res.message);
    },
  });

  const clickTool = defineTool({
    name: 'browser_click',
    deferred: true,
    description: renderPrompt('tools/browser_click'),
    parameters: obj({
      uid: str({ description: '快照返回的元素 uid（仅当次快照内有效）。' }),
      tabId: tabIdParam,
      assetId: assetIdParam,
    }),
    execute: async (rawArgs, api) => {
      const args = (rawArgs ?? {}) as { uid?: string; tabId?: number; assetId?: string };
      if (!args.uid) return errorResult('browser_click 缺少 uid：先取快照拿到元素 uid 再点。');
      const res = await callBrowser(services, api, 'click', { uid: args.uid, tabId: args.tabId, assetId: args.assetId });
      if (!res.ok) return errorResult(res.message);
      if (res.result.blocked === true && asString(res.result.blockedReason) === 'file_chooser') {
        const msg =
          asString(res.result.message) || '该元素是文件选择口，请改用 browser_upload 工具并提供工作区文件路径。';
        const trigger = asString(res.result.trigger);
        const accept = asString(res.result.accept);
        const inputId = asString(res.result.inputId);
        const meta = [
          trigger ? `触发=${trigger}` : '',
          inputId ? `inputId=${oneLine(inputId, 80)}` : '',
          accept ? `accept=${oneLine(accept, 80)}` : '',
          res.result.disabled === true ? '控件已禁用' : '',
        ]
          .filter(Boolean)
          .join('，');
        return {
          output: [
            {
              type: 'text' as const,
              text: `未触发点击 ${args.uid}：${msg}${meta ? `（${meta}）` : ''}`,
            },
          ],
          details: {
            uid: args.uid,
            clicked: false,
            blocked: true,
            blockedReason: 'file_chooser',
            trigger: trigger || 'file_input',
            suggestedTool: 'browser_upload',
            ...(inputId ? { inputId } : {}),
            ...(accept ? { accept } : {}),
          },
        };
      }
      return formatChangeSummary(`已点击 ${args.uid}`, res.result);
    },
  });

  const fillTool = defineTool({
    name: 'browser_fill',
    deferred: true,
    description: renderPrompt('tools/browser_fill'),
    parameters: obj({
      uid: str({ description: '快照返回的元素 uid（仅当次快照内有效）。' }),
      text: str({ description: '要填进该输入框的文本（整段替换）。密码/验证码/银行卡/证件号等敏感字段会被扩展跳过，不回显已填内容。' }),
      tabId: tabIdParam,
      assetId: assetIdParam,
    }),
    execute: async (rawArgs, api) => {
      const args = (rawArgs ?? {}) as { uid?: string; text?: string; tabId?: number; assetId?: string };
      if (!args.uid) return errorResult('browser_fill 缺少 uid：先取快照拿到元素 uid 再填。');
      const res = await callBrowser(services, api, 'fill', { uid: args.uid, text: args.text ?? '', tabId: args.tabId, assetId: args.assetId });
      if (!res.ok) return errorResult(res.message);
      const r = res.result;
      const skippedSensitive = typeof r.skippedSensitive === 'number' ? r.skippedSensitive : 0;
      if (r.skipped === true || skippedSensitive > 0) {
        return {
          output: [
            {
              type: 'text' as const,
              text: `已跳过 ${skippedSensitive || 1} 个敏感字段（uid=${args.uid}）：密码/验证码/银行卡/证件号等不填写、不回显。`,
            },
          ],
          details: { uid: args.uid, skipped: true, skippedSensitive: skippedSensitive || 1 },
        };
      }
      return {
        output: [
          {
            type: 'text' as const,
            text: `已填写 ${args.uid}（${asString(r.tag) || 'input'}${asString(r.type) ? `，${asString(r.type)}` : ''}，${String(r.valueLength ?? (args.text?.length ?? 0))} 字符）。已填内容未回显。`,
          },
        ],
      };
    },
  });

  const uploadTool = defineTool({
    name: 'browser_upload',
    deferred: true,
    description: renderPrompt('tools/browser_upload'),
    parameters: obj({
      uid: str({ description: '快照返回的元素 uid（文件控件 input[type=file]（含被藏起来的），或拖放上传区容器）。' }),
      filePath: str({ description: '要上传的平台侧文件路径，相对当前工作区或绝对路径，但必须在工作区内；上限 10MB。' }),
      tabId: tabIdParam,
      assetId: assetIdParam,
    }),
    execute: async (rawArgs, api, ctx) => {
      const args = (rawArgs ?? {}) as { uid?: string; filePath?: string; tabId?: number; assetId?: string };
      if (!args.uid) return errorResult('browser_upload 缺少 uid：先取快照找到文件控件的 uid。');
      const filePath = (args.filePath ?? '').trim();
      if (!filePath) return errorResult('browser_upload 缺少 filePath：给出要上传的平台侧文件路径。');
      const env = api.env;
      if (!env) return errorResult('当前会话没有文件执行环境，无法读取要上传的文件。');
      const rootRes = await env.absolutePath('.', ctx);
      if (!rootRes || rootRes.ok === false) return errorResult('无法确定当前工作区路径，上传已取消。');
      const prepared = await prepareBrowserUploadFile({ workspaceRoot: rootRes.value, filePath });
      if ('error' in prepared) return errorResult(prepared.error);
      const res = await callBrowser(services, api, 'upload', {
        uid: args.uid,
        tabId: args.tabId,
        assetId: args.assetId,
        fileData: prepared.fileData,
      });
      if (!res.ok) return errorResult(res.message);
      const files = Array.isArray(res.result.files) ? res.result.files.map(asRecord) : [];
      const readback = files
        .map((f) => `${oneLine(asString(f.name), 120) || '?'}（${String(f.size ?? '?')} 字节）`)
        .join('、');
      return {
        output: [
          {
            type: 'text' as const,
            text: `已把 ${prepared.fileData.filename}（${prepared.fileData.size} 字节）${asString(res.result.mode) === 'drop' ? `通过拖放投放给元素 ${args.uid}` : `塞进文件控件 ${args.uid}`}${readback ? `，页面回读：${readback}` : ''}。文件内容未回显。`,
          },
        ],
      };
    },
  });

  const readTool = defineTool({
    name: 'browser_read',
    deferred: true,
    description: renderPrompt('tools/browser_read'),
    parameters: obj({
      uid: opt(str({ description: '快照返回的元素 uid；省略时读取当前页可见区域文本。' })),
      tabId: tabIdParam,
      assetId: assetIdParam,
    }),
    execute: async (rawArgs, api) => {
      const args = (rawArgs ?? {}) as { uid?: string; tabId?: number; assetId?: string };
      const res = await callBrowser(services, api, 'read', { uid: args.uid, tabId: args.tabId, assetId: args.assetId });
      if (!res.ok) return errorResult(res.message);
      const text = asString(res.result.text).slice(0, MAX_PAGE_TEXT_CHARS);
      const truncated = res.result.truncated === true || asString(res.result.text).length > MAX_PAGE_TEXT_CHARS;
      const note = truncated ? '\n…（已截断）' : '';
      return {
        output: [
          {
            type: 'text' as const,
            text: `${wrapExternal(text || '（无可见文本）', { source: 'browser_ext', attrs: { url: asString(res.result.url) } })}${note}`,
          },
        ],
      };
    },
  });

  const scrollTool = defineTool({
    name: 'browser_scroll',
    deferred: true,
    description: renderPrompt('tools/browser_scroll'),
    parameters: obj({
      uid: opt(str({ description: '可选。把该元素滚动进视口；与 direction 二选一。' })),
      direction: opt(str({ description: '可选。up / down，配合 amount 滚动页面；与 uid 二选一。' })),
      amount: opt(num({ description: '可选。滚动像素数，默认 600。' })),
      tabId: tabIdParam,
      assetId: assetIdParam,
    }),
    execute: async (rawArgs, api) => {
      const args = (rawArgs ?? {}) as { uid?: string; direction?: string; amount?: number; tabId?: number; assetId?: string };
      const res = await callBrowser(services, api, 'scroll', {
        uid: args.uid,
        direction: args.direction,
        amount: args.amount,
        tabId: args.tabId,
        assetId: args.assetId,
      });
      if (!res.ok) return errorResult(res.message);
      return {
        output: [{ type: 'text' as const, text: asString(res.result.message) || '已滚动页面。' }],
      };
    },
  });

  const navigateTool = defineTool({
    name: 'browser_navigate',
    deferred: true,
    description: renderPrompt('tools/browser_navigate'),
    parameters: obj({
      url: str({ description: '要打开的网址，必须是 http:// 或 https:// 开头。' }),
      tabId: tabIdParam,
      assetId: assetIdParam,
    }),
    execute: async (rawArgs, api) => {
      const args = (rawArgs ?? {}) as { url?: string; tabId?: number; assetId?: string };
      const url = (args.url ?? '').trim();
      if (!/^https?:\/\//i.test(url)) return errorResult('browser_navigate 只支持 http:// 或 https:// 地址。');
      const res = await callBrowser(services, api, 'navigate', { url, tabId: args.tabId, assetId: args.assetId });
      if (!res.ok) return errorResult(res.message);
      const after = asString(res.result.urlAfter) || url;
      return {
        output: [
          {
            type: 'text' as const,
            text: `已导航到 ${oneLine(after, 300)}。旧快照 uid 已失效，请重新取快照再操作。`,
          },
        ],
        details: { url: after },
      };
    },
  });

  const closeTool = defineTool({
    name: 'browser_close',
    deferred: true,
    description: renderPrompt('tools/browser_close'),
    parameters: obj({ tabId: tabIdParam, assetId: assetIdParam }),
    execute: async (rawArgs, api) => {
      const args = (rawArgs ?? {}) as { tabId?: number; assetId?: string };
      const res = await callBrowser(services, api, 'close', { tabId: args.tabId, assetId: args.assetId });
      if (!res.ok) return errorResult(res.message);
      return formatCloseResult(res.result);
    },
  });

  const screenshotTool = defineTool({
    name: 'browser_screenshot',
    deferred: true,
    description: renderPrompt('tools/browser_screenshot'),
    parameters: obj({ tabId: tabIdParam, assetId: assetIdParam }),
    execute: async (rawArgs, api) => {
      const args = (rawArgs ?? {}) as { tabId?: number; assetId?: string };
      const res = await callBrowser(services, api, 'screenshot', { tabId: args.tabId, assetId: args.assetId });
      if (!res.ok) return errorResult(res.message);
      const data = asString(res.result.data);
      if (!data) return errorResult('浏览器扩展未返回截图数据。');
      const mimeType = asString(res.result.mimeType) || 'image/png';
      return {
        output: [
          { type: 'text' as const, text: '浏览器当前标签页截图（页面内容按外部内容处理）：' },
          { type: 'image' as const, data, mimeType },
        ],
        details: { mimeType, bytesApprox: Math.round((data.length * 3) / 4) },
      };
    },
  });

  return defineExtension({
    name: 'browser-ext',
    tools: [snapshotTool, clickTool, fillTool, uploadTool, readTool, scrollTool, navigateTool, closeTool, screenshotTool],
  });
}
