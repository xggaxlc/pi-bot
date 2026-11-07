import assert from 'node:assert/strict';
import fs from 'node:fs';
import test, { after } from 'node:test';

// Pure parsing + one tool-level pass with a stubbed `fetch`: no test here touches the network.
const { createWebPlugin, looksLikeChallenge, looksLikeEmptyResults, parseDdgHtml, parseDdgLite } = await import(
  '../src/plugins/web.js'
);

const fixture = (name: string) => fs.readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const resultsPage = fixture('ddg-html-results.html');
const challengePage = fixture('ddg-challenge.html');
const litePage = fixture('ddg-lite-results.html');
const emptyPage = fixture('ddg-empty.html');

const realFetch = globalThis.fetch;
after(() => {
  globalThis.fetch = realFetch;
});

/** Answer every request with the body matching its URL, so the tool walks its real code path. */
function stubFetch(routes: Array<{ match: string; status: number; body: string }>) {
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const route = routes.find((candidate) => url.includes(candidate.match));
    assert.ok(route, `unexpected request: ${url}`);
    return new Response(route.body, { status: route.status });
  }) as typeof fetch;
}

type ToolResult = { output: Array<{ type: string; text?: string }>; isError?: boolean; details?: Record<string, unknown> };
const searchTool = () => createWebPlugin().tools?.find((tool) => tool.name === 'web_search') as unknown as {
  execute: (args: { query: string }, api: unknown, ctx: unknown) => Promise<ToolResult>;
};
const runSearch = async (query: string): Promise<ToolResult> => searchTool().execute({ query }, undefined, undefined);
const textOf = (result: ToolResult) => result.output.map((part) => part.text ?? '').join('\n');

test('the html result page parses title, url and snippet', () => {
  const results = parseDdgHtml(resultsPage);
  assert.equal(results.length, 3);
  assert.deepEqual(results[0], {
    title: 'GitHub - earendil-works/pi: AI agent toolkit',
    url: 'https://github.com/earendil-works/pi',
    snippet: 'Pi is a minimal, extensible agent harness.',
  });
  assert.equal(results[1].url, 'https://pi.dev/docs');
  // A relative tracker href still resolves to the real target, not to duckduckgo.com.
  assert.equal(results[2].url, 'https://example.org/pi-guide');
  assert.equal(results[2].title, 'A guide to Pi');
});

test('the lite page parses with the result-link selector', () => {
  const results = parseDdgLite(litePage);
  assert.equal(results.length, 3);
  assert.equal(results[0].title, 'GitHub - earendil-works/pi');
  assert.equal(results[0].url, 'https://github.com/earendil-works/pi');
  assert.equal(results[0].snippet, 'AI agent toolkit: unified LLM API, agent loop.');
  assert.equal(results[2].url, 'https://example.com/notes');
});

test('a challenge page is recognised, a real result page and an empty page are not', () => {
  assert.equal(looksLikeChallenge(challengePage, 202), true, 'status 202 is the reliable signal');
  assert.equal(looksLikeChallenge(challengePage, 200), true, 'markers catch the 200-with-challenge variant');
  assert.equal(looksLikeChallenge(resultsPage, 200), false);
  assert.equal(looksLikeChallenge(emptyPage, 200), false, 'a genuine empty result page is not a bot check');
  assert.equal(parseDdgHtml(challengePage).length, 0, 'the challenge page carries no result__a anchors');
});

test('an explicit "no results" page is told apart from an unparseable one', () => {
  assert.equal(looksLikeEmptyResults(emptyPage), true);
  assert.equal(looksLikeEmptyResults(resultsPage), false);
  assert.equal(looksLikeEmptyResults(challengePage), false);
});

test('a bot check surfaces as isError, never as an empty result set', async () => {
  stubFetch([
    { match: 'duckduckgo.com/html', status: 202, body: challengePage },
    { match: 'lite.duckduckgo.com', status: 202, body: challengePage },
  ]);
  const result = await runSearch('pi coding agent');
  assert.equal(result.isError, true, 'the model must not be told "nothing exists"');
  assert.match(textOf(result), /DuckDuckGo 反爬拦截（HTTP 202）/);
  const blocked = result.details?.blocked as Array<{ endpoint: string; challenge: boolean }>;
  assert.deepEqual(blocked.map((entry) => entry.endpoint), ['html', 'lite'], 'both endpoints were tried');
});

test('the lite endpoint is used when the html one yields nothing', async () => {
  stubFetch([
    { match: 'duckduckgo.com/html', status: 200, body: emptyPage },
    { match: 'lite.duckduckgo.com', status: 200, body: litePage },
  ]);
  const result = await runSearch('pi coding agent');
  assert.equal(result.isError, undefined, 'a real hit is a success');
  assert.match(textOf(result), /GitHub - earendil-works\/pi/);
  assert.equal(result.details?.endpoint, 'lite', 'the fallback reports which endpoint answered');
});

test('a genuinely empty result set stays a normal, non-error answer', async () => {
  stubFetch([
    { match: 'duckduckgo.com/html', status: 200, body: emptyPage },
    { match: 'lite.duckduckgo.com', status: 200, body: emptyPage },
  ]);
  const result = await runSearch('xyzzy plugh');
  assert.equal(result.isError, undefined);
  assert.match(textOf(result), /没有找到与「xyzzy plugh」相关的结果/);
});
