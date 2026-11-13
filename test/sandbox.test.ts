import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

/**
 * D233 命令沙箱 + 环境变量白名单。
 *
 * - 纯函数：环境变量清洗、bwrap 参数、Seatbelt profile、探测顺序与失败分类、修复办法、`required` 模式。
 * - 真执行：`GuardedLocalEnv` 跑真的子进程，看环境变量确实没传下去；机器上有可用的沙箱（bwrap 或 macOS Seatbelt，
 *   外部评审在 macOS 上实测通过）时再跑一遍真沙箱（读不到 `~/.pi/agent/models.json`、数据目录的 `security.yaml`、
 *   `~/.ssh`；工作区里照常读写；超时照样杀干净）。没有可用沙箱的机器上这一段跳过，并在跳过原因里写明。
 * - 自带的静态 bwrap 另在 `test/bundled-bwrap.test.ts` 里真跑。
 */
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-sandbox-data-'));
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-sandbox-home-'));
process.env.PI_BOT_DATA = data;
process.env.HOME = home;

const { scrubShellEnv, protectedZones, workspaceExemptFromData } = await import('../src/domain/hard-boundary.js');
const { bwrapArgs, seatbeltProfile, GuardedLocalEnv, sandboxStatus, sandboxStartupLine, precreateZoneDirs } = await import('../src/runtime/sandbox.js');
const { detectSandboxNow, classifyBwrapFailure } = await import('../src/runtime/sandbox-detect.js');
const { sandboxFix, apparmorProfileFor } = await import('../src/runtime/sandbox-fix.js');
const { checkSandbox, formatSandboxFix, readSandboxMode } = await import('../src/cli/doctor.js');

const systemBwrap = ['/usr/bin/bwrap', '/usr/local/bin/bwrap', '/bin/bwrap'].find((bin) => fs.existsSync(bin));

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

test('环境变量清洗（D234）：剔掉 PI_*，SSH_AUTH_SOCK 只给 allowSsh，其余宿主变量（含用户 CLI 凭证与配置）原样保留', () => {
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
    OSS_ACCESS_KEY_ID: 'LTAI-xxx',
    OSS_ACCESS_KEY_SECRET: 'oss-secret',
    OSS_BUCKET: 'my-bucket',
    GITHUB_TOKEN: 'ghp_x',
    SSH_AUTH_SOCK: '/tmp/ssh-agent.sock',
    RANDOM_THING: 'x',
  };
  const scrubbed = scrubShellEnv(source);
  assert.equal(scrubbed.PI_BOT_DATA, undefined);
  assert.equal(scrubbed.PI_MODELS_PATH, undefined);
  assert.equal(scrubbed.SSH_AUTH_SOCK, undefined);
  assert.equal(scrubbed.OSS_ACCESS_KEY_ID, 'LTAI-xxx');
  assert.equal(scrubbed.OSS_ACCESS_KEY_SECRET, 'oss-secret');
  assert.equal(scrubbed.OSS_BUCKET, 'my-bucket');
  assert.equal(scrubbed.GITHUB_TOKEN, 'ghp_x');
  assert.equal(scrubbed.RANDOM_THING, 'x');
  assert.equal(scrubShellEnv(source, { allowSsh: true }).SSH_AUTH_SOCK, '/tmp/ssh-agent.sock');
});

test('GuardedLocalEnv 真执行：子进程拿不到 PI_* 与未放行的 SSH_AUTH_SOCK，但保留宿主业务环境变量', async () => {
  const env = new GuardedLocalEnv(path.join(botA, 'home'), {}, {
    sandboxMode: () => 'off' as const,
    sourceEnv: () => ({ ...process.env, PI_BOT_SECRET_SENTINEL: 'leak-1', OSS_ACCESS_KEY_ID: 'oss-ok-1', SSH_AUTH_SOCK: '/tmp/agent' }),
  });
  const { ok, out } = await execText(env, 'env', 10);
  assert.equal(ok, true);
  assert.ok(out.includes('PATH='), out);
  assert.ok(out.includes('OSS_ACCESS_KEY_ID=oss-ok-1'), out);
  assert.ok(!out.includes('leak-1') && !out.includes('SSH_AUTH_SOCK'), out);
});

