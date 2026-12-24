/**
 * 3b：`memory` 工具补 `history` / `undo`（账本早就有了，只是没开放给模型）。
 *
 * 病根：`MemoryStore` 从 M-g 起就有 `history()` / `undo()`（账本是 `memory_events` 表，UI 的「记忆」弹窗一直在用），
 * 但 `memory` 工具只暴露 view / add / replace / remove —— 模型写错一条既看不见账本，也撤不回来，只能再写一条
 * 去盖掉。ACP 侧的桥接工具（`runMemoryTool`）是同一份语义的第二份实现，两边必须一致，否则原生 Bot 与外部
 * agent 的能力不一样（本文件把两条路径都钉住）。
 *
 * 钉住的四件事：
 * 1. `history` 一行一条（eventId / 时间 / op / 来源 / 摘要），不 dump JSON，长条目截断；
 * 2. `undo` 真的回滚（add 后内容消失、remove 后恢复），且自己记成一条新事件；
 * 3. 三种错误都给人话：eventId 不存在 / op 不可撤销（search）/ 已经被撤销过；
 * 4. 作用域不越界：默认 `bot` 的调用撤不掉 `user` 作用域的记录（那要先按 user 过审批）；
 * 5. 撤销只撤最后一次写入（整篇快照回滚会连带抹掉更新的条目），且不得跨 Bot 撤别人的记录。
 *
 * 负对照：把 `store.apply` 里 `history | undo` 那行调度删掉，第 1–3 组全红。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import './helpers/hermetic-models.js';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-memory-ledger-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { platform } = await import('../src/server.js');
const { conversationIdOf } = await import('../src/domain/conversation-id.js');
const { runMemoryTool } = await import('../src/runtime/acp-platform-bridge/tool-dispatch/memory.js');
const { renderMemoryHistory } = await import('../src/memory/events-render.js');
const { staleUndoRefusal, undoRefusal } = await import('../src/memory/undo-guard.js');
type MemoryOp = import('../src/contracts/memory.js').MemoryOp;
type MemoryEvent = import('../src/contracts/memory.js').MemoryEvent;

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

type ToolResult = { output: { text: string }[]; isError?: boolean };
interface Tool {
  name: string;
  parameters: { properties: Record<string, { description?: string }> };
  execute: (args: unknown, api: unknown, context: unknown) => Promise<ToolResult>;
}

function memoryTool(): Tool {
  const extensions = (platform as unknown as { extensions: Map<string, { tools?: Tool[] }> }).extensions;
  const found = (extensions.get('memory')?.tools ?? []).find((tool) => tool.name === 'memory');
  assert.ok(found, 'memory 工具在 memory 扩展里');
  return found;
}

const bot = platform.store.createBot({ name: 'LedgerBot' });
const conversation = await platform.ensureDmThread(bot.id);
const conversationId = conversationIdOf(conversation.id);
const api = { conversationId: conversation.id, snapshot: async () => ({ botId: bot.id }) };
const botConfig = () => platform.store.getBot(bot.id)!;
const call = (args: Record<string, unknown>) => memoryTool().execute(args, api, BACKGROUND_CONTEXT);
const text = (result: ToolResult) => result.output[0]!.text;
const human = () => platform.memory.read('bot', botConfig()).text;

/** 账本里最新一条满足条件的记录（测试要拿到 eventId）。 */
function latestEvent(predicate: (event: MemoryEvent) => boolean): MemoryEvent {
  const found = platform.memory.history('bot', botConfig(), 50).find(predicate);
  assert.ok(found, '账本里应有这条记录');
  return found;
}

