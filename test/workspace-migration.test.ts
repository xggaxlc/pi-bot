/**
 * 一次性迁移：把 `bot.yaml` 里写成**路径**的 `workspace` 改写成工作目录 **id**（D142）。
 *
 * 生产上 9 个 Bot 是这么写的：路径进 `bot.yaml`，`getWorkspace()` 永远查不到，Bot 于是静默跑在自己的 home 里。
 * 解析层已经按 path 容错，这个迁移负责把文件也改对。锁住：
 *
 *   1. 路径 → id 改写，没匹配到工作目录就**新建**一个（id 取目录 basename，path 取 realpath）；
 *   2. 已有工作目录的路径 → 复用它，不新建；已经是 id 的 / 为空的 → 一个字都不动；
 *   3. 目录不存在 → 跳过（不建工作目录，也不改文件）；
 *   4. 幂等：跑第二次 `changes` 为空、不产生新备份；
 *   5. `dryRun` 只出计划，不写盘；
 *   6. 改写前把被改的 `bot.yaml` 复制到 `<data>/backup/workspace-refs-<stamp>/`。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-workspace-migration-'));
const repos = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-workspace-migration-repos-'));
process.env.PI_BOT_DATA = data;

// ---------------------------------------------------------------- 夹具（必须在 config.ts 被 import 前落盘）
const alpha = path.join(repos, 'alpha');
fs.mkdirSync(alpha);
const alphaName = path.basename(alpha); // 迁移要拿它当新工作目录的 id
const alphaLink = path.join(repos, 'alpha-link');
fs.symlinkSync(alpha, alphaLink, 'dir');
const beta = path.join(repos, 'beta');
fs.mkdirSync(beta);
const betaLink = path.join(repos, 'beta-link');
fs.symlinkSync(beta, betaLink, 'dir');
const gone = path.join(repos, 'never-existed');

const writeBot = (id: string, workspaceYaml: string): void => {
  fs.mkdirSync(path.join(data, 'bots', id), { recursive: true });
  fs.writeFileSync(
    path.join(data, 'bots', id, 'bot.yaml'),
    `id: ${id}\nname: ${id}\nworkspace: ${workspaceYaml}\ncreatedAt: 1\nupdatedAt: 1\n`,
  );
};

// 已经有工作目录指向 beta（迁移必须复用它，而不是再建一个）
fs.mkdirSync(path.join(data, 'workspaces'), { recursive: true });
fs.writeFileSync(
  path.join(data, 'workspaces', 'pre-existing-beta.yaml'),
  `id: pre-existing-beta\nname: beta\npath: ${beta}\ndescription: ''\ncreatedAt: 1\n`,
);

const bots = ['alpha-link', 'alpha-plain', 'beta-link', 'already-id', 'none', 'gone'];
writeBot('alpha-link', alphaLink); // 软链，没有对应工作目录 → 新建（path 用 realpath）
writeBot('alpha-plain', `${alpha}/`); // 同一个目录的另一种写法 → 复用刚建的那个
writeBot('beta-link', betaLink); // 已有工作目录的软链路径 → 复用 pre-existing-beta
writeBot('already-id', 'pre-existing-beta'); // 本来就是 id → 不动
writeBot('none', 'null'); // 没挂 → 不动
writeBot('gone', gone); // 目录不存在 → 跳过

const { DomainStore } = await import('../src/domain/store.js');
const { createMigrations } = await import('../src/runtime/migrations.js');

const store = new DomainStore();
const migrations = createMigrations({ store });

after(() => {
  fs.rmSync(data, { recursive: true, force: true });
  fs.rmSync(repos, { recursive: true, force: true });
});

const botYaml = (id: string): string => fs.readFileSync(path.join(data, 'bots', id, 'bot.yaml'), 'utf8');
const allBotYaml = (): string[] => bots.map(botYaml);
const workspaceIds = (): string[] =>
  fs.existsSync(path.join(data, 'workspaces'))
    ? fs.readdirSync(path.join(data, 'workspaces')).map((name) => name.replace(/\.yaml$/, '')).sort()
    : [];
const backupDirs = (): string[] =>
  fs.existsSync(path.join(data, 'backup'))
    ? fs.readdirSync(path.join(data, 'backup')).filter((name) => name.startsWith('workspace-refs-')).sort()
    : [];

test('1. dry-run：给出计划，一个字节都不写', () => {
  const before = { bots: allBotYaml(), workspaces: workspaceIds(), backups: backupDirs() };
  const plan = migrations.migrateWorkspaceRefs({ dryRun: true });

  assert.equal(plan.dryRun, true);
  assert.deepEqual(
    plan.changes.map((change) => change.botId).sort(),
    ['alpha-link', 'alpha-plain', 'beta-link'],
    '三个路径值的 Bot 进计划；已经是 id 的、为空的、目录不存在的不进',
  );
  assert.deepEqual(
    plan.skipped.map((skip) => `${skip.botId}:${skip.reason}`),
    ['gone:directory-missing'],
  );

  const created = plan.changes.filter((change) => change.created);
  assert.equal(created.length, 1, '同一个新目录只建一个工作目录');
  assert.equal(created[0]?.newValue, alphaName, 'id 取 realpath 的 basename（不是软链的名字）');
  assert.equal(plan.changes.find((change) => change.botId === 'beta-link')?.newValue, 'pre-existing-beta');
  assert.equal(plan.createdWorkspaces.length, 1);
  assert.equal(plan.createdWorkspaces[0]?.path, fs.realpathSync(alpha), 'path 用 realpath');
  assert.equal(plan.createdWorkspaces[0]?.name, alphaName);

  assert.deepEqual(allBotYaml(), before.bots, 'dry-run 不改 bot.yaml');
  assert.deepEqual(workspaceIds(), before.workspaces, 'dry-run 不建工作目录文件');
  assert.deepEqual(backupDirs(), before.backups, 'dry-run 不产生备份');
});

test('2. apply：路径改写成 id，新建的只有一个工作目录，被改的文件都留了备份', () => {
  const oldAlpha = botYaml('alpha-link');
  const result = migrations.migrateWorkspaceRefs({});

  assert.equal(result.dryRun, false);
  assert.equal(result.changes.length, 3);
  assert.ok(result.backupDir, '有改写就必须有备份目录');

  assert.match(botYaml('alpha-link'), new RegExp(`workspace: ${alphaName}$`, 'm'));
  assert.match(botYaml('alpha-plain'), new RegExp(`workspace: ${alphaName}$`, 'm'), '同一目录的两种写法共用一个 id');
  assert.match(botYaml('beta-link'), /workspace: pre-existing-beta$/m);
  assert.match(botYaml('already-id'), /workspace: pre-existing-beta$/m, '本来就是 id 的不动');
  assert.match(botYaml('none'), /workspace: null$/m);
  assert.match(botYaml('gone'), new RegExp(`workspace: ${gone}$`, 'm'), '目录不存在的文件不动');

  assert.deepEqual(workspaceIds(), [alphaName, 'pre-existing-beta'].sort(), '只新建了缺失的那一个');

  const files = fs.readdirSync(result.backupDir!).sort();
  assert.deepEqual(files, ['bot-alpha-link.yaml', 'bot-alpha-plain.yaml', 'bot-beta-link.yaml']);
  assert.equal(fs.readFileSync(path.join(result.backupDir!, 'bot-alpha-link.yaml'), 'utf8'), oldAlpha, '备份是改写前的原文');
  assert.match(fs.readFileSync(path.join(result.backupDir!, 'bot-beta-link.yaml'), 'utf8'), new RegExp(betaLink));

  // 迁移后解析必须真的落在仓库里（这才是这个 bug 的用户可见效果）
  assert.equal(store.resolveCwd(store.requireBot('alpha-link')), fs.realpathSync(alpha));
});

test('3. 幂等：第二次跑什么都不做，也不多出备份', () => {
  const before = { bots: allBotYaml(), workspaces: workspaceIds(), backups: backupDirs() };
  const result = migrations.migrateWorkspaceRefs({});

  assert.deepEqual(result.changes, []);
  assert.deepEqual(result.createdWorkspaces, []);
  assert.equal(result.backupDir, undefined, '没有改动就不该建备份目录');
  assert.deepEqual(allBotYaml(), before.bots);
  assert.deepEqual(workspaceIds(), before.workspaces);
  assert.deepEqual(backupDirs(), before.backups);
});
