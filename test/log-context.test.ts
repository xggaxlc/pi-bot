/**
 * R-15 / G-11：日志关联（D205）。
 *
 * 每条日志可以带四个关联字段：`botId` / `conversationId` / `taskId` / `traceId`。它们走 `AsyncLocalStorage`
 * （`src/log.ts` 的 `runWithLogContext`），由服务入口在真的知道会话之后进作用域 —— 底座阶段在新 tick 上恢复，
 * 所以**只能在每个阶段开头再进一次**，不能靠中间件一路传下去。
 *
 * 这个文件锁五件事（规格 §5「验证」）：
 *
 *   a. 用户发一条消息时，那行日志带 `botId` + `conversationId`；
 *   b. 反控：Host 闸门的 421 拒绝日志**不带**这两个字段（请求还没有会话）；
 *   c. 没设 `PI_BOT_LOG_FORMAT` 时行首仍是 `[时间] LEVEL scope: message`（上下文只是尾部多了一段 JSON）；
 *   d. `logs --work <id>` 滤得出该会话，滤不出「正文里只是提到这个 id」的行（也不是邻近 id 的子串）；
 *   e. `extra` 是 `Error` 时栈还在，但 JSON 里没有钥匙字段（`Error` 不揉进上下文对象）。
 *
 * 发送路径本身一行日志都不打（规格写死「不新增 info 行」），所以 a 抓的是它**唯一能打出来**的那行：Bot 的技能
 * 目录坏掉时 `ensureAgentChange` 已有的 warn。断言的是「作用域在发送期间是活的」，不是这行的文案。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

// 数据目录必须在 `src/config.ts` 第一次被 import 前就绪（同 `workspace-resolve.test.ts`）。
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-log-context-'));
process.env.PI_BOT_DATA = data;
process.env.PI_BOT_NO_SERVE = '1';
delete process.env.PI_BOT_LOG_FORMAT;

const { app, platform } = await import('../src/server.js');
const { PATHS } = await import('../src/config.js');
const { createLogger, currentLogContext, runWithLogContext } = await import('../src/log.js');
const { lineMatchesWork, tailLogs } = await import('../src/cli/logs.js');

after(async () => {
  await platform.stop();
  fs.rmSync(data, { recursive: true, force: true });
});

/** 一行一条（`emit` 一次一个 `write`），去掉行尾换行，顺手滤掉测试报告器自己的输出。 */
async function capture<T>(fn: () => Promise<T>): Promise<{ result: T; lines: string[] }> {
  const lines: string[] = [];
  const stdout = process.stdout as unknown as { write: (chunk: unknown) => boolean };
  const stderr = process.stderr as unknown as { write: (chunk: unknown) => boolean };
  const originalOut = process.stdout.write.bind(process.stdout);
  const originalErr = process.stderr.write.bind(process.stderr);
  const push = (chunk: unknown): boolean => {
    // 一次 `emit` 一次 `write`：一个 chunk 就是一行（`Error` 的栈是多行，原样留着）。
    // `[时间] LEVEL …`（人读格式）与 `{"time":…}`（`PI_BOT_LOG_FORMAT=json`）都是 `src/log.ts` 的产出；别的都是报告器。
    const text = String(chunk);
    if (/^(\[\d{4}-\d{2}-\d{2}T|\{"time")/.test(text)) lines.push(text.replace(/\n$/, ''));
    return true;
  };
  stdout.write = push;
  stderr.write = push;
  try {
    return { result: await fn(), lines };
  } finally {
    stdout.write = originalOut;
    stderr.write = originalErr;
  }
}

// --------------------------------------------------------------- a. 用户发消息

test('a. 用户发一条消息：那行日志带 botId 与 conversationId', async () => {
  const bot = platform.store.createBot({ name: 'LogScope', model: { provider: 'nope', modelId: 'nope' } });
  // 让发送这条路打一行它本来就有的 warn：技能目录是一个普通文件 ⇒ `renderSkillIndex` 返回 ok:false ⇒
  // `ensureAgentChange` 里的 `freezeSkillIndex` 打「keeping the previous snapshot」。这一步只是**点燃**那行日志，
  // 与断言无关（换成任何一行「发送期间打出来的日志」都成立）。
  const skillsDir = path.join(PATHS.bots, bot.id, 'skills');
  fs.rmSync(skillsDir, { recursive: true, force: true });
  fs.writeFileSync(skillsDir, 'not a directory');
  const dm = String((await platform.ensureDmThread(bot.id)).id);

  const { lines } = await capture(() =>
    platform.sendUserMessage({ botId: bot.id, threadId: dm, text: '这条消息的日志要能认出来' }),
  );

  const tagged = lines.filter((line) => line.includes(`"botId":"${bot.id}"`));
  assert.ok(tagged.length > 0, `发送期间应该有带 botId 的日志行，实际抓到：\n${lines.join('\n') || '（一行都没有）'}`);
  assert.ok(
    tagged.every((line) => line.includes(`"conversationId":"${dm}"`)),
    '外层作用域的 botId 与内层补上的 conversationId 要同时出现在同一行',
  );
  // 上下文字段是日志行的一部分，不是正文：`logs --work` 因此滤得到它（d 的口径）。
  assert.equal(lineMatchesWork(tagged[0]!, dm), true);
  assert.equal(lineMatchesWork(tagged[0]!, '不再存在的会话'), false);
});

// ------------------------------------------------------------------ b. 反控

test('b. Host 闸门的 421 拒绝日志不带 botId / conversationId', async () => {
  const { result, lines } = await capture(async () =>
    // `Host` 要显式给：`Request` 的 host 头不会被 `headers.get('host')` 看到（同 `server-host-guard.test.ts`）。
    app.request('http://pi-bot.test/api/bots', { headers: { host: 'not-this-host.example.test' } }),
  );

  assert.equal(result.status, 421, 'Host 不在允许列表 → 421');
  const gate = lines.filter((line) => line.includes('Host 不在允许列表'));
  assert.equal(gate.length, 1, `拒绝日志应该恰好一行，实际抓到：\n${lines.join('\n') || '（一行都没有）'}`);
  assert.ok(!gate[0]!.includes('"botId"'), '闸门日志不属于任何 Bot');
  assert.ok(!gate[0]!.includes('"conversationId"'), '闸门日志不属于任何会话');
  // 连 traceId 都没有：traceId 的作用域在这道闸门**之后**才开（server.ts 的中间件顺序）。
  assert.ok(!gate[0]!.includes('"traceId"'));
});

// ------------------------------------------------------------ c. 默认行首不变

test('c. 没设 PI_BOT_LOG_FORMAT：行首仍是 [时间] LEVEL，上下文只追加在尾部', async () => {
  const log = createLogger('probe');
  delete process.env.PI_BOT_LOG_FORMAT;
  const { lines } = await capture(async () => {
    log.info('平的一行');
    await runWithLogContext({ botId: 'b-1' }, async () => {
      // 内层只传 conversationId：与外层**合并**，不是覆盖。
      await runWithLogContext({ conversationId: '42', taskId: '' }, async () => {
        log.info('带上下文的一行');
        assert.deepEqual({ ...currentLogContext() }, { botId: 'b-1', conversationId: '42' });
      });
    });
  });

  assert.match(lines[0]!, /^\[\d{4}-\d{2}-\d{2}T[\d:.]+Z\] INFO probe: 平的一行$/, '没有上下文时一个字都不多');
  assert.match(
    lines[1]!,
    /^\[\d{4}-\d{2}-\d{2}T[\d:.]+Z\] INFO probe: 带上下文的一行 \{"botId":"b-1","conversationId":"42"\}$/,
    '上下文是尾部的一段 key-value JSON；空串不写（taskId 传了 ""，因此不出现）',
  );
});

test('c2. PI_BOT_LOG_FORMAT=json 才把整行换成一个对象；别的值当没设', async () => {
  const log = createLogger('probe');
  const withJson = await capture(async () => {
    process.env.PI_BOT_LOG_FORMAT = 'json';
    await runWithLogContext({ botId: 'b-1', conversationId: '42', traceId: 'ff00ff00' }, async () => {
      log.info('json 一行');
    });
  });
  process.env.PI_BOT_LOG_FORMAT = 'JSON';
  const withOther = await capture(async () => log.info('别的值'));
  delete process.env.PI_BOT_LOG_FORMAT;

  const parsed = JSON.parse(withJson.lines[0]!);
  assert.deepEqual(parsed, {
    time: parsed.time,
    level: 'info',
    scope: 'probe',
    message: 'json 一行',
    botId: 'b-1',
    conversationId: '42',
    traceId: 'ff00ff00',
  });
  assert.match(withOther.lines[0]!, /^\[/, '大写 JSON 不是 `json`，仍走人读格式');
});

// ------------------------------------------------------- d. logs --work 过滤

test('d. logs --work：滤得出该会话，滤不出正文里只是提到这个 id 的行', async () => {
  const file = path.join(data, 'work-filter.log');
  const lines = [
    '[2026-11-12T00:00:00.000Z] INFO collab: 会话命中 {"botId":"b-1","conversationId":"42"}',
    '[2026-11-12T00:00:01.000Z] INFO scheduler: 工单命中 {"botId":"b-1","taskId":"42","conversationId":"9"}',
    '[2026-11-12T00:00:02.000Z] INFO collab: 邻近的会话 {"botId":"b-1","conversationId":"142"}',
    '[2026-11-12T00:00:03.000Z] INFO collab: 正文只是提到会话 42 和工单 42',
    '[2026-11-12T00:00:04.000Z] INFO collab: 正文里的转义 JSON \\"conversationId\\":\\"42\\" 不算',
    '[2026-11-12T00:00:05.000Z] WARN server: Host 不在允许列表（GET /api/x）：evil.example.test',
  ];
  fs.writeFileSync(file, `${[...lines, ''].join('\n')}`, 'utf8');

  const out: string[] = [];
  await tailLogs({ filePath: file, lines: 50, work: '42' }, (chunk) => out.push(chunk));
  assert.deepEqual(out, [`${lines[0]}\n`, `${lines[1]}\n`], '只留键值整段等于 42 的两行');

  // 同一个过滤器的单行口径（含 -n 先切片、再过滤的顺序）。
  assert.equal(lineMatchesWork(lines[0]!, '42'), true);
  assert.equal(lineMatchesWork(lines[1]!, '42'), true, 'taskId 也算');
  assert.equal(lineMatchesWork(lines[2]!, '42'), false, '142 不是 42');
  assert.equal(lineMatchesWork(lines[3]!, '42'), false, '正文提到不算');
  assert.equal(lineMatchesWork(lines[4]!, '42'), false, '正文里的转义 JSON 不算');

  const none: string[] = [];
  await tailLogs({ filePath: file, lines: 50, work: '不存在的会话' }, (chunk) => none.push(chunk));
  assert.equal(none.length, 1, '一行都没命中时只留一句提示');
  assert.match(none[0]!, /没有 --work 不存在的会话 的日志/);
});

// --------------------------------------------------------------- e. Error extra

test('e. extra 是 Error：栈还在，但钥匙字段不进日志', async () => {
  const boom = new Error('provider exploded');
  // 请求配置上挂着真钥匙（规格 §5 点名的场景）：它只能活在这个对象里，绝不能进日志行。
  (boom as unknown as { request?: unknown }).request = {
    headers: { authorization: 'Bearer sk-live-SECRET-abc123' },
    data: { prompt: '不该被打出来的提示词' },
  };
  const log = createLogger('probe');
  const { lines } = await capture(() =>
    runWithLogContext({ botId: 'b-1', conversationId: '42' }, async () => log.error('调用失败', boom)),
  );

  const line = lines[0]!;
  assert.ok(line.includes('{"botId":"b-1","conversationId":"42"}'), '上下文对象仍在');
  assert.ok(line.includes('Error: provider exploded'), '错误消息仍在');
  assert.ok(/\n\s+at /.test(line), '栈还在（多行，原样跟在后面）');
  assert.ok(!line.includes('SECRET'), '钥匙不能进日志');
  assert.ok(!line.includes('authorization'));
  assert.ok(!line.includes('"request"'), 'Error 自身的字段不揉进 JSON');
});
