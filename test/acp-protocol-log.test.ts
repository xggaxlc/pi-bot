/**
 * ACP 协议帧日志（A4）与 stderr 脱敏（A6）的回归。
 *
 * 这一对能力的价值全在「出问题的时候」：默认全关时不能有任何开销、打开后不能把会话正文写进日志、写进日志和
 * 错误消息的密钥必须已经脱敏。所以这里的用例按**会真的伤到人**的顺序排：
 *
 * 1. 开关解析：默认全关、两个方向独立、拼错当没开（可观测性开关不能把 ACP 打挂）；
 * 2. 切行：跨 chunk 的半行、CRLF、多字节字符被切断、超长行截断并标注 —— 不假设「一个 chunk 正好一帧」；
 * 3. 三档：关闭时零输出且原样透传同一个流、raw 打原文、decoded 只打摘要（正文不许出现）、decode_failed；
 * 4. 脱敏：Bearer / sk- / ghp_ / xoxb- / AKIA / JWT / Authorization / Cookie / URL 参数 / 登录链接 / data URI，
 *    并且**幂等**（stderr 与协议帧可能重复过）；
 * 5. stderr 保尾：只留尾部、读出来已脱敏。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';

// 数据目录必须在 `src/*` 第一次被 import 前就绪（E2E 用例会拉起真的 AcpClientManager）。
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-protocol-log-'));
const workspaceDir = path.join(testDir, 'workspace');
fs.mkdirSync(workspaceDir, { recursive: true, mode: 0o700 });
process.env.PI_BOT_DATA = path.join(testDir, 'data');
process.env.PI_BOT_NO_SERVE = '1';

const fixturePath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  'fixtures/fake-acp-agent.mjs',
);

after(() => {
  fs.rmSync(testDir, { recursive: true, force: true });
});

const {
  DEFAULT_MAX_PROTOCOL_LINE_CHARS,
  createLineSplitter,
  createProtocolTap,
  createStderrCapture,
  protocolLogEnabled,
  resolveProtocolLogSettings,
  summarizeMessage,
} = await import('../src/runtime/acp/protocol-log.js');
const {
  MAX_STDERR_TAIL_CHARS,
  REDACTED,
  redactBase64InString,
  redactSecretsInText,
  sanitizeStderrTail,
  sanitizeToolOutputString,
} = await import('../src/runtime/acp/output-sanitize.js');
const { buildNewSessionRequest } = await import('../src/runtime/acp/protocol-options.js');

/**
 * 抓 `src/log.ts` 的一次 write = 一行（`[时间] LEVEL scope: message`）。不是日志的行必须**透传**给原 write：
 * 测试报告器的 ✔ / ✖ 也走 stdout，吞掉它等于把失败原因一起藏了。
 */
