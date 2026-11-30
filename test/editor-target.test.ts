import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildVscodeRemoteUri,
  isLoopbackHost,
  localEditorTarget,
  parseSshAliases,
  remoteEditorTarget,
  resolveLocalSshTarget,
  resolveRequestHostname,
} from '../src/domain/editor-target.js';
import type { RemoteEnvironmentConfig } from '../src/contracts/environments.js';

function remoteEnv(overrides: Partial<RemoteEnvironmentConfig> = {}): RemoteEnvironmentConfig {
  return {
    id: 'tider-workspace2',
    name: '非rust开发机',
    description: '',
    host: '192.168.9.123',
    port: 22,
    user: 'root',
    cwd: '/root',
    enabled: true,
    ...overrides,
  };
}

test('buildVscodeRemoteUri keeps the path separators and leaves the ssh target alone', () => {
  assert.equal(
    buildVscodeRemoteUri('root@192.168.9.123', '/mnt/rust/monitor'),
    'vscode://vscode-remote/ssh-remote+root@192.168.9.123/mnt/rust/monitor',
  );
  // 别名同样是合法 target，`@` 不编码
  assert.equal(
    buildVscodeRemoteUri('tider-workspace2', '/root/pi-bot'),
    'vscode://vscode-remote/ssh-remote+tider-workspace2/root/pi-bot',
  );
  assert.doesNotMatch(buildVscodeRemoteUri('root@192.168.9.123', '/a'), /%40/);
});

test('buildVscodeRemoteUri encodes each path segment (space / Chinese / # / ? / %)', () => {
  assert.equal(buildVscodeRemoteUri('h', '/mnt/my project'), 'vscode://vscode-remote/ssh-remote+h/mnt/my%20project');
  assert.equal(
    buildVscodeRemoteUri('h', '/mnt/中文目录/子目录'),
    `vscode://vscode-remote/ssh-remote+h/mnt/${encodeURIComponent('中文目录')}/${encodeURIComponent('子目录')}`,
  );
  // `#` 不编码就会变成 fragment、`?` 会变成 query，路径会被截断
  assert.equal(buildVscodeRemoteUri('h', '/srv/a#b'), 'vscode://vscode-remote/ssh-remote+h/srv/a%23b');
  assert.equal(buildVscodeRemoteUri('h', '/srv/a?b=c'), 'vscode://vscode-remote/ssh-remote+h/srv/a%3Fb%3Dc');
  assert.equal(buildVscodeRemoteUri('h', '/srv/100%'), 'vscode://vscode-remote/ssh-remote+h/srv/100%25');
  // 组合：分隔符保留，段内全编码
  assert.equal(
    buildVscodeRemoteUri('root@host', '/srv/a b/中文#1?x=1'),
    'vscode://vscode-remote/ssh-remote+root@host/srv/a%20b/%E4%B8%AD%E6%96%87%231%3Fx%3D1',
  );
});

test('buildVscodeRemoteUri 归一 Windows 绝对路径：反斜杠换 /、补前导 /', () => {
  assert.equal(buildVscodeRemoteUri('root@h', 'C:\\Users\\user'), 'vscode://vscode-remote/ssh-remote+root@h/C%3A/Users/user');
  assert.equal(buildVscodeRemoteUri('root@h', 'D:/work/project'), 'vscode://vscode-remote/ssh-remote+root@h/D%3A/work/project');
  assert.equal(buildVscodeRemoteUri('root@h', ''), 'vscode://vscode-remote/ssh-remote+root@h/');
});

test('parseSshAliases reads envId=alias lines and ignores blank lines / comments / junk', () => {
  const raw = [
    '# 我电脑上的 ssh config 别名',
    '',
    '   ',
    'tider-workspace2=tider-dev',
    '  build-box = build  ',
    '',
    '没有等号的一行',
    '=只有别名',
    'no-alias=',
    '# tider-workspace2=commented-out',
  ].join('\n');
  assert.deepEqual(parseSshAliases(raw), {
    'tider-workspace2': 'tider-dev',
    'build-box': 'build',
  });
});

test('parseSshAliases: later duplicates win, CRLF works, value may contain =', () => {
  assert.deepEqual(parseSshAliases('a=first\r\na=second\r\n'), { a: 'second' });
  assert.deepEqual(parseSshAliases('a=user@host:2222'), { a: 'user@host:2222' });
  assert.deepEqual(parseSshAliases(''), {});
});

