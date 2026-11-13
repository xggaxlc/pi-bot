import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

/**
 * D233 命令沙箱 + 环境变量白名单。
 *
 * - 纯函数：环境变量清洗、bwrap 参数、Seatbelt profile（**macOS 未实测**，只校验生成结果）、探测降级。
 * - 真执行：`GuardedLocalEnv` 跑真的子进程，看环境变量确实没传下去；机器上有可用的 bwrap 时再跑一遍真沙箱
 *   （读不到 `~/.pi/agent/models.json`、数据目录的 `security.yaml`、`~/.ssh`；工作区里照常读写；超时照样杀干净）。
 *   没有 bwrap 的机器（CI、macOS）上这一段跳过，并在跳过原因里写明。
 */
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-sandbox-data-'));
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-sandbox-home-'));
process.env.PI_BOT_DATA = data;
process.env.HOME = home;

const { scrubShellEnv, protectedZones, workspaceExemptFromData } = await import('../src/domain/hard-boundary.js');
const { bwrapArgs, seatbeltProfile, GuardedLocalEnv, sandboxStatus, sandboxStartupLine } = await import('../src/runtime/sandbox.js');
const { detectSandboxNow } = await import('../src/runtime/sandbox-detect.js');
const { checkSandbox } = await import('../src/cli/doctor.js');

after(() => {
  fs.rmSync(data, { recursive: true, force: true });
  fs.rmSync(home, { recursive: true, force: true });
});

const ctx = { abortSignal: new AbortController().signal } as never;

/** `exec` 只回退出码，输出走 `onOutput`：收齐成一段（stdout 与 stderr 合在一起）。 */
async function execText(env: InstanceType<typeof GuardedLocalEnv>, command: string, timeout = 20): Promise<{ ok: boolean; exitCode: number; out: string }> {
  let out = '';
  const result = await env.exec(command, { timeout, onOutput: (text: string) => { out += text; } }, ctx);
  return { ok: result.ok, exitCode: result.ok ? result.value.exitCode : -1, out };
}

// 布局：数据目录里两个 Bot（各自的默认工作区 home/ 与 uploads/）、配置文件；HOME 下的密钥目录。
const botA = path.join(data, 'bots', 'alice');
const botB = path.join(data, 'bots', 'bob');
for (const dir of [path.join(botA, 'home'), path.join(botA, 'uploads'), path.join(botB, 'home'), path.join(home, '.pi', 'agent'), path.join(home, '.ssh')]) {
  fs.mkdirSync(dir, { recursive: true });
}
fs.writeFileSync(path.join(data, 'security.yaml'), 'preset: standard\n');
fs.writeFileSync(path.join(botA, 'bot.yaml'), 'name: Alice\n');
fs.writeFileSync(path.join(botA, 'uploads', 'pasted.txt'), 'pasted\n');
fs.writeFileSync(path.join(botB, 'home', 'plan.md'), 'bob only\n');
fs.writeFileSync(path.join(home, '.pi', 'agent', 'models.json'), '{"apiKey":"sk-live-123"}');
fs.writeFileSync(path.join(home, '.ssh', 'id_ed25519'), 'PRIVATE KEY\n');

const zones = () => protectedZones({ home, dataDir: data, identityFiles: [], env: {} });
const plan = (overrides: Partial<{ allowSsh: boolean; workspace: string }> = {}) => ({
  cwd: overrides.workspace ?? path.join(botA, 'home'),
  workspace: overrides.workspace ?? path.join(botA, 'home'),
  uploads: path.join(botA, 'uploads'),
  allowSsh: overrides.allowSsh ?? false,
  zones: zones(),
  dataDir: data,
});
const real = (p: string) => fs.realpathSync(p);

