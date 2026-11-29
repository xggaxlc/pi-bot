/**
 * P-c / T-j（D134 + D168）：DM 的提示词不再常驻近期工单摘要，改成**按需拉取**；同伴 / 机器 / MCP 只在冻结点读。
 *
 * 这个文件锁六件事：
 *   1. DM 的 instructions 里没有近期工单列表（`## 近期工单`、工单 id、标题都不出现），只有那句写死的入口；
 *   2. 按需路径真能拿到同样的信息：同一个 DM 里调 `list_tasks` / `get_task`，5 张工单的 id、标题、状态、结论都在；
 *   3. 没有近期工单时按需路径回空、不报错；
 *   4. 热路径（`ensureAgentChange`）不读四个易变来源：新建 Bot、完成工单、改 `environments.yaml`、加 MCP server
 *      都不改已冻结的 instructions（spy 同伴名单 0 次 + 源码闸门：那三个函数只出现在 `liveFacts` 里）；
 *   5. 改 workspace 时**只有 cwd 那一行**变（同一轮里机器 / MCP 都变过，证明没顺手重算）；
 *   6. 旧版冻结下来的提示词（带摘要、`frozenAt` 为 0）会在下一次运行开始重算一次，摘要消失。
 *
 * 为什么不是「DM 里少一段」而是「按需拿得到」：P-c 的硬约束是不许靠删能力换预算。摘要必须换到一条模型能自己
 * 触发的路径上，所以 2 / 3 两个用例断言的是**工具真的把答案交回去**，不是提示词里换个说法。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

// 数据目录要在 `src/config.ts` 第一次被 import 之前就绪（同 `resolve-cwd.test.ts`）。
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-prompt-stability-'));
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-prompt-stability-work-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { platform } = await import('../src/server.js');
const { recentWorkDigest } = await import('../src/runtime/recent-work-digest.js');
const { PATHS } = await import('../src/config.js');
const { conversationIdOf } = await import('../src/runtime/ids.js');
const { AppThread } = await import('../src/runtime/docs.js');
const { saveEnvironments } = await import('../src/domain/environments.js');
const { AgentDoc, configure } = await import('@earendil-works/pi-durable');

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
  fs.rmSync(work, { recursive: true, force: true });
});

const ctx = BACKGROUND_CONTEXT;
const noModel = { provider: 'nope', modelId: 'nope' };

type AgentSnapshot = { cwd?: string; instructions?: string };
const agentDocOf = (conversationId: string): Promise<AgentSnapshot | undefined> =>
  platform.harnessInstance.snapshot(AgentDoc, conversationIdOf(conversationId), ctx);

/** `bot-comm` 上真正注册的那个工具（不是测试里另造一份），`api` 只给会话 id。 */
function botCommTool(name: string): {
  execute: (
    args: unknown,
    api: unknown,
    context: unknown,
  ) => Promise<{ output: { text: string }[]; isError?: boolean; details?: { count?: number } }>;
} {
  const extensions = (platform as unknown as { extensions: Map<string, { tools?: { name: string }[] }> }).extensions;
  const found = (extensions.get('bot-comm')?.tools ?? []).find((candidate) => candidate.name === name);
  assert.ok(found, `${name} 要常驻（P-d 之前它在第一档）`);
  return found as unknown as ReturnType<typeof botCommTool>;
}

/** 一张已终态的工单，形状与 `db.upsertTask` 收到的行一致（`result` 100 字，和规格的夹具同量级）。 */
function insertCompletedTask(input: {
  id: string;
  title: string;
  executorBotId: string;
  ownerBotId: string;
  dmConversationId: string;
  at?: number;
}): void {
  const at = input.at ?? Date.now();
  platform.db.upsertTask({
    id: input.id,
    title: input.title,
    spec: `${input.title} 的规格正文不该进 DM 提示词`,
    priority: 'normal',
    status: 'completed',
    fromBotId: input.ownerBotId,
    fromConversationId: input.dmConversationId,
    toBotId: input.executorBotId,
    conversationId: input.dmConversationId,
    taskConversationId: `session-${input.id}`,
    runtimeTaskId: null,
    depth: 1,
    progress: '已完成',
    result: `结论：${input.title} 已经完成，索引重建用了两分钟，回滚点留在上一个 tag，验收用例全部通过，后续只需要观察一轮。`,
    error: '',
    createdAt: at,
    updatedAt: at,
    completedAt: at,
  });
}

