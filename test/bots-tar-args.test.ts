/**
 * 每日备份的 tar 命令行（`botsTarArgs`）。
 *
 * 线上备份长期失败，日志是 `tar: Cannot connect to C: resolve failed`：Windows 上 GNU tar 把 `-f C:\…` 的盘符当成
 * 远程主机；System32 的 bsdtar 能认绝对路径，却又不支持 GNU 的 `--force-local`。两条实现唯一的共同写法是
 * 「归档名相对 cwd」——这条用例把那个形状钉住，免得以后有人顺手把 `path.join` 改回绝对路径。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

// `src/config.ts` 在第一次 import 时读数据目录，所以先设，再动态 import。
process.env.PI_BOT_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-tar-args-'));
process.env.PI_BOT_NO_SERVE = '1';

const { botsTarArgs } = await import('../src/runtime/maintenance.js');

const DATA_DIR = 'C:/data/pi-bot';
const ARCHIVE = 'bots-2026-01-02T03-04-05-000Z.tar.tmp';

test('botsTarArgs: 归档名相对、-C 的数据目录绝对（两种 tar 都接受的唯一写法）', () => {
  const args = botsTarArgs(ARCHIVE, DATA_DIR);

  assert.deepEqual(args, ['-cf', ARCHIVE, '-C', DATA_DIR, 'bots']);
  assert.equal(path.win32.isAbsolute(args[1]!), false, '归档名带盘符时 GNU tar 会把它读成远程主机');
  assert.equal(args[1]!.includes(':'), false, '冒号是 host:file 语法的分隔符，归档名里不能再出现');
  assert.equal(path.win32.isAbsolute(args[3]!), true, '-C 是普通目录，不是归档名，host: 解析与它无关');
  assert.deepEqual(args.slice(-1), ['bots'], '成员名仍然是相对 dataDir 的 bots');
});

test('botsTarArgs: 带 -T 清单时命令行不变，清单仍是绝对路径', () => {
  const listFile = 'C:/Temp/pi-bot-bots-list-ab12/members';
  const args = botsTarArgs(ARCHIVE, DATA_DIR, listFile);

  assert.deepEqual(args, ['-cf', ARCHIVE, '-C', DATA_DIR, '--null', '-T', listFile]);
  assert.equal(args[1]!.includes(':'), false);
  assert.equal(args.at(-1), listFile, '-T 是普通文件，绝对路径两种 tar 都认');
});