test('parseSshAliases: 单行输入也能写多台（逗号 / 分号分隔）', () => {
  // 设置页的 string 是单行 `<input>`：用户没法真的敲换行，多台机器只能写在一行里。
  assert.deepEqual(parseSshAliases('tider-workspace2=tider-dev, build-box=build'), {
    'tider-workspace2': 'tider-dev',
    'build-box': 'build',
  });
  assert.deepEqual(parseSshAliases('a=x;b=y'), { a: 'x', b: 'y' });
  assert.deepEqual(parseSshAliases('a=x, , b=y;'), { a: 'x', b: 'y' });
});

test('parseSshAliases: 含空白 / 斜杠 / # / ? 的别名一律丢弃（拼进 URI 会指错机器或目录）', () => {
  assert.deepEqual(parseSshAliases('a=my dev'), {});
  assert.deepEqual(parseSshAliases('a=my/dev'), {});
  assert.deepEqual(parseSshAliases('a=my#dev'), {});
  assert.deepEqual(parseSshAliases('a=my?dev'), {});
  assert.deepEqual(parseSshAliases('a=ok-name_1.2'), { a: 'ok-name_1.2' });
  // `user@host` / 冒号端口是老用法（Remote-SSH 本身不吃端口，但不能在解析层丢掉）
  assert.deepEqual(parseSshAliases('a=user@host:2222'), { a: 'user@host:2222' });
});

test('resolveRequestHostname prefers x-forwarded-host, drops the port, falls back to localhost', () => {
  assert.equal(resolveRequestHostname('pi.example.com:8443', '127.0.0.1:3210'), 'pi.example.com');
  assert.equal(resolveRequestHostname(undefined, '192.168.9.123:3210'), '192.168.9.123');
  assert.equal(resolveRequestHostname('  ', '192.168.9.123'), '192.168.9.123');
  assert.equal(resolveRequestHostname(undefined, undefined), 'localhost');
  assert.equal(resolveRequestHostname('', ''), 'localhost');
  // 代理链取第一个；IPv6 字面量的端口在 `]` 之后
  assert.equal(resolveRequestHostname('a.example.com, b.internal:80', 'x'), 'a.example.com');
  assert.equal(resolveRequestHostname(undefined, '[::1]:3210'), '[::1]');
});

test('resolveLocalSshTarget uses the setting when set, else system-user@host', () => {
  assert.equal(resolveLocalSshTarget('  root@192.168.9.123  ', 'pi', 'localhost'), 'root@192.168.9.123');
  assert.equal(resolveLocalSshTarget('', 'root', '192.168.9.123:3210'), 'root@192.168.9.123:3210');
  assert.equal(resolveLocalSshTarget('   ', 'root', 'localhost'), 'root@localhost');
});

test('localEditorTarget: mounted workspace → pathSource=workspace, no alias needed, hint null', () => {
  const target = localEditorTarget({
    envId: 'local',
    name: 'tider-workspace',
    workspace: 'pi-bot-dev',
    workspacePath: '/mnt/www/pi-bot-dev',
    cwd: '/mnt/www/pi-bot-dev',
    sshTarget: 'root@192.168.9.123',
  });
  assert.deepEqual(target.env, { id: 'local', name: 'tider-workspace', isLocal: true, cwd: '/mnt/www/pi-bot-dev' });
  assert.equal(target.path, '/mnt/www/pi-bot-dev');
  assert.equal(target.pathSource, 'workspace');
  assert.equal(target.sshTarget, 'root@192.168.9.123');
  assert.equal(target.vscodeUri, 'vscode://vscode-remote/ssh-remote+root@192.168.9.123/mnt/www/pi-bot-dev');
  assert.equal(target.requiresAlias, false);
  assert.equal(target.hint, null);
});

test('localEditorTarget: no workspace → bot-home', () => {
  for (const workspace of [undefined, null, '']) {
    const target = localEditorTarget({
      envId: 'local',
      name: 'tider-workspace',
      workspace,
      cwd: '/root/.pi-bot/bots/pi-bot-backend/bot-home',
      sshTarget: 'root@localhost',
    });
    assert.equal(target.pathSource, 'bot-home', `workspace=${String(workspace)} 应走 bot-home`);
    assert.equal(target.path, '/root/.pi-bot/bots/pi-bot-backend/bot-home');
    assert.equal(target.hint, null);
  }
});

test('localEditorTarget: 回环地址访问且没填远程目标 → 给出可操作 hint', () => {
  const base = {
    envId: 'local',
    name: 'tider-workspace',
    workspace: 'pi-bot-dev',
    cwd: '/mnt/www/pi-bot-dev',
    sshTarget: 'root@localhost',
  };
  const hinted = localEditorTarget({ ...base, loopbackHost: true, explicitSshTarget: false });
  assert.ok(hinted.hint && hinted.hint.includes('VS Code 远程目标'));
  // 用户显式填了目标就不再提醒
  assert.equal(localEditorTarget({ ...base, loopbackHost: true, explicitSshTarget: true }).hint, null);
  // 非回环访问不提醒
  assert.equal(localEditorTarget({ ...base, loopbackHost: false }).hint, null);
  // 回环判断本身
  assert.equal(isLoopbackHost('localhost'), true);
  assert.equal(isLoopbackHost('127.0.0.1'), true);
  assert.equal(isLoopbackHost('[::1]'), true);
  assert.equal(isLoopbackHost('192.168.9.123'), false);
  assert.equal(isLoopbackHost('127.example.com'), false);
});