test('prepareExec：沙箱不可用 / 被关掉时命令原样（不变成审批），只清洗环境变量', () => {
  const unavailable = new GuardedLocalEnv('/w', {}, { detect: () => ({ available: false, problem: 'missing', reason: 'no bwrap' }), sandboxMode: () => 'auto' as const, sourceEnv: () => ({ PATH: '/bin' }) });
  const a = unavailable.prepareExec('git status', undefined);
  assert.equal(a.command, 'git status');
  assert.equal(a.options.inheritEnv, false);
  assert.deepEqual(a.options.env, { PATH: '/bin' });
  const off = new GuardedLocalEnv('/w', {}, { detect: () => ({ available: true, kind: 'bwrap', bin: '/usr/bin/bwrap' }), sandboxMode: () => 'off' as const, sourceEnv: () => ({}) });
  assert.equal(off.prepareExec('git status', undefined).command, 'git status');
  const on = new GuardedLocalEnv(path.join(botA, 'home'), { uploads: path.join(botA, 'uploads') }, {
    detect: () => ({ available: true, kind: 'bwrap', bin: '/usr/bin/bwrap' }),
    sandboxMode: () => 'auto' as const,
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
  assert.deepEqual(args.slice(0, 6), ['--cap-drop', 'ALL', '--bind', '/', '/', '--die-with-parent'], 'root 跑时也不把能力带进沙箱');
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

test('Seatbelt profile：默认放行、禁区 deny、放回目录在后面 allow、祖先只给 metadata', () => {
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

test('探测：系统 bwrap 优先，起不来再试自带的；都没有 → missing；自带校验失败 → bundled-invalid；其他平台 unsupported', () => {
  const noFacts = { readFile: () => undefined, exists: () => false, env: {} };
  const probed: string[] = [];
  const both = detectSandboxNow({ platform: 'linux', envPath: '', bundled: '/opt/pi-bot/vendor/bwrap/linux-x64/bwrap', verifyBundled: () => ({ ok: true }), facts: noFacts, probe: (bin) => { probed.push(bin); return undefined; } });
  if (systemBwrap) {
    assert.deepEqual(both, { available: true, kind: 'bwrap', bin: systemBwrap, source: 'system' });
    // 系统那份起不来 → 自带的。
    const fallback = detectSandboxNow({ platform: 'linux', envPath: '', bundled: '/b/bwrap', verifyBundled: () => ({ ok: true }), facts: noFacts, probe: (bin) => (bin === systemBwrap ? 'uid map' : undefined) });
    assert.deepEqual(fallback, { available: true, kind: 'bwrap', bin: '/b/bwrap', source: 'bundled' });
  } else {
    assert.deepEqual(both, { available: true, kind: 'bwrap', bin: '/opt/pi-bot/vendor/bwrap/linux-x64/bwrap', source: 'bundled' });
  }
  if (!systemBwrap) {
    const none = detectSandboxNow({ platform: 'linux', envPath: '', bundled: null, facts: noFacts, probe: () => undefined });
    assert.equal(none.available, false);
    if (!none.available) assert.equal(none.problem, 'missing');
    const tampered = detectSandboxNow({ platform: 'linux', envPath: '', bundled: '/b/bwrap', verifyBundled: () => ({ ok: false, reason: 'SHA256 不对' }), facts: noFacts, probe: () => undefined });
    assert.ok(!tampered.available && tampered.problem === 'bundled-invalid' && /SHA256/.test(tampered.reason));
  }
  const win = detectSandboxNow({ platform: 'win32' });
  assert.ok(!win.available && win.problem === 'unsupported');
});

test('探测分类：内核关 userns / 容器 / AppArmor（Ubuntu 23.10+）/ 其他，按现场事实区分', () => {
  const facts = (files: Record<string, string>, exists: string[] = [], env: Record<string, string> = {}) => ({
    readFile: (file: string) => files[file],
    exists: (file: string) => exists.includes(file),
    env,
  });
  const apparmorSysctl = { '/proc/sys/kernel/apparmor_restrict_unprivileged_userns': '1\n' };
  assert.equal(classifyBwrapFailure(facts(apparmorSysctl)), 'apparmor');
  assert.equal(classifyBwrapFailure(facts({ ...apparmorSysctl, '/proc/sys/kernel/unprivileged_userns_clone': '0\n' })), 'userns-disabled');
  assert.equal(classifyBwrapFailure(facts({ '/proc/sys/user/max_user_namespaces': '0' })), 'userns-disabled');
  assert.equal(classifyBwrapFailure(facts(apparmorSysctl, ['/.dockerenv'])), 'container', '容器排在 AppArmor 前面');
  assert.equal(classifyBwrapFailure(facts({ '/proc/1/cgroup': '0::/kubepods/besteffort/pod1/abc' })), 'container');
  assert.equal(classifyBwrapFailure(facts({}, [], { container: 'podman' })), 'container');
  assert.equal(classifyBwrapFailure(facts({ '/proc/1/cgroup': '0::/system.slice/pod-x' })), 'other', '「pod-」开头的 systemd 单元不算容器');
  const blocked = detectSandboxNow({ platform: 'linux', envPath: '', bundled: '/b/bwrap', verifyBundled: () => ({ ok: true }), facts: facts(apparmorSysctl), probe: () => 'bwrap: setting up uid map: Permission denied' });
  assert.ok(!blocked.available && blocked.problem === 'apparmor');
  if (!blocked.available) assert.match(blocked.reason, /AppArmor.*uid map/s);
});

test('修复办法：AppArmor 给 Ubuntu 自带 profile（系统 /usr/bin/bwrap）和自带 bwrap 的专用 profile；容器、缺 bwrap、userns 各有对应命令', () => {
  const sys = sandboxFix({ available: false, kind: 'bwrap', problem: 'apparmor', reason: 'x', bin: '/usr/bin/bwrap', source: 'system', bundled: '/opt/pi bot/vendor/bwrap/linux-x64/bwrap' })!;
  const text = JSON.stringify(sys);
  assert.match(text, /bwrap-userns-restrict/);
  assert.match(text, /apparmor_parser -r \/etc\/apparmor.d\/pi-bot-bwrap/);
  assert.match(text, /profile pi-bot-bwrap \\"\/opt\/pi bot\/vendor\/bwrap\/linux-x64\/bwrap\\" flags=\(unconfined\)/, '路径有空格时加引号');
  assert.match(text, /userns,/);
  assert.match(text, /apparmor_restrict_unprivileged_userns=0/);
  assert.ok(sys.links?.some((link) => link.includes('ubuntu.com')));
  const bundled = sandboxFix({ available: false, kind: 'bwrap', problem: 'apparmor', reason: 'x', bin: '/opt/p/vendor/bwrap/linux-arm64/bwrap', source: 'bundled' })!;
  assert.ok(!JSON.stringify(bundled).includes('bwrap-userns-restrict'), '自带版不在 /usr/bin/bwrap，Ubuntu 那份 profile 管不到');
  assert.equal(apparmorProfileFor('/opt/p/bwrap'), 'abi <abi/4.0>,\ninclude <tunables/global>\n\nprofile pi-bot-bwrap /opt/p/bwrap flags=(unconfined) {\n  userns,\n\n  include if exists <local/pi-bot-bwrap>\n}');
  assert.match(JSON.stringify(sandboxFix({ available: false, kind: 'bwrap', problem: 'container', reason: 'x', bin: '/usr/bin/bwrap' })), /seccomp=unconfined/);
  assert.match(JSON.stringify(sandboxFix({ available: false, kind: 'bwrap', problem: 'missing', reason: 'x' })), /apt install bubblewrap/);
  assert.match(JSON.stringify(sandboxFix({ available: false, kind: 'bwrap', problem: 'userns-disabled', reason: 'x' })), /unprivileged_userns_clone=1/);
  assert.match(JSON.stringify(sandboxFix({ available: false, kind: 'bwrap', problem: 'bundled-invalid', reason: 'x' })), /git checkout -- vendor\/bwrap/);
  assert.equal(sandboxFix({ available: true, kind: 'bwrap', bin: '/usr/bin/bwrap' }), undefined);
});

test('现状 / 启动日志 / doctor：模式 + 是否可用 + 修复办法；required 且不可用是 error 且 blocking', () => {
  const down = { available: false as const, kind: 'bwrap' as const, problem: 'apparmor' as const, reason: 'x', bin: '/usr/bin/bwrap', source: 'system' as const };
  const status = sandboxStatus({ preset: 'open' }, down, 123);
  assert.equal(status.mode, 'auto');
  assert.equal(status.blocking, false);
  assert.equal(status.problem, 'apparmor');
  assert.ok(status.fix && status.fix.steps.length > 0);
  assert.equal(sandboxStartupLine(status).level, 'warn');
  const required = sandboxStatus({ preset: 'open', sandbox: 'required' }, down);
  assert.equal(required.blocking, true);
  assert.equal(sandboxStartupLine(required).level, 'error');
  assert.match(sandboxStartupLine(required).text, /全部拒绝/);
  const up = sandboxStatus({ preset: 'open', sandbox: 'required' }, { available: true, kind: 'bwrap', bin: '/b', source: 'bundled' });
  assert.deepEqual({ ...up, checkedAt: undefined }, { mode: 'required', enabled: true, available: true, blocking: false, kind: 'bwrap', source: 'bundled', bin: '/b', checkedAt: undefined });
  assert.equal(sandboxStartupLine(up).level, 'info');
  assert.match(sandboxStartupLine(up).text, /自带/);
  assert.equal(sandboxStartupLine(sandboxStatus({ preset: 'open', sandbox: 'off' }, down)).level, 'warn');
  const doctor = checkSandbox(() => down, () => 'required');
  assert.equal(doctor.ok, false);
  assert.match(doctor.message, /全部拒绝/);
  assert.ok(formatSandboxFix(doctor.fix!).some((line) => line.includes('apparmor_parser')));
  assert.equal(checkSandbox(() => ({ available: true, kind: 'bwrap', bin: '/usr/bin/bwrap', source: 'system' }), () => 'auto').ok, true);
});

test('required 模式：沙箱不可用时 GuardedLocalEnv 不执行、直接报错（审批层之外的兜底）；自带 bwrap 被换掉也算不可用', async () => {
  const refuse = new GuardedLocalEnv(path.join(botA, 'home'), {}, { detect: () => ({ available: false, kind: 'bwrap', problem: 'apparmor', reason: 'AppArmor' }), sandboxMode: () => 'required', sourceEnv: () => ({}) });
  assert.match(refuse.prepareExec('echo hi', undefined).refused ?? '', /必须有沙箱/);
  const marker = path.join(botA, 'home', 'should-not-exist');
  const result = await refuse.exec(`touch ${marker}`, { timeout: 5 }, ctx);
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.error.code, 'shell_unavailable');
    assert.match(result.error.message, /AppArmor/);
  }
  assert.equal(fs.existsSync(marker), false, '命令没有执行');
  const tampered = new GuardedLocalEnv('/w', {}, {
    detect: () => ({ available: true, kind: 'bwrap', bin: '/b/bwrap', source: 'bundled' }),
    verifyBundled: () => ({ ok: false, reason: '自带 bwrap 的 SHA256 不对' }),
    sandboxMode: () => 'required',
    sourceEnv: () => ({}),
  });
  assert.match(tampered.prepareExec('echo hi', undefined).refused ?? '', /SHA256 不对/);
  // auto 下同样的情况只是不包沙箱。
  const autoTampered = new GuardedLocalEnv('/w', {}, {
    detect: () => ({ available: true, kind: 'bwrap', bin: '/b/bwrap', source: 'bundled' }),
    verifyBundled: () => ({ ok: false, reason: 'x' }),
    sandboxMode: () => 'auto',
    sourceEnv: () => ({}),
  });
  const plain = autoTampered.prepareExec('echo hi', undefined);
  assert.equal(plain.refused, undefined);
  assert.equal(plain.command, 'echo hi');
});

test('评审 #3：不存在的禁区 —— Seatbelt 照样 deny（防 mkdir 再写）；bwrap 前把 HOME 下缺的 .ssh/.aws/.gnupg/.pi 建成空的 0700 再遮', () => {
  const fresh = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-sandbox-fresh-home-'));
  try {
    const freshZones = protectedZones({ home: fresh, dataDir: data, identityFiles: [], env: { PI_MODELS_PATH: path.join(fresh, 'cfg', 'models.json') }, bundledDir: null });
    const freshPlan = { ...plan(), zones: freshZones };
    const profile = seatbeltProfile(freshPlan);
    const deny = profile.split('\n').find((line) => line.startsWith('(deny'))!;
    const realFresh = real(fresh);
    for (const name of ['.ssh', '.aws', '.gnupg', '.pi', '.pi-bot']) assert.ok(deny.includes(`(subpath "${path.join(realFresh, name)}")`), name);
    assert.ok(deny.includes(`(literal "${path.join(realFresh, 'cfg', 'models.json')}")`), '不存在的文件禁区也 deny');
    const made = precreateZoneDirs(freshPlan, fresh);
    assert.deepEqual(made.map((dir) => path.basename(dir)).sort(), ['.aws', '.gnupg', '.pi', '.ssh']);
    assert.equal(fs.statSync(path.join(fresh, '.ssh')).mode & 0o777, 0o700);
    assert.equal(fs.existsSync(path.join(fresh, '.pi-bot')), false, '~/.pi-bot 不凭空建（列为残余风险）');
    const args = bwrapArgs(freshPlan).join(' ');
    assert.ok(args.includes(`--perms 0000 --tmpfs ${path.join(realFresh, '.ssh')}`), args);
    // allowSsh 的 Bot：~/.ssh 不遮，也就不替它建。
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-sandbox-fresh-home2-'));
    try {
      precreateZoneDirs({ zones: protectedZones({ home: other, dataDir: data, identityFiles: [], env: {}, bundledDir: null }), allowSsh: true }, other);
      assert.equal(fs.existsSync(path.join(other, '.ssh')), false);
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(fresh, { recursive: true, force: true });
  }
});

const detection = detectSandboxNow();
// 评审 #3：macOS 上 Seatbelt 也跑这段真沙箱（外部评审已在 macOS 上实测通过）。
const sandboxReady = detection.available;

test('真沙箱端到端（bwrap / Seatbelt）：读不到禁区、工作区照常、其他 Bot 的工作区看不到、超时杀干净', { skip: sandboxReady ? false : `本机没有可用的沙箱（${detection.available ? detection.kind : detection.reason}），跳过真沙箱` }, async () => {
  const env = new GuardedLocalEnv(path.join(botA, 'home'), { uploads: path.join(botA, 'uploads') }, {
    detect: () => detection,
    sandboxMode: () => 'auto' as const,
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
  const sshOn = new GuardedLocalEnv(path.join(botA, 'home'), { allowSsh: true }, { detect: () => detection, sandboxMode: () => 'auto' as const, zones, dataDir: data });
  const ssh = await execText(sshOn, `ls ${path.join(home, '.ssh')}`);
  assert.ok(ssh.ok && ssh.exitCode === 0 && ssh.out.includes('id_ed25519'), 'allowSsh 的 Bot 看得到 ~/.ssh');
  // 超时：进程组照样被杀（bwrap 没开新会话）。
  const marker = `sleep ${(Math.random() * 1000 + 3000).toFixed(3)}`;
  const timed = await env.exec(marker, { timeout: 1 }, ctx);
  assert.equal(timed.ok, false);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.deepEqual(processesMatching(marker), [], `超时后不该留下 ${marker}`);
});

test('doctor 直接读 <数据目录>/security.yaml 的 sandbox 模式（不加载 config.ts）；读不到按 auto', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-doctor-mode-'));
  try {
    assert.equal(readSandboxMode(dir), 'auto');
    fs.writeFileSync(path.join(dir, 'security.yaml'), 'preset: open\nsandbox: required\n');
    assert.equal(readSandboxMode(dir), 'required');
    fs.writeFileSync(path.join(dir, 'security.yaml'), 'preset: open\nsandbox: false\n');
    assert.equal(readSandboxMode(dir), 'off');
    fs.writeFileSync(path.join(dir, 'security.yaml'), ':::not yaml');
    assert.equal(readSandboxMode(dir), 'auto');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** 命令行含 `needle` 的进程。Linux 直接扫 /proc（最小容器里常没有 procps/pgrep），其他平台用 pgrep。 */
function processesMatching(needle: string): string[] {
  if (process.platform === 'linux') {
    const found: string[] = [];
    for (const pid of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(pid) || Number(pid) === process.pid) continue;
      try {
        const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replaceAll('\0', ' ');
        if (cmdline.includes(needle)) found.push(`${pid} ${cmdline}`);
      } catch {}
    }
    return found;
  }
  const ps = spawnSync('pgrep', ['-f', needle], { encoding: 'utf8' });
  return (ps.stdout ?? '').split('\n').filter(Boolean);
}
