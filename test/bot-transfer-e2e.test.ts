/**
 * Bot 批量导出 / 导入（跨实例迁移 v1）：**两个真实例**的往返与安全验收。
 *
 * 为什么不能只靠 `test/bot-transfer-*.test.ts`：那两份在**同一个进程**里用 `app.request()` 打路由，证明不了
 * 只有真进程才有的东西——
 *   - 备份是 `VACUUM INTO` 的子进程产物（同进程的 `app.request` 里看不出一条 WAL 里的行有没有进备份）；
 *   - `thread_index` / `ensureDmThread` / 索引重建是真 `Platform` 的行为，不是桩；
 *   - 写请求闸门（multipart 登记、跨站 Origin）与 `Content-Disposition` 只有过网络才看得见。
 *
 * 两个实例：A（源）与 B（目标）各一个子进程、各自 `PI_BOT_DATA` 临时目录、各自 3400+ 端口；只 kill 自己起的 PID。
 * 模型：A 里灌的会话用**脚本模型**（本地 SSE，见 {@link startProvider}）产生真实的 app.chat / assistant 条目；
 * B 里继续对话用的是**连不上的模型**——判据是「线程还能追加，不报 thread / 索引错」，不是模型答得好不好。
 *
 * 覆盖（规格 §7 + 任务书 1–9）：往返、冲突改名、权限不带、包内无密钥、坏包（含 >100 MiB → 413 `zip_too_large`）、
 * 版本门、token 单次使用、部分失败、备份（`VACUUM INTO` + integrity_check + manifest）、
 * 附件 / head / edits 计数、workspace / group 降级、USER.md 不动；以及本轮评审项的验收：
 * 标准工具重打包的目录项（M1）、对抗密钥表与误杀反例（M2）、导出端 `.env` 警告到达预览 / 结果（M2/M4）、
 * head / edits 说明（M4）、导出 `ids` 穿越（B1）、`Content-Length` 超限不读 body 与 chunked 正常包（B2）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { parse as parseYaml } from 'yaml';

import { readBundleZip } from '../src/util/zip-read.js';
import { crc32 } from '../src/util/zip.js';

const REPO = path.resolve(import.meta.dirname, '..');
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-transfer-e2e-'));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ------------------------------------------------------------------ 脚本模型

/**
 * 一个「问什么都答」的 OpenAI 兼容 SSE 端点。A 里的会话要真的有条目，才谈得上「entry 数一致」。
 * 回答里带请求序号：能区分第一条与第二条，不依赖时间。
 */
function startProvider(): Promise<{ port: number; close: () => void }> {
  let seq = 0;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      seq += 1;
      const text = `脚本回答 ${seq}`;
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.write(
        `data: ${JSON.stringify({
          id: `chatcmpl-${seq}`,
          object: 'chat.completion.chunk',
          created: 1,
          model: 'scripted-1',
          choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          id: `chatcmpl-${seq}`,
          object: 'chat.completion.chunk',
          created: 1,
          model: 'scripted-1',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
      void body;
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ port: (server.address() as net.AddressInfo).port, close: () => server.close() });
    });
  });
}

function modelsFile(dir: string, name: string, baseUrl: string): string {
  const file = path.join(dir, name);
  fs.writeFileSync(
    file,
    JSON.stringify({
      $schema: 'https://pi.agent/models.json',
      providers: {
        scripted: {
          name: 'Scripted provider',
          api: 'openai-completions',
          apiKey: 'sk-test',
          baseUrl,
          models: [{ id: 'scripted-1', name: 'Scripted 1', contextWindow: 100000 }],
        },
      },
    }),
    { mode: 0o600 },
  );
  return file;
}

// ------------------------------------------------------------------ 实例

interface Instance {
  name: string;
  data: string;
  port: number;
  base: string;
  child: ChildProcess;
  logs: string[];
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as net.AddressInfo).port;
      server.close(() => resolve(port));
    });
  });
}

async function startInstance(name: string, modelsPath: string): Promise<Instance> {
  const data = path.join(ROOT, name);
  fs.mkdirSync(data, { recursive: true });
  const port = await freePort();
  const logs: string[] = [];
  const env: NodeJS.ProcessEnv = { ...process.env, PI_BOT_DATA: data, PI_BOT_PORT: String(port), PI_MODELS_PATH: modelsPath };
  // 父进程可能从 `npm test` 继承 `PI_BOT_NO_SERVE`（本文件不设，但别的入口可能设）：这里必须真的监听。
  delete env.PI_BOT_NO_SERVE;
  const child = spawn(process.execPath, ['--import', 'tsx', path.join(REPO, 'test/fixtures/transfer-instance.ts')], {
    cwd: REPO,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const instance: Instance = { name, data, port, base: `http://127.0.0.1:${port}`, child, logs };
  started.push(instance);
  const collect = (chunk: Buffer) => {
    logs.push(chunk.toString('utf8'));
    if (logs.length > 400) logs.shift();
  };
  child.stdout?.on('data', collect);
  child.stderr?.on('data', collect);

  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`实例 ${name} 启动即退出（code=${child.exitCode}）：\n${logs.join('')}`);
    }
    try {
      const response = await fetch(`${instance.base}/health`);
      if (response.ok) return instance;
    } catch {
      // 还没起来
    }
    await sleep(150);
  }
  child.kill('SIGKILL');
  throw new Error(`实例 ${name} 60s 内没有就绪：\n${logs.join('')}`);
}

/** 进程级兜底：用例中途被打断时也别把子进程留成孤儿（只杀自己起的）。 */
const started: Instance[] = [];
process.on('exit', () => {
  for (const instance of started) {
    if (instance.child.exitCode === null) instance.child.kill('SIGKILL');
  }
});

async function stopInstance(instance: Instance): Promise<void> {
  if (instance.child.exitCode !== null) return;
  instance.child.kill('SIGTERM');
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (instance.child.exitCode !== null) return;
    await sleep(100);
  }
  instance.child.kill('SIGKILL');
}

// ------------------------------------------------------------------ HTTP

interface Res {
  status: number;
  headers: Headers;
  text: string;
  json: any;
  buf: Buffer;
}

async function api(
  instance: Instance,
  route: string,
  init: { method?: string; json?: unknown; form?: FormData; body?: Buffer; headers?: Record<string, string> } = {},
): Promise<Res> {
  const headers: Record<string, string> = { ...init.headers };
  let body: BodyInit | undefined;
  if (init.json !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(init.json);
  } else if (init.form) {
    body = init.form;
  } else if (init.body) {
    body = new Uint8Array(init.body);
  }
  const response = await fetch(`${instance.base}${route}`, { method: init.method ?? (body ? 'POST' : 'GET'), headers, body });
  const buf = Buffer.from(await response.arrayBuffer());
  const text = buf.toString('utf8');
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: response.status, headers: response.headers, text, json, buf };
}

/** 只要 2xx，失败时把服务端原话与实例日志一起带出来。 */
async function ok(instance: Instance, route: string, init?: Parameters<typeof api>[2]): Promise<Res> {
  const res = await api(instance, route, init);
  assert.ok(res.status >= 200 && res.status < 300, `${instance.name} ${route} → ${res.status}：${res.text}`);
  return res;
}

// ------------------------------------------------------------------ 场景夹具

async function createBot(
  instance: Instance,
  input: { id: string; name: string; soul?: string; group?: string; workspace?: string; thinkingLevel?: string },
): Promise<Record<string, any>> {
  const res = await ok(instance, '/api/bots', { json: input });
  return res.json;
}

async function dmOf(instance: Instance, botId: string): Promise<string> {
  const res = await ok(instance, `/api/bots/${botId}/thread`);
  return res.json.conversationId;
}

interface EntryRow {
  id?: string;
  kind?: string;
  text?: string;
}

async function entriesOf(instance: Instance, conversationId: string): Promise<EntryRow[]> {
  const res = await ok(instance, `/api/threads/${conversationId}/entries?limit=500`);
  return res.json.entries as EntryRow[];
}

/**
 * 订阅实例的 SSE 事件（`/api/events`），把 `event:` 名字攒起来。
 *
 * 导入完成后**别的窗口**要能自己看到新 Bot：`store.createBot` → `notify('bots')` → `markGlobal` → SSE `global`，
 * 前端收到后 250ms 防抖再拉一次 bootstrap（`web/src/app/useAppEvents.ts`）。这条链路不靠刷新页面。
 */
function startSse(instance: Instance): { events: { name: string; data: string }[]; stop: () => void } {
  const controller = new AbortController();
  const events: { name: string; data: string }[] = [];
  void (async () => {
    try {
      const response = await fetch(`${instance.base}/api/events`, {
        signal: controller.signal,
        headers: { accept: 'text/event-stream' },
      });
      const decoder = new TextDecoder();
      let buffer = '';
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        buffer += decoder.decode(chunk, { stream: true });
        let end = buffer.indexOf('\n\n');
        while (end >= 0) {
          const frame = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const name = /^event:\s*(.+)$/m.exec(frame);
          if (name) events.push({ name: name[1].trim(), data: frame });
          end = buffer.indexOf('\n\n');
        }
      }
    } catch {
      /* abort / 连接结束都算正常收尾 */
    }
  })();
  return { events, stop: () => controller.abort() };
}

async function waitFor<T>(label: string, check: () => Promise<T | undefined>, timeoutMs = 30_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value !== undefined) return value;
    await sleep(100);
  }
  throw new Error(`超时：${label}`);
}

