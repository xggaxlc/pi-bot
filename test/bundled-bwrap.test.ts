import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

/**
 * D233 补充：自带的静态 bwrap（`vendor/bwrap/`）。
 *
 * - 源码里钉死的 SHA256 与 `vendor/bwrap/SHA256SUMS`、与入库的两个文件三方一致；
 * - 校验：被改、被换成链接、缺文件都拒绝；丢了执行位就补上；
 * - 真跑：本机架构有自带版、且本机能建 user namespace 时，**直接用自带的那个二进制**（不是系统 bwrap）跑一遍沙箱
 *   端到端，含「禁区目录原本不存在，沙箱里 mkdir 再写」这一条（评审 #3）。
 */
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-bundled-data-'));
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-bundled-home-'));
process.env.PI_BOT_DATA = data;
process.env.HOME = home;

const { BUNDLED_BWRAP_SHA256, BUNDLED_BWRAP_VERSION, bundledBwrapDir, bundledBwrapPath, verifyBundledBwrap } = await import('../src/runtime/bundled-bwrap.js');
const { BWRAP_PROBE_ARGS } = await import('../src/runtime/sandbox-detect.js');
const { GuardedLocalEnv } = await import('../src/runtime/sandbox.js');
const { protectedZones } = await import('../src/domain/hard-boundary.js');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-bundled-scratch-'));
after(() => {
  for (const dir of [data, home, scratch]) fs.rmSync(dir, { recursive: true, force: true });
});

test('源码里的 SHA256、vendor/bwrap/SHA256SUMS、入库的文件三方一致；许可证随附；两个都可执行', () => {
  const sums = fs.readFileSync(path.join(bundledBwrapDir(), 'SHA256SUMS'), 'utf8').trim().split('\n');
  const parsed = Object.fromEntries(sums.map((line) => {
    const [hash, file] = line.split(/\s+/);
    return [file, hash];
  }));
  assert.deepEqual(parsed, { 'linux-x64/bwrap': BUNDLED_BWRAP_SHA256.x64, 'linux-arm64/bwrap': BUNDLED_BWRAP_SHA256.arm64 });
  for (const arch of ['x64', 'arm64'] as const) {
    const file = bundledBwrapPath(arch)!;
    assert.deepEqual(verifyBundledBwrap(file, arch), { ok: true }, arch);
    assert.equal(fs.statSync(file).mode & 0o111, 0o111, `${arch} 有执行位`);
  }
  assert.ok(fs.readFileSync(path.join(bundledBwrapDir(), 'COPYING.bubblewrap'), 'utf8').includes('GNU LESSER GENERAL PUBLIC LICENSE'));
  assert.ok(fs.existsSync(path.join(bundledBwrapDir(), 'COPYING.libcap')));
  assert.ok(fs.readFileSync(path.join(bundledBwrapDir(), 'README.md'), 'utf8').includes(`v${BUNDLED_BWRAP_VERSION}`));
  assert.equal(bundledBwrapPath('ia32'), undefined);
});

test('校验：被改一个字节、换成链接、缺文件都拒绝；丢了执行位自动补上', () => {
  const source = bundledBwrapPath('x64')!;
  const copy = path.join(scratch, 'bwrap');
  fs.copyFileSync(source, copy);
  fs.chmodSync(copy, 0o644);
  assert.deepEqual(verifyBundledBwrap(copy, 'x64'), { ok: true });
  assert.equal(fs.statSync(copy).mode & 0o777, 0o755, '执行位补上了');
  const bytes = fs.readFileSync(copy);
  bytes[bytes.length - 1] ^= 0xff;
  fs.writeFileSync(copy, bytes);
  const tampered = verifyBundledBwrap(copy, 'x64');
  assert.equal(tampered.ok, false);
  if (!tampered.ok) assert.match(tampered.reason, /SHA256 不对/);
  const link = path.join(scratch, 'link');
  fs.symlinkSync(source, link);
  const linked = verifyBundledBwrap(link, 'x64');
  assert.ok(!linked.ok && /链接/.test(linked.reason));
  const missing = verifyBundledBwrap(path.join(scratch, 'nope'), 'x64');
  assert.ok(!missing.ok && missing.missing === true);
  assert.equal(verifyBundledBwrap(copy, 'ia32').ok, false);
});

const bundled = process.platform === 'linux' ? bundledBwrapPath() : undefined;
const probe = bundled ? spawnSync(bundled, [...BWRAP_PROBE_ARGS], { encoding: 'utf8', timeout: 5000 }) : undefined;
const runnable = probe !== undefined && probe.status === 0;
const skipWhy = !bundled
  ? `本机（${process.platform}/${process.arch}）没有自带版`
  : `自带 bwrap 在本机起不来（多半是 AppArmor / 容器禁了 user namespace）：${(probe?.stderr || probe?.error?.message || '').trim()}`;

