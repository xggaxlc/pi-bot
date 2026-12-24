/**
 * ACP 用量归一化（A7）：不变量、三态、以及落账口对 partial / unavailable 的行为。
 *
 * 这些断言是账本口径的看门人。**不要为了「让某个 CLI 的数好看」放松它们**：
 * `usage_daily` 的四列互不重叠（`prompt 总量 = input + cacheRead + cacheWrite`），
 * 把缓存段 clamp 进 `input` 会把 CodeBuddy 一次真实上报
 * （`prompt_tokens=25891 / hit=25664 / miss=227`）里的 25664 抹成 227。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-usage-normalize-'));
process.env.PI_BOT_DATA = path.join(root, 'data');

const { BotDb } = await import('../src/db.js');
const { recordAcpTurnUsage } = await import('../src/runtime/usage-post.js');
const {
  MAX_PLAUSIBLE_TOKEN_COUNT,
  classifyAcpUsage,
  enforceAcpUsageInvariants,
  normalizeAcpTokenUsage,
  worseAcpUsageStatus,
} = await import('../src/runtime/acp/usage-normalize.js');
const { extractAcpUsageUpdateTokenUsage } = await import('../src/runtime/acp/protocol-options.js');

after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

/** 三态里的「缺失」。集中成一个常量，断言里不重复写长字面量。 */
const UNAVAILABLE = 'unavailable' as const;

/** 跑一段会 `log.warn` 的代码，把 stderr 收走（告警不该刷进 `npm test` 的输出）。 */
function captureStderr<T>(run: () => T): { result: T; stderr: string } {
  const chunks: string[] = [];
  const original = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: unknown) => {
    chunks.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    return { result: run(), stderr: chunks.join('') };
  } finally {
    process.stderr.write = original;
  }
}

/** 不变量：任何归一化结果都必须满足。测试里逐条断言它，比逐个字段比更抗「口径被悄悄改回来」。 */
function assertInvariants(usage: { inputTokens: number; outputTokens: number; cachedReadTokens: number; cachedWriteTokens: number; thoughtTokens?: number; totalTokens: number }): void {
  for (const [name, value] of Object.entries(usage)) {
    if (name === 'thoughtTokens') continue;
    assert.ok(Number.isInteger(value), `${name} 必须是整数，实际 ${String(value)}`);
    assert.ok(value >= 0, `${name} 必须非负，实际 ${String(value)}`);
  }
  if (usage.thoughtTokens !== undefined) {
    assert.ok(Number.isInteger(usage.thoughtTokens) && usage.thoughtTokens >= 0, 'thoughtTokens 必须是非负整数');
  }
  const sum =
    usage.inputTokens + usage.outputTokens + usage.cachedReadTokens + usage.cachedWriteTokens;
  assert.ok(usage.totalTokens >= sum, `totalTokens(${usage.totalTokens}) 必须 >= 分项之和(${sum})`);
}

/* ------------------------------------------------------------------ 不变量 */

test('1. 缓存段超过上报的 prompt 总量：clamp 到 prompt 总量，input 归 0，记 clamp 账', () => {
  const parsed = normalizeAcpTokenUsage({
    // prompt 总量 100，但读取 80 + 写入 40 = 120 > 100 —— 不可能的组合。
    prompt_tokens: 100,
    cache_read_input_tokens: 80,
    cache_creation_input_tokens: 40,
    completion_tokens: 10,
    total_tokens: 110,
  });
  assert.ok(parsed.usage);
  assertInvariants(parsed.usage);
  // 写侧先占（40 放得进 100），读侧只能占剩下的 60，被截掉 20。
  assert.equal(parsed.usage.cachedWriteTokens, 40);
  assert.equal(parsed.usage.cachedReadTokens, 60);
  assert.equal(parsed.usage.inputTokens, 0);
  assert.equal(parsed.usage.outputTokens, 10);
  assert.equal(parsed.usage.totalTokens, 110);
  assert.equal(parsed.status, 'partial', 'clamp 过就不是完整明细');
  assert.equal(parsed.issues.filter((issue) => issue.startsWith('clamp:cache_exceeds_prompt')).length, 1);
  assert.match(parsed.issues[0]!, /read=80 write=40 prompt=100/);
});

test('2. 缓存段与 input 是互不重叠的四列：CodeBuddy 真实上报不得把缓存读抹进 input', () => {
  // 这条是「cacheRead + cacheWrite <= inputTokens」**不该**被当成不变量的理由：
  // prompt_tokens 含缓存，input（未命中段）本来就该比缓存读小。
  const parsed = normalizeAcpTokenUsage({
    prompt_tokens: 25891,
    prompt_cache_hit_tokens: 25664,
    prompt_cache_miss_tokens: 227,
    completion_tokens: 68,
    total_tokens: 25959,
  });
  assert.ok(parsed.usage);
  assertInvariants(parsed.usage);
  assert.equal(parsed.usage.inputTokens, 227);
  assert.equal(parsed.usage.cachedReadTokens, 25664);
  assert.ok(
    parsed.usage.cachedReadTokens > parsed.usage.inputTokens,
    '缓存读大于 input 是正常的（两列不重叠），任何 clamp 都是把账记歪',
  );
  assert.equal(parsed.usage.totalTokens, 25959);
  assert.equal(parsed.status, 'complete');
  assert.deepEqual(parsed.issues, []);
});

