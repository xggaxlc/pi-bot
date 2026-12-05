/**
 * `GET /api/editor/target` 的路由级测试（工作台「工作区」区 / 命令面板「在 VS Code 中打开当前工作区」的唯一数据源）。
 *
 * 为什么要有这一层：纯函数的用例（`test/editor-target.test.ts`）只证明「给定输入算得对」，**算不对的输入
 * 是路由喂进去的** —— 会话 `env` 该不该压过 `bot.defaultEnv`、`bot.yaml` 里遗留的 `workspace` 会不会被当成本机
 * 目录来源、环境停用给 404 还是 200，这些都只在路由上才看得见。
 *
 * 起法：真 Hono app + 假 `Platform`（**只**实现这条接口用到的依赖：`store.getBot` / `store.resolveCwd` /
 * `harnessInstance.snapshot`）。假 store 里故意没有 `getWorkspace` / `listWorkspaces`：路由一旦再去查工作目录
 * 注册表就会 TypeError，这条接口「不再读注册表」是结构上钉住的，不靠人记得。不 import `src/server.ts`：
 * 那样会拉起整个平台（迁移、定时器、模型目录），一次路由断言要等十几秒，而且失败时看不出是哪一层。
 *
 * 环境是真读的（`getEnvironment` 每次调用都从 `<data>` 读 YAML），所以用例里写 `<data>/environments.yaml`
 * 就是「用户在设置页加了一台机器」。
 *
 * 2026-12-05 起不再有 SSH 别名 / `requiresAlias` / `hint`：SSH 目标统一 `user@host`，工作区卡片只交付目录。
 *
 * 评审整改后的口径（本文件已同步）：
 * - 主机名只认 `Host`（已过 host-guard 白名单），`x-forwarded-host` 不再参与；
 * - 本机只有一种目录来源：Bot 自己的私有工作区（`pathSource: 'bot-home'`），遗留 `workspace` 不影响；
 * - 远程一律 `user@host`；Windows 路径归一。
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
  /** 老数据里可能还写着的键：路由必须**完全**忽略它。 */
  workspace?: string | null;
  defaultEnv?: string;
}

interface SnapshotCall {
  doc: unknown;
  conversationId: number;
  context: unknown;
}

interface RouteState {
  bots: Map<string, FakeBot>;
  /** `resolveCwd(bot)` 的返回值（生产里恒为 `bots/<id>/home`）。 */
  cwd: Map<string, string>;
  /** 会话文档：`{ env, botId }` / `undefined` / 抛错都合法（最后一种由用例自己 throw）。 */
  snapshot: (conversationId: number) => Promise<{ env?: string; botId?: string } | undefined>;
  snapshotCalls: SnapshotCall[];
}

