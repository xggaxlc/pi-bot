/**
 * T-b / G-2：一个 Bot 的工作目录只有一条规则 —— 挂了工作目录就用它，**否则用自己的 home**。
 *
 * 以前 `resolveCwd` 在没挂工作目录时取 `listWorkspaces()[0]`，注释写的却是「用它自己的 home」（store.ts）。
 * 也就是说：建出第一个工作目录，所有没挂工作目录的 Bot 就悄悄搬进了那个目录 —— 会话 cwd、它读到的 AGENTS.md、
 * 审批判断「目录内/外」的根、`send_file` 的根**一起**变了；默认 `standard` 策略里 `fs.write.inside: allow`，
 * 所以别的 Bot 的仓库一度可以不经审批直接改（09 §1 G-2）。
 *
 * 这个文件按 a–d 锁住四件事，外加 T-b 的 cwd 行一致性：
 *   a. 没挂工作目录 → 自己的 home；
 *   b. 建了第一个工作目录之后，没挂工作目录的 Bot 解析结果**不变**（G-2 的回归点）；
 *   c. 挂了工作目录 → 用那份工作目录；
 *   d. 审批根与 `send_file` 根与解析结果一致（工作区外的写要审批 / 投递要拒）；
 *   e. instructions 的「当前工作目录」行 == 会话真实 cwd；换了工作目录时两者在**下一轮**一起变。
 *
 * 顺序：a 与 b 都跑在「第一个工作目录已经存在」之后（建工作目录是文件级的顶级代码，先于用例执行）；
 * 区别是 b 额外断言列表非空，免得「因为一个工作目录都没有所以碰巧缃过」。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

// 数据目录必须在 `src/config.ts` 第一次被 import 前就绪（同 `approvals.test.ts` 的做法）。
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-resolve-cwd-'));
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-resolve-cwd-repo-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { platform } = await import('../src/server.js');
const { PATHS, botHome } = await import('../src/config.js');
const { AgentDoc } = await import('@earendil-works/pi-durable');
const { conversationIdOf } = await import('../src/runtime/ids.js');

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
  fs.rmSync(work, { recursive: true, force: true });
});

const cwdOf = (botId: string): string => platform.store.resolveCwd(platform.store.requireBot(botId));

/** 会话文档里真正生效的值：`pi.agent.cwd` 与 `pi.agent.instructions`（`applyThread` / `configure` 写进去的）。 */
const agentDocOf = async (conversationId: string): Promise<{ cwd?: string; instructions?: string } | undefined> =>
  platform.harnessInstance.snapshot(AgentDoc, conversationIdOf(conversationId), BACKGROUND_CONTEXT);

// 第一个 Bot：永远不挂工作目录。
const botAnon = platform.store.createBot({ name: '没挂工作目录' });

// 第一个工作目录：只挂给后面的 Bot，绝不挂给 botAnon。它比测试用例先建好，所以 a 与 b 都跑在「它已存在」之后。
const repo = fs.mkdtempSync(path.join(work, 'repo-'));
const workspace = platform.store.createWorkspace({ name: '别人家的仓库', path: repo });

test('a. 没挂工作目录的 Bot 用自己的 home', () => {
  assert.equal(cwdOf(botAnon.id), botHome(botAnon.id));
  assert.ok(fs.existsSync(botHome(botAnon.id)), 'home 目录被建出来（工具要以它为根）');
});

test('b. 建了第一个工作目录后，没挂工作目录的 Bot 解析结果不变（G-2 回归点）', () => {
  assert.equal(platform.store.listWorkspaces().length, 1, '前提：现在有第一个工作目录了');
  assert.equal(cwdOf(botAnon.id), botHome(botAnon.id), '还是自己的 home');
  assert.notEqual(cwdOf(botAnon.id), workspace.path, '不能借走别人的工作目录');
  assert.notEqual(cwdOf(botAnon.id), PATHS.data, '也不是数据目录');
});

