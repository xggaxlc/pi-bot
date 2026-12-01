/**
 * 工作目录注册表下线后的**对外契约**：HTTP 与 Bot 配置上都不再有「挂到外部工作目录」这回事。
 *
 * 这个文件跑真 `src/server.ts`（真路由 + 真 store），锁住四件事：
 *
 *   1. `/api/workspaces` 的 GET / POST 都不再存在（404），而不是「存在但返回空数组」；
 *   2. `POST /api/bots` 里带 `workspace` 不再能绑定（字段已下线，值被忽略，落盘的 bot.yaml 里没有这个键）；
 *   3. `PATCH /api/bots/:id` 里带 `workspace` 也不会写回，响应里根本没有这个键；
 *   4. `GET /api/editor/target` 对「bot.yaml 里还有遗留 workspace」的 Bot 返回 `pathSource: 'bot-home'`
 *      且路径是它自己的 home；远程环境仍返回 `env-cwd`。
 */
import './helpers/hermetic-models.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-workspace-own-dir-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const { botHome } = await import('../src/config.js');
const { saveEnvironments } = await import('../src/domain/environments.js');

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

function req(urlPath: string, method = 'GET', body?: unknown) {
  return app.request(`http://localhost${urlPath}`, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

const botYaml = (id: string): string => fs.readFileSync(path.join(data, 'bots', id, 'bot.yaml'), 'utf8');

test('1. /api/workspaces 不再存在（GET 与 POST 都是 404）', async () => {
  const get = await req('/api/workspaces');
  assert.equal(get.status, 404);
  const post = await req('/api/workspaces', 'POST', { name: 'x', path: data });
  assert.equal(post.status, 404);
});

test('2. POST /api/bots 带 workspace 不再绑定（字段被忽略，落盘没有这个键）', async () => {
  const external = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-own-dir-external-'));
  try {
    const res = await req('/api/bots', 'POST', {
      name: '想挂外部目录',
      id: 'wants-external',
      workspace: external,
    });
    assert.equal(res.status, 200, await res.clone().text());
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal('workspace' in body, false, '响应里不再有 workspace');
    const detail = (await (await req('/api/bots/wants-external')).json()) as Record<string, unknown>;
    assert.equal(detail.cwd, botHome('wants-external'), 'cwd 是 Bot 自己的私有工作区');
    assert.ok(!/^workspace:/m.test(botYaml('wants-external')), 'bot.yaml 里不该写 workspace');
  } finally {
    fs.rmSync(external, { recursive: true, force: true });
  }
});

test('3. PATCH /api/bots/:id 带 workspace 既不改 cwd 也不写回字段', async () => {
  const external = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-own-dir-patch-'));
  try {
    const created = await req('/api/bots', 'POST', { name: '改不动的 Bot', id: 'patch-target' });
    assert.equal(created.status, 200);

    const patched = await req('/api/bots/patch-target', 'PATCH', { title: '改了头衔', workspace: external });
    assert.equal(patched.status, 200, await patched.clone().text());
    const body = (await patched.json()) as Record<string, unknown>;
    assert.equal(body.title, '改了头衔', '其它字段照常更新');
    assert.equal('workspace' in body, false);
    assert.equal(body.cwd, botHome('patch-target'));

    const detail = (await (await req('/api/bots/patch-target')).json()) as Record<string, unknown>;
    assert.equal('workspace' in detail, false);
    assert.equal(detail.cwd, botHome('patch-target'));
    assert.ok(!/^workspace:/m.test(botYaml('patch-target')));
  } finally {
    fs.rmSync(external, { recursive: true, force: true });
  }
});

test('4. editor target：遗留 workspace 也返回 bot-home；远程环境仍是 env-cwd', async () => {
  const external = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-own-dir-legacy-'));
  try {
    const created = await req('/api/bots', 'POST', { name: '老数据 Bot', id: 'legacy-ws' });
    assert.equal(created.status, 200);
    // 模拟升级前的 bot.yaml：手工把 workspace 写回去（运行时不能再消费它）。
    const file = path.join(data, 'bots', 'legacy-ws', 'bot.yaml');
    fs.writeFileSync(file, `${fs.readFileSync(file, 'utf8')}workspace: ${external}\n`, 'utf8');

    const local = (await (await req('/api/editor/target?botId=legacy-ws')).json()) as {
      path: string;
      pathSource: string;
    };
    assert.equal(local.pathSource, 'bot-home');
    assert.equal(local.path, botHome('legacy-ws'));
    assert.notEqual(local.path, external);

    // 远程环境：路径仍然是那台机器的 cwd，来源 env-cwd（这次没动远程）。
    saveEnvironments({
      'box-1': {
        id: 'box-1',
        name: 'Box 1',
        host: '127.0.0.1',
        port: 22,
        user: 'deploy',
        cwd: '/srv/app',
        enabled: true,
      },
    });
    await req('/api/bots/legacy-ws', 'PATCH', { defaultEnv: 'box-1' });
    const remote = (await (await req('/api/editor/target?botId=legacy-ws')).json()) as {
      path: string;
      pathSource: string;
    };
    assert.equal(remote.pathSource, 'env-cwd');
    assert.equal(remote.path, '/srv/app');
  } finally {
    saveEnvironments({});
    fs.rmSync(external, { recursive: true, force: true });
  }
});
