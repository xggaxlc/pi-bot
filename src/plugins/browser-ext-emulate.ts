/**
 * 浏览器扩展「设备模拟」工具（第 17 个）：把本对话的工作标签页模拟成手机/桌面尺寸。
 *
 * 只改渲染与客户端能力上报（视口、DPR、触摸、UA），不动页面数据、不发请求，所以**不进**
 * `BROWSER_WRITE_TOOLS`、不弹审批；作用范围仍由扩展侧按本对话标签组校验（`resolveTargetTab`），
 * 用户自己的标签页不受影响。扩展侧实现在 `tools/browser-extension/sw/emulate.js`，
 * 纯换算（预设表 / 视口 / 缩放）在 `tools/browser-extension/lib/logic.js`，两边口径由
 * `test/browser-ext-emulate.test.ts` 对齐。
 *
 * 单独成文件沿用 `browser-ext-net.ts` 的工厂模式：主文件 `browser-ext.ts` 只负责组装，避免撞
 * `check:arch` 的 800 行上限。
 */
import { defineTool, type ToolExecutionResult } from '@earendil-works/pi-durable';
import { bool, num, obj, opt, str } from '@earendil-works/pi-schema';
import { renderPrompt } from '../prompts/render.js';
import type { PluginServices } from '../runtime/services.js';
import { asRecord, asString, errorResult, oneLine } from './browser-ext-format.js';
import { assetIdParam, callBrowser, tabIdParam } from './browser-ext-kit.js';

/** 设备预设（与 `lib/logic.js` 的 EMULATE_PRESETS 一致，测试比对）。 */
export const BROWSER_EMULATE_DEVICES: Readonly<
  Record<string, { label: string; width: number; height: number; deviceScaleFactor: number; mobile: boolean }>
> = {
  'iphone-14': { label: 'iPhone 14', width: 390, height: 844, deviceScaleFactor: 3, mobile: true },
  ipad: { label: 'iPad', width: 768, height: 1024, deviceScaleFactor: 2, mobile: true },
  'desktop-1280': { label: '桌面 1280×800', width: 1280, height: 800, deviceScaleFactor: 1, mobile: false },
  'desktop-1920': { label: '桌面 1920×1080', width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false },
};

const SIDE_MIN = 200;
/**
 * 平台侧视口与渲染像素预算收紧（不改动扩展运行代码与 BROWSER_WRITE_TOOLS 口径）：
 * 防止无审批的 browser_emulate 设为 4000×4000@3x（144 MP）后触发超大截图。
 * 预设表（如 iphone-14: 390×844@3x ≈ 3 MP、desktop-1920@2x ≈ 8.29 MP）均落在预算内。
 */
const SIDE_MAX = 2560;
const DPR_MIN = 1;
const DPR_MAX = 3;
const MAX_EMULATE_OUTPUT_SIDE = 4000;
const MAX_EMULATE_RENDER_PIXELS = 8_500_000;

