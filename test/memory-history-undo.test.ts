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

test('Slice C1 回归：>500 条 search 行不冲刷写入/撤销双守卫', () => {
  const b = platform.store.createBot({ name: 'LedgerSearchFloodBot' });
  const actor = { botId: b.id, conversationId: null, source: 'tool' as const };
  assert.ok(platform.memory.apply('bot', { action: 'add', content: '基线条目' }, b, actor).ok);
  const add1 = platform.memory.history('bot', b, 10).find((row) => row.op === 'add')!;
  assert.ok(platform.memory.apply('bot', { action: 'add', content: '后续条目' }, b, actor).ok);
  const add2 = platform.memory.history('bot', b, 10).find((row) => row.op === 'add' && row.id !== add1.id)!;
  assert.ok(platform.memory.undo(add2.id, actor, { scope: 'bot', owner: b.id }).ok);

  // 灌入 505 条只读 search 行（远超 UNDO_LEDGER_SCAN=500）
  for (let i = 0; i < 505; i += 1) {
    platform.memoryDb.recordEvent({
      scope: 'bot',
      owner: b.id,
      op: 'search',
      before: '',
      after: '',
      actor: b.id,
      source: 'tool',
      conversationId: null,
    });
  }

  // add2 已经撤过，search 洪水不得冲掉它的撤销记录
  const repeat = platform.memory.undo(add2.id, actor, { scope: 'bot', owner: b.id });
  assert.equal(repeat.ok, false);
  assert.match(repeat.message, /已经撤销过了/);

  // 再写一条与 add1 正文不冲突的新条目并删掉再加回相同正文，测试 staleUndoRefusal 双守卫也不被 search 冲掉
  assert.ok(platform.memory.apply('bot', { action: 'remove', oldText: '基线条目' }, b, actor).ok);
  assert.ok(platform.memory.apply('bot', { action: 'add', content: '基线条目' }, b, actor).ok);
  for (let i = 0; i < 505; i += 1) {
    platform.memoryDb.recordEvent({
      scope: 'bot',
      owner: b.id,
      op: 'search',
      before: '',
      after: '',
      actor: b.id,
      source: 'tool',
      conversationId: null,
    });
  }
  const stale = platform.memory.undo(add1.id, actor, { scope: 'bot', owner: b.id });
  assert.equal(stale.ok, false);
  assert.match(stale.message, /之后记忆又改过/);
});

test('Slice C1 回归：memory_events 精确 target/undoes_event_id 列与历史 DB 幂等迁移', async () => {
  const { MemoryDb } = await import('../src/memory/db.js');
  const { DatabaseSync } = await import('node:sqlite');
  const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-mem-legacy-'));
  const legacyFile = path.join(legacyDir, 'memory.db');
  try {
    const raw = new DatabaseSync(legacyFile);
    raw.exec(`
      CREATE TABLE memory_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        scope TEXT NOT NULL,
        owner TEXT NOT NULL,
        op TEXT NOT NULL,
        before TEXT NOT NULL DEFAULT '',
        after TEXT NOT NULL DEFAULT '',
        actor TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT '',
        conversation_id TEXT
      );
      INSERT INTO memory_events (ts, scope, owner, op, before, after, actor, source, conversation_id)
      VALUES (1, 'bot', 'legacy', 'add', '', 'old', 'legacy', 'tool', NULL);
    `);
    raw.close();

    const migrated = new MemoryDb(legacyFile);
    const cols = (migrated.db.prepare('PRAGMA table_info(memory_events)').all() as { name: string }[]).map((c) => c.name);
    assert.ok(cols.includes('target'));
    assert.ok(cols.includes('undoes_event_id'));
    assert.ok(cols.includes('before_existed'));
    const legacyEvent = migrated.events('bot', 'legacy', 5)[0]!;
    assert.equal(legacyEvent.target, null);
    assert.equal(legacyEvent.undoesEventId, null);
    assert.equal(legacyEvent.beforeExisted, null);
    migrated.close();

    // 二次打开保持幂等
    const reopened = new MemoryDb(legacyFile);
    reopened.close();
  } finally {
    fs.rmSync(legacyDir, { recursive: true, force: true });
  }

  // 跨目标同内容：精确 target / undoes_event_id 保证先撤较早一条 A 时不误伤较晚一条 B
  const b = platform.store.createBot({ name: 'LedgerExactColsBot' });
  const actor = { botId: b.id, conversationId: null, source: 'tool' as const };
  const body = '# 相同内容\n同一段正文\n';
  assert.ok(platform.memory.writeTopic('bot', 'exact-a', body, b, actor).ok);
  assert.ok(platform.memory.writeTopic('bot', 'exact-b', body, b, actor).ok);
  const events = platform.memory.history('bot', b, 10);
  const evA = events.find((row) => row.op === 'topic:exact-a.md')!;
  const evB = events.find((row) => row.op === 'topic:exact-b.md')!;
  assert.equal(evA.target, 'topic:exact-a.md');
  assert.equal(evB.target, 'topic:exact-b.md');
  assert.equal(evA.undoesEventId, null);

  assert.ok(platform.memory.undo(evA.id, actor, { scope: 'bot', owner: b.id }).ok);
  const undoEv = platform.memory.history('bot', b, 5).find((row) => row.op === 'undo')!;
  assert.equal(undoEv.target, 'topic:exact-a.md');
  assert.equal(undoEv.undoesEventId, evA.id);

  // exact-b 仍可正常撤销；exact-a 重复撤销被精准拒绝
  const repeatA = platform.memory.undo(evA.id, actor, { scope: 'bot', owner: b.id });
  assert.equal(repeatA.ok, false);
  assert.match(repeatA.message, /已经撤销过了/);
  const undoB = platform.memory.undo(evB.id, actor, { scope: 'bot', owner: b.id });
  assert.equal(undoB.ok, true, undoB.message);
});

