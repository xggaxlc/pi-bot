/**
 * `share_workspace` 接在**真平台**上的行为（单元层用假 harness，这里补三件只有真链路才看得出来的事）：
 *
 * 1. **被拒的调用不能顺手造会话**：早期实现为了「比对这是不是主对话」调 `ensureDmThread()`，于是任务会话 /
 *    分身会话里被拒的一次调用会先给这个 Bot 建出一个空主对话（threads 0 → 1，用户侧栏凭空多一条）。
 *    判据就是 `listThreads(botId).length` 在被拒前后都是 0。
 * 2. **真 DM 上写得出来**：改成「只读会话文档判 `kind === 'dm'`」以后，必须证明真平台里新建的 DM 有这份文档
 *    （否则卡片在主对话里也写不出，只会得到一句「只能在主对话里发」）。
 * 3. **算未读**：DM 里只有一条工作区卡片时，`dmActivities()` 的 `recentSeqs` 必须包含它 —— 否则 Bot 发了卡，
 *    用户当时在别的会话，侧栏既不亮也没有 `activity` 事件，那张卡要等用户自己翻回去才被发现。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-workspace-share-platform-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';
// 干净的模型目录：这些用例不碰模型，不希望「没有可用模型」的提示插进来。
process.env.PI_MODELS_PATH = path.join(data, 'models.json');
fs.writeFileSync(process.env.PI_MODELS_PATH, JSON.stringify({ providers: {} }));

const { platform } = await import('../src/server.js');

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

/** 分享出去的目录：真存在，本机环境才通过 `inspectLocalDirectory`。 */
const workDir = fs.mkdtempSync(path.join(data, 'work-'));
fs.mkdirSync(path.join(workDir, 'src'), { recursive: true });

test('负对照：任务会话被拒以后，这个 Bot 仍然没有任何会话（threads 0 → 0）', async () => {
  const bot = platform.store.createBot({ name: '无主对话的 Bot' });
  assert.equal((await platform.listThreads(bot.id)).length, 0, '前置：新 Bot 本来没有会话');

  const result = await platform.shareWorkspace({
    fromBotId: bot.id,
    // 形状与真任务会话一致（`task:<taskId>`），但不预先建会话：被拒的路径不该建任何东西。
    conversationId: `task:t-${bot.id}`,
    path: workDir,
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'bad_session');
  assert.match(result.message, /主对话/);
  // 这条就是 0 → 1 那个 bug 的判据：旧实现会先 ensureDmThread 再拒绝。
  assert.equal((await platform.listThreads(bot.id)).length, 0, '被拒的一次调用不该建出空主对话');
});

test('主对话里写出卡片：真 DM 有会话文档，条目投影成 workspace-card 并计入未读', async () => {
  const bot = platform.store.createBot({ name: '带主对话的 Bot' });
  const dm = await platform.ensureDmThread(bot.id);

  const result = await platform.shareWorkspace({
    fromBotId: bot.id,
    conversationId: String(dm.id),
    path: workDir,
    note: '改完的分支在这个目录',
  });
  assert.equal(result.ok, true, `真 DM 上必须写得出来（否则说明会话文档判定过严）：${result.message}`);
  assert.equal(result.code, 'written');

  // 未读口径（C）：这条卡片是「Bot 主动交付的一句入口」，与 bot-file / secret-request 同一类。
  const rows = await platform.dmActivities();
  const row = rows.find((item) => item.botId === bot.id);
  assert.ok(row, '这个 Bot 必须有未读行');
  assert.equal(row.recentSeqs.length, 1, `工作区卡片要算未读，实际 recentSeqs=${JSON.stringify(row.recentSeqs)}`);
  assert.equal(row.latestSeq, row.recentSeqs[0]);
});