// ---------------------------------------------------------------- 1. history 渲染
test('history 一行一条：eventId / 时间 / op / 来源 / 摘要，不 dump JSON，长条目截断', async () => {
  const long = `长条目${'很长'.repeat(120)}`;
  await call({ action: 'add', content: long });
  const result = await call({ action: 'history' });
  assert.ok(!result.isError, text(result));
  const body = text(result);
  const event = latestEvent((row) => row.op === 'add');
  const line = body.split('\n').find((row) => row.startsWith(`#${event.id} `));
  assert.ok(line, `history 里应有 #${event.id} 这一行：\n${body}`);
  assert.match(line!, /^#\d+ \d{4}-\d{2}-\d{2} \d{2}:\d{2} \[tool\] add · \+ 长条目/, line!);
  assert.match(line!, /…/, '长条目只留头部，截断处是 …');
  assert.doesNotMatch(body, /\{"id":/, '不要 dump 原始 JSON');
  // history 只回账本：每行都必须是账本行，不能跟着贴整篇记忆（那是 `view` 的事）。
  for (const row of body.split('\n')) assert.match(row, /^#\d+ \d{4}-\d{2}-\d{2} \d{2}:\d{2} \[/, `非账本行：${row}`);
  // 新的在前
  const ids = body
    .split('\n')
    .map((row) => /^#(\d+) /.exec(row))
    .filter((match): match is RegExpExecArray => match !== null)
    .map((match) => Number(match[1]));
  assert.deepEqual([...ids].sort((a, b) => b - a), ids, '账本按 eventId 倒序');

  // limit 生效（显式给 1 就只有一行）；越界/非法值收敛到 [1, 100]，不因为模型写 0 或 -3 就报错或全量 dump
  const only1 = await call({ action: 'history', limit: 1 });
  assert.equal(text(only1).split('\n').filter((row) => row.startsWith('#')).length, 1);
  for (const bogus of [0, -3, Number.NaN]) {
    const clamped = await call({ action: 'history', limit: bogus });
    assert.ok(!clamped.isError, text(clamped));
    assert.equal(text(clamped).split('\n').filter((row) => row.startsWith('#')).length, 1, `limit=${bogus} 收到 1 条`);
  }
});

// ---------------------------------------------------------------- 2. undo 真的回滚
test('undo：add 之后再 undo，内容消失；remove 之后再 undo，内容回来', async () => {
  await call({ action: 'add', content: '会被撤销的一条' });
  assert.match(human(), /会被撤销的一条/);
  const addEvent = latestEvent((row) => row.op === 'add' && row.after.includes('会被撤销的一条'));
  const undoneAdd = await call({ action: 'undo', eventId: addEvent.id });
  assert.ok(!undoneAdd.isError, text(undoneAdd));
  assert.doesNotMatch(human(), /会被撤销的一条/, 'undo 之后这条应该消失');
  // 撤销本身记成一条新事件（可审计），且 history 里能看到
  const undoEvent = latestEvent((row) => row.op === 'undo');
  assert.match(text(await call({ action: 'history' })), new RegExp(`#${undoEvent.id} .*\\[tool\\] undo`));

  // remove → undo 恢复
  await call({ action: 'add', content: '会被删除再恢复的一条' });
  const removed = await call({ action: 'remove', oldText: '会被删除再恢复的一条' });
  assert.ok(!removed.isError, text(removed));
  assert.doesNotMatch(human(), /会被删除再恢复的一条/);
  const removeEvent = latestEvent((row) => row.op === 'remove');
  const undoneRemove = await call({ action: 'undo', eventId: removeEvent.id });
  assert.ok(!undoneRemove.isError, text(undoneRemove));
  assert.match(human(), /会被删除再恢复的一条/, 'undo remove 应把条目带回来');
});

// ---------------------------------------------------------------- 3. 三种错误都说人话
test('undo 的三种错误：不存在 / 不可撤销（search）/ 已经撤销过', async () => {
  const missing = await call({ action: 'undo', eventId: 999999 });
  assert.equal(missing.isError, true);
  assert.match(text(missing), /没有找到 #999999 这条变更记录/);
  assert.match(text(missing), /history/);

  // `search` 是只读审计行（before/after 故意为空），撤它会清空它指向的文件
  await platform.searchMemory({ conversationId: conversation.id, query: '随便搜点', scope: 'memory', limit: 3, via: 'tool' });
  const searchEvent = latestEvent((row) => row.op === 'search');
  const notUndoable = await call({ action: 'undo', eventId: searchEvent.id });
  assert.equal(notUndoable.isError, true);
  assert.match(text(notUndoable), new RegExp(`#${searchEvent.id} 是 search 记录，不能撤销`));

  await call({ action: 'add', content: '撤销两次的那条' });
  const addEvent = latestEvent((row) => row.op === 'add' && row.after.includes('撤销两次的那条'));
  assert.ok(!(await call({ action: 'undo', eventId: addEvent.id })).isError);
  const twice = await call({ action: 'undo', eventId: addEvent.id });
  assert.equal(twice.isError, true);
  assert.match(text(twice), new RegExp(`#${addEvent.id} 已经撤销过了`));

  // 缺 eventId 时直接说清楚要什么，不猜一条来撤
  const noId = await call({ action: 'undo' });
  assert.equal(noId.isError, true);
  assert.match(text(noId), /undo 需要 eventId/);
});

// ---------------------------------------------------------------- 4. 作用域不越界
test('默认 bot 作用域的 undo 撤不掉 user 作用域的记录（那要先按 user 过审批）', async () => {
  const userEvent = platform.memory.apply('user', { action: 'add', content: '全局共享的一条' }, botConfig(), {
    botId: bot.id,
    conversationId: null,
    source: 'ui',
  });
  assert.ok(userEvent.ok, userEvent.message);
  const event = platform.memory.history('user', botConfig(), 5).find((row) => row.op === 'add');
  assert.ok(event);
  const wrongScope = await call({ action: 'undo', eventId: event.id });
  assert.equal(wrongScope.isError, true);
  assert.match(text(wrongScope), /属于 user 作用域/);
  assert.match(platform.memory.read('user', botConfig()).text, /全局共享的一条/, '越界撤销不能生效');

  const rightScope = await call({ action: 'undo', eventId: event.id, scope: 'user' });
  assert.ok(!rightScope.isError, text(rightScope));
  assert.doesNotMatch(platform.memory.read('user', botConfig()).text, /全局共享的一条/);
});

test('user 作用域的 history 是只读：不走 memory.write.user 审批', async () => {
  const verdict = await platform.evaluateCall({
    conversationId,
    taskId: 't-memory-history',
    tool: 'memory',
    args: { action: 'history', scope: 'user' },
  });
  assert.equal(verdict.capability, 'none');
  assert.equal(verdict.decision, 'allow');
  // 同作用域的 undo 仍是写：能力归 memory.write.user
  const undoVerdict = await platform.evaluateCall({
    conversationId,
    taskId: 't-memory-undo',
    tool: 'memory',
    args: { action: 'undo', eventId: 1, scope: 'user' },
  });
  assert.equal(undoVerdict.capability, 'memory.write.user');
});

// ------------------------------------------------- 5. 撤销的两道早拒（review 补）
test('undo 只撤最后一次写入：撤旧记录会连带抹掉之后写的条目，所以早拒', async () => {
  await call({ action: 'add', content: '底稿一条' });
  const firstAdd = latestEvent((row) => row.op === 'add' && row.after.includes('底稿一条'));
  await call({ action: 'add', content: '后来的那条' });
  const refused = await call({ action: 'undo', eventId: firstAdd.id });
  assert.equal(refused.isError, true);
  assert.match(text(refused), /之后记忆又改过/);
  assert.match(human(), /底稿一条/, '早拒时一个字节都不许动');
  assert.match(human(), /后来的那条/, '更新的条目不能被连带抹掉');

  // 按时间倒着撤才允许：先撤最新那条，它之前那条就重新是「最新」
  const secondAdd = latestEvent((row) => row.op === 'add' && row.after.includes('后来的那条'));
  const undoneSecond = await call({ action: 'undo', eventId: secondAdd.id });
  assert.ok(!undoneSecond.isError, text(undoneSecond));
  const undoneFirst = await call({ action: 'undo', eventId: firstAdd.id });
  assert.ok(!undoneFirst.isError, text(undoneFirst));
  assert.doesNotMatch(human(), /底稿一条/);
});

test('undo 撤不掉别的 Bot 的账本记录：eventId 全局自增，必须核归属', async () => {
  const other = platform.store.createBot({ name: 'OtherLedgerBot' });
  const seeded = platform.memory.apply('bot', { action: 'add', content: '别的 Bot 的一条' }, other, {
    botId: other.id,
    conversationId: null,
    source: 'tool',
  });
  assert.ok(seeded.ok, seeded.message);
  const event = platform.memory
    .history('bot', other, 5)
    .find((row) => row.op === 'add' && row.after.includes('别的 Bot 的一条'));
  assert.ok(event, '另一个 Bot 的账本里有这条');
  const refused = await call({ action: 'undo', eventId: event.id });
  assert.equal(refused.isError, true);
  assert.match(text(refused), /不是当前 Bot 的记忆记录/);
  assert.match(platform.memory.read('bot', other).text, /别的 Bot 的一条/, '越权撤销不能生效');
});

// ---------------------------------------------------------------- 6. ACP 桥接对齐
test('ACP 侧 runMemoryTool 与原生工具同语义：history 同格式、undo 同样能回滚、错误同样是中文', async () => {
  const services = {
    memory: platform.memory,
    lastUserMessage: async () => '',
  } as unknown as import('../src/runtime/services.js').PluginServices;

  await call({ action: 'add', content: '桥接要能看见的一条' });
  const bridged = await runMemoryTool(services, botConfig(), conversation.id, { action: 'history' });
  assert.ok(!bridged.isError, bridged.text);
  const addEvent = latestEvent((row) => row.op === 'add' && row.after.includes('桥接要能看见的一条'));
  assert.match(bridged.text, new RegExp(`#${addEvent.id} .*\\[tool\\] add · \\+ 桥接要能看见的一条`));

  const undone = await runMemoryTool(services, botConfig(), conversation.id, { action: 'undo', eventId: addEvent.id });
  assert.ok(!undone.isError, undone.text);
  assert.doesNotMatch(human(), /桥接要能看见的一条/);

  const missing = await runMemoryTool(services, botConfig(), conversation.id, { action: 'undo', eventId: 888888 });
  assert.equal(missing.isError, true);
  assert.match(missing.text, /没有找到 #888888/);

  const noId = await runMemoryTool(services, botConfig(), conversation.id, { action: 'undo' });
  assert.equal(noId.isError, true);
  assert.match(noId.text, /undo 需要 eventId/);
});

// ---------------------------------------------------------------- 6. 类型穷尽
test('MemoryOp 的每个分支都被调度（新增分支不处理会编译不过）', async () => {
  // 编译期检查：给 `MemoryOp['action']` 加分支而这里不补，`never` 那一行会报错。
  const actionName = (action: MemoryOp['action']): string => {
    switch (action) {
      case 'view':
      case 'add':
      case 'replace':
      case 'remove':
      case 'history':
      case 'undo':
        return action;
      default: {
        const never: never = action;
        return never;
      }
    }
  };
  const ops: MemoryOp[] = [
    { action: 'view' },
    { action: 'add', content: '类型穷尽用的一条' },
    { action: 'replace', oldText: '类型穷尽用的一条', content: '类型穷尽用的另一条' },
    { action: 'remove', oldText: '类型穷尽用的另一条' },
    { action: 'history', limit: 3 },
    { action: 'undo', eventId: 1 },
  ];
  assert.deepEqual(ops.map((op) => actionName(op.action)), ['view', 'add', 'replace', 'remove', 'history', 'undo']);
  // 运行期：每个分支都能被 apply 接住（不抛异常、返回结果对象）
  for (const op of ops.slice(0, 4)) {
    const result = platform.memory.apply('bot', op, botConfig(), { botId: bot.id, conversationId: null, source: 'tool' });
    assert.equal(typeof result.ok, 'boolean', op.action);
  }
});

test('renderMemoryHistory / undoRefusal 是纯函数：空账本、search 行、已撤销都能单独验证', () => {
  assert.equal(renderMemoryHistory([]), '（没有写入记录）');
  const base = { scope: 'bot' as const, owner: 'b1', actor: 'b1', source: 'tool', conversationId: null };
  const searchRow: MemoryEvent = { id: 3, ts: Date.now(), op: 'search', before: '', after: '', ...base };
  assert.match(renderMemoryHistory([searchRow]), /检索记录（只读，不可撤销）/);

  const original: MemoryEvent = { id: 1, ts: 1, op: 'add', before: '', after: '内容', ...base };
  const undoRow: MemoryEvent = { id: 2, ts: 2, op: 'undo', before: '内容', after: '', ...base };
  assert.equal(undoRefusal(original, [original]), undefined, '没有撤销记录时允许');
  assert.match(undoRefusal(original, [undoRow, original])!, /已经撤销过了/);
  // 「更早的」undo 不算（id 更小）
  assert.equal(undoRefusal({ ...original, id: 10 }, [undoRow, original]), undefined);

  // 同内容的不同主题文件：先撤 b.md 不得误拦 a.md（含 topic-delete）
  const topicA: MemoryEvent = { id: 21, ts: 21, op: 'topic:a.md', before: '', after: 'X', ...base };
  const topicB: MemoryEvent = { id: 22, ts: 22, op: 'topic:b.md', before: '', after: 'X', ...base };
  const undoB: MemoryEvent = { id: 23, ts: 23, op: 'undo', before: 'X', after: '', ...base };
  assert.equal(undoRefusal(topicA, [undoB, topicB, topicA]), undefined, '撤销 b.md 不应误拦同内容的 a.md');
  assert.match(undoRefusal(topicB, [undoB, topicB, topicA])!, /已经撤销过了/);

  const delA: MemoryEvent = { id: 24, ts: 24, op: 'topic-delete:a.md', before: 'X', after: '', ...base };
  const delB: MemoryEvent = { id: 25, ts: 25, op: 'topic-delete:b.md', before: 'X', after: '', ...base };
  const undoDelB: MemoryEvent = { id: 26, ts: 26, op: 'undo', before: '', after: 'X', ...base };
  assert.equal(
    undoRefusal(delA, [undoDelB, delB, delA, undoB, topicB, topicA]),
    undefined,
    '撤销删除 b.md 不应误拦同内容的删除 a.md',
  );
  assert.match(undoRefusal(delB, [undoDelB, delB, delA, undoB, topicB, topicA])!, /已经撤销过了/);

  // staleUndoRefusal：add X -> remove X -> add X 后正文虽等于 E1.after，仍必须拦截 E1（避免审计链错位）
  const e1: MemoryEvent = { id: 31, ts: 31, op: 'add', before: '', after: 'X', ...base };
  const e2: MemoryEvent = { id: 32, ts: 32, op: 'remove', before: 'X', after: '', ...base };
  const e3: MemoryEvent = { id: 33, ts: 33, op: 'add', before: '', after: 'X', ...base };
  const e4: MemoryEvent = { id: 34, ts: 34, op: 'undo', before: 'X', after: '', ...base };
  const e5: MemoryEvent = { id: 35, ts: 35, op: 'undo', before: '', after: 'X', ...base };
  assert.match(staleUndoRefusal(e1, 'X', [e3, e2, e1])!, /之后记忆又改过/, '存在更晚生效写入 E3 时必须拦住 E1');
  assert.equal(staleUndoRefusal(e3, 'X', [e3, e2, e1]), undefined, '最新生效写入 E3 允许撤销');
  assert.equal(staleUndoRefusal(e2, '', [e4, e3, e2, e1]), undefined, '撤掉 E3 后 E2 成为最新生效写入');
  assert.equal(staleUndoRefusal(e1, 'X', [e5, e4, e3, e2, e1]), undefined, '依次撤掉 E3/E2 后 E1 才可撤');
});

test('undo 集成：同内容主题文件互不误拦，且 add X -> remove X -> add X 禁止直撤 E1', () => {
  const guardBot = platform.store.createBot({ name: 'LedgerGuardBot' });
  const actor = { botId: guardBot.id, conversationId: null, source: 'tool' as const };
  const body = '# 同文主题\n内容完全一致\n';

  assert.ok(platform.memory.writeTopic('bot', 'same-a', body, guardBot, actor).ok);
  assert.ok(platform.memory.writeTopic('bot', 'same-b', body, guardBot, actor).ok);
  const eventsAfterWrite = platform.memory.history('bot', guardBot, 10);
  const writeA = eventsAfterWrite.find((row) => row.op === 'topic:same-a.md')!;
  const writeB = eventsAfterWrite.find((row) => row.op === 'topic:same-b.md')!;
  assert.ok(platform.memory.undo(writeB.id, actor, { scope: 'bot', owner: guardBot.id }).ok);
  const repeatB = platform.memory.undo(writeB.id, actor, { scope: 'bot', owner: guardBot.id });
  assert.equal(repeatB.ok, false);
  assert.match(repeatB.message, /已经撤销过了/);
  const undoA = platform.memory.undo(writeA.id, actor, { scope: 'bot', owner: guardBot.id });
  assert.equal(undoA.ok, true, undoA.message);

  // topic-delete 同理
  assert.ok(platform.memory.writeTopic('bot', 'del-a', body, guardBot, actor).ok);
  assert.ok(platform.memory.writeTopic('bot', 'del-b', body, guardBot, actor).ok);
  assert.ok(platform.memory.deleteTopic('bot', 'del-a', guardBot, actor).ok);
  assert.ok(platform.memory.deleteTopic('bot', 'del-b', guardBot, actor).ok);
  const eventsAfterDel = platform.memory.history('bot', guardBot, 20);
  const delA = eventsAfterDel.find((row) => row.op === 'topic-delete:del-a.md')!;
  const delB = eventsAfterDel.find((row) => row.op === 'topic-delete:del-b.md')!;
  assert.ok(platform.memory.undo(delB.id, actor, { scope: 'bot', owner: guardBot.id }).ok);
  const undoDelA = platform.memory.undo(delA.id, actor, { scope: 'bot', owner: guardBot.id });
  assert.equal(undoDelA.ok, true, undoDelA.message);
  assert.deepEqual(platform.memory.listTopicFiles('bot', guardBot).sort(), ['del-a.md', 'del-b.md']);

  // add X -> remove X -> add X：直撤最早 E1 必须拒，按 E3 -> E2 -> E1 倒撤全部成功
  assert.ok(platform.memory.apply('bot', { action: 'add', content: '往返条目 X' }, guardBot, actor).ok);
  assert.ok(platform.memory.apply('bot', { action: 'remove', oldText: '往返条目 X' }, guardBot, actor).ok);
  assert.ok(platform.memory.apply('bot', { action: 'add', content: '往返条目 X' }, guardBot, actor).ok);
  const l1Events = platform.memory.history('bot', guardBot, 20).filter((row) => ['add', 'remove'].includes(row.op));
  const [e3, e2, e1] = l1Events;
  assert.ok(e1 && e2 && e3);
  assert.equal(e1.after, e3.after, '前提：E1 与 E3 落盘后的正文完全一致');
  const refusedE1 = platform.memory.undo(e1.id, actor, { scope: 'bot', owner: guardBot.id });
  assert.equal(refusedE1.ok, false);
  assert.match(refusedE1.message, /之后记忆又改过/);
  assert.match(platform.memory.read('bot', guardBot).text, /往返条目 X/);

  assert.equal(platform.memory.undo(e3.id, actor, { scope: 'bot', owner: guardBot.id }).ok, true);
  assert.equal(platform.memory.undo(e2.id, actor, { scope: 'bot', owner: guardBot.id }).ok, true);
  assert.equal(platform.memory.undo(e1.id, actor, { scope: 'bot', owner: guardBot.id }).ok, true);
  assert.doesNotMatch(platform.memory.read('bot', guardBot).text, /往返条目 X/);
});