/** 发一条消息并等它真的落进会话（用户条目 + 模型答复都在）。 */
async function say(instance: Instance, botId: string, text: string): Promise<string> {
  const res = await ok(instance, `/api/bots/${botId}/messages`, { json: { text } });
  const conversationId = String(res.json.conversationId);
  await waitFor(`会话里出现「${text}」`, async () => {
    const entries = await entriesOf(instance, conversationId);
    return entries.some((entry) => entry.kind === 'app.chat' && String(entry.text ?? '').includes(text)) ? true : undefined;
  });
  await waitFor(`「${text}」得到答复`, async () => {
    const entries = await entriesOf(instance, conversationId);
    return entries.some((entry) => String(entry.text ?? '').includes('脚本回答')) ? true : undefined;
  });
  return conversationId;
}

function writeFileDeep(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
}

/** 记忆三件套：MEMORY.md / topics / journal（导出端按这三个位置收集，规格 §2）。 */
function seedMemory(dataDir: string, botId: string): void {
  const dir = path.join(dataDir, 'bots', botId, 'memory');
  writeFileDeep(path.join(dir, 'MEMORY.md'), '- 用户喜欢短回答\n\n<!-- topics -->\n');
  writeFileDeep(path.join(dir, 'topics', '迁移.md'), '主题：跨实例迁移\n');
  writeFileDeep(path.join(dir, 'journal', '2026-12-01.md'), '# 2026-12-01\n\n- 记一条日记\n');
}

/** 私有技能：SKILL.md + 一个辅助脚本（导出端整目录带走）。 */
function seedSkill(dataDir: string, botId: string, name: string): void {
  const dir = path.join(dataDir, 'bots', botId, 'skills', name);
  writeFileDeep(path.join(dir, 'SKILL.md'), `# ${name}\n\n只在测试里用的技能。\n`);
  writeFileDeep(path.join(dir, 'scripts', 'run.mjs'), 'console.log("skill");\n');
}

function botDirOf(dataDir: string, botId: string): string {
  return path.join(dataDir, 'bots', botId);
}

function readBotYaml(dataDir: string, botId: string): Record<string, any> {
  const file = path.join(botDirOf(dataDir, botId), 'bot.yaml');
  return parseYaml(fs.readFileSync(file, 'utf8')) as Record<string, any>;
}

// ------------------------------------------------------------------ 迁移包：导出 / 预览 / 提交

async function exportZip(instance: Instance, ids: string[], include?: Record<string, boolean>): Promise<Buffer> {
  const res = await ok(instance, '/api/bots/export', { json: { ids, ...(include ? { include } : {}) } });
  assert.equal(res.headers.get('content-type'), 'application/zip');
  return res.buf;
}

async function previewZip(instance: Instance, zip: Buffer): Promise<Res> {
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(zip)], { type: 'application/zip' }), 'bundle.zip');
  return api(instance, '/api/bots/transfer/preview', { form });
}

async function commitToken(instance: Instance, token: string, confirm = true): Promise<Res> {
  return api(instance, '/api/bots/transfer/commit', { json: { token, confirm } });
}

/** 预览 + 提交，返回提交结果（断言两步都成功）。 */
async function importZip(
  instance: Instance,
  zip: Buffer,
): Promise<{ preview: any; result: any; backup: string }> {
  const preview = await previewZip(instance, zip);
  assert.equal(preview.status, 200, `预览失败：${preview.text}`);
  const commit = await commitToken(instance, preview.json.token);
  assert.equal(commit.status, 200, `提交失败：${commit.text}`);
  return { preview: preview.json, result: commit.json, backup: commit.json.backup };
}

function zipFiles(zip: Buffer): Map<string, Buffer> {
  return new Map(readBundleZip(zip).map((entry) => [entry.path, entry.data]));
}

function bundleOf(zip: Buffer): any {
  const file = zipFiles(zip).get('bundle.json');
  assert.ok(file, '包里没有 bundle.json');
  return JSON.parse(file!.toString('utf8'));
}

/** 用给定的条目重打一个包（篡改 / 删文件都走这里，保持 CRC 与目录一致）。 */
function repack(zip: Buffer, mutate: (files: Map<string, Buffer>) => void): Buffer {
  const files = zipFiles(zip);
  mutate(files);
  return rawZip([...files].map(([name, data]) => ({ name, data })));
}

/**
 * 一个最小的 raw zip 写入器：`util/zip.ts` 的 `createZip` 会拒绝重复路径、也不给改 versionMadeBy / 外部属性，
 * 而安全用例要的正是这些「坏包」。条目一律 store（method 0），CRC 默认按真实内容算，可以按需写错。
 */
function rawZip(
  entries: Array<{
    name: string;
    data: Buffer | string;
    crc?: number;
    /** 中央目录里声称的解压后大小（默认 = 真实长度）。 */
    declaredSize?: number;
    versionMadeBy?: number;
    externalAttrs?: number;
    method?: number;
  }>,
): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const raw = typeof entry.data === 'string' ? Buffer.from(entry.data, 'utf8') : entry.data;
    const sum = entry.crc ?? crc32(raw);
    const method = entry.method ?? 0;
    const declared = entry.declaredSize ?? raw.length;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(sum, 14);
    local.writeUInt32LE(raw.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, raw);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(entry.versionMadeBy ?? 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(sum, 16);
    central.writeUInt32LE(raw.length, 20);
    central.writeUInt32LE(declared, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE((entry.externalAttrs ?? 0) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);

    offset += local.length + name.length + raw.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, eocd]);
}

/** 把一个正常的迁移包改造成「只换了 bundle.json 与指定文件」的包。 */
function tamperBundle(zip: Buffer, patch: (bundle: any) => void): Buffer {
  return repack(zip, (files) => {
    const bundle = JSON.parse(files.get('bundle.json')!.toString('utf8'));
    patch(bundle);
    files.set('bundle.json', Buffer.from(JSON.stringify(bundle, null, 2)));
  });
}

/**
 * 直接读 Central Directory 的条目名（**不用**生产的 `readBundleZip`）：目录项正是它要跳过的东西，
 * 用它来断言「包里有目录项」等于让被测实现自证。
 */
function zipEntryNames(zip: Buffer): string[] {
  const eocd = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(eocd >= 0, '找不到 ZIP 结束记录（EOCD）');
  const total = zip.readUInt16LE(eocd + 10);
  let cursor = zip.readUInt32LE(eocd + 16);
  const names: string[] = [];
  for (let index = 0; index < total; index += 1) {
    assert.equal(zip.readUInt32LE(cursor), 0x02014b50, `第 ${index} 个中央目录签名不对`);
    const nameLen = zip.readUInt16LE(cursor + 28);
    const extraLen = zip.readUInt16LE(cursor + 30);
    const commentLen = zip.readUInt16LE(cursor + 32);
    names.push(zip.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8'));
    cursor += 46 + nameLen + extraLen + commentLen;
  }
  return names;
}

/**
 * 用 Python 的 `zipfile` 把包重打一遍：标准工具（`zip -r` / Python zipfile / macOS 归档）都会写目录项，
 * 我们自己的 `createZip` 不写——M1 的现场（目录项被当成 0 字节文件 → 导入 `ensureDir` 撞 EEXIST）。
 */
function repackWithPython(zip: Buffer, outFile: string): Buffer {
  const src = `${outFile}.src.zip`;
  fs.writeFileSync(src, zip);
  const script = [
    'import sys, zipfile',
    'src, out = sys.argv[1], sys.argv[2]',
    'zin = zipfile.ZipFile(src)',
    'with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as zout:',
    '    dirs = []',
    '    for name in zin.namelist():',
    '        parts = name.split("/")[:-1]',
    '        for index in range(1, len(parts) + 1):',
    '            folder = "/".join(parts[:index]) + "/"',
    '            if folder not in dirs:',
    '                dirs.append(folder)',
    '                zout.mkdir(folder)',
    '        zout.writestr(name, zin.read(name))',
  ].join('\n');
  execFileSync('python3', ['-c', script, src, outFile], { stdio: 'pipe' });
  return fs.readFileSync(outFile);
}

interface RawResponse {
  statusLine: string;
  headers: string;
  body: string;
  elapsed: number;
}

/**
 * 裸 TCP 请求：只发请求头 + 一小段 body 前缀，剩下的永远不发。用来证明「`Content-Length` 超限时服务端不读 body 就回 413」——
 * 如果它要等 101 MiB 读完，这里只会在超时后失败，而不是断言一个数字。
 */
function rawHttp(port: number, head: string, bodyPrefix: Buffer = Buffer.alloc(0), timeoutMs = 5_000): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const at = Date.now();
    const socket = net.connect(port, '127.0.0.1');
    const chunks: Buffer[] = [];
    let settled = false;
    let timer: NodeJS.Timeout;
    const settle = (error: Error | RawResponse) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error instanceof Error) reject(error);
      else resolve(error);
    };
    timer = setTimeout(() => {
      settle(
        new Error(
          `服务端 ${timeoutMs}ms 内没有回响应（只发了请求头、一个 body 字节都没发）：已收到 ${JSON.stringify(
            Buffer.concat(chunks).toString('utf8').slice(0, 200),
          )}`,
        ),
      );
    }, timeoutMs);
    socket.on('connect', () => {
      socket.write(head);
      if (bodyPrefix.length > 0) socket.write(bodyPrefix);
    });
    socket.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
      const buffer = Buffer.concat(chunks);
      const end = buffer.indexOf('\r\n\r\n');
      if (end < 0) return;
      const headerText = buffer.subarray(0, end).toString('latin1');
      const lengthMatch = /content-length:\s*(\d+)/i.exec(headerText);
      const bodyLength = lengthMatch ? Number(lengthMatch[1]) : 0;
      if (buffer.length < end + 4 + bodyLength) return;
      settle({
        statusLine: headerText.split('\r\n')[0],
        headers: headerText,
        body: buffer.subarray(end + 4, end + 4 + bodyLength).toString('utf8'),
        elapsed: Date.now() - at,
      });
    });
    socket.on('error', (error) => settle(error));
    socket.on('close', () => settle(new Error('连接在收到完整响应前就断了')));
  });
}