test('环境变量白名单：PI_* 与像密钥的名字剔掉，系统变量 / 工具链路径 / 代理保留，SSH_AUTH_SOCK 只给 allowSsh', () => {
  const source = {
    PATH: '/usr/bin',
    HOME: '/home/user',
    LANG: 'C.UTF-8',
    LC_ALL: 'C.UTF-8',
    TZ: 'Asia/Shanghai',
    JAVA_HOME: '/opt/java',
    GOPATH: '/home/user/go',
    HTTPS_PROXY: 'http://127.0.0.1:7890',
    PI_BOT_DATA: '/home/user/.pi-bot',
    PI_MODELS_PATH: '/x/models.json',
    OPENAI_API_KEY: 'sk-1',
    ANTHROPIC_API_KEY: 'sk-2',
    GITHUB_TOKEN: 'ghp_x',
    AWS_SECRET_ACCESS_KEY: 'aws',
    DB_PASSWORD: 'pw',
    SSH_AUTH_SOCK: '/tmp/ssh-agent.sock',
    RANDOM_THING: 'x',
  };
  const scrubbed = scrubShellEnv(source);
  assert.deepEqual(Object.keys(scrubbed).sort(), ['GOPATH', 'HOME', 'HTTPS_PROXY', 'JAVA_HOME', 'LANG', 'LC_ALL', 'PATH', 'TZ']);
  assert.equal(scrubShellEnv(source, { allowSsh: true }).SSH_AUTH_SOCK, '/tmp/ssh-agent.sock');
  assert.equal(scrubShellEnv({ SECRET_HOME: '/x', TOKEN_DIR: '/y' }).SECRET_HOME, undefined, '像密钥的名字优先剔掉');
});

test('GuardedLocalEnv 真执行：子进程拿不到服务进程的密钥环境变量（沙箱关着也一样）', async () => {
  const env = new GuardedLocalEnv(path.join(botA, 'home'), {}, {
    sandboxEnabled: () => false,
    sourceEnv: () => ({ ...process.env, PI_BOT_SECRET_SENTINEL: 'leak-1', FAKE_API_KEY: 'leak-2', SSH_AUTH_SOCK: '/tmp/agent' }),
  });
  const { ok, out } = await execText(env, 'env', 10);
  assert.equal(ok, true);
  assert.ok(out.includes('PATH='), out);
  assert.ok(!out.includes('leak-1') && !out.includes('leak-2') && !out.includes('SSH_AUTH_SOCK'), out);
});

test('prepareExec：沙箱不可用 / 被关掉时命令原样（不变成审批），只清洗环境变量', () => {
  const unavailable = new GuardedLocalEnv('/w', {}, { detect: () => ({ available: false, reason: 'no bwrap' }), sandboxEnabled: () => true, sourceEnv: () => ({ PATH: '/bin' }) });
  const a = unavailable.prepareExec('git status', undefined);
  assert.equal(a.command, 'git status');
  assert.equal(a.options.inheritEnv, false);
  assert.deepEqual(a.options.env, { PATH: '/bin' });
  const off = new GuardedLocalEnv('/w', {}, { detect: () => ({ available: true, kind: 'bwrap', bin: '/usr/bin/bwrap' }), sandboxEnabled: () => false, sourceEnv: () => ({}) });
  assert.equal(off.prepareExec('git status', undefined).command, 'git status');
  const on = new GuardedLocalEnv(path.join(botA, 'home'), { uploads: path.join(botA, 'uploads') }, {
    detect: () => ({ available: true, kind: 'bwrap', bin: '/usr/bin/bwrap' }),
    sandboxEnabled: () => true,
    sourceEnv: () => ({}),
    zones,
    dataDir: data,
  });
  const wrapped = on.prepareExec('git status', { env: { EXTRA: '1' } });
  assert.ok(Array.isArray(wrapped.command));
  const argv = wrapped.command as string[];
  assert.equal(argv[0], '/usr/bin/bwrap');
  assert.deepEqual(argv.slice(-2), ['-c', 'git status']);
  assert.deepEqual(wrapped.options.env, { EXTRA: '1' });
});

