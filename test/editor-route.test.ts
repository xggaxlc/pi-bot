/**
 * `GET /api/editor/target` 的路由级测试（工作台「项目」区 / 命令面板「在 VS Code 中打开当前项目」的唯一数据源）。
 *
 * 为什么要有这一层：纯函数的 17 条（`test/editor-target.test.ts`）只证明「给定输入算得对」，**算不对的输入
 * 是路由喂进去的** —— 会话 `env` 该不该压过 `bot.defaultEnv`、工作区被删了算不算 workspace、环境停用给
 * 404 还是 200、`hint` 里会不会顺手把 `identityFile` 带出去，这些都只在路由上才看得见。
 *
 * 起法：真 Hono app + 假 `Platform`（只实现这条接口用到的依赖：`store.getBot` / `store.getWorkspace` /
 * `store.listWorkspaces` / `store.resolveCwd` / `harnessInstance.snapshot`）。不 import `src/server.ts`：
 * 那样会拉起整个平台（迁移、定时器、模型目录），一次路由断言要等十几秒，而且失败时看不出是哪一层。
 *
 * 环境 / 设置是真读的（`getEnvironment` / `resolveSettings` 每次调用都从 `<data>` 读 YAML），
 * 所以用例里写 `<data>/environments.yaml` 与 `<data>/settings.yaml` 就是「用户在设置页填了」。
 *
 * 评审整改后的口径（本文件已同步）：
 * - 主机名只认 `Host`（已过 host-guard 白名单），`x-forwarded-host` 不再参与；
 * - `pathSource` 的 workspace 判定与 `resolveCwd` 同口径（`resolveBotWorkspace`）；
 * - 本机 + 回环 Host + 没填 `editor.localSshTarget` → `hint` 非空（提示去填设置）；
 * - 非法 ssh 别名（含空白 / `/` / `#` / `?`）回退 `user@host` 并要求配别名；Windows 路径归一。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { Hono } from 'hono';
import type { RemoteEnvironmentConfig } from '../src/contracts/environments.js';
import type { Platform } from '../src/runtime/platform.js';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-editor-route-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_TEST = '1';

const { registerEditor } = await import('../src/routes/editor.js');
const { AppThread } = await import('../src/runtime/docs.js');
const { BACKGROUND_CONTEXT } = await import('@earendil-works/chord/context');
const { saveEnvironments } = await import('../src/domain/environments.js');
const { PATHS } = await import('../src/config.js');

after(() => {
  fs.rmSync(data, { recursive: true, force: true });
});

/** 本机分支的 ssh 目标里有「当前系统用户」：与路由同一条回退链（容器里 uid 可能没有 passwd 条目）。 */
function currentUsername(): string {
  try {
    return os.userInfo().username;
  } catch {
    return process.env.USER || process.env.LOGNAME || 'root';
  }
}

const USER = currentUsername();

interface FakeBot {
  id: string;
  workspace?: string | null;
  defaultEnv?: string;
}

interface FakeWorkspace {
  id: string;
  name: string;
  path: string;
}

interface SnapshotCall {
  doc: unknown;
  conversationId: number;
  context: unknown;
}

interface RouteState {
  bots: Map<string, FakeBot>;
  /** 工作区登记表（`getWorkspace(id)` / `listWorkspaces()`）；没有登记时与「登记被吊销」等价。 */
  workspaces: Map<string, FakeWorkspace>;
  /** `resolveCwd(bot)` 的返回值（工作区路径，或 Bot 自己的 home）。 */
  cwd: Map<string, string>;
  /** 会话文档：`{ env, botId }` / `undefined` / 抛错都合法（最后一种由用例自己 throw）。 */
  snapshot: (conversationId: number) => Promise<{ env?: string; botId?: string } | undefined>;
  snapshotCalls: SnapshotCall[];
}

function freshState(overrides: Partial<RouteState> = {}): RouteState {
  return {
    bots: overrides.bots ?? new Map(),
    workspaces: overrides.workspaces ?? new Map(),
    cwd: overrides.cwd ?? new Map(),
    snapshot: overrides.snapshot ?? (async () => undefined),
    snapshotCalls: [],
  };
}

