/**
 * R-18（T-i，D207）：开发者视图里的「本轮提示词」。
 *
 * 四条判据（工单 §要做的第 3 条）：
 *   1. **同一次请求内对拍**：provider 侧看到的正文、`/api/threads/:cid/prompt-preview` 返回的正文、以及画在
 *      开发者视图里的正文，三者逐字相同。比的是**同一次跑**里的那一份（provider 在 `http` 服务端把收到的
 *      最后一条 user 消息抄下来），不是自己照着拼一遍再比 —— 那比的是两次拼接，永远绿。
 *   2. **反控**：`developerMode` 关着时，这段内容不在渲染结果里（普通视图的 DOM 里一个字节都没有）。
 *   3. 开发者视图开着一轮之后有内容，且能看出是**哪一轮**（`#seq` + 时间）。
 *   4. 没有历史 / 会话不可读 → 明确空态，**不是 500**、不炸渲染。
 *
 * 模型是脚本化 provider（本地 `http` + openai-completions SSE），不打任何真 provider。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

import { h, importWeb, readWebSource, renderUi } from './helpers/web.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-prompt-preview-'));
const data = path.join(root, 'data');
fs.mkdirSync(data, { recursive: true });

/** 两轮的正文都带标记，方便断言「显示的是最近一轮」。`<b>` / `&` 用来验证正文原样（不被当成 HTML）。 */
const ROUND_1 = 'R-18 第一轮：<b>原文</b> & 100% 逐字';
const ROUND_2 = 'R-18 第二轮：<i>照抄</i> & 别重拼';
/** 模型侧正文的前缀（`prompts/events/user-prefix.md`，由 `prepareUserInput` 包在用户输入外层）。 */
const USER_PREFIX = '<event kind="user_message"';

// ------------------------------------------------------------------ scripted provider
let requestSeq = 0;
/** 每次请求 provider 实际收到的最后一条 user 消息正文（= modelText 那一份）。 */
const seenUserTexts: string[] = [];
/** 每次请求 provider 实际收到的 system 消息正文（= systemPrompt 那一份）。 */
const seenSystemTexts: string[] = [];

const extractMessageContent = (content: unknown): string => {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part) => (typeof part === 'string' ? part : (part as { text?: string }).text ?? '')).join('\n');
  }
  return '';
};

const lastUserText = (body: unknown): string => {
  const messages = (body as { messages?: { role?: string; content?: unknown }[] })?.messages ?? [];
  const users = messages.filter((message) => message.role === 'user');
  const last = users[users.length - 1];
  return extractMessageContent(last?.content);
};

const systemTextOf = (body: unknown): string => {
  const messages = (body as { messages?: { role?: string; content?: unknown }[] })?.messages ?? [];
  const systems = messages.filter((message) => message.role === 'system' || message.role === 'developer');
  return systems.map((message) => extractMessageContent(message.content)).filter(Boolean).join('\n\n');
};

const provider = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (part) => (raw += part));
  req.on('end', () => {
    if (res.destroyed || res.writableEnded) return;
    requestSeq += 1;
    const seq = requestSeq;
    let body: unknown = {};
    try {
      body = JSON.parse(raw);
    } catch {
      // 保持 {}：答案不依赖它
    }
    seenUserTexts.push(lastUserText(body));
    seenSystemTexts.push(systemTextOf(body));
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    const chunk = (delta: unknown, finish: string | null) =>
      res.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl-scripted',
          object: 'chat.completion.chunk',
          created: 1,
          model: 'scripted-1',
          choices: [{ index: 0, delta, finish_reason: finish }],
        })}\n\n`,
      );
    chunk({ role: 'assistant', content: `第 ${seq} 次响应` }, null);
    chunk({}, 'stop');
    res.write(
      `data: ${JSON.stringify({
        id: 'chatcmpl-scripted',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'scripted-1',
        choices: [],
        usage: { prompt_tokens: 1200, completion_tokens: 120, total_tokens: 1320 },
      })}\n\n`,
    );
    res.write('data: [DONE]\n\n');
    res.end();
  });
});
await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', () => resolve()));
const providerPort = (provider.address() as import('node:net').AddressInfo).port;

const modelsPath = path.join(root, 'models.json');
fs.writeFileSync(
  modelsPath,
  JSON.stringify({
    $schema: 'https://pi.agent/models.json',
    providers: {
      scripted: {
        name: 'Scripted provider',
        api: 'openai-completions',
        apiKey: 'plain-test-key',
        baseUrl: `http://127.0.0.1:${providerPort}/v1`,
        models: [{ id: 'scripted-1', name: 'Scripted 1', contextWindow: 200000, maxTokens: 4096 }],
      },
    },
  }),
  { mode: 0o600 },
);

process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';
process.env.PI_MODELS_PATH = modelsPath;

