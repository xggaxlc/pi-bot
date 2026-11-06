import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { obj, opt, str } from '@earendil-works/pi-schema';

/** Real network tools: no canned answers. A failure is reported as a failure, never as fake data. */
interface SearchArgs {
  query?: string;
  count?: string;
}

interface FetchArgs {
  url?: string;
  maxChars?: string;
}

const USER_AGENT = 'Mozilla/5.0 (compatible; pi-bot/1.0; +https://github.com/earendil-works/pi)';

/** Loopback/link-local/private targets are refused: `web_fetch` must not become an SSRF gadget. */
export function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) return true;
  if (host === '::1' || host === '[::1]' || host.startsWith('fe80:') || host.startsWith('fc') || host.startsWith('fd')) return true;
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!ipv4) return false;
  const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
  if (a === 10 || a === 127 || a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  return false;
}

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

const webSearch = defineTool({
  name: 'web_search',
  description: 'Search the web. Returns titles, URLs and snippets. Follow up with web_fetch to read a page.',
  parameters: obj({ query: str(), count: opt(str()) }),
  execute: async (rawArgs, _api, _ctx) => {
    const args = rawArgs as SearchArgs;
    const query = (args.query ?? '').trim();
    if (!query) return { output: [{ type: 'text' as const, text: 'Error: empty query' }], isError: true };
    const limit = Math.min(Math.max(Number(args.count ?? '6') || 6, 1), 10);

    // Provider keys win when present; DuckDuckGo's HTML endpoint is the keyless fallback.
    const brave = process.env.BRAVE_API_KEY;
    try {
      if (brave) {
        const response = await fetch(`https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${limit}`, {
          headers: { Accept: 'application/json', 'X-Subscription-Token': brave },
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
        return { output: [{ type: 'text' as const, text }], details: { provider: 'brave', count: results.length } };
      }

      const response = await fetch(`https://duckduckgo.com/html/?q=${encodeURIComponent(query)}`, {
        headers: { 'User-Agent': USER_AGENT, Accept: 'text/html' },
      });
      if (!response.ok) throw new Error(`DuckDuckGo returned ${response.status}`);
      const html = await response.text();
      const matches = [...html.matchAll(/<a[^>]+class="[^"]*result__a[^"]*"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi)];
      const snippets = [...html.matchAll(/<a[^>]+class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/gi)];
      const results = matches.slice(0, limit).map((match, index) => {
        const url = decodeURIComponent(match[1].replace(/^\/\/duckduckgo\.com\/l\/\?uddg=/, '').split('&rut=')[0]);
        return {
          title: htmlToText(match[2]),
          url,
          snippet: htmlToText(snippets[index]?.[1] ?? ''),
        };
      });
      if (results.length === 0) {
        return {
          output: [{ type: 'text' as const, text: `搜索「${query}」没有解析到结果（可能是网络或反爬限制）。` }],
          details: { provider: 'duckduckgo', count: 0 },
        };
      }
      const text = results
        .map((result, index) => `${index + 1}. ${result.title}\n   ${result.url}\n   ${result.snippet}`)
        .join('\n');
      return { output: [{ type: 'text' as const, text }], details: { provider: 'duckduckgo', count: results.length } };
    } catch (error) {
      return {
        output: [{ type: 'text' as const, text: `搜索失败：${error instanceof Error ? error.message : String(error)}` }],
        isError: true,
      };
    }
  },
});

const webFetch = defineTool({
  name: 'web_fetch',
  description: 'Fetch a URL and return its readable text (HTML is stripped). Use for documentation pages.',
  parameters: obj({ url: str(), maxChars: opt(str()) }),
  execute: async (rawArgs, _api, _ctx) => {
    const args = rawArgs as FetchArgs;
    const target = (args.url ?? '').trim();
    if (!/^https?:\/\//i.test(target)) {
      return { output: [{ type: 'text' as const, text: 'Error: url must start with http:// or https://' }], isError: true };
    }
    const limit = Math.min(Math.max(Number(args.maxChars ?? '20000') || 20000, 500), 100000);
    let hostname = '';
    try {
      hostname = new URL(target).hostname;
    } catch {
      return { output: [{ type: 'text' as const, text: 'Error: invalid url' }], isError: true };
    }
    if (isPrivateHost(hostname) && process.env.PI_BOT_ALLOW_PRIVATE_FETCH !== '1') {
      return {
        output: [{ type: 'text' as const, text: `拒绝抓取内网地址 ${hostname}（如确实需要，设置 PI_BOT_ALLOW_PRIVATE_FETCH=1）。` }],
        isError: true,
      };
    }
    try {
      const response = await fetch(target, { headers: { 'User-Agent': USER_AGENT, Accept: 'text/html,text/plain,*/*' } });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const contentType = response.headers.get('content-type') ?? '';
      const body = await response.text();
      const text = /html/i.test(contentType) ? htmlToText(body) : body;
      const clipped = text.length > limit ? `${text.slice(0, limit)}\n…(截断，原长 ${text.length} 字符)` : text;
      return {
        output: [{ type: 'text' as const, text: clipped || '(empty body)' }],
        details: { url: target, bytes: body.length },
      };
    } catch (error) {
      return {
        output: [{ type: 'text' as const, text: `抓取失败：${error instanceof Error ? error.message : String(error)}` }],
        isError: true,
      };
    }
  },
});

export function createWebPlugin() {
  return defineExtension({ name: 'web', tools: [webSearch, webFetch] });
}
