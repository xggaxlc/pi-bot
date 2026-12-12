/**
 * 浏览器能力的**通用开关**与**三档风险标注**（单一来源，前后端共用）。
 *
 * 口径（第 21 轮，用户拍板 + 一次关键修正）：
 *   1. 只做**一个**通用开关 `browser.revealSensitive`，默认关闭，走平台设置。**不**做按请求 / 按字段 / 按头
 *      的细粒度开关，也**不**做「允许重放」这类第二个开关 —— 真正的门禁不是「能不能在页面里发请求」：
 *      Bot 拿到明文 Cookie / Authorization 之后，可以在它自己那台机器上用 curl / node / python 直接构造请求，
 *      所以「是否把凭据以明文交给 Bot」才是那条线。第 22 轮的页面内执行脚本是另一条线：
 *      它默认不注册工具，管的是「要不要让 Bot 在页面里直接执行任意脚本」，与重放无关。
 *   2. 三档：`只读` / `写操作` / `高危`。写操作**只挂平台既有的写入审批**（`extension.tool.write` 安全预设），
 *      这里不另写审批文案、不改审批语义；高危档在第 22 轮起有 `browser_eval`（页面内执行脚本），
 *      审批同样只挂那套既有写入审批，不另判。
 *   3. 每个工具的描述带一个短前缀（`〔只读〕` 等），执行前就知道是哪一档；细节（前置条件、敏感信息口径）
 *      写在 `prompts/kernel/capabilities.md` 与 `tools/browser-extension/README.md`。
 *
 * 这个文件只放**数据与纯函数**：不读设置、不碰磁盘。判定函数在 `src/domain/browser-capability.ts`，
 * 这样前端（设置页）能直接 import 同一份文案，不用复制一份。
 */

/** 三档风险。`dangerous` 是「用登录态做有副作用的事」：重发请求、在页面里执行脚本。 */
export type BrowserRiskTier = 'read' | 'write' | 'dangerous';

/** 档位的中文名（界面与提示词共用）。 */
export const BROWSER_RISK_LABEL: Record<BrowserRiskTier, string> = {
  read: '只读',
  write: '写操作',
  dangerous: '高危',
};

/** 工具描述前缀：`〔只读〕`、`〔写操作〕`、`〔高危〕`。描述本身仍要 ≤90 字（`test/tool-description-norm.test.ts`）。 */
export const BROWSER_RISK_TAG: Record<BrowserRiskTier, string> = {
  read: '〔只读〕',
  write: '〔写操作〕',
  dangerous: '〔高危〕',
};

/**
 * 工具 → 风险档。只登记**当前真的注册了**的工具：没实现的工具不在这里占位。
 */
export const BROWSER_TOOL_RISK: Readonly<Record<string, BrowserRiskTier>> = {
  // 只读：不改页面、不改请求，直接放行
  browser_snapshot: 'read',
  browser_find: 'read',
  browser_read: 'read',
  browser_scroll: 'read',
  browser_screenshot: 'read',
  browser_wait: 'read',
  browser_network: 'read',
  browser_network_detail: 'read',
  browser_har: 'read',
  // 写操作：会改变页面状态；除设备模拟（browser_emulate）外都走既有审批（`extension.tool.write`）
  browser_click: 'write',
  browser_fill: 'write',
  browser_select: 'write',
  browser_act: 'write',
  browser_navigate: 'write',
  browser_upload: 'write',
  browser_close: 'write',
  browser_emulate: 'write',
  // 高危：页面主世界执行任意脚本（开关关时根本不注册这个工具，见下面 allowEval）
  browser_eval: 'dangerous',
};

/** 某一档的全部工具名（保持 `BROWSER_TOOL_RISK` 的书写顺序）。 */
export function browserToolsOfTier(tier: BrowserRiskTier): string[] {
  return Object.keys(BROWSER_TOOL_RISK).filter((tool) => BROWSER_TOOL_RISK[tool] === tier);
}

/** 工具的风险档（不在表里返回 undefined：调用方按「不认识」处理，不要猜成只读）。 */
export function browserRiskTierOf(tool: string): BrowserRiskTier | undefined {
  return BROWSER_TOOL_RISK[tool];
}

// ---------------------------------------------------------------------------
// 通用开关：显示完整敏感信息 + 允许在页面内执行脚本
// ---------------------------------------------------------------------------