const { app, platform } = await import('../src/server.js');

type Preview = {
  conversationId: string;
  empty?: 'no-round' | 'unavailable';
  text?: string;
  systemPrompt?: string;
  at: number;
  seq?: number;
  origin?: 'user' | 'bot' | 'system';
};

after(async () => {
  await platform.stop();
  provider.close();
  fs.rmSync(root, { recursive: true, force: true });
});

// ------------------------------------------------------------------ helpers
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(label: string, check: () => boolean | Promise<boolean>, ms = 30_000): Promise<void> {
  const start = Date.now();
  for (;;) {
    if (await check()) return;
    if (Date.now() - start > ms) assert.fail(`超时：${label}`);
    await sleep(25);
  }
}

/** 一轮跑完：答案进转录 **且** 这只 Bot 回到 idle（`afterRun` 钩子在 run 结束前跑完）。 */
async function waitRound(botId: string, conversationId: string, needle: string): Promise<void> {
  await waitFor(`「${needle}」这一轮跑完`, async () => {
    const entries = await platform.transcript(conversationId, 200);
    return entries.some((entry) => entry.text.includes(needle)) && platform.botStatuses()[botId] === 'idle';
  });
}

let botSeq = 0;
async function newBot(label: string): Promise<{ botId: string; dmId: string }> {
  botSeq += 1;
  const bot = platform.store.createBot({
    name: `${label}-${botSeq}`,
    model: { provider: 'scripted', modelId: 'scripted-1' },
  });
  const dm = await platform.ensureDmThread(bot.id);
  return { botId: bot.id, dmId: String(dm.id) };
}

async function previewOf(conversationId: string): Promise<{ status: number; body: Preview }> {
  const res = await app.request(`http://localhost/api/threads/${encodeURIComponent(conversationId)}/prompt-preview`);
  return { status: res.status, body: (await res.json()) as Preview };
}