/** 用 chunked（无 `Content-Length`）上传一个真实迁移包：走 _readStreamWithLimit_ 那条边读边数的路。 */
async function previewChunked(instance: Instance, zip: Buffer): Promise<Res> {
  const boundary = `----pi-bot-transfer-${Date.now().toString(16)}`;
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="bundle.zip"\r\nContent-Type: application/zip\r\n\r\n`,
    'utf8',
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(head));
      controller.enqueue(new Uint8Array(zip));
      controller.enqueue(new Uint8Array(tail));
      controller.close();
    },
  });
  // `duplex: 'half'` 是 Node fetch 对流式 body 的要求（否则直接抛 TypeError）；不带 content-length → chunked。
  const response = await fetch(`${instance.base}/api/bots/transfer/preview`, {
    method: 'POST',
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    body,
    duplex: 'half',
  } as RequestInit & { duplex: 'half' });
  const buf = Buffer.from(await response.arrayBuffer());
  const text = buf.toString('utf8');
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: response.status, headers: response.headers, text, json, buf };
}

// ------------------------------------------------------------------ 实例生命周期

let A: Instance;
let B: Instance;
let provider: { port: number; close: () => void };

// 目标实例 B 自带一份 USER.md：导入**不能**覆盖它（规格 §4.6）。
const USER_B = '# 用户画像\n\n- 目标实例原样保留\n';

test.before(async () => {
  provider = await startProvider();
  const modelsAlive = modelsFile(ROOT, 'models-a.json', `http://127.0.0.1:${provider.port}/v1`);
  // B 的模型故意指向一个没人监听的端口：判据是「线程还能继续」，不是「模型答得出」。
  const modelsDead = modelsFile(ROOT, 'models-b.json', 'http://127.0.0.1:1/v1');
  A = await startInstance('A', modelsAlive);
  B = await startInstance('B', modelsDead);
  fs.writeFileSync(path.join(B.data, 'USER.md'), USER_B, 'utf8');
});

