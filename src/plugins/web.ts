import { defineExtension, defineTool, type ToolExecutionResult } from '@earendil-works/pi-durable';
import { obj, opt, str } from '@earendil-works/pi-schema';
import { wrapExternal } from './external-content.js';
import { guardedFetch, type GuardedFetchOptions } from './net-guard.js';
import { renderPrompt } from '../prompts/render.js';

/** Real network tools: no canned answers. A failure is reported as a failure, never as fake data. */
interface SearchArgs {
  query?: string;
  count?: string;
}

interface FetchArgs {
  url?: string;
  maxChars?: string;
}

/**
 * Outbound UA. Search used to send `pi-bot/1.0`, and DuckDuckGo answers that with a bot challenge
 * (HTTP 202 + `anomaly` page) — a real browser UA gets the result page. `web_fetch` uses the same string:
 * documentation sites and CDNs routinely 403 bot UAs, and the SSRF guard in `net-guard.ts` is IP-based, so it
 * does not care what we claim to be. The honest-bot identity is not worth a broken search; if it ever matters,
 * make it a per-provider setting instead.
 */
const BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function decodeEntities(text: string): string {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ');
}

function htmlToText(html: string): string {
  return decodeEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<\/(p|div|h[1-6]|li|tr|br)>/gi, '\n')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<[^>]+>/g, ' '),
  )
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// ------------------------------------------------------------------ parsing
// Everything below is pure: it takes HTML and returns data, so it is unit-tested against fixtures with no
// network involved.

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
}

interface ScannedTag {
  attrs: string;
  inner: string;
}