/** React 的文本转义（`renderToStaticMarkup` 的输出里正文是转义过的，含 `'` → `&#x27;`）。 */
const escapeHtml = (text: string): string =>
  text.replace(/[&<>"']/g, (ch) =>
    ch === '&' ? '&amp;' : ch === '<' ? '&lt;' : ch === '>' ? '&gt;' : ch === '"' ? '&quot;' : '&#x27;',
  );

const { PromptPreviewSection, promptPreviewLabel, systemPromptPreviewLabel } = await importWeb<{
  PromptPreviewSection: any;
  promptPreviewLabel: (preview: Preview | null | undefined) => string;
  systemPromptPreviewLabel: (preview: Preview | null | undefined) => string;
}>('features/inspector/PromptPreviewSection');

const render = (props: Record<string, unknown>): Promise<string> => renderUi(h(PromptPreviewSection, props));

// ------------------------------------------------------------------ 1. 逐字对拍
/** 用例 1/2 共用同一只 Bot 与同一只 DM（第二轮才有「最近一轮」可言）。 */
const dmCase = { botId: '', dmId: '', firstSeq: 0 };

test('同一次请求内对拍：接口返回的正文与系统提示词同 provider 收到的逐字相同，且是最近一轮', async () => {
  const { botId, dmId } = await newBot('PREVIEW-DM');
  dmCase.botId = botId;
  dmCase.dmId = dmId;

  // ---- 第一轮
  const firstExpected = requestSeq + 1;
  await platform.sendUserMessage({ botId, text: ROUND_1 });
  await waitRound(botId, dmId, `第 ${firstExpected} 次响应`);

  const provider1 = seenUserTexts[seenUserTexts.length - 1]!;
  const providerSystem1 = seenSystemTexts[seenSystemTexts.length - 1]!;
  assert.ok(provider1.includes(ROUND_1), `provider 应该收到第一轮正文：${JSON.stringify(provider1.slice(0, 80))}`);
  assert.ok(providerSystem1.length > 0, 'provider 应该收到非空的系统提示词');

  const first = await previewOf(dmId);
  assert.equal(first.status, 200);
  assert.equal(first.body.text, provider1, '第一轮：接口正文与 provider 收到的必须逐字相同');
  assert.equal(first.body.systemPrompt, providerSystem1, '第一轮：接口系统提示词与 provider 收到的必须逐字相同');
  assert.equal(first.body.origin, 'user');
  assert.ok((first.body.seq ?? 0) > 0, '要带 entry 序号（说明是哪一轮）');
  assert.ok(first.body.at > 0, '要带时间（说明是哪一轮）');
  dmCase.firstSeq = first.body.seq ?? 0;

  // ---- 第二轮
  const secondExpected = requestSeq + 1;
  await platform.sendUserMessage({ botId, text: ROUND_2 });
  await waitRound(botId, dmId, `第 ${secondExpected} 次响应`);

  /** provider 侧看到的那一份（同一个请求里抄下来的，不是这里重新拼的）。 */
  const providerText = seenUserTexts[seenUserTexts.length - 1]!;
  const providerSystem = seenSystemTexts[seenSystemTexts.length - 1]!;

  const second = await previewOf(dmId);
  assert.equal(second.status, 200);
  assert.equal(second.body.text, providerText, '接口正文与 provider 收到的必须逐字相同');
  assert.equal(second.body.systemPrompt, providerSystem, '接口系统提示词与 provider 收到的必须逐字相同');
  assert.ok(providerText.includes(ROUND_2), 'provider 收到的应该是第二轮的正文');
  assert.equal(providerText.includes(ROUND_1), false, '第二轮不该还带着第一轮');

  // 不是「前端那份」：用户看到的正文是剥掉前缀的干净文本，模型那份带前缀（两条路不许混）。
  assert.notEqual(second.body.text, ROUND_2, '模型正文 ≠ 气泡里显示的正文（不许拿显示文本顶替）');
  assert.ok(second.body.text!.startsWith(USER_PREFIX), `模型正文应以 user-prefix 开头：${JSON.stringify(second.body.text!.slice(0, 40))}`);
  assert.match(
    second.body.text!,
    /^<event kind="user_message" sender="human_user" time="\d{4}\/\d{1,2}\/\d{1,2} \d{2}:\d{2}:\d{2} 周[日一二三四五六]" timezone="[^"\n]+">\n/,
    '模型正文第一行应带当前时间与时区',
  );
  assert.ok(second.body.text!.endsWith(`${ROUND_2}\n</event>`), '模型正文包着用户写的那句与闭合标签');

  // 最近一轮：序号必须往后走（同一条 entry 不算新的一轮）。
  assert.ok((second.body.seq ?? 0) > dmCase.firstSeq, '第二轮的 entry 序号应该大于第一轮');

  // ---- 开发者视图里画的是同一份（DOM 级对拍）
  const markup = await render({ developerMode: true, preview: second.body });
  assert.ok(
    markup.includes(escapeHtml(providerText)),
    `开发者视图里的正文必须与 provider 收到的逐字相同：\n--- provider ---\n${providerText}\n--- DOM ---\n${markup}`,
  );
  assert.ok(
    markup.includes(escapeHtml(providerSystem)),
    '开发者视图里的系统提示词必须与 provider 收到的逐字相同',
  );
  assert.ok(markup.includes('本轮提示词'), '开发者视图里要有本轮提示词');
  assert.ok(markup.includes('系统提示词'), '开发者视图里要有系统提示词');
  assert.ok(markup.includes(systemPromptPreviewLabel(second.body)), '系统提示词应显示字符数标签');
  assert.match(markup, /<details[^>]*data-ui="system-prompt-preview"[^>]*>/, '系统提示词应使用 details 折叠');
  assert.match(markup, /<details[^>]*data-ui="turn-prompt-preview"[^>]*>/, '本轮提示词应使用 details 折叠');
  assert.doesNotMatch(markup, /<details[^>]*data-ui="system-prompt-preview"[^>]*\bopen(?:\s|>|=)/, '系统提示词默认折叠');
  assert.doesNotMatch(markup, /<details[^>]*data-ui="turn-prompt-preview"[^>]*\bopen(?:\s|>|=)/, '本轮提示词默认折叠');
  const systemSummary = markup.match(/<details[^>]*data-ui="system-prompt-preview"[^>]*>[\s\S]*?<summary[^>]*>([\s\S]*?)<\/summary>/)?.[1] ?? '';
  const turnSummary = markup.match(/<details[^>]*data-ui="turn-prompt-preview"[^>]*>[\s\S]*?<summary[^>]*>([\s\S]*?)<\/summary>/)?.[1] ?? '';
  assert.equal((systemSummary.match(/<svg\b/g) ?? []).length, 2, '系统提示词折叠行只保留展开 chevron 与复制图标，无重复前缀 icon');
  assert.equal((turnSummary.match(/<svg\b/g) ?? []).length, 2, '本轮提示词折叠行只保留展开 chevron 与复制图标，无重复前缀 icon');

  // ---- 哪一轮：时间 + 序号（两者都在标签里，且标签与画出来的正文对应）
  const label = promptPreviewLabel(second.body);
  assert.ok(markup.includes(label), `标签应该在渲染结果里：${label}`);
  assert.match(label, new RegExp(`#${second.body.seq}\\b`), '标签里要有轮次（entry）号');
  assert.match(label, /\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/, '标签里要有时间');
  assert.match(label, new RegExp(`${providerText.length} 字符`), '标签里要有字符数（段长度）');
  assert.ok(label !== promptPreviewLabel(first.body), '两轮的标签不该一模一样');
});