/** 平台侧先挡一遍非法参数（省一次往返）：返回中文修法，`null` 表示通过。 */
export function validateEmulateArgs(args: Record<string, unknown>): string | null {
  const reset = args.reset === true;
  const device = typeof args.device === 'string' ? args.device.trim().toLowerCase() : '';
  if (reset) return null;
  let effectiveWidth: number;
  let effectiveHeight: number;
  let effectiveDpr = 1;
  if (device) {
    if (!Object.prototype.hasOwnProperty.call(BROWSER_EMULATE_DEVICES, device)) {
      return `未知设备预设 ${device}：可选 ${Object.keys(BROWSER_EMULATE_DEVICES).join(' / ')}。`;
    }
    const preset = BROWSER_EMULATE_DEVICES[device]!;
    effectiveWidth = preset.width;
    effectiveHeight = preset.height;
    effectiveDpr = preset.deviceScaleFactor;
  } else {
    const okSide = (value: unknown) => typeof value === 'number' && Number.isInteger(value) && value >= SIDE_MIN && value <= SIDE_MAX;
    if (!okSide(args.width) || !okSide(args.height)) {
      return `不给 device 时必须给 width / height（${SIDE_MIN}–${SIDE_MAX} 的整数，单位 CSS px）。`;
    }
    effectiveWidth = args.width as number;
    effectiveHeight = args.height as number;
  }
  if (args.deviceScaleFactor != null) {
    const dpr = args.deviceScaleFactor;
    if (typeof dpr !== 'number' || !Number.isFinite(dpr) || dpr < DPR_MIN || dpr > DPR_MAX) {
      return `deviceScaleFactor 必须是 ${DPR_MIN}–${DPR_MAX} 之间的数。`;
    }
    effectiveDpr = dpr;
  }
  const outputWidth = Math.round(effectiveWidth * effectiveDpr);
  const outputHeight = Math.round(effectiveHeight * effectiveDpr);
  if (
    outputWidth > MAX_EMULATE_OUTPUT_SIDE ||
    outputHeight > MAX_EMULATE_OUTPUT_SIDE ||
    outputWidth * outputHeight > MAX_EMULATE_RENDER_PIXELS
  ) {
    return `模拟输出分辨率 ${outputWidth}×${outputHeight} px 超出平台安全上限（单边 ≤ ${MAX_EMULATE_OUTPUT_SIDE} px 且总像素 ≤ ${MAX_EMULATE_RENDER_PIXELS}），请调小 width/height 或把 deviceScaleFactor 降到 1–2。`;
  }
  const orientation = typeof args.orientation === 'string' ? args.orientation.trim().toLowerCase() : '';
  if (orientation && orientation !== 'portrait' && orientation !== 'landscape') {
    return 'orientation 只能是 portrait 或 landscape。';
  }
  if (args.userAgent != null && (typeof args.userAgent !== 'string' || /[\r\n]/.test(args.userAgent))) {
    return 'userAgent 必须是单行字符串。';
  }
  return null;
}

function numText(value: unknown): string {
  return typeof value === 'number' && Number.isFinite(value) ? String(Math.round(value * 100) / 100) : '?';
}

/** 回读对象要能进 details（JsonValue）：只保留标量，别把 unknown 塞进去。 */
function jsonScalars(value: Record<string, unknown>): Record<string, string | number | boolean | null> {
  const out: Record<string, string | number | boolean | null> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (raw === null || typeof raw === 'number' || typeof raw === 'boolean' || typeof raw === 'string') out[key] = raw;
    else if (raw !== undefined) out[key] = String(raw);
  }
  return out;
}

export function formatEmulateResult(result: Record<string, unknown>): ToolExecutionResult {
  const tabId = typeof result.tabId === 'number' ? result.tabId : null;
  const probe = result.probe && typeof result.probe === 'object' ? asRecord(result.probe) : null;
  const spec = result.spec && typeof result.spec === 'object' ? asRecord(result.spec) : null;
  const readback = probe
    ? `实测回读：innerWidth×innerHeight ${numText(probe.innerWidth)}×${numText(probe.innerHeight)}，` +
      `DPR ${numText(probe.devicePixelRatio)}，${probe.hasTouch === true ? '可触摸（hasTouch=true）' : '不可触摸（hasTouch=false）'}` +
      `${asString(probe.orientation) ? `，屏幕方向 ${oneLine(asString(probe.orientation), 40)}` : ''}。` +
      `\n当前 UA：${oneLine(asString(probe.userAgent), 140)}`
    : '实测回读拿不到（该页面不允许扩展注入脚本，比如浏览器设置页）：以上是按已下发参数汇报，不保证页面内已生效。';
  const tail = '同一标签页再调一次可以改尺寸（会先清掉旧模拟再设新的）；恢复真实视口用 reset:true，关闭标签页也会自动恢复。';

  if (result.emulated !== true) {
    const pending =
      result.probePending === true
        ? '\n⏳ 这个标签页现在不在前台：模拟参数已清掉，但 Chrome 要等它被切到前台才按真实窗口重排（回读值仍是切走前那一帧）。'
        : '';
    const text =
      `已清除设备模拟（tabId=${tabId ?? '?'}），页面回到真实视口。\n${readback}${pending}\n` +
      '（本来就没在模拟时调用也返回同样结果，可以直接用。）';
    return {
      output: [{ type: 'text' as const, text }],
      details: { tabId, reset: true, probe: probe ? jsonScalars(probe) : null, probePending: result.probePending === true },
    };
  }

  const device = asString(spec?.device);
  const label = asString(spec?.label) || device;
  const orientation = asString(spec?.orientation) || 'portrait';
  const head =
    `${label ? `已模拟设备 ${label}（${device}）：` : '已模拟视口：'}` +
    `模拟视口 ${numText(spec?.width)}×${numText(spec?.height)} CSS px，DPR ${numText(spec?.deviceScaleFactor)}，` +
    `${spec?.mobile === true ? '触摸模拟开' : '触摸模拟关'}，${orientation === 'landscape' ? '横屏' : '竖屏'}。`;
  const caveat = '注意：这是页面看到的“模拟视口”，不是浏览器窗口大小；用户自己的标签页不受影响。';
  const mismatch: string[] = [];
  if (probe && spec) {
    if (numText(probe.innerWidth) !== numText(spec.width) || numText(probe.innerHeight) !== numText(spec.height)) {
      mismatch.push(`下发 ${numText(spec.width)}×${numText(spec.height)}，实测 ${numText(probe.innerWidth)}×${numText(probe.innerHeight)}`);
    }
    if (spec.mobile === true && probe.hasTouch !== true) mismatch.push('下发了触摸模拟但页面报告 hasTouch=false');
  }
  const mismatchText = mismatch.length > 0 ? `\n⚠ 与预期不一致：${mismatch.join('；')}。若页面自己改过视口（如 meta viewport 缩放），以实测为准。` : '';
  return {
    output: [
      {
        type: 'text' as const,
        text: `${head}\n${caveat}\n${readback}${mismatchText}\n${tail}`,
      },
    ],
    details: {
      tabId,
      device: device || null,
      width: typeof spec?.width === 'number' ? spec.width : null,
      height: typeof spec?.height === 'number' ? spec.height : null,
      deviceScaleFactor: typeof spec?.deviceScaleFactor === 'number' ? spec.deviceScaleFactor : null,
      mobile: spec?.mobile === true,
      orientation,
      probe: probe ? jsonScalars(probe) : null,
    },
  };
}