/** 只实现这条接口用到的依赖；其余（事件、模型、环境池）这里一个都不需要。 */
function makeApp(state: RouteState): Hono {
  const platform = {
    store: {
      getBot: (id: string) => state.bots.get(id),
      getWorkspace: (id: string) => state.workspaces.get(id),
      listWorkspaces: () => [...state.workspaces.values()],
      resolveCwd: (bot: FakeBot) => state.cwd.get(bot.id) ?? `/data/bots/${bot.id}/home`,
    },
    harnessInstance: {
      snapshot: async (doc: unknown, conversationId: number, context: unknown) => {
        state.snapshotCalls.push({ doc, conversationId, context });
        return state.snapshot(conversationId);
      },
    },
  } as unknown as Platform;

  const app = new Hono();
  registerEditor(app, platform);
  return app;
}

/** 用户手填的两条设置（`keys` 是 `settings.yaml` 的结构，与设置页保存的一致）。 */
function setSettings(input: { localSshTarget?: string; sshAliases?: string } = {}): void {
  const keys: Record<string, string> = {};
  if (input.localSshTarget !== undefined) keys['editor.localSshTarget'] = input.localSshTarget;
  if (input.sshAliases !== undefined) keys['editor.sshAliases'] = input.sshAliases;
  fs.writeFileSync(
    PATHS.settings,
    `keys:\n${Object.entries(keys)
      .map(([key, value]) => `  '${key}': ${JSON.stringify(value)}`)
      .join('\n')}\n`,
    'utf8',
  );
}

/** 远程机器池：走 `saveEnvironments` 落盘，让 `getEnvironment` 读到归一后的配置（与生产同一条路）。 */
function setEnvironments(envs: RemoteEnvironmentConfig[]): void {
  saveEnvironments(Object.fromEntries(envs.map((env) => [env.id, env])));
}

function remoteEnv(overrides: Partial<RemoteEnvironmentConfig> = {}): RemoteEnvironmentConfig {
  return {
    id: 'tider-workspace2',
    name: '非rust开发机',
    description: '',
    host: '192.168.9.123',
    port: 22,
    user: 'root',
    cwd: '/mnt/rust',
    enabled: true,
    ...overrides,
  };
}

interface Target {
  env: { id: string; name: string; isLocal: boolean; host?: string; port?: number; user?: string; cwd?: string };
  path: string;
  pathSource: string;
  sshTarget: string;
  vscodeUri: string;
  requiresAlias: boolean;
  hint: string | null;
}

/** 局域网访问（非回环）是最常见的一档：不想要「去填远程目标」那条提醒时用它。 */
const LAN_HEADERS = { host: '192.168.1.10:3210' };

async function getTarget(
  app: Hono,
  query: { botId?: string; conversationId?: string },
  headers: Record<string, string> = LAN_HEADERS,
): Promise<{ status: number; body: unknown }> {
  const params = new URLSearchParams();
  if (query.botId !== undefined) params.set('botId', query.botId);
  if (query.conversationId !== undefined) params.set('conversationId', query.conversationId);
  const res = await app.request(`http://localhost/api/editor/target?${params.toString()}`, { headers });
  return { status: res.status, body: await res.json() };
}

/** 一个挂了工作区的本机 Bot（最常见的形态）。 */
function localBotMounted(state: RouteState = freshState()): RouteState {
  state.bots.set('bot-a', { id: 'bot-a', workspace: 'ws-dev' });
  state.workspaces.set('ws-dev', { id: 'ws-dev', name: 'pi-bot-dev', path: '/mnt/www/pi-bot-dev' });
  state.cwd.set('bot-a', '/mnt/www/pi-bot-dev');
  return state;
}

test('缺 botId / 空白 botId → 400「botId 必填」（连库都不打）', async () => {
  const state = localBotMounted();
  const app = makeApp(state);

  const missing = await getTarget(app, {});
  assert.equal(missing.status, 400);
  assert.deepEqual(missing.body, { error: 'botId 必填' });

  const blank = await getTarget(app, { botId: '   ' });
  assert.equal(blank.status, 400);
  assert.deepEqual(blank.body, { error: 'botId 必填' });

  // 没 botId 时不该碰会话文档：这条是「参数校验在取数之前」的硬证据。
  assert.deepEqual(state.snapshotCalls, []);
});