test('c. 挂了工作目录的 Bot 用那份工作目录', () => {
  const mounted = platform.store.createBot({ name: '挂了工作目录', workspace: workspace.id });
  assert.equal(cwdOf(mounted.id), workspace.path);

  // 挂了一个不存在 / 已失效的工作目录 id：退回自己的 home（这条行为没变，一起锁住）。
  const dangling = platform.store.createBot({ name: '挂了假工作目录', workspace: 'no-such-workspace' });
  assert.equal(cwdOf(dangling.id), botHome(dangling.id));
});

test('d. 审批根与 send_file 根都跟着 resolveCwd 走', async () => {
  const conversation = await platform.ensureDmThread(botAnon.id);
  const conversationId = String(conversation.id);
  const root = cwdOf(botAnon.id);

  // 审批：改别人仓库里的文件是「工作区外」（以前根被借成那份仓库，这里会判成 inside → 默认策略直接放行）。
  const borrowed = path.join(workspace.path, 'borrowed.txt');
  const outside = await platform.approvals.evaluateCall({
    conversationId,
    taskId: '',
    tool: 'write',
    args: { path: borrowed },
  });
  assert.equal(outside.capability, 'fs.write.outside', outside.reason);
  assert.match(outside.reason, /工作区外/);
  assert.notEqual(outside.decision, 'allow', '默认策略下工作区外的写不该直接放行');

  // 审批：自己 home 下的文件是「工作区内」，reason 里的绝对路径要落在 root 里。
  const inside = await platform.approvals.evaluateCall({
    conversationId,
    taskId: '',
    tool: 'write',
    args: { path: 'notes.txt' },
  });
  assert.equal(inside.capability, 'fs.write.inside', inside.reason);
  assert.ok(inside.reason.includes(path.join(root, 'notes.txt')), inside.reason);

  // send_file：同一个根，工作区外的文件直接拒。
  fs.writeFileSync(borrowed, 'not yours\n');
  const denied = await platform.sendFile({ botId: botAnon.id, conversationId, rawPath: borrowed });
  assert.equal(denied.ok, false);
  assert.equal(denied.code, 'outside_root', denied.message);

  // send_file：自己 home 里的文件可以投递，说明根就是 resolveCwd 的结果，不是「投不了」。
  const own = path.join(root, 'report.txt');
  fs.writeFileSync(own, 'hello\n');
  const sent = await platform.sendFile({ botId: botAnon.id, conversationId, rawPath: own });
  assert.equal(sent.ok, true, sent.message);
});

test('e. instructions 的 cwd 行 == 会话真实 cwd，改工作目录时两者一起换', async () => {
  const late = platform.store.createBot({ name: '先建会话后挂目录' });
  const dm = await platform.ensureDmThread(late.id);
  const conversationId = String(dm.id);

  const before = await agentDocOf(conversationId);
  assert.equal(before?.cwd, botHome(late.id), '会话建在它自己的 home 里');
  assert.ok(
    String(before?.instructions).includes(`当前工作目录：${before?.cwd}`),
    '提示词里的目录就是它真正在的目录（以前 instructions 会重算成别的工作目录）',
  );

  // 挂上工作目录：下一次运行开始（`ensureAgentChange`，用户发消息 / 拿 DM 都会走到）才生效，
  // 而不是中途换掉正在跑的那一轮。
  platform.store.saveBot({ ...platform.store.requireBot(late.id), workspace: workspace.id });
  await platform.threadService.ensureAgentChange(conversationId);

  const updated = await agentDocOf(conversationId);
  assert.equal(updated?.cwd, workspace.path, '会话 cwd 跟着换');
  assert.ok(String(updated?.instructions).includes(`当前工作目录：${workspace.path}`), '提示词同一轮一起换');
  assert.ok(
    !String(updated?.instructions).includes(`当前工作目录：${botHome(late.id)}`),
    '旧目录不再出现在提示词里',
  );

  // 又挂了别人的工作目录，没挂工作目录的 Bot 自始至终没被影响（G-2 最后再确认一次）。
  assert.equal(cwdOf(botAnon.id), botHome(botAnon.id));
});