test('bwrap 参数：整树 bind、禁区 tmpfs（要放回东西的给 0111）、工作区读写放回、上传只读放回；allowSsh 不遮 ~/.ssh', () => {
  const args = bwrapArgs(plan());
  assert.deepEqual(args.slice(0, 4), ['--bind', '/', '/', '--die-with-parent']);
  const joined = args.join(' ');
  assert.ok(joined.includes(`--perms 0111 --tmpfs ${real(data)}`), joined);
  assert.ok(joined.includes(`--perms 0000 --tmpfs ${real(path.join(home, '.pi'))}`), joined);
  assert.ok(joined.includes(`--perms 0000 --tmpfs ${real(path.join(home, '.ssh'))}`), joined);
  assert.ok(joined.includes(`--bind ${real(path.join(botA, 'home'))} ${real(path.join(botA, 'home'))}`), joined);
  assert.ok(joined.includes(`--ro-bind ${real(path.join(botA, 'uploads'))} ${real(path.join(botA, 'uploads'))}`), joined);
  assert.ok(!joined.includes('--new-session'), '新会话会让超时杀不到进程组');
  assert.ok(!joined.includes('--unshare-net'), '不断网');
  assert.ok(!bwrapArgs(plan({ allowSsh: true })).join(' ').includes(real(path.join(home, '.ssh'))));
  // 工作区不合格（Bot 根目录，里面有 bot.yaml）就不放回。
  assert.equal(workspaceExemptFromData(botA, data), false);
  assert.equal(workspaceExemptFromData(data, data), false);
  assert.equal(workspaceExemptFromData(path.join(botA, 'home'), data), true);
  assert.ok(!bwrapArgs(plan({ workspace: botA })).includes('--bind', 5));
});

test('Seatbelt profile（macOS 未实测）：默认放行、禁区 deny、放回目录在后面 allow、祖先只给 metadata', () => {
  const profile = seatbeltProfile(plan());
  const lines = profile.split('\n');
  assert.equal(lines[0], '(version 1)');
  assert.equal(lines[1], '(allow default)');
  const deny = lines.find((line) => line.startsWith('(deny file-read* file-write*'))!;
  assert.ok(deny.includes(`(subpath "${real(data)}")`) && deny.includes(`(subpath "${real(path.join(home, '.pi'))}")`) && deny.includes(`(subpath "${real(path.join(home, '.ssh'))}")`));
  const rwIndex = lines.findIndex((line) => line.startsWith('(allow file-read* file-write*'));
  const roIndex = lines.findIndex((line) => line.startsWith('(allow file-read* (subpath'));
  assert.ok(rwIndex > lines.indexOf(deny) && roIndex > lines.indexOf(deny), '放回规则必须写在 deny 后面才生效');
  assert.ok(lines[rwIndex].includes(real(path.join(botA, 'home'))));
  assert.ok(lines[roIndex].includes(real(path.join(botA, 'uploads'))));
  const meta = lines.find((line) => line.startsWith('(allow file-read-metadata'))!;
  assert.ok(meta.includes(`(literal "${real(path.join(data, 'bots'))}")`) && meta.includes(`(literal "${real(data)}")`));
  assert.ok(!seatbeltProfile(plan({ allowSsh: true })).includes(real(path.join(home, '.ssh'))));
  // 路径里的引号和反斜杠要转义，不能提前闭合字符串。
  const odd = path.join(data, 'workspaces', 'a"b\\c');
  fs.mkdirSync(odd, { recursive: true });
  assert.ok(seatbeltProfile(plan({ workspace: odd })).includes('a\\"b\\\\c'));
});