test('3. total 小于分项之和：抬到保守下界，留 raised 账', () => {
  const parsed = normalizeAcpTokenUsage({
    inputTokens: 100,
    outputTokens: 20,
    cachedReadTokens: 30,
    cachedWriteTokens: 0,
    totalTokens: 110, // 分项之和 150
  });
  assert.ok(parsed.usage);
  assertInvariants(parsed.usage);
  assert.equal(parsed.usage.totalTokens, 150);
  assert.equal(parsed.status, 'complete', 'raised 只是补齐总量，不是原始值不可能');
  assert.equal(parsed.issues.length, 1);
  assert.match(parsed.issues[0]!, /^raised:total reported=110 lowerBound=150$/);
});

test('4. NaN / 负数 / 小数 / 非数字一律挡掉（落账口同样挡）', () => {
  const parsed = normalizeAcpTokenUsage({
    prompt_tokens: 100,
    completion_tokens: -5,
    total_tokens: Number.NaN,
    cache_read_input_tokens: Number.POSITIVE_INFINITY,
  });
  assert.ok(parsed.usage);
  assertInvariants(parsed.usage);
  assert.equal(parsed.usage.outputTokens, 0, '负数输出归 0');
  assert.equal(parsed.usage.cachedReadTokens, 0, 'Infinity 归 0');
  assert.equal(parsed.usage.totalTokens, 100, 'NaN 总量按分项之和合成');

  // 落账口（usage-post）对已经算好的对象再守一次：上游给什么都不可能把负数记进账本。
  const enforced = enforceAcpUsageInvariants({
    inputTokens: -10,
    outputTokens: Number.NaN,
    cachedReadTokens: 5.6,
    cachedWriteTokens: 2,
    thoughtTokens: -3,
    totalTokens: 1,
  });
  assertInvariants(enforced.usage);
  assert.equal(enforced.usage.inputTokens, 0);
  assert.equal(enforced.usage.outputTokens, 0);
  assert.equal(enforced.usage.cachedReadTokens, 6, '小数四舍五入而不是丢弃');
  assert.equal(enforced.usage.thoughtTokens, undefined, '负的 thought 直接丢掉');
  assert.equal(enforced.usage.totalTokens, 8, 'total 被抬到下界');
  assert.ok(enforced.issues.every((issue) => issue.startsWith('clamp:') || issue.startsWith('raised:')));
});

test('5. thoughtTokens 默认不折进 output；显式要求且放得进上报总量时才折一次', () => {
  const raw = {
    inputTokens: 100,
    outputTokens: 200,
    thoughtTokens: 50,
    totalTokens: 350,
  };
  const notFolded = normalizeAcpTokenUsage(raw);
  assert.equal(notFolded.usage?.outputTokens, 200);
  assert.equal(notFolded.usage?.thoughtTokens, 50);

  const folded = normalizeAcpTokenUsage(raw, { foldThoughtIntoOutput: true });
  assert.equal(folded.usage?.outputTokens, 250, '折进去后不再单列，避免重复计一次');
  assert.equal(folded.usage?.thoughtTokens, 50);

  // 放不进上报总量（100+200+50=350 > 340）时不折：宁可少算也不重复算。
  const tooBig = normalizeAcpTokenUsage(
    { inputTokens: 100, outputTokens: 200, thoughtTokens: 50, totalTokens: 340 },
    { foldThoughtIntoOutput: true },
  );
  assert.equal(tooBig.usage?.outputTokens, 200);
});

/* ------------------------------------------------------------------ 三态 */

test('6. 三态：完整明细 complete / 零碎字段 partial / 什么都没有 unavailable', () => {
  // complete：input 侧 + output 侧都有，没修过
  const complete = normalizeAcpTokenUsage({
    inputTokens: 100,
    outputTokens: 20,
    cachedReadTokens: 30,
    totalTokens: 150,
  });
  assert.equal(complete.status, 'complete');

  // partial（只有 total）：有 token 证据，但拿不到分项
  const totalOnly = normalizeAcpTokenUsage({ total_tokens: 999 });
  assert.ok(totalOnly.usage);
  assert.equal(totalOnly.status, 'partial');
  assert.equal(totalOnly.usage.totalTokens, 999);

  // partial（只有 output）
  assert.equal(normalizeAcpTokenUsage({ completion_tokens: 20 }).status, 'partial');

  // partial（只有缓存，没有 input / output）
  assert.equal(normalizeAcpTokenUsage({ prompt_cache_hit_tokens: 500 }).status, 'partial');

  // unavailable：一个字都没有
  assert.equal(normalizeAcpTokenUsage(undefined).status, UNAVAILABLE);
  assert.equal(normalizeAcpTokenUsage({}).status, UNAVAILABLE);
  assert.equal(normalizeAcpTokenUsage({ foo: 'bar' }).status, UNAVAILABLE);
  assert.equal(normalizeAcpTokenUsage(null).usage, undefined, 'unavailable 不返回一条全 0 的假记录');

  // 三态取更保守的那个
  assert.equal(worseAcpUsageStatus('complete', 'partial'), 'partial');
  assert.equal(worseAcpUsageStatus('partial', UNAVAILABLE), UNAVAILABLE);
  assert.equal(worseAcpUsageStatus('complete', 'complete'), 'complete');

  // classifyAcpUsage 对已算好的用量同样成立
  assert.equal(
    classifyAcpUsage({ inputTokens: 10, outputTokens: 5, cachedReadTokens: 0, cachedWriteTokens: 0, totalTokens: 15 }),
    'complete',
  );
  assert.equal(
    classifyAcpUsage({ inputTokens: 10, outputTokens: 5, cachedReadTokens: 0, cachedWriteTokens: 0, totalTokens: 15 }, [
      'clamp:outputTokens raw=-1 -> 0',
    ]),
    'partial',
  );
  assert.equal(classifyAcpUsage(undefined), UNAVAILABLE);
});

