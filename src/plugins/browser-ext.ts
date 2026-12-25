import { defineExtension, defineTool, type ToolExecutionResult } from '@earendil-works/pi-durable';
import { arr, bool, num, obj, opt, str } from '@earendil-works/pi-schema';
import { conversationKey } from '../domain/conversation-id.js';
import { renderPrompt } from '../prompts/render.js';
import type { PluginServices } from '../runtime/services.js';
import { wrapExternal } from '../security/external-content.js';
import { prepareBrowserUploadFile } from '../runtime/browser-ext-upload.js';
import {
  MAX_PAGE_TEXT_CHARS,
  asRecord,
  asString,
  errorResult,
  formatActResult,
  formatChangeSummary,
  formatCloseResult,
  formatFindResult,
  formatNavigateResult,
  formatSelectResult,
  formatSnapshot,
  formatUploadResult,
  formatWaitResult,
  oneLine,
} from './browser-ext-format.js';
import { assetIdParam, browserExtOutdatedHintForAsset, callBrowser, tabIdParam } from './browser-ext-kit.js';
import { createBrowserExtNetworkTools } from './browser-ext-net.js';
import { createBrowserExtEmulateTool } from './browser-ext-emulate.js';
import { createBrowserExtEvalTool } from './browser-ext-eval.js';
import { isBrowserEvalEnabled } from '../domain/browser-capability.js';

/**
 * 浏览器扩展工具：Bot 的一次调用 = 给扩展下发一条单步命令（snapshot/click/fill/upload/read/scroll/navigate/screenshot/close/wait/act/network/networkDetail/har；eval 受开关控制，见下）。
 * 没有批量原语——Bot 自己凭一次快照的 uid 组合单步。写操作（click/fill/navigate/upload/close）的审批不在这里拦，
 * 走平台既有 `beforeTool` 审批链（见 `approvals.ts` 的分类）；只读类直接执行。
 *
 * 页面回来的文本一律经 `wrapExternal` 包裹后进上下文，且结果只回摘要/片段，不回整页。
 */
/**
 * 这个插件声明的全部浏览器工具名（静态清单，含被开关关掉、本次未注册的 browser_eval）。
 *
 * 为什么需要它：工具注册是启动时快照，开关关着时 browser_eval 不在注册表里，但它仍是真实工具——
 * 界面标签表（web TOOL_LABELS）是静态的，标签不随开关消失。标签测试若拿运行时注册表做孤儿判据，
 * 开关一关就误报孤儿标签，逼人删标签或把工具无条件注册，两条都错。所以孤儿检查以本清单为准；
 * 同时开态注册表必须与本清单恰好一致（由 test/browser-ext-eval.test.ts 钉住，防清单漂移）。
 */
/**
 * 单张浏览器截图允许继续向下游（会话/ACP HTTP/stdio JSON）透传的 base64 字符数硬上限。
 * 取 4 MiB base64 字符（约 3 MiB 原始图片），低于 pi-durable DEFAULT_IMAGE_LIMITS.maxBytes（4.5 MiB）
 * 与常见模型 API 5 MB 图片上限，避免非整页大图经多份 JSON 拷贝放大内存。
 */
export const MAX_SCREENSHOT_BASE64_CHARS = 4 * 1024 * 1024;
/** 非整页与整页截图共用的单边像素硬上限（与扩展侧 FULL_PAGE_MAX_SIDE = 4000 对齐）。 */
export const MAX_SCREENSHOT_EDGE = 4000;
/** 同一会话最多允许同时进行 1 张截图，防止 MCP Promise.all 放大内存与 CDP 抢焦点。 */
export const MAX_CONCURRENT_SCREENSHOTS_PER_CONV = 1;
/** 全局最多允许同时进行 2 张截图，避免多会话并发叠加峰值内存。 */
export const MAX_CONCURRENT_SCREENSHOTS_GLOBAL = 2;

let activeScreenshotsGlobal = 0;
const activeScreenshotsByConversation = new Map<string, number>();

function parsePngDimensionsFromBase64Prefix(data: string): { width: number; height: number } | null {
  try {
    const buf = Buffer.from(data.slice(0, 40), 'base64');
    if (buf.length < 24) return null;
    const isPng =
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47 &&
      buf[4] === 0x0d &&
      buf[5] === 0x0a &&
      buf[6] === 0x1a &&
      buf[7] === 0x0a &&
      buf[12] === 0x49 &&
      buf[13] === 0x48 &&
      buf[14] === 0x44 &&
      buf[15] === 0x52;
    if (!isPng) return null;
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    return width > 0 && height > 0 ? { width, height } : null;
  } catch {
    return null;
  }
}