// ------------------------------------------------------------------ 2. 反控：普通视图
test('反控：开发者视图关着时，这段内容不在渲染结果里', async () => {
  const { body } = await previewOf(dmCase.dmId);
  assert.ok(body.text, '前提：这一轮已经有正文');
  assert.ok(body.systemPrompt, '前提：这一轮已经有系统提示词');

  const off = await render({ developerMode: false, preview: body });
  assert.equal(off.includes('本轮提示词'), false, '普通视图里不该有这一段');
  assert.equal(off.includes('系统提示词'), false, '普通视图里不该有系统提示词');
  assert.equal(off.includes(escapeHtml(body.text!)), false, '普通视图里不该有提示词正文');
  assert.equal(off.includes(escapeHtml(body.systemPrompt!)), false, '普通视图里不该有系统提示词正文');
  assert.equal(off.includes(ROUND_2), false);
  assert.equal(off.includes('prompt-preview'), false, '连容器都不该渲染');
});

test('消息回复：同会话已完成消息可引用，模型读到服务端解析的原文', async () => {
  const { botId, dmId } = dmCase;
  const entries = await platform.transcript(dmId, 200);
  const original = entries.find((entry) => entry.replyable)!;
  const user = entries.find((entry) => entry.role === 'user')!;
  const foreign = await newBot('REPLY-FOREIGN');
  const send = (id: string, threadId: string, replyToEntryId: string) =>
    app.request(`http://localhost/api/bots/${id}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '针对这条回复', threadId, replyToEntryId }),
    });

  assert.equal((await send(botId, dmId, user.id)).status, 400);
  assert.equal((await send(foreign.botId, foreign.dmId, original.id)).status, 400);
  assert.equal((await send(foreign.botId, dmId, original.id)).status, 400);

  const stageRes = await app.request(`http://localhost/api/bots/${botId}/uploads/stage`, {
    method: 'POST',
    headers: {
      'content-type': 'application/octet-stream',
      'x-upload-filename': encodeURIComponent('example.txt'),
      'x-upload-mime': 'text/plain',
    },
    body: Buffer.from('附件正文', 'utf8'),
  });
  assert.equal(stageRes.status, 200);
  const { stageId } = (await stageRes.json()) as { stageId: string };

  const expected = requestSeq + 1;
  const response = await app.request(`http://localhost/api/bots/${botId}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      text: '针对这条回复',
      threadId: dmId,
      replyToEntryId: original.id,
      stagedUploads: [stageId],
    }),
  });
  assert.equal(response.status, 200);
  await waitRound(botId, dmId, `第 ${expected} 次响应`);
  const body = (await previewOf(dmId)).body;
  assert.equal(body.text, seenUserTexts.at(-1));
  assert.ok(body.text?.includes(`#${original.id}`));
  assert.ok(body.text?.includes(original.text));
  const reply = (await platform.transcript(dmId, 200)).find((entry) => entry.reply);
  assert.equal(reply?.text, '针对这条回复');
  assert.deepEqual(reply?.reply, { entryId: original.id, preview: original.text });

  const history = await app.request(`http://localhost/api/threads/${dmId}/entries?around=${original.id}&limit=1`);
  assert.equal(history.status, 200);
  assert.equal((await history.json()).entries[0].id, original.id);
});

// ------------------------------------------------------------------ 3. 空态
test('空态：还没有任何一轮 → 200 + 明确空态；会话不可读 → 200，渲染不炸', async () => {
  const { dmId } = await newBot('PREVIEW-EMPTY');
  const fresh = await previewOf(dmId);
  assert.equal(fresh.status, 200, '空会话不是错误');
  assert.equal(fresh.body.empty, 'no-round');
  assert.equal(fresh.body.text, undefined, '没有正文时不许编一个空串充数');
  assert.equal(fresh.body.at, 0);

  const emptyMarkup = await render({ developerMode: true, preview: fresh.body });
  assert.ok(emptyMarkup.includes('这个会话还没有跑过任何一轮'), `空态要有一句人话：${emptyMarkup}`);
  assert.equal(emptyMarkup.includes('prompt-preview-text'), false, '空态不画正文块');

  const missing = await previewOf('conv-does-not-exist');
  assert.equal(missing.status, 200, '会话不存在也不是 500');
  assert.equal(missing.body.empty, 'unavailable');

  const missingMarkup = await render({ developerMode: true, preview: missing.body });
  assert.ok(missingMarkup.includes('读不到这一轮的提示词'), `不可读要有一句人话：${missingMarkup}`);

  // 读失败（服务端给了 error）也不炸，错误行照实画出来。
  const failed = await render({ developerMode: true, preview: null, error: 'HTTP 502' });
  assert.ok(failed.includes('读取本轮提示词失败'), failed);
  assert.ok(failed.includes('HTTP 502'), failed);
});