/* -------------------------------------------------- 提取层（real CLI 形状） */

test('7. extractAcpUsageUpdateTokenUsage 带出三态与修复账，不再只有裸数字', () => {
  const complete = extractAcpUsageUpdateTokenUsage({
    _meta: {
      'codebuddy.ai/messageId': 'msg-1',
      usage: {
        prompt_tokens: 25891,
        completion_tokens: 68,
        total_tokens: 25959,
        prompt_cache_hit_tokens: 25664,
        prompt_cache_miss_tokens: 227,
        completion_thinking_tokens: 39,
      },
    },
  });
  assert.ok(complete);
  assert.equal(complete.messageId, 'msg-1');
  assert.equal(complete.status, 'complete');
  assert.deepEqual(complete.issues, []);
  assertInvariants(complete.usage);

  const clamped = extractAcpUsageUpdateTokenUsage({
    _meta: { usage: { prompt_tokens: 10, cache_read_input_tokens: 50, completion_tokens: 1 } },
  });
  assert.ok(clamped);
  assert.equal(clamped.status, 'partial');
  assert.ok(clamped.issues.some((issue) => issue.startsWith('clamp:')));

  assert.equal(extractAcpUsageUpdateTokenUsage({ _meta: {} }), undefined);
  assert.equal(extractAcpUsageUpdateTokenUsage({ _meta: { usage: {} } }), undefined);
});

/* -------------------------------------------------- 超大值与静默丢弃 */

test('11. 超大值按上限夹住；被算术静默丢掉的非法字段也留 clamp 账', () => {
  // 单位错（字节当 token）或纯垃圾只可能是这种量级：夹到上限而不是归零，并且标成 partial。
  const huge = normalizeAcpTokenUsage({ prompt_tokens: 5_000_000_000_000, completion_tokens: 10 });
  assert.ok(huge.usage);
  assertInvariants(huge.usage);
  assert.equal(huge.usage.inputTokens, MAX_PLAUSIBLE_TOKEN_COUNT, '超大 prompt 总量必须被夹住');
  assert.equal(huge.status, 'partial', '夹过的账不可能是 complete');
  assert.ok(
    huge.issues.some((issue) => issue.startsWith('clamp:prompt_tokens')),
    `超大值必须留账：${huge.issues.join('; ')}`,
  );

  // 负数 prompt 总量：input 只能归 0（算术上被静默吃掉），但「源报了负数」这件事必须留账。
  const negativeTotal = normalizeAcpTokenUsage({ prompt_tokens: -100, completion_tokens: 20 });
  assert.ok(negativeTotal.usage);
  assert.equal(negativeTotal.usage.inputTokens, 0, '负数 prompt 总量不得变成 input');
  assert.equal(negativeTotal.usage.outputTokens, 20);
  assert.equal(negativeTotal.status, 'partial');
  assert.ok(
    negativeTotal.issues.some((issue) => issue.startsWith('clamp:prompt_tokens raw=-100')),
    `负数 prompt 总量必须留账：${negativeTotal.issues.join('; ')}`,
  );

  // 落账口同样夹：`extractAcpPromptTokenUsage` 那条路还没切 normalize，只能靠它兜。
  const enforced = enforceAcpUsageInvariants({
    inputTokens: 4_000_000_000_000,
    outputTokens: 10,
    cachedReadTokens: 0,
    cachedWriteTokens: 0,
    totalTokens: 4_000_000_000_000,
  });
  assertInvariants(enforced.usage);
  assert.equal(enforced.usage.inputTokens, MAX_PLAUSIBLE_TOKEN_COUNT);
  assert.ok(enforced.issues.some((issue) => issue.startsWith('clamp:inputTokens')));

  // 只有非法字段也算「报过」：不能判成 unavailable，否则同一个事实在两个入口上两套结论。
  const onlyInvalid = normalizeAcpTokenUsage({ prompt_tokens: -5 });
  assert.equal(onlyInvalid.status, 'partial', '报过非法值 ≠ 没报');
  assert.ok(onlyInvalid.usage, 'unavailable 才不返回 usage');
  assert.equal(onlyInvalid.usage?.totalTokens, 0);
  assert.ok(
    onlyInvalid.issues.some((issue) => issue.startsWith('clamp:prompt_tokens raw=-5')),
    `只有非法字段时也要留账：${onlyInvalid.issues.join('; ')}`,
  );
  assert.equal(normalizeAcpTokenUsage({ note: 'nope' }).status, UNAVAILABLE, '压根没有 token 字段才算没报');
});

/* ------------------------------------------------------ 落账口（usage-post） */

interface DailyRow {
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
  calls: number;
}

function readDailyRow(db: InstanceType<typeof BotDb>, botId: string, model: string): DailyRow | undefined {
  const row = db.db
    .prepare('SELECT input, output, cache_read, cache_write, calls FROM usage_daily WHERE bot_id = ? AND model = ?')
    .get(botId, model) as DailyRow | undefined;
  return row ? { ...row } : undefined;
}