test('bot 不存在 → 404「Bot 不存在」，不回落本机也不猜路径', async () => {
  const app = makeApp(freshState());
  const res = await getTarget(app, { botId: 'no-such-bot' });
  assert.equal(res.status, 404);
  assert.deepEqual(res.body, { error: 'Bot 不存在' });
});

test('本机 + 挂载工作区：pathSource=workspace、uri 精确、不需要别名、无 hint', async () => {
  const state = localBotMounted();
  setSettings({ localSshTarget: 'root@192.168.9.123' });
  setEnvironments([]);
  const res = await getTarget(makeApp(state), { botId: 'bot-a' });

  assert.equal(res.status, 200);
  const body = res.body as Target;
  assert.equal(body.path, '/mnt/www/pi-bot-dev');
  assert.equal(body.pathSource, 'workspace');
  assert.equal(body.sshTarget, 'root@192.168.9.123');
  // 逐段编码：`/` 保留，`@` 留在 authority 段
  assert.equal(body.vscodeUri, 'vscode://vscode-remote/ssh-remote+root@192.168.9.123/mnt/www/pi-bot-dev');
  assert.equal(body.requiresAlias, false);
  assert.equal(body.hint, null, '显式填了远程目标就不该再提醒');
  assert.deepEqual(body.env, { id: 'local', name: os.hostname(), isLocal: true, cwd: '/mnt/www/pi-bot-dev' });
});

test('本机：工作区路径里的空格与中文逐段编码（浏览器不会把它当 fragment / query）', async () => {
  const state = freshState();
  state.bots.set('bot-a', { id: 'bot-a', workspace: 'ws-cn' });
  state.workspaces.set('ws-cn', { id: 'ws-cn', name: '中文目录', path: '/mnt/www/我的 项目#1' });
  state.cwd.set('bot-a', '/mnt/www/我的 项目#1');
  setSettings({ localSshTarget: 'dev-box' });

  const body = (await getTarget(makeApp(state), { botId: 'bot-a' })).body as Target;
  assert.equal(body.path, '/mnt/www/我的 项目#1');
  assert.equal(
    body.vscodeUri,
    'vscode://vscode-remote/ssh-remote+dev-box/mnt/www/%E6%88%91%E7%9A%84%20%E9%A1%B9%E7%9B%AE%231',
  );
});

test('本机无工作区 → pathSource=bot-home（路径是 Bot 自己的 home）', async () => {
  const state = freshState();
  state.bots.set('bot-home', { id: 'bot-home' });
  state.cwd.set('bot-home', `${data}/bots/bot-home/home`);
  setSettings({ localSshTarget: 'root@host' });

  const body = (await getTarget(makeApp(state), { botId: 'bot-home' })).body as Target;
  assert.equal(body.path, `${data}/bots/bot-home/home`);
  assert.equal(body.pathSource, 'bot-home');
});

test('本机：工作区登记还在、目录被删（workspacePath !== cwd）→ 不谎称 workspace，退回 bot-home', async () => {
  const state = freshState();
  state.bots.set('bot-a', { id: 'bot-a', workspace: 'ws-gone' });
  // 登记表里还写着老路径，但 `resolveCwd` 已经因为目录不存在回落到 Bot 自己的 home。
  state.workspaces.set('ws-gone', { id: 'ws-gone', name: 'gone', path: '/mnt/gone-project' });
  state.cwd.set('bot-a', `${data}/bots/bot-a/home`);
  setSettings({ localSshTarget: 'root@host' });

  const body = (await getTarget(makeApp(state), { botId: 'bot-a' })).body as Target;
  assert.equal(body.path, `${data}/bots/bot-a/home`);
  assert.equal(body.pathSource, 'bot-home', '路径不是工作区路径时，来源也不能写 workspace');
  assert.equal(body.vscodeUri, `vscode://vscode-remote/ssh-remote+root@host${data}/bots/bot-a/home`);
});

