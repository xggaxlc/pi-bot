/**
 * `bot.yaml` 的 `workspace` 存的是工作目录 **id**（`<data>/workspaces/<id>.yaml`）。生产上 9 个 Bot 被手写成了
 * **目录路径**，`getWorkspace()` 查不到 → 它们一直在自己的 home 里跑：没读到仓库的 `AGENTS.md`，审批根与
 * `send_file` 根也都是 home。这个文件锁住三件事：
 *
 *   a. 值是 id → 用它（正常路径）；
 *   b. 值是路径（尾斜杠 / 软链）→ 按 realpath 匹配到那份工作目录，**不退回 home**（本 bug 的修复点）；
 *   c. 值是路径但没有任何工作目录指向它 → 退回自己的 home，且同一 Bot 只 warn 一次；
 *   d. 值为空 / null → 自己的 home（G-2 行为不变，回归）；
 *   e. 写入侧：非法值 → 400 且库里不落坏值；路径 → 存成 id；历史坏值原样传回不算错。
 *
 * `resolveCwd` 的四个消费者（会话 cwd / instructions 行 / 审批根 / `send_file` 根）都由它决定，
 * 一致性回归在 `test/resolve-cwd.test.ts`；这里只管解析规则本身。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

// 数据目录必须在 `src/config.ts` 第一次被 import 前就绪（同 `resolve-cwd.test.ts`）。
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-workspace-resolve-'));
const repos = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-workspace-resolve-repos-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const { botHome } = await import('../src/config.js');
const { resetWorkspaceRefWarnings } = await import('../src/domain/store.js');
const { buildWorkspaceConfig } = await import('../src/domain/workspaces.js');

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
  fs.rmSync(repos, { recursive: true, force: true });
});

const cwdOf = (botId: string): string => platform.store.resolveCwd(platform.store.requireBot(botId));

/**
 * `log.warn` 写 stderr（`src/log.ts`），所以抓 stderr 就能数出「warn 了几次」。
 * 只用于同步调用 —— 用例里被包住的都是 `resolveCwd`。
 */
function captureWarnings<T>(fn: () => T): { result: T; lines: string[] } {
  const lines: string[] = [];
  const stderr = process.stderr as unknown as { write: (chunk: unknown) => boolean };
  const original = process.stderr.write.bind(process.stderr);
  stderr.write = (chunk: unknown): boolean => {
    lines.push(String(chunk));
    return true;
  };
  try {
    return { result: fn(), lines };
  } finally {
    stderr.write = original;
  }
}

const repoA = fs.mkdtempSync(path.join(repos, 'repo-a-'));
const repoB = fs.mkdtempSync(path.join(repos, 'repo-b-'));
// 软链：两条路径同一份目录，解析要按 realpath 判等（生产上的数据目录就在用户 home 下，软链很常见）。
const linkB = path.join(repos, 'link-to-b');
fs.symlinkSync(repoB, linkB, 'dir');

const wsA = platform.store.createWorkspace({ name: 'Repo A', path: repoA });
const wsB = platform.store.createWorkspace({ name: 'Repo B', path: repoB });