test('8. partial：不可能的数被修成自洽值再入账，并 warn 一次', () => {
  const db = new BotDb(path.join(root, 'partial.db'));
  try {
    const { stderr } = captureStderr(() => {
      recordAcpTurnUsage(
        { db, now: () => Date.UTC(2026, 11, 10, 1, 0, 0) },
        {
          botId: 'bot-partial',
          conversationId: 'conv-partial',
          agentId: 'codebuddy',
          sessionId: 'sess-partial',
          model: 'hy4std',
          tokenUsageSource: 'prompt_response_turn',
          tokenUsage: {
            inputTokens: -20,
            outputTokens: 10,
            cachedReadTokens: 30,
            cachedWriteTokens: 0,
            totalTokens: 5,
          },
        },
      );
    });
    const row = readDailyRow(db, 'bot-partial', 'acp:codebuddy/hy4std');
    assert.ok(row);
    assert.equal(row.input, 0, '负数 input 不得进账');
    assert.equal(row.output, 10);
    assert.equal(row.cache_read, 30);
    assert.match(stderr, /ACP usage partial: agent=codebuddy conversation=conv-partial session=sess-partial/);
  } finally {
    db.close();
  }
});

test('9. unavailable：不静默，warn 一次（含 agent/conversation/session），同一会话不重复刷', () => {
  const db = new BotDb(path.join(root, 'unavailable.db'));
  try {
    const { stderr } = captureStderr(() => {
      for (let i = 0; i < 3; i += 1) {
        recordAcpTurnUsage(
          { db, now: () => Date.UTC(2026, 11, 10, 1, 0, 0) },
          {
            botId: 'bot-unavailable',
            conversationId: 'conv-unavailable',
            agentId: 'mystery-agent',
            sessionId: 'sess-unknown',
            model: 'unknown-model',
            tokenUsageSource: 'prompt_response',
            tokenUsageStatus: UNAVAILABLE,
          },
        );
      }
    });

    const warnings = stderr.split('\n').filter((line) => line.includes('ACP usage unavailable'));
    assert.equal(warnings.length, 1, `同一 (agent, conversation) 只该 warn 一次，实际 ${warnings.length} 次`);
    assert.match(warnings[0]!, /agent=mystery-agent/);
    assert.match(warnings[0]!, /conversation=conv-unavailable/);
    assert.match(warnings[0]!, /session=sess-unknown/);
    assert.match(warnings[0]!, /source=prompt_response/);

    // 没有 token 明细仍然记 calls：这一轮确实发生了一次模型调用。
    assert.deepEqual(readDailyRow(db, 'bot-unavailable', 'acp:mystery-agent/unknown-model'), {
      input: 0,
      output: 0,
      cache_read: 0,
      cache_write: 0,
      calls: 3,
    });

    // 换一个会话必须重新告警一次（去重键带 conversationId）
    const second = captureStderr(() => {
      recordAcpTurnUsage(
        { db, now: () => Date.UTC(2026, 11, 10, 1, 0, 0) },
        {
          botId: 'bot-unavailable',
          conversationId: 'conv-unavailable-2',
          agentId: 'mystery-agent',
          sessionId: 'sess-unknown',
          model: 'unknown-model',
          tokenUsageStatus: UNAVAILABLE,
        },
      );
    });
    assert.match(second.stderr, /ACP usage unavailable: agent=mystery-agent conversation=conv-unavailable-2/);
  } finally {
    db.close();
  }
});

test('10. complete：正常明细不告警，四列原样入账', () => {
  const db = new BotDb(path.join(root, 'complete.db'));
  try {
    const { stderr } = captureStderr(() => {
      recordAcpTurnUsage(
        { db, now: () => Date.UTC(2026, 11, 10, 1, 0, 0) },
        {
          botId: 'bot-complete',
          conversationId: 'conv-complete',
          agentId: 'codebuddy',
          sessionId: 'sess-complete',
          model: 'hy4std',
          tokenUsageSource: 'usage_update',
          tokenUsage: { inputTokens: 227, outputTokens: 68, cachedReadTokens: 25664, cachedWriteTokens: 0, totalTokens: 25959 },
        },
      );
    });
    assert.doesNotMatch(stderr, /ACP usage (partial|unavailable)/);
    assert.deepEqual(readDailyRow(db, 'bot-complete', 'acp:codebuddy/hy4std'), {
      input: 227,
      output: 68,
      cache_read: 25664,
      cache_write: 0,
      calls: 1,
    });
  } finally {
    db.close();
  }
});

test('12. P2-1：miss + cachedWrite + cachedRead 同时上报不双计', () => {
  const overlap = normalizeAcpTokenUsage({
    prompt_tokens: 100,
    prompt_cache_hit_tokens: 60,
    prompt_cache_miss_tokens: 40,
    prompt_cache_write_tokens: 40,
    completion_tokens: 10,
    total_tokens: 150,
  });
  assert.ok(overlap.usage);
  assertInvariants(overlap.usage);
  assert.equal(overlap.usage.inputTokens, 0, 'miss 与 write 重叠时不得双计');
  assert.equal(overlap.usage.cachedReadTokens, 60);
  assert.equal(overlap.usage.cachedWriteTokens, 40);
  assert.ok(
    overlap.usage.inputTokens + overlap.usage.cachedReadTokens + overlap.usage.cachedWriteTokens <= 100,
    'prompt 分项之和不得超过上报 prompt_tokens',
  );

  const disjoint = normalizeAcpTokenUsage({
    prompt_tokens: 100,
    prompt_cache_hit_tokens: 50,
    prompt_cache_write_tokens: 20,
    prompt_cache_miss_tokens: 30,
    completion_tokens: 10,
    total_tokens: 110,
  });
  assert.ok(disjoint.usage);
  assertInvariants(disjoint.usage);
  assert.equal(disjoint.usage.inputTokens, 30);
  assert.equal(disjoint.status, 'complete');
});

