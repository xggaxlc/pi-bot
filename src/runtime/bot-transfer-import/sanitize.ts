import { isTransferableUploadUrl } from '../../contracts/bot-transfer.js';

// ------------------------------------------------------------------ 可点击 URL 白名单（B1）

/** 会被前端直接塞进 `<a href>` / `<img src>` 的键名。 */
const CLICKABLE_URL_KEYS = new Set(['url', 'href']);

/**
 * 深拷贝一份 entry 的 `data` / `model`，并把**不是本实例 upload 路径**的 `url` / `href` 丢掉（B1）。
 *
 * 为什么必须在进口拦：包是外部输入，`data.attachments[].url`（`ThreadAttachment`）与扩展卡片里的链接最终会被
 * `AttachmentList` / 卡片渲染层原样塞进 `<a href>`；`javascript:` 是可执行脚本，`data:` / 外链是可外跳的诱饵。
 * 附件文件本来就不打包（规格 §0.2），所以只保留形状合法的本实例 upload 路径（{@link isTransferableUploadUrl}），
 * 其余丢弃并计数 —— 计数会出现在预览 / 提交的 warning 里，不做无声修改。
 *
 * 两条规则：
 * 1. `attachments` 数组里的项：`url` 不可落地就**整条丢**（留着只剩一张破图 + 一个死链）；
 * 2. 其它对象的 `url` / `href` 字符串：只删这个键，其余字段照旧（名字、大小、`kind` 还能当历史看）。
 *
 * 深拷贝是硬要求：入口处的对象来自 JSON.parse，但不原地改能让调用方拿到的值与源值不共享引用（调试 / 重放更安全）。
 */
export function sanitizeEntryUrls(input: unknown): { value: unknown; removed: number } {
  let removed = 0;
  const walk = (value: unknown, key?: string): unknown => {
    if (Array.isArray(value)) {
      const items: unknown[] = [];
      for (const item of value) {
        const itemIsRecord = !!item && typeof item === 'object' && !Array.isArray(item);
        if (key === 'attachments' && itemIsRecord) {
          const url = (item as { url?: unknown }).url;
          if (url !== undefined && !isTransferableUploadUrl(url)) {
            removed += 1;
            continue;
          }
        }
        items.push(walk(item));
      }
      return items;
    }
    if (!value || typeof value !== 'object') return value;
    const out: Record<string, unknown> = {};
    for (const [innerKey, inner] of Object.entries(value as Record<string, unknown>)) {
      if (CLICKABLE_URL_KEYS.has(innerKey) && typeof inner === 'string' && !isTransferableUploadUrl(inner)) {
        removed += 1;
        continue;
      }
      out[innerKey] = walk(inner, innerKey);
    }
    return out;
  };
  return { value: walk(input), removed };
}