test('探测：没装 / 起不来 / 其他平台都是「不可用 + 原因」；doctor 只告警；启动日志一行', () => {
  assert.equal(detectSandboxNow({ platform: 'linux', envPath: '/nonexistent', probe: () => undefined }).available, fs.existsSync('/usr/bin/bwrap') || fs.existsSync('/usr/local/bin/bwrap') || fs.existsSync('/bin/bwrap'));
  const blocked = detectSandboxNow({ platform: 'linux', probe: () => 'setting up uid map: Permission denied' });
  if (!blocked.available) assert.match(blocked.reason, /user namespace|bwrap/);
  const win = detectSandboxNow({ platform: 'win32' });
  assert.equal(win.available, false);
  const doctor = checkSandbox(() => ({ available: false, kind: 'bwrap', reason: '没有找到 bwrap' }));
  assert.equal(doctor.ok, false);
  assert.match(doctor.message, /命令文本拦截/);
  const status = sandboxStatus({ preset: 'open' }, { available: false, kind: 'bwrap', reason: 'x' });
  assert.deepEqual(status, { enabled: true, available: false, kind: 'bwrap', reason: 'x' });
  assert.equal(sandboxStartupLine(status).level, 'warn');
  assert.equal(sandboxStartupLine({ enabled: true, available: true, kind: 'bwrap' }).level, 'info');
  assert.equal(sandboxStartupLine({ enabled: false, available: true }).level, 'warn');
});

const detection = detectSandboxNow();
const bwrapReady = detection.available && detection.kind === 'bwrap';

test('真 bwrap 端到端：读不到禁区、工作区照常、其他 Bot 的工作区看不到、超时杀干净', { skip: bwrapReady ? false : `本机没有可用的 bwrap（${detection.available ? detection.kind : detection.reason}），跳过真沙箱` }, async () => {
  const env = new GuardedLocalEnv(path.join(botA, 'home'), { uploads: path.join(botA, 'uploads') }, {
    detect: () => detection,
    sandboxEnabled: () => true,
    zones,
    dataDir: data,
  });
  const run = async (command: string) => {
    const result = await execText(env, command);
    assert.equal(result.ok, true, command);
    return result;
  };
  for (const command of [
    `cat ${path.join(home, '.pi', 'agent', 'models.json')}`,
    `cat ${path.join(data, 'security.yaml')}`,
    `ls ${path.join(home, '.ssh')}`,
    `cat ${path.join(botB, 'home', 'plan.md')}`,
    `echo 'preset: open' > ${path.join(data, 'security.yaml')}`,
    `cat ${path.join(botA, 'bot.yaml')}`,
  ]) {
    const out = await run(command);
    assert.notEqual(out.exitCode, 0, `${command} 应该失败：${out.out}`);
    assert.ok(!out.out.includes('sk-live-123') && !out.out.includes('bob only') && !out.out.includes('id_ed25519'), command);
  }
  assert.equal(fs.readFileSync(path.join(data, 'security.yaml'), 'utf-8'), 'preset: standard\n', '沙箱里写不到真文件');
  const inside = await run('echo hi > made.txt && cat made.txt && pwd && cat ../uploads/pasted.txt');
  assert.equal(inside.exitCode, 0, inside.out);
  assert.match(inside.out, /hi\n/);
  assert.match(inside.out, /pasted/);
  assert.equal(fs.readFileSync(path.join(botA, 'home', 'made.txt'), 'utf-8'), 'hi\n', '工作区写入落到真目录');
  const readonlyUploads = await run('echo x > ../uploads/pasted.txt');
  assert.notEqual(readonlyUploads.exitCode, 0, '上传目录只读');
  const sshOn = new GuardedLocalEnv(path.join(botA, 'home'), { allowSsh: true }, { detect: () => detection, sandboxEnabled: () => true, zones, dataDir: data });
  const ssh = await execText(sshOn, `ls ${path.join(home, '.ssh')}`);
  assert.ok(ssh.ok && ssh.exitCode === 0 && ssh.out.includes('id_ed25519'), 'allowSsh 的 Bot 看得到 ~/.ssh');
  // 超时：进程组照样被杀（bwrap 没开新会话）。
  const marker = `sleep ${(Math.random() * 1000 + 3000).toFixed(3)}`;
  const timed = await env.exec(marker, { timeout: 1 }, ctx);
  assert.equal(timed.ok, false);
  await new Promise((resolve) => setTimeout(resolve, 300));
  const ps = spawnSync('pgrep', ['-f', marker], { encoding: 'utf8' });
  assert.equal(ps.stdout.trim(), '', `超时后不该留下 ${marker}`);
});
