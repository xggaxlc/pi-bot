/**
 * 聊天输入框草稿，按 Bot 分开存。
 *
 * 草稿是「这台设备上当前还没发出去的那段文字」，不是会话内容：只写浏览器 `localStorage`，
 * 不进服务端、不做跨设备/跨浏览器同步（换一台机器看不到这里的草稿，这是有意的）。
 * 一个 Bot 一个 key（`pibot:draft:<botId>`），所以切换 Bot 时各自的草稿互不影响。
 *
 * 下面的读写在 Storage 层面全部 try/catch：隐私模式、被禁的 cookie、配额写满都不该让输入框崩掉，
 * 最差退化成「这次没记住草稿」。`Storage` 可注入，规则因此能脱离 React / DOM 测试（同 `lib/unread.ts`）。
 */

export const DRAFT_KEY_PREFIX = 'pibot:draft:';

/** 一个 Bot 的草稿在 `localStorage` 里的 key；没有 activeBot（undefined / 空串）时返回 null。 */
export function draftStorageKey(draftKey?: string | null): string | null {
  if (typeof draftKey !== 'string') return null;
  const id = draftKey.trim();
  return id ? `${DRAFT_KEY_PREFIX}${id}` : null;
}

/** `localStorage`，除非测试注入自己的；非浏览器环境（或访问本身被拒）返回 undefined，从不抛。 */
function resolveStorage(storage?: Storage): Storage | undefined {
  if (storage) return storage;
  try {
    return typeof window !== 'undefined' ? window.localStorage : undefined;
  } catch {
    // 禁 cookie 的模式下，连读 `window.localStorage` 这个属性都会抛。
    return undefined;
  }
}

/** 某个 Bot 的草稿；没有 key、没有存过、读失败都返回空串。 */
export function readDraft(draftKey?: string | null, storage?: Storage): string {
  const key = draftStorageKey(draftKey);
  if (!key) return '';
  const store = resolveStorage(storage);
  if (!store) return '';
  try {
    return store.getItem(key) ?? '';
  } catch {
    return '';
  }
}

/**
 * 存草稿。文字为空（或只有空白）时删除 key —— 不留空草稿，也就不会在刷新后恢复出一个空输入框。
 * 没有 `draftKey`（无 activeBot）时不落盘：这段文字只活在组件内存里。
 */
export function writeDraft(draftKey: string | null | undefined, text: string, storage?: Storage): void {
  const key = draftStorageKey(draftKey);
  if (!key) return;
  const store = resolveStorage(storage);
  if (!store) return;
  try {
    if (text.trim().length === 0) {
      store.removeItem(key);
      return;
    }
    store.setItem(key, text);
  } catch {
    // 配额满 / 隐私模式：草稿丢了可以接受，抛出去会让一次按键炸掉整个输入框。
  }
}