test.after(async () => {
  await stopInstance(A);
  await stopInstance(B);
  provider.close();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

// ------------------------------------------------------------------ 1. 往返

test('往返 A→B：设置 / 记忆 / 技能 / DM 会话齐全，entry 数一致，导入后能继续追加', async () => {
  const bot = await createBot(A, {
    id: 'alpha',
    name: '迁移甲',
    soul: '# 你是一只被迁移的 Bot\n\n只回答一句话。\n',
    thinkingLevel: 'medium',
  });
  seedMemory(A.data, bot.id);
  seedSkill(A.data, bot.id, 'demo-skill');
  const conversationId = await say(A, bot.id, '第一条');
  await say(A, bot.id, '第二条');
  // 非 app.chat 的条目：话题重置会追加一条 `pi.reset`（导出必须原样带走 kind）。
  await ok(A, `/api/threads/${conversationId}/reset`, { json: {} });
  // 客户端看得到的条目（`/entries` 会过滤掉 `pi.reset` 这类话题标记，条数对账走下面的原始记录）。
  const clientRows = await entriesOf(A, conversationId);
  assert.ok(clientRows.length >= 3, `A 的会话只有 ${clientRows.length} 条`);

  // 导出是**只读**路由（规格 §3.1）：源实例的 bot.yaml 一个字节都不该动。
  const yamlBefore = fs.readFileSync(path.join(botDirOf(A.data, bot.id), 'bot.yaml'), 'utf8');
  const exported = await ok(A, '/api/bots/export', { json: { ids: [bot.id] } });
  assert.match(
    exported.headers.get('content-disposition') ?? '',
    /^attachment; filename="pi-bot-bots-\d{8}-\d{6}\.zip"$/,
    '下载文件名不是规格里的形状',
  );
  assert.equal(exported.headers.get('cache-control'), 'no-store');
  const zip = exported.buf;
  assert.equal(fs.readFileSync(path.join(botDirOf(A.data, bot.id), 'bot.yaml'), 'utf8'), yamlBefore);
  const bundle = bundleOf(zip);
  assert.deepEqual(bundle.options, { memory: true, skills: true, conversations: true });
  assert.equal(bundle.bots.length, 1);
  const meta = bundle.bots[0];
  assert.equal(meta.id, 'alpha');
  assert.equal(meta.name, '迁移甲');
  assert.equal(meta.title, '');
  assert.equal(meta.thinkingLevel, 'medium');
  assert.deepEqual(meta.model, { provider: 'scripted', modelId: 'scripted-1' });
  assert.deepEqual(meta.memory.files.sort(), ['MEMORY.md', 'journal/2026-12-01.md', 'topics/迁移.md']);
  assert.deepEqual(meta.skills.map((item: any) => item.path), ['bots/alpha/skills/demo-skill/SKILL.md']);
  assert.equal(meta.conversations.length, 1);
  const sourceEntries = JSON.parse(zipFiles(zip).get(meta.conversations[0].path)!.toString('utf8')).entries;
  assert.equal(meta.conversations[0].entries, sourceEntries.length, 'bundle 里的 entries 数与会话文件不符');
  assert.ok(sourceEntries.length >= 5, `会话只有 ${sourceEntries.length} 条，太少了`);
  // `head` / `edits` 不再丢：包里的计数是「导入时要重映射多少条」，条目自带包内引用键 `ref`（源 entry id）。
  assert.equal(meta.conversations[0].dropped.attachments, 0);
  assert.equal(meta.conversations[0].dropped.edits, 0);
  assert.ok(meta.conversations[0].dropped.head >= 1, '带 head 的条目没有被计数');
  const allowedEntryKeys = ['kind', 'model', 'data', 'ref', 'head', 'edits'];
  for (const entry of sourceEntries) {
    assert.equal(typeof entry.ref, 'string', '会话文件里的 entry 没有包内引用键 ref');
    assert.deepEqual(
      Object.keys(entry).filter((key: string) => !allowedEntryKeys.includes(key)),
      [],
      '会话文件里出现多余字段',
    );
  }
  // 话题重置（`pi.reset` / ResetEntry）的 `head: 'self'` 必须原样带走。
  const resetEntry = sourceEntries.find((entry: any) => entry.kind === 'pi.reset');
  assert.ok(resetEntry, 'A 的会话里没有 pi.reset');
  assert.equal(resetEntry.head, 'self', 'ResetEntry 的 head 不是 self');

  // 预览**不建 Bot、不写库**（规格 §3.2）：先单独预览一次，目标实例的 Bot 列表与磁盘都不变。
  const botsBefore = ((await ok(B, '/api/bots')).json as { id: string }[]).map((item) => item.id).sort();
  const previewOnly = await previewZip(B, zip);
  assert.equal(previewOnly.status, 200, previewOnly.text);
  const botsAfterPreview = ((await ok(B, '/api/bots')).json as { id: string }[]).map((item) => item.id).sort();
  assert.deepEqual(botsAfterPreview, botsBefore, '预览就把 Bot 建出来了');
  assert.equal(fs.existsSync(botDirOf(B.data, 'alpha')), false, '预览就写了 Bot 目录');

  const sse = startSse(B);
  const commit = await commitToken(B, previewOnly.json.token);
  assert.equal(commit.status, 200, commit.text);
  // 导入写完库要给所有窗口一个 `global: bots`（否则侧栏要手动刷新才看得到新 Bot）。
  await waitFor(
    '导入后的 global(bots) 事件',
    async () =>
      (sse.events.some((event) => event.name === 'global' && event.data.includes('"what":"bots"')) ? true : undefined),
    8_000,
  );
  sse.stop();
  const { preview, result } = { preview: previewOnly.json, result: commit.json };
  assert.equal(preview.bots[0].sourceId, 'alpha');
  assert.equal(preview.bots[0].targetId, 'alpha');
  assert.equal(preview.bots[0].renamed, false);
  assert.deepEqual(preview.bots[0].counts, {
    memoryFiles: 3,
    skills: 1,
    conversations: 1,
    entries: sourceEntries.length,
  });
  assert.deepEqual(result.created, [{ sourceId: 'alpha', targetId: 'alpha' }]);
  assert.deepEqual(result.failed, []);

  // 设置：白名单字段都在，人格与模型照搬。
  const imported = (await ok(B, '/api/bots/alpha')).json;
  assert.equal(imported.name, '迁移甲');
  assert.equal(imported.thinkingLevel, 'medium');
  assert.deepEqual(imported.model, { provider: 'scripted', modelId: 'scripted-1' });
  const soulB = fs.readFileSync(path.join(botDirOf(B.data, 'alpha'), 'SOUL.md'), 'utf8');
  assert.match(soulB, /被迁移的 Bot/);

  // 记忆与技能：逐字节一致。
  assert.equal(
    fs.readFileSync(path.join(botDirOf(B.data, 'alpha'), 'memory', 'MEMORY.md'), 'utf8'),
    fs.readFileSync(path.join(botDirOf(A.data, 'alpha'), 'memory', 'MEMORY.md'), 'utf8'),
  );
  assert.equal(
    fs.readFileSync(path.join(botDirOf(B.data, 'alpha'), 'memory', 'topics', '迁移.md'), 'utf8'),
    '主题：跨实例迁移\n',
  );
  assert.equal(fs.existsSync(path.join(botDirOf(B.data, 'alpha'), 'memory', 'journal', '2026-12-01.md')), true);
  assert.equal(
    fs.readFileSync(path.join(botDirOf(B.data, 'alpha'), 'skills', 'demo-skill', 'scripts', 'run.mjs'), 'utf8'),
    'console.log("skill");\n',
  );

  // DM 会话：ensureDmThread 拿到的就是重建出来的那条。
  const importedDm = await dmOf(B, 'alpha');
  const after = await entriesOf(B, importedDm);
  const textOf = (rows: EntryRow[]) => rows.map((row) => String(row.text ?? '')).join('\n');
  assert.match(textOf(after), /第一条/);
  assert.match(textOf(after), /第二条/);

  // 条目数一致：用「从 B 再导一次」对账（导出端读的是 pi-durable 的原始记录，客户端的 /entries 会过滤掉
  // `pi.reset` 这类话题标记，拿它数条数会差一条）。
  const reexport = await exportZip(B, ['alpha']);
  const reMeta = bundleOf(reexport).bots[0];
  assert.equal(reMeta.conversations.length, 1);
  assert.equal(reMeta.conversations[0].entries, meta.conversations[0].entries, '导入后的 entry 数与导出时不符');
  const sourceConv = JSON.parse(zipFiles(zip).get(meta.conversations[0].path)!.toString('utf8'));
  const importedConv = JSON.parse(zipFiles(reexport).get(reMeta.conversations[0].path)!.toString('utf8'));
  assert.equal(importedConv.entries.length, sourceConv.entries.length, '导入后的 entry 条数不对劲');
  // 内容（kind / model / data）逐条一致。`ref` / `head` / `edits` 是目标实例重新分配的 entry id，
  // 这里断言**指向关系**：源 head / edits.target 对应的位置，在导入后指向该位置的新 ref。
  const sourceRefs = sourceConv.entries.map((entry: any) => entry.ref);
  const importedRefs = importedConv.entries.map((entry: any) => entry.ref);
  for (let index = 0; index < sourceConv.entries.length; index += 1) {
    const source = sourceConv.entries[index];
    const importedEntry = importedConv.entries[index];
    for (const key of ['kind', 'model', 'data']) {
      assert.deepEqual(importedEntry[key], source[key], `第 ${index} 条 entry 的 ${key} 变了`);
    }
    if (source.head === 'self') {
      assert.equal(importedEntry.head, 'self', `第 ${index} 条的 head: self 丢了`);
    } else if (source.head !== undefined) {
      const target = sourceRefs.indexOf(source.head);
      assert.ok(target >= 0, `第 ${index} 条的 head 指向包内不存在的 entry`);
      assert.equal(
        importedEntry.head,
        importedRefs[target],
        `第 ${index} 条的 head 没重映射到目标实例的对应 entry`,
      );
    } else {
      assert.equal('head' in importedEntry, false, `第 ${index} 条不该有 head`);
    }
    if (source.edits) {
      for (const edit of source.edits) {
        const target = sourceRefs.indexOf(edit.target);
        assert.ok(target >= 0, `第 ${index} 条的 edits.target 指向包内不存在的 entry`);
        const remapped = importedEntry.edits.find((item: any) => item.target === importedRefs[target]);
        assert.ok(remapped, `第 ${index} 条的 edits 没重映射到目标实例的对应 entry`);
        assert.equal(remapped.action, edit.action);
      }
    } else {
      assert.equal('edits' in importedEntry, false, `第 ${index} 条不该有 edits`);
    }
  }
  assert.ok(sourceConv.entries.some((entry: any) => entry.kind === 'pi.reset'), 'A 的会话里本来就没有 pi.reset');

  // 继续聊：B 的模型连不上，但线程必须能追加（不报 thread / 索引错）。
  const sent = await api(B, '/api/bots/alpha/messages', { json: { text: '导入后再说一句' } });
  assert.equal(sent.status, 200, `导入后的会话发不出消息：${sent.text}`);
  assert.equal(String(sent.json.conversationId), importedDm, '导入后发消息跑到了别的会话');
  const grown = await waitFor('导入后的会话追加了用户条目', async () => {
    const rows = await entriesOf(B, importedDm);
    return rows.length > after.length && textOf(rows).includes('导入后再说一句') ? rows : undefined;
  });
  assert.ok(grown.length > after.length);
  // 线程索引仍然指回这条 DM（不是被重建成了孤儿行）。
  const threadAgain = await dmOf(B, 'alpha');
  assert.equal(threadAgain, importedDm);
});

// ------------------------------------------------------------------ 2. 冲突改名

test('冲突改名：同一个包导两次 → 第二次 -2，原 Bot 与第一次导入的都不动', async () => {
  const bot = await createBot(A, { id: 'gamma', name: '迁移丙', soul: '# 丙\n' });
  seedMemory(A.data, bot.id);
  const zip = await exportZip(A, [bot.id]);

  const first = await importZip(B, zip);
  assert.deepEqual(first.result.created, [{ sourceId: 'gamma', targetId: 'gamma' }]);
  const firstYaml = readBotYaml(B.data, 'gamma');
  const firstMemory = fs.readFileSync(path.join(botDirOf(B.data, 'gamma'), 'memory', 'MEMORY.md'), 'utf8');

  const second = await importZip(B, zip);
  assert.equal(second.preview.bots[0].renamed, true);
  assert.equal(second.preview.bots[0].targetId, 'gamma-2');
  assert.deepEqual(second.result.created, [{ sourceId: 'gamma', targetId: 'gamma-2' }]);

  // 改的是 id，`name` 不改（规格 §4.2）：两只的显示名仍然是包里的名字。
  assert.equal(second.preview.bots[0].name, '迁移丙');
  assert.equal(((await ok(B, '/api/bots/gamma-2')).json as { name: string }).name, '迁移丙');

  // 第三次：接着 -3（不是又撞回 -2）。
  const third = await importZip(B, zip);
  assert.equal(third.result.created[0].targetId, 'gamma-3');

  // 原 Bot（第一次导入的）一行不动。
  assert.deepEqual(readBotYaml(B.data, 'gamma'), firstYaml);
  assert.equal(fs.readFileSync(path.join(botDirOf(B.data, 'gamma'), 'memory', 'MEMORY.md'), 'utf8'), firstMemory);
  const bots = (await ok(B, '/api/bots')).json as { id: string }[];
  const ids = bots.map((item) => item.id);
  for (const id of ['gamma', 'gamma-2', 'gamma-3']) assert.ok(ids.includes(id), `缺少 ${id}：${ids.join(',')}`);
});

// ------------------------------------------------------------------ 3. 权限不带

test('权限不带：security / approvalMode / plugins / defaultEnv / maxDepth 一律用目标默认，预览与结果都说明', async () => {
  const bot = await createBot(A, { id: 'perm', name: '迁移权限', soul: '# 权限\n' });
  // 源实例的 bot.yaml 上挂满「不该跟着走」的东西（真实部署里它们是用户自己的设置）。
  fs.appendFileSync(
    path.join(botDirOf(A.data, bot.id), 'bot.yaml'),
    [
      '',
      'security:',
      '  approvalMode: auto',
      '  rules: []',
      'plugins:',
      '  add: [demo-plugin]',
      'defaultEnv: remote-1',
      'maxDepth: 5',
      'overrides:',
      '  model: team-gateway/glm-5.3',
      '',
    ].join('\n'),
    'utf8',
  );

  const zip = await exportZip(A, [bot.id]);
  // 导出端第一道闸：bundle.json 里根本不出现这些键。
  const raw = zipFiles(zip).get('bundle.json')!.toString('utf8');
  for (const key of ['security', 'approvalMode', 'plugins', 'defaultEnv', 'maxDepth', 'overrides']) {
    assert.ok(!raw.includes(`"${key}"`), `bundle.json 里出现了 ${key}`);
  }

  const { preview, result } = await importZip(B, zip);
  const warnings = preview.bots[0].warnings.join('\n');
  assert.match(warnings, /权限设置未导入/);
  assert.ok(
    preview.warnings.some((line: string) => /权限设置未导入/.test(line)),
    `预览的整包提示没提权限：${preview.warnings.join(' / ')}`,
  );
  assert.ok(
    result.warnings.some((line: string) => /权限设置未导入/.test(line)),
    `结果的整包提示没提权限：${result.warnings.join(' / ')}`,
  );

  const yaml = readBotYaml(B.data, 'perm');
  for (const key of ['security', 'approvalMode', 'plugins', 'defaultEnv', 'maxDepth', 'overrides']) {
    assert.equal(key in yaml, false, `导入后的 bot.yaml 里出现了 ${key}`);
  }
  const imported = (await ok(B, '/api/bots/perm')).json;
  assert.equal(imported.defaultEnv ?? null, null);
  assert.equal(imported.security ?? null, null);
});

// ------------------------------------------------------------------ 4. 包内无密钥

test('包内无密钥：导出 zip 扫不到 apiKey / token / secret；篡改 bundle.json 加一个 → 400 bundle_contains_secret', async () => {
  const bot = await createBot(A, { id: 'keys', name: '迁移密钥', soul: '# 密钥\n' });
  // 会话文件也要有，才能在「会话文件里塞 token」那条里改它。
  await say(A, bot.id, '密钥用例的一条消息');
  // 运行时拼出来：字面量会被平台的密钥掩码改写。
  const fakeKey = ['sk', 'tr', 'leak', '9f2b'].join('-');
  fs.appendFileSync(
    path.join(botDirOf(A.data, bot.id), 'bot.yaml'),
    `\napiKey: ${fakeKey}\ntoken: ${fakeKey}-token\nsecret: ${fakeKey}-secret\n`,
    'utf8',
  );

  const zip = await exportZip(A, [bot.id]);
  const files = zipFiles(zip);
  // 包内**没有 bot.yaml**（白名单重写的是 bundle.json，不是把源文件搬过来）。
  assert.deepEqual(
    [...files.keys()].filter((name) => name.endsWith('bot.yaml')),
    [],
    '包里带了 bot.yaml',
  );
  // 假密钥的值一个字节都不能出现（导出端不写，压缩后也不该有残留明文）。
  for (const [name, data] of files) {
    assert.ok(!data.toString('utf8').includes(fakeKey), `包内文件 ${name} 里出现了假密钥`);
  }
  // JSON 里没有密钥**字段名**（工具名 `request_secret` 这类子串不算：那是能力清单，不是凭据）。
  const secretKeys: string[] = [];
  const scanKeys = (value: unknown, at: string) => {
    if (Array.isArray(value)) {
      value.forEach((item, index) => scanKeys(item, `${at}[${index}]`));
      return;
    }
    if (!value || typeof value !== 'object') return;
    for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
      if (/^(api[_-]?key|apikey|token|access[_-]?token|refresh[_-]?token|secret|secrets|secret[_-]?key|password|passwd|credential|credentials|authorization|cookie)$/i.test(key)) {
        secretKeys.push(`${at}.${key}`);
      }
      scanKeys(inner, `${at}.${key}`);
    }
  };
  for (const [name, data] of files) {
    if (!name.endsWith('.json')) continue;
    scanKeys(JSON.parse(data.toString('utf8')), name);
  }
  assert.deepEqual(secretKeys, [], `包里出现了密钥类字段：${secretKeys.join(', ')}`);
  // 字节流层面也不能有（压缩后残留的明文）。
  const rawZipText = zip.toString('latin1');
  assert.ok(!rawZipText.includes(fakeKey), 'zip 字节流里能搜到假密钥');

  const tampered = tamperBundle(zip, (bundle) => {
    bundle.bots[0].apiKey = fakeKey;
  });
  const res = await previewZip(B, tampered);
  assert.equal(res.status, 400, `篡改包居然被接受：${res.text}`);
  assert.equal(res.json.code, 'bundle_contains_secret');
  assert.match(res.json.error, /密钥/);

  // 会话文件里塞一个 token 字段也一样（两个扫描点都验一遍）。
  const inConversation = repack(zip, (map) => {
    const convPath = [...map.keys()].find((name) => name.includes('/conversations/'))!;
    const conv = JSON.parse(map.get(convPath)!.toString('utf8'));
    conv.entries.push({ kind: 'app.note', data: { access_token: 'x' } });
    map.set(convPath, Buffer.from(JSON.stringify(conv)));
    const bundle = JSON.parse(map.get('bundle.json')!.toString('utf8'));
    bundle.bots[0].conversations[0].entries += 1;
    map.set('bundle.json', Buffer.from(JSON.stringify(bundle)));
  });
  const conversationRes = await previewZip(B, inConversation);
  assert.equal(conversationRes.status, 400);
  assert.equal(conversationRes.json.code, 'bundle_contains_secret');
});

// ------------------------------------------------------------------ 5. 安全：坏包与版本门

test('坏包：../、绝对路径、反斜杠、重复路径、符号链接、CRC、炸弹、文件数超限都按 code 拒绝', async () => {
  const base = (): Array<{ name: string; data: Buffer | string }> => [
    { name: 'bundle.json', data: '{}' },
    { name: 'bots/x/SOUL.md', data: '# x\n' },
  ];
  const cases: Array<{ label: string; zip: Buffer; code: string; status?: number; message?: RegExp }> = [
    {
      label: '路径穿越 ../',
      zip: rawZip([...base(), { name: '../evil.md', data: 'x' }]),
      code: 'bad_zip',
    },
    {
      label: '包内绝对路径',
      zip: rawZip([...base(), { name: '/etc/passwd', data: 'x' }]),
      code: 'bad_zip',
    },
    {
      label: 'Windows 反斜杠',
      zip: rawZip([...base(), { name: 'bots\\x\\SOUL.md', data: 'x' }]),
      code: 'bad_zip',
    },
    {
      label: '重复路径',
      zip: rawZip([...base(), { name: 'bots/x/SOUL.md', data: 'dup' }]),
      code: 'bad_zip',
    },
    {
      label: '符号链接条目',
      zip: rawZip([...base(), { name: 'bots/x/link', data: 'target', versionMadeBy: (3 << 8) | 20, externalAttrs: 0o120777 << 16 }]),
      code: 'bad_zip',
    },
    {
      label: 'CRC 错',
      zip: rawZip([...base(), { name: 'bots/x/NOTE.md', data: 'hello', crc: 0x1234_5678 }]),
      code: 'bad_zip',
    },
    {
      // 中央目录声称解压后 64 MiB，实际只存了 64 KiB：压缩比 1024:1 > 200:1，按炸弹拒绝。
      label: '压缩比像炸弹',
      zip: rawZip([...base(), { name: 'bots/x/bomb.md', data: Buffer.alloc(64 * 1024, 0), declaredSize: 64 * 1024 * 1024 }]),
      code: 'bad_zip',
    },
    {
      label: '文件数超限',
      zip: rawZip(Array.from({ length: 5001 }, (_, index) => ({ name: `f/${index}.txt`, data: 'x' }))),
      code: 'too_many_files',
    },
    {
      label: '不是 zip',
      zip: Buffer.from('这不是一个 zip 文件，只是三十几个字节的文本。', 'utf8'),
      code: 'bad_zip',
    },
  ];

  for (const item of cases) {
    const res = await previewZip(B, item.zip);
    const expectedStatus = item.status ?? 400;
    assert.equal(res.status, expectedStatus, `${item.label}：期望 ${expectedStatus}，实际 ${res.status} ${res.text}`);
    assert.equal(res.json.code, item.code, `${item.label}：code 不对（${res.text}）`);
    if (item.message) assert.match(res.json.error, item.message, `${item.label}：错误正文不对（${res.text}）`);
  }
});

test('版本门：schemaVersion 或 piBotVersion 不同 → 400 version_mismatch，不做转换', async () => {
  const bot = await createBot(A, { id: 'vers', name: '迁移版本', soul: '# 版本\n' });
  const zip = await exportZip(A, [bot.id]);

  for (const [label, patch] of [
    ['schemaVersion', (bundle: any) => (bundle.schemaVersion = 2)],
    ['piBotVersion', (bundle: any) => (bundle.piBotVersion = '0.0.1-old')],
  ] as const) {
    const res = await previewZip(B, tamperBundle(zip, patch));
    assert.equal(res.status, 400, `${label} 不匹配却放过了：${res.text}`);
    assert.equal(res.json.code, 'version_mismatch');
  }
});

// ------------------------------------------------------------------ 6. token

test('token：单次使用（第二次 409），重复确认不产生双份 Bot', async () => {
  const bot = await createBot(A, { id: 'once', name: '迁移一次', soul: '# 一次\n' });
  const zip = await exportZip(A, [bot.id]);
  const preview = await previewZip(B, zip);
  assert.equal(preview.status, 200, preview.text);
  const token = preview.json.token;
  assert.match(token, /^[0-9a-f]{32}$/);
  assert.ok(preview.json.expiresAt > Date.now(), 'expiresAt 不是未来时间');

  const first = await commitToken(B, token);
  assert.equal(first.status, 200, first.text);
  const before = (await ok(B, '/api/bots')).json.length;

  const second = await commitToken(B, token);
  assert.equal(second.status, 409, `第二次提交没有 409：${second.status} ${second.text}`);
  assert.equal(second.json.code, 'already_committed');
  const after = (await ok(B, '/api/bots')).json.length;
  assert.equal(after, before, '第二次提交又多建了 Bot');

  // confirm 不是 true：什么都不做，token 还能用（不是「用掉了」）。
  const preview2 = await previewZip(B, zip);
  const noConfirm = await commitToken(B, preview2.json.token, false);
  assert.equal(noConfirm.status, 400);
  assert.equal(noConfirm.json.code, 'confirm_required');
  const still = await commitToken(B, preview2.json.token);
  assert.equal(still.status, 200, `confirm=false 把 token 用掉了：${still.text}`);

  // 不存在的 token：400 token_not_found（不是 500，也不是「假装成功」）。
  const missing = await commitToken(B, 'deadbeef'.repeat(4));
  assert.equal(missing.status, 400);
  assert.equal(missing.json.code, 'token_not_found');
});

// ------------------------------------------------------------------ 7. 部分失败

test('部分失败：一只的会话文件被删 → 只它 failed，其余 created；失败的不留目录与会话', async () => {
  const good = await createBot(A, { id: 'keep', name: '迁移保留', soul: '# 保留\n' });
  const broken = await createBot(A, { id: 'broken', name: '迁移坏掉', soul: '# 坏掉\n' });
  await say(A, broken.id, '坏掉的那只');
  const zip = await exportZip(A, [good.id, broken.id]);
  assert.ok(bundleOf(zip).bots.find((item: any) => item.id === 'broken').conversations.length === 1);

  const damaged = repack(zip, (files) => {
    for (const name of files.keys()) {
      if (name.startsWith('bots/broken/conversations/')) files.delete(name);
    }
  });

  const preview = await previewZip(B, damaged);
  assert.equal(preview.status, 200, preview.text);
  const brokenPreview = preview.json.bots.find((item: any) => item.sourceId === 'broken');
  assert.ok(
    brokenPreview.warnings.some((line: string) => /会话文件缺失/.test(line)),
    `预览没提会话文件缺失：${brokenPreview.warnings.join(' / ')}`,
  );

  const commit = await commitToken(B, preview.json.token);
  assert.equal(commit.status, 200, commit.text);
  assert.deepEqual(commit.json.created, [{ sourceId: 'keep', targetId: 'keep' }]);
  assert.equal(commit.json.failed.length, 1);
  assert.equal(commit.json.failed[0].sourceId, 'broken');
  assert.match(commit.json.failed[0].error, /会话文件缺失/);

  // 失败的那一只：目录、DM 会话、thread_index 行都不能留下。
  assert.equal(fs.existsSync(botDirOf(B.data, 'broken')), false, '失败的 Bot 留下了目录');
  const bots = (await ok(B, '/api/bots')).json as { id: string }[];
  assert.ok(!bots.some((item) => item.id === 'broken'), '失败的 Bot 还在列表里');
  const db = new DatabaseSync(path.join(B.data, 'bot.db'), { readOnly: true });
  try {
    const row = db.prepare('SELECT COUNT(*) AS n FROM thread_index WHERE bot_id = ?').get('broken') as { n: number };
    assert.equal(Number(row.n), 0, '失败的 Bot 留下了 thread_index 行');
  } finally {
    db.close();
  }
  // 成功的那一只照建。
  assert.equal(fs.existsSync(botDirOf(B.data, 'keep')), true);
  await dmOf(B, 'keep');
});

// ------------------------------------------------------------------ 8. 备份

test('备份先行：commit 前生成 backups/import-<ts>/{bot.db,runtime.db,manifest.json}，可 integrity_check', async () => {
  const bot = await createBot(A, { id: 'backup', name: '迁移备份', soul: '# 备份\n' });
  const zip = await exportZip(A, [bot.id]);
  const preview = await previewZip(B, zip);
  assert.equal(preview.status, 200, preview.text);

  // 提交前在 B 里刚写一行 thread_index（还在 WAL 里）：`copyFileSync` 的备份会漏掉它，`VACUUM INTO` 不会。
  const lateBot = await createBot(B, { id: 'late-write', name: '提交前的最后一只', soul: '# late\n' });
  const lateDm = await dmOf(B, lateBot.id);

  const commit = await commitToken(B, preview.json.token);
  assert.equal(commit.status, 200, commit.text);
  const backupDir = commit.json.backup;
  assert.ok(fs.existsSync(backupDir), `备份目录不存在：${backupDir}`);
  assert.match(path.basename(backupDir), /^import-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/);
  assert.ok(backupDir.startsWith(path.join(B.data, 'backups')), `备份不在数据目录下：${backupDir}`);

  const manifest = JSON.parse(fs.readFileSync(path.join(backupDir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.sourceVersion, bundleOf(zip).piBotVersion);
  assert.deepEqual(manifest.bots.map((item: any) => item.id), ['backup']);

  for (const name of ['bot.db', 'runtime.db']) {
    const file = path.join(backupDir, name);
    assert.ok(fs.existsSync(file), `备份缺少 ${name}`);
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const row = db.prepare('PRAGMA integrity_check').get() as Record<string, string>;
      assert.equal(Object.values(row)[0], 'ok', `${name} 的 integrity_check 不是 ok`);
    } finally {
      db.close();
    }
    // `VACUUM INTO` 的产物是干净的库：没有配套的 -wal / -shm（copyFileSync 会把它们留在原处、内容缺失）。
    assert.equal(fs.existsSync(`${file}-wal`), false, `${name} 带了 -wal：不是 VACUUM INTO 的产物`);
  }

  const backupDb = new DatabaseSync(path.join(backupDir, 'bot.db'), { readOnly: true });
  try {
    const row = backupDb
      .prepare('SELECT conversation_id FROM thread_index WHERE bot_id = ? AND purged_at = 0')
      .get(lateBot.id) as { conversation_id?: string } | undefined;
    assert.ok(row, '备份里没有提交前刚写的 thread_index 行（像是 copyFileSync 漏了 WAL）');
    assert.equal(String(row!.conversation_id), lateDm);
  } finally {
    backupDb.close();
  }
});

// ------------------------------------------------- 9. 其它：workspace 已下线 / group 降级、USER.md、附件计数

test('workspace 已下线（D268）不导入；group 不存在降级 null + 逐只 warning；USER.md 不覆盖', async () => {
  const group = (await ok(A, '/api/groups', { json: { name: '源分组' } })).json;
  const bot = await createBot(A, { id: 'downgrade', name: '迁移降级', soul: '# 降级\n', group: group.id });

  const zip = await exportZip(A, [bot.id]);
  const meta = bundleOf(zip).bots[0];
  assert.equal(meta.workspace, null, 'D268 之后导出的包不再带 workspace');
  assert.equal(meta.group, group.id);

  // 手工把 workspace 写回包里：导入端应忽略它并给出说明，而不是写进 bot.yaml。
  const legacy = repack(zip, (files) => {
    const bundle = JSON.parse(files.get('bundle.json')!.toString('utf8'));
    bundle.bots[0].workspace = 'legacy-workspace';
    files.set('bundle.json', Buffer.from(JSON.stringify(bundle), 'utf8'));
  });
  const { preview } = await importZip(B, legacy);
  const warnings = preview.bots[0].warnings.join('\n');
  assert.match(warnings, /工作目录注册表已下线（D268），workspace legacy-workspace 不导入/);
  assert.match(warnings, new RegExp(`分组 ${group.id} 不存在`));

  const imported = (await ok(B, '/api/bots/downgrade')).json;
  assert.equal(imported.workspace, undefined, 'D268 之后 BotConfig 不该再有 workspace');
  assert.equal(imported.group ?? null, null, '目标实例没有这个分组，却写进去了');

  // USER.md：目标实例的资产，导入不覆盖。
  assert.equal(fs.readFileSync(path.join(B.data, 'USER.md'), 'utf8'), USER_B);

  // 包里即便**带了** USER.md（手工改过的包、旧版本导出的包），也不能盖掉目标实例的全局画像。
  const withUser = repack(zip, (files) => {
    files.set('bots/downgrade/memory/USER.md', Buffer.from('# 包里的 USER.md\n\n- 这一份不该生效\n', 'utf8'));
    const bundle = JSON.parse(files.get('bundle.json')!.toString('utf8'));
    bundle.bots[0].memory.files.push('USER.md');
    files.set('bundle.json', Buffer.from(JSON.stringify(bundle)));
  });
  const again = await importZip(B, withUser);
  assert.equal(again.result.created[0].targetId, 'downgrade-2');
  assert.equal(fs.readFileSync(path.join(B.data, 'USER.md'), 'utf8'), USER_B, '导入把目标实例的 USER.md 覆盖了');
  assert.equal(
    fs.existsSync(path.join(botDirOf(B.data, 'downgrade-2'), 'memory', 'USER.md')),
    false,
    '包里的 USER.md 被写进了 Bot 自己的记忆目录（会被当成 bot 级画像）',
  );
});

test('附件与丢弃计数：带附件的会话导出时只计数、不打包，预览里说清楚', async () => {
  const bot = await createBot(A, { id: 'files', name: '迁移附件', soul: '# 附件\n' });
  const conversationId = await dmOf(A, bot.id);
  // 真的走一次流式暂存上传，再把它挂在消息上（附件不打包，但引用要计数）。
  const staged = await api(A, `/api/bots/${bot.id}/uploads/stage?filename=note.txt`, {
    body: Buffer.from('附件正文', 'utf8'),
    headers: { 'content-type': 'application/octet-stream', 'x-upload-filename': 'note.txt', 'x-upload-mime': 'text/plain' },
  });
  assert.equal(staged.status, 200, `暂存上传失败：${staged.text}`);
  const sent = await ok(A, `/api/bots/${bot.id}/messages`, {
    json: { text: '带一个附件', stagedUploads: [staged.json.stageId] },
  });
  assert.equal(String(sent.json.conversationId), conversationId);
  await waitFor('带附件的消息落进会话', async () => {
    const entries = await entriesOf(A, conversationId);
    return entries.some((entry) => String(entry.text ?? '').includes('带一个附件')) ? true : undefined;
  });

  const zip = await exportZip(A, [bot.id]);
  const files = zipFiles(zip);
  const attachmentFiles = [...files.keys()].filter((name) => /\.(txt|png|jpg|pdf)$/i.test(name) && !name.endsWith('SKILL.md'));
  assert.deepEqual(attachmentFiles, [], `附件文件被打进了包：${attachmentFiles.join(',')}`);
  const meta = bundleOf(zip).bots[0];
  assert.ok(meta.conversations[0].dropped.attachments >= 1, '附件引用没有计数');

  const preview = await previewZip(B, zip);
  assert.equal(preview.status, 200, preview.text);
  const warnings = preview.json.bots[0].warnings.join('\n');
  assert.match(warnings, /附件 \d+ 个未导入/);

  const commit = await commitToken(B, preview.json.token);
  assert.equal(commit.status, 200, commit.text);
  // 历史里的引用保留（目标实例没有文件，但条目还在）。
  const importedDm = await dmOf(B, 'files');
  const rows = await entriesOf(B, importedDm);
  assert.ok(rows.some((entry) => String(entry.text ?? '').includes('带一个附件')));
});

// ------------------------------------------------------------------ 10. 标准工具重打包（M1）

test('标准工具重打包（带目录项 memory/topics/、skills/x/scripts/）→ preview 200、commit 成功、记忆与技能落盘（M1）', async () => {
  const bot = await createBot(A, { id: 'rezip', name: '迁移重打包', soul: '# 重打包\n\n只回答一句话。\n' });
  seedMemory(A.data, bot.id);
  seedSkill(A.data, bot.id, 'rezip-skill');
  await say(A, bot.id, '重打包用例的一条消息');

  const zip = await exportZip(A, [bot.id]);
  const repacked = repackWithPython(zip, path.join(ROOT, 'rezip-repacked.zip'));

  // 先证明这个包**真的有目录项**（否则这条用例什么也没覆盖到）。
  const names = zipEntryNames(repacked);
  for (const folder of ['bots/rezip/memory/topics/', 'bots/rezip/skills/rezip-skill/scripts/']) {
    assert.ok(names.includes(folder), `重打包的包里没有目录项 ${folder}：${names.join(', ')}`);
  }
  // 读取器必须把目录项当目录跳过，而不是产出 0 字节 entry（那会让导入端 ensureDir 撞 EEXIST）。
  const files = zipFiles(repacked);
  for (const folder of names.filter((name) => name.endsWith('/'))) {
    assert.equal(files.has(folder.replace(/\/$/, '')), false, `目录项被当成了 0 字节文件：${folder}`);
  }
  assert.equal(files.has('bots/rezip/memory/topics'), false, 'memory/topics 目录项被当成了文件');
  assert.equal(files.has('bots/rezip/skills/rezip-skill/scripts'), false, 'skills/<x>/scripts 目录项被当成了文件');
  assert.ok(files.has('bots/rezip/memory/topics/迁移.md'), '重打包后记忆文件不见了');
  assert.ok(files.has('bots/rezip/skills/rezip-skill/scripts/run.mjs'), '重打包后技能脚本不见了');

  const meta = bundleOf(repacked).bots[0];
  const preview = await previewZip(B, repacked);
  assert.equal(preview.status, 200, `带目录项的标准包被拒：${preview.text}`);
  assert.equal(preview.json.bots[0].targetId, 'rezip');
  assert.deepEqual(preview.json.bots[0].counts, {
    memoryFiles: 3,
    skills: 1,
    conversations: 1,
    entries: meta.conversations[0].entries,
  });
  assert.equal(preview.json.bots[0].renamed, false, `目标 id 被改了名：${preview.json.bots[0].targetId}`);

  const commit = await commitToken(B, preview.json.token);
  assert.equal(commit.status, 200, commit.text);
  assert.deepEqual(commit.json.failed, []);
  assert.deepEqual(commit.json.created, [{ sourceId: 'rezip', targetId: 'rezip' }]);

  const dir = botDirOf(B.data, 'rezip');
  assert.equal(fs.statSync(path.join(dir, 'memory', 'topics')).isDirectory(), true, 'memory/topics 不是目录');
  assert.equal(fs.readFileSync(path.join(dir, 'memory', 'topics', '迁移.md'), 'utf8'), '主题：跨实例迁移\n');
  assert.equal(
    fs.readFileSync(path.join(dir, 'skills', 'rezip-skill', 'scripts', 'run.mjs'), 'utf8'),
    'console.log("skill");\n',
  );
  // 会话也照常重建。
  assert.ok((await entriesOf(B, await dmOf(B, 'rezip'))).some((entry) => String(entry.text ?? '').includes('重打包用例的一条消息')));
});

// ------------------------------------------------------------------ 11. 对抗密钥表（M2）

// 独立手写的一份密钥键名口径：**故意不 import** 生产的 `isSecretKeyName`——测试要能独立证伪它，
// 拿同一份实现自查等于让被测代码给自己出题。口径来自规格 §6：后缀匹配、大小写与 `_-` 不敏感。
const SECRET_KEY_SUFFIXES = [
  'apikey',
  'privatekey',
  'secret',
  'secrets',
  'token',
  'passwd',
  // 与生产同一写法：这个键名不能写字面量（仓库里的字面量会被密钥掩码改写），拼接出来才稳定。
  ['pass', 'word'].join(''),
  'credential',
  'credentials',
  'authorization',
  'cookie',
  'cookies',
];
function testLooksSecretKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[_-]/g, '');
  return normalized !== '' && SECRET_KEY_SUFFIXES.some((suffix) => normalized.endsWith(suffix));
}