/** Tags of one name whose `class` **token list** contains `className`. Tolerates attribute order and quoting. */
function scanTags(html: string, tag: string, className: string): ScannedTag[] {
  const re = new RegExp(`<${tag}\\b([^>]*)>([\\s\\S]*?)<\\/${tag}>`, 'gi');
  const found: ScannedTag[] = [];
  for (const match of html.matchAll(re)) {
    const attrs = match[1] ?? '';
    const classAttr = /\bclass\s*=\s*(["'])([\s\S]*?)\1/i.exec(attrs)?.[2] ?? '';
    if (!classAttr.split(/\s+/).includes(className)) continue;
    found.push({ attrs, inner: match[2] ?? '' });
  }
  return found;
}

function attrValue(attrs: string, name: string): string | undefined {
  return new RegExp(`\\b${name}\\s*=\\s*(["'])([\\s\\S]*?)\\1`, 'i').exec(attrs)?.[2];
}

/**
 * DDG result links are click-trackers (`//duckduckgo.com/l/?uddg=<encoded target>`); lite sends the target
 * directly. Go through `URL` rather than string surgery so a second round of encoding cannot smuggle a
 * non-http scheme in.
 */
function resultUrl(href: string | undefined): string | undefined {
  if (!href) return undefined;
  try {
    const link = new URL(decodeEntities(href), 'https://duckduckgo.com/');
    const target = link.searchParams.get('uddg') ?? link.href;
    const url = new URL(target);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : undefined;
  } catch {
    return undefined;
  }
}

/** `html.duckduckgo.com/html/`: `<a class="result__a">` per result, snippets in `result__snippet` anchors. */
export function parseDdgHtml(html: string): SearchResult[] {
  const titles = scanTags(html, 'a', 'result__a');
  // Snippets are paired by position: DDG emits one snippet anchor per result, and a missing one shifts
  // the tail rather than corrupting the title/url pair, which is what matters most.
  const snippets = scanTags(html, 'a', 'result__snippet').map((tag) => htmlToText(tag.inner));
  const results: SearchResult[] = [];
  for (const [index, tag] of titles.entries()) {
    const url = resultUrl(attrValue(tag.attrs, 'href'));
    const title = htmlToText(tag.inner);
    if (!url || !title) continue;
    results.push({ title, url, snippet: snippets[index] ?? '' });
  }
  return results;
}

/** `lite.duckduckgo.com/lite/`: `result-link` anchors, snippets in `result-snippet` cells. */
export function parseDdgLite(html: string): SearchResult[] {
  const titles = scanTags(html, 'a', 'result-link');
  const snippets = scanTags(html, 'td', 'result-snippet').map((tag) => htmlToText(tag.inner));
  const results: SearchResult[] = [];
  for (const [index, tag] of titles.entries()) {
    const url = resultUrl(attrValue(tag.attrs, 'href'));
    const title = htmlToText(tag.inner);
    if (!url || !title) continue;
    results.push({ title, url, snippet: snippets[index] ?? '' });
  }
  return results;
}

/**
 * DDG answered with a bot challenge instead of results: status 202, or one of the markers DDG uses on the
 * interruption page. Callers must combine this with "parsed nothing", otherwise a page that merely mentions
 * "captcha" in a snippet (someone searched for captcha) would look blocked.
 */
export function looksLikeChallenge(html: string, status: number): boolean {
  if (status === 202) return true;
  return /anomaly|challenge-form|captcha/i.test(html);
}

/** The page explicitly says there is nothing to find, as opposed to a layout we failed to parse. */
export function looksLikeEmptyResults(html: string): boolean {
  return /no-results__message|no results(?: found)?/i.test(html);
}

export interface SearchFailure {
  /** 显式索引签名：这个对象要能直接塞进工具结果的 `details`（JsonValue）。 */
  [key: string]: string | number | boolean;
  endpoint: string;
  status: number;
  challenge: boolean;
  empty: boolean;
}

export type SearchVerdict =
  | { kind: 'blocked'; failure: SearchFailure }
  | { kind: 'empty' }
  | { kind: 'unknown' };

/**
 * 两个失败信号同时命中时的优先级（回归：搜索词本身就是 `captcha` 时，正常空结果页会把查询词回显出来，
 * 于是被判成"反爬拦截"，模型据此告诉用户"被拦了"）。
 *
 * 1. `202` 一定是拦截 —— DDG 的挑战响应就是 202，页面内容再多也不能当空结果。
 * 2. 正文里的 captcha/anomaly 只有在页面**没有**明确说"没有结果"时才算拦截。
 * 3. 两端都明确说没有结果 → 真·空结果。
 */
export function classifySearchFailures(failures: SearchFailure[]): SearchVerdict {
  const blocked = failures.find((failure) => failure.status === 202 || (failure.challenge && !failure.empty));
  if (blocked) return { kind: 'blocked', failure: blocked };
  if (failures.length > 0 && failures.every((failure) => failure.empty)) return { kind: 'empty' };
  return { kind: 'unknown' };
}

// ------------------------------------------------------------------ throttle
/**
 * One search endpoint is shared by every bot in the process, and DDG starts challenging after a burst, so
 * requests are serialized and spaced. A queued caller that would wait longer than `SEARCH_MAX_WAIT_MS` is
 * rejected with a retry hint instead of piling up — an agent that gets a fast error retries once; one that
 * blocks for a minute looks broken.
 */
const SEARCH_MIN_INTERVAL_MS = 2000;
const SEARCH_MAX_WAIT_MS = 6000;
let searchQueue: Promise<unknown> = Promise.resolve();
let lastSearchStart = Number.NEGATIVE_INFINITY;

async function acquireSearchSlot(): Promise<boolean> {
  const run = searchQueue.then(async () => {
    const waitMs = lastSearchStart + SEARCH_MIN_INTERVAL_MS - Date.now();
    if (waitMs > SEARCH_MAX_WAIT_MS) return false;
    if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
    lastSearchStart = Date.now();
    return true;
  });
  // The chain itself must never reject, or one failed request would poison every later slot.
  searchQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

// ------------------------------------------------------------------ tools
// 延迟载入（P-d）：描述与参数照旧，只是**不进当轮请求**，模型先 `tool_search` 再拿到这里两个工具。
const webSearch = defineTool({
  name: 'web_search',
  deferred: true,
  description: renderPrompt('tools/web_search'),
  parameters: obj({
    query: str({ description: '搜索词。' }),
    count: opt(str({ description: '最多几条，1–10，默认 6。' })),
  }),
  execute: async (rawArgs, _api, _ctx): Promise<ToolExecutionResult> => {
    const args = rawArgs as SearchArgs;
    const query = (args.query ?? '').trim();
    if (!query) return { output: [{ type: 'text' as const, text: 'Error: empty query' }], isError: true };
    const limit = Math.min(Math.max(Number(args.count ?? '6') || 6, 1), 10);
    const format = (results: SearchResult[]) =>
      results
        .slice(0, limit)
        .map((result, index) => `${index + 1}. ${result.title}\n   ${result.url}\n   ${result.snippet}`)
        .join('\n');

    // Provider keys win when present; DuckDuckGo's HTML endpoint is the keyless fallback.
    const brave = process.env.BRAVE_API_KEY;
    try {
      if (brave) {
        const response = await fetch(`https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${limit}`, {
          headers: { Accept: 'application/json', 'User-Agent': BROWSER_UA, 'X-Subscription-Token': brave },
        });
        if (!response.ok) throw new Error(`Brave returned ${response.status}`);
        const payload = (await response.json()) as { web?: { results?: { title: string; url: string; description?: string }[] } };
        const results = payload.web?.results ?? [];
        if (results.length === 0) {
          return { output: [{ type: 'text' as const, text: `没有找到与「${query}」相关的结果。` }] };
        }
        const text = results
          .map((item, index) => `${index + 1}. ${item.title}\n   ${item.url}\n   ${decodeEntities(item.description ?? '')}`)
          .join('\n');
        return {
          output: [
            { type: 'text' as const, text: wrapExternal(text, { source: 'web_search', attrs: { query, provider: 'brave' } }) },
          ],
          details: { provider: 'brave', count: results.length },
        };
      }

      if (!(await acquireSearchSlot())) {
        return {
          output: [{ type: 'text' as const, text: '搜索请求过于频繁（同一搜索引擎最小间隔 2 秒），请稍后重试。' }],
          isError: true,
        };
      }

      // Primary endpoint, then the lighter one: they use different markup, so a layout change on one side
      // does not take search down entirely.
      const endpoints = [
        { name: 'html', url: `https://duckduckgo.com/html/?q=${encodeURIComponent(query)}`, parse: parseDdgHtml },
        { name: 'lite', url: `https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(query)}`, parse: parseDdgLite },
      ] as const;

      const failures: SearchFailure[] = [];
      for (const endpoint of endpoints) {
        const response = await fetch(endpoint.url, {
          headers: { 'User-Agent': BROWSER_UA, Accept: 'text/html' },
        });
        const html = await response.text();
        const results = response.ok ? endpoint.parse(html) : [];
        if (results.length > 0) {
          return {
            output: [
              {
                type: 'text' as const,
                text: wrapExternal(format(results), { source: 'web_search', attrs: { query, provider: `duckduckgo:${endpoint.name}` } }),
              },
            ],
            details: { provider: 'duckduckgo', endpoint: endpoint.name, count: results.length },
          };
        }
        failures.push({
          endpoint: endpoint.name,
          status: response.status,
          challenge: looksLikeChallenge(html, response.status),
          empty: looksLikeEmptyResults(html),
        });
      }

      const verdict = classifySearchFailures(failures);
      if (verdict.kind === 'blocked') {
        // Never dress a bot check up as "no results": the model has to know it is being throttled, otherwise
        // it reports to the user that the thing does not exist.
        return {
          output: [
            {
              type: 'text' as const,
              text: `DuckDuckGo 反爬拦截（HTTP ${verdict.failure.status}），请稍后重试或配置搜索 API。`,
            },
          ],
          isError: true,
          details: { provider: 'duckduckgo', blocked: failures },
        };
      }
      if (verdict.kind === 'empty') {
        return { output: [{ type: 'text' as const, text: `没有找到与「${query}」相关的结果。` }] };
      }
      return {
        output: [
          {
            type: 'text' as const,
            text: `搜索「${query}」解析不到结果（HTTP ${failures.map((failure) => `${failure.endpoint}:${failure.status}`).join(', ')}，可能是页面改版或反爬限制）。`,
          },
        ],
        isError: true,
        details: { provider: 'duckduckgo', failures },
      };
    } catch (error) {
      return {
        output: [{ type: 'text' as const, text: `搜索失败：${error instanceof Error ? error.message : String(error)}` }],
        isError: true,
      };
    }
  },
});

/**
 * 抓取正文包在 `<external>` 里（G-4），目标判定交给 `net-guard.ts`（G-9）。`options` 只给测试注入假
 * transport 用，生产走默认的 `node:http(s)` + 真实 DNS。
 */
const fetchTool = (options: GuardedFetchOptions) =>
  defineTool({
    name: 'web_fetch',
    deferred: true,
    description: renderPrompt('tools/web_fetch'),
    parameters: obj({
      url: str({ description: '要抓的网址，必须 http:// 或 https:// 开头。' }),
      maxChars: opt(str({ description: '最多返回多少字符，500–100000，默认 20000。' })),
    }),
    execute: async (rawArgs, _api, _ctx): Promise<ToolExecutionResult> => {
      const args = rawArgs as FetchArgs;
      const target = (args.url ?? '').trim();
      if (!/^https?:\/\//i.test(target)) {
        return { output: [{ type: 'text' as const, text: 'Error: url must start with http:// or https://' }], isError: true };
      }
      const limit = Math.min(Math.max(Number(args.maxChars ?? '20000') || 20000, 500), 100000);
      const fetched = await guardedFetch(target, {
        ...options,
        headers: { 'User-Agent': BROWSER_UA, ...(options.headers ?? {}) },
      });
      if (fetched.ok === false) {
        // 被防护拦下时 `message` 已经是完整的一句话，不再套「抓取失败」前缀。
        const text = fetched.kind === 'private' ? fetched.message : `抓取失败：${fetched.message}`;
        return { output: [{ type: 'text' as const, text }], isError: true };
      }
      const text = /html/i.test(fetched.contentType) ? htmlToText(fetched.body) : fetched.body;
      if (!text) return { output: [{ type: 'text' as const, text: '(empty body)' }], details: { url: fetched.url, bytes: fetched.body.length } };
      const clipped = text.length > limit ? text.slice(0, limit) : text;
      // 截断说明是我们自己的句子，留在标签外面。
      const note = text.length > limit ? `\n…(截断，原长 ${text.length} 字符)` : '';
      return {
        output: [
          {
            type: 'text' as const,
            text: `${wrapExternal(clipped, { source: 'web_fetch', attrs: { url: fetched.url } })}${note}`,
          },
        ],
        details: { url: fetched.url, bytes: fetched.body.length },
      };
    },
  });

export interface WebPluginOptions {
  /** 只给测试用：注入假的 lookup / transport，不真联网。 */
  fetch?: GuardedFetchOptions;
}

export function createWebPlugin(options: WebPluginOptions = {}) {
  return defineExtension({ name: 'web', tools: [webSearch, fetchTool(options.fetch ?? {})] });
}
