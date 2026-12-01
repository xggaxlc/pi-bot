/**
 * 外部 ACP 智能体的工作目录边界（P0）：`cwd` 只能在平台数据目录之外。
 *
 * 以前 `resolveWorkingDir` 只挡 `secrets/` 和 `auth.json`，于是把 `cwd` 配成别的 Bot 的 home、`bots/`、
 * `runtime.db` 所在目录，都等于把平台的配置、会话库、别的 Bot 的记忆摊给外部进程。这里一路走真路径：
 * 真路由建 Bot、真 `acp.json`、真 spawn 假智能体，只有模型是假的。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';

const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-cwd-'));
const dataDir = path.join(testDir, 'data');
const outsideDir = path.join(testDir, 'outside-project');
fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
fs.mkdirSync(path.join(dataDir, 'secrets'), { recursive: true, mode: 0o700 });
fs.mkdirSync(outsideDir, { recursive: true });

process.env.PI_BOT_DATA = dataDir;
process.env.PI_BOT_NO_SERVE = '1';

const { app, platform } = await import('../src/server.js');
const { closeAllAcpClients } = await import('../src/runtime/acp-manager.js');

const fixturePath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/fake-acp-agent.mjs');

await platform.ready;

after(async () => {
  await closeAllAcpClients();
  await platform.stop();
  fs.rmSync(testDir, { recursive: true, force: true });
});

async function apiJson(method: string, urlPath: string, body?: unknown): Promise<{ status: number; data: any }> {
  const res = await app.request(urlPath, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: res.status, data };
}

async function waitFor<T>(
  check: () => T | Promise<T>,
  label: string,
  timeoutMs = 20_000,
): Promise<Exclude<T, false | undefined>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value as Exclude<T, false | undefined>;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(`waitFor timed out: ${label}`);
}

/** 配一个假的 ACP 智能体（只换目录，其余固定）。 */
async function configureAgent(id: string, cwd: string): Promise<void> {
  const res = await apiJson('PUT', `/api/acp/${encodeURIComponent(id)}`, {
    name: `Agent ${id}`,
    description: 'Fake ACP Agent',
    command: process.execPath,
    args: [fixturePath],
    cwd,
  });
  assert.equal(res.status, 200, JSON.stringify(res.data));
}

async function createBot(name: string, agentId?: string): Promise<{ id: string; workspace: string }> {
  const res = await apiJson('POST', '/api/bots', { name, ...(agentId ? { acpAgentId: agentId } : {}) });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  const bot = platform.store.requireBot(res.data.id as string);
  return { id: bot.id, workspace: platform.store.resolveCwd(bot) };
}

/** 发一句，等这一轮收尾，把最后一条助手回复（含失败文案）原样返回。 */
async function sendAndCollect(botId: string, text: string): Promise<{ conversationId: string; reply: string }> {
  const sent = await apiJson('POST', `/api/bots/${encodeURIComponent(botId)}/messages`, { text });
  assert.equal(sent.status, 200, JSON.stringify(sent.data));
  const conversationId = String(sent.data.conversationId);
  const entry = await waitFor(async () => {
    const res = await apiJson('GET', `/api/threads/${encodeURIComponent(conversationId)}`);
    const entries = Array.isArray(res.data?.entries) ? res.data.entries : [];
    const assistant = entries.filter((item: any) => item.role === 'assistant');
    if (assistant.length === 0) return undefined;
    if (res.data?.live?.running) return undefined;
    return assistant[assistant.length - 1];
  }, `reply for ${botId}`);
  return { conversationId, reply: String(entry.text ?? '') };
}

async function expectRejected(cwd: string, expected: RegExp, label: string): Promise<void> {
  const agentId = `fake-cwd-${label}`;
  await configureAgent(agentId, cwd);
  const bot = await createBot(`cwd-${label}`, agentId);
  const { reply } = await sendAndCollect(bot.id, 'CHECK_CWD 你好');
  assert.match(reply, expected, `${label}: ${reply}`);
  assert.equal(reply.includes('turn=1'), false, `${label}: 智能体不该真的跑起来`);
  assert.equal(reply.includes('cwd='), false, `${label}: 不该有 cwd 回显`);
}