// ------------------------------------------------------------------ 4. 接线
test('接线：开发者视图开关就是已有的 ui.showTools，普通视图拿不到这个 prop', async () => {
  const chatArea = readWebSource('features/chat/ChatArea');
  assert.match(chatArea, /developerMode=\{showTools\}/, 'ChatArea 要把 showTools 当开发者视图开关传下去');

  const runtime = readWebSource('features/inspector/RuntimeSection');
  assert.match(runtime, /developerMode=\{developerMode\}/, 'RuntimeSection 只按这个开关渲染本轮提示词');
  assert.match(runtime, /prompt-preview/, 'RuntimeSection 要真的去拉这条路由');

  const panel = readWebSource('features/board/RightTaskPanel');
  assert.match(panel, /developerMode=\{developerMode\}/, 'RightTaskPanel 不许自己发明开关');
});

// ------------------------------------------------------------------ 5. 系统提示词各段字符占比（P2）
test('系统提示词各段字符占比：正确拆解 instructions 子段、降序排列，纯文本回退且尊重开发者开关', async () => {
  const { parseSystemPromptBreakdown, formatCompactChars } = await importWeb<{
    parseSystemPromptBreakdown: (text: string) => {
      totalChars: number;
      items: Array<{ key: string; chars: number; percent: number }>;
    };
    formatCompactChars: (chars: number) => string;
  }>('features/inspector/lib/promptBreakdown');

  assert.equal(formatCompactChars(0), '0');
  assert.equal(formatCompactChars(999), '999');
  assert.equal(formatCompactChars(1000), '1.0k');
  assert.equal(formatCompactChars(21433), '21.4k');

  const plain = 'plain text without xml sections';
  assert.deepEqual(parseSystemPromptBreakdown(plain), { totalChars: plain.length, items: [] });

  const sampleSystem = [
    '<soul>\n你是助手。\n</soul>',
    `<skills>\n${'技能行说明文字\n'.repeat(80)}</skills>`,
    '<bot-memory>\n记忆内容\n</bot-memory>',
    '<codemode>\n脚本说明\n</codemode>',
    '<instructions>',
    '<identity>\n你是助手。\n其他 Bot：\n- bot-a（甲）\n- bot-b（乙）\n</identity>',
    '<thread-role>\n这是主对话。\n</thread-role>',
    '<capabilities>\n## 当前可用能力\n- bash\n</capabilities>',
    '<environment>\n当前工作目录：/tmp\n<remote-environments>\n- box-1: 测试机\n</remote-environments>\n</environment>',
    '<guidelines>\n遵守规则。\n</guidelines>',
    '</instructions>',
  ].join('\n');

  const parsed = parseSystemPromptBreakdown(sampleSystem);
  assert.equal(parsed.totalChars, sampleSystem.length);
  const keys = parsed.items.map((item) => item.key);
  for (const expectedKey of [
    'skills',
    'soul',
    'bot-memory',
    'codemode',
    'identity',
    'peers',
    'thread-role',
    'capabilities',
    'remote-environments',
    'environment',
    'guidelines',
  ]) {
    assert.ok(keys.includes(expectedKey), `缺少段 ${expectedKey}，实际：${keys.join(', ')}`);
  }
  assert.equal(parsed.items[0]?.key, 'skills', '占比最大的 skills 应排在第一位');
  for (let i = 1; i < parsed.items.length; i += 1) {
    assert.ok(parsed.items[i - 1]!.chars >= parsed.items[i]!.chars, '结果必须按字符数降序排列');
  }

  const onMarkup = await render({
    developerMode: true,
    preview: { conversationId: 'c1', text: 'turn body', at: 1700000000000, seq: 3, systemPrompt: sampleSystem },
  });
  assert.ok(onMarkup.includes('data-ui="system-prompt-breakdown"'), '开发者视图应渲染占比条');
  const summaryEnd = onMarkup.indexOf('</summary>');
  const breakdownAt = onMarkup.indexOf('data-ui="system-prompt-breakdown"');
  const preAt = onMarkup.indexOf('data-ui="system-prompt-text"');
  assert.ok(summaryEnd > 0 && breakdownAt > summaryEnd && preAt > breakdownAt, '占比条应位于 summary 与 pre 之间');
  assert.ok(onMarkup.includes(escapeHtml(sampleSystem)), 'system-prompt-text 仍须原样展示完整系统提示词');

  const systemSummary =
    onMarkup.match(/<details[^>]*data-ui="system-prompt-preview"[^>]*>[\s\S]*?<summary[^>]*>([\s\S]*?)<\/summary>/)?.[1] ?? '';
  assert.equal((systemSummary.match(/<svg\b/g) ?? []).length, 2, 'summary 仍须只有 2 个 svg');

  const offMarkup = await render({
    developerMode: false,
    preview: { conversationId: 'c1', text: 'turn body', at: 1700000000000, seq: 3, systemPrompt: sampleSystem },
  });
  assert.equal(offMarkup.includes('system-prompt-breakdown'), false, '普通视图不得渲染占比条');
});

