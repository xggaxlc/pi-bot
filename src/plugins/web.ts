import { defineExtension, defineTool, type ToolExecutionResult } from '@earendil-works/pi-durable';
import { obj, opt, str } from '@earendil-works/pi-schema';
import { wrapExternal } from '../security/external-content.js';
import { guardedFetch, type GuardedFetchOptions } from '../security/net-guard.js';
import { renderPrompt } from '../prompts/render.js';

/** Real network tools: no canned answers. A failure is reported as a failure, never as fake data. */
interface FetchArgs {
  url?: string;
  maxChars?: string;
}

/**
 * Outbound UA. Documentation sites and CDNs routinely 403 bot UAs, and the SSRF guard in `net-guard.ts`
 * is IP-based, so it does not care what we claim to be.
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

// ------------------------------------------------------------------ tools
// 延迟载入（P-d）：不进当轮请求，模型先 `tool_search` 再拿到。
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
        headers: { 'User-Agent': BROWSER_UA, ...options.headers },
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
  return defineExtension({ name: 'web', tools: [fetchTool(options.fetch ?? {})] });
}
