/**
 * 凭据输入框的打码与防自动填充（#454）。
 *
 * 浏览器密码管理器只认 `type="password"`：字段只要是 password，`autocomplete="off"` 基本无效 ——
 * Chrome 会往里填已保存的密码（还可能弹「保存密码」），1Password / LastPass / Bitwarden 会弹内联填充。
 * 所以凭据框一律做成 `type="text"` + `-webkit-text-security: disc` 打码，再叠上各家私有的忽略属性。
 *
 * `-webkit-text-security` 是非标准属性（MDN 标 non-standard），只有 Blink / WebKit 实现，Firefox 没有
 * 等价物 —— 在那里 MUST 退回 `type="password"`，否则「打码」的输入框实际是明文。
 */

import type { CSSProperties } from 'react';

/** React 的 `CSSProperties` 不含这个非标准属性，单独声明。 */
export interface SecretMaskStyle extends CSSProperties {
  WebkitTextSecurity?: 'disc' | 'circle' | 'square' | 'none';
}

let textSecuritySupport: boolean | undefined;

/**
 * 当前浏览器是否支持 `-webkit-text-security`。结果只跟浏览器有关，探测一次后缓存。
 * 没有 `document` / `CSS` 的环境（服务端渲染、node 测试）假定支持，让标记保持打码。
 */
export function supportsTextSecurity(): boolean {
  if (textSecuritySupport !== undefined) return textSecuritySupport;
  const scope = globalThis as {
    CSS?: { supports?: (property: string, value: string) => boolean };
    document?: { documentElement?: { style?: object } };
  };
  const style = scope.document?.documentElement?.style;
  const cssSupports = typeof scope.CSS?.supports === 'function' ? scope.CSS.supports.bind(scope.CSS) : undefined;
  if (style) {
    textSecuritySupport = 'webkitTextSecurity' in style || Boolean(cssSupports?.('-webkit-text-security', 'disc'));
  } else if (cssSupports) {
    textSecuritySupport = cssSupports('-webkit-text-security', 'disc');
  } else {
    textSecuritySupport = true;
  }
  return textSecuritySupport;
}

/** 清掉探测缓存。测试里 mock 过 `CSS.supports` 之后必须调用，否则读到的是上一次的结果。 */
export function resetTextSecurityDetection(): void {
  textSecuritySupport = undefined;
}

/**
 * 隐藏内容时的 `type`：优先 `text` + 打码样式；浏览器不支持打码时退回 `password`
 * （宁可让密码管理器认出来，也不能把凭据显示成明文）。
 */
export function secretInputType(hidden: boolean): 'text' | 'password' {
  return hidden && !supportsTextSecurity() ? 'password' : 'text';
}

/** 隐藏内容时的打码样式；显示明文或浏览器不支持打码时返回 `undefined`。 */
export function secretInputMaskStyle(hidden: boolean): SecretMaskStyle | undefined {
  return hidden && supportsTextSecurity() ? { WebkitTextSecurity: 'disc' } : undefined;
}

/**
 * 凭据输入框里的 `${VAR}` 变量引用（含输入过程中的半成品：`$`、`${`、`${FOO`、`${FOO}`）。
 * 引用本身不是机密 —— 真值存在隔离凭据库里 —— 所以这种值保持明文更好认。
 */
export const SECRET_VAR_REFERENCE_RE = /^\$(?:\{(?:[A-Za-z_][A-Za-z0-9_]*)?\}?)?$/;

export function isSecretVarReference(value: string): boolean {
  return value.length > 0 && SECRET_VAR_REFERENCE_RE.test(value.trim());
}