export function createBrowserExtEmulateTool(services: PluginServices) {
  return defineTool({
    name: 'browser_emulate',
    deferred: true,
    description: renderPrompt('tools/browser_emulate'),
    parameters: obj({
      device: opt(
        str({
          description: `可选。设备预设：${Object.keys(BROWSER_EMULATE_DEVICES).join(' / ')}；给了就忽略 width/height。`,
        }),
      ),
      width: opt(num({ description: `可选。模拟视口宽度（CSS px，${SIDE_MIN}–${SIDE_MAX} 的整数）；给 device 时忽略。` })),
      height: opt(num({ description: `可选。模拟视口高度（CSS px，${SIDE_MIN}–${SIDE_MAX} 的整数）；给 device 时忽略。` })),
      deviceScaleFactor: opt(num({ description: `可选。设备像素比 ${DPR_MIN}–${DPR_MAX}，默认 1（有 device 时用预设值；输出像素受平台安全预算 ${MAX_EMULATE_OUTPUT_SIDE}px / ${MAX_EMULATE_RENDER_PIXELS} 像素限制）。` })),
      mobile: opt(bool({ description: '可选。true 时同时打开触摸模拟（有 device 时用预设值，默认 false）。' })),
      orientation: opt(str({ description: '可选。portrait / landscape（默认 portrait）；横屏只对 device 预设对调宽高。' })),
      userAgent: opt(
        str({
          description: '可选。覆盖 UA 字符串；平台会按它补 platform / userAgentMetadata，避免 Client Hints 与 UA 不一致。',
        }),
      ),
      reset: opt(bool({ description: '可选。true 时清除所有模拟并回读真实视口（幂等，没在模拟时调用也返回正常）。' })),
      tabId: tabIdParam,
      assetId: assetIdParam,
    }),
    execute: async (rawArgs, api) => {
      const args = (rawArgs ?? {}) as Record<string, unknown>;
      const invalid = validateEmulateArgs(args);
      if (invalid) return errorResult(invalid);
      const res = await callBrowser(services, api, 'emulate', {
        device: args.device,
        width: args.width,
        height: args.height,
        deviceScaleFactor: args.deviceScaleFactor,
        mobile: args.mobile,
        orientation: args.orientation,
        userAgent: args.userAgent,
        reset: args.reset === true,
        tabId: args.tabId,
        assetId: args.assetId,
      });
      return res.ok ? formatEmulateResult(res.result) : errorResult(res.message);
    },
  });
}
