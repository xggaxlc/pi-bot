/**
 * Markdown 与 OAuth 外链安全 / 可用性过滤（单一来源）。
 *
 * 背景：外部 ACP 智能体与编码模型经常输出 `[foo.ts](file:///...)` 或 `[doc](docs/foo.md)` 这类本地文件引用，
 * 而 `react-markdown` 内置的 `defaultUrlTransform` 只会把 `file://` / `javascript:` 抹成空串 `""`、对本地/相对
 * 路径原样保留；若渲染层仍无条件包一层 `<a href={href} target="_blank">`，结果就是点开当前页新标签或 404 的「假链接」。
 * 本模块提供统一白名单判定：只让真正可跳出的安全链接渲染成 `<a>`，其余一律降级为普通内容。
 */

// oxlint-disable-next-line eslint/no-control-regex -- 拦截控制字符绕过 URL 解析（如 `https:\t//` 或前导 `\u0000`）
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const HTTP_SCHEME_PREFIX_RE = /^https?:\/\//i;
const UPLOAD_IMAGE_PATH_RE = /^\/api\/bots\/[^/?#]+\/uploads\/[^/?#]+(?:[?#].*)?$/;

function cleanCandidateUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return undefined;
  if (trimmed.startsWith('//')) return undefined;
  return trimmed;
}

/**
 * 校验 `http://` / `https://` URL（可选是否拒绝内嵌凭据 `username:password`）。
 */
export function resolveSafeHttpUrl(
  raw: unknown,
  options: { allowCredentials?: boolean } = {},
): string | undefined {
  const trimmed = cleanCandidateUrl(raw);
  if (!trimmed || !HTTP_SCHEME_PREFIX_RE.test(trimmed)) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    if (!parsed.hostname) return undefined;
    if (options.allowCredentials === false && (parsed.username || parsed.password)) return undefined;
    return trimmed;
  } catch {
    return undefined;
  }
}

/**
 * 判断 Markdown 超链接是否允许渲染成可点击 `<a href>`。
 *
 * 只放行 `http://`、`https://` 与带有效收件地址的 `mailto:`；`file://`、`vscode://`、`javascript:`、
 * `data:`、空串、本地绝对/相对路径与页面内 `#anchor` 一律返回 `undefined`。
 */
export function resolveSafeMarkdownHref(rawHref: unknown): string | undefined {
  const httpUrl = resolveSafeHttpUrl(rawHref);
  if (httpUrl) return httpUrl;

  const trimmed = cleanCandidateUrl(rawHref);
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'mailto:' && parsed.pathname.trim().length > 0) {
      return trimmed;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * 判断 Markdown 图片 `src` 是否安全可用。
 *
 * 允许 `http://`、`https://` 以及本实例 `/api/bots/:id/uploads/:name` 附件路径；
 * 被清空的 `""`、`file://`、`data:`、`javascript:` 及其他本地/相对路径一律返回 `undefined`。
 */
export function resolveSafeMarkdownImageSrc(rawSrc: unknown): string | undefined {
  const httpUrl = resolveSafeHttpUrl(rawSrc);
  if (httpUrl) return httpUrl;

  const trimmed = cleanCandidateUrl(rawSrc);
  if (!trimmed) return undefined;
  if (UPLOAD_IMAGE_PATH_RE.test(trimmed)) {
    const pathOnly = trimmed.split(/[?#]/, 1)[0] ?? '';
    if (pathOnly.split('/').some((seg) => seg === '.' || seg === '..')) return undefined;
    return trimmed;
  }
  return undefined;
}