test('Slice C1 回归：L1 add 后写主题再撤 L1 add 成功且保留主题索引', () => {
  const b = platform.store.createBot({ name: 'LedgerTopicsIndexBot' });
  const actor = { botId: b.id, conversationId: null, source: 'tool' as const };
  assert.ok(platform.memory.apply('bot', { action: 'add', content: '将被撤销的 L1 条目' }, b, actor).ok);
  const addEv = platform.memory.history('bot', b, 10).find((row) => row.op === 'add')!;

  // 写入主题会更新 MEMORY.md 末尾 <!-- topics --> 索引段
  assert.ok(platform.memory.writeTopic('bot', 'index-keep', '# 保留主题\n正文', b, actor).ok);
  assert.match(platform.memory.read('bot', b).text, /<!-- topics -->/);

  const undone = platform.memory.undo(addEv.id, actor, { scope: 'bot', owner: b.id });
  assert.equal(undone.ok, true, undone.message);
  const afterText = platform.memory.read('bot', b).text;
  assert.doesNotMatch(afterText, /将被撤销的 L1 条目/);
  assert.match(afterText, /<!-- topics -->/);
  assert.match(afterText, /index-keep\.md/);
});

test('Slice C1 回归：空文件 topic-delete 撤销时恢复空文件而非删除', () => {
  const b = platform.store.createBot({ name: 'LedgerEmptyTopicBot' });
  const actor = { botId: b.id, conversationId: null, source: 'tool' as const };
  assert.ok(platform.memory.writeTopic('bot', 'empty-note', '', b, actor).ok);
  assert.ok(platform.memory.listTopicFiles('bot', b).includes('empty-note.md'));
  assert.ok(platform.memory.deleteTopic('bot', 'empty-note', b, actor).ok);
  assert.equal(platform.memory.listTopicFiles('bot', b).includes('empty-note.md'), false);

  const delEv = platform.memory.history('bot', b, 10).find((row) => row.op === 'topic-delete:empty-note.md')!;
  const undone = platform.memory.undo(delEv.id, actor, { scope: 'bot', owner: b.id });
  assert.equal(undone.ok, true, undone.message);
  assert.ok(platform.memory.listTopicFiles('bot', b).includes('empty-note.md'), '空文件被撤销删除后应重新存在');
  assert.equal(platform.memory.readTopic('bot', 'empty-note', b), '');
});

test('回归 #1003：覆盖已存在的空主题后撤销，恢复空文件并保留索引', () => {
  const b = platform.store.createBot({ name: 'LedgerEmptyOverwriteBot' });
  const actor = { botId: b.id, conversationId: null, source: 'tool' as const };
  assert.ok(platform.memory.writeTopic('bot', 'blank', '', b, actor).ok);
  assert.ok(platform.memory.listTopicFiles('bot', b).includes('blank.md'));
  assert.match(platform.memory.read('bot', b).text, /blank\.md/, '空主题也会进主记忆索引');

  // 第二次写入覆盖的是一个「已经存在但正文为空」的主题：撤销该恢复成空文件，而不是当成首次创建删掉。
  assert.ok(platform.memory.writeTopic('bot', 'blank', 'new', b, actor).ok);
  const writeEv = platform.memory.history('bot', b, 10).find((row) => row.op === 'topic:blank.md')!;
  assert.equal(writeEv.before, '', '覆盖前正文是空串');
  assert.equal(writeEv.beforeExisted, true, '账本记下写之前文件已存在');

  const undone = platform.memory.undo(writeEv.id, actor, { scope: 'bot', owner: b.id });
  assert.equal(undone.ok, true, undone.message);
  assert.ok(platform.memory.listTopicFiles('bot', b).includes('blank.md'), '空主题文件要保留');
  assert.equal(platform.memory.readTopic('bot', 'blank', b), '', '正文恢复为写入前的空');
  assert.match(platform.memory.read('bot', b).text, /blank\.md/, '主记忆里的索引项要保留');
});