test('本机：bot.yaml 里存的是「路径」而不是 id 的老数据，且该目录已被删 → 同样退回 bot-home', async () => {
  const state = freshState();
  // D142 之前 bot.yaml 的 workspace 存的是路径；按路径也能匹配到登记项（`resolveBotWorkspace` 的 byPath 分支）。
  state.bots.set('bot-legacy', { id: 'bot-legacy', workspace: '/mnt/gone-legacy' });
  state.workspaces.set('ws-legacy', { id: 'ws-legacy', name: 'legacy', path: '/mnt/gone-legacy' });
  state.cwd.set('bot-legacy', `${data}/bots/bot-legacy/home`);
  setSettings({ localSshTarget: 'root@host' });

  const body = (await getTarget(makeApp(state), { botId: 'bot-legacy' })).body as Target;
  assert.equal(body.path, `${data}/bots/bot-legacy/home`);
  assert.equal(body.pathSource, 'bot-home', '老数据 + 目录没了，来源同样只能是 bot-home');
});

test('主机名只认 Host：带端口去端口、IPv6 字面量截到 ]、缺 Host 回 localhost、x-forwarded-host 不再生效', async () => {
  const state = localBotMounted();
  setSettings({ localSshTarget: '' });
  const app = makeApp(state);

  const lan = (await getTarget(app, { botId: 'bot-a' }, { host: '192.168.9.123:3210' })).body as Target;
  assert.equal(lan.sshTarget, `${USER}@192.168.9.123`, 'Host 去端口');

  // 评审整改：`x-forwarded-host` 是客户端可伪造的，不再参与推断（回退靠设置项 `editor.localSshTarget`）。
  const forwarded = (await getTarget(app, { botId: 'bot-a' }, {
    host: '192.168.9.123',
    'x-forwarded-host': 'evil.example.com',
  })).body as Target;
  assert.equal(forwarded.sshTarget, `${USER}@192.168.9.123`, 'x-forwarded-host 必须被忽略');

  const ipv6 = (await getTarget(app, { botId: 'bot-a' }, { host: '[::1]:3413' })).body as Target;
  assert.equal(ipv6.sshTarget, `${USER}@[::1]`, 'IPv6 的端口在 `]` 后面，不能按最后一个 `:` 切');

  const noHost = (await getTarget(app, { botId: 'bot-a' }, { host: '' })).body as Target;
  assert.equal(noHost.sshTarget, `${USER}@localhost`, '缺 Host 时回 localhost，不抛错');
});

test('本机 hint：回环 Host + 没填远程目标 → 提醒去填设置；局域网访问或填了设置 → 无 hint', async () => {
  const state = localBotMounted();
  const app = makeApp(state);

  // `app.request('http://localhost/…')` 的默认 Host 就是 localhost —— 回环。
  setSettings({ localSshTarget: '' });
  const loopback = (await getTarget(app, { botId: 'bot-a' }, { host: '127.0.0.1:3210' })).body as Target;
  assert.equal(loopback.requiresAlias, false, '本机永远不需要 ssh 别名');
  assert.ok(loopback.hint !== null, '回环地址 + 没填远程目标时必须有 hint');
  assert.match(loopback.hint ?? '', /VS Code 远程目标（本机）/, 'hint 指向具体设置项');
  assert.match(loopback.hint ?? '', /端口转发|本机地址/, 'hint 说明为什么');

  const withSetting = (await getTarget(app, { botId: 'bot-a' }, { host: '127.0.0.1:3210' })).body as Target;
  setSettings({ localSshTarget: 'root@dev-box' });
  const explicit = (await getTarget(app, { botId: 'bot-a' }, { host: '127.0.0.1:3210' })).body as Target;
  assert.equal(explicit.hint, null, '用户已经填了远程目标，不用再提醒');
  assert.equal(explicit.sshTarget, 'root@dev-box');
  assert.equal(withSetting.hint !== null, true, '同一次进程里改设置立即生效（不缓存）');

  setSettings({ localSshTarget: '' });
  const lan = (await getTarget(app, { botId: 'bot-a' }, LAN_HEADERS)).body as Target;
  assert.equal(lan.hint, null, '局域网地址本来就是对方能连的，不提醒');
});