async function captureLogs<T>(fn: () => Promise<T> | T): Promise<{ result: T; lines: string[] }> {
  const lines: string[] = [];
  const stdout = process.stdout as unknown as { write: (chunk: unknown) => boolean };
  const stderr = process.stderr as unknown as { write: (chunk: unknown) => boolean };
  const originalOut = process.stdout.write.bind(process.stdout);
  const originalErr = process.stderr.write.bind(process.stderr);
  const makePush = (passThrough: (chunk: unknown) => boolean) => (chunk: unknown): boolean => {
    const text = String(chunk);
    if (/^(\[\d{4}-\d{2}-\d{2}T|\{"time")/.test(text)) {
      lines.push(text.replace(/\n$/, ''));
      return true;
    }
    // 原样的 chunk 交回去：Node 测试报告器写的是 Buffer，转成 string 再写会把多字节字符切坏。
    return passThrough(chunk);
  };
  stdout.write = makePush(originalOut);
  stderr.write = makePush(originalErr);
  try {
    return { result: await fn(), lines };
  } finally {
    stdout.write = originalOut;
    stderr.write = originalErr;
  }
}

function bytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

// ------------------------------------------------------------------ 1. 开关解析

test('resolveProtocolLogSettings：默认全关，两种写法都认，拼错的档位/方向当没开', () => {
  const off = resolveProtocolLogSettings({});
  assert.deepEqual([...off.in], []);
  assert.deepEqual([...off.out], []);
  assert.equal(protocolLogEnabled(off), false, '不配 env 就必须是零开销');

  const both = resolveProtocolLogSettings({ PI_BOT_ACP_PROTOCOL_LOG: 'raw,decoded' });
  assert.deepEqual([...both.in].sort(), ['decoded', 'raw']);
  assert.deepEqual([...both.out].sort(), ['decoded', 'raw']);

  // 带方向前缀的写法覆盖全局方向。
  const split = resolveProtocolLogSettings({ PI_BOT_ACP_PROTOCOL_LOG: 'in:raw,out:decoded' });
  assert.deepEqual([...split.in], ['raw']);
  assert.deepEqual([...split.out], ['decoded']);

  // 只开一个方向：`PI_BOT_ACP_PROTOCOL_LOG_DIR` 给默认方向。
  const inOnly = resolveProtocolLogSettings({
    PI_BOT_ACP_PROTOCOL_LOG: 'raw',
    PI_BOT_ACP_PROTOCOL_LOG_DIR: 'in',
  });
  assert.deepEqual([...inOnly.in], ['raw']);
  assert.deepEqual([...inOnly.out], []);
  assert.equal(protocolLogEnabled(inOnly), true);

  const typo = resolveProtocolLogSettings({ PI_BOT_ACP_PROTOCOL_LOG: 'raww,in:decod,out:' });
  assert.equal(protocolLogEnabled(typo), false, '拼错不该悄悄开一个看不懂的档');
});

// ------------------------------------------------------------------ 2. 切行

test('createLineSplitter：半行跨 chunk 拼回一帧，CRLF 与空行都不产生多余行', () => {
  const lines: Array<{ line: string; truncated: boolean }> = [];
  const push = createLineSplitter((line, truncated) => lines.push({ line, truncated }));

  // 一帧被切成三块：前两块都是半行。
  push(bytes('{"jsonrpc":"2.0","id":1,"met'));
  assert.equal(lines.length, 0, '半行不许提前回调');
  push(bytes('hod":"session/'));
  assert.equal(lines.length, 0);
  push(bytes('new"}\n'));
  assert.deepEqual(lines, [{ line: '{"jsonrpc":"2.0","id":1,"method":"session/new"}', truncated: false }]);

  // 一次 chunk 里多行 + CRLF + 空行。
  push(bytes('{"a":1}\r\n\r\n{"b":2}\n'));
  assert.deepEqual(
    lines.map((item) => item.line),
    ['{"jsonrpc":"2.0","id":1,"method":"session/new"}', '{"a":1}', '{"b":2}'],
  );
});

test('createLineSplitter：多字节字符被 chunk 边界切断也不出替换字符', () => {
  const lines: string[] = [];
  const push = createLineSplitter((line) => lines.push(line));
  const all = bytes('{"text":"中文回答"}\n');
  // 故意切在一个汉字中间（UTF-8 三字节里的第二个）。
  push(all.subarray(0, 11));
  push(all.subarray(11));
  assert.deepEqual(lines, ['{"text":"中文回答"}']);
  assert.equal(lines[0].includes('\uFFFD'), false);
});

test('createLineSplitter：超长单行只记截断标志，不把整帧攒进内存', () => {
  const lines: Array<{ line: string; truncated: boolean }> = [];
  const push = createLineSplitter((line, truncated) => lines.push({ line, truncated }), 16);
  push(bytes('{"x":"'));
  push(bytes('y'.repeat(100_000)));
  push(bytes('"}\n'));
  assert.equal(lines.length, 1);
  assert.equal(lines[0].truncated, true);
  assert.ok(lines[0].line.length <= 16, `截断后长度应 <= 16，实际 ${lines[0].line.length}`);
  push(bytes('{"ok":1}\n'));
  assert.deepEqual(lines[1], { line: '{"ok":1}', truncated: false });
});

test('createLineSplitter.flush：结尾没换行的半行也交出去（对端写一半就死了）', () => {
  const lines: string[] = [];
  const push = createLineSplitter((line) => lines.push(line));
  push(bytes('{"jsonrpc":"2.0","id":1}\n{"half":'));
  assert.deepEqual(lines, ['{"jsonrpc":"2.0","id":1}'], '完整帧先出，半行还攒着');
  push.flush();
  assert.deepEqual(lines, ['{"jsonrpc":"2.0","id":1}', '{"half":']);
});

// ------------------------------------------------------------------ 3. 三档

test('全关：tap 原样返回同一个流，一个字节的日志都不打', async () => {
  const tap = createProtocolTap({ settings: resolveProtocolLogSettings({}) });
  assert.equal(tap.enabled, false);
  const input = new ReadableStream<Uint8Array>({ start: (c) => c.close() });
  const output = new WritableStream<Uint8Array>();
  assert.equal(tap.input(input), input, '关闭时不能多包一层 pipe');
  assert.equal(tap.output(output), output);

  const { lines } = await captureLogs(async () => {
    const push = createLineSplitter(() => {});
    push(bytes('{"jsonrpc":"2.0","method":"session/update","params":{"x":1}}\n'));
  });
  assert.deepEqual(lines, []);
});

test('raw 档：打截断后的原始行；decoded 只打摘要，正文不进日志', async () => {
  const settings = resolveProtocolLogSettings({ PI_BOT_ACP_PROTOCOL_LOG: 'raw,decoded' });
  const tap = createProtocolTap({ settings, label: 'codex' });
  const { lines } = await captureLogs(async () => {
    const frame = JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-1',
        update: { sessionUpdate: 'agent_message_chunk', content: '这是完整回答正文' },
      },
    });
    const piped = tap.input(new Blob([bytes(`${frame}\n`)]).stream());
    await new Response(piped).text();
  });
  assert.equal(lines.length, 2, lines.join('\n'));
  // raw 是「原文」，本来就会带着正文 —— 它的用途是排协议时序，靠单行上限控制体积。
  assert.match(lines[0], /codex in raw: .*"agent_message_chunk"/);
  assert.match(lines[1], /codex in decoded: type=notification method=session\/update session=sess-1/);
  assert.match(lines[1], /update=agent_message_chunk/);
  // decoded 是**摘要**：只报身份字段，正文一个字都不许出现（否则等于把会话内容抄一份进日志文件）。
  assert.equal(lines[1].includes('这是完整回答正文'), false, `decoded 不该带正文: ${lines[1]}`);
});

test('decoded 档：响应帧只有 id/type，报错帧带 error 摘要而不是整段栈', () => {
  assert.match(
    summarizeMessage({ jsonrpc: '2.0', id: 7, result: { sessionId: 'sess-9', configOptions: [] } }),
    /type=response id=7 session=sess-9 keys=\{sessionId,configOptions\}/,
  );
  const errorLine = summarizeMessage({
    jsonrpc: '2.0',
    id: 3,
    error: { code: -32000, message: 'authentication required: please sign in' },
  });
  assert.match(errorLine, /type=error-response id=3/);
  assert.match(errorLine, /code=-32000/);
  assert.equal(errorLine.includes('\n'), false);
});

test('summarizeMessage：method/sessionId/keys/error.code/update 中的换行与超长内容都会被归一截断', () => {
  const longKey = 'k'.repeat(80);
  const summary = summarizeMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'x\n[2026-12-24T00:00:00.000Z] INFO acp-manager: forged',
    params: {
      sessionId: 'sess\r\nforged-session-' + 's'.repeat(80),
      ['key\nforged']: 1,
      [longKey]: 2,
      update: { sessionUpdate: 'plan\nforged-' + 'u'.repeat(80) },
    },
    error: { code: 'E\nFORGED-' + 'c'.repeat(40), message: 'err\nline2' },
  });
  assert.equal(summary.includes('\n'), false, `摘要不许含换行: ${JSON.stringify(summary)}`);
  assert.equal(summary.includes('\r'), false, `摘要不许含回车: ${JSON.stringify(summary)}`);
  assert.ok(!summary.includes(longKey), '超长 key 应截断');
  assert.ok(!summary.includes('s'.repeat(80)), '超长 sessionId 应截断');
  assert.ok(!summary.includes('u'.repeat(80)), '超长 update 应截断');
  assert.ok(!summary.includes('c'.repeat(40)), '超长 error.code 应截断');
});