test('对抗密钥表：复合键 / 嵌套 / 技能 config.json / .env 各自 400 bundle_contains_secret；maxTokens、tokenizer、secretary 等不误杀（M2）', async () => {
  // 先证明这张表本身分得清两种键：否则下面的正例只是自证。
  for (const key of ['botToken', 'openaiApiKey', 'privateKey', 'x-api-key', 'OPENAI_API_KEY', 'apiKey', 'access_token', 'secret']) {
    assert.equal(testLooksSecretKey(key), true, `测试自己的口径没把 ${key} 当密钥`);
  }
  for (const key of ['maxTokens', 'promptTokens', 'tokenizer', 'secretary', 'env', 'headers', 'defaultEnv']) {
    assert.equal(testLooksSecretKey(key), false, `测试自己的口径误杀了 ${key}`);
  }

  const bot = await createBot(A, { id: 'secrets', name: '迁移对抗', soul: '# 对抗\n' });
  seedSkill(A.data, bot.id, 'demo');
  const zip = await exportZip(A, [bot.id]);
  const botsBefore = ((await ok(B, '/api/bots')).json as { id: string }[]).length;

  const skillJson = (value: unknown): Buffer => Buffer.from(JSON.stringify(value, null, 2), 'utf8');
  const positives: Array<{ label: string; package: Buffer }> = [
    { label: 'botToken（bundle.json）', package: tamperBundle(zip, (bundle) => (bundle.bots[0].botToken = 'x')) },
    { label: 'openaiApiKey（bundle.json）', package: tamperBundle(zip, (bundle) => (bundle.bots[0].openaiApiKey = 'x')) },
    { label: 'privateKey（bundle.json）', package: tamperBundle(zip, (bundle) => (bundle.bots[0].privateKey = 'x')) },
    {
      label: '嵌套 env.OPENAI_API_KEY（bundle.json）',
      package: tamperBundle(zip, (bundle) => (bundle.bots[0].env = { OPENAI_API_KEY: 'x' })),
    },
    {
      label: '技能 config.json 的 x-api-key',
      package: repack(zip, (files) => files.set(`bots/${bot.id}/skills/demo/config.json`, skillJson({ headers: { 'x-api-key': 'x' } }))),
    },
    {
      label: '技能 config.json 的 apiKey',
      package: repack(zip, (files) => files.set(`bots/${bot.id}/skills/demo/config.json`, skillJson({ apiKey: 'sk-live' }))),
    },
    {
      label: '技能里的 .env',
      package: repack(zip, (files) => files.set(`bots/${bot.id}/skills/demo/.env`, Buffer.from('OPENAI_API_KEY=sk-live\n', 'utf8'))),
    },
  ];
  for (const item of positives) {
    const res = await previewZip(B, item.package);
    assert.equal(res.status, 400, `${item.label}：期望 400，实际 ${res.status} ${res.text}`);
    assert.equal(res.json.code, 'bundle_contains_secret', `${item.label}：code 不对（${res.text}）`);
    assert.match(res.json.error, /密钥|\.env/, `${item.label}：错误正文没说清原因（${res.text}）`);
  }
  assert.equal(((await ok(B, '/api/bots')).json as unknown[]).length, botsBefore, '被拒的包建出了 Bot');

  // 反例（误杀）：这些不是密钥，必须能导入 —— 包级字段与技能 JSON 两个扫描点都放。
  const negatives = tamperBundle(zip, (bundle) => {
    Object.assign(bundle.bots[0], {
      maxTokens: 4096,
      promptTokens: 10,
      tokenizer: 'cl100k',
      secretary: '小秘',
      env: { LOG_LEVEL: 'info' },
      headers: { 'X-Trace': '1' },
    });
  });
  const skillConfig = {
    maxTokens: 100,
    promptTokens: 20,
    tokenizer: 'cl100k',
    secretary: '小秘',
    env: { NODE_ENV: 'test' },
    headers: { Accept: 'application/json' },
  };
  const withSkillConfig = repack(negatives, (files) => {
    files.set(`bots/${bot.id}/skills/demo/config.json`, skillJson(skillConfig));
  });

  const preview = await previewZip(B, withSkillConfig);
  assert.equal(preview.status, 200, `正常字段被当成密钥误杀：${preview.text}`);
  const commit = await commitToken(B, preview.json.token);
  assert.equal(commit.status, 200, commit.text);
  assert.deepEqual(commit.json.failed, []);
  assert.deepEqual(commit.json.created, [{ sourceId: 'secrets', targetId: 'secrets' }]);
  assert.deepEqual(
    JSON.parse(fs.readFileSync(path.join(botDirOf(B.data, 'secrets'), 'skills', 'demo', 'config.json'), 'utf8')),
    skillConfig,
    '正常的技能 config.json 没有被原样带过去',
  );
});