test('13. P2-8：嵌套 prompt_tokens_details / completion_tokens_details 非法值留 clamp 账并判 partial', () => {
  const negCached = normalizeAcpTokenUsage({
    prompt_tokens: 100,
    prompt_tokens_details: { cached_tokens: -50 },
    completion_tokens: 10,
  });
  assert.equal(negCached.status, 'partial');
  assert.ok(
    negCached.issues.some((i) => i.startsWith('clamp:prompt_tokens_details.cached_tokens raw=-50')),
    `应记录嵌套 cached_tokens 负值：${negCached.issues.join('; ')}`,
  );

  const hugeCached = normalizeAcpTokenUsage({
    prompt_tokens: 100,
    prompt_tokens_details: { cached_tokens: 5_000_000_000_000 },
    completion_tokens: 10,
  });
  assert.equal(hugeCached.status, 'partial');
  assert.ok(hugeCached.issues.some((i) => i.startsWith('clamp:prompt_tokens_details.cached_tokens')));

  const negReasoning = normalizeAcpTokenUsage({
    prompt_tokens: 100,
    completion_tokens: 10,
    completion_tokens_details: { reasoning_tokens: -3 },
  });
  assert.equal(negReasoning.status, 'partial');
  assert.ok(negReasoning.issues.some((i) => i.startsWith('clamp:completion_tokens_details.reasoning_tokens raw=-3')));

  const onlyNestedInvalid = normalizeAcpTokenUsage({
    prompt_tokens_details: { cached_tokens: -1 },
  });
  assert.equal(onlyNestedInvalid.status, 'partial', '只有嵌套非法字段也不算 unavailable');
  assert.ok(onlyNestedInvalid.usage);
});

test('14. P2-9：未折叠 thoughtTokens 纳入 lowerBound 并标 partial/unfolded，不误伤已含/已折口径', () => {
  const unfolded = normalizeAcpTokenUsage({
    inputTokens: 100,
    outputTokens: 200,
    thoughtTokens: 50,
    totalTokens: 350,
  });
  assert.equal(unfolded.usage?.outputTokens, 200);
  assert.equal(unfolded.usage?.thoughtTokens, 50);
  assert.equal(unfolded.status, 'partial');
  assert.ok(unfolded.issues.includes('unfolded:thoughtTokens=50'), unfolded.issues.join('; '));

  const zeroOutput = normalizeAcpTokenUsage({
    inputTokens: 100,
    outputTokens: 0,
    thoughtTokens: 50,
  });
  assert.equal(zeroOutput.usage?.totalTokens, 150, 'lowerBound 须计入未折叠 thoughtTokens');
  assert.equal(zeroOutput.status, 'partial');
  assert.ok(zeroOutput.issues.includes('unfolded:thoughtTokens=50'));

  const folded = normalizeAcpTokenUsage(
    { inputTokens: 100, outputTokens: 200, thoughtTokens: 50, totalTokens: 350 },
    { foldThoughtIntoOutput: true },
  );
  assert.equal(folded.usage?.outputTokens, 250);
  assert.equal(folded.status, 'complete');
  assert.deepEqual(folded.issues, []);

  // 落账口：未折叠 reasoning 不得静默标 complete。
  const db = new BotDb(path.join(root, 'unfolded-thought.db'));
  try {
    const { stderr } = captureStderr(() => {
      recordAcpTurnUsage(
        { db, now: () => Date.UTC(2026, 11, 10, 1, 0, 0) },
        {
          botId: 'bot-unfolded',
          conversationId: 'conv-unfolded',
          agentId: 'gemini-test',
          sessionId: 'sess-unfolded',
          tokenUsageSource: 'usage_update',
          tokenUsage: { inputTokens: 100, outputTokens: 200, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 50, totalTokens: 350 },
        },
      );
    });
    assert.match(stderr, /ACP usage partial:.*unfolded:thoughtTokens=50/);
  } finally {
    db.close();
  }
});

test('15. P1-5：usage_update 的 clamp/partial 留痕透传到 recordAcpTurnUsage，绝不被洗成 complete', () => {
  const extracted = extractAcpUsageUpdateTokenUsage({
    _meta: { usage: { prompt_tokens: 100, prompt_cache_hit_tokens: 500, completion_tokens: 4 } },
  });
  assert.ok(extracted);
  assert.equal(extracted.status, 'partial');
  assert.ok(extracted.issues.some((i) => i.startsWith('clamp:cache_exceeds_prompt')));

  const db = new BotDb(path.join(root, 'upstream-issues.db'));
  try {
    const { stderr } = captureStderr(() => {
      recordAcpTurnUsage(
        { db, now: () => Date.UTC(2026, 11, 10, 1, 0, 0) },
        {
          botId: 'bot-p1-5',
          conversationId: 'conv-p1-5',
          agentId: 'codebuddy',
          sessionId: 'sess-p1-5',
          model: 'hy4std',
          tokenUsageSource: 'usage_update',
          tokenUsage: extracted.usage,
          // 即使调用方误传 complete，只要携带 clamp: issues 也必须收紧回 partial 并打印明细。
          tokenUsageStatus: 'complete',
          tokenUsageIssues: extracted.issues,
        },
      );
    });
    assert.match(stderr, /ACP usage partial: agent=codebuddy conversation=conv-p1-5/);
    assert.match(stderr, /clamp:cache_exceeds_prompt/);
  } finally {
    db.close();
  }
});