test('cwd 指到平台数据目录（含别的 Bot 的 home、bots/、库文件所在目录）一律拒绝', async () => {
  const other = await createBot('别的 Bot');
  const cases: Array<[string, string]> = [
    [dataDir, 'data-root'],
    [path.join(dataDir, 'bots'), 'bots-dir'],
    [path.join(dataDir, 'bots', other.id, 'home'), 'other-bot-home'],
    [path.join(dataDir, 'secrets'), 'secrets'],
  ];
  for (const [cwd, label] of cases) {
    await expectRejected(cwd, /安全限制：外部 ACP 智能体的工作目录必须在平台数据目录之外|安全限制：禁止在平台凭据目录内运行外部 ACP 智能体/, label);
  }
});

test('cwd 不存在、或者是个文件：直接报错，不偷偷换成工作区', async () => {
  await expectRejected(path.join(outsideDir, 'nope-missing'), /不存在或不是目录/, 'missing');
  const filePath = path.join(outsideDir, 'not-a-dir.txt');
  fs.writeFileSync(filePath, 'x\n', 'utf8');
  await expectRejected(filePath, /不存在或不是目录/, 'file');
});

test('本 Bot 自己的工作区是唯一例外：允许，而且真的在那儿跑', async () => {
  const agentId = 'fake-cwd-own';
  await configureAgent(agentId, path.join(dataDir, 'placeholder')); // 先占位，下面按 Bot 自己的 home 覆盖
  const bot = await createBot('cwd-own', agentId);
  await configureAgent(agentId, bot.workspace);
  const { reply } = await sendAndCollect(bot.id, 'CHECK_CWD 你好');
  assert.ok(reply.includes('turn=1'), reply);
  assert.ok(reply.includes(`cwd=${fs.realpathSync(bot.workspace)}`), reply);
});

test('数据目录之外：照常放行，cwd 一致（含符号链接指向外面）', async () => {
  const agentId = 'fake-cwd-outside';
  await configureAgent(agentId, outsideDir);
  const bot = await createBot('cwd-outside', agentId);
  const first = await sendAndCollect(bot.id, 'CHECK_CWD 你好');
  assert.ok(first.reply.includes('turn=1'), first.reply);
  assert.ok(first.reply.includes(`cwd=${fs.realpathSync(outsideDir)}`), first.reply);

  // 符号链接：链接本身在数据目录外，指到数据目录里 —— 得按真身判，不能按字面路径放行。
  const linkPath = path.join(outsideDir, 'link-into-data');
  fs.symlinkSync(path.join(dataDir, 'bots'), linkPath);
  await expectRejected(linkPath, /安全限制：外部 ACP 智能体的工作目录必须在平台数据目录之外/, 'symlink-into-data');
});

test('已连上的会话不会被换目录带走：改成数据目录之后的下一轮直接拒', async () => {
  const agentId = 'fake-cwd-hot';
  await configureAgent(agentId, outsideDir);
  const bot = await createBot('cwd-hot', agentId);
  const first = await sendAndCollect(bot.id, 'CHECK_CWD 第一轮');
  assert.ok(first.reply.includes(`cwd=${fs.realpathSync(outsideDir)}`), first.reply);

  await configureAgent(agentId, path.join(dataDir, 'bots'));
  const second = await apiJson('POST', `/api/bots/${encodeURIComponent(bot.id)}/messages`, { text: 'CHECK_CWD 第二轮' });
  assert.equal(second.status, 200, JSON.stringify(second.data));
  // 失败那一轮只有错误行、没有 prompt 回显，所以按「助手条目变多」等，不按文本内容等。
  const entry = await waitFor(async () => {
    const res = await apiJson('GET', `/api/threads/${encodeURIComponent(first.conversationId)}`);
    const entries = Array.isArray(res.data?.entries) ? res.data.entries : [];
    const hits = entries.filter((item: any) => item.role === 'assistant');
    if (hits.length < 2 || res.data?.live?.running) return undefined;
    return hits[hits.length - 1];
  }, 'second turn reply');
  assert.match(String(entry.text), /必须在平台数据目录之外/);
  assert.equal(String(entry.text).includes('turn=2'), false, '第二轮不该真跑起来');
});
