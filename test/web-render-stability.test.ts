import assert from 'node:assert/strict';
import test from 'node:test';

import { importWeb, readWebSource } from './helpers/web.js';

// Pure helpers only — this file asserts on source strings, not on rendered output: real rendering lives in
// `test/web-render.test.ts` (W-c0, `react-dom/server`). 下面两条路径都走 `helpers/web`，与渲染测试同一个入口。
const { botsSignature, messageRendererPropsEqual, splitBotMentions } = await importWeb<{
  botsSignature: (bots?: { id: string; name: string; avatar?: string }[]) => string;
  messageRendererPropsEqual: (prev: any, next: any) => boolean;
  splitBotMentions: (
    text: string,
    allBots: readonly { id: string; name: string; avatar?: string }[],
  ) => Array<{ type: 'text'; text: string } | { type: 'mention'; bot: { id: string; name: string }; raw: string }>;
}>('features/chat/MessageRenderer');
const { botsContentKey } = await importWeb<{
  botsContentKey: (bots?: { id: string; name: string; avatar?: string }[]) => string;
}>('features/chat/entry/rowModel');
const { modelKey, modelPathPrefix, modelLabel, modelTag } = await importWeb<{
  modelKey: (model?: any) => string;
  modelPathPrefix: (model?: any) => string;
  modelLabel: (model?: any) => string;
  modelTag: (model?: any) => string | undefined;
}>('lib/modelIdentity');

const webSrc = (relative: string): string => readWebSource(relative);

// ------------------------------------------------------------------ C1: markdown components must not churn
test('botsSignature keys the markdown component map on content, not on array identity', () => {
  const poll1 = [
    { id: 'bot-a', name: '豆见' },
    { id: 'bot-b', name: 'AI对话采集' },
  ];
  // The task dialog hands `allBots` down from a polled response: same content, brand-new objects and array.
  const poll2 = poll1.map((bot) => ({ ...bot }));

  assert.notEqual(poll1, poll2, 'the poll really does produce a new array');
  assert.notEqual(poll1[0], poll2[0], '…and new element objects');
  assert.equal(
    botsSignature(poll1),
    botsSignature(poll2),
    'a content-identical poll must not change the memo key — otherwise every code block remounts every 1.5s',
  );

  // The key is not a constant: anything that really changes the rendered pills must invalidate the map.
  assert.notEqual(botsSignature(poll1), botsSignature([{ id: 'bot-a', name: '豆见' }]), 'a removed bot changes the key');
  assert.notEqual(botsSignature(poll1), botsSignature([poll1[0]!, { id: 'bot-b', name: 'AI 采集' }]), 'a renamed bot changes the key');
  assert.notEqual(botsSignature(poll1), botsSignature([poll1[1]!, poll1[0]!]), 'order is part of the rendered output');

  // Defensive: no bots at all is a single stable key (the prop default `[]` is a fresh array on every render too).
  assert.equal(botsSignature(undefined), '');
  assert.equal(botsSignature([]), '');
  assert.equal(botsSignature(undefined), botsSignature([]));
});

