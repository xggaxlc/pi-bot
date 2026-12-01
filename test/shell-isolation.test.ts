import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-shelliso-data-'));
process.env.PI_BOT_DATA = data;

const { analyzeShellRisk } = await import('../src/domain/security.js');
const { isolatedShellHome, shellIsolationEnabled } = await import('../src/domain/path-normalize.js');
const { applyShellIsolation, excludeSeedPaths, stripCredentialSections } = await import('../src/runtime/shell-isolation.js');
/** A single backslash, spelled without a literal so the escape count cannot drift. */
const BS = String.fromCharCode(92);

/** A synthetic credential for the .gitconfig fixture: never a real value. */
const SAMPLE_TOKEN = 's3cr3t-fake';

/** A workspace the switch is allowed to seed. */
const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-shelliso-work-'));
/** A workspace the switch must leave alone, kept apart so "nothing was seeded" cannot see `workspace`'s files. */
const plainWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-shelliso-plain-'));

/** P6 shell isolation is opt-in (`PI_BOT_SHELL_ISOLATION=1`, Windows only). */
const SWITCH = 'PI_BOT_SHELL_ISOLATION';
// The cases below describe P6 as designed — HOME repointed at the workspace, seed files laid down, 6C flagging — and
// that whole behaviour now sits behind the switch, so the suite runs with it on. The four "默认关" cases at the bottom
// turn it off explicitly and assert the POSIX-parity default. The predicate is read at call time, not at import time.
process.env[SWITCH] = '1';

/** Run `body` with `PI_BOT_SHELL_ISOLATION` forced to `value` (`undefined` = unset), restoring it afterwards. */
function underSwitch<T>(value: string | undefined, body: () => T): T {
  const previous = process.env[SWITCH];
  if (value === undefined) delete process.env[SWITCH];
  else process.env[SWITCH] = value;
  try {
    return body();
  } finally {
    if (previous === undefined) delete process.env[SWITCH];
    else process.env[SWITCH] = previous;
  }
}

after(() => {
  for (const dir of [workspace, plainWorkspace, data]) fs.rmSync(dir, { recursive: true, force: true });
});

// 6C applies to a Windows shell only; the platform is spelled out so these assertions hold on any CI machine.
const flagged = (command: string, homeIsWorkspace = false): boolean =>
  analyzeShellRisk(command, [], { flagOutsideWorkspace: true, homeIsWorkspace, platform: 'win32' }).dangerous;

test('6C（开关=1）: every measured bypass of the old regex is flagged', () => {
  const bypasses = [
    'cat C:/Users/user/NTUSER.DAT',
    'cat /c/Users/user/NTUSER.DAT',
    'cat /c/Us*/user/NTUSER.DAT',
    'cat ../../../Users/user/NTUSER.DAT',
    'cat /cygdrive/c/Users/user/NTUSER.DAT',
    'cd /c && cat Users/user/NTUSER.DAT',
    'cat $(echo aGk= | base64 -d)/NTUSER.DAT',
    'cat `echo aGk=`/NTUSER.DAT',
    'cat %USERPROFILE%/NTUSER.DAT',
    'cat ~other/.ssh/id_rsa',
    'cd C:/',
    'cd D:' + BS,
    // Backslash drive paths: MSYS bash keeps them inside quotes, and the risk normaliser used to strip the separator.
    'cat "' + 'C:' + BS + 'Users' + BS + 'user' + BS + 'NTUSER.DAT' + '"',
    'cat C:' + BS + 'Users' + BS + 'user',
    'dir C:' + BS + 'Users',
    'type "%USERPROFILE%"' + BS + 'NTUSER.DAT',
  ];
  for (const command of bypasses) assert.equal(flagged(command), true, command);
});

test('6C（开关=1）: a POSIX shell is untouched — no new approval cards off Windows (review §2-3)', () => {
  const benignOnPosix = [
    "sed -i 's|/a/|/b/|' package.json",
    'tar xzf a.tgz -C /c/tmp',
    'node -e "console.log(\'..\')"',
    'cd ~ && npm test',
    'cat ../shared/data.json',
    'grep -rn "/mnt/c/src" .',
    'cat C:' + BS + 'Users' + BS + 'user' + BS + 'notes.txt',
  ];
  for (const platform of ['linux', 'darwin'] as const) {
    for (const command of benignOnPosix) {
      const risk = analyzeShellRisk(command, [], { flagOutsideWorkspace: true, homeIsWorkspace: false, platform });
      assert.equal(risk.dangerous, false, `${platform}: ${command}`);
      assert.equal(
        risk.reasons.some((reason) => /outside the workspace|host home|command substitution/.test(reason)),
        false,
        `${platform}: ${command} — ${JSON.stringify(risk.reasons)}`,
      );
    }
  }
  // The gate is the platform, not the command: the same spelling still flags on a Windows shell.
  const windows = analyzeShellRisk('cat C:' + BS + 'Users' + BS + 'user', [], {
    flagOutsideWorkspace: true,
    platform: 'win32',
  });
  assert.equal(windows.dangerous, true);
});