/* ------------------------------------------------------ Slice B1 回归 */

const { aggregateAcpTurnTokenUsage, extractAcpPromptTokenUsage, normalizeAcpPromptTokenUsage } = await import(
  '../src/runtime/acp/prompt-token-usage.js'
);
const { runUsageCliCommand } = await import('../src/runtime/acp/usage-cli.js');

test('16. Slice B1: PromptResponse 收敛单一口径（保留三态/issues，非法值不再静默归 0）', () => {
  const invalid = normalizeAcpPromptTokenUsage({ usage: { inputTokens: -5, outputTokens: 10 } });
  assert.equal(invalid.status, 'partial');
  assert.ok(invalid.usage);
  assert.equal(invalid.usage.inputTokens, 0);
  assert.equal(invalid.usage.outputTokens, 10);
  assert.ok(invalid.issues.some((i) => i.startsWith('clamp:inputTokens raw=-5')));

  const cacheOverflow = normalizeAcpPromptTokenUsage({
    usage: { prompt_tokens: 100, cache_read_input_tokens: 120, completion_tokens: 10 },
  });
  assert.equal(cacheOverflow.status, 'partial');
  assert.equal(cacheOverflow.usage?.cachedReadTokens, 100);
  assert.equal(cacheOverflow.usage?.inputTokens, 0);
  assert.ok(cacheOverflow.issues.some((i) => i.startsWith('clamp:cache_exceeds_prompt')));

  const metaQuota = extractAcpPromptTokenUsage({
    _meta: { quota: { token_count: { inputTokens: 10, outputTokens: 20, thoughtTokens: 5, totalTokens: 35 } } },
  });
  assert.deepEqual(metaQuota, {
    inputTokens: 10,
    outputTokens: 25,
    cachedReadTokens: 0,
    cachedWriteTokens: 0,
    thoughtTokens: 5,
    totalTokens: 35,
  });

  assert.equal(normalizeAcpPromptTokenUsage({ usage: {} }).status, UNAVAILABLE);
  assert.equal(normalizeAcpPromptTokenUsage({ usage: { note: 'nope' } }).status, UNAVAILABLE);
  assert.equal(extractAcpPromptTokenUsage({ usage: [] }), undefined);
});

test('17. Slice B1: 已折叠 thoughtTokens 即使 total 有余量也不再误报 unfolded:', () => {
  const folded = normalizeAcpTokenUsage(
    { inputTokens: 100, outputTokens: 200, thoughtTokens: 50, totalTokens: 400 },
    { foldThoughtIntoOutput: true },
  );
  assert.ok(folded.usage);
  assert.equal(folded.usage.outputTokens, 250);
  assert.equal(folded.usage.thoughtTokens, 50);
  assert.equal(folded.status, 'complete');
  assert.deepEqual(folded.issues, []);

  const once = enforceAcpUsageInvariants(folded.usage);
  assert.deepEqual(once.issues, [], '已折叠对象过 enforceAcpUsageInvariants 不应误报 unfolded:');
  const twice = enforceAcpUsageInvariants(once.usage);
  assert.deepEqual(twice.issues, [], '重复过 enforceAcpUsageInvariants 应保持幂等');

  const db = new BotDb(path.join(root, 'folded-headroom.db'));
  try {
    const { stderr } = captureStderr(() => {
      recordAcpTurnUsage(
        { db, now: () => Date.UTC(2026, 11, 10, 1, 0, 0) },
        {
          botId: 'bot-folded-ok',
          conversationId: 'conv-folded-ok',
          agentId: 'gemini-folded',
          sessionId: 'sess-folded-ok',
          tokenUsageSource: 'prompt_response',
          tokenUsage: folded.usage,
          tokenUsageStatus: folded.status,
          tokenUsageIssues: folded.issues,
        },
      );
    });
    assert.doesNotMatch(stderr, /ACP usage partial/);
  } finally {
    db.close();
  }
});