// ①②③ 的夹具：一个 Bot、五张已终态工单。
const digestBot = platform.store.createBot({ name: '摘要走了', model: noModel });
const digestDm = String((await platform.ensureDmThread(digestBot.id)).id);
const digestTitles = ['重建索引', '修网关超时', '补迁移说明', '跑一遍验收', '整理回执'];
for (const [index, title] of digestTitles.entries()) {
  insertCompletedTask({
    id: `tdigest${index + 1}`,
    title,
    executorBotId: digestBot.id,
    ownerBotId: platform.store.listBots().find((bot) => bot.id !== digestBot.id)!.id,
    dmConversationId: digestDm,
    at: Date.now() - (5 - index) * 60_000,
  });
}

// ⑤ 的夹具：在任何 machines / MCP server 存在**之前**就建好，所以它的冻结块里没有它们。
const cwdBot = platform.store.createBot({ name: '只改目录', model: noModel });
const cwdDm = String((await platform.ensureDmThread(cwdBot.id)).id);

// ① DM 提示词里不再常驻近期工单摘要
test('DM 的 instructions 里没有近期工单列表，只有按需拉取的那句入口', async () => {
  const instructions = String((await agentDocOf(digestDm))?.instructions);
  // 旧版把 `kernel/recent-work` 的标题 + 每行 `#id | 标题 | 状态 | 结论` 拼进来。
  assert.equal(instructions.includes('近期任务'), false, '摘要标题不再出现');
  for (const id of ['#tdigest1', '#tdigest2', '#tdigest3', '#tdigest4', '#tdigest5']) {
    assert.equal(instructions.includes(id), false, `${id} 不在提示词里`);
  }
  for (const title of digestTitles) assert.equal(instructions.includes(title), false, `标题「${title}」不在提示词里`);

  // 入口句写死、不带条数、不带标题（规格：不超过 40 个汉字）。
  const hint = '问近期工作先 list_tasks，要细节再 get_task。';
  assert.ok(instructions.includes(hint), 'DM 提示词里有按需路径的入口');
  assert.ok(hint.length <= 40, `入口句 ${hint.length} 字符，规格上限 40`);
  assert.equal(instructions.split(hint).length - 1, 1, '只出现一次');

  // 收益的口径（PR 里报的数就是这个）：旧版会追加的那一段有多长，现在就是省下的量。
  const legacy = recentWorkDigest(platform.db.db, digestBot.id);
  assert.ok(legacy.startsWith('## 近期任务'), '旧格式的摘要仍保留（迁到 runtime，08-spec 明确不删这个函数，仍无生产调用点，格式不变）');
  assert.ok(legacy.length > 400, `5 张工单的摘要 ${legacy.length} 字符，够大到值得搬走`);
  console.log(
    `# P-c 收益（test/prompt-stability）：instructions ${instructions.length} 字符，旧版会再拼 ${legacy.length + 1} 字符`,
  );
});

// ② 按需路径拿得到同样的信息
test('按需路径：list_tasks 列出这 5 张工单，get_task 给出结论', async () => {
  const listTasks = botCommTool('list_tasks');
  const api = { conversationId: conversationIdOf(digestDm) };
  const listed = await listTasks.execute({}, api, ctx);
  const text = listed.output.map((part) => part.text).join('\n');
  assert.equal(listed.isError, undefined, '不报错');
  assert.equal(listed.details?.count, digestTitles.length, `条数对得上：${digestTitles.length} 张`);
  assert.equal(text.split('\n').filter((line) => line.startsWith('#tdigest')).length, digestTitles.length, '正文里就是这 5 行');
  for (const [index, title] of digestTitles.entries()) {
    assert.ok(text.includes(`#tdigest${index + 1}`), `list_tasks 里有 #tdigest${index + 1}`);
    assert.ok(text.includes(title), `list_tasks 里有标题「${title}」`);
  }
  assert.ok(text.includes('[completed]'), '状态也在');

  const getTask = botCommTool('get_task');
  const one = await getTask.execute({ taskId: 'tdigest3' }, api, ctx);
  const detail = one.output.map((part) => part.text).join('\n');
  assert.ok(detail.includes('补迁移说明'), 'get_task 里有标题');
  assert.ok(detail.includes('索引重建用了两分钟'), 'get_task 里有旧摘要给不了的那段结论正文');
});