// ------------------------------------------------------------------ 12. 导出端的 `.env` 警告到达预览 / 结果（M2 / M4）

test('导出端跳过技能里的 .env：包内没有该文件、bundle 与 preview / commit 的 warnings 都说明（M2 / M4）', async () => {
  const bot = await createBot(A, { id: 'envskip', name: '迁移跳过env', soul: '# env\n' });
  seedSkill(A.data, bot.id, 'with-env');
  writeFileDeep(path.join(botDirOf(A.data, bot.id), 'skills', 'with-env', '.env'), 'OPENAI_API_KEY=sk-live\n');
  writeFileDeep(
    path.join(botDirOf(A.data, bot.id), 'skills', 'with-env', 'config.json'),
    JSON.stringify({ maxTokens: 100 }, null, 2),
  );

  const zip = await exportZip(A, [bot.id]);
  const files = zipFiles(zip);
  assert.deepEqual(
    [...files.keys()].filter((name) => /(^|\/)\.env(\.|$)/.test(name)),
    [],
    '导出把技能里的 .env 打进了包',
  );
  assert.ok(files.has('bots/envskip/skills/with-env/config.json'), '正常的技能 config.json 被一起跳过了');
  assert.ok(files.has('bots/envskip/skills/with-env/SKILL.md'));

  const expected = '技能 with-env 的 .env 已跳过：整份都是环境变量（密钥）';
  const bundleWarnings: string[] = bundleOf(zip).warnings ?? [];
  assert.ok(bundleWarnings.includes(expected), `bundle.warnings 没写清跳过原因：${bundleWarnings.join(' / ')}`);

  const { preview, result } = await importZip(B, zip);
  assert.ok(preview.warnings.includes(expected), `preview.warnings 没带上导出端的说明：${preview.warnings.join(' / ')}`);
  assert.ok(result.warnings.includes(expected), `commit warnings 没带上导出端的说明：${result.warnings.join(' / ')}`);
  // 同一技能里正常的文件照常导入；被跳过的 .env 不在目标实例。
  const dir = botDirOf(B.data, 'envskip');
  assert.equal(fs.readFileSync(path.join(dir, 'skills', 'with-env', 'SKILL.md'), 'utf8'), '# with-env\n\n只在测试里用的技能。\n');
  assert.equal(fs.existsSync(path.join(dir, 'skills', 'with-env', '.env')), false, '目标实例出现了 .env');
});