test('18. Slice B1: 字符串数字统一判 partial+clamp、reportedNonNeg 夹上限、别名回退与 Object.create(null)', () => {
  const strOnly = normalizeAcpTokenUsage({ inputTokens: '100', outputTokens: '20' });
  assert.equal(strOnly.status, 'partial');
  assert.ok(strOnly.usage);
  assert.ok(strOnly.issues.some((i) => i.startsWith('clamp:inputTokens raw=100')));
  assert.ok(strOnly.issues.some((i) => i.startsWith('clamp:outputTokens raw=20')));

  const strNested = normalizeAcpTokenUsage({ prompt_tokens_details: { cached_tokens: '5' } });
  assert.equal(strNested.status, 'partial');
  assert.ok(strNested.issues.some((i) => i.startsWith('clamp:prompt_tokens_details.cached_tokens raw=5')));

  const hugeMiss = normalizeAcpTokenUsage({
    prompt_tokens: 5_000_000_000_000,
    prompt_cache_miss_tokens: 5_000_000_000_000,
    completion_tokens: 5,
  });
  assert.equal(hugeMiss.usage?.inputTokens, MAX_PLAUSIBLE_TOKEN_COUNT);
  assert.equal(hugeMiss.status, 'partial');

  // 别名回退：0/非法时回退到正数别名；显式 0 且无正数别名时仍为 0
  const fallbackOut = normalizeAcpTokenUsage({ inputTokens: 10, completion_tokens: 0, outputTokens: 50, total_tokens: 0, totalTokens: 60 });
  assert.equal(fallbackOut.usage?.outputTokens, 50);
  assert.equal(fallbackOut.usage?.totalTokens, 60);
  assert.equal(fallbackOut.status, 'complete');

  const explicitZero = normalizeAcpTokenUsage({ inputTokens: 10, completion_tokens: 0, total_tokens: 10 });
  assert.equal(explicitZero.usage?.outputTokens, 0);
  assert.equal(explicitZero.usage?.totalTokens, 10);

  // Object.create(null) 不抛 TypeError
  const nullProto = Object.create(null) as Record<string, unknown>;
  const withNullProto = normalizeAcpTokenUsage({ inputTokens: nullProto, outputTokens: 10 });
  assert.equal(withNullProto.status, 'partial');
  assert.ok(withNullProto.issues.some((i) => i.includes('[unstringifiable]')));
  const enforcedNullProto = enforceAcpUsageInvariants({
    inputTokens: nullProto as unknown as number,
    outputTokens: 10,
    cachedReadTokens: 0,
    cachedWriteTokens: 0,
    totalTokens: 10,
  });
  assert.ok(enforcedNullProto.issues.some((i) => i.includes('[unstringifiable]')));

  // 多条 usage_update 聚合超上限须被 enforceAcpUsageInvariants 夹住
  const summed = aggregateAcpTurnTokenUsage([
    { inputTokens: 700_000_000, outputTokens: 10, cachedReadTokens: 0, cachedWriteTokens: 0, totalTokens: 700_000_010 },
    { inputTokens: 700_000_000, outputTokens: 10, cachedReadTokens: 0, cachedWriteTokens: 0, totalTokens: 700_000_010 },
  ]);
  assert.ok(summed);
  const clampedSum = enforceAcpUsageInvariants(summed);
  assert.equal(clampedSum.usage.inputTokens, MAX_PLAUSIBLE_TOKEN_COUNT);
  assert.equal(classifyAcpUsage(clampedSum.usage, clampedSum.issues), 'partial');
});

test('19. Slice B1: usage-post 日志控制字符清洗与满额 FIFO 淘汰一半（不集体刷屏）', () => {
  const db = new BotDb(path.join(root, 'fifo-warn.db'));
  try {
    const { stderr } = captureStderr(() => {
      recordAcpTurnUsage(
        { db, now: () => Date.UTC(2026, 11, 10, 1, 0, 0) },
        {
          botId: 'bot-ctl',
          conversationId: 'conv\r\nforged',
          agentId: 'agent\nctl',
          sessionId: 'sess\rctl',
          tokenUsageStatus: UNAVAILABLE,
        },
      );
    });
    const line = stderr.split('\n').find((l) => l.includes('ACP usage unavailable')) ?? '';
    assert.ok(line.includes('agent=agent ctl'), line);
    assert.ok(line.includes('conversation=conv forged'), line);
    assert.ok(line.includes('session=sess ctl'), line);
    assert.equal(stderr.includes('\nforged'), false, stderr);

    // 填满 1000 条去重键后触发 FIFO 淘汰最旧一半，最近一条仍去重不刷屏
    captureStderr(() => {
      for (let i = 0; i < 1005; i += 1) {
        recordAcpTurnUsage(
          { db, now: () => Date.UTC(2026, 11, 10, 1, 0, 0) },
          {
            botId: 'bot-fifo',
            conversationId: `conv-fifo-${i}`,
            agentId: 'agent-fifo',
            tokenUsageStatus: UNAVAILABLE,
          },
        );
      }
    });
    const recentAgain = captureStderr(() => {
      recordAcpTurnUsage(
        { db, now: () => Date.UTC(2026, 11, 10, 1, 0, 0) },
        {
          botId: 'bot-fifo',
          conversationId: 'conv-fifo-1004',
          agentId: 'agent-fifo',
          tokenUsageStatus: UNAVAILABLE,
        },
      );
    });
    assert.equal(recentAgain.stderr.includes('conv-fifo-1004'), false, '最近条目不应在 FIFO 淘汰后集体重新刷屏');
  } finally {
    db.close();
  }
});