function extractSnapshotSystemPrompt(filePath: string): string {
  const content = fs.readFileSync(filePath, 'utf8');
  const sections: string[] = [];
  const headerRe = /^=== system · [^\n]+===\n/gm;
  const matches = [...content.matchAll(headerRe)];
  for (const match of matches) {
    const start = (match.index ?? 0) + match[0].length;
    const nextHeaderIdx = content.indexOf('\n=== ', start);
    const body = nextHeaderIdx === -1 ? content.slice(start) : content.slice(start, nextHeaderIdx);
    sections.push(body.replace(/\n$/, ''));
  }
  assert.ok(sections.length > 0, `快照缺少 system 段：${filePath}`);
  return sections.join('\n\n');
}

test('系统提示词占比：5 份真实快照严格守恒、固定 6 项折叠且明细对读屏/触屏可达', async () => {
  const { parseSystemPromptBreakdown } = await importWeb<{
    parseSystemPromptBreakdown: (text: string) => {
      totalChars: number;
      items: Array<{ key: string; chars: number; percent: number }>;
    };
  }>('features/inspector/lib/promptBreakdown');
  const { buildDisplayBreakdown, formatBreakdownPercent } = await importWeb<{
    buildDisplayBreakdown: (
      items: readonly { key: string; chars: number; percent: number }[],
      totalChars: number,
      t: (key: string) => string,
    ) => Array<{
      key: string;
      chars: number;
      percent: number;
      label: string;
      tooltip: string;
      collapsedDetails?: string;
    }>;
    formatBreakdownPercent: (percent: number) => string;
  }>('features/inspector/PromptPreviewSection');
  const { LOCALE_MESSAGES } = await importWeb<{
    LOCALE_MESSAGES: Record<string, Record<string, string>>;
  }>('lib/i18n');

  const zhT = (key: string): string => LOCALE_MESSAGES['zh-Hans']?.[key] ?? key;

  assert.equal(formatBreakdownPercent(0), '0%');
  assert.equal(formatBreakdownPercent(0.49), '<1%');
  assert.equal(formatBreakdownPercent(0.5), '1%');
  assert.equal(formatBreakdownPercent(42.6), '43%');

  const snapshotDir = path.join(process.cwd(), 'test', '__snapshots__', 'prompts');
  const snapshotFiles = fs
    .readdirSync(snapshotDir)
    .filter((name) => name.endsWith('.txt'))
    .sort();
  assert.equal(snapshotFiles.length, 5, `预期 5 份快照，实际：${snapshotFiles.join(', ')}`);

  let devDmSystem = '';
  for (const fileName of snapshotFiles) {
    const systemPrompt = extractSnapshotSystemPrompt(path.join(snapshotDir, fileName));
    if (fileName === 'dev-dm.txt') devDmSystem = systemPrompt;
    const parsed = parseSystemPromptBreakdown(systemPrompt);
    assert.equal(parsed.totalChars, systemPrompt.length, `${fileName}: totalChars 不一致`);
    const charSum = parsed.items.reduce((sum, item) => sum + item.chars, 0);
    assert.equal(charSum, parsed.totalChars, `${fileName}: sum(items.chars) 必须严格等于 totalChars`);
    const percentSum = parsed.items.reduce((sum, item) => sum + item.percent, 0);
    assert.ok(Math.abs(percentSum - 100) < 1e-9, `${fileName}: 百分数合计应为 100，实际 ${percentSum}`);
    assert.ok(parsed.items.length > 6, `${fileName}: 真实快照应包含超过 6 个分段以便验证折叠`);

    const display = buildDisplayBreakdown(parsed.items, parsed.totalChars, zhT);
    assert.equal(display.length, 6, `${fileName}: 超过 6 项时必须固定折叠为 6 项（前 5 + 其他）`);
    assert.equal(display[5]?.key, 'other', `${fileName}: 第 6 项必须是 aggregated other`);
    assert.equal(
      display.reduce((sum, item) => sum + item.chars, 0),
      parsed.totalChars,
      `${fileName}: 折叠后字符总数仍须守恒`,
    );
    const other = display[5]!;
    assert.ok(other.collapsedDetails && other.collapsedDetails.length > 0, `${fileName}: 其他项应带明细`);
    assert.ok(
      other.tooltip.includes(String(other.chars)) && other.tooltip.includes(other.collapsedDetails),
      `${fileName}: tooltip 须含聚合字符数与明细：${other.tooltip}`,
    );
  }

  // dev-dm 实测总长与渲染可达性（aria-label + 可聚焦按钮，不只靠 title）
  assert.ok(devDmSystem.length > 0);
  const devDmParsed = parseSystemPromptBreakdown(devDmSystem);
  const devDmDisplay = buildDisplayBreakdown(devDmParsed.items, devDmParsed.totalChars, zhT);
  const devDmOther = devDmDisplay[5]!;
  const markup = await render({
    developerMode: true,
    preview: { conversationId: 'c-snap', text: 'hi', at: 1700000000000, seq: 1, systemPrompt: devDmSystem },
  });
  const escapedOtherTooltip = escapeHtml(devDmOther.tooltip);
  assert.ok(
    markup.includes(`data-ui="system-prompt-breakdown-other"`),
    '聚合项须渲染为可交互按钮以便触屏与键盘访问',
  );
  assert.ok(
    markup.includes(`aria-expanded="false"`),
    '聚合明细按钮初始 aria-expanded 应为 false',
  );
  assert.ok(
    markup.includes(`aria-label="${escapedOtherTooltip}"`),
    '聚合明细必须写入 aria-label，供读屏器可达',
  );
  assert.ok(
    markup.includes(`title="${escapedOtherTooltip}"`),
    '聚合明细仍须保留 title 供桌面悬停',
  );
  const imgAria = markup.match(/role="img"[^>]*aria-label="([^"]*)"/)?.[1] ?? '';
  assert.ok(
    imgAria.includes(escapedOtherTooltip),
    '占比条 role="img" 的 aria-label 应包含聚合明细',
  );
});