// ------------------------------------------------------------------ 13. head / edits 丢弃计数（M4）

test('head / edits 丢弃计数：老包声明的损失进预览逐只 warnings，commit 报告也带上（M4）', async () => {
  const bot = await createBot(A, { id: 'dropped', name: '迁移丢弃', soul: '# 丢弃\n' });
  const conversationId = await say(A, bot.id, '丢弃计数的一条消息');
  // 两次话题重置：真实导出里 `pi.reset` 会带 `head: 'self'`（`dropped.head` 因此不是 0）。
  await ok(A, `/api/threads/${conversationId}/reset`, { json: {} });
  await ok(A, `/api/threads/${conversationId}/reset`, { json: {} });
  const zip = await exportZip(A, [bot.id]);
  const bundle = bundleOf(zip);
  const conversationPath = bundle.bots[0].conversations[0].path;
  // 新包：`head` / `edits` 随条目带走，`dropped` 只是「待重映射条数」。
  const realDropped = bundle.bots[0].conversations[0].dropped;
  assert.ok(realDropped.head >= 1, `真实导出没有 head 计数：${JSON.stringify(realDropped)}`);
  const newEntries = JSON.parse(zipFiles(zip).get(conversationPath)!.toString('utf8')).entries;
  assert.ok(
    newEntries.every((entry: any) => typeof entry.ref === 'string'),
    '新包里的 entry 缺包内引用键 ref',
  );

  // 老包（v1 导出器的形状）：条目里没有 ref / head / edits，`bundle.json` 只有丢弃计数，
  // 导入端补不回来，只能把「源包丢了什么」原样说出来（M4）。
  // edits 走 API 造不出来（没有编辑历史的路由），按规格 §2 的包字段构造成 2 / 3。
  const legacy = repack(zip, (files) => {
    const parsed = JSON.parse(files.get('bundle.json')!.toString('utf8'));
    parsed.bots[0].conversations[0].dropped = { attachments: 0, head: 2, edits: 3 };
    files.set('bundle.json', Buffer.from(JSON.stringify(parsed, null, 2)));
    const conversation = JSON.parse(files.get(conversationPath)!.toString('utf8'));
    conversation.entries = conversation.entries.map(({ kind, model, data }: any) => ({
      kind,
      ...(model !== undefined ? { model } : {}),
      ...(data !== undefined ? { data } : {}),
    }));
    files.set(conversationPath, Buffer.from(JSON.stringify(conversation)));
  });

  const preview = await previewZip(B, legacy);
  assert.equal(preview.status, 200, preview.text);
  const warnings = preview.json.bots[0].warnings.join('\n');
  assert.match(warnings, /源包导出时丢弃了 2 条上下文覆盖（head）与 3 条编辑记录（edits）/, warnings);

  const commit = await commitToken(B, preview.json.token);
  assert.equal(commit.status, 200, commit.text);
  assert.ok(
    commit.json.warnings.some((line: string) =>
      /源包导出时丢弃了 2 条上下文覆盖（head）与 3 条编辑记录（edits）/.test(line),
    ),
    `commit 报告没带 head / edits 的丢弃说明：${commit.json.warnings.join(' / ')}`,
  );
});