test('远程环境（22 端口）：path=env.cwd、sshTarget=user@host、requiresAlias=false', async () => {
  const state = freshState();
  state.bots.set('bot-r', { id: 'bot-r', defaultEnv: 'tider-workspace2' });
  setSettings({ localSshTarget: 'root@host' });
  setEnvironments([remoteEnv()]);

  const body = (await getTarget(makeApp(state), { botId: 'bot-r' })).body as Target;
  assert.equal(body.path, '/mnt/rust');
  assert.equal(body.pathSource, 'env-cwd');
  assert.equal(body.sshTarget, 'root@192.168.9.123');
  assert.equal(body.vscodeUri, 'vscode://vscode-remote/ssh-remote+root@192.168.9.123/mnt/rust');
  assert.equal(body.requiresAlias, false);
  assert.equal(body.hint, null);
  assert.deepEqual(body.env, {
    id: 'tider-workspace2',
    name: '非rust开发机',
    isLocal: false,
    host: '192.168.9.123',
    port: 22,
    user: 'root',
    cwd: '/mnt/rust',
  });
});

test('远程非 22 端口：requiresAlias=true，hint 是能照做的一句话（含 ssh config）', async () => {
  const state = freshState();
  state.bots.set('bot-r', { id: 'bot-r', defaultEnv: 'remote-2222' });
  setSettings({ sshAliases: '' });
  setEnvironments([remoteEnv({ id: 'remote-2222', host: '10.0.0.9', port: 2222, cwd: '/srv/app' })]);

  const body = (await getTarget(makeApp(state), { botId: 'bot-r' })).body as Target;
  assert.equal(body.requiresAlias, true);
  assert.ok(body.hint !== null, 'requiresAlias 必须配一句 hint');
  assert.match(body.hint ?? '', /ssh config/);
  assert.match(body.hint ?? '', /别名/);
  assert.equal(body.sshTarget, 'root@10.0.0.9', '没配别名时仍给 user@host（用户可以自己判断）');
});

test('远程带 identityFile：requiresAlias=true，但密钥路径一个字都不出口', async () => {
  const keyFile = path.join(data, 'id_ed25519');
  fs.writeFileSync(keyFile, 'dummy', { mode: 0o600 });

  const state = freshState();
  state.bots.set('bot-r', { id: 'bot-r', defaultEnv: 'keyed' });
  setSettings({ sshAliases: '' });
  setEnvironments([
    remoteEnv({ id: 'keyed', host: 'keyed.internal', port: 22, cwd: '/home/deploy/app', identityFile: keyFile }),
  ]);

  const res = await getTarget(makeApp(state), { botId: 'bot-r' });
  const body = res.body as Target;
  assert.equal(body.requiresAlias, true, '22 端口但用独立密钥，用户本机 ssh config 也得有别名');

  const raw = JSON.stringify(res.body);
  assert.doesNotMatch(raw, /identityFile/, '契约里不许有 identityFile 字段');
  assert.doesNotMatch(raw, /\.ssh/, '不许出现 ~/.ssh 路径');
  assert.doesNotMatch(raw, /id_ed25519/, '不许出现密钥文件名');
  assert.ok(!('identityFile' in body.env), 'env 里也不许带');
});

test('设置里的别名生效：sshTarget=别名、requiresAlias=false、hint=null', async () => {
  const state = freshState();
  state.bots.set('bot-r', { id: 'bot-r', defaultEnv: 'remote-2222' });
  setEnvironments([
    remoteEnv({ id: 'remote-2222', host: '10.0.0.9', port: 2222, cwd: '/srv/app' }),
    remoteEnv({ id: 'other-env', host: '10.0.0.10', port: 22, cwd: '/srv/other' }),
  ]);
  // 换行 / 逗号混写、带注释与空行，真实设置页就是这么填的。
  setSettings({ sshAliases: '# 我电脑上的别名\nremote-2222 = pi-remote, other-env=other\n' });

  const body = (await getTarget(makeApp(state), { botId: 'bot-r' })).body as Target;
  assert.equal(body.sshTarget, 'pi-remote');
  assert.equal(body.requiresAlias, false);
  assert.equal(body.hint, null);
  assert.equal(body.vscodeUri, 'vscode://vscode-remote/ssh-remote+pi-remote/srv/app');
});