export function formatOversizeScreenshotFallback(input: {
  mimeType: string;
  fullPage: boolean;
  width: number | null;
  height: number | null;
  contentWidth?: number | null;
  contentHeight?: number | null;
  scaled?: boolean;
  base64Chars: number;
  reason: 'base64_limit' | 'dimension_limit';
}) {
  const bytesApprox = Math.round((input.base64Chars * 3) / 4);
  const mbText = (bytesApprox / (1024 * 1024)).toFixed(2);
  const limitMbText = (Math.floor((MAX_SCREENSHOT_BASE64_CHARS * 3) / 4) / (1024 * 1024)).toFixed(1);
  const sizeText = input.width && input.height ? `${input.width}×${input.height} px` : '尺寸未知';
  const reasonText =
    input.reason === 'base64_limit'
      ? `base64 长度 ${input.base64Chars} 字符（约 ${mbText} MB），超过单张上限 ${MAX_SCREENSHOT_BASE64_CHARS} 字符（约 ${limitMbText} MB）`
      : `尺寸 ${sizeText} 超过单边上限 ${MAX_SCREENSHOT_EDGE} px`;
  const text =
    `截图已降级为文字说明（未下发图片数据）：${reasonText}。
` +
    `建议调整参数后重试：用 browser_emulate 调小视口/DPR（例如 device: "desktop-1280" 或 deviceScaleFactor: 1）；` +
    `若是长页面，可传 fullPage: true 让扩展等比缩放到 ${MAX_SCREENSHOT_EDGE} px 内；` +
    `若只需提取页面信息，可改用 browser_snapshot 或 browser_read。`;
  return {
    output: [{ type: 'text' as const, text }],
    details: {
      mimeType: input.mimeType,
      fullPage: input.fullPage,
      width: input.width,
      height: input.height,
      contentWidth: input.contentWidth ?? null,
      contentHeight: input.contentHeight ?? null,
      scaled: input.scaled === true,
      bytesApprox,
      base64Chars: input.base64Chars,
      dropped: true,
      reason: input.reason,
      limitBase64Chars: MAX_SCREENSHOT_BASE64_CHARS,
      limitEdge: MAX_SCREENSHOT_EDGE,
    },
  };
}

export const BROWSER_EXT_DECLARED_TOOL_NAMES: readonly string[] = [
  'browser_snapshot',
  'browser_find',
  'browser_select',
  'browser_click',
  'browser_fill',
  'browser_upload',
  'browser_wait',
  'browser_act',
  'browser_read',
  'browser_scroll',
  'browser_navigate',
  'browser_close',
  'browser_screenshot',
  'browser_network',
  'browser_network_detail',
  'browser_har',
  'browser_emulate',
  'browser_eval',
];