// ------------------------------------------------------------------ 14. 导出 ids 穿越（B1）

test('导出 ids 穿越：../../outside-x → 400 invalid_ids；<data> 外的文件不被读，合法 id 仍 200（B1）', async () => {
  // 数据目录是 <ROOT>/A：`bots/../../outside-x` 正好落在 <ROOT>/outside-x（评审 B1 的现场）。
  const outside = path.join(ROOT, 'outside-x');
  writeFileDeep(path.join(outside, 'bot.yaml'), 'id: outside-x\nname: 数据目录外的 Bot\n');
  writeFileDeep(path.join(outside, 'SOUL.md'), '# OUTSIDE-MARKER\n');
  writeFileDeep(path.join(outside, 'memory', 'MEMORY.md'), '- OUTSIDE-SECRET\n');
  assert.equal(
    fs.existsSync(path.join(A.data, 'bots', '..', '..', 'outside-x', 'bot.yaml')),
    true,
    '探针文件不在穿越路径上：这条用例没有证明力',
  );

  const legal = await createBot(A, { id: 'legal-export', name: '迁移合法', soul: '# 合法\n' });

  for (const ids of [['../../outside-x'], ['legal-export', '../../outside-x'], ['/etc/passwd'], ['..']]) {
    const res = await api(A, '/api/bots/export', { json: { ids } });
    assert.equal(res.status, 400, `ids=${JSON.stringify(ids)} 没有被拒：${res.status} ${res.text}`);
    assert.equal(res.json.code, 'invalid_ids');
    assert.equal(res.headers.get('content-type')?.includes('application/zip') ?? false, false, '被拒的请求回了 zip');
    assert.ok(!res.buf.toString('latin1').includes('OUTSIDE-MARKER'), '响应里出现了数据目录外的文件内容');
  }

  // 合法 id 仍然 200：守卫不能把正常导出一起挡掉。
  const exported = await api(A, '/api/bots/export', { json: { ids: [legal.id] } });
  assert.equal(exported.status, 200, exported.text);
  const entries = zipEntryNames(exported.buf);
  assert.ok(entries.includes('bots/legal-export/SOUL.md'), `合法导出里没有 SOUL.md：${entries.join(', ')}`);
  assert.deepEqual(entries.filter((name) => name.includes('..')), [], '合法导出的包里有 .. 路径');
});

// ------------------------------------------------------------------ 15. Content-Length 超限 / chunked（B2）

test('Content-Length 超限：101 MiB 只发 1 KiB 前缀也立刻 413 zip_too_large（服务端不读 body）；chunked 正常包仍 200（B2）', async () => {
  // 1) 声称 101 MiB，只发 1 KiB 前缀：服务端若等到读完 body 才判，这里只会在 5s 后超时。
  const head =
    'POST /api/bots/transfer/preview HTTP/1.1\r\n' +
    `Host: 127.0.0.1:${B.port}\r\n` +
    'Content-Type: multipart/form-data; boundary=----pi-bot-transfer\r\n' +
    `Content-Length: ${101 * 1024 * 1024}\r\n` +
    'Connection: close\r\n\r\n';
  const raw = await rawHttp(B.port, head, Buffer.alloc(1024, 0x61));
  assert.match(raw.statusLine, /^HTTP\/1\.1 413/, `没回 413：${raw.statusLine}\n${raw.headers}`);
  const body = JSON.parse(raw.body);
  assert.equal(body.code, 'zip_too_large', `code 不对：${raw.body}`);
  assert.match(body.error, /上传体积超过上限/, `错误正文不是「先看头」那条分支：${raw.body}`);
  assert.ok(raw.elapsed < 5_000, `413 用了 ${raw.elapsed}ms：像是先把 body 读了`);

  // 2) chunked（无 Content-Length）的正常包：边读边数那条路必须照常收下。
  const bot = await createBot(A, { id: 'chunked', name: '迁移分块', soul: '# 分块\n' });
  const zip = await exportZip(A, [bot.id]);
  const chunked = await previewChunked(B, zip);
  assert.equal(chunked.status, 200, `chunked 正常包被拒：${chunked.status} ${chunked.text}`);
  assert.match(chunked.json.token, /^[0-9a-f]{32}$/, `chunked 预览没给 token：${chunked.text}`);
  assert.equal(chunked.json.bots[0].sourceId, 'chunked');
  const commit = await commitToken(B, chunked.json.token);
  assert.equal(commit.status, 200, commit.text);
  assert.deepEqual(commit.json.created, [{ sourceId: 'chunked', targetId: 'chunked' }]);
});