/** 通用开关的 id：先读文件头——真正的发请求门禁在 revealSensitive；allowEval 管工具要不要注册。 */
export type BrowserCapabilityId = 'revealSensitive' | 'allowEval';

export interface BrowserCapabilitySpec {
  id: BrowserCapabilityId;
  /** `settings.yaml` 里的键（`src/domain/settings.ts` 的注册表同名）。 */
  setting: string;
  /** 设置页标题。 */
  label: string;
  /**
   * 设置页的说明正文：说清**打开后会发生什么**、关闭时什么样、切换影响范围、以及建议。
   * 不写「开发者工具默认怎样」这类对比句 —— 用户只关心本平台的实际后果。
   */
  lines: readonly string[];
}

export const BROWSER_CAPABILITIES: readonly BrowserCapabilitySpec[] = [
  {
    id: 'revealSensitive',
    setting: 'browser.revealSensitive',
    label: '显示完整敏感信息',
    lines: [
      '打开后：标准敏感头（Authorization / Cookie / Set-Cookie 等）的值以明文出现在抓包结果与对话记录里，后续回合会连同对话一起发给所使用的模型服务商；Bot 可以据此在它自己那台机器上用命令行复现、修改并重发这些请求（等同于把当前站点的登录态交给它）。',
      '关闭时（默认）：只隐藏标准敏感头（Authorization / Cookie / Set-Cookie 等）的值；URL 与 query、请求体、响应体仍是明文。',
      '切换只影响之后的抓包：已经进入对话记录的值无法撤回，已经导出的 HAR 不会因为事后关掉开关而被改写。建议用完立刻关掉。',
    ],
  },
  {
    id: 'allowEval',
    setting: 'browser.allowEval',
    label: '允许在页面内执行脚本',
    lines: [
      '打开后：Bot 可以通过 browser_eval 在当前标签页的主世界执行任意 JavaScript 脚本——能读取页面数据、修改页面，并以页面身份发出请求；脚本本身页面也能看到。执行仍走平台既有的写入审批（开放预设不弹、标准预设弹出、严格预设拒绝），审批卡里展示完整脚本，脚本没有长度上限。',
      '关闭时（默认）：browser_eval 工具不注册，Bot 无法调用；已经载入该工具的会话再次调用会被拒绝，并提示去 设置 → 浏览器 打开这个开关。',
      '脚本一旦执行，产生的影响（改了页面、发出了请求）与普通页面操作一样立即发生，事后关掉开关不会撤销已经执行过的脚本。建议用完立刻关掉。',
    ],
  },
];

export function browserCapabilitySpec(id: BrowserCapabilityId): BrowserCapabilitySpec | undefined {
  return BROWSER_CAPABILITIES.find((spec) => spec.id === id);
}

/** `browser_eval` 开关关时残留调用的拒因文案（工具不注册，但会话缓存里可能还留着它的定义）。 */
export const BROWSER_EVAL_DISABLED_MESSAGE =
  'browser_eval 开关未开启，去 设置 → 浏览器 → 允许在页面内执行脚本 打开。';

// ---------------------------------------------------------------------------
// 抓包结果里的敏感信息口径
// ---------------------------------------------------------------------------

/**
 * 抓包结果末尾的口径提示：让用户一眼看到现在是什么状态。
 * 无论开关开还是关，Cookie 库（`Network.getAllCookies` / `Storage.getCookies`）都不读 —— 开关不放宽这一条。
 */
export const BROWSER_SENSITIVE_NOTICE: Readonly<{ hidden: string; shown: string }> = {
  hidden:
    '敏感信息：标准敏感头已隐藏（Authorization / Cookie / Set-Cookie 等显示为 [已隐藏]）；URL 与 query、请求体、响应体仍是明文。可在 设置 → 浏览器 打开完整显示',
  shown:
    '敏感信息：明文（标准敏感头也不再隐藏；后续回合会连同对话发给模型服务商，已进入对话记录的值无法撤回，建议用完立刻在 设置 → 浏览器 关闭）',
};

/** 抓包口径提示行（`reveal` = 开关打开时）。 */
export function browserSensitiveNotice(reveal: boolean): string {
  return reveal ? BROWSER_SENSITIVE_NOTICE.shown : BROWSER_SENSITIVE_NOTICE.hidden;
}

/** HAR 落盘、且开关打开时追加的一行：文件里是明文凭据，别随手分享。 */
export const BROWSER_HAR_PLAINTEXT_WARNING = '本文件包含明文凭据（Cookie / Authorization 等），请勿分享。';