test('buildDisplayBreakdown 折叠边界：<=6 全列，>6 无论 other 位置一律 5 + 其他 = 6，且 ACP 标签有 i18n', async () => {
  const { buildDisplayBreakdown } = await importWeb<{
    buildDisplayBreakdown: (
      items: readonly { key: string; chars: number; percent: number }[],
      totalChars: number,
      t: (key: string) => string,
    ) => Array<{ key: string; chars: number; percent: number; label: string; tooltip: string; collapsedDetails?: string }>;
  }>('features/inspector/PromptPreviewSection');
  const { LOCALE_MESSAGES } = await importWeb<{
    LOCALE_MESSAGES: Record<string, Record<string, string>>;
  }>('lib/i18n');

  const mk = (entries: Array<[string, number]>) => {
    const total = entries.reduce((sum, [, n]) => sum + n, 0);
    return {
      total,
      items: entries.map(([key, chars]) => ({ key, chars, percent: (chars / total) * 100 })),
    };
  };
  const zhT = (key: string): string => LOCALE_MESSAGES['zh-Hans']?.[key] ?? key;

  // <= 5 与 === 6：全列不折叠
  const five = mk([['a', 50], ['b', 40], ['c', 30], ['d', 20], ['e', 10]]);
  assert.equal(buildDisplayBreakdown(five.items, five.total, zhT).length, 5);
  assert.equal(buildDisplayBreakdown(five.items, five.total, zhT).some((item) => item.collapsedDetails), false);

  const six = mk([['a', 60], ['b', 50], ['c', 40], ['d', 30], ['e', 20], ['f', 10]]);
  const sixDisp = buildDisplayBreakdown(six.items, six.total, zhT);
  assert.equal(sixDisp.length, 6);
  assert.equal(sixDisp.some((item) => item.collapsedDetails), false);

  // 7 项无 other：前 5 + 其他 = 6（且聚合占比 <0.5% 时格式化为 <1%）
  const sevenNoOther = mk([['a', 700], ['b', 600], ['c', 500], ['d', 400], ['e', 300], ['f', 2], ['g', 1]]);
  const sevenDisp = buildDisplayBreakdown(sevenNoOther.items, sevenNoOther.total, zhT);
  assert.equal(sevenDisp.length, 6);
  assert.equal(sevenDisp[5]?.key, 'other');
  assert.equal(sevenDisp[5]?.chars, 3);
  assert.ok(sevenDisp[5]?.tooltip.includes('<1%'), `聚合占比 3/2503 应格式化为 <1%，实际：${sevenDisp[5]?.tooltip}`);

  // 7 项且 other 在前 5 内（索引 0 与索引 2）：仍严格返回 5 个非 other + 1 个聚合 other = 6
  const sevenOtherFirst = mk([['other', 90], ['a', 60], ['b', 50], ['c', 40], ['d', 30], ['e', 20], ['f', 10]]);
  const dispFirst = buildDisplayBreakdown(sevenOtherFirst.items, sevenOtherFirst.total, zhT);
  assert.equal(dispFirst.length, 6);
  assert.deepEqual(dispFirst.map((item) => item.key), ['a', 'b', 'c', 'd', 'e', 'other']);
  assert.equal(dispFirst[5]?.chars, 100);
  assert.equal(dispFirst.reduce((sum, item) => sum + item.chars, 0), sevenOtherFirst.total);

  const sevenOtherMid = mk([['a', 90], ['b', 60], ['other', 50], ['c', 40], ['d', 30], ['e', 20], ['f', 10]]);
  const dispMid = buildDisplayBreakdown(sevenOtherMid.items, sevenOtherMid.total, zhT);
  assert.equal(dispMid.length, 6);
  assert.deepEqual(dispMid.map((item) => item.key), ['a', 'b', 'c', 'd', 'e', 'other']);
  assert.equal(dispMid[5]?.chars, 60);
  assert.equal(dispMid.reduce((sum, item) => sum + item.chars, 0), sevenOtherMid.total);

  // ACP 提示词 tag 三语标签
  const acpTags = ['platform-identity', 'persona', 'platform-rules', 'swarm-coordinator', 'swarm-member'];
  for (const locale of ['zh-Hans', 'zh-Hant', 'en']) {
    const tLocale = (key: string): string => LOCALE_MESSAGES[locale]?.[key] ?? key;
    const acpDisp = buildDisplayBreakdown(mk(acpTags.map((tag) => [tag, 100])).items, 500, tLocale);
    for (const item of acpDisp) {
      assert.notEqual(item.label, item.key, `${locale}: ${item.key} 应映射到本地化文案，不能回退原始 tag`);
      assert.equal(item.label.startsWith('ws.prompt.'), false, `${locale}: ${item.key} 缺译文`);
    }
  }
});

