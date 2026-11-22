import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, beforeEach } from 'node:test';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-cli-bot-test-'));
process.env.PI_BOT_DATA = tempDir;

const { DomainStore } = await import('../src/domain/store.js');
const { runBotCli } = await import('../src/cli/bot.js');

after(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

beforeEach(() => {
  process.exitCode = 0;
});

function captureOutput() {
  const logs: string[] = [];
  const errors: string[] = [];
  const origLog = console.log;
  const origError = console.error;
  console.log = (...args: unknown[]) => logs.push(args.map(String).join(' '));
  console.error = (...args: unknown[]) => errors.push(args.map(String).join(' '));
  return {
    logs,
    errors,
    restore: () => {
      console.log = origLog;
      console.error = origError;
    },
  };
}

test('bot help output', async () => {
  const cap = captureOutput();
  try {
    await runBotCli(['--help']);
    assert.ok(cap.logs.some((l) => l.includes('pi-bot bot - 智能体管理子命令')));
    assert.ok(cap.logs.some((l) => l.includes('create <name>')));
  } finally {
    cap.restore();
  }
});

test('bot list on initial and populated bots', async () => {
  const store = new DomainStore();
  const cap = captureOutput();
  try {
    await runBotCli(['list'], store);
    // On fresh data directory, DomainStore seeds a default "Pi Bot" (pi-bot) bot
    assert.ok(cap.logs.some((l) => l.includes('共有') && l.includes('个智能体')));
    assert.ok(cap.logs.some((l) => l.includes('Pi Bot') && l.includes('(pi-bot)')));

    // Create a new bot directly in store
    store.createBot({ name: 'FirstBot' });

    cap.logs.length = 0;
    await runBotCli(['list'], store);
    assert.ok(cap.logs.some((l) => l.includes('FirstBot')));
  } finally {
    cap.restore();
  }
});

test('bot create validations', async () => {
  const store = new DomainStore();
  const cap = captureOutput();
  try {
    // 1. Missing name
    await runBotCli(['create'], store);
    assert.equal(process.exitCode, 1);
    assert.ok(cap.errors.some((e) => e.includes('请提供智能体名称')));

    // 2. Bad group
    process.exitCode = 0;
    await runBotCli(['create', 'TestBot', '--group', 'non-existent-grp'], store);
    assert.equal(process.exitCode, 1);
    assert.ok(cap.errors.some((e) => e.includes('分组「non-existent-grp」不存在')));

    // 3. Bad template
    process.exitCode = 0;
    await runBotCli(['create', 'TestBot', '--template', 'non-existent-tpl'], store);
    assert.equal(process.exitCode, 1);
    assert.ok(cap.errors.some((e) => e.includes('模板「non-existent-tpl」不存在')));
  } finally {
    cap.restore();
  }
});

test('bot create successful creation with group and soul', async () => {
  const store = new DomainStore();
  const group = store.createGroup('CoreTeam');

  const cap = captureOutput();
  try {
    process.exitCode = 0;
    await runBotCli(
      ['create', 'ArchitectBot', '--group', group.id, '--soul', '你是系统架构师。'],
      store,
    );
    assert.equal(process.exitCode, 0);
    assert.ok(cap.logs.some((l) => l.includes('成功创建智能体「ArchitectBot」')));
    assert.ok(cap.logs.some((l) => l.includes(group.id)));

    // Verify in store
    const created = store.listBots().find((b) => b.name === 'ArchitectBot');
    assert.ok(created);
    assert.equal(created.group, group.id);
    const soulContent = store.readSoul(created.id);
    assert.equal(soulContent, '你是系统架构师。');
  } finally {
    cap.restore();
  }
});

test('bot create from template', async () => {
  const store = new DomainStore();
  const tpl = store.createTemplate({
    name: 'ReviewerTemplate',
    soul: '你是代码审查员。',
  });

  const cap = captureOutput();
  try {
    process.exitCode = 0;
    await runBotCli(['create', 'CodeReviewer', '--template', tpl.id], store);
    assert.equal(process.exitCode, 0);
    assert.ok(cap.logs.some((l) => l.includes('成功创建智能体「CodeReviewer」')));

    const created = store.listBots().find((b) => b.name === 'CodeReviewer');
    assert.ok(created);
    assert.equal(store.readSoul(created.id), '你是代码审查员。');
  } finally {
    cap.restore();
  }
});
