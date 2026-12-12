import { browserActApprovalNote } from '../contracts/browser-capability.js';

/**
 * 浏览器工具的审批口径：哪些算写操作（要过一次审批），以及批量操作那一步在审批卡上怎么念。
 *
 * 单独成文件是为了让 `approvals.ts` 只留「怎么判、怎么弹卡」，把这张会一直长的工具名单放一边。
 * 风险档（只读 / 写操作 / 高危）与审批卡上的固定行在 `src/contracts/browser-capability.ts`。
 */

export const BROWSER_WRITE_TOOLS = new Set([
  'browser_click',
  'browser_fill',
  'browser_select',
  'browser_act',
  'browser_navigate',
  'browser_upload',
  'browser_close',
]);

/** 批量操作审批文案：把 20 步压成「点击×2、填写×3、选择」，既不折叠成一句话没信息，也不逐条念。 */
const BROWSER_ACT_ACTION_LABELS: Record<string, string> = {
  click: '点击',
  fill: '填写',
  select: '选择',
  press: '按键',
  hover: '悬停',
  scroll: '滚动',
  wait: '等待',
};

export function summarizeBrowserActSteps(raw: unknown): string {
  const steps = Array.isArray(raw) ? raw : [];
  if (steps.length === 0) return '批量操作（没有步骤）';
  const counts = new Map<string, number>();
  for (const step of steps) {
    const action = step && typeof step === 'object' ? String((step as { action?: unknown }).action ?? '') : '';
    const label = BROWSER_ACT_ACTION_LABELS[action] || action || '未知动作';
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  const parts = [...counts.entries()].map(([label, n]) => (n > 1 ? `${label}×${n}` : label));
  // 第二行说清整批的后果：批量卡最容易被“一次审批”蒙混过关，把总量与影响写在摘要下面。
  return `批量操作 ${steps.length} 步：${parts.join('、')}\n${browserActApprovalNote(steps.length)}`;
}