// ③ 没有近期工单时：回空、不报错、不编
test('没有近期工单时按需路径回空，不报错也不编一个出来', async () => {
  const fresh = platform.store.createBot({ name: '干净的', model: noModel });
  const dm = String((await platform.ensureDmThread(fresh.id)).id);
  const listTasks = botCommTool('list_tasks');
  const result = await listTasks.execute({}, { conversationId: conversationIdOf(dm) }, ctx);
  assert.equal(result.isError, undefined, '空结果不是错误');
  assert.equal(result.output.map((part) => part.text).join('\n'), '(没有任务)');
});

// ④ 热路径不读易变来源
test('热路径不读同伴 / 机器 / MCP：新建 Bot、完成工单、改环境都不改已冻结的提示词', async () => {
  const bot = platform.store.createBot({ name: '冻结的', model: noModel });
  const dm = String((await platform.ensureDmThread(bot.id)).id);
  const before = String((await agentDocOf(dm))?.instructions);
  const owner = platform.store.listBots().find((candidate) => candidate.id !== bot.id)!;

  // 四件事都在「同一次运行之间」发生：新同伴、完成一张工单、多一台机器、多一个 MCP server。
  const latePeer = platform.store.createBot({ name: '后来的同伴', model: noModel });
  insertCompletedTask({
    id: 'tstability1',
    title: '稳定性夹具工单',
    executorBotId: bot.id,
    ownerBotId: owner.id,
    dmConversationId: dm,
  });
  saveEnvironments({
    'stable-box': {
      id: 'stable-box',
      name: '冻结测试机',
      description: '',
      host: '10.1.2.3',
      port: 22,
      user: 'ops',
      cwd: '/srv/app',
    },
  });
  fs.writeFileSync(PATHS.mcp, JSON.stringify({ mcpServers: { 'stable-mcp': { command: 'true' } } }));

  // 不直接数 `store.listBots()`：后台任务（备份 / uploads GC / 迁移）也会调它，数出来的不是热路径的账。
  // 真正要钉的是「热路径没进 liveFacts」——它是这三个来源的唯一入口，下面另有一条源码闸门。
  const service = platform.threadService as unknown as { liveFacts: (bot: unknown) => unknown };
  const realLiveFacts = service.liveFacts;
  let liveFactsCalls = 0;
  service.liveFacts = function countingLiveFacts(this: unknown, bot: unknown) {
    liveFactsCalls += 1;
    return realLiveFacts.call(this, bot);
  };
  let changed: boolean;
  try {
    changed = await platform.threadService.ensureAgentChange(dm);
  } finally {
    service.liveFacts = realLiveFacts;
  }

  assert.equal(changed, false, '没有重算，也没有多写一次 commit');
  assert.equal(liveFactsCalls, 0, '热路径没读同伴 / 机器 / MCP（liveFacts 0 次）');
  assert.equal(String((await agentDocOf(dm))?.instructions), before, 'instructions 逐字相同');

  // 对照：冻结点（reset / 压缩 / 改 Bot 设置都走这条路）才会把上面四件事读进来。没有这条对照，
  // 上面「一样」也可能是因为 fixtures 压根没生效。
  await platform.threadService.refreshMemory(dm);
  const after = String((await agentDocOf(dm))?.instructions);
  assert.notEqual(after, before, '冻结点会重算');
  assert.ok(after.includes(latePeer.id), '新同伴在冻结点后出现');
  assert.ok(after.includes('stable-box'), '机器清单在冻结点后出现');
  // 冻结点只写入已配置的 MCP 服务名（具体工具 schema 仍全部 deferred，靠 tool_search 发现）。
  assert.ok(after.includes('stable-mcp'), '已配置的 MCP 服务名在冻结点后出现');
  assert.equal(after.includes('mcp_stable-mcp_'), false, '具体 MCP 工具不进提示词');
});