test('decode_failed 档：打截断原文 + 错误信息（超长行进这一档是预期行为）', async () => {
  const settings = resolveProtocolLogSettings({ PI_BOT_ACP_PROTOCOL_LOG: 'decode_failed' });
  const tap = createProtocolTap({ settings });
  const { lines } = await captureLogs(async () => {
    const piped = tap.input(new Blob([bytes('{"jsonrpc":"2.0","method":<not json>}\n')]).stream());
    await new Response(piped).text();
  });
  assert.equal(lines.length, 1, lines.join('\n'));
  assert.match(lines[0], /WARN acp-protocol: in decode_failed: /);
  assert.match(lines[0], /<not json>/);
  assert.match(lines[0], /:: /, '要带 parse 的错误信息');
});

test('出站方向独立开关：只开 out 时进站帧一句都不打', async () => {
  const settings = resolveProtocolLogSettings({ PI_BOT_ACP_PROTOCOL_LOG: 'out:raw' });
  const tap = createProtocolTap({ settings });
  assert.equal(tap.enabled, true);
  const { lines } = await captureLogs(async () => {
    // 进站没开档：同一个流对象。
    const input = new ReadableStream<Uint8Array>({ start: (c) => c.close() });
    assert.equal(tap.input(input), input);
    // 出站包一层：写进去的字节仍然原样到达目标。
    const written: string[] = [];
    const target = new WritableStream<Uint8Array>({ write: (chunk) => void written.push(new TextDecoder().decode(chunk)) });
    const wrapped = tap.output(target);
    const writer = wrapped.getWriter();
    await writer.write(bytes('{"jsonrpc":"2.0","id":1,"method":"initialize"}\n'));
    await writer.close();
    assert.equal(written.join(''), '{"jsonrpc":"2.0","id":1,"method":"initialize"}\n', 'tee 不能改字节');
  });
  assert.equal(lines.length, 1, lines.join('\n'));
  assert.match(lines[0], /out raw: .*initialize/);
});