test('6C（开关=1）: `~` and `$HOME` are flagged only when P6 did not repoint HOME at the workspace', () => {
  assert.equal(flagged('cat ~/.ssh/id_ed25519', false), true, 'no isolation: host home');
  assert.equal(flagged('cat $HOME/.ssh/id_ed25519', false), true, 'no isolation: $HOME');
  assert.equal(flagged('cat ~/.ssh/id_ed25519', true), false, 'isolated: ~ is the workspace');
  assert.equal(flagged('cat $HOME/.ssh/id_ed25519', true), false, 'isolated: $HOME is the workspace');
});

test('6C（开关=1）: ordinary developer commands are not flagged (false-positive guard)', () => {
  const benign = [
    'npm run build',
    'git log --format=~%H',
    'git log --format="$(date)"',
    'ls src/plugins',
    'cat src/a/../b.ts',
    'python -m http.server 8000',
    'node --test test/a.test.ts',
    'cat /tmp/build/output.log',
  ];
  for (const command of benign) assert.equal(flagged(command, true), false, command);
  // With no isolation the bare `~` forms are escapes, but the same non-path commands stay clean.
  for (const command of ['npm run build', 'git log --format="$(date)"', 'cat src/a/../b.ts']) {
    assert.equal(flagged(command, false), false, command);
  }
});