test('回归 #1003：撤销空主题的首次创建仍然删除文件与索引', () => {
  const b = platform.store.createBot({ name: 'LedgerEmptyCreateBot' });
  const actor = { botId: b.id, conversationId: null, source: 'tool' as const };
  assert.ok(platform.memory.writeTopic('bot', 'fresh-blank', '', b, actor).ok);
  const createEv = platform.memory.history('bot', b, 10).find((row) => row.op === 'topic:fresh-blank.md')!;
  assert.equal(createEv.beforeExisted, false, '首次创建：写之前文件不存在');

  const undone = platform.memory.undo(createEv.id, actor, { scope: 'bot', owner: b.id });
  assert.equal(undone.ok, true, undone.message);
  assert.equal(platform.memory.listTopicFiles('bot', b).includes('fresh-blank.md'), false, '首次创建撤销后文件消失');
  assert.doesNotMatch(platform.memory.read('bot', b).text, /fresh-blank\.md/, '索引项一并消失');
});

test('回归 #1003：旧账本没记 beforeExisted 时撤销空主题仍按原语义删文件', () => {
  const b = platform.store.createBot({ name: 'LedgerLegacyBeforeExistedBot' });
  const actor = { botId: b.id, conversationId: null, source: 'tool' as const };
  assert.ok(platform.memory.writeTopic('bot', 'legacy-blank', 'new', b, actor).ok);
  const writeEv = platform.memory.history('bot', b, 10).find((row) => row.op === 'topic:legacy-blank.md')!;
  // 模拟 v0.40.80 及以前的账本行：before_existed 这一列没有值。
  platform.memoryDb.db.prepare('UPDATE memory_events SET before_existed = NULL WHERE id = ?').run(writeEv.id);
  assert.equal(platform.memoryDb.event(writeEv.id)!.beforeExisted, null);

  const undone = platform.memory.undo(writeEv.id, actor, { scope: 'bot', owner: b.id });
  assert.equal(undone.ok, true, undone.message);
  assert.equal(platform.memory.listTopicFiles('bot', b).includes('legacy-blank.md'), false, '旧账本按原语义删除');
});

test('Slice C1 回归：undo 时 DB 抛错回滚磁盘文件且不发通知', () => {
  const b = platform.store.createBot({ name: 'LedgerRollbackBot' });
  const actor = { botId: b.id, conversationId: null, source: 'tool' as const };
  assert.ok(platform.memory.apply('bot', { action: 'add', content: '保留内容' }, b, actor).ok);
  const l1Ev = platform.memory.history('bot', b, 10).find((row) => row.op === 'add')!;

  assert.ok(platform.memory.writeTopic('bot', 'rb-topic', '# 旧主题\nv1', b, actor).ok);
  assert.ok(platform.memory.writeTopic('bot', 'rb-topic', '# 新主题\nv2', b, actor).ok);
  const topicEv = platform.memory.history('bot', b, 10).find((row) => row.op === 'topic:rb-topic.md')!;
  const l1BeforeUndo = platform.memory.read('bot', b).text;
  const topicBeforeUndo = platform.memory.readTopic('bot', 'rb-topic', b);

  const origRecordEvent = platform.memoryDb.recordEvent.bind(platform.memoryDb);
  const origUpsertDoc = platform.memoryDb.upsertMemoryDoc.bind(platform.memoryDb);
  let notices = 0;
  const origListener = (platform.memory as unknown as { writeListener: ((n: unknown) => void) | null }).writeListener;
  platform.memory.setWriteListener(() => { notices += 1; });
  try {
    platform.memoryDb.recordEvent = () => { throw new Error('simulated recordEvent failure'); };
    assert.throws(
      () => platform.memory.undo(l1Ev.id, actor, { scope: 'bot', owner: b.id }),
      /simulated recordEvent failure/,
    );
    assert.equal(platform.memory.read('bot', b).text, l1BeforeUndo, 'L1 磁盘文件必须回滚');
    assert.equal(notices, 0, '抛错时不得发布写通知');

    platform.memoryDb.recordEvent = origRecordEvent;
    platform.memoryDb.upsertMemoryDoc = () => { throw new Error('simulated upsertMemoryDoc failure'); };
    assert.throws(
      () => platform.memory.undo(topicEv.id, actor, { scope: 'bot', owner: b.id }),
      /simulated upsertMemoryDoc failure/,
    );
    assert.equal(platform.memory.readTopic('bot', 'rb-topic', b), topicBeforeUndo, '主题磁盘文件必须回滚');
    assert.equal(notices, 0, '抛错时不得发布写通知');
  } finally {
    platform.memoryDb.recordEvent = origRecordEvent;
    platform.memoryDb.upsertMemoryDoc = origUpsertDoc;
    platform.memory.setWriteListener(origListener);
  }
});