test('E2E：真的开满四档跑一轮 ACP，协议照常工作、日志里没有明文密钥', async () => {
  // 这条守的是「诊断手段不能反而把协议弄挂」：tee 包的是真的 `ndJsonStream` 两端，一轮完整对话（initialize /
  // session/new / prompt / session/update / 权限回调）必须原样跑完。
  const saved = {
    log: process.env.PI_BOT_ACP_PROTOCOL_LOG,
    dir: process.env.PI_BOT_ACP_PROTOCOL_LOG_DIR,
  };
  process.env.PI_BOT_ACP_PROTOCOL_LOG = 'raw,decoded';
  delete process.env.PI_BOT_ACP_PROTOCOL_LOG_DIR;
  const { AcpClientManager } = await import('../src/runtime/acp-manager.js');
  const manager = new AcpClientManager({ probeTimeoutMs: 5000 });
  const cfgPath = path.join(testDir, 'acp-protocol-log.json');
  try {
    manager.upsertAgent(
      'logged',
      { name: 'Logged', command: process.execPath, args: [fixturePath], cwd: workspaceDir },
      cfgPath,
    );
    // 提示词里带一个假凭据：agent 会原样回显，于是它同时出现在出站帧与进站帧里 ——
    // 标题说的「日志里没有明文密钥」就靠这条断言真的验一次（而不是只测「没崩」）。
    const { result, lines } = await captureLogs(async () =>
      manager.runPrompt({
        agentId: 'logged',
        prompt:
          `hello LOGGED_TURN Authorization: Bearer ${FAKE.bearer} ` +
          `OPENAI_API_KEY=${FAKE.stderrToken} Cookie: ${FAKE.cookie} ` +
          `https://api.example.com/v1?access_token=${FAKE.urlToken}`,
        cwd: workspaceDir,
        customPath: cfgPath,
      }),
    );
    assert.equal(result.stopReason, 'end_turn', '开了协议日志也必须跑完这一轮');
    assert.match(result.text, /LOGGED_TURN/, '提示词要原样到达 agent 并回显');
    // 出站帧包含完整提示词：所有凭据形态都不得明文落盘；
    // 进站帧里 fake-acp-agent 会按固定宽度切片回显，可能把 `OPENAI_API_KEY` 切在 `PI_KEY` 处，因此逐帧验证完整出现的凭据（Bearer/Cookie/URL 参数在单帧里，且 out 帧全部脱敏）。
    const outLines = lines.filter((line) => line.includes('Logged out raw:'));
    assert.ok(outLines.length > 0, '应有出站 raw 日志');
    for (const secret of [FAKE.bearer, FAKE.stderrToken, FAKE.cookie, FAKE.urlToken]) {
      assert.equal(
        outLines.some((line) => line.includes(secret)),
        false,
        `出站协议日志里出现了明文凭据：\n${outLines.filter((line) => line.includes(secret)).join('\n')}`,
      );
    }
    for (const secret of [FAKE.bearer, FAKE.cookie, FAKE.urlToken]) {
      assert.equal(
        lines.some((line) => line.includes(secret)),
        false,
        `协议日志里出现了明文凭据：\n${lines.filter((line) => line.includes(secret)).join('\n')}`,
      );
    }
    assert.ok(
      lines.some((line) => line.includes('Bearer [已脱敏]')),
      `凭据应该被打码成占位符，而不是整段消失（否则看不出这里原本有认证头）`,
    );

    const frames = lines.filter((line) => line.includes('acp-protocol:'));
    const show = () => frames.slice(0, 8).join('\n');
    // label 取的是 agent 的 name（一个进程池里可能同时跑多个 CLI），`in` / `out` 标明方向。
    assert.ok(frames.some((line) => /Logged in raw: \{"jsonrpc"/.test(line)), show());
    assert.ok(frames.some((line) => /Logged in decoded: type=response/.test(line)), show());
    assert.ok(frames.some((line) => /Logged out raw: \{"jsonrpc"/.test(line)), show());
    assert.ok(
      frames.some((line) => /Logged out decoded: type=request method=initialize/.test(line)),
      show(),
    );
    assert.ok(
      frames.some((line) => /decoded: type=notification method=session\/update/.test(line)),
      `session/update 的摘要要打得出来\n${show()}`,
    );
  } finally {
    await manager.closeAll();
    if (saved.log === undefined) delete process.env.PI_BOT_ACP_PROTOCOL_LOG;
    else process.env.PI_BOT_ACP_PROTOCOL_LOG = saved.log;
    if (saved.dir !== undefined) process.env.PI_BOT_ACP_PROTOCOL_LOG_DIR = saved.dir;
  }
});

// ------------------------------------------------------------------ 4. 脱敏

/**
 * 假凭据**用 repeat 拼**，不写字面量：一是仓库门禁与 CI 的 secret 扫描会把看起来像真 key 的长串当泄漏，二是
 * 一眼能看出这是构造的夹具。长度/字符集都刚好满足各条规则的门槛。
 */
const fill = (prefix: string, n: number, ch = 'x'): string => prefix + ch.repeat(n);
const FAKE = {
  bearer: fill('bearer.', 24),
  sk: fill('sk-', 16, 'k'),
  ghp: fill('ghp_', 20),
  xoxb: fill('xoxb-', 16),
  akia: fill('AKIA', 16, 'Q'),
  jwt: `${fill('eyJ', 12)}.${fill('eyJ', 12)}.${fill('sig', 12)}`,
  cookie: 'sid=1; ' + fill('sid-', 20),
  urlToken: fill('urltok', 12),
  stderrToken: fill('errtok', 16),
} as const;

test('redactSecretsInText：常见密钥形态全部打码，且不误伤同一行的普通内容', () => {
  const text = [
    `Authorization: Bearer ${FAKE.bearer}`,
    `using key ${FAKE.sk}`,
    `token ${FAKE.ghp}`,
    `slack ${FAKE.xoxb}`,
    `aws ${FAKE.akia}`,
    `jwt ${FAKE.jwt}`,
    `Cookie: ${FAKE.cookie}`,
    `GET https://api.example.com/v1/data?user=42&access_token=${FAKE.urlToken}&page=2`,
    'open https://example.com/oauth/authorize?client_id=abc to login',
  ].join('\n');
  const out = redactSecretsInText(text);

  for (const leaked of [FAKE.bearer, FAKE.sk, FAKE.ghp, FAKE.xoxb, FAKE.akia, FAKE.jwt, FAKE.cookie, FAKE.urlToken]) {
    assert.equal(out.includes(leaked), false, `没脱掉：${leaked}\n${out}`);
  }
  // 授权链接整段折叠，`client_id` 跟着消失；普通参数与主机名保留，日志才定位得到是哪个平台。
  assert.equal(out.includes('client_id=abc'), false, out);
  // 保留可定位的信息：主机名、普通查询参数、Bearer 这个词。
  assert.match(out, /https:\/\/api\.example\.com\/v1\/data\?user=42&access_token=\[已脱敏\]&page=2/);
  assert.match(out, /https:\/\/example\.com\[已脱敏授权链接\]/);
  assert.match(out, /Authorization: \[已脱敏\]|Authorization: Bearer \[已脱敏\]/);
  assert.equal(redactSecretsInText(out), out, '重复过一遍必须不变（幂等）');
});

test('redactSecretsInText：JSON 帧里的凭据头也认得（raw 档最常见的就是这种）', () => {
  const frame = JSON.stringify({ method: 'x', params: { authorization: `Bearer ${FAKE.bearer}` } });
  const out = redactSecretsInText(frame);
  assert.equal(out.includes(FAKE.bearer), false, out);
  assert.match(out, /"authorization":"Bearer \[已脱敏\]"/, '折完还得是合法 JSON，端口号的引号不能被吃掉');
});

test('redactSecretsInText：JSON 里被引号包住的 key（env / header 形态）也认得', () => {
  // 协议帧是 JSON：`{"x-api-key": …}` / `{"OPENAI_API_KEY": …}` 是最常见的形态，而 key 前缀字符类原来只认
  // 空白和括号，被一个双引号挡住 —— 整条凭据原样进日志。这条用例守的就是这个绕过。
  // 值全部引用 FAKE 构造串（纯变量引用；夹具里没有看起来像真 key 的字面量）。
  // 这里喂的是**原始 JSON 行**，与 protocol-log 的 `raw` 档走同一条路径。
  const opaque = FAKE.stderrToken;
  const frame =
    `{"jsonrpc":"2.0","method":"session/new","params":{"mcpServers":[{"name":"x","env":` +
    `{"OPENAI_API_KEY":"${opaque}","ANTHROPIC_AUTH_TOKEN":"${opaque}"}}],` +
    `"headers":{"x-api-key":"${opaque}"},"cookie":"${opaque}"}}`;
  const out = redactSecretsInText(frame);
  assert.equal(out.includes(opaque), false, `引号包住的 key 漏了: ${out}`);
  assert.ok((out.match(/已脱敏/g) ?? []).length >= 4, `四处 key/头都该有占位符: ${out}`);
  assert.ok(out.startsWith('{"jsonrpc":"2.0"'), `折完还是 JSON 形状: ${out}`);

  // 用量字段不能被误伤（`token` 后面跟着 `s` 就交不出 `[:=]`）。
  const usage = 'input_tokens=1200 total_tokens=3400 max_tokens=8192';
  assert.equal(redactSecretsInText(usage), usage, `不该动用量字段: ${redactSecretsInText(usage)}`);

  // 新规则同样要幂等（stderr 尾部与协议帧会重复过）。
  assert.equal(redactSecretsInText(out), out, '重复过一遍必须不变（幂等）');
});

test('redactSecretsInText：真实 buildNewSessionRequest 的 MCP env/headers/args 形态全部脱敏且幂等', () => {
  const opaque = FAKE.stderrToken;
  const built = buildNewSessionRequest(
    '/tmp/workspace',
    [
      {
        name: 'stdio-mcp',
        command: 'npx',
        args: ['srv', '--token', opaque, `--api-key=${opaque}`, '--password', opaque, '--auth', '--verbose'],
        env: [
          { name: 'MY_OPAQUE_TOKEN', value: opaque },
          { name: 'ClientSecret', value: opaque },
          { name: 'DB_PWD', value: opaque },
          { name: 'NODE_ENV', value: 'production' },
        ],
      },
      {
        type: 'http',
        name: 'http-mcp',
        url: 'https://mcp.example.com/mcp',
        headers: [
          { name: 'x-api-key', value: opaque },
          { name: 'Authorization', value: `Bearer ${FAKE.bearer}` },
          { name: 'X-Session-Cookie', value: opaque },
          { name: 'Accept', value: 'application/json' },
        ],
      },
    ],
    { protocolVersion: 1, agentCapabilities: {} },
  );
  const frame = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/new', params: built.params });
  const out = redactSecretsInText(frame);
  assert.equal(out.includes(opaque), false, `真实 session/new 帧漏了不透明凭据: ${out}`);
  assert.equal(out.includes(FAKE.bearer), false, `真实 session/new 帧漏了 Bearer: ${out}`);
  assert.ok(out.includes('"production"'), '非敏感 env 值应保留');
  assert.ok(out.includes('"application/json"'), '非敏感 header 值应保留');
  assert.ok(out.includes('"--verbose"'), '非敏感后续 flag 不应被误吞');
  assert.ok(out.includes('Bearer [已脱敏]'), 'Authorization 应保留 Bearer 方案');
  assert.equal(redactSecretsInText(out), out, '重复脱敏必须幂等');

  const reversed = JSON.stringify({ value: opaque, name: 'JWT_TOKEN' });
  const reversedOut = redactSecretsInText(reversed);
  assert.equal(reversedOut.includes(opaque), false, `value 在前的形态漏脱敏: ${reversedOut}`);
  assert.equal(redactSecretsInText(reversedOut), reversedOut, 'reversed 应幂等');

  const truncated = `{"name":"MY_SECRET","value":"${opaque.slice(0, 12)}`;
  assert.equal(redactSecretsInText(truncated).includes(opaque.slice(0, 12)), false, '截断末尾值也应脱敏');

  const cli = `cmd --token ${opaque} --api-key=${opaque} --password "${opaque}" --port 8080`;
  const cliOut = redactSecretsInText(cli);
  assert.equal(cliOut.includes(opaque), false, `CLI 参数形态漏脱敏: ${cliOut}`);
  assert.ok(cliOut.includes('--port 8080'), '普通 CLI 参数应保留');
  assert.equal(redactSecretsInText(cliOut), cliOut, 'CLI 脱敏应幂等');
});

test('协议帧日志截断边界：Bearer 跨越 maxLineChars 仍先脱敏再截断，不留明文片段', async () => {
  const settings = resolveProtocolLogSettings({ PI_BOT_ACP_PROTOCOL_LOG: 'raw' });
  const tap = createProtocolTap({ settings, label: 'edge' });
  const marker = 'Bearer ' + FAKE.bearer;
  // 前面留空格确保 `\bBearer` 边界成立，且让 "Bearer " + 4 个字符刚好落在 DEFAULT_MAX_PROTOCOL_LINE_CHARS 之前。
  const padLen = DEFAULT_MAX_PROTOCOL_LINE_CHARS - 'Bearer '.length - 4 - 1;
  const line = 'a'.repeat(padLen) + ' ' + marker + 'tail';
  const { lines } = await captureLogs(async () => {
    const piped = tap.input(new Blob([bytes(`${line}\n`)]).stream());
    await new Response(piped).text();
  });
  assert.equal(lines.length, 1, lines.join('\n'));
  const fragment = FAKE.bearer.slice(0, 4);
  assert.equal(lines[0].includes(`Bearer ${fragment}`), false, `截断边界漏了 Bearer 片段: ${lines[0].slice(-80)}`);
  assert.ok(lines[0].includes('…[truncated]'), '超长行仍应标注 truncated');
});

test('协议日志异常隔离：stdout 抛错不打断流，writable close/abort 都会 flush 并释放锁', async () => {
  const settings = resolveProtocolLogSettings({ PI_BOT_ACP_PROTOCOL_LOG: 'raw,decoded' });
  const tap = createProtocolTap({ settings, label: 'fault' });
  const originalWrite = process.stdout.write.bind(process.stdout);
  let threw = false;
  (process.stdout as unknown as { write: (chunk: unknown) => boolean }).write = (chunk: unknown) => {
    const text = String(chunk);
    if (text.includes('fault in raw:') || text.includes('fault out raw:')) {
      threw = true;
      throw new Error('broken pipe');
    }
    return originalWrite(chunk);
  };
  try {
    const frame = '{"jsonrpc":"2.0","id":1,"method":"ping"}\n';
    const piped = tap.input(new Blob([bytes(frame)]).stream());
    assert.equal(await new Response(piped).text(), frame, '日志抛错不能破坏入站流');
    assert.equal(threw, true, '应实际触发了 stdout 抛错');
  } finally {
    process.stdout.write = originalWrite;
  }

  // close 释放锁且不吞掉下游写入
  const closedWritten: string[] = [];
  const closeTarget = new WritableStream<Uint8Array>({
    write: (chunk) => void closedWritten.push(new TextDecoder().decode(chunk)),
  });
  const w1 = tap.output(closeTarget).getWriter();
  await w1.write(bytes('{"half":'));
  await w1.close();
  assert.equal(closedWritten.join(''), '{"half":');
  assert.equal(closeTarget.locked, false, 'close 后应释放底层 writer 锁');

  // abort 也必须 flush 并释放锁
  const { lines: abortLines } = await captureLogs(async () => {
    const abortTarget = new WritableStream<Uint8Array>();
    const w2 = tap.output(abortTarget).getWriter();
    await w2.write(bytes('{"jsonrpc":"2.0","id":9,"method":"aborted-half"}'));
    await w2.abort(new Error('boom'));
    assert.equal(abortTarget.locked, false, 'abort 后应释放底层 writer 锁');
  });
  assert.ok(abortLines.some((line) => line.includes('aborted-half')), `abort 时应 flush 半行: ${abortLines.join('\n')}`);
});

test('redactSecretsInText：data URI 与超长 base64 也折叠（复用原有行为）', () => {
  const png = `data:image/png;base64,${'A'.repeat(400)}`;
  const out = redactSecretsInText(`payload ${png} end`);
  assert.equal(out.includes('A'.repeat(400)), false);
  assert.match(out, /\[图片 \(image\/png\)\]/);
  assert.match(redactSecretsInText(`blob ${'B'.repeat(300)} end`), /\[已省略 base64 数据 \(300 字符\)\]/);
});

test('原有导出行为不变：sanitizeToolOutputString / redactBase64InString 还按老样子工作', () => {
  assert.equal(redactBase64InString('no secrets here'), 'no secrets here');
  const sanitized = sanitizeToolOutputString(JSON.stringify({ type: 'image', mimeType: 'image/png', data: 'A'.repeat(200) }));
  assert.match(sanitized, /\[图片 \(image\/png\)\]/);
  assert.equal(sanitized.includes('A'.repeat(200)), false);
});

// ------------------------------------------------------------------ 5. stderr 保尾

test('sanitizeStderrTail：只留尾部（先截后脱敏），尾部里的密钥照样打码', () => {
  const head = `x${'old noise '.repeat(2000)}`;
  const text = `${head}\nFatal: Authorization: Bearer ${FAKE.stderrToken} rejected`;
  const tail = sanitizeStderrTail(text);
  assert.ok(tail.length <= MAX_STDERR_TAIL_CHARS, `尾部应 <= ${MAX_STDERR_TAIL_CHARS}，实际 ${tail.length}`);
  assert.equal(tail.includes(FAKE.stderrToken), false, `stderr 尾部漏了密钥: ${tail}`);
  assert.match(tail, /Fatal: Authorization: Bearer \[已脱敏\] rejected/, '尾部保留可读的错误上下文');
  assert.equal(sanitizeStderrTail(text, 20).length <= 20, true);
});

test('sanitizeStderrTail：Bearer 与 sk- 落在 -limit 切点两侧时仍完整脱敏，不漏明文片段', () => {
  const bearerFrag = 'Bearer ' + FAKE.bearer;
  // 让切点正好切在 "Bearer " 中间，只剩 "arer " + token
  const bearerText = 'z'.repeat(100) + ' ' + bearerFrag + ' end';
  const bearerLimit = bearerFrag.length + 4 - 3;
  const bearerTail = sanitizeStderrTail(bearerText, bearerLimit);
  assert.ok(bearerTail.length <= bearerLimit);
  assert.equal(bearerTail.includes(FAKE.bearer), false, `切点切断 Bearer 导致漏脱敏: ${bearerTail}`);
  assert.equal(bearerTail.includes(FAKE.bearer.slice(0, 8)), false, `切点漏出 Bearer 片段: ${bearerTail}`);

  // 让切点正好切掉 "sk-" 前缀，只剩 kkk...
  const skText = 'z'.repeat(100) + ' ' + FAKE.sk + ' end';
  const skLimit = FAKE.sk.length + 4 - 3;
  const skTail = sanitizeStderrTail(skText, skLimit);
  assert.ok(skTail.length <= skLimit);
  assert.equal(skTail.includes('k'.repeat(8)), false, `切点切断 sk- 导致漏脱敏: ${skTail}`);
});

test('createStderrCapture：多字节字符被 chunk 边界切断也不出替换字符', () => {
  const capture = createStderrCapture(512);
  const raw = bytes('错误：连接被拒绝');
  capture.push(raw.subarray(0, 4)); // 切在「错」的第三字节中间
  capture.push(raw.subarray(4));
  const tail = capture.read();
  assert.equal(tail.includes('\uFFFD'), false, `切坏了: ${tail}`);
  assert.match(tail, /错误：连接被拒绝/);
});

test('createStderrCapture：环形保尾 + 读出即脱敏 + 没输出时为空', () => {
  const capture = createStderrCapture(200);
  assert.equal(capture.read(), '', '子进程没写 stderr 时必须是空串（调用方据此省略括号）');
  capture.push('a'.repeat(4000));
  capture.push(`\nboom token=${FAKE.stderrToken}`);
  const tail = capture.read();
  assert.ok(tail.length <= 200, `保尾应 <= 200，实际 ${tail.length}`);
  assert.equal(tail.includes(FAKE.stderrToken), false, `stderr 尾部漏了密钥: ${tail}`);
  assert.ok(tail.includes(REDACTED), `应留下可见的脱敏占位: ${tail}`);
});

// ------------------------------------------------------------------ 6. Slice B1 回归

const {
  MAX_PROTOCOL_DECODE_LINE_CHARS,
} = await import('../src/runtime/acp/protocol-log.js');
const {
  REDACTED_AUTH_URL,
  sanitizeLogControlChars,
  sliceRedactedHead,
  sliceRedactedTail,
} = await import('../src/runtime/acp/output-sanitize.js');

test('Slice B1: Basic / URL userinfo / 转义引号 / 短密码 / 含空格值 / 非紧邻 {name,value} 且合法 JSON 严格可 parse', () => {
  // 1. 独立 Basic <token> 脱敏，不误伤普通英文 "Basic authentication"
  const basicCred = 'Basic ' + Buffer.from('alice:supersecret').toString('base64');
  const basicOut = redactSecretsInText(`${basicCred} | Basic authentication failed`);
  assert.equal(basicOut.includes(Buffer.from('alice:supersecret').toString('base64')), false, basicOut);
  assert.ok(basicOut.includes('Basic [已脱敏]'), basicOut);
  assert.ok(basicOut.includes('Basic authentication failed'), basicOut);
  assert.equal(redactSecretsInText('Authorization: Basic pw'), 'Authorization: Basic [已脱敏]');
  assert.equal(redactSecretsInText(basicOut), basicOut, 'Basic 脱敏幂等');

  // 2. URL userinfo 脱敏（含空密码与授权链接）
  const userInfoOut = redactSecretsInText(
    'connect https://alice:s3cr3t@api.example.com/v1 and https://tokonly:@api.example.com/v2',
  );
  assert.equal(userInfoOut.includes('s3cr3t'), false, userInfoOut);
  assert.equal(userInfoOut.includes('alice:'), false, userInfoOut);
  assert.equal(userInfoOut.includes('tokonly'), false, userInfoOut);
  assert.match(userInfoOut, /https:\/\/\[已脱敏\]@api\.example\.com\/v1/);
  assert.match(userInfoOut, /https:\/\/\[已脱敏\]@api\.example\.com\/v2/);
  const authWithUser = redactSecretsInText('open https://bob:pw99@auth.example.com/oauth/authorize?code=abc');
  assert.equal(authWithUser.includes('pw99'), false, authWithUser);
  assert.equal(authWithUser.includes('bob'), false, authWithUser);
  assert.equal(authWithUser, `open https://auth.example.com${REDACTED_AUTH_URL}`);
  assert.equal(redactSecretsInText(userInfoOut), userInfoOut, 'URL userinfo 脱敏幂等');

  // 3. 合法 JSON 递归脱敏：严格 JSON.parse 合法、免疫键序/中间字段/空格/转义引号/短密码、保留非敏感字段
  const complexFrame = JSON.stringify({
    jsonrpc: '2.0',
    id: 42,
    method: 'session/new',
    params: {
      sessionId: 'sess-keep-me',
      authMethods: ['oauth'],
      input_tokens: 123,
      headers: {
        'x-api-key': 'a b"c',
        OPENAI_API_KEY: 'pw',
        authorization: `Bearer ${FAKE.bearer}`,
      },
      mcpServers: [
        {
          name: 'srv',
          args: ['run', '--token', FAKE.stderrToken, `--password=short`, '--auth', '--verbose'],
          env: [
            { name: 'MY_SECRET_KEY', type: 'env', value: 'has space "quote"' },
            { value: 'rev-secret', extra: 1, name: 'API_TOKEN' },
            { name: 'NODE_ENV', value: 'production' },
          ],
        },
      ],
      nested: JSON.stringify({ 'x-api-key': 'inner "pw"' }),
    },
  });
  const redactedJson = redactSecretsInText(complexFrame);
  const parsed = JSON.parse(redactedJson) as {
    params: {
      sessionId: string;
      authMethods: string[];
      input_tokens: number;
      headers: Record<string, string>;
      mcpServers: Array<{ args: string[]; env: Array<Record<string, unknown>> }>;
      nested: string;
    };
  };
  assert.equal(parsed.params.sessionId, 'sess-keep-me');
  assert.deepEqual(parsed.params.authMethods, ['oauth']);
  assert.equal(parsed.params.input_tokens, 123);
  assert.equal(parsed.params.headers['x-api-key'], REDACTED);
  assert.equal(parsed.params.headers.OPENAI_API_KEY, REDACTED);
  assert.equal(parsed.params.headers.authorization, `Bearer ${REDACTED}`);
  assert.deepEqual(parsed.params.mcpServers[0].args, ['run', '--token', REDACTED, `--password=${REDACTED}`, '--auth', '--verbose']);
  assert.equal(parsed.params.mcpServers[0].env[0].value, REDACTED);
  assert.equal(parsed.params.mcpServers[0].env[1].value, REDACTED);
  assert.equal(parsed.params.mcpServers[0].env[2].value, 'production');
  assert.deepEqual(JSON.parse(parsed.params.nested), { 'x-api-key': REDACTED });
  assert.equal(redactSecretsInText(redactedJson), redactedJson, '复杂 JSON 脱敏幂等');

  // 4. 不可 parse 的文本 / 截断行：转义引号与非紧邻 {name, ..., value} 同样脱敏
  const escapedLine = 'log: {\\"x-api-key\\":\\"a b\\\\\\"c\\",\\"OPENAI_API_KEY\\":\\"pw\\"}';
  const escapedOut = redactSecretsInText(escapedLine);
  assert.equal(escapedOut.includes('a b'), false, escapedOut);
  assert.equal(escapedOut.includes('pw'), false, escapedOut);
  assert.equal(redactSecretsInText(escapedOut), escapedOut, '转义 JSON 脱敏幂等');

  const truncNonAdj = '{"name":"OPENAI_API_KEY","type":"env","value":"my-trunc-secret';
  const truncOut = redactSecretsInText(truncNonAdj);
  assert.equal(truncOut.includes('my-trunc-secret'), false, truncOut);
  assert.ok(truncOut.includes(REDACTED), truncOut);
});

test('Slice B1: decoded 120 字符边界先脱敏再截断，且 head/tail 保护 REDACTED_AUTH_URL', () => {
  const cases = [
    `${'a'.repeat(110)} Bearer ${FAKE.bearer}`,
    `${'b'.repeat(115)} ${FAKE.sk}`,
    `${'c'.repeat(108)} password=topsecretvalue123`,
    `${'d'.repeat(92)} https://example.com/oauth/authorize?code=supersecretcode`,
  ];
  for (const message of cases) {
    const summary = summarizeMessage({ jsonrpc: '2.0', id: 1, error: { code: -1, message } });
    for (const secret of [FAKE.bearer.slice(0, 6), FAKE.sk.slice(3, 10), 'topsecret', 'supersecret']) {
      assert.equal(summary.includes(secret), false, `decoded 截断边界漏了明文前缀: ${summary}`);
    }
    assert.equal(summary.includes('[已脱') && !summary.includes(REDACTED) && !summary.includes(REDACTED_AUTH_URL), false, summary);
  }

  // 直接验证 sliceRedactedHead / sliceRedactedTail 保护 REDACTED_AUTH_URL
  const authStr = `prefix ${REDACTED_AUTH_URL} suffix`;
  const headCut = sliceRedactedHead(authStr, `prefix ${REDACTED_AUTH_URL}`.length - 3);
  assert.equal(headCut, 'prefix ');
  const tailCut = sliceRedactedTail(authStr, `${REDACTED_AUTH_URL} suffix`.length - 3);
  assert.equal(tailCut, ' suffix');
});

test('Slice B1: ANSI/OSC/C0/C1 清洗 + stderr 前缀切断后的超长 JWT 片段保护', async () => {
  const dirty = `ok\u001b]0;forged title\u0007\u001b[31mBearer ${FAKE.bearer}\u001b[0m\rforged\u0085end`;
  const tail = sanitizeStderrTail(dirty);
  assert.equal(tail.includes('\u001b'), false, JSON.stringify(tail));
  assert.equal(tail.includes('\r'), false, JSON.stringify(tail));
  assert.equal(tail.includes('\u0085'), false, JSON.stringify(tail));
  assert.equal(tail.includes(FAKE.bearer), false, tail);
  assert.ok(tail.includes(`Bearer ${REDACTED}`), tail);

  // ANSI 拆开 sk- 前缀时也应先洗再脱
  const splitSk = `err \u001b[1msk-\u001b[0m${'k'.repeat(20)} end`;
  const splitTail = sanitizeStderrTail(splitSk);
  assert.equal(splitTail.includes('k'.repeat(8)), false, splitTail);
  assert.ok(splitTail.includes(REDACTED), splitTail);

  // raw / decode_failed 同样清洗控制字符
  assert.equal(sanitizeLogControlChars('a\u001b[32mb\rc\nd\u009b31m'), 'ab c d');
  const settings = resolveProtocolLogSettings({ PI_BOT_ACP_PROTOCOL_LOG: 'raw,decode_failed' });
  const tap = createProtocolTap({ settings, label: 'ctl\r\nagent' });
  const { lines } = await captureLogs(async () => {
    const piped = tap.input(new Blob([bytes('\u001b[31mbad\r\u0085frame\n')]).stream());
    await new Response(piped).text();
  });
  for (const line of lines) {
    // oxlint-disable-next-line eslint/no-control-regex -- 断言日志行不含控制字符，本就需要匹配控制字符
    assert.equal(/[\u0000-\u001f\u007f-\u009f]/.test(line), false, `日志行残留控制字符: ${JSON.stringify(line)}`);
  }

  // 超长 JWT 在 stderr 头部被截掉 eyJ 后残留 payload.signature，仍不得泄漏
  const hugeJwt = `eyJ${'A'.repeat(120)}.${'B'.repeat(220)}.${'C'.repeat(180)}`;
  const jwtTail = sanitizeStderrTail(`${hugeJwt} trailing-error`, 60);
  assert.equal(jwtTail.includes('C'.repeat(20)), false, `残留 JWT 签名泄露: ${jwtTail}`);
  assert.equal(jwtTail.includes('B'.repeat(20)), false, `残留 JWT payload 泄露: ${jwtTail}`);
  assert.ok(jwtTail.includes('trailing-error'), jwtTail);

  const jwtCapture = createStderrCapture(60);
  jwtCapture.push(`${hugeJwt} cap-end`);
  const capTail = jwtCapture.read();
  assert.equal(capTail.includes('C'.repeat(20)), false, `createStderrCapture 残留 JWT 签名泄露: ${capTail}`);
  assert.ok(capTail.includes('cap-end'), capTail);
});

test('Slice B1: createStderrCapture.read() 不破坏半个 UTF-8 后续 push；writable 异常释放锁；decoded-only 放宽大帧', async () => {
  // 1. 中途 read() 不丢后续 UTF-8 字节
  const capture = createStderrCapture(256);
  const raw = bytes('中文错误');
  capture.push(raw.subarray(0, 4)); // 「中」(3) + 「文」的第 1 字节
  const mid = capture.read();
  assert.equal(mid, '中', `中途读取应只返回完整字符且无 U+FFFD: ${JSON.stringify(mid)}`);
  capture.push(raw.subarray(4));
  assert.equal(capture.read(), '中文错误');

  // 2. tappedWritable.write() 抛错时释放底层锁
  const settings = resolveProtocolLogSettings({ PI_BOT_ACP_PROTOCOL_LOG: 'out:raw' });
  const tap = createProtocolTap({ settings });
  const failingTarget = new WritableStream<Uint8Array>({
    write() {
      throw new Error('sink failed');
    },
  });
  const writer = tap.output(failingTarget).getWriter();
  await assert.rejects(() => writer.write(bytes('{"id":1}\n')), /sink failed/);
  assert.equal(failingTarget.locked, false, 'write 抛错后应释放底层 writer 锁');

  // 3. 仅开 decoded 时，合法 > 4KB 大 JSON 帧不会因 4352 硬切丢失摘要
  const decodedOnly = createProtocolTap({
    settings: resolveProtocolLogSettings({ PI_BOT_ACP_PROTOCOL_LOG: 'decoded' }),
    label: 'big',
  });
  const bigFrame = JSON.stringify({
    jsonrpc: '2.0',
    id: 99,
    method: 'session/new',
    params: { sessionId: 'sess-big', padding: 'p'.repeat(12_000) },
  });
  assert.ok(bigFrame.length > DEFAULT_MAX_PROTOCOL_LINE_CHARS && bigFrame.length < MAX_PROTOCOL_DECODE_LINE_CHARS);
  const { lines } = await captureLogs(async () => {
    const piped = decodedOnly.input(new Blob([bytes(`${bigFrame}\n`)]).stream());
    await new Response(piped).text();
  });
  assert.equal(lines.length, 1, lines.join('\n'));
  assert.match(lines[0], /big in decoded: type=request method=session\/new id=99 session=sess-big/);
});