test('20. Slice B1: usage-cli stderr 保尾脱敏 (>4KB) 与 stdout 跨 chunk UTF-8 不产 U+FFFD', async () => {
  const errScript = path.join(root, 'usage-err.mjs');
  fs.writeFileSync(
    errScript,
    `process.stderr.write('VERY_START_HEAD_ONLY ' + 'NOISE_ '.repeat(800) + 'TAIL_MARKER Bearer ' + 'x'.repeat(24) + '\\n'); process.exit(1);\n`,
    'utf8',
  );
  await assert.rejects(
    () =>
      runUsageCliCommand(
        'test-err',
        { name: 'Test Err', command: process.execPath, args: [errScript], cwd: root },
        5000,
        () => 1_700_000_000_000,
      ),
    (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      assert.ok(msg.includes('TAIL_MARKER'), `应保留 >4KB 后的 stderr 尾部: ${msg}`);
      assert.equal(msg.includes('VERY_START_HEAD_ONLY'), false, `不应保留被截掉的头部: ${msg}`);
      assert.ok(msg.length <= 4096, `stderr 尾部不应超 4096: ${msg.length}`);
      assert.equal(msg.includes('x'.repeat(16)), false, `stderr 尾部密钥未脱敏: ${msg}`);
      assert.ok(msg.includes('[已脱敏]'), msg);
      return true;
    },
  );

  const utf8Script = path.join(root, 'usage-utf8.mjs');
  fs.writeFileSync(
    utf8Script,
    `
const payload = JSON.stringify({
  status: 'SUCCESS',
  command: {
    data: {
      groups: [{ name: '中文配额分组', buckets: [{ id: 'b1', name: '剩余额度说明', remaining_fraction: 0.75 }] }],
    },
  },
});
const buf = Buffer.from(payload, 'utf8');
let i = 0;
function next() {
  if (i >= buf.length) return;
  process.stdout.write(buf.subarray(i, i + 1));
  i += 1;
  setImmediate(next);
}
next();
`,
    'utf8',
  );
  const view = await runUsageCliCommand(
    'test-utf8',
    { name: 'Test UTF-8', command: process.execPath, args: [utf8Script], cwd: root },
    5000,
    () => 1_700_000_000_000,
  );
  assert.equal(view.groups[0]?.name, '中文配额分组');
  assert.equal(view.groups[0]?.buckets[0]?.name, '剩余额度说明');
  assert.equal(JSON.stringify(view).includes('\uFFFD'), false);
});

test('21. #1004：Anthropic 蛇形 input_tokens / output_tokens 入账（usage_update 与 _meta.quota 两条路径）', () => {
  // 复现 #1004：usage_update 只报蛇形字段时，input / output 之前都被丢成 0，只剩缓存数。
  const snake = { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 40, cache_creation_input_tokens: 10 };
  const normalized = normalizeAcpTokenUsage(snake);
  assert.equal(normalized.status, 'complete');
  assert.deepEqual(normalized.issues, []);
  assert.ok(normalized.usage);
  assert.deepEqual(normalized.usage, {
    inputTokens: 100,
    outputTokens: 20,
    cachedReadTokens: 40,
    cachedWriteTokens: 10,
    totalTokens: 170,
  });
  assertInvariants(normalized.usage);

  // usage_update 路径
  const extracted = extractAcpUsageUpdateTokenUsage({ _meta: { usage: snake } });
  assert.ok(extracted);
  assert.equal(extracted.status, 'complete');
  assert.deepEqual(extracted.usage, normalized.usage);

  // _meta.quota.token_count 路径（走同一个归一化出口）
  const quota = normalizeAcpPromptTokenUsage({ _meta: { quota: { token_count: snake } } });
  assert.equal(quota.status, 'complete');
  assert.deepEqual(quota.usage, normalized.usage);

  // 没有缓存字段时也要认得出 input_tokens / output_tokens（之前整轮 unavailable）
  const noCache = normalizeAcpTokenUsage({ input_tokens: 100, output_tokens: 20 });
  assert.equal(noCache.status, 'complete');
  assert.equal(noCache.usage?.inputTokens, 100);
  assert.equal(noCache.usage?.outputTokens, 20);

  // 驼峰与蛇形同时出现：同义字段只取先出现的那个，绝不重复相加
  const both = normalizeAcpTokenUsage({ inputTokens: 100, outputTokens: 20, input_tokens: 100, output_tokens: 20 });
  assert.equal(both.usage?.inputTokens, 100);
  assert.equal(both.usage?.outputTokens, 20);
  assert.equal(both.usage?.totalTokens, 120);
  const camelFirst = normalizeAcpTokenUsage({ inputTokens: 7, input_tokens: 100, outputTokens: 3, output_tokens: 9 });
  assert.equal(camelFirst.usage?.inputTokens, 7);
  assert.equal(camelFirst.usage?.outputTokens, 3);

  // 落账：issue 实测表的口径 —— input 100 / output 20 / cache_read 40 / cache_write 10，calls 1
  const db = new BotDb(path.join(root, 'snake-case-usage.db'));
  try {
    const { stderr } = captureStderr(() => {
      recordAcpTurnUsage(
        { db, now: () => Date.UTC(2026, 11, 10, 1, 0, 0) },
        {
          botId: 'bot-snake',
          conversationId: 'conv-snake',
          agentId: 'codebuddy',
          sessionId: 'sess-snake',
          model: 'snake-model',
          tokenUsageSource: 'usage_update',
          tokenUsage: extracted.usage,
          tokenUsageStatus: extracted.status,
          tokenUsageIssues: extracted.issues,
        },
      );
    });
    assert.doesNotMatch(stderr, /ACP usage (partial|unavailable)/);
    assert.deepEqual(readDailyRow(db, 'bot-snake', 'acp:codebuddy/snake-model'), {
      input: 100,
      output: 20,
      cache_read: 40,
      cache_write: 10,
      calls: 1,
    });
  } finally {
    db.close();
  }
});
