/** ACP 模型 id 会改指别的模型或消失：用户选的是名字，执行时必须按名字找回，找不回要说明。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-model-id-'));
const workspace = path.join(root, 'ws');
fs.mkdirSync(workspace);
process.env.PI_BOT_DATA = path.join(root, 'data');
process.env.PI_BOT_NO_SERVE = '1';

const { buildAcpModelPin, inferAcpModelName, matchAcpModel, pinnedAcpModelName } = await import('../src/contracts/acp-model-identity.js');
const { normalizeBotConfig, serializeBotConfig } = await import('../src/domain/bot-schema.js');
const { AcpClientManager } = await import('../src/runtime/acp-manager.js');
const { selectSessionModel } = await import('../src/runtime/acp/manager/model-selection.js');
const { resolveTurnAcpModelAndThinking } = await import('../src/runtime/acp/direct-chat/shared.js');
const { AcpDirectChatRunner } = await import('../src/runtime/acp/direct-chat/runner.js');
const { backfillAcpModelPin } = await import('../src/runtime/acp/direct-chat/model-identity.js');

after(() => fs.rmSync(root, { recursive: true, force: true }));

// 线上实际出现过的两份列表。
const LIST_A = [
  { id: 'default', name: 'Default (recommended)' },
  { id: 'opus', name: 'Opus 5.6' },
  { id: 'claude-opus-5-5', name: 'Opus 5.5' },
];
const LIST_B = [
  { id: 'default', name: 'Default (recommended)' },
  { id: 'opus', name: 'Opus 5.5' },
  { id: 'claude-opus-5-6', name: 'Opus 5.6' },
];
const LIST_NONE = [
  { id: 'default', name: 'Default (recommended)' },
  { id: 'opus', name: 'Opus 5.5' },
];

test('matchAcpModel: 别名漂移与完整 id 消失都按名字找回，找不回时标记 exact: false', () => {
  assert.deepEqual(matchAcpModel(LIST_A, 'opus', 'Opus 5.6'), { id: 'opus', exact: true });
  assert.deepEqual(matchAcpModel(LIST_B, 'opus', 'Opus 5.6'), { id: 'claude-opus-5-6', exact: true });
  assert.deepEqual(matchAcpModel(LIST_A, 'claude-opus-5-6', ' opus  5.6'), { id: 'opus', exact: true });
  assert.deepEqual(matchAcpModel(LIST_NONE, 'opus', 'Opus 5.6'), { id: 'opus', exact: false });
  assert.equal(matchAcpModel(LIST_NONE, 'claude-opus-5-6', 'Opus 5.6'), undefined);
  assert.deepEqual(matchAcpModel(LIST_B, 'opus', undefined), { id: 'opus', exact: true });
});

test('旧 Bot 没有名字：按 claude-<系列>-<主>[-<次>][-<日期>] 推断，仅唯一同名项匹配', () => {
  const aliasOnly = [
    { id: 'default', name: 'Default (recommended)' },
    { id: 'opus', name: 'Opus 5.6' },
  ];
  const duplicated = [
    { id: 'opus-a', name: 'Opus 5.6' },
    { id: 'opus-b', name: 'Opus 5.6' },
  ];
  const haiku = [{ id: 'haiku', name: 'Haiku 4.5' }];
  assert.equal(inferAcpModelName('claude-opus-5-6'), 'Opus 5.6');
  assert.equal(inferAcpModelName('claude-haiku-4-5-20251001'), 'Haiku 4.5');
  assert.equal(inferAcpModelName('claude-sonnet-4-20250514'), 'Sonnet 4');
  assert.equal(inferAcpModelName('claude-opus-5-123'), undefined);
  assert.equal(inferAcpModelName('opus'), undefined);

  assert.deepEqual(matchAcpModel(aliasOnly, 'claude-opus-5-6', undefined), { id: 'opus', exact: true });
  assert.deepEqual(matchAcpModel(haiku, 'claude-haiku-4-5-20251001', undefined), { id: 'haiku', exact: true });
  assert.equal(matchAcpModel(LIST_NONE, 'claude-opus-5-6', undefined), undefined, 'only Opus 5.5 present');
  assert.equal(matchAcpModel(duplicated, 'claude-opus-5-6', undefined), undefined, 'two same-name entries are ambiguous');
  assert.deepEqual(matchAcpModel(LIST_A, 'opus', undefined), { id: 'opus', exact: true }, 'id still listed keeps behavior');

  assert.deepEqual(buildAcpModelPin('cc', 'claude-opus-5-6', aliasOnly), {
    agentId: 'cc',
    id: 'claude-opus-5-6',
    name: 'Opus 5.6',
  });
  assert.equal(buildAcpModelPin('cc', 'claude-opus-5-6', duplicated), undefined);
  assert.deepEqual(buildAcpModelPin('cc', 'opus', LIST_A), { agentId: 'cc', id: 'opus', name: 'Opus 5.6' });

  const missing = selectSessionModel({ agentId: 'cc', models: LIST_NONE, initialModel: 'default' } as never, 'claude-opus-5-6', undefined);
  assert.equal(missing.targetModel, 'default');
  assert.ok(missing.fallbackFrom('default'), 'truly unavailable model still reports a fallback');
});

test('绑定：换模型、换智能体即失效且不落盘；手写坏的值读作没有', () => {
  const pin = buildAcpModelPin('cc', 'opus', LIST_A);
  assert.deepEqual(pin, { agentId: 'cc', id: 'opus', name: 'Opus 5.6' });
  assert.equal(buildAcpModelPin('cc', 'gone', LIST_A), undefined);
  const bot = { id: 'b', name: 'B', acpAgentId: 'cc', acpModel: 'opus', acpModelPin: pin, createdAt: 1, updatedAt: 1 } as never;
  assert.equal(pinnedAcpModelName(bot), 'Opus 5.6');
  assert.deepEqual(serializeBotConfig(bot).acpModelPin, pin);
  assert.equal(serializeBotConfig({ ...(bot as object), acpModel: 'default' } as never).acpModelPin, undefined);
  assert.equal(serializeBotConfig({ ...(bot as object), acpAgentId: 'other' } as never).acpModelPin, undefined);
  assert.deepEqual(normalizeBotConfig('b', 'x', bot).acpModelPin, pin);
  for (const bad of ['x', { agentId: 'cc' }, { ...pin, name: 1 }]) {
    assert.equal(normalizeBotConfig('b', 'x', { ...(bot as object), acpModelPin: bad } as never).acpModelPin, undefined);
  }
});

test('真实协议往返：上游列表在会话之间切换时始终用所选模型，只有真的没有时才回落并上报', async () => {
  const modelsFile = path.join(root, 'models.json');
  const setList = (list: typeof LIST_A) =>
    fs.writeFileSync(modelsFile, JSON.stringify(list.map(({ id, name }) => ({ value: id, name }))));
  const customPath = path.join(root, 'acp.json');
  const fixture = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/fake-acp-agent.mjs');
  const manager = new AcpClientManager({ probeTimeoutMs: 5000 });
  manager.upsertAgent(
    'cc',
    { name: 'CC', command: process.execPath, args: [fixture], cwd: workspace, env: { FAKE_ACP_MODELS_FILE: modelsFile } },
    customPath,
  );
  const run = async (list: typeof LIST_A, model: string, modelName?: string) => {
    setList(list);
    const reports: unknown[] = [];
    const result = await manager.runPrompt({
      agentId: 'cc', prompt: 'hi', cwd: workspace, customPath, model, modelName,
      onModelResolved: (fallback) => reports.push(fallback),
    });
    assert.equal(reports.length, 1, '每轮恰好上报一次');
    return { model: / model=(\S+)/.exec(result.text)?.[1], fallback: reports[0] };
  };
  try {
    assert.deepEqual(await run(LIST_A, 'opus', 'Opus 5.6'), { model: 'opus', fallback: undefined });
    assert.deepEqual(await run(LIST_B, 'opus', 'Opus 5.6'), { model: 'claude-opus-5-6', fallback: undefined });
    assert.deepEqual(await run(LIST_A, 'claude-opus-5-6', 'Opus 5.6'), { model: 'opus', fallback: undefined });
    assert.deepEqual(await run(LIST_NONE, 'opus', 'Opus 5.6'), {
      model: 'opus',
      fallback: { requested: 'Opus 5.6', actual: 'Opus 5.5' },
    });
    // 调用方没给名字（acp_run、智能体默认模型）：只按 id，不借用别的会话里的名字。
    assert.deepEqual(await run(LIST_B, 'opus'), { model: 'opus', fallback: undefined });
    setList(LIST_A);
    const warm = { agentId: 'cc', prompt: 'hi', cwd: workspace, customPath, model: 'opus' };
    const first = await manager.runPrompt(warm);
    await run(LIST_B, 'opus');
    const again = await manager.runPrompt({ ...warm, sessionId: first.sessionId });
    assert.match(again.text, / model=opus\b/, '热会话不能因为别的会话刷新了名字而换模型');
    const gone = await run(LIST_NONE, 'never-seen');
    assert.equal(gone.model, 'gemini-4-neon');
    assert.deepEqual(gone.fallback, { requested: 'never-seen', actual: 'gemini-4-neon' });
  } finally {
    await manager.closeAll();
  }
});

test('分身会话：思考等级是否支持，看按名字找回的那个模型', () => {
  const params = {
    sessionKind: 'subagent' as const,
    agentId: 'cc',
    bot: { acpModel: 'opus', acpModelPin: { agentId: 'cc', id: 'opus', name: 'Opus 5.6' }, acpThinkingLevel: 'high' },
    acpStatus: {
      models: [
        { id: 'opus', name: 'Opus 5.5', thinkingLevels: [] },
        { id: 'claude-opus-5-6', name: 'Opus 5.6', thinkingLevels: [{ id: 'high' }] },
      ],
    },
  };
  const resolved = resolveTurnAcpModelAndThinking(params);
  assert.equal(resolved.acpModelName, 'Opus 5.6');
  assert.equal(resolved.noThinkingSupported, false);
  assert.equal(resolved.acpThinkingLevel, 'high');

  // 分身明确指定了 id 相同的 Opus 5.5：不能套用 Bot 绑定的名字换成 5.6。
  const explicit = resolveTurnAcpModelAndThinking({
    ...params,
    threadDoc: { model: { provider: 'acp:cc', modelId: 'opus' } },
  });
  assert.equal(explicit.acpModel, 'opus');
  assert.equal(explicit.acpModelName, undefined);
  assert.equal(explicit.noThinkingSupported, true);
});

test('分身会话：旧 Bot 没存名字时按推断名找回 opus，补存 pin 保持用户所选 id', () => {
  const inferred = resolveTurnAcpModelAndThinking({
    sessionKind: 'subagent',
    agentId: 'cc',
    bot: { acpModel: 'claude-opus-5-6', acpThinkingLevel: 'high' },
    acpStatus: {
      models: [{ id: 'opus', name: 'Opus 5.6', thinkingLevels: [] }],
    },
  });
  assert.equal(inferred.acpModelName, undefined);
  assert.equal(inferred.noThinkingSupported, true, 'inference must resolve the live opus entry');

  let stored: Record<string, unknown> = { id: 'b-old', acpAgentId: 'cc', acpModel: 'claude-opus-5-6' };
  const saves: Array<Record<string, unknown>> = [];
  const pin = backfillAcpModelPin(
    {
      getBot: () => stored,
      saveBot: (next: Record<string, unknown>) => {
        saves.push(next);
        stored = next;
        return next;
      },
    } as never,
    'b-old',
    'cc',
    [{ id: 'default', name: 'Default (recommended)' }, { id: 'opus', name: 'Opus 5.6' }],
  );
  assert.deepEqual(pin, { agentId: 'cc', id: 'claude-opus-5-6', name: 'Opus 5.6' });
  assert.equal(saves.length, 1);
  assert.deepEqual(stored.acpModelPin, pin);
});

test('回落判断以切换后的列表为准：id 被规范成别名不误报，别名改指别的模型不漏报', () => {
  const pick = (models: typeof LIST_A, id: string, name?: string) => {
    const entry = { agentId: 'cc', models, initialModel: 'default' };
    return { entry, selection: selectSessionModel(entry as never, id, name) };
  };
  const alias = pick(LIST_B, 'claude-opus-5-6', 'Opus 5.6');
  alias.entry.models = LIST_A;
  assert.equal(alias.selection.fallbackFrom('opus'), undefined);
  const aliasNoName = pick(LIST_B, 'claude-opus-5-6');
  aliasNoName.entry.models = LIST_A;
  assert.equal(aliasNoName.selection.fallbackFrom('opus'), undefined);
  const renamed = pick(LIST_A, 'opus');
  renamed.entry.models = LIST_B;
  assert.equal(renamed.selection.fallbackFrom('opus'), undefined, '只按 id 选时，id 用上了就不算回落');
  const drifted = pick(LIST_A, 'opus', 'Opus 5.6');
  drifted.entry.models = LIST_B;
  assert.deepEqual(drifted.selection.fallbackFrom('opus'), { requested: 'Opus 5.6', actual: 'Opus 5.5' });
  const hidden = pick(LIST_B, 'claude-opus-5-6', 'Opus 5.6');
  hidden.entry.models = LIST_NONE;
  assert.equal(hidden.selection.fallbackFrom('claude-opus-5-6'), undefined, '新列表不再列出当前模型时沿用切换前的名字');
});

test('主对话：旧 Bot 首轮自动补名字；回落提示写进对话、同一情况不重复、恢复后可再次提示', async () => {
  let bot: Record<string, any> = { id: 'b', name: 'B', acpAgentId: 'cc', acpModel: 'claude-opus-5-6' };
  let saves = 0;
  let fallback: unknown;
  let failNote = false;
  const seen: Array<string | undefined> = [];
  const entries: Array<{ kind: string; data: Record<string, unknown> }> = [];
  const runner = new AcpDirectChatRunner({
    harness: (() => ({ snapshot: async () => ({}), commit: async () => undefined })) as never,
    store: {
      getBot: () => bot,
      saveBot: (next: typeof bot) => { saves += 1; bot = next; return next; },
      resolveCwd: () => workspace, listBots: () => [bot], readSoul: () => '', readMemory: () => '',
    } as never,
    manager: {
      listStatuses: () => [{ id: 'cc', models: LIST_B }],
      runPrompt: async (input: { modelName?: string; onModelResolved?: (value: unknown) => void }) => {
        seen.push(input.modelName);
        input.onModelResolved?.(fallback);
        return { text: 'ok', sessionId: 's', stopReason: 'end_turn' };
      },
    } as never,
    onLiveUpdate: () => {},
  });
  const turn = async () => {
    const outcome = await runner.runWorkerTurn({
      conversation: { submit: async (op: any) => {
        if (failNote && op.entry?.kind === 'app.note') throw new Error('disk full');
        if (op.entry) entries.push(op.entry);
        return {};
      } },
      conversationId: 'c-model', bot, modelPrompt: 'x', displayText: 'x', fromBotId: 'z', sessionKind: 'task', timeoutMs: 10_000,
    } as never);
    assert.equal(outcome.status, 'completed');
  };
  const notes = () => entries.filter((entry) => entry.kind === 'app.note').map((entry) => String(entry.data.text));
  try {
    await turn();
    assert.deepEqual(bot.acpModelPin, { agentId: 'cc', id: 'claude-opus-5-6', name: 'Opus 5.6' });
    assert.deepEqual(notes(), []);
    fallback = { requested: 'Opus 5.6', actual: 'Opus 5.5' };
    await turn();
    await turn();
    assert.equal(notes().length, 1);
    assert.match(notes()[0]!, /Opus 5\.6.*Opus 5\.5/);
    fallback = undefined;
    await turn();
    fallback = { requested: 'Opus 5.6', actual: 'Opus 5.5' };
    failNote = true;
    await turn();
    assert.equal(notes().length, 1, '提示写入失败不影响本轮');
    failNote = false;
    await turn();
    assert.equal(notes().length, 2, '写入失败后下一轮补上');
    assert.equal(saves, 1, '只补一次，不每轮写盘');
    assert.ok(seen.every((name) => name === 'Opus 5.6'));
  } finally {
    runner.dispose();
  }
});