// ⑤ 改 workspace 只动 cwd 那一行
test('改 workspace 只改 cwd 行，不顺手重算机器 / MCP / 同伴', async () => {
  const repo = fs.mkdtempSync(path.join(work, 'repo-'));
  const workspace = platform.store.createWorkspace({ name: '新目录', path: repo });
  const before = await agentDocOf(cwdDm);
  const oldCwd = String(before?.cwd);
  assert.equal(oldCwd === workspace.path, false, '换的是一个真不一样的目录');

  platform.store.saveBot({ ...platform.store.requireBot(cwdBot.id), workspace: workspace.id });
  assert.equal(await platform.threadService.ensureAgentChange(cwdDm), true, 'cwd 变了就要写一次');

  const after = await agentDocOf(cwdDm);
  assert.equal(after?.cwd, workspace.path, '会话 cwd 跟着换');
  const expected = String(before?.instructions).replace(`当前工作目录：${oldCwd}`, `当前工作目录：${workspace.path}`);
  assert.equal(String(after?.instructions), expected, '除 cwd 行外逐字相同（被冻结的机器 / MCP 没有被重读）');
});

// ⑥ 旧版冻结下来的提示词在下一次运行开始重算一次
test('旧版冻结的 DM 提示词（带摘要、frozenAt=0）在下一次运行开始重算，摘要消失', async () => {
  const bot = platform.store.createBot({ name: '老会话', model: noModel });
  const dm = String((await platform.ensureDmThread(bot.id)).id);
  const owner = platform.store.listBots().find((candidate) => candidate.id !== bot.id)!;
  insertCompletedTask({
    id: 'tlegacy1',
    title: '旧版留下的工单',
    executorBotId: bot.id,
    ownerBotId: owner.id,
    dmConversationId: dm,
  });

  // 装成旧版写下的样子：instructions 里多一段摘要，thread doc 上没有冻结记录。
  const legacy = recentWorkDigest(platform.db.db, bot.id);
  const staleInstructions = `${String((await agentDocOf(dm))?.instructions)}\n${legacy}`;
  await platform.harnessInstance.commit(async (tx) => {
    await configure(tx, conversationIdOf(dm), { instructions: staleInstructions });
    const doc = await tx.doc(AppThread, conversationIdOf(dm));
    doc.frozenAt = 0;
    doc.frozenPeers = '';
    doc.frozenRemote = '';
    doc.frozenMcp = '';
  }, ctx);

  assert.equal(await platform.threadService.ensureAgentChange(dm), true, '升级后第一次运行开始就重算');
  const migrated = String((await agentDocOf(dm))?.instructions);
  assert.equal(migrated.includes('## 近期任务'), false, '摘要没了');
  assert.equal(migrated.includes('#tlegacy1'), false, '工单 id 也没了');
  assert.ok(migrated.includes('问近期工作先 list_tasks'), '入口句进来了');
  const doc = await platform.harnessInstance.snapshot(AppThread, conversationIdOf(dm), ctx);
  assert.ok((doc?.frozenAt ?? 0) > 0, '冻结记录写回去了，下次不再重算');
});

// ⑦ 源码闸门：易变来源只允许在一个函数里读
test('源码闸门：ensureAgentChange 那段里不出现易变来源', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const source = fs.readFileSync(path.join(here, '../src/runtime/threads.ts'), 'utf8');
  assert.equal(source.includes('recentWorkDigest'), false, 'threads.ts 不再接摘要（D134）');

  const start = source.indexOf('async ensureAgentChange(');
  assert.ok(start > 0, 'ensureAgentChange 还在');
  const end = source.indexOf('\n  }\n', start);
  assert.ok(end > start, '切得出方法体');
  const hotPath = source.slice(start, end);
  for (const name of ['listBots', 'loadEnvironments', 'loadMcpConfig', 'listMcpServersStatus', 'recentWorkDigest']) {
    assert.equal(hotPath.includes(name), false, `热路径不读 ${name}（D168）`);
  }
  // 唯一允许的例外：升级后第一次跑，旧会话没有冻结记录，读一次 live 值把记录补上，之后不再读。
  assert.equal(hotPath.split('this.liveFacts(').length - 1, 1, '热路径只允许一次 liveFacts（迁移）');

  const liveStart = source.indexOf('private liveFacts(');
  assert.ok(liveStart > 0, 'liveFacts 是易变来源的唯一入口');
  const liveBody = source.slice(liveStart, source.indexOf('\n  }\n', liveStart));
  for (const call of ['listBots', 'loadEnvironments', 'loadMcpConfig']) {
    assert.ok(liveBody.includes(call), `${call} 在 liveFacts 里读`);
  }
  assert.ok(source.includes('renderMcpServersPrompt'), 'MCP 服务名摘要经冻结渲染入口接入');
});
