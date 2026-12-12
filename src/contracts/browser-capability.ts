/**
 * 浏览器能力的**通用开关**与**三档风险标注**（单一来源，前后端共用）。
 *
 * 口径（第 21 轮，用户拍板 + 一次关键修正）：
 *   1. 只做**一个**通用开关 `browser.revealSensitive`，默认关闭，走平台设置。**不**做按请求 / 按字段 / 按头
 *      的细粒度开关，也**不**做「允许重放」这类第二个开关 —— 真正的门禁不是「能不能在页面里发请求」：
 *      Bot 拿到明文 Cookie / Authorization 之后，可以在它自己那台机器上用 curl / node / python 直接构造请求，
 *      所以「是否把凭据以明文交给 Bot」才是那条线。
 *   2. 三档：`只读` / `写操作` / `高危`。写操作走既有审批；高危当前不开放（重发请求、在页面里执行脚本）。
 *   3. 每个工具的描述带一个短前缀（`〔只读〕` 等），执行前就知道是哪一档；细节（审批、前置条件、敏感信息口径）
 *      写在 `prompts/kernel/capabilities.md` 与 `tools/browser-extension/README.md`。
 *
 * 这个文件只放**数据与纯函数**：不读设置、不碰磁盘。判定函数在 `src/domain/browser-capability.ts`，
 * 这样前端（审批卡、设置页）能直接 import 同一份文案，不用复制一份。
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
 * 工具 → 风险档。前 17 个是今天注册的；最后两个是**高危占位**：当前不实现、不注册工具，
 * 先把名字与档位定下来（能力清单里标「未开放」），实现时不用重新讨论口径。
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
  // 写操作：会改变页面状态，走既有审批（`extension.tool.write`）
  browser_click: 'write',
  browser_fill: 'write',
  browser_select: 'write',
  browser_act: 'write',
  browser_navigate: 'write',
  browser_upload: 'write',
  browser_close: 'write',
  browser_emulate: 'write',
  // 高危：当前未开放（没有工具、没有开关）
  browser_replay_request: 'dangerous',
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
// 审批卡上的固定行
// ---------------------------------------------------------------------------

/** 写操作审批卡标题下固定一行：先说会改变什么，再说是什么工具。 */
export const BROWSER_WRITE_APPROVAL_NOTE = '这会改变页面状态';

/** 审批卡上该写的那一行：写操作才有（只读不弹卡、高危当前未开放），其余返回空串。 */
export function browserApprovalNoteFor(tool: string): string {
  return browserRiskTierOf(tool) === 'write' ? BROWSER_WRITE_APPROVAL_NOTE : '';
}

/** `browser_act` 的批量审批：步骤摘要之外再一行说清整批的后果。 */
export function browserActApprovalNote(steps: number): string {
  const n = Number.isFinite(steps) && steps > 0 ? Math.floor(steps) : 0;
  return `整批共 ${n} 步，都会改变页面状态`;
}

// ---------------------------------------------------------------------------
// 通用开关：显示完整敏感信息
// ---------------------------------------------------------------------------

/** 通用开关的 id。只此一个 —— 再加开关之前先读文件头那段「真正的门禁是凭据」。 */
export type BrowserCapabilityId = 'revealSensitive';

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
      '打开后：Cookie、Authorization 等会以明文出现在抓包结果和对话记录里；Bot 可以据此在它自己那台机器上用命令行复现、修改并重发这些请求（等同于把当前站点的登录态交给它）。',
      '关闭时（默认）：这些值统一显示为 [已隐藏]，Bot 只能看到请求结构，不能据此发请求。',
      '切换只影响之后的抓包；已经进入对话记录的值无法撤回。建议用完立刻关掉。',
    ],
  },
];

export function browserCapabilitySpec(id: BrowserCapabilityId): BrowserCapabilitySpec | undefined {
  return BROWSER_CAPABILITIES.find((spec) => spec.id === id);
}

// ---------------------------------------------------------------------------
// 抓包结果里的敏感信息口径
// ---------------------------------------------------------------------------

/**
 * 抓包结果末尾的口径提示：让用户一眼看到现在是什么状态。
 * 无论开关开还是关，Cookie 库（`Network.getAllCookies` / `Storage.getCookies`）都不读 —— 开关不放宽这一条。
 */
export const BROWSER_SENSITIVE_NOTICE: Readonly<{ hidden: string; shown: string }> = {
  hidden: '敏感信息：已隐藏（Cookie、Authorization 等显示为 [已隐藏]，Bot 只能看到请求结构；可在 设置 → 浏览器 打开完整显示）',
  shown:
    '敏感信息：明文（Bot 可以据此在自己机器上重发请求；已进入对话记录的值无法撤回，建议用完立刻在 设置 → 浏览器 关闭）',
};

/** 抓包口径提示行（`reveal` = 开关打开时）。 */
export function browserSensitiveNotice(reveal: boolean): string {
  return reveal ? BROWSER_SENSITIVE_NOTICE.shown : BROWSER_SENSITIVE_NOTICE.hidden;
}

/** HAR 落盘、且开关打开时追加的一行：文件里是明文凭据，别随手分享。 */
export const BROWSER_HAR_PLAINTEXT_WARNING = '本文件包含明文凭据（Cookie / Authorization 等），请勿分享。';
