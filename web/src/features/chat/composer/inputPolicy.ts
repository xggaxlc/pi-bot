/**
 * 检测当前运行环境是否为触摸设备（如移动端手机、平板）。
 * 依据标准 Web API：
 * 1. window 中存在 ontouchstart
 * 2. navigator.maxTouchPoints > 0
 * 3. 匹配媒体查询 (pointer: coarse)
 */
export function isTouchDevice(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false;
  return (
    'ontouchstart' in window ||
    (typeof navigator.maxTouchPoints === 'number' && navigator.maxTouchPoints > 0) ||
    (typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches)
  );
}

const MOBILE_ATTACH_UA_RE = /Android|iPhone|iPad|iPod|HarmonyOS|OpenHarmony/i;

/**
 * 判断是否应为输入区 `+` 按钮展示移动端来源菜单（选择文件 / 选择图片 / 拍照）。
 * 与 `isTouchDevice()` 不同，这里只看 `(pointer: coarse)` 或移动操作系统 UA，
 * 避免把带触摸屏的桌面笔记本（`maxTouchPoints > 0` 且 `(pointer: fine)`）误切成两步菜单。
 */
export function shouldUseMobileAttachMenu(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false;
  if (typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches) {
    return true;
  }
  const ua = typeof navigator.userAgent === 'string' ? navigator.userAgent : '';
  return MOBILE_ATTACH_UA_RE.test(ua);
}

export type ComposerActionState =
  | 'idle'
  | 'running-empty'
  | 'running-with-content';

/**
 * 操作区三态状态机：
 * - idle: Bot 空闲（状态 A）
 * - running-empty: Bot 运行中且输入框无内容（状态 B）
 * - running-with-content: Bot 运行中且输入框有内容（状态 C）
 */
export function getComposerActionState(
  running: boolean,
  hasContent: boolean,
): ComposerActionState {
  if (!running) return 'idle';
  return hasContent ? 'running-with-content' : 'running-empty';
}

export interface EnterKeyDecisionParams {
  isTouch: boolean;
  shiftKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  isComposing: boolean;
  keyCode?: number;
}

export type EnterKeyAction = 'send' | 'newline' | 'ignore';

/**
 * Enter 按键行为决策：
 * - 触摸/移动设备放行默认换行（newline），依靠发送按钮发送
 * - 桌面端 Shift+Enter 换行（newline）
 * - 桌面端 IME 选词中忽略（ignore）
 * - 桌面端 Enter / Ctrl+Enter / Cmd+Enter 发送（send）
 */
export function decideEnterKeyAction(params: EnterKeyDecisionParams): EnterKeyAction {
  // 触摸设备（手机、平板等）放行 Enter 默认行为插入换行，依靠右下角按钮发送
  if (params.isTouch) return 'newline';

  const modifier = params.metaKey || params.ctrlKey;
  // 桌面端 Shift+Enter 换行。带 Ctrl/Cmd 的组合键仍是发送。
  if (params.shiftKey && !modifier) return 'newline';

  // 中文等输入法用 Enter 确认选词，这时不能把半截文字发出去。
  if (params.isComposing || params.keyCode === 229) return 'ignore';

  return 'send';
}