test('P6（开关=1）: HOME becomes the MSYS spelling of the workspace, npm cache is redirected', () => {
  const env: NodeJS.ProcessEnv = {};
  applyShellIsolation(env, workspace);
  if (process.platform === 'win32') {
    const expected = isolatedShellHome(workspace);
    assert.ok(expected, 'a drive-letter path has an MSYS spelling');
    assert.match(expected, /^\/[a-z]\//);
    assert.equal(env.HOME, expected);
    assert.equal(env.npm_config_cache, path.join(workspace, '.npm-cache'));
  } else {
    assert.equal(env.HOME, undefined, 'POSIX keeps the inherited HOME');
    assert.equal(isolatedShellHome(workspace), undefined);
  }
});

test('P6（开关=1）: an explicit HOME from the caller is never overwritten', () => {
  const env: NodeJS.ProcessEnv = { HOME: '/already/set' };
  applyShellIsolation(env, workspace);
  assert.equal(env.HOME, '/already/set');
});

test('P6（开关=1）: the seeded .ssh carries a README and no private keys unless opted in', () => {
  if (process.platform !== 'win32') return;
  const dir = path.join(workspace, '.ssh');
  assert.equal(fs.existsSync(path.join(dir, 'README.shell-isolation')), true);
  for (const name of fs.readdirSync(dir)) {
    assert.equal(name.startsWith('id_'), false, `no host identity copied: ${name}`);
  }
});

test('P6（开关=1）: .gitconfig is seeded without credential sections', () => {
  const sample = [
    '[user]',
    '  name = Tester',
    '  email = tester@example.invalid',
    '[credential]',
    '  helper = manager-core',
    '[credential "https://example.invalid"]',
    '  helper = store',
    `[url "https://user:${SAMPLE_TOKEN}@example.invalid/"]`,
    '  insteadOf = https://example.invalid/',
    '[url "ssh://git@github.com/"]',
    '  insteadOf = https://github.com/',
    '[core]',
    '  autocrlf = true',
  ].join('\n');
  const stripped = stripCredentialSections(sample);
  assert.match(stripped, /name = Tester/);
  assert.match(stripped, /autocrlf = true/);
  assert.equal(/helper|\[credential/.test(stripped), false, stripped);
  assert.equal(new RegExp('user:' + SAMPLE_TOKEN + '@').test(stripped), false, 'a token inside a [url …] rewrite is a credential');
  assert.match(stripped, /ssh:\/\/git@github\.com/, 'a url rewrite without a secret is kept');
});

test('P6（开关=1）: the seeded paths are added to .git/info/exclude of a checkout, once', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-shelliso-repo-'));
  try {
    fs.mkdirSync(path.join(repo, '.git', 'info'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.git', 'info', 'exclude'), 'node_modules/' + String.fromCharCode(10));
    excludeSeedPaths(repo);
    excludeSeedPaths(repo);
    const exclude = fs.readFileSync(path.join(repo, '.git', 'info', 'exclude'), 'utf8');
    assert.match(exclude, /node_modules/, 'what was there stays');
    for (const entry of ['.gitconfig', '.npm-cache/', '.ssh/']) {
      assert.equal(exclude.split(entry).length - 1, 1, `${entry} appears exactly once`);
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// Switch OFF (the default): Windows has to behave exactly like POSIX.
// ---------------------------------------------------------------------------------------------

test('P6 默认关: HOME 与 npm cache 保持继承，不改写', () => {
  for (const value of [undefined, '0']) {
    underSwitch(value, () => {
      const env: NodeJS.ProcessEnv = {};
      applyShellIsolation(env, plainWorkspace);
      assert.deepEqual(env, {}, `switch=${String(value)}: 不加 HOME、不加 npm_config_cache`);
      // 继承来的 HOME 还是原来那个：真实用户目录不再被搬走。
      const inherited: NodeJS.ProcessEnv = { HOME: '/c/Users/real-user' };
      applyShellIsolation(inherited, plainWorkspace);
      assert.equal(inherited.HOME, '/c/Users/real-user');
      assert.equal(inherited.npm_config_cache, undefined);
    });
  }
});

test('P6 默认关: 不 seed 任何文件，工作区保持原样', () => {
  underSwitch(undefined, () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-shelliso-noseed-'));
    try {
      // 故意做成 checkout 形状：开关=1 时这里正是 .git/info/exclude 会被追加种子的地方。
      fs.mkdirSync(path.join(repo, '.git', 'info'), { recursive: true });
      fs.writeFileSync(path.join(repo, '.git', 'info', 'exclude'), 'node_modules/' + String.fromCharCode(10));
      applyShellIsolation({}, repo);
      assert.deepEqual(fs.readdirSync(repo).sort(), ['.git'], '没有 .gitconfig / .npm-cache / .ssh');
      assert.equal(
        fs.readFileSync(path.join(repo, '.git', 'info', 'exclude'), 'utf8'),
        'node_modules/' + String.fromCharCode(10),
        'checkout 的 ignore 文件没被动过',
      );
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});

test('P6 默认关: 6C 不触发，Windows 命令与 Linux 同判（不额外弹审批卡）', () => {
  // 每一条在开关=1 时都被 6C 命中（见上面的 6C 用例）；关掉后一条都不许变成 shell.dangerous。
  const judgedAsOnLinux = [
    'cat C:/Users/user/NTUSER.DAT',
    'cat "' + 'C:' + BS + 'Users' + BS + 'user' + '"',
    'cat /c/Users/user/NTUSER.DAT',
    'cat %USERPROFILE%/NTUSER.DAT',
    'cd ~',
    'cd ../../etc',
    "git commit -m 'fix /c/foo'",
    'cat ~/.ssh/id_ed25519',
  ];
  for (const value of [undefined, '0']) {
    underSwitch(value, () => {
      for (const command of judgedAsOnLinux) {
        const risk = analyzeShellRisk(command, [], {
          flagOutsideWorkspace: true,
          homeIsWorkspace: false,
          platform: 'win32',
        });
        assert.equal(risk.dangerous, false, `switch=${String(value)}: ${command}`);
        assert.deepEqual(risk.reasons, [], `switch=${String(value)}: ${command} — ${JSON.stringify(risk.reasons)}`);
      }
    });
  }
  // 判据是开关而不是平台：同一条命令开关=1 时照样命中。
  underSwitch('1', () => assert.equal(flagged('cat C:/Users/user/NTUSER.DAT'), true));
});

test('P6 开关: 只有 win32 + PI_BOT_SHELL_ISOLATION=1 才生效（=0 / 未设 / 非 win32 全关）', () => {
  // 只认字面量 1：别的 PI_BOT_* 变量认的 true / yes 这里一律不算开。
  for (const value of [undefined, '', '0', 'true', 'yes']) {
    underSwitch(value, () => {
      assert.equal(shellIsolationEnabled('win32'), false, `win32 + ${JSON.stringify(value ?? null)}`);
      assert.equal(isolatedShellHome(plainWorkspace), undefined);
      assert.deepEqual(fs.readdirSync(plainWorkspace), [], '关闭的开关一个种子文件都不落盘');
    });
  }
  underSwitch('1', () => {
    assert.equal(shellIsolationEnabled('win32'), true);
    assert.equal(shellIsolationEnabled('linux'), false, 'POSIX 永不改 HOME');
    assert.equal(shellIsolationEnabled('darwin'), false);
    // 本机是 win32 时开关看得见效果（MSYS 形态 /c/...）；在 POSIX CI 上它按定义仍是 no-op。
    const msysHome = isolatedShellHome(plainWorkspace);
    if (process.platform === 'win32') assert.match(msysHome ?? '', /^[/][a-z][/]/);
    else assert.equal(msysHome, undefined);
  });
});