test('MessageRenderer never passes an inline `components` literal to ReactMarkdown', () => {
  const source = webSrc('features/chat/MessageRenderer.tsx');

  // The bug: `components={{ code() {} }}` inside JSX made every entry a new element *type* on every render, so React
  // unmounted + remounted each `CodeBlock` (and SyntaxHighlighter re-tokenized the snippet) once per poll.
  assert.doesNotMatch(source, /components=\{\{/, 'an inline components literal is the C1 bug — it must stay out of the render body');
  assert.match(source, /components=\{components\}/, 'the render must consume the memoized map');

  // …and the memo must be keyed on content, not on the `allBots` array identity (which a polling parent churns).
  assert.match(source, /botsSignature\(allBots\)/, 'the memo key comes from botsSignature');
  assert.match(
    source,
    /useMemo\(\s*\(\)\s*=>\s*buildMarkdownComponents\(/,
    'the map is built through buildMarkdownComponents inside useMemo',
  );

  // The click handler is read through a ref, so a new closure neither rebuilds the map nor goes stale.
  assert.match(source, /onSelectBotRef/, 'onSelectBot must be reached through a live ref');
  assert.doesNotMatch(
    source,
    /\[botsKey,\s*allBots[^\]]*onSelectBot[^\]]*\]/,
    'depending on the closure identity would rebuild the map on every parent render',
  );
});

// ------------------------------------------------------------------ C2: (provider, id) identity and labels
test('modelKey identifies a model by provider AND id', () => {
  // The trap: two providers declaring the same bare id. Keying on `id` alone made the second option save the first
  // provider's credentials, and React warned about the duplicate key.
  const cpa = { provider: 'cpa', id: 'grok-4.7' };
  const grok = { provider: 'grok', id: 'grok-4.7' };

  assert.notEqual(modelKey(cpa), modelKey(grok), 'same id under two providers must be two identities');
  assert.equal(modelKey(cpa), modelKey({ ...cpa }), 'the key is stable for equal values');
  assert.equal(modelKey(cpa), modelKey({ provider: 'cpa', id: 'grok-4.7' }));
  assert.notEqual(modelKey(cpa), modelKey({ provider: 'cpa', id: 'grok-4.8' }));

  // Defensive: a nullish model has no identity, and it must not collide with a real one.
  assert.equal(modelKey(undefined), '');
  assert.equal(modelKey(null), '');
  assert.notEqual(modelKey({ provider: '', id: '' }), modelKey({ provider: 'cpa', id: 'grok-4.7' }));
});

test('modelPathPrefix takes everything before the LAST slash, and shows nothing when there is none', () => {
  // The reported data: both options carry provider 'team-gateway-local', so the id prefix is the only distinguishable part.
  assert.equal(modelPathPrefix('cpa/grok-4.7'), 'cpa');
  assert.equal(modelPathPrefix('grok/grok-4.7'), 'grok');

  // Multi-level ids keep the whole prefix.
  assert.equal(modelPathPrefix('a/b/model'), 'a/b');
  assert.equal(modelPathPrefix('openrouter/anthropic/claude-4'), 'openrouter/anthropic');

  // No slash → no prefix, and never an empty parenthesis.
  assert.equal(modelPathPrefix('grok-4.7'), null);
  assert.equal(modelPathPrefix('/grok-4.7'), null, 'an empty first segment is not a prefix');
  assert.equal(modelPathPrefix(''), null);

  // Odd but legal: a trailing slash still has a non-empty prefix.
  assert.equal(modelPathPrefix('cpa/'), 'cpa');
});

test('modelLabel returns a clean primary name and modelTag adds the channel badge only when needed', () => {
  assert.equal(modelLabel({ id: 'cpa/grok-4.7', name: 'Grok 4.7' }), 'Grok 4.7');
  assert.equal(modelTag({ id: 'cpa/grok-4.7', name: 'Grok 4.7' }), 'cpa');

  assert.equal(modelLabel({ id: 'workbuddy/kimi-k3.2-flash', name: 'workbuddy/kimi-k3.2-flash' }), 'kimi-k3.2-flash');
  assert.equal(modelTag({ id: 'workbuddy/kimi-k3.2-flash', name: 'workbuddy/kimi-k3.2-flash' }), 'workbuddy');

  assert.equal(
    modelLabel({ id: 'workbuddy/kimi-k3.2-flash', name: 'workbuddy/kimi-k3.2-flash-preview' }),
    'kimi-k3.2-flash-preview',
  );
  assert.equal(
    modelTag({ id: 'workbuddy/kimi-k3.2-flash', name: 'workbuddy/kimi-k3.2-flash-preview' }),
    'workbuddy',
  );

  // Names that already carry the channel prefix skip the redundant right-hand badge (including separator variants).
  assert.equal(
    modelLabel({ id: 'workbuddy/deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash · WorkBuddy' }),
    'DeepSeek V4.1 Flash · WorkBuddy',
  );
  assert.equal(
    modelTag({ id: 'workbuddy/deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash · WorkBuddy' }),
    undefined,
  );
  assert.equal(
    modelLabel({ id: 'opencode-go/deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash · OpenCode Go' }),
    'DeepSeek V4.1 Flash · OpenCode Go',
  );
  assert.equal(
    modelTag({ id: 'opencode-go/deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash · OpenCode Go' }),
    undefined,
  );
  assert.equal(modelLabel({ id: 'grok/grok-4.7', name: 'Grok 4.7' }), 'Grok 4.7');
  assert.equal(modelTag({ id: 'grok/grok-4.7', name: 'Grok 4.7' }), undefined);

  assert.equal(modelLabel({ id: 'workbuddy/kimi-k3.2-flash', name: 'Kimi K3.2 Flash' }), 'Kimi K3.2 Flash');
  assert.equal(modelTag({ id: 'workbuddy/kimi-k3.2-flash', name: 'Kimi K3.2 Flash' }), 'workbuddy');

  assert.equal(modelLabel({ id: 'a/b/model', name: 'Model' }), 'Model');
  assert.equal(modelTag({ id: 'a/b/model', name: 'Model' }), 'a/b');

  // Bare ids have no prefix and no tag.
  assert.equal(modelLabel({ id: 'grok-4.7', name: 'Grok 4.7' }), 'Grok 4.7');
  assert.equal(modelTag({ id: 'grok-4.7', name: 'Grok 4.7' }), undefined);

  // Missing name falls back to baseId (keeping full id only if nothing follows a trailing slash).
  assert.equal(modelLabel({ id: 'cpa/grok-4.7', name: '' }), 'grok-4.7');
  assert.equal(modelTag({ id: 'cpa/grok-4.7', name: '' }), 'cpa');
  assert.equal(modelLabel({ id: 'cpa/', name: '' }), 'cpa/');
  assert.equal(modelTag({ id: 'cpa/', name: '' }), undefined);

  assert.equal(modelLabel(undefined), '');
  assert.equal(modelTag(undefined), undefined);
});

test('ModelSelector keys and matches on the (provider, id) pair, never on the bare id', () => {
  const source = webSrc('components/ModelSelector.tsx');
  // 当前模型的显示口径（会话 → Bot → 全局 → 兜底）搬进了纯函数，身份仍在**那一份**代码里按 pair 算，所以
  // 「当前模型也是身份」这条断言跟着它一起搬；组件这边只要求显示来自那个纯函数，不自己用裸 id 拼。
  const state = webSrc('lib/modelSelectorState.ts');
  const pickerPanel = webSrc('components/ModelPickerPanel.tsx');

  // Identity for React and for selection.
  assert.match(source, /const key = modelKey\(model\)/, 'selection compares identity keys');
  assert.match(source, /\bkey,\n\s*label: modelLabel\(model\)/, 'picker item uses model identity as key');
  assert.match(pickerPanel, /key=\{item\.key\}/, 'the rendered list key is the item identity');
  assert.match(state, /modelKey\(\{ provider: ref\.provider, id: ref\.modelId \}\)/, 'the current model is an identity too');
  assert.match(source, /resolveModelSelectorState\(\{/, 'the trigger reads the resolved state, not `activeBot.model` directly');

  // The old `find((m) => m.id === modelId)` selected the first provider that declared that id.
  assert.doesNotMatch(source, /find\(\(m\)\s*=>\s*m\.id\s*===/, 'matching on id alone is the C2 data bug');

  // Display goes through modelLabel (clean primary name) and modelTag (optional right-hand channel badge).
  assert.match(source, /label: modelLabel\(model\)/, 'each option uses modelLabel for its primary name');
  assert.match(source, /meta: modelTag\(model\)/, 'each option passes modelTag for its optional right-hand badge');
  assert.match(pickerPanel, /\{item\.label\}/, 'panel renders the formatted label');
  assert.match(state, /modelLabel\(currentModelObj\)/, 'the trigger shows the same label');
});

test('splitBotMentions requires half-width @, escapes metacharacters, enforces length precedence and ASCII boundaries', () => {
  const bots = [
    { id: 'b-ai', name: 'ai' },
    { id: 'b-bot', name: 'Bot' },
    { id: 'b-bot-pro', name: 'Bot Pro' },
    { id: 'b-cpp', name: 'C++' },
    { id: 'b-bracket', name: 'Bot [1] (dev)' },
    { id: 'b-zh', name: '助手' },
    { id: 'b-zh-b', name: '助手B' },
    { id: 'b-home', name: '家' },
    { id: 'b-11', name: '11' },
  ];

  const mentionIds = (text: string): string[] =>
    splitBotMentions(text, bots)
      .filter((s) => s.type === 'mention')
      .map((s) => (s.type === 'mention' ? s.bot.id : ''));

  // Metacharacters do not throw and match literally when prefixed with @
  assert.deepEqual(mentionIds('Ask @C++ and @Bot [1] (dev) today'), ['b-cpp', 'b-bracket']);

  // Bare names (without leading half-width @) and full-width ＠ never match
  assert.deepEqual(mentionIds('Ask @C++ and Bot [1] (dev) today'), ['b-cpp']);
  for (const plain of ['已经交给助手B了', '同一商家', '11 个', '问＠助手怎么查', 'send email to foo@bot.com', 'check @botx and @110']) {
    assert.deepEqual(splitBotMentions(plain, bots), [{ type: 'text', text: plain }], plain);
  }

  // Longer name wins over prefix, matching is case-insensitive, and bare trailing name does not match
  assert.deepEqual(mentionIds('Ping @bot pro and @BOT and Bot'), ['b-bot-pro', 'b-bot']);

  // CJK-adjacent and numeric @mentions match, and empty bot list short-circuits
  assert.deepEqual(mentionIds('问@助手怎么查，顺便叫@家和@11'), ['b-zh', 'b-home', 'b-11']);
  assert.deepEqual(splitBotMentions('问@助手怎么查', []), [{ type: 'text', text: '问@助手怎么查' }]);
});

test('botsSignature/botsContentKey track avatar changes and messageRendererPropsEqual tracks onOpenImage presence', () => {
  const v1 = [{ id: 'a', name: 'Alpha', avatar: '😀' }];
  const v2 = [{ id: 'a', name: 'Alpha', avatar: '🤖' }];
  assert.notEqual(botsSignature(v1), botsSignature(v2));
  assert.notEqual(botsContentKey(v1), botsContentKey(v2));
  assert.equal(botsSignature(v1), botsContentKey(v1));

  const base = { content: 'hi', allBots: v1 };
  assert.equal(messageRendererPropsEqual(base, { ...base }), true);
  assert.equal(
    messageRendererPropsEqual({ ...base, onOpenImage: () => {} }, { ...base, onOpenImage: () => {} }),
    true,
    'two defined callbacks keep memo hit (callback routed through ref)',
  );
  assert.equal(
    messageRendererPropsEqual({ ...base, onOpenImage: undefined }, { ...base, onOpenImage: () => {} }),
    false,
    'toggling onOpenImage presence must re-render',
  );
});

