import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-unconsumed-'));
const dataDir = path.join(testDir, 'data');
const workspaceDir = path.join(testDir, 'workspace');
fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
fs.mkdirSync(workspaceDir, { recursive: true });

process.env.PI_BOT_DATA = dataDir;
process.env.PI_BOT_NO_SERVE = '1';

const { AcpClientManager } = await import('../src/runtime/acp-manager.js');
const {
  classifySessionUpdateVariant,
  noteIgnoredChunkContent,
  noteUnconsumedSessionUpdate,
  summarizeUnconsumedUpdate,
} = await import('../src/runtime/acp/unconsumed-update.js');

async function captureLogs<T>(fn: () => Promise<T> | T): Promise<{ result: T; lines: string[] }> {
  const lines: string[] = [];
  const originalOut = process.stdout.write.bind(process.stdout);
  const originalErr = process.stderr.write.bind(process.stderr);
  const makePush = (pass: (chunk: unknown) => boolean) => (chunk: unknown): boolean => {
    const text = String(chunk);
    if (/^(\[\d{4}-\d{2}-\d{2}T|\{"time")/.test(text)) {
      lines.push(text.replace(/\n$/, ''));
      return true;
    }
    return pass(chunk);
  };
  (process.stdout as unknown as { write: (c: unknown) => boolean }).write = makePush(originalOut);
  (process.stderr as unknown as { write: (c: unknown) => boolean }).write = makePush(originalErr);
  try {
    return { result: await fn(), lines };
  } finally {
    process.stdout.write = originalOut;
    process.stderr.write = originalErr;
  }
}

const sdkUrl = import.meta.resolve('@agentclientprotocol/sdk/unstable');
const mockScript = path.join(testDir, 'mock-unconsumed-acp.mjs');

fs.writeFileSync(
  mockScript,
  `
import { Readable, Writable } from 'node:stream';
import { AGENT_METHODS, CLIENT_METHODS, PROTOCOL_VERSION, agent, ndJsonStream } from ${JSON.stringify(sdkUrl)};

const app = agent({ name: 'mock-unconsumed-acp' })
  .onRequest(AGENT_METHODS.initialize, async () => ({
    protocolVersion: PROTOCOL_VERSION,
    agentCapabilities: {},
  }))
  .onRequest(AGENT_METHODS.session_new, async () => ({ sessionId: 'sess-unconsumed', configOptions: [] }))
  .onNotification(AGENT_METHODS.session_cancel, async () => {})
  .onRequest(AGENT_METHODS.session_prompt, async (ctx) => {
    const sessionId = ctx.params.sessionId;
    const text = ctx.params.prompt
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('\\n');
    const send = (update) => ctx.client.notify(CLIENT_METHODS.session_update, { sessionId, update });

    if (text.includes('EMIT_UNKNOWN')) {
      // 真正的协议漂移：sessionUpdate 不在 SDK 的 v1 联合里。
      await send({ sessionUpdate: 'brand_new_variant', payload: { step: 1 } });
      await send({ sessionUpdate: 'brand_new_variant', payload: { step: 2 } });
      await send({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'after-unknown;' } });
      return { stopReason: 'end_turn' };
    }

    if (text.includes('EMIT_NON_TEXT_CHUNK')) {
      await send({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'image', data: 'AAAA', mimeType: 'image/png' },
      });
      await send({
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'resource_link', uri: 'file:///a', name: 'a' },
      });
      await send({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'after-nontext' } });
      return { stopReason: 'end_turn' };
    }

    // v1 已知但本产品还没渲染的类型：每种发两次，验证「每种变体只留痕一次」。
    await send({
      sessionUpdate: 'plan',
      entries: [{ content: 'step 1', priority: 'medium', status: 'pending' }],
    });
    await send({ sessionUpdate: 'current_mode_update', currentModeId: 'code' });
    await send({
      sessionUpdate: 'plan',
      entries: [{ content: 'step 2', priority: 'medium', status: 'in_progress' }],
    });
    await send({ sessionUpdate: 'current_mode_update', currentModeId: 'ask' });
    await send({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done-ok' } });
    return { stopReason: 'end_turn' };
  });

app.connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
`,
  'utf8',
);

const cfgPath = path.join(testDir, 'acp-unconsumed.json');
const manager = new AcpClientManager({ probeTimeoutMs: 5000, sessionCreateTimeoutMs: 5000 });
manager.upsertAgent(
  'unconsumed-agent',
  {
    name: 'Unconsumed Agent',
    command: process.execPath,
    args: [mockScript],
    cwd: workspaceDir,
    permissionMode: 'auto_allow',
  },
  cfgPath,
);

after(async () => {
  await manager.closeAll();
  fs.rmSync(testDir, { recursive: true, force: true });
});

interface NoticeEvent {
  variant: string;
  kind: 'known' | 'unknown';
  summary: string;
}

test('classifySessionUpdateVariant：v1 已知类型 vs 完全未知类型', () => {
  assert.equal(classifySessionUpdateVariant('plan'), 'known');
  assert.equal(classifySessionUpdateVariant('plan_update'), 'known');
  assert.equal(classifySessionUpdateVariant('current_mode_update'), 'known');
  assert.equal(classifySessionUpdateVariant('available_commands_update'), 'known');
  assert.equal(classifySessionUpdateVariant('brand_new_variant'), 'unknown');
  assert.equal(classifySessionUpdateVariant(''), 'unknown');
});

test('summarizeUnconsumedUpdate：截断超长负载并折叠 base64', () => {
  const short = summarizeUnconsumedUpdate({ sessionUpdate: 'plan', entries: [] });
  assert.ok(short.includes('"plan"'));
  assert.ok(short.length < 400);

  // 非 base64 形态的超长文本：走兜底截断
  const huge = summarizeUnconsumedUpdate({
    sessionUpdate: 'brand_new_variant',
    note: '长'.repeat(2000),
  });
  assert.ok(huge.length <= 420, `summary 应被截断，实际 ${huge.length}`);
  assert.ok(huge.includes('共'));

  // 长 base64 / image 块：先折叠成占位符，不会把原文写进日志
  const base64 = summarizeUnconsumedUpdate({
    sessionUpdate: 'brand_new_variant',
    content: { type: 'image', data: 'A'.repeat(5000), mimeType: 'image/png' },
  });
  assert.ok(base64.length <= 420, `base64 应被折叠，实际 ${base64.length}`);
  assert.ok(!base64.includes('A'.repeat(200)));
  assert.ok(base64.includes('图片'));
});

test('summarizeUnconsumedUpdate：密钥先脱敏再截断（含跨 400 边界），大对象有界预览不阻塞', () => {
  const bearerTok = 'btok_' + 'b'.repeat(24);
  const skTok = 'sk-' + 'k'.repeat(20);
  const apiKey = 'okey_' + 'q'.repeat(18);
  const urlTok = 'utok_' + 'u'.repeat(16);
  const secretUpdate = {
    sessionUpdate: 'plan',
    entries: [
      { content: `Authorization: Bearer ${bearerTok} ${skTok}` },
      { env: { OPENAI_API_KEY: apiKey }, link: `https://example.com/a?access_token=${urlTok}` },
    ],
  };
  const summary = summarizeUnconsumedUpdate(secretUpdate);
  for (const leaked of [bearerTok, skTok, apiKey, urlTok]) {
    assert.equal(summary.includes(leaked), false, `摘要漏了密钥: ${summary}`);
  }
  assert.ok(summary.includes('[已脱敏]'), `应出现脱敏占位符: ${summary}`);

  // 跨 400 字符截断边界：先脱敏后截断，不留明文片段
  const boundaryBearer = 'bboundary_' + 'z'.repeat(24);
  const boundary = summarizeUnconsumedUpdate({
    sessionUpdate: 'plan',
    pad: 'p'.repeat(360),
    msg: `Bearer ${boundaryBearer}`,
  });
  assert.equal(boundary.includes(boundaryBearer.slice(0, 8)), false, `边界漏了 Bearer 片段: ${boundary}`);

  // notice 与日志同步脱敏，且 variant 换行归一
  const tally = new Map<string, { kind: 'known' | 'unknown'; count: number }>();
  const emitted: NoticeEvent[] = [];
  noteUnconsumedSessionUpdate(
    tally,
    'agent-sec',
    { sessionUpdate: 'plan\nforged', note: `Bearer ${bearerTok}` },
    (n) => emitted.push(n),
  );
  assert.equal(emitted[0]?.summary.includes(bearerTok), false);
  assert.equal(emitted[0]?.variant.includes('\n'), false);

  // 超大数组 / 大对象 / 循环引用：快速有界预览，不抛错
  const bigArr = Array.from({ length: 5000 }, (_, i) => ({ i, text: 'x'.repeat(200) }));
  const bigObj: Record<string, unknown> = { sessionUpdate: 'plan', arr: bigArr };
  bigObj.self = bigObj;
  const started = Date.now();
  const bigSummary = summarizeUnconsumedUpdate(bigObj);
  assert.ok(Date.now() - started < 500, '大对象摘要应保持有界耗时');
  assert.ok(bigSummary.length <= 420, `大对象摘要应截断，实际 ${bigSummary.length}`);
  assert.ok(bigSummary.includes('共') || bigSummary.includes('已截断'), bigSummary);

  // noteIgnoredChunkContent 同轮去重
  const chunkTally = new Map<string, { kind: 'known' | 'unknown'; count: number }>();
  assert.equal(noteIgnoredChunkContent(chunkTally, 'agent-sec', 'agent_message_chunk', 'image'), true);
  assert.equal(noteIgnoredChunkContent(chunkTally, 'agent-sec', 'agent_message_chunk', 'image'), false);
});

test('runPrompt：非 text ContentBlock 的 agent_message_chunk/agent_thought_chunk 不误报为 unconsumed', async () => {
  const notices: NoticeEvent[] = [];
  const { result, lines } = await captureLogs(() =>
    manager.runPrompt({
      agentId: 'unconsumed-agent',
      prompt: 'EMIT_NON_TEXT_CHUNK',
      cwd: workspaceDir,
      customPath: cfgPath,
      onUpdate: (ev) => {
        if (ev.type === 'notice') notices.push({ variant: ev.variant, kind: ev.kind, summary: ev.summary });
      },
    }),
  );
  assert.equal(result.text, 'after-nontext');
  assert.equal(notices.length, 0, `非 text chunk 不应发出 unconsumed notice: ${JSON.stringify(notices)}`);
  assert.equal(
    lines.some((line) => line.includes('unconsumed session/update variant')),
    false,
    `不应误打 unconsumed variant 日志: ${lines.join('\n')}`,
  );
  assert.ok(
    lines.some((line) => line.includes('non-text content block') && line.includes('image')),
    `应记录 image non-text chunk 日志: ${lines.join('\n')}`,
  );
  assert.ok(
    lines.some((line) => line.includes('non-text content block') && line.includes('resource_link')),
    `应记录 resource_link non-text chunk 日志: ${lines.join('\n')}`,
  );
});

test('noteUnconsumedSessionUpdate：每种变体只留痕/投递一次，其余只计数', () => {
  const tally = new Map<string, { kind: 'known' | 'unknown'; count: number }>();
  const emitted: NoticeEvent[] = [];

  assert.equal(
    noteUnconsumedSessionUpdate(tally, 'agent-x', { sessionUpdate: 'plan' }, (n) => emitted.push(n)),
    true,
  );
  assert.equal(
    noteUnconsumedSessionUpdate(tally, 'agent-x', { sessionUpdate: 'plan' }, (n) => emitted.push(n)),
    false,
  );
  assert.equal(
    noteUnconsumedSessionUpdate(tally, 'agent-x', { sessionUpdate: 'plan' }, (n) => emitted.push(n)),
    false,
  );

  assert.equal(emitted.length, 1, '同一种变体只投递一次 notice');
  assert.equal(emitted[0]?.kind, 'known');
  assert.equal(emitted[0]?.variant, 'plan');
  assert.deepEqual(tally.get('plan'), { kind: 'known', count: 3 });

  assert.equal(
    noteUnconsumedSessionUpdate(tally, 'agent-x', { sessionUpdate: 'brand_new' }, (n) => emitted.push(n)),
    true,
  );
  assert.equal(emitted.length, 2);
  assert.equal(emitted[1]?.kind, 'unknown');
});

test('runPrompt：已知但未消费的变体按变体去重投递 notice，且不影响正文', async () => {
  const notices: NoticeEvent[] = [];
  const result = await manager.runPrompt({
    agentId: 'unconsumed-agent',
    prompt: 'please plan',
    cwd: workspaceDir,
    customPath: cfgPath,
    onUpdate: (ev) => {
      if (ev.type === 'notice') notices.push({ variant: ev.variant, kind: ev.kind, summary: ev.summary });
    },
  });

  assert.equal(result.text, 'done-ok');
  const byVariant = new Map(notices.map((n) => [n.variant, n]));
  assert.equal(notices.length, 2, `每种变体只应有一条 notice，实际 ${JSON.stringify(notices.map((n) => n.variant))}`);
  assert.equal(byVariant.get('plan')?.kind, 'known');
  assert.equal(byVariant.get('current_mode_update')?.kind, 'known');
  assert.ok(byVariant.get('plan')?.summary.includes('step 1'));
});

test('runPrompt：SDK v1 联合之外的未知变体在 SDK 层被拒，轮次照常完成', async () => {
  const notices: NoticeEvent[] = [];
  const progress: string[] = [];
  const result = await manager.runPrompt({
    agentId: 'unconsumed-agent',
    prompt: 'EMIT_UNKNOWN',
    cwd: workspaceDir,
    customPath: cfgPath,
    onProgress: (chunk) => progress.push(chunk),
    onUpdate: (ev) => {
      if (ev.type === 'notice') notices.push({ variant: ev.variant, kind: ev.kind, summary: ev.summary });
    },
  });

  // 已知行为（留档）：`session/update` 的 params 由 SDK 用 zod 联合校验，完全未知的变体在到达
  // manager 之前就以 -32602 被丢弃，因此本层收不到；protocol drift 只能靠「SDK 升级后清单没跟上」时
  // 的 unknown 分类 + 日志发现。若将来放宽 process-pool 的 parser，这里的断言需要跟着改。
  assert.equal(notices.length, 0, '未知变体在 SDK 层被拒，本层不应收到 notice');
  assert.equal(result.text, 'after-unknown;');
  assert.ok(progress.join('').includes('after-unknown;'));
});

const {
  MAX_TALLY_ENTRIES,
  getUnconsumedTallyOverflowCount,
} = await import('../src/runtime/acp/unconsumed-update.js');

test('Slice B1: UnconsumedUpdateTally 基数上限与一次性溢出 warn + catch 兜底有界脱敏', async () => {
  const tally = new Map<string, { kind: 'known' | 'unknown'; count: number }>();
  const emitted: NoticeEvent[] = [];
  const { lines } = await captureLogs(() => {
    for (let i = 0; i < MAX_TALLY_ENTRIES + 36; i += 1) {
      noteUnconsumedSessionUpdate(tally, 'agent-cap', { sessionUpdate: `variant_${i}` }, (n) => emitted.push(n));
    }
    // 已有条目仍可正常递增计数；noteIgnoredChunkContent 同样受同一上限约束
    assert.equal(noteUnconsumedSessionUpdate(tally, 'agent-cap', { sessionUpdate: 'variant_0' }, (n) => emitted.push(n)), false);
    assert.equal(noteIgnoredChunkContent(tally, 'agent-cap', 'agent_message_chunk', 'audio'), false);
  });

  assert.equal(tally.size, MAX_TALLY_ENTRIES, `tally 条目数不得超过 ${MAX_TALLY_ENTRIES}`);
  assert.equal(emitted.length, MAX_TALLY_ENTRIES, '超限变体不得继续投递 notice');
  assert.equal(getUnconsumedTallyOverflowCount(tally), 37, '36 个超限 variant + 1 个超限 chunk 均应累计溢出');
  assert.equal(tally.get('variant_0')?.count, 2);
  assert.equal(
    lines.filter((line) => line.includes('exceeded unconsumed update tally cap')).length,
    1,
    '溢出告警每轮只打一次',
  );

  // catch 兜底：对象遍历抛错且 toString 超长含密钥，先截断窗口再脱敏，不崩溃不漏长文本
  const secretTok = 'sk-' + 's'.repeat(24);
  const hostile = {
    get sessionUpdate() {
      throw new Error('boom getter');
    },
    toString() {
      return `Bearer ${secretTok} ` + 'z'.repeat(10_000);
    },
  };
  const hostileSummary = summarizeUnconsumedUpdate(hostile);
  assert.equal(hostileSummary.includes(secretTok), false, hostileSummary);
  assert.ok(hostileSummary.length <= 420, `catch 兜底摘要应被截断: ${hostileSummary.length}`);
  assert.ok(hostileSummary.includes('共') || hostileSummary.includes('已截断'), hostileSummary);

  // Object.create(null) + throwing getter：catch 内 String() 抛 TypeError 也不崩
  const nullHostile = Object.create(null) as Record<string, unknown>;
  Object.defineProperty(nullHostile, 'boom', {
    enumerable: true,
    get() {
      throw new Error('getter boom');
    },
  });
  assert.equal(summarizeUnconsumedUpdate(nullHostile), '[unstringifiable]');
});