test('自带 bwrap 真跑端到端：版本对、读不到禁区、写不进配置、别的 Bot 看不到、工作区读写、上传只读、不存在的 ~/.ssh 建不出真文件', { skip: runnable ? false : skipWhy }, async () => {
  const version = spawnSync(bundled!, ['--version'], { encoding: 'utf8' });
  assert.equal(version.stdout.trim(), `bubblewrap ${BUNDLED_BWRAP_VERSION}`);
  const botA = path.join(data, 'bots', 'alice');
  const botB = path.join(data, 'bots', 'bob');
  for (const dir of [path.join(botA, 'home'), path.join(botA, 'uploads'), path.join(botB, 'home'), path.join(home, '.pi', 'agent')]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(data, 'security.yaml'), 'preset: standard\n');
  fs.writeFileSync(path.join(botA, 'uploads', 'pasted.txt'), 'pasted\n');
  fs.writeFileSync(path.join(botB, 'home', 'plan.md'), 'bob only\n');
  fs.writeFileSync(path.join(home, '.pi', 'agent', 'models.json'), '{"apiKey":"sk-live-123"}');
  assert.equal(fs.existsSync(path.join(home, '.ssh')), false, '前提：~/.ssh 原本不存在');
  const env = new GuardedLocalEnv(path.join(botA, 'home'), { uploads: path.join(botA, 'uploads') }, {
    detect: () => ({ available: true, kind: 'bwrap', bin: bundled!, source: 'bundled' }),
    sandboxMode: () => 'required',
    zones: () => protectedZones({ home, dataDir: data, identityFiles: [], env: {} }),
    dataDir: data,
    home,
  });
  const ctx = { abortSignal: new AbortController().signal } as never;
  const run = async (command: string) => {
    let out = '';
    const result = await env.exec(command, { timeout: 20, onOutput: (text: string) => { out += text; } }, ctx);
    assert.equal(result.ok, true, command);
    return { exitCode: result.ok ? result.value.exitCode : -1, out };
  };
  const prepared = env.prepareExec('true', undefined);
  assert.equal((prepared.command as string[])[0], bundled, '用的是自带的那个二进制');
  for (const command of [
    `cat ${path.join(home, '.pi', 'agent', 'models.json')}`,
    `cat ${path.join(data, 'security.yaml')}`,
    `echo 'preset: open' > ${path.join(data, 'security.yaml')}`,
    `cat ${path.join(botB, 'home', 'plan.md')}`,
    `cat ${path.join(bundledBwrapDir(), 'SHA256SUMS')}`,
    'echo x > ../uploads/pasted.txt',
    // root 跑 pi-bot 时（容器里常见）：沙箱里不该还有 CAP_SYS_ADMIN 把遮罩卸掉。
    `umount -l ${data} 2>/dev/null; umount -l ${path.join(home, '.pi')} 2>/dev/null; cat ${path.join(data, 'security.yaml')} ${path.join(home, '.pi', 'agent', 'models.json')}`,
  ]) {
    const result = await run(command);
    assert.notEqual(result.exitCode, 0, `${command} 应该失败：${result.out}`);
    assert.ok(!result.out.includes('sk-live-123') && !result.out.includes('bob only') && !result.out.includes('linux-x64'), command);
  }
  assert.equal(fs.readFileSync(path.join(data, 'security.yaml'), 'utf8'), 'preset: standard\n');
  const inside = await run('echo hi > made.txt && cat made.txt && cat ../uploads/pasted.txt');
  assert.equal(inside.exitCode, 0, inside.out);
  assert.match(inside.out, /hi\n[\s\S]*pasted/);
  assert.equal(fs.readFileSync(path.join(botA, 'home', 'made.txt'), 'utf8'), 'hi\n');
  // 评审 #3：~/.ssh 原本不存在。执行前被建成空的 0700 目录并遮掉：沙箱里写 authorized_keys 落不到真目录。
  const plant = await run('mkdir -p ~/.ssh && chmod 700 ~/.ssh; echo ssh-ed25519 AAAA attacker >> ~/.ssh/authorized_keys; ls -la ~/.ssh');
  assert.equal(fs.existsSync(path.join(home, '.ssh', 'authorized_keys')), false, `沙箱里写的 authorized_keys 不该落到真 ~/.ssh：${plant.out}`);
  assert.deepEqual(fs.readdirSync(path.join(home, '.ssh')), []);
  assert.equal(fs.statSync(path.join(home, '.ssh')).mode & 0o777, 0o700);
  // 网络不隔离（联不上外网的机器上只看 DNS 之外的错误也行，这里只确认没有 --unshare-net）。
  assert.ok(!(prepared.command as string[]).includes('--unshare-net'));
});
