/**
 * 一个 Bot 的工作区只有一条规则：**永远是它自己的私有目录** `bots/<id>/home`。
 *
 * 以前 `bot.yaml` 的 `workspace` 能把 cwd 借到外部仓库上去（`resolveCwd` 按 id / 路径解析工作目录），于是同一份
 * `bot.yaml` 同时决定会话 cwd、提示词的「当前工作目录」行、审批根（`fs.write.inside|outside`）和 `send_file` 根。
 * 工作目录注册表下线后，这四处**一起**固定在 home，一个遗留的 `workspace:` 值不能再改动其中任何一个。
 *
 * 这个文件锁住：
 *   a. 没挂任何东西 → 自己的 home；
 *   b. `bot.yaml` 里写着遗留 `workspace`（指向一个真存在的外部仓库）→ 仍然是 home（本改动的核心回归点）；
 *   c. `createBot` 传 `workspace` 也不再能挂上（字段已不存在，值被忽略）；
 *   d. 审批根与 `send_file` 根与 `resolveCwd` 一致：外部仓库是「工作区外」，自己的 home 才是「工作区内」；
 *   e. instructions 的「当前工作目录」行 == 会话真实 cwd，且**换不了**（写回 `workspace` 也不变）。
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
const { botHome } = await import('../src/config.js');
const { AgentDoc } = await import('@earendil-works/pi-durable');
const { conversationIdOf } = await import('../src/domain/conversation-id.js');
const { writeYaml } = await import('../src/util/files.js');

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
  fs.rmSync(work, { recursive: true, force: true });
});

const cwdOf = (botId: string): string => platform.store.resolveCwd(platform.store.requireBot(botId));

/** 会话文档里真正生效的值：`pi.agent.cwd` 与 `pi.agent.instructions`（`applyThread` / `configure` 写进去的）。 */
const agentDocOf = async (conversationId: string): Promise<{ cwd?: string; instructions?: string } | undefined> =>
  platform.harnessInstance.snapshot(AgentDoc, conversationIdOf(conversationId), BACKGROUND_CONTEXT);

// 一个真实存在的「外部仓库」：就摆在数据目录外面，谁都不许把它当成 cwd。
const repo = fs.mkdtempSync(path.join(work, 'repo-'));

const botAnon = platform.store.createBot({ name: '普通 Bot' });

/** 直接把 `workspace` 写进 `bot.yaml`（模拟升级前留下的数据；运行时不再消费这个键）。 */
function writeLegacyWorkspace(botId: string, value: string | null): void {
  const file = path.join(data, 'bots', botId, 'bot.yaml');
  const raw = fs.readFileSync(file, 'utf-8');
  const next = /^workspace:.*$/m.test(raw)
    ? raw.replace(/^workspace:.*$/m, `workspace: ${value === null ? 'null' : JSON.stringify(value)}`)
    : `${raw}${raw.endsWith('\n') ? '' : '\n'}workspace: ${value === null ? 'null' : JSON.stringify(value)}\n`;
  fs.writeFileSync(file, next, 'utf-8');
}

test('a. 没有 workspace 的 Bot 用自己的 home', () => {
  assert.equal(cwdOf(botAnon.id), botHome(botAnon.id));
  assert.ok(fs.existsSync(botHome(botAnon.id)), 'home 目录被建出来（工具要以它为根）');
});

test('b. bot.yaml 里遗留的 workspace 指向真实外部仓库，cwd 仍然是 home', () => {
  writeLegacyWorkspace(botAnon.id, repo);
  // 读一遍原始文件，确认夹具真的写进去了（否则这条用例会「因为没挂」而假绿）。
  const raw = fs.readFileSync(path.join(data, 'bots', botAnon.id, 'bot.yaml'), 'utf-8');
  assert.match(raw, /^workspace: /m, '前提：bot.yaml 里确实有这个遗留键');
  assert.ok(fs.existsSync(repo), '前提：外部目录真的存在，解析得出来也不算数');

  assert.equal(cwdOf(botAnon.id), botHome(botAnon.id), '遗留 workspace 不再能改 cwd');
  assert.notEqual(cwdOf(botAnon.id), repo);
});

test('c. createBot 传 workspace 也挂不上（字段已下线）', () => {
  const legacyInput = { name: '想挂外部目录', workspace: repo } as unknown as { name: string };
  const bot = platform.store.createBot(legacyInput);
  assert.equal(cwdOf(bot.id), botHome(bot.id));
  const raw = fs.readFileSync(path.join(data, 'bots', bot.id, 'bot.yaml'), 'utf-8');
  assert.ok(!/^workspace:/m.test(raw), 'bot.yaml 不该再有 workspace 键');
});

test('d. 审批根与 send_file 根都跟着 resolveCwd 走（外部仓库算工作区外）', async () => {
  const conversation = await platform.ensureDmThread(botAnon.id);
  const conversationId = String(conversation.id);
  const root = cwdOf(botAnon.id);

  const borrowed = path.join(repo, 'borrowed.txt');
  const outside = await platform.approvals.evaluateCall({
    conversationId,
    taskId: '',
    tool: 'write',
    args: { path: borrowed },
  });
  assert.equal(outside.capability, 'fs.write.outside', outside.reason);
  assert.match(outside.reason, /工作区外/);
  assert.notEqual(outside.decision, 'allow', '默认策略下工作区外的写不该直接放行');

  const inside = await platform.approvals.evaluateCall({
    conversationId,
    taskId: '',
    tool: 'write',
    args: { path: 'notes.txt' },
  });
  assert.equal(inside.capability, 'fs.write.inside', inside.reason);
  assert.ok(inside.reason.includes(path.join(root, 'notes.txt')), inside.reason);

  fs.writeFileSync(borrowed, 'not yours\n');
  const denied = await platform.sendFile({ botId: botAnon.id, conversationId, rawPath: borrowed });
  assert.equal(denied.ok, false);
  assert.equal(denied.code, 'outside_root', denied.message);

  const own = path.join(root, 'report.txt');
  fs.writeFileSync(own, 'hello\n');
  const sent = await platform.sendFile({ botId: botAnon.id, conversationId, rawPath: own });
  assert.equal(sent.ok, true, sent.message);
});

test('e. instructions 的 cwd 行 == 会话真实 cwd，写回 workspace 也不会变', async () => {
  const late = platform.store.createBot({ name: '先建会话后写旧值' });
  const dm = await platform.ensureDmThread(late.id);
  const conversationId = String(dm.id);

  const before = await agentDocOf(conversationId);
  assert.equal(before?.cwd, botHome(late.id), '会话建在它自己的 home 里');
  assert.ok(
    String(before?.instructions).includes(`当前工作目录：${before?.cwd}`),
    '提示词里的目录就是它真正在的目录',
  );

  // 老数据（或有人手改）把 workspace 写回去：下一轮热重载也不许把 cwd 挪走。
  writeLegacyWorkspace(late.id, repo);
  await platform.threadService.ensureAgentChange(conversationId);

  const updated = await agentDocOf(conversationId);
  assert.equal(updated?.cwd, botHome(late.id), 'cwd 不跟着遗留 workspace 变');
  assert.ok(String(updated?.instructions).includes(`当前工作目录：${botHome(late.id)}`), '提示词同一轮也不变');
  assert.ok(!String(updated?.instructions).includes(`当前工作目录：${repo}`), '外部目录不会出现在提示词里');
});
