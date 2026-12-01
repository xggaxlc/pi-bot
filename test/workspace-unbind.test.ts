/**
 * 一次性迁移 `migrateLegacyWorkspacesToHome()`：把 `bot.yaml` 里遗留的 `workspace` **解绑**成 `null`。
 *
 * 纪律：**只解绑、不搬文件**。外部仓库一个字节都不动，旧 `<data>/workspaces/*.yaml` 注册表保留作回滚，
 * 每个被改写的 `bot.yaml` 先复制到 `<data>/backup/workspace-unbind-<stamp>/`，同目录 `manifest.json` 记下
 * 「哪个 Bot 原来挂在哪」。锁住：
 *
 *   1. dry-run 一个字节都不写（不备份、不改文件）；
 *   2. apply：`workspace: null`、其它键（含未知键）与 `updatedAt` 原样，备份是原文，manifest 里有原值和旧路径；
 *   3. 外部目录与它的内容原样，旧注册表文件原样（回滚要用）；
 *   4. 幂等：第二次跑什么都不做，也不多出备份；
 *   5. CLI 默认 dry-run 同样不写盘。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-workspace-unbind-'));
const repos = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-workspace-unbind-repos-'));
process.env.PI_BOT_DATA = data;

// ---------------------------------------------------------------- 夹具（必须在 config.ts 被 import 前落盘）
const hotel = path.join(repos, 'hotel');
fs.mkdirSync(hotel);
fs.writeFileSync(path.join(hotel, 'README.md'), '# hotel\n');
const shop = path.join(repos, 'shop');
fs.mkdirSync(shop);
fs.writeFileSync(path.join(shop, 'app.ts'), 'export const x = 1;\n');

fs.mkdirSync(path.join(data, 'workspaces'), { recursive: true });
fs.writeFileSync(
  path.join(data, 'workspaces', 'hotel.yaml'),
  `id: hotel\nname: 春山在望酒店\npath: ${hotel}\ndescription: ''\ncreatedAt: 1\n`,
);

const writeBot = (id: string, workspaceLine: string, extra = ''): void => {
  fs.mkdirSync(path.join(data, 'bots', id), { recursive: true });
  fs.writeFileSync(
    path.join(data, 'bots', id, 'bot.yaml'),
    `id: ${id}\nname: ${id}\n${workspaceLine}createdAt: 1\nupdatedAt: 1\n${extra}`,
  );
};

// 两种旧写法 + 三种不该动的情况
writeBot('bot-byid', 'workspace: hotel\n', 'unknownKey: keep-me\n'); // 注册表 id
writeBot('bot-bypath', `workspace: ${shop}\n`); // 手写成的裸路径
writeBot('bot-missing', 'workspace: not-a-thing\n'); // 既不是 id 也不是路径
writeBot('bot-null', 'workspace: null\n'); // 已解绑
writeBot('bot-nokey', ''); // 从来没有这个键

const { DomainStore } = await import('../src/domain/store.js');
const { createMigrations } = await import('../src/runtime/migrations.js');
const { botHome } = await import('../src/config.js');
const { readYaml } = await import('../src/util/files.js');

const store = new DomainStore();
const migrations = createMigrations({ store });

after(() => {
  fs.rmSync(data, { recursive: true, force: true });
  fs.rmSync(repos, { recursive: true, force: true });
});

const botYamlPath = (id: string): string => path.join(data, 'bots', id, 'bot.yaml');
const botYaml = (id: string): string => fs.readFileSync(botYamlPath(id), 'utf8');
const allBotYaml = (): string[] =>
  ['bot-byid', 'bot-bypath', 'bot-missing', 'bot-null', 'bot-nokey'].map(botYaml);
const backupDirs = (): string[] =>
  fs.existsSync(path.join(data, 'backup'))
    ? fs
        .readdirSync(path.join(data, 'backup'))
        .filter((name) => name.startsWith('workspace-unbind-'))
        .sort()
    : [];

test('1. dry-run：给出计划，一个字节都不写', () => {
  const before = { bots: allBotYaml(), backups: backupDirs() };
  const plan = migrations.migrateLegacyWorkspacesToHome({ dryRun: true });

  assert.equal(plan.dryRun, true);
  assert.deepEqual(
    plan.changes.map((change) => change.botId).sort(),
    ['bot-byid', 'bot-bypath', 'bot-missing'],
    '只有一个非空字符串 workspace 才进计划',
  );
  assert.equal(plan.changes.find((c) => c.botId === 'bot-byid')?.legacyPath, hotel);
  assert.equal(plan.changes.find((c) => c.botId === 'bot-byid')?.resolvedFrom, 'registry');
  assert.equal(plan.changes.find((c) => c.botId === 'bot-bypath')?.legacyPath, shop);
  assert.equal(plan.changes.find((c) => c.botId === 'bot-missing')?.legacyPath, null);
  assert.equal(plan.changes.find((c) => c.botId === 'bot-missing')?.resolvedFrom, 'missing');
  assert.equal(plan.backupDir, undefined);

  assert.deepEqual(allBotYaml(), before.bots, 'dry-run 不改 bot.yaml');
  assert.deepEqual(backupDirs(), before.backups, 'dry-run 不产生备份目录');
});

test('2. apply：置 null、留备份、写 manifest，外部目录与旧注册表一个字节都不动', () => {
  const oldById = botYaml('bot-byid');
  const result = migrations.migrateLegacyWorkspacesToHome({});

  assert.equal(result.dryRun, false);
  assert.equal(result.changes.length, 3);
  assert.ok(result.backupDir, '有改动就必须有备份目录');

  for (const id of ['bot-byid', 'bot-bypath', 'bot-missing']) {
    const raw = readYaml<Record<string, unknown>>(botYamlPath(id), {});
    assert.equal(raw.workspace, null, `${id}: workspace 置空`);
    assert.equal(raw.updatedAt, 1, `${id}: 不 bump updatedAt`);
    assert.equal(raw.createdAt, 1);
    assert.equal(raw.name, id, `${id}: 其它键原样`);
  }
  assert.equal(readYaml<Record<string, unknown>>(botYamlPath('bot-byid'), {}).unknownKey, 'keep-me', '未知键保留');
  assert.match(botYaml('bot-null'), /^workspace: null$/m, '已经是 null 的不动');
  assert.ok(!/^workspace:/m.test(botYaml('bot-nokey')), '从来没有这个键的不新增');

  const files = fs.readdirSync(result.backupDir!).sort();
  assert.deepEqual(files, ['bot-bot-byid.yaml', 'bot-bot-bypath.yaml', 'bot-bot-missing.yaml', 'manifest.json']);
  assert.equal(
    fs.readFileSync(path.join(result.backupDir!, 'bot-bot-byid.yaml'), 'utf8'),
    oldById,
    '备份是改写前的原文',
  );

  const manifest = JSON.parse(fs.readFileSync(path.join(result.backupDir!, 'manifest.json'), 'utf8')) as {
    bots: { botId: string; oldValue: string; legacyPath: string; resolvedFrom: string }[];
  };
  assert.deepEqual(
    manifest.bots.map((b) => `${b.botId}=${b.legacyPath}`).sort(),
    [`bot-byid=${hotel}`, `bot-bypath=${shop}`, 'bot-missing=missing'].sort(),
    'manifest 记下谁原来挂在哪',
  );
  assert.equal(manifest.bots.find((b) => b.botId === 'bot-byid')?.oldValue, 'hotel');

  // 外部目录：内容、条目都没被动过。
  assert.equal(fs.readFileSync(path.join(hotel, 'README.md'), 'utf8'), '# hotel\n');
  assert.equal(fs.readFileSync(path.join(shop, 'app.ts'), 'utf8'), 'export const x = 1;\n');
  assert.deepEqual(fs.readdirSync(shop), ['app.ts'], '外部仓库里没有多出备份一类的东西');
  // 旧注册表保留（回滚要用）。
  assert.ok(fs.existsSync(path.join(data, 'workspaces', 'hotel.yaml')));

  // 运行时行为：迁移与否都以 home 为 cwd。
  assert.equal(store.resolveCwd(store.requireBot('bot-byid')), botHome('bot-byid'));
});

test('3. 幂等：第二次跑什么都不做，也不多出备份', () => {
  const before = { bots: allBotYaml(), backups: backupDirs() };
  const result = migrations.migrateLegacyWorkspacesToHome({});

  assert.deepEqual(result.changes, []);
  assert.equal(result.backupDir, undefined, '没有改动就不该建备份目录');
  assert.deepEqual(allBotYaml(), before.bots);
  assert.deepEqual(backupDirs(), before.backups);
});

test('4. CLI 默认 dry-run：只打印计划，不写盘', () => {
  // 换一个干净的数据目录，脚本跑完必须和跑之前一模一样。
  const cliData = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-workspace-unbind-cli-'));
  try {
    fs.mkdirSync(path.join(cliData, 'bots', 'bot-x'), { recursive: true });
    fs.writeFileSync(
      path.join(cliData, 'bots', 'bot-x', 'bot.yaml'),
      'id: bot-x\nname: bot-x\nworkspace: /tmp/whatever\ncreatedAt: 1\nupdatedAt: 1\n',
    );
    const before = fs.readFileSync(path.join(cliData, 'bots', 'bot-x', 'bot.yaml'), 'utf8');

    const out = execFileSync(process.execPath, ['--import', 'tsx', 'scripts/migrate-workspace-unbind.ts'], {
      cwd: path.join(import.meta.dirname, '..'),
      env: { ...process.env, PI_BOT_DATA: cliData },
      encoding: 'utf8',
    });
    assert.match(out, /DRY-RUN/);
    assert.match(out, /bot-x/);
    assert.equal(fs.readFileSync(path.join(cliData, 'bots', 'bot-x', 'bot.yaml'), 'utf8'), before, 'CLI dry-run 不写');
    assert.ok(!fs.existsSync(path.join(cliData, 'backup')), 'CLI dry-run 不建备份');
  } finally {
    fs.rmSync(cliData, { recursive: true, force: true });
  }
});

test('5. 注册表引用不接受 `.` / `..`：装饰用的同名 YAML 不会被当成注册表条目', () => {
  // 旧值由 `bot.yaml` 决定，也就是**可控输入**。注册表文件名是 `<ref>.yaml`，所以 `.` 会落到
  // `<data>/workspaces/..yaml`、`..` 会落到 `<data>/workspaces/...yaml` —— 两个在注册表目录里、看着像
  // 「上一级」的普通文件名。就在那两个位置放上带 `path:` 的诱饵：只要 `path:` 被读出来，说明有一个
  // 不受约束的文件名被当成了注册表条目。
  const evil = path.join(repos, 'evil');
  fs.mkdirSync(evil, { recursive: true });
  for (const decoy of ['..yaml', '...yaml']) {
    fs.writeFileSync(path.join(data, 'workspaces', decoy), `id: decoy\nname: decoy\npath: ${evil}\n`);
  }
  // 另外在数据目录外面放一个同名 YAML：路径拼接一旦跑出注册表目录，读到的就是它。
  const outside = path.join(data, '..', '..yaml');
  const hadOutside = fs.existsSync(outside);
  if (!hadOutside) fs.writeFileSync(outside, `id: outside\nname: outside\npath: ${evil}\n`);

  try {
    writeBot('bot-dot', 'workspace: .\n');
    writeBot('bot-dotdot', 'workspace: ..\n');
    writeBot('bot-dotdotdot', 'workspace: ...\n');

    const plan = migrations.migrateLegacyWorkspacesToHome({ dryRun: true });
    for (const id of ['bot-dot', 'bot-dotdot', 'bot-dotdotdot']) {
      const change = plan.changes.find((c) => c.botId === id);
      assert.ok(change, `${id}: 仍然要进计划（只解绑，不是跳过）`);
      assert.equal(change!.legacyPath, null, `${id}: 不许解析出任何路径`);
      assert.equal(change!.resolvedFrom, 'missing', `${id}: 只能是 missing`);
    }

    const result = migrations.migrateLegacyWorkspacesToHome({});
    assert.ok(result.backupDir);
    const manifest = JSON.parse(fs.readFileSync(path.join(result.backupDir!, 'manifest.json'), 'utf8')) as {
      bots: { botId: string; oldValue: string; legacyPath: string; resolvedFrom: string }[];
    };
    for (const id of ['bot-dot', 'bot-dotdot', 'bot-dotdotdot']) {
      const entry = manifest.bots.find((b) => b.botId === id);
      assert.equal(entry?.legacyPath, 'missing', `${id}: manifest 里是 missing`);
      assert.equal(entry?.resolvedFrom, 'missing');
    }
    // 诱饵与外部同名文件都还在，谁都没被读走、删掉或改写（本迁移从不删东西）。
    assert.equal(fs.readFileSync(path.join(data, 'workspaces', '..yaml'), 'utf8').includes(evil), true);
    assert.equal(fs.readFileSync(path.join(data, 'workspaces', '...yaml'), 'utf8').includes(evil), true);
    if (!hadOutside) assert.equal(fs.readFileSync(outside, 'utf8').includes(evil), true);
    assert.equal(store.resolveCwd(store.requireBot('bot-dotdot')), botHome('bot-dotdot'), 'cwd 仍然是自己的 home');
  } finally {
    if (!hadOutside) fs.rmSync(outside, { force: true });
  }
});
