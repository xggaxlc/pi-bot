/**
 * Id helpers shared by bots and templates: a value that is safe in a URL and a file name.
 *
 * (`slug` used to live in `domain/workspaces.ts`; the workspace registry is gone, the id rule is not.)
 */

/** Generate a URL/filename-safe lowercase slug, falling back to a short random fingerprint when empty. */
export function slug(value: string, prefix = 'bot'): string {
  const cleaned = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');

  if (cleaned) {
    return cleaned.slice(0, 40);
  }

  // 纯中文或过滤后为空：自动生成基于短指纹的纯英数规范 ID（如 bot-k8x2 或基于模板如 dev-7a3b）
  const safePrefix =
    prefix
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'bot';

  const fingerprint = Math.random().toString(36).slice(2, 6);
  return `${safePrefix}-${fingerprint}`;
}

/** Allocate a unique id derived from `base` that is not in `taken`. */
export function uniqueId(base: string, taken: Set<string>): string {
  if (!taken.has(base)) return base;
  let n = 2;
  while (taken.has(`${base}-${n}`)) n += 1;
  return `${base}-${n}`;
}