test('非法别名（含 / 或空格）被丢弃：回退 user@host，并且仍要求配别名', async () => {
  const state = freshState();
  state.bots.set('bot-r', { id: 'bot-r', defaultEnv: 'remote-2222' });
  setEnvironments([remoteEnv({ id: 'remote-2222', host: '10.0.0.9', port: 2222, cwd: '/srv/app' })]);

  for (const bad of ['pi/remote', 'pi remote', 'pi?remote', 'pi#remote']) {
    setSettings({ sshAliases: `remote-2222=${bad}` });
    const body = (await getTarget(makeApp(state), { botId: 'bot-r' })).body as Target;
    assert.equal(body.sshTarget, 'root@10.0.0.9', `别名「${bad}」必须回退 user@host`);
    assert.equal(body.requiresAlias, true, `别名「${bad}」被丢弃后就还得提醒配别名`);
    assert.ok(!body.vscodeUri.includes(bad), '非法别名不许出现在 URI 里');
  }
});

test('Windows 远端路径归一：`C:\\Users\\user` → `/C:/Users/user`', async () => {
  const state = freshState();
  state.bots.set('bot-win', { id: 'bot-win', defaultEnv: 'win-box' });
  setSettings({ sshAliases: '' });
  setEnvironments([remoteEnv({ id: 'win-box', host: 'win.internal', port: 22, cwd: 'C:\\Users\\user' })]);

  const body = (await getTarget(makeApp(state), { botId: 'bot-win' })).body as Target;
  assert.equal(body.path, 'C:\\Users\\user', 'path 仍原样展示（它是那台机器上的真实路径）');
  assert.match(body.sshTarget, /^[^@]+@win\.internal$/, 'sshTarget 仍是 user@host');
  assert.ok(body.vscodeUri.startsWith('vscode://vscode-remote/'), 'URI 前缀不变');
  // 反斜杠换 /、补前导 /、`C:` 作为一个路径段编码成 `C%3A`：语义就是远端 `/C:/Users/user`。
  assert.match(body.vscodeUri, /\/C%3A\/Users\/user$/, `Windows 路径没归一：${body.vscodeUri}`);
  assert.ok(!body.vscodeUri.includes(String.fromCharCode(92)), 'URI 里不许留反斜杠');
});

test('会话 env 压过 bot.defaultEnv：snapshot 按数字会话 id 取，命中就换机器', async () => {
  const state = freshState({ snapshot: async () => ({ env: 'remote-2222' }) });
  state.bots.set('bot-r', { id: 'bot-r', defaultEnv: 'tider-workspace2' });
  setSettings({ sshAliases: 'remote-2222=pi-remote' });
  setEnvironments([
    remoteEnv(),
    remoteEnv({ id: 'remote-2222', host: '10.0.0.9', port: 2222, cwd: '/srv/app' }),
  ]);

  const body = (await getTarget(makeApp(state), { botId: 'bot-r', conversationId: '42' })).body as Target;
  assert.equal(body.env.id, 'remote-2222', '会话里选的机器优先');
  assert.equal(body.path, '/srv/app');
  assert.equal(body.sshTarget, 'pi-remote');

  assert.equal(state.snapshotCalls.length, 1);
  assert.equal(state.snapshotCalls[0]?.conversationId, 42, '会话 id 转成数字再查文档');
  assert.equal(state.snapshotCalls[0]?.doc, AppThread, '读的是 app.thread 文档');
  assert.equal(state.snapshotCalls[0]?.context, BACKGROUND_CONTEXT, '后台上下文（没有 prompt 也能读）');
});

test('会话 env 为「本机」时压过远程 defaultEnv：回到本机分支', async () => {
  const state = freshState({ snapshot: async () => ({ env: 'local' }) });
  state.bots.set('bot-r', { id: 'bot-r', defaultEnv: 'tider-workspace2' });
  state.cwd.set('bot-r', '/data/bots/bot-r/home');
  setSettings({ localSshTarget: 'root@host' });
  setEnvironments([remoteEnv()]);

  const body = (await getTarget(makeApp(state), { botId: 'bot-r', conversationId: '7' })).body as Target;
  assert.equal(body.env.isLocal, true);
  assert.equal(body.path, '/data/bots/bot-r/home');
  assert.equal(body.pathSource, 'bot-home');
});

