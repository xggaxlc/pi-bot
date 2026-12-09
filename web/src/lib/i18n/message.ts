import type { MessageKey } from './locales';
import type { TranslationParams } from './types';

/**
 * 本地生成的提示：只存词典键与参数，**渲染时**再翻译。
 *
 * 不能把 `t(...)` 的结果存进 state —— 那样切语言后，已经挂在屏幕上的提示仍是旧语言，
 * 要等下一次校验 / 重新提交才会更新。
 */
export interface LocalizedMessage {
  key: MessageKey;
  params?: TranslationParams;
}

/** 界面上会停留的文案：本地生成的走 {@link LocalizedMessage}，服务器 / 异常原文保持字符串原样。 */
export type LocalizedText = string | LocalizedMessage;

/** 渲染时解析：字符串原样返回（服务器错误、用户输入），本地提示按当前语言翻译。 */
export function resolveLocalizedText(
  text: LocalizedText,
  t: (key: MessageKey, params?: TranslationParams) => string,
): string {
  return typeof text === 'string' ? text : t(text.key, text.params);
}
