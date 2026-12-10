/**
 * #501：旧分身卡不许借用**后续轮次**的上下文用量。
 *
 * 起因：「继续分身」会复用原会话。#500 起执行控制台（`BotHandoffDialog`）展示模型 / 思考等级 / 上下文用量，取值时
 * 若这张卡没有该轮的 `contextTokens` 快照，就会回退到共享会话的当前值 —— 于是一张旧终态卡显示的是后面那一轮的数字。
 *
 * 现在的口径集中在 `resolveWorkRuntimeMeta`（`features/chat/handoff/handoffDescribe`）：
 *   - 运行中：会话实时值优先，缺失才退回开单快照（这一轮正在跑，会话当前值就是这一轮的值）；
 *   - 终态：**只认这张卡自己的快照**，缺失就当没有，绝不读共享会话的当前值。
 *
 * 四个字段（model / thinkingLevel / contextTokens / contextWindow）同一口径：只给用量开口子、模型与窗口仍借会话，
 * 就会拿新轮的窗口去除旧轮的 tokens，比例照样是错的。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { importWeb, readWebSource } from './helpers/web.js';

interface RuntimeMeta {
  model?: { provider: string; modelId: string };
  thinkingLevel?: string;
  contextTokens?: number;
  contextWindow?: number;
}

const { resolveWorkRuntimeMeta, formatWorkContext, resolveWorkContextWindow } = await importWeb<{
  resolveWorkRuntimeMeta: (snapshot: RuntimeMeta | null | undefined, sessionRuntime: RuntimeMeta | null | undefined, isActive: boolean) => RuntimeMeta;
  formatWorkContext: (contextTokens: number | undefined, contextWindow: number | undefined) => { label: string } | null;
  resolveWorkContextWindow: (model: any, explicitWindow: number | undefined, availableModels: any[]) => number | undefined;
}>('features/chat/handoff/handoffDescribe');

/** 轮次 B（后续在同一个共享会话里跑的那一轮）的实时用量。 */
const ROUND_B_LIVE: RuntimeMeta = {
  contextTokens: 92_400,
  contextWindow: 128_000,
  model: { provider: 'team-gateway', modelId: 'cpa/gpt-5.4' },
  thinkingLevel: 'high',
};

/** 轮次 A（旧的那一轮）自己落下的快照。 */
const ROUND_A_SNAPSHOT: RuntimeMeta = {
  contextTokens: 12_000,
  contextWindow: 128_000,
  model: { provider: 'team-gateway', modelId: 'cpa/gpt-5.2' },
  thinkingLevel: 'low',
};

const CATALOG = [
  { id: 'cpa/gpt-5.2', name: 'GPT-5.2', provider: 'team-gateway', contextWindow: 128_000 },
  { id: 'cpa/gpt-5.4', name: 'GPT-5.4', provider: 'team-gateway', contextWindow: 128_000 },
];

test('两轮共享会话、旧轮没有快照：旧卡一个字段都不借后面那一轮的', () => {
  // 旧卡（终态）自己没有任何快照，会话里躺着的却是轮次 B 的实时值。
  const meta = resolveWorkRuntimeMeta({}, ROUND_B_LIVE, false);

  assert.equal(meta.contextTokens, undefined, '没有该轮快照就不显示用量，而不是显示 92400');
  assert.equal(meta.contextWindow, undefined, '窗口也不借：借了就是拿 B 的窗口配 A 的 tokens');
  assert.equal(meta.model, undefined, '模型同理，不显示后面那一轮用的模型');
  assert.equal(meta.thinkingLevel, undefined);
  assert.equal(
    formatWorkContext(meta.contextTokens, meta.contextWindow),
    null,
    '没有用量就没有徽标（`BotHandoffDialog` 的渲染闸门）',
  );
});

test('缺快照的旧卡不会拿会话窗口把用量比例算出来', () => {
  // 极端情况：这张卡有 tokens 但没窗口，会话里有窗口 —— 也不能拼成「A 的 tokens / B 的窗口」。
  const meta = resolveWorkRuntimeMeta({ contextTokens: 12_000 }, ROUND_B_LIVE, false);
  assert.equal(meta.contextTokens, 12_000, '属于这一轮的 tokens 照旧显示');
  assert.equal(meta.contextWindow, undefined, '窗口仍不借会话的');
  const view = formatWorkContext(meta.contextTokens, meta.contextWindow);
  assert.equal(view?.label, '12.0k', '只剩 tokens，不再拼出假的 x / y 比例');
});

test('该轮有快照：终态卡显示快照，快照赢过会话当前值', () => {
  const meta = resolveWorkRuntimeMeta(ROUND_A_SNAPSHOT, ROUND_B_LIVE, false);
  assert.equal(meta.contextTokens, 12_000);
  assert.equal(meta.contextWindow, 128_000);
  assert.deepEqual(meta.model, ROUND_A_SNAPSHOT.model);
  assert.equal(meta.thinkingLevel, 'low');
  assert.equal(formatWorkContext(meta.contextTokens, meta.contextWindow)?.label, '12.0k / 128k');
});

test('单轮运行中（#500 既有能力）：会话实时值优先，缺了才退回开单快照', () => {
  const live = resolveWorkRuntimeMeta(ROUND_A_SNAPSHOT, ROUND_B_LIVE, true);
  assert.equal(live.contextTokens, 92_400, '正在跑的这一轮，会话值就是它的值');
  assert.equal(live.thinkingLevel, 'high');
  assert.deepEqual(live.model, ROUND_B_LIVE.model);

  const fallback = resolveWorkRuntimeMeta(ROUND_A_SNAPSHOT, null, true);
  assert.equal(fallback.contextTokens, 12_000, '跨 Bot 任务读执行方 DM 时没有会话值，仍用开单快照（不回归）');
  assert.deepEqual(fallback.model, ROUND_A_SNAPSHOT.model);
});

test('终态卡没有快照时，窗口按自己的模型目录算，不从会话兜底', () => {
  const meta = resolveWorkRuntimeMeta({ contextTokens: 30_000, model: ROUND_A_SNAPSHOT.model }, ROUND_B_LIVE, false);
  assert.equal(meta.contextWindow, undefined);
  assert.equal(
    resolveWorkContextWindow(meta.model, meta.contextWindow, CATALOG),
    128_000,
    '窗口由模型目录补齐（属于这张卡的模型），而不是会话里的当前值',
  );
});

test('口径只有一处：控制台不再自己拼「终态回退到会话当前值」的兜底', () => {
  const source = readWebSource('features/chat/handoff/use-bot-handoff/hook.ts');
  // 兜底一旦被拼回 `work*` 里（`sessionRuntime?.contextTokens ?? current?.contextTokens` 这种），#501 就复发了。
  const inlineFallback = /sessionRuntime\?\.(model|thinkingLevel|contextTokens|contextWindow)\s*\?\?/;
  assert.equal(inlineFallback.test(source), false, 'useBotHandoff 里不应再有逐字段的会话兜底表达式');
  assert.match(source, /const runtimeMeta = resolveWorkRuntimeMeta\(current, sessionRuntime, isActive\)/);
});