test('会话 id 属于别的 Bot（doc.botId 对不上）→ 忽略它的 env，走自己的 defaultEnv', async () => {
  // 会话 id 是前端传的：拿 B 的会话 id 问 A 的项目路径时，不能让 B 的环境改掉 A 的结果。
  const state = freshState({ snapshot: async () => ({ env: 'remote-b', botId: 'bot-b' }) });
  state.bots.set('bot-a', { id: 'bot-a', defaultEnv: 'tider-workspace2' });
  state.cwd.set('bot-a', '/data/bots/bot-a/home');
  setSettings({ sshAliases: '' });
  setEnvironments([
    remoteEnv(),
    remoteEnv({ id: 'remote-b', host: '10.9.9.9', port: 2200, cwd: '/srv/b' }),
  ]);

  const res = await getTarget(makeApp(state), { botId: 'bot-a', conversationId: '99' });
  assert.equal(res.status, 200);
  const body = res.body as Target;
  assert.equal(body.env.id, 'tider-workspace2', '别的 Bot 的会话环境不许改这台 Bot 的项目路径');
  assert.notEqual(body.env.id, 'remote-b');
  assert.equal(body.path, '/mnt/rust');
  assert.notEqual(body.path, '/srv/b');
  assert.equal(state.snapshotCalls.length, 1, '仍然读了会话文档，只是把它判为不适用');
});

test('会话文档读不出来（snapshot 抛错）→ 回落 defaultEnv，200 不 500', async () => {
  const state = freshState({
    snapshot: async () => {
      throw new Error('runtime.db 正忙');
    },
  });
  state.bots.set('bot-r', { id: 'bot-r', defaultEnv: 'tider-workspace2' });
  setSettings({ sshAliases: '' });
  setEnvironments([remoteEnv()]);

  const res = await getTarget(makeApp(state), { botId: 'bot-r', conversationId: '42' });
  assert.equal(res.status, 200, '只读接口不该因为会话文档读不出来就报错');
  assert.equal((res.body as Target).env.id, 'tider-workspace2');
});

test('不传 conversationId 就不读会话文档（少一次 DB 往返）', async () => {
  const state = localBotMounted();
  setSettings({ localSshTarget: 'root@host' });

  const res = await getTarget(makeApp(state), { botId: 'bot-a', conversationId: '   ' });
  assert.equal(res.status, 200);
  assert.deepEqual(state.snapshotCalls, []);
});

test('环境不存在 / 已停用 → 404「运行环境不存在或已停用」', async () => {
  const state = freshState();
  state.bots.set('bot-missing', { id: 'bot-missing', defaultEnv: 'ghost' });
  state.bots.set('bot-off', { id: 'bot-off', defaultEnv: 'disabled-env' });
  setSettings({ sshAliases: 'ghost=g' });
  setEnvironments([remoteEnv({ id: 'disabled-env', enabled: false })]);

  const app = makeApp(state);
  const missing = await getTarget(app, { botId: 'bot-missing' });
  assert.equal(missing.status, 404);
  assert.deepEqual(missing.body, { error: '运行环境不存在或已停用' });

  const disabled = await getTarget(app, { botId: 'bot-off' });
  assert.equal(disabled.status, 404);
  assert.deepEqual(disabled.body, { error: '运行环境不存在或已停用' });
});

test('响应形状只有契约里的 7 个键，没有多余字段泄漏', async () => {
  const state = localBotMounted();
  setSettings({ localSshTarget: 'root@host' });
  const body = (await getTarget(makeApp(state), { botId: 'bot-a' })).body as Record<string, unknown>;

  assert.deepEqual(Object.keys(body).sort(), [
    'env',
    'hint',
    'path',
    'pathSource',
    'requiresAlias',
    'sshTarget',
    'vscodeUri',
  ]);
  assert.deepEqual(Object.keys(body.env as object).sort(), ['cwd', 'id', 'isLocal', 'name']);
});