test('localEditorTarget: 挂载目录被删、cwd 退回 bot-home 时不再标 workspace', () => {
  const target = localEditorTarget({
    envId: 'local',
    name: 'tider-workspace',
    workspace: 'pi-bot-dev',
    workspacePath: '/mnt/www/pi-bot-dev',
    cwd: '/root/.pi-bot/bots/pi-bot-architect/bot-home',
    sshTarget: 'root@192.168.9.123',
  });
  assert.equal(target.pathSource, 'bot-home');
  assert.equal(target.path, '/root/.pi-bot/bots/pi-bot-architect/bot-home');
});

test('localEditorTarget: workspace id 失效（workspacePath=null）时退回 bot-home，不谎称工作区', () => {
  // bot.yaml 里还写着 `ws-does-not-exist`，但登记表里没有这一项：`resolveBotWorkspace` 给 null，`resolveCwd` 退回 home。
  const target = localEditorTarget({
    envId: 'local',
    name: 'tider-workspace',
    workspace: 'ws-does-not-exist',
    workspacePath: null,
    cwd: '/root/.pi-bot/bots/x/home',
    sshTarget: 'root@192.168.9.123',
  });
  assert.equal(target.pathSource, 'bot-home', 'workspace id 失效时不能声称是工作区');
  assert.equal(target.path, '/root/.pi-bot/bots/x/home');
});

test('remoteEditorTarget: 22 port + no key → plain user@host, no alias required', () => {
  const target = remoteEditorTarget({ env: remoteEnv() });
  assert.equal(target.env.id, 'tider-workspace2');
  assert.equal(target.env.isLocal, false);
  assert.equal(target.env.port, 22);
  assert.equal(target.path, '/root');
  assert.equal(target.pathSource, 'env-cwd');
  assert.equal(target.sshTarget, 'root@192.168.9.123');
  assert.equal(target.vscodeUri, 'vscode://vscode-remote/ssh-remote+root@192.168.9.123/root');
  assert.equal(target.requiresAlias, false);
  assert.equal(target.hint, null);
});

test('remoteEditorTarget: non-22 port or identityFile without alias → requiresAlias + actionable hint', () => {
  for (const env of [
    remoteEnv({ port: 2222 }),
    remoteEnv({ identityFile: '/root/.ssh/id_ed25519' }),
    remoteEnv({ port: 2222, identityFile: '/root/.ssh/id_ed25519' }),
  ]) {
    const target = remoteEditorTarget({ env });
    assert.equal(target.requiresAlias, true, `port=${env.port} identityFile=${String(env.identityFile)}`);
    assert.ok(target.hint && target.hint.includes('ssh config'), 'requiresAlias 时必须给一句能照做的说明');
    assert.equal(target.sshTarget, 'root@192.168.9.123');
  }
});

test('remoteEditorTarget: a configured alias wins and clears the warning even on a custom port', () => {
  const target = remoteEditorTarget({
    env: remoteEnv({ port: 2222, identityFile: '/root/.ssh/id_ed25519' }),
    alias: '  tider-dev  ',
  });
  assert.equal(target.sshTarget, 'tider-dev');
  assert.equal(target.vscodeUri, 'vscode://vscode-remote/ssh-remote+tider-dev/root');
  assert.equal(target.requiresAlias, false);
  assert.equal(target.hint, null);
});

test('remoteEditorTarget: 非法别名（斜杠 / 空格）回退 user@host，且仍要求配别名', () => {
  for (const alias of ['my/dev', 'my dev']) {
    const target = remoteEditorTarget({ env: remoteEnv({ port: 2222 }), alias });
    assert.equal(target.sshTarget, 'root@192.168.9.123', `alias=${alias}`);
    assert.equal(target.requiresAlias, true);
    assert.ok(target.hint);
  }
});

test('remoteEditorTarget never leaks identityFile / secrets into the payload', () => {
  const target = remoteEditorTarget({ env: remoteEnv({ identityFile: '/root/.ssh/id_ed25519' }) });
  assert.equal('identityFile' in target.env, false);
  assert.equal('identityFile' in target, false);
  assert.doesNotMatch(JSON.stringify(target), /id_ed25519|\.ssh|identityFile/);
});