function freshState(overrides: Partial<RouteState> = {}): RouteState {
  return {
    bots: overrides.bots ?? new Map(),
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
}

/** 默认请求头：模拟局域网访问（`Host` 决定本机分支的 `user@host`）。 */
const LAN_HEADERS = { host: '192.168.1.10:3210' };
const LAN_SSH_TARGET = `${USER}@192.168.1.10`;

async function getTarget(
  app: Hono,
  query: { botId?: string; conversationId?: string; path?: string; envId?: string },
  headers: Record<string, string> = LAN_HEADERS,
): Promise<{ status: number; body: unknown }> {
  const params = new URLSearchParams();
  if (query.botId !== undefined) params.set('botId', query.botId);
  if (query.conversationId !== undefined) params.set('conversationId', query.conversationId);
  // V-1：分享路径 / 捕获的运行环境。空串也要能传（`?path=` 必须被当成「给了但没给对」）。
  if (query.path !== undefined) params.set('path', query.path);
  if (query.envId !== undefined) params.set('envId', query.envId);
  const res = await app.request(`http://localhost/api/editor/target?${params.toString()}`, { headers });
  return { status: res.status, body: await res.json() };
}

/** 一个本机 Bot：cwd 就是它的私有工作区。 */
function localBot(state: RouteState = freshState()): RouteState {
  state.bots.set('bot-a', { id: 'bot-a' });
  state.cwd.set('bot-a', `${data}/bots/bot-a/home`);
  return state;
}

test('缺 botId / 空白 botId → 400「botId 必填」（连库都不打）', async () => {
  const state = localBot();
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

test('本机：路径就是 Bot 私有工作区、pathSource=bot-home、uri 精确', async () => {
  const state = localBot();
  setEnvironments([]);
  const res = await getTarget(makeApp(state), { botId: 'bot-a' });

  assert.equal(res.status, 200);
  const body = res.body as Target;
  assert.equal(body.path, `${data}/bots/bot-a/home`);
  assert.equal(body.pathSource, 'bot-home');
  assert.equal(body.sshTarget, LAN_SSH_TARGET);
  // 逐段编码：`/` 保留，`@` 留在 authority 段
  assert.equal(
    body.vscodeUri,
    `vscode://vscode-remote/ssh-remote+${LAN_SSH_TARGET}${data}/bots/bot-a/home`,
  );
  assert.deepEqual(body.env, { id: 'local', name: os.hostname(), isLocal: true, cwd: `${data}/bots/bot-a/home` });
});

test('本机：工作区路径里的空格与中文逐段编码（浏览器不会把它当 fragment / query）', async () => {
  const state = freshState();
  state.bots.set('bot-a', { id: 'bot-a' });
  state.cwd.set('bot-a', '/mnt/www/我的 工作区#1');

  const body = (await getTarget(makeApp(state), { botId: 'bot-a' })).body as Target;
  assert.equal(body.path, '/mnt/www/我的 工作区#1');
  assert.equal(
    body.vscodeUri,
    `vscode://vscode-remote/ssh-remote+${LAN_SSH_TARGET}/mnt/www/%E6%88%91%E7%9A%84%20%E5%B7%A5%E4%BD%9C%E5%8C%BA%231`,
  );
});

test('本机无 workspace：pathSource=bot-home（路径是 Bot 自己的 home）', async () => {
  const state = freshState();
  state.bots.set('bot-home', { id: 'bot-home' });
  state.cwd.set('bot-home', `${data}/bots/bot-home/home`);

  const body = (await getTarget(makeApp(state), { botId: 'bot-home' })).body as Target;
  assert.equal(body.path, `${data}/bots/bot-home/home`);
  assert.equal(body.pathSource, 'bot-home');
});

test('本机：bot.yaml 里遗留的 workspace（id 或裸路径）都不影响路径与来源', async () => {
  for (const legacy of ['ws-gone', '/mnt/gone-legacy']) {
    const state = freshState();
    state.bots.set('bot-legacy', { id: 'bot-legacy', workspace: legacy });
    // 生产里 `resolveCwd` 恒为 home；这里把假 store 的 cwd 也设成 home，断言路由原样透传。
    state.cwd.set('bot-legacy', `${data}/bots/bot-legacy/home`);

    const body = (await getTarget(makeApp(state), { botId: 'bot-legacy' })).body as Target;
    assert.equal(body.path, `${data}/bots/bot-legacy/home`, `workspace=${legacy}`);
    assert.equal(body.pathSource, 'bot-home', `workspace=${legacy} 时来源只能是 bot-home`);
    assert.equal(body.vscodeUri, `vscode://vscode-remote/ssh-remote+${LAN_SSH_TARGET}${data}/bots/bot-legacy/home`);
  }
});

test('主机名只认 Host：带端口去端口、IPv6 字面量截到 ]、缺 Host 回 localhost、x-forwarded-host 不再生效', async () => {
  const state = localBot();
  const app = makeApp(state);

  const lan = (await getTarget(app, { botId: 'bot-a' }, { host: '192.168.9.123:3210' })).body as Target;
  assert.equal(lan.sshTarget, `${USER}@192.168.9.123`, 'Host 去端口');

  // `x-forwarded-host` 是客户端可伪造的，不参与推断。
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

test('远程环境（22 端口）：path=env.cwd、sshTarget=user@host', async () => {
  const state = freshState();
  state.bots.set('bot-r', { id: 'bot-r', defaultEnv: 'tider-workspace2' });
  setEnvironments([remoteEnv()]);

  const body = (await getTarget(makeApp(state), { botId: 'bot-r' })).body as Target;
  assert.equal(body.path, '/mnt/rust');
  assert.equal(body.pathSource, 'env-cwd');
  assert.equal(body.sshTarget, 'root@192.168.9.123');
  assert.equal(body.vscodeUri, 'vscode://vscode-remote/ssh-remote+root@192.168.9.123/mnt/rust');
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

test('远程非 22 端口：仍是一律 user@host，不再判断端口', async () => {
  const state = freshState();
  state.bots.set('bot-r', { id: 'bot-r', defaultEnv: 'remote-2222' });
  setEnvironments([remoteEnv({ id: 'remote-2222', host: '10.0.0.9', port: 2222, cwd: '/srv/app' })]);

  const body = (await getTarget(makeApp(state), { botId: 'bot-r' })).body as Target;
  assert.equal(body.sshTarget, 'root@10.0.0.9');
  assert.equal(body.vscodeUri, 'vscode://vscode-remote/ssh-remote+root@10.0.0.9/srv/app');
});

test('远程带 identityFile：密钥路径一个字都不出口', async () => {
  const keyFile = path.join(data, 'id_ed25519');
  fs.writeFileSync(keyFile, 'dummy', { mode: 0o600 });

  const state = freshState();
  state.bots.set('bot-r', { id: 'bot-r', defaultEnv: 'keyed' });
  setEnvironments([
    remoteEnv({ id: 'keyed', host: 'keyed.internal', port: 22, cwd: '/home/deploy/app', identityFile: keyFile }),
  ]);

  const res = await getTarget(makeApp(state), { botId: 'bot-r' });
  const body = res.body as Target;

  const raw = JSON.stringify(res.body);
  assert.doesNotMatch(raw, /identityFile/, '契约里不许有 identityFile 字段');
  assert.doesNotMatch(raw, /\.ssh/, '不许出现 ~/.ssh 路径');
  assert.doesNotMatch(raw, /id_ed25519/, '不许出现密钥文件名');
  assert.ok(!('identityFile' in body.env), 'env 里也不许带');
});

test('Windows 远端路径归一：`C:\\Users\\user` → `/C:/Users/user`', async () => {
  const state = freshState();
  state.bots.set('bot-win', { id: 'bot-win', defaultEnv: 'win-box' });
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
  setEnvironments([
    remoteEnv(),
    remoteEnv({ id: 'remote-2222', host: '10.0.0.9', port: 2222, cwd: '/srv/app' }),
  ]);

  const body = (await getTarget(makeApp(state), { botId: 'bot-r', conversationId: '42' })).body as Target;
  assert.equal(body.env.id, 'remote-2222', '会话里选的机器优先');
  assert.equal(body.path, '/srv/app');
  assert.equal(body.sshTarget, 'root@10.0.0.9');

  assert.equal(state.snapshotCalls.length, 1);
  assert.equal(state.snapshotCalls[0]?.conversationId, 42, '会话 id 转成数字再查文档');
  assert.equal(state.snapshotCalls[0]?.doc, AppThread, '读的是 app.thread 文档');
  assert.equal(state.snapshotCalls[0]?.context, BACKGROUND_CONTEXT, '后台上下文（没有 prompt 也能读）');
});

test('会话 env 为「本机」时压过远程 defaultEnv：回到本机分支', async () => {
  const state = freshState({ snapshot: async () => ({ env: 'local' }) });
  state.bots.set('bot-r', { id: 'bot-r', defaultEnv: 'tider-workspace2' });
  state.cwd.set('bot-r', '/data/bots/bot-r/home');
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
  setEnvironments([remoteEnv()]);

  const res = await getTarget(makeApp(state), { botId: 'bot-r', conversationId: '42' });
  assert.equal(res.status, 200, '只读接口不该因为会话文档读不出来就报错');
  assert.equal((res.body as Target).env.id, 'tider-workspace2');
});

test('不传 conversationId 就不读会话文档（少一次 DB 往返）', async () => {
  const state = localBot();
  const res = await getTarget(makeApp(state), { botId: 'bot-a', conversationId: '   ' });
  assert.equal(res.status, 200);
  assert.deepEqual(state.snapshotCalls, []);
});

test('环境不存在 / 已停用 → 404「运行环境不存在或已停用」', async () => {
  const state = freshState();
  state.bots.set('bot-missing', { id: 'bot-missing', defaultEnv: 'ghost' });
  state.bots.set('bot-off', { id: 'bot-off', defaultEnv: 'disabled-env' });
  setEnvironments([remoteEnv({ id: 'disabled-env', enabled: false })]);

  const app = makeApp(state);
  const missing = await getTarget(app, { botId: 'bot-missing' });
  assert.equal(missing.status, 404);
  assert.deepEqual(missing.body, { error: '运行环境不存在或已停用' });

  const disabled = await getTarget(app, { botId: 'bot-off' });
  assert.equal(disabled.status, 404);
  assert.deepEqual(disabled.body, { error: '运行环境不存在或已停用' });
});

test('响应形状只有契约里的 5 个键，没有多余字段泄漏', async () => {
  const state = localBot();
  const body = (await getTarget(makeApp(state), { botId: 'bot-a' })).body as Record<string, unknown>;

  assert.deepEqual(Object.keys(body).sort(), ['env', 'path', 'pathSource', 'sshTarget', 'vscodeUri']);
  assert.deepEqual(Object.keys(body.env as object).sort(), ['cwd', 'id', 'isLocal', 'name']);
});

// -----------------------------------------------------------------------------
// V-1：可选参数 `path` / `envId`（聊天里的工作区卡片）
//
// 三条不变量：
//   1. 没有 `path` 时行为**完全不变**（上面那些用例就是回归网，这里再钉一次 pathSource）；
//   2. 有 `path` 时打开的就是那个目录（可以在 Bot 私有目录之外），本机由这台服务器验存在性；
//   3. `envId` 一旦给了就压过会话 / Bot 默认环境 —— 用户之后改了默认环境，旧卡片仍要打开当时那台机器。
// -----------------------------------------------------------------------------

test('无 path 时行为不变：本机仍打开 bot-home', async () => {
  const state = localBot();
  const body = (await getTarget(makeApp(state), { botId: 'bot-a' })).body as Target;
  assert.equal(body.pathSource, 'bot-home');
  assert.equal(body.path, `${data}/bots/bot-a/home`);
});

test('本机 + 分享路径（Bot 私有目录之外）：pathSource=shared-path，uri 指向分享目录', async () => {
  const shared = fs.mkdtempSync(path.join(data, 'elsewhere-'));
  const state = localBot();

  const res = await getTarget(makeApp(state), { botId: 'bot-a', path: shared });
  assert.equal(res.status, 200);
  const body = res.body as Target;
  assert.equal(body.path, shared);
  assert.equal(body.pathSource, 'shared-path');
  assert.equal(body.vscodeUri, `vscode://vscode-remote/ssh-remote+${LAN_SSH_TARGET}${shared}`);
  // `env.cwd` 仍是 Bot 自己的私有工作区：分享的是「要打开什么」，不是「Bot 的工作目录变了」
  assert.equal(body.env.cwd, `${data}/bots/bot-a/home`);
});

test('本机 + 分享路径含空格与 #：逐段编码，不会打开到上层目录', async () => {
  const parent = fs.mkdtempSync(path.join(data, 'enc-'));
  const shared = path.join(parent, '我的 项目#2');
  fs.mkdirSync(shared);
  const state = localBot();

  const body = (await getTarget(makeApp(state), { botId: 'bot-a', path: shared })).body as Target;
  assert.equal(
    body.vscodeUri,
    `vscode://vscode-remote/ssh-remote+${LAN_SSH_TARGET}${parent}/%E6%88%91%E7%9A%84%20%E9%A1%B9%E7%9B%AE%232`,
  );
});

test('本机 + 分享路径非法：不存在 404、是文件 400、相对 / ~ / 空串 400 —— 且一条都不读会话文档', async () => {
  const state = localBot();
  const app = makeApp(state);
  const file = path.join(data, 'plain-share.txt');
  fs.writeFileSync(file, 'x', 'utf8');

  const missing = await getTarget(app, { botId: 'bot-a', path: path.join(data, 'no-such-shared') });
  assert.equal(missing.status, 404);
  assert.match(String((missing.body as { error: string }).error), /目录不存在/);

  const notDir = await getTarget(app, { botId: 'bot-a', path: file });
  assert.equal(notDir.status, 400);
  assert.match(String((notDir.body as { error: string }).error), /不是目录/);

  for (const bad of ['src/features', '~/pi-bot', '']) {
    const res = await getTarget(app, { botId: 'bot-a', path: bad });
    assert.equal(res.status, 400, `path=${JSON.stringify(bad)} 必须是 400`);
    assert.match(String((res.body as { error: string }).error), /绝对路径/);
  }

  // 参数校验在取数之前：这些请求都不该去读会话文档。
  assert.equal(state.snapshotCalls.length, 0);
});

test('远程 + 分享路径：不在本机 stat（本机不存在的路径照样成功），path 原样、pathSource=shared-path', async () => {
  const remotePath = '/home/deploy/project';
  assert.equal(fs.existsSync(remotePath), false, '前置：这条路径不能在测试机上存在');
  setEnvironments([remoteEnv()]);

  const state = freshState();
  state.bots.set('bot-r', { id: 'bot-r' });
  const body = (await getTarget(makeApp(state), { botId: 'bot-r', path: remotePath, envId: 'tider-workspace2' }))
    .body as Target;

  assert.equal(body.path, remotePath);
  assert.equal(body.pathSource, 'shared-path');
  assert.equal(body.env.id, 'tider-workspace2');
  assert.equal(body.vscodeUri, `vscode://vscode-remote/ssh-remote+root@192.168.9.123${remotePath}`);
});

test('Windows 远端 + 分享路径：path 原样，URI 归一到 /C:/…', async () => {
  setEnvironments([remoteEnv({ id: 'win-box', host: 'win.internal', cwd: 'C:\\Users\\user' })]);
  const state = freshState();
  state.bots.set('bot-r', { id: 'bot-r' });

  const body = (await getTarget(makeApp(state), {
    botId: 'bot-r',
    path: 'C:\\work\\proj',
    envId: 'win-box',
  })).body as Target;
  assert.equal(body.path, 'C:\\work\\proj');
  // 冒号本来就逐段编码（`buildVscodeRemoteUri` 的既有行为，与 `env.cwd` 那条路径一致），这里不另立规矩。
  assert.equal(body.vscodeUri, `vscode://vscode-remote/ssh-remote+${body.sshTarget}/C%3A/work/proj`);
  assert.match(body.sshTarget, /^root@win\.internal$/);
});

test('envId 存在 / 停用 / 不存在：压过会话环境，停用与不存在都是 404', async () => {
  setEnvironments([remoteEnv(), remoteEnv({ id: 'off-box', host: '10.0.0.11', enabled: false })]);

  // 会话文档说本机，但请求带了 envId：以请求为准（卡片要打开分享那一刻的机器）。
  const state = freshState();
  state.bots.set('bot-a', { id: 'bot-a' });
  state.cwd.set('bot-a', `${data}/bots/bot-a/home`);
  state.snapshot = async () => ({ botId: 'bot-a', env: 'local' });

  const remote = (await getTarget(makeApp(state), {
    botId: 'bot-a',
    conversationId: '42',
    path: '/home/deploy/project',
    envId: 'tider-workspace2',
  })).body as Target;
  assert.equal(remote.env.id, 'tider-workspace2');
  assert.equal(remote.env.isLocal, false);
  assert.equal(state.snapshotCalls.length, 0, '给了 envId 就不该再去读会话文档');

  const disabled = await getTarget(makeApp(state), {
    botId: 'bot-a',
    path: '/home/deploy/project',
    envId: 'off-box',
  });
  assert.equal(disabled.status, 404);
  assert.deepEqual(disabled.body, { error: '运行环境不存在或已停用' });

  const unknown = await getTarget(makeApp(state), { botId: 'bot-a', path: '/home/ubuntu/x', envId: 'ghost' });
  assert.equal(unknown.status, 404);
  assert.deepEqual(unknown.body, { error: '运行环境不存在或已停用' });
});

test('envId=local：显式走本机分支，分享路径仍按本机校验', async () => {
  setEnvironments([]);
  const shared = fs.mkdtempSync(path.join(data, 'local-share-'));
  const state = localBot();

  const body = (await getTarget(makeApp(state), { botId: 'bot-a', path: shared, envId: 'local' })).body as Target;
  assert.equal(body.env.isLocal, true);
  assert.equal(body.pathSource, 'shared-path');
  assert.equal(body.path, shared);

  const missing = await getTarget(makeApp(state), {
    botId: 'bot-a',
    path: path.join(data, 'nope-local'),
    envId: 'local',
  });
  assert.equal(missing.status, 404);
});
