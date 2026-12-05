import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildVscodeRemoteUri,
  localEditorTarget,
  remoteEditorTarget,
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

test('localEditorTarget: 本机只有 bot-home 一种来源（工作区 = Bot 自己的私有目录）', () => {
  const target = localEditorTarget({
    envId: 'local',
    name: 'tider-workspace',
    cwd: '/root/.pi-bot/bots/pi-bot-backend/home',
    sshTarget: 'root@192.168.9.123',
  });
  assert.deepEqual(target.env, { id: 'local', name: 'tider-workspace', isLocal: true, cwd: '/root/.pi-bot/bots/pi-bot-backend/home' });
  assert.equal(target.path, '/root/.pi-bot/bots/pi-bot-backend/home');
  assert.equal(target.pathSource, 'bot-home');
  assert.equal(target.sshTarget, 'root@192.168.9.123');
  assert.equal(
    target.vscodeUri,
    'vscode://vscode-remote/ssh-remote+root@192.168.9.123/root/.pi-bot/bots/pi-bot-backend/home',
  );
  // 契约里只剩「要打开什么」，不再有别名 / 提示字段
  assert.deepEqual(Object.keys(target).sort(), ['env', 'path', 'pathSource', 'sshTarget', 'vscodeUri']);
});

test('localEditorTarget: 老数据传 workspace / workspacePath 也不能再标成 workspace', () => {
  const legacy = {
    envId: 'local',
    name: 'tider-workspace',
    cwd: '/root/.pi-bot/bots/pi-bot-backend/home',
    sshTarget: 'root@localhost',
  };
  // 老调用方（或老缓存构建）还在传这两个字段：形状上多余，行为上必须被忽略。
  const target = localEditorTarget({ ...legacy, workspace: 'pi-bot-dev', workspacePath: '/mnt/www/pi-bot-dev' } as never);
  assert.equal(target.pathSource, 'bot-home');
  assert.equal(target.path, '/root/.pi-bot/bots/pi-bot-backend/home');
});

test('localEditorTarget: 分享路径优先，pathSource 标成 shared-path', () => {
  const target = localEditorTarget({
    envId: 'local',
    name: 'tider-workspace',
    cwd: '/root/.pi-bot/bots/pi-bot-backend/home',
    sshTarget: 'root@192.168.9.123',
    sharedPath: '  /mnt/www/pi-bot-dev  ',
  });
  assert.equal(target.path, '/mnt/www/pi-bot-dev');
  assert.equal(target.pathSource, 'shared-path');
  assert.equal(target.vscodeUri, 'vscode://vscode-remote/ssh-remote+root@192.168.9.123/mnt/www/pi-bot-dev');
});

test('remoteEditorTarget: 一律 user@host，不再判断端口 / 密钥、也不给提示', () => {
  for (const env of [remoteEnv(), remoteEnv({ port: 2222 }), remoteEnv({ identityFile: '/root/.ssh/id_ed25519' })]) {
    const target = remoteEditorTarget({ env });
    assert.equal(target.env.id, 'tider-workspace2');
    assert.equal(target.env.isLocal, false);
    assert.equal(target.path, '/root');
    assert.equal(target.pathSource, 'env-cwd');
    assert.equal(target.sshTarget, 'root@192.168.9.123');
    assert.equal(target.vscodeUri, 'vscode://vscode-remote/ssh-remote+root@192.168.9.123/root');
    assert.deepEqual(Object.keys(target).sort(), ['env', 'path', 'pathSource', 'sshTarget', 'vscodeUri']);
  }
});

test('remoteEditorTarget: 分享路径优先，pathSource 标成 shared-path', () => {
  const target = remoteEditorTarget({ env: remoteEnv(), sharedPath: '/mnt/www/xinhe-proj' });
  assert.equal(target.path, '/mnt/www/xinhe-proj');
  assert.equal(target.pathSource, 'shared-path');
});

test('remoteEditorTarget never leaks identityFile / secrets into the payload', () => {
  const target = remoteEditorTarget({ env: remoteEnv({ identityFile: '/root/.ssh/id_ed25519' }) });
  assert.equal('identityFile' in target.env, false);
  assert.equal('identityFile' in target, false);
  assert.doesNotMatch(JSON.stringify(target), /id_ed25519|\.ssh|identityFile/);
});