async function call(method: 'GET' | 'POST' | 'PATCH', endpoint: string, body?: unknown) {
  return app.request(`http://localhost${endpoint}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

const botYamlOf = (id: string): string => fs.readFileSync(path.join(data, 'bots', id, 'bot.yaml'), 'utf8');

test('a. workspace 是 id：解析到那份工作目录', () => {
  const bot = platform.store.createBot({ name: 'ById', workspace: wsA.id });
  assert.equal(cwdOf(bot.id), wsA.path);
});

test('b. workspace 是路径：按 realpath 匹配已有工作目录，不退回 home', () => {
  // 尾斜杠：同一条规则要能容忍 `bot.yaml` 里手写的 `/repo/a/`。
  const trailing = platform.store.createBot({ name: 'ByPathTrailing', workspace: `${wsA.path}/` });
  assert.equal(cwdOf(trailing.id), wsA.path);
  assert.notEqual(cwdOf(trailing.id), botHome(trailing.id), '不是「查不到就用 home」的旧行为');

  // 软链：值指向 linkB，工作目录记的是 repoB —— realpath 比较后仍然匹配，cwd 用工作目录记的路径。
  const viaLink = platform.store.createBot({ name: 'ByPathLink', workspace: linkB });
  assert.equal(cwdOf(viaLink.id), wsB.path);
  assert.notEqual(cwdOf(viaLink.id), botHome(viaLink.id));
});

test('c. workspace 是无人认领的路径：退回自己的 home，且只 warn 一次', () => {
  const orphanDir = fs.mkdtempSync(path.join(repos, 'orphan-'));
  const orphan = platform.store.createBot({ name: 'Orphan', workspace: orphanDir });

  resetWorkspaceRefWarnings();
  const { result, lines } = captureWarnings(() => [cwdOf(orphan.id), cwdOf(orphan.id), cwdOf(orphan.id)]);
  assert.deepEqual(result, [botHome(orphan.id), botHome(orphan.id), botHome(orphan.id)]);

  const warns = lines.filter((line) => line.includes('WARN store:') && line.includes(orphan.id));
  assert.equal(warns.length, 1, `同一 Bot + 同一个坏值只该 warn 一次：${JSON.stringify(lines)}`);
  assert.ok(warns[0]?.includes(orphanDir), 'warn 里带出那个值，才知道该改哪一行');
});

test('d. 值为空 / null：还是自己的 home（G-2 回归）', () => {
  const none = platform.store.createBot({ name: 'NoWorkspace' });
  assert.equal(cwdOf(none.id), botHome(none.id));

  const blank = platform.store.createBot({ name: 'BlankWorkspace', workspace: '' });
  assert.equal(platform.store.requireBot(blank.id).workspace, '');
  assert.equal(cwdOf(blank.id), botHome(blank.id));

  // 一个工作目录都没借：上面的工作目录还在，但它仍然只在自己的 home。
  assert.ok(platform.store.listWorkspaces().length >= 2);
  assert.equal(cwdOf(none.id), botHome(none.id));
});

test('e. 写入侧：非法值 400 不落库，路径存成 id，历史坏值原样传回不算错', async () => {
  const nowhere = path.join(repos, 'not-a-workspace');

  // POST 非法值：400 + 明确文案 + 真的没建出来
  const rejected = await call('POST', '/api/bots', { name: 'BadRef', workspace: nowhere });
  assert.equal(rejected.status, 400);
  const rejection = (await rejected.json()) as { error: string };
  assert.match(rejection.error, /请选择已有工作目录/);
  assert.ok(!platform.store.listBots().some((bot) => bot.name === 'BadRef'), '拒绝之后不该留下半个 Bot');

  // POST 路径 → 落盘的是 id（path 进、id 出）
  const created = await call('POST', '/api/bots', { name: 'PathIn', workspace: wsA.path });
  assert.equal(created.status, 200);
  const createdBot = (await created.json()) as { id: string; workspace: string };
  assert.equal(createdBot.workspace, wsA.id);
  assert.match(botYamlOf(createdBot.id), new RegExp(`workspace: ${wsA.id}`));

  // PATCH 非法值：400，库里还是原值
  const target = platform.store.createBot({ name: 'PatchBad', workspace: wsA.id });
  const badPatch = await call('PATCH', `/api/bots/${target.id}`, { workspace: nowhere });
  assert.equal(badPatch.status, 400);
  assert.equal(platform.store.requireBot(target.id).workspace, wsA.id, '非法值不能落库');

  // PATCH 合法路径（尾斜杠）：存成 id
  const okPatch = await call('PATCH', `/api/bots/${target.id}`, { workspace: `${wsB.path}/` });
  assert.equal(okPatch.status, 200);
  assert.equal(platform.store.requireBot(target.id).workspace, wsB.id);

  // 历史坏值（手写 bot.yaml 里那种）：原样传回不算错，也不被静默改写 —— 迁移负责改文件
  const legacyId = 'e-legacy-path';
  fs.mkdirSync(path.join(data, 'bots', legacyId), { recursive: true });
  fs.writeFileSync(
    path.join(data, 'bots', legacyId, 'bot.yaml'),
    `id: ${legacyId}\nname: LegacyRef\nworkspace: ${nowhere}\ncreatedAt: 1\nupdatedAt: 1\n`,
  );
  const legacyPatch = await call('PATCH', `/api/bots/${legacyId}`, { title: '只能改标题', workspace: nowhere });
  assert.equal(legacyPatch.status, 200, '改无关字段不能被历史坏值卡住');
  assert.equal(platform.store.requireBot(legacyId).workspace, nowhere, '原值不动（迁移的活）');
  // 但它确实是坏的：解析仍然退回 home（且这时 cwd 就是 home，不是那台不存在的目录）
  assert.equal(cwdOf(legacyId), botHome(legacyId));
});

test('f. buildWorkspaceConfig 路径护栏：拒绝根目录、数据目录及其父级和子级、软链指向数据目录', () => {
  // 1. 拒绝根目录
  assert.throws(
    () => buildWorkspaceConfig({ name: 'Root', path: '/' }, []),
    /工作目录不能为系统根目录/,
  );

  // 2. 拒绝数据目录本身
  assert.throws(
    () => buildWorkspaceConfig({ name: 'DataDir', path: data }, []),
    /工作目录不能为数据目录/,
  );

  // 3. 拒绝数据目录内部
  const insideData = path.join(data, 'bots');
  assert.throws(
    () => buildWorkspaceConfig({ name: 'InsideData', path: insideData }, []),
    /工作目录不能位于数据目录内部/,
  );

  // 4. 软链指向数据目录被拦截
  const symlinkPath = path.join(repos, `symlink-data-${Date.now()}`);
  try {
    fs.symlinkSync(data, symlinkPath, 'dir');
    assert.throws(
      () => buildWorkspaceConfig({ name: 'SymlinkData', path: symlinkPath }, []),
      /工作目录不能为数据目录/,
    );
  } finally {
    try {
      fs.unlinkSync(symlinkPath);
    } catch {}
  }
});