export function createBrowserExtPlugin(
  services: PluginServices,
  options?: { includeEval?: boolean },
) {
  const snapshotTool = defineTool({
    name: 'browser_snapshot',
    deferred: true,
    description: renderPrompt('tools/browser_snapshot'),
    parameters: obj({
      offset: opt(num({ description: '可选。从第几个可交互元素开始列出（默认 0）；只影响列表，不影响 uid。' })),
      limit: opt(num({ description: '可选。本次最多列出多少个元素；超出字符预算时会更少。' })),
      tabId: tabIdParam,
      assetId: assetIdParam,
    }),
    execute: async (rawArgs, api) => {
      const args = (rawArgs ?? {}) as { offset?: number; limit?: number; tabId?: number; assetId?: string };
      const res = await callBrowser(services, api, 'snapshot', {
        offset: args.offset,
        limit: args.limit,
        tabId: args.tabId,
        assetId: args.assetId,
      });
      return res.ok ? formatSnapshot(res.result) : errorResult(res.message);
    },
  });

  const findTool = defineTool({
    name: 'browser_find',
    deferred: true,
    description: renderPrompt('tools/browser_find'),
    parameters: obj({
      text: opt(str({ description: '可选。按可见文本包含匹配（不区分大小写）。' })),
      role: opt(str({ description: '可选。按 ARIA role 匹配（含 HTML 隐式 role，如 button/textbox/combobox）。' })),
      label: opt(str({ description: '可选。按 label/aria-label/aria-labelledby 的文本匹配。' })),
      placeholder: opt(str({ description: '可选。按 placeholder 属性匹配。' })),
      testid: opt(str({ description: '可选。按 data-testid / data-test-id 属性匹配。' })),
      scope: opt(str({ description: '可选。把查找范围限定在某个元素（快照 uid）内部。' })),
      limit: opt(num({ description: '可选。最多返回多少个匹配（默认 10，上限 50）。' })),
      tabId: tabIdParam,
      assetId: assetIdParam,
    }),
    execute: async (rawArgs, api) => {
      const args = (rawArgs ?? {}) as Record<string, unknown>;
      const criteria = [args.text, args.role, args.label, args.placeholder, args.testid].filter(
        (value) => typeof value === 'string' && value.trim(),
      );
      if (criteria.length === 0) {
        return errorResult('browser_find 至少给一个匹配字段：text / role / label / placeholder / testid。');
      }
      const res = await callBrowser(services, api, 'find', {
        text: args.text,
        role: args.role,
        label: args.label,
        placeholder: args.placeholder,
        testid: args.testid,
        // 注意：wire 上的 scope 是平台注入的会话作用域（relay 会覆盖），容器限定必须走 scopeUid。
        scopeUid: args.scope,
        limit: args.limit,
        tabId: args.tabId,
        assetId: args.assetId,
      });
      return res.ok ? formatFindResult(res.result) : errorResult(res.message);
    },
  });

  const selectTool = defineTool({
    name: 'browser_select',
    deferred: true,
    description: renderPrompt('tools/browser_select'),
    parameters: obj({
      uid: str({ description: '快照里选择框的 uid（原生 select 或 role=combobox/listbox 的自定义下拉）。' }),
      label: opt(str({ description: '可选。要选中的选项文本；与 value 同时给时以 label 为准。' })),
      value: opt(str({ description: '可选。要选中的 option value。' })),
      index: opt(num({ description: '可选。要选中的 option 序号（从 0 开始）。' })),
      tabId: tabIdParam,
      assetId: assetIdParam,
    }),
    execute: async (rawArgs, api) => {
      const args = (rawArgs ?? {}) as { uid?: string; label?: string; value?: string; index?: number; tabId?: number; assetId?: string };
      if (!args.uid) return errorResult('browser_select 缺少 uid：先取快照找到选择框的 uid。');
      const hasLabel = typeof args.label === 'string' && args.label.trim() !== '';
      const hasValue = typeof args.value === 'string' && args.value.trim() !== '';
      const hasIndex = typeof args.index === 'number';
      if (!hasLabel && !hasValue && !hasIndex) {
        return errorResult('browser_select 需要 label / value / index 之一。');
      }
      if (hasIndex && (!Number.isInteger(args.index) || (args.index as number) < 0)) {
        return errorResult('browser_select 的 index 必须是从 0 开始的整数。');
      }
      const res = await callBrowser(services, api, 'select', {
        uid: args.uid,
        label: args.label,
        value: args.value,
        index: args.index,
        tabId: args.tabId,
        assetId: args.assetId,
      });
      return res.ok ? formatSelectResult(res.result) : errorResult(res.message);
    },
  });

  const clickTool = defineTool({
    name: 'browser_click',
    deferred: true,
    description: renderPrompt('tools/browser_click'),
    parameters: obj({
      uid: opt(str({ description: '快照或 browser_find 返回的元素 uid（仅当次快照内有效）；与 x/y 二选一。' })),
      x: opt(num({ description: '可选。视口 X 坐标（CSS 像素），需与 y 同传、用于兜底点击无 uid 的位置。' })),
      y: opt(num({ description: '可选。视口 Y 坐标（CSS 像素），需与 x 同传、用于兜底点击无 uid 的位置。' })),
      tabId: tabIdParam,
      assetId: assetIdParam,
    }),
    execute: async (rawArgs, api) => {
      const args = (rawArgs ?? {}) as { uid?: string; x?: number; y?: number; tabId?: number; assetId?: string };
      const uid = typeof args.uid === 'string' ? args.uid.trim() : '';
      const hasX = args.x !== undefined && args.x !== null;
      const hasY = args.y !== undefined && args.y !== null;
      const hasCoords = hasX || hasY;
      if (uid && hasCoords) {
        return errorResult('browser_click 的 uid 和 x/y 只能二选一：有 uid 就只传 uid，按坐标点就只传 x 和 y。');
      }
      if (
        hasCoords &&
        !(hasX && hasY && typeof args.x === 'number' && Number.isFinite(args.x) && typeof args.y === 'number' && Number.isFinite(args.y))
      ) {
        return errorResult('browser_click 按坐标点击需要同时提供有限数字 x 和 y（视口 CSS 像素）。');
      }
      if (!uid && !hasCoords) {
        return errorResult('browser_click 缺少 uid：先取快照拿到元素 uid 再点（也可传视口坐标 x 和 y）。');
      }
      const clickCoords = !uid && hasCoords ? { x: args.x as number, y: args.y as number } : null;
      const targetLabel = uid || `坐标 (${clickCoords!.x}, ${clickCoords!.y})`;
      const payload = uid
        ? { uid, tabId: args.tabId, assetId: args.assetId }
        : { x: clickCoords!.x, y: clickCoords!.y, tabId: args.tabId, assetId: args.assetId };
      const res = await callBrowser(services, api, 'click', payload);
      if (!res.ok) return errorResult(res.message);
      if (res.result.blocked === true && asString(res.result.blockedReason) === 'file_chooser') {
        const msg =
          asString(res.result.message) || '该元素是文件选择口，请改用 browser_upload 工具并提供工作区文件路径。';
        const trigger = asString(res.result.trigger);
        const accept = asString(res.result.accept);
        const inputId = asString(res.result.inputId);
        const uploadUid = asString(res.result.uploadUid);
        const capturedInput = res.result.capturedInput === true && Boolean(uploadUid);
        const fullMsg = capturedInput && !msg.includes(uploadUid)
          ? `${msg}已捕获该文件控件，可直接对 uid=${uploadUid} 调用 browser_upload。`
          : msg;
        const meta = [
          trigger ? `触发=${trigger}` : '',
          inputId ? `inputId=${oneLine(inputId, 80)}` : '',
          accept ? `accept=${oneLine(accept, 80)}` : '',
          res.result.disabled === true ? '控件已禁用' : '',
        ]
          .filter(Boolean)
          .join('，');
        return {
          output: [{ type: 'text' as const, text: `未触发点击 ${targetLabel}：${fullMsg}${meta ? `（${meta}）` : ''}` }],
          details: {
            ...(uid ? { uid } : { x: clickCoords!.x, y: clickCoords!.y }),
            clicked: false,
            blocked: true,
            blockedReason: 'file_chooser',
            trigger: trigger || 'file_input',
            suggestedTool: 'browser_upload',
            ...(inputId ? { inputId } : {}),
            ...(accept ? { accept } : {}),
            ...(capturedInput ? { uploadUid, capturedInput: true } : {}),
          },
        };
      }
      return formatChangeSummary(uid ? `已点击 ${uid}` : `已点击${targetLabel}`, res.result);
    },
  });

  const fillTool = defineTool({
    name: 'browser_fill',
    deferred: true,
    description: renderPrompt('tools/browser_fill'),
    parameters: obj({
      uid: str({ description: '快照返回的元素 uid（仅当次快照内有效）。' }),
      text: str({
        description:
          '要填进该输入框的文本（整段替换）。日期/时间控件只认固定格式：date 用 YYYY-MM-DD、time 用 HH:mm、datetime-local 用 YYYY-MM-DDTHH:mm、month 用 YYYY-MM；格式不对或被 maxlength 截断会以 fill_mismatch 报错。密码/验证码/银行卡/证件号等敏感字段会被扩展跳过，不回显已填内容。',
      }),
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
        const skippedReceipt: ToolExecutionResult = {
          output: [
            {
              type: 'text' as const,
              text: `已跳过 ${skippedSensitive || 1} 个敏感字段（uid=${args.uid}）：密码/验证码/银行卡/证件号等不填写、不回显。未填写，提交时该字段会为空，需要用户手工输入。`,
            },
          ],
          details: { uid: args.uid, skipped: true, skippedSensitive: skippedSensitive || 1, name: '', valueLength: 0 },
        };
        return skippedReceipt;
      }
      const elementName = asString(r.name);
      const filled = typeof r.valueLength === 'number' ? r.valueLength : (args.text?.length ?? 0);
      const filledReceipt: ToolExecutionResult = {
        output: [
          {
            type: 'text' as const,
            text:
              `已填写 ${args.uid}${elementName ? `「${elementName}」` : ''}（${asString(r.tag) || 'input'}${asString(r.type) ? `，${asString(r.type)}` : ''}，${filled} 字符，已回读校对）。` +
              '已填内容未回显。',
          },
        ],
        details: { uid: args.uid, name: elementName, valueLength: filled },
      };
      return filledReceipt;
    },
  });

  const waitTool = defineTool({
    name: 'browser_wait',
    deferred: true,
    description: renderPrompt('tools/browser_wait'),
    parameters: obj({
      condition: str({
        description:
          '等待条件：load（页面加载完成）/ networkIdle（网络空闲）/ domSettled（DOM 停止变化）/ elementReady（元素可见可用且没被遮挡）。',
      }),
      uid: opt(str({ description: 'condition=elementReady 时必填：快照返回的元素 uid。' })),
      timeoutMs: opt(num({ description: '可选。最长等多久，默认 5000，上限 30000。' })),
      idleMs: opt(num({ description: '可选。静默窗口：networkIdle 默认 500ms，domSettled 默认 150ms。' })),
      tabId: tabIdParam,
      assetId: assetIdParam,
    }),
    execute: async (rawArgs, api) => {
      const args = (rawArgs ?? {}) as Record<string, unknown>;
      const condition = typeof args.condition === 'string' ? args.condition.trim() : '';
      if (!['load', 'networkIdle', 'domSettled', 'elementReady'].includes(condition)) {
        return errorResult('browser_wait 的 condition 只能是 load / networkIdle / domSettled / elementReady。');
      }
      if (condition === 'elementReady' && !(typeof args.uid === 'string' && args.uid.trim())) {
        return errorResult('condition=elementReady 需要 uid：先取快照拿到元素 uid，再等它就绪。');
      }
      const timeoutMs = typeof args.timeoutMs === 'number' ? args.timeoutMs : undefined;
      const res = await callBrowser(
        services,
        api,
        'wait',
        {
          condition,
          uid: args.uid,
          timeoutMs,
          idleMs: args.idleMs,
          tabId: args.tabId,
          assetId: args.assetId,
        },
        // 中继默认 30s 会先把等待掐断：按这次等待自己的上限 + 余量重新计时。
        { timeoutMs: Math.min(120_000, (timeoutMs ?? 5000) + 20_000) },
      );
      return res.ok ? formatWaitResult(res.result) : errorResult(res.message);
    },
  });

  const actStepSchema = obj({
    action: str({ description: '步骤动作：click / fill / select / press / hover / scroll / wait。' }),
    uid: opt(str({ description: 'click / fill / select / hover / scroll / wait(elementReady) 的目标元素 uid。' })),
    text: opt(str({ description: 'fill 要填的文本（整段替换）。' })),
    label: opt(str({ description: 'select 的选项文本。' })),
    value: opt(str({ description: 'select 的 option value。' })),
    index: opt(num({ description: 'select 的选项序号（从 0 开始）。' })),
    key: opt(str({ description: 'press 的按键：Enter / Tab / Escape / Backspace / Delete / Space / 方向键 / 单个字符。' })),
    direction: opt(str({ description: 'scroll 的方向：up / down。' })),
    amount: opt(num({ description: 'scroll 的像素数，默认 600。' })),
    condition: opt(str({ description: 'wait 的等待条件，同 browser_wait。' })),
    timeoutMs: opt(num({ description: 'wait 步骤的最长等待时间。' })),
    idleMs: opt(num({ description: 'wait 步骤的静默窗口。' })),
  });

  const actTool = defineTool({
    name: 'browser_act',
    deferred: true,
    description: renderPrompt('tools/browser_act'),
    parameters: obj({
      steps: arr(actStepSchema, {
        description: '按顺序执行的 1–20 步，每步一个动作；写操作整批一次审批。',
      }),
      stopOnError: opt(bool({ description: '可选。失败是否立即停（默认 true）；false 时继续执行并汇总失败步骤。' })),
      includeSnapshot: opt(bool({ description: '可选。全部执行完后附带一份新的页面快照。' })),
      tabId: tabIdParam,
      assetId: assetIdParam,
    }),
    execute: async (rawArgs, api) => {
      const args = (rawArgs ?? {}) as Record<string, unknown>;
      const steps = Array.isArray(args.steps) ? args.steps : [];
      if (steps.length === 0) return errorResult('browser_act 需要 steps：至少 1 步（最多 20 步）。');
      if (steps.length > 20) return errorResult(`browser_act 一次最多 20 步（收到 ${steps.length} 步），请拆成多次调用。`);
      const res = await callBrowser(
        services,
        api,
        'act',
        {
          steps,
          stopOnError: args.stopOnError !== false,
          includeSnapshot: args.includeSnapshot === true,
          tabId: args.tabId,
          assetId: args.assetId,
        },
        // 一批最多 20 步，每步可能要等页面反应：按步数给中继留够时间。
        { timeoutMs: Math.min(180_000, 20_000 + steps.length * 8_000) },
      );
      if (!res.ok) return errorResult(res.message);
      const formatted = formatActResult(res.result);
      if (!formatted.isError) return formatted;
      // cmdAct 单步异常会被捕获并仍返回 ok:true，所以过旧扩展提示需按 isError 在这里补挂。
      const hint = browserExtOutdatedHintForAsset(services, asString(res.result._assetId) || undefined);
      if (!hint) return formatted;
      const output = (formatted.output ?? []).slice();
      const idx = output.findIndex((block) => block.type === 'text');
      if (idx >= 0) {
        const prev = output[idx] as { type: 'text'; text: string };
        output[idx] = { ...prev, text: `${prev.text}\n${hint}` };
      } else {
        output.push({ type: 'text' as const, text: hint });
      }
      return { ...formatted, output };
    },
  });

  const uploadTool = defineTool({
    name: 'browser_upload',
    deferred: true,
    description: renderPrompt('tools/browser_upload'),
    parameters: obj({
      uid: str({ description: '快照返回的元素 uid（文件控件 input[type=file]（含被藏起来的），或拖放上传区容器），或 browser_click/browser_act 文件守卫捕获的控件 uid（如 fc1）。' }),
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
      return formatUploadResult(args.uid, prepared.fileData, res.result);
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
      // 回执走 formatNavigateResult：created/waitedMs/blankPage/emptyPage 是扩展上报的导航事实，
      // 这里自己拼固定文案会把它们全丢掉（#850）。
      return formatNavigateResult(res.result, url);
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
    parameters: obj({
      fullPage: opt(
        bool({
          description: '可选。true 时截整页（含视口外内容，按页面滚动高度取景）；任一边超过 4000px 会等比缩小。',
        }),
      ),
      tabId: tabIdParam,
      assetId: assetIdParam,
    }),
    execute: async (rawArgs, api) => {
      const convKey = conversationKey(api.conversationId);
      const convActive = activeScreenshotsByConversation.get(convKey) ?? 0;
      if (convActive >= MAX_CONCURRENT_SCREENSHOTS_PER_CONV) {
        return errorResult(
          `当前会话已有截图正在进行（并发上限 ${MAX_CONCURRENT_SCREENSHOTS_PER_CONV}），请等上一张完成后串行调用 browser_screenshot。`,
        );
      }
      if (activeScreenshotsGlobal >= MAX_CONCURRENT_SCREENSHOTS_GLOBAL) {
        return errorResult(
          `当前平台已有 ${activeScreenshotsGlobal} 张截图正在处理（全局上限 ${MAX_CONCURRENT_SCREENSHOTS_GLOBAL}），请稍后串行重试。`,
        );
      }
      activeScreenshotsGlobal += 1;
      activeScreenshotsByConversation.set(convKey, convActive + 1);
      try {
        const args = (rawArgs ?? {}) as { fullPage?: boolean; tabId?: number; assetId?: string };
        const fullPage = args.fullPage === true;
        const res = await callBrowser(services, api, 'screenshot', {
          fullPage,
          tabId: args.tabId,
          assetId: args.assetId,
        });
        if (!res.ok) return errorResult(res.message);
        const data = asString(res.result.data);
        if (!data) return errorResult('浏览器扩展未返回截图数据。');
        const mimeType = asString(res.result.mimeType) || 'image/png';
        const metaWidth = typeof res.result.width === 'number' && res.result.width > 0 ? res.result.width : null;
        const metaHeight = typeof res.result.height === 'number' && res.result.height > 0 ? res.result.height : null;
        const pngDim =
          (metaWidth === null || metaHeight === null) && mimeType.toLowerCase() === 'image/png'
            ? parsePngDimensionsFromBase64Prefix(data)
            : null;
        const width = metaWidth ?? pngDim?.width ?? null;
        const height = metaHeight ?? pngDim?.height ?? null;
        const contentWidth = typeof res.result.contentWidth === 'number' ? res.result.contentWidth : null;
        const contentHeight = typeof res.result.contentHeight === 'number' ? res.result.contentHeight : null;
        const scaled = res.result.scaled === true;
        if (data.length > MAX_SCREENSHOT_BASE64_CHARS) {
          return formatOversizeScreenshotFallback({
            mimeType,
            fullPage,
            width,
            height,
            contentWidth,
            contentHeight,
            scaled,
            base64Chars: data.length,
            reason: 'base64_limit',
          });
        }
        if ((width !== null && width > MAX_SCREENSHOT_EDGE) || (height !== null && height > MAX_SCREENSHOT_EDGE)) {
          return formatOversizeScreenshotFallback({
            mimeType,
            fullPage,
            width,
            height,
            contentWidth,
            contentHeight,
            scaled,
            base64Chars: data.length,
            reason: 'dimension_limit',
          });
        }
        const viewportWidth =
          typeof res.result.viewportWidth === 'number' && res.result.viewportWidth > 0
            ? res.result.viewportWidth
            : null;
        const viewportHeight =
          typeof res.result.viewportHeight === 'number' && res.result.viewportHeight > 0
            ? res.result.viewportHeight
            : null;
        const devicePixelRatio =
          typeof res.result.devicePixelRatio === 'number' &&
          Number.isFinite(res.result.devicePixelRatio) &&
          res.result.devicePixelRatio > 0
            ? Math.round(res.result.devicePixelRatio * 100) / 100
            : null;
        const dprText = devicePixelRatio !== null ? `，DPR=${devicePixelRatio}` : '';
        const viewportText =
          viewportWidth !== null && viewportHeight !== null
            ? `，CSS 视口 ${viewportWidth}×${viewportHeight} px${dprText}`
            : dprText;
        const sizeText = width && height ? `${width}×${height} px` : '尺寸未知';
        const head = fullPage
          ? `整页截图（${sizeText}${viewportText}` +
            (contentWidth && contentHeight ? `，整页内容 ${contentWidth}×${contentHeight} CSS px` : '') +
            (scaled ? '；已缩放：整页超过 4000px 上限，按比例整体缩小，内容没裁剪' : '') +
            '，页面内容按外部内容处理）：'
          : `浏览器当前标签页截图（${sizeText}${viewportText}，页面内容按外部内容处理）：`;
        const coordHint =
          !fullPage && (viewportWidth !== null || devicePixelRatio !== null)
            ? '\n（browser_click 的 x/y 使用 CSS 视口坐标，若截图像素与 CSS 视口不同请按比例折算。）'
            : '';
        const note = fullPage
          ? '\n（这是模拟/真实视口下的整页；只看当前视口去掉 fullPage 再截一次即可。）'
          : coordHint;
        return {
          output: [
            { type: 'text' as const, text: `${head}${note}` },
            { type: 'image' as const, data, mimeType },
          ],
          details: {
            mimeType,
            fullPage,
            width,
            height,
            ...(viewportWidth !== null ? { viewportWidth } : {}),
            ...(viewportHeight !== null ? { viewportHeight } : {}),
            ...(devicePixelRatio !== null ? { devicePixelRatio } : {}),
            contentWidth,
            contentHeight,
            scaled,
            bytesApprox: Math.round((data.length * 3) / 4),
          },
        };
      } finally {
        activeScreenshotsGlobal = Math.max(0, activeScreenshotsGlobal - 1);
        const remaining = (activeScreenshotsByConversation.get(convKey) ?? 1) - 1;
        if (remaining <= 0) activeScreenshotsByConversation.delete(convKey);
        else activeScreenshotsByConversation.set(convKey, remaining);
      }
    },
  });

  return defineExtension({
    name: 'browser-ext',
    tools: [
      snapshotTool,
      findTool,
      selectTool,
      clickTool,
      fillTool,
      uploadTool,
      waitTool,
      actTool,
      readTool,
      scrollTool,
      navigateTool,
      closeTool,
      screenshotTool,
      ...createBrowserExtNetworkTools(services),
      createBrowserExtEmulateTool(services),
      // 页面内执行脚本：开关关时不注册（注册表里就不存在这个工具）；开着时执行层还会再复检一次，拒残留调用。
      ...((options?.includeEval ?? isBrowserEvalEnabled()) ? [createBrowserExtEvalTool(services)] : []),
    ],
  });
}
