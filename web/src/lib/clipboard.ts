/**
 * 写剪贴板，并返回**真实结果**。
 *
 * 为什么要有这一个公共实现：
 *
 * 1. `navigator.clipboard` 只在安全上下文（https / localhost）里存在。用局域网 http 地址
 *    （例如 `http://192.168.1.8:3210`）打开时它是 `undefined`，必须退回
 *    `document.execCommand('copy')`。
 * 2. `execCommand('copy')` **失败时不抛异常，只返回 `false`**。调用方不看返回值，就会出现
 *    「界面亮了一下『已复制』、粘贴出来却是空的（或还是旧内容）」——比直接报错更难查。
 * 3. 顺序也有讲究：非安全上下文要**直接**走 execCommand。先 `await` 一次注定被拒的
 *    clipboard 写入，用户手势就过期了，随后的兜底同样会被浏览器拒绝。
 *
 * 所以：能写就返回 `true`，写不进去就返回 `false`，由调用方把失败如实显示给用户
 * （并让正文保持可选中，用户还能手动复制）。
 */
export async function copyText(text: string): Promise<boolean> {
  if (!text) return false;

  const nav = typeof navigator === 'undefined' ? undefined : navigator;
  const secure = typeof window === 'undefined' || window.isSecureContext !== false;
  if (secure && nav?.clipboard?.writeText) {
    try {
      await nav.clipboard.writeText(text);
      return true;
    } catch {
      // 权限被拒 / 文档失焦 / 浏览器策略：继续走 execCommand 兜底，由它回报真实结果。
    }
  }

  return copyWithExecCommand(text);
}

/** textarea + `execCommand('copy')` 兜底；返回值就是浏览器的真实结果（`false` = 没写进去）。 */
export function copyWithExecCommand(text: string): boolean {
  if (typeof document === 'undefined' || typeof document.execCommand !== 'function') return false;

  const area = document.createElement('textarea');
  area.value = text;
  area.style.position = 'fixed';
  area.style.top = '-1000px';
  area.style.left = '0';
  area.style.opacity = '0';
  document.body.appendChild(area);
  try {
    area.focus();
    area.select();
    // 某些浏览器（iOS Safari / 老 Firefox）不 select 全部时只复制第一个字符。
    area.setSelectionRange(0, text.length);
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    document.body.removeChild(area);
  }
}