test('parseSystemPromptBreakdown 边界：同 tag 嵌套、未闭合标签、未知子段、多 instructions 块与纯文本回退', async () => {
  const { parseSystemPromptBreakdown } = await importWeb<{
    parseSystemPromptBreakdown: (text: string) => {
      totalChars: number;
      items: Array<{ key: string; chars: number; percent: number }>;
    };
  }>('features/inspector/lib/promptBreakdown');

  const assertConserved = (input: string) => {
    const res = parseSystemPromptBreakdown(input);
    assert.equal(res.totalChars, input.length);
    assert.equal(res.items.reduce((sum, item) => sum + item.chars, 0), res.totalChars);
    const pctSum = res.items.reduce((sum, item) => sum + item.percent, 0);
    assert.ok(Math.abs(pctSum - 100) < 1e-9, `percent sum 应为 100，实际 ${pctSum}`);
    return res;
  };

  // 空串与纯文本
  assert.deepEqual(parseSystemPromptBreakdown(''), { totalChars: 0, items: [] });
  assert.deepEqual(parseSystemPromptBreakdown('just plain text'), { totalChars: 15, items: [] });

  // 仅有未闭合标签 -> 纯文本回退
  const onlyUnclosed = '<soul>\nhello without close';
  assert.deepEqual(parseSystemPromptBreakdown(onlyUnclosed), { totalChars: onlyUnclosed.length, items: [] });

  // 同 tag 块级嵌套与行内同 tag 嵌套
  const nestedBlock = '<soul>\n<soul>\ninner\n</soul>\nouter\n</soul>';
  const nestedRes = assertConserved(nestedBlock);
  assert.deepEqual(nestedRes.items.map((item) => [item.key, item.chars]), [['soul', nestedBlock.length]]);

  const nestedInline = '<soul>\n<soul>inline</soul>\nouter\n</soul>';
  const nestedInlineRes = assertConserved(nestedInline);
  assert.deepEqual(nestedInlineRes.items.map((item) => [item.key, item.chars]), [['soul', nestedInline.length]]);

  // 未闭合标签 + 合法标签（无 instructions 时残余归 other）
  const unclosedPlusValid = '<broken>\nraw\n<soul>\nhi\n</soul>\n';
  const unclosedRes = assertConserved(unclosedPlusValid);
  const unclosedMap = Object.fromEntries(unclosedRes.items.map((item) => [item.key, item.chars]));
  assert.equal(unclosedMap.soul, '<soul>\nhi\n</soul>'.length);
  assert.equal(unclosedMap.other, unclosedPlusValid.length - unclosedMap.soul);

  // <instructions> 内未知子段与多个 <instructions> 块（后者不得覆盖前者）
  const withUnknown = [
    '<instructions>',
    '<identity>\nid\n</identity>',
    '<custom-note>\nunknown-1\n</custom-note>',
    '</instructions>',
    '<instructions>',
    '<another-custom>\nunknown-2\n</another-custom>',
    '</instructions>',
  ].join('\n');
  const unknownRes = assertConserved(withUnknown);
  const unknownMap = Object.fromEntries(unknownRes.items.map((item) => [item.key, item.chars]));
  assert.equal(unknownMap.identity, '<identity>\nid\n</identity>'.length);
  assert.equal(unknownMap.instructions, withUnknown.length - unknownMap.identity);
  assert.equal(unknownMap.other, undefined);
});