test('Slice C1 回归：undo 复核容量上限与敏感串，拒绝恢复超限或含密钥的旧快照', () => {
  const b = platform.store.createBot({ name: 'LedgerValidateBeforeBot' });
  const actor = { botId: b.id, conversationId: null, source: 'tool' as const };
  const secretValue = ['sk', 'proj', 'AbCdEf1234567890XyZ'].join('-');
  const file = platform.memory.fileFor('bot', b);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '干净当前内容', 'utf8');
  platform.memoryDb.recordEvent({
    scope: 'bot',
    owner: b.id,
    op: 'edit',
    before: `包含密钥 ${secretValue}`,
    after: '干净当前内容',
    actor: b.id,
    source: 'ui',
    conversationId: null,
    target: 'l1',
  });
  const secretEv = platform.memory.history('bot', b, 5).find((row) => row.op === 'edit')!;
  const refusedSecret = platform.memory.undo(secretEv.id, actor, { scope: 'bot', owner: b.id });
  assert.equal(refusedSecret.ok, false);
  assert.match(refusedSecret.message, /拒绝撤销.*看起来包含/);
  assert.equal(platform.memory.read('bot', b).text, '干净当前内容');

  // 超容量旧快照拒撤（当前 limit=4500）
  const huge = '长'.repeat(5000);
  platform.memoryDb.recordEvent({
    scope: 'bot',
    owner: b.id,
    op: 'edit',
    before: huge,
    after: '干净当前内容',
    actor: b.id,
    source: 'ui',
    conversationId: null,
    target: 'l1',
  });
  const hugeEv = platform.memory.history('bot', b, 5)[0]!;
  const refusedHuge = platform.memory.undo(hugeEv.id, actor, { scope: 'bot', owner: b.id });
  assert.equal(refusedHuge.ok, false);
  assert.match(refusedHuge.message, /超过上限/);

  // 主题文件超限拒撤
  assert.ok(platform.memory.writeTopic('bot', 'huge-topic', '短正文', b, actor).ok);
  platform.memoryDb.recordEvent({
    scope: 'bot',
    owner: b.id,
    op: 'topic:huge-topic.md',
    before: '题'.repeat(9000),
    after: '短正文',
    actor: b.id,
    source: 'tool',
    conversationId: null,
    target: 'topic:huge-topic.md',
  });
  const hugeTopicEv = platform.memory.history('bot', b, 5)[0]!;
  const refusedTopic = platform.memory.undo(hugeTopicEv.id, actor, { scope: 'bot', owner: b.id });
  assert.equal(refusedTopic.ok, false);
  assert.match(refusedTopic.message, /超过主题文件上限/);
});

test('Slice C1 回归：renderMemoryHistory 脱敏敏感串并按多重集比对重复行，桥接工具输出 frozenNote', async () => {
  const secretValue = ['sk', 'proj', 'AbCdEf1234567890XyZ'].join('-');
  const pem = '-----BEGIN RSA PRIVATE KEY-----';
  const base = { scope: 'bot' as const, owner: 'b1', actor: 'b1', source: 'tool', conversationId: null };
  const rendered = renderMemoryHistory([
    { id: 1, ts: Date.now(), op: 'add', before: '', after: `key=${secretValue}`, ...base },
    { id: 2, ts: Date.now(), op: 'add', before: '', after: pem, ...base },
    { id: 3, ts: Date.now(), op: 'add', before: '重复行', after: '重复行\n§\n重复行', ...base },
  ]);
  assert.doesNotMatch(rendered, new RegExp(secretValue));
  assert.match(rendered, /\[已脱敏\]/);
  assert.doesNotMatch(rendered, /BEGIN RSA PRIVATE KEY/);
  assert.match(rendered, /#3 .*\+ 重复行/);
  assert.doesNotMatch(rendered, /只调整了顺序或空白/);

  const services = {
    memory: platform.memory,
    memoryConfig: () => ({ injection: 'frozen' }),
    lastUserMessage: async () => '',
  } as unknown as import('../src/runtime/services.js').PluginServices;
  const bridgedAdd = await runMemoryTool(services, botConfig(), conversation.id, { action: 'add', content: '桥接冻结提示' });
  assert.ok(!bridgedAdd.isError, bridgedAdd.text);
  assert.match(bridgedAdd.text, /本会话提示词要到下次重置或压缩才更新/);
});
