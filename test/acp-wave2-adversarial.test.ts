/**
 * ACP 第一批改造 · 对抗性验证（跨模块接缝 + 边界/恶意输入）。
 *
 * 这个文件不重复各 reviewer 的单文件逐行 review，只钉两类事情：
 *
 * 1. **接缝两侧的契约是否一致**（A 以为 B 会抛，B 其实返回 undefined 的那类）：
 *    - `permission-gate → approvals → approval-helpers`：同一个路径，文件工具与 shell 必须得到同一个归属答案；
 *    - `process-pool → protocol-log → output-sanitize`：行边界只由字节流内容决定，与 chunk 怎么切无关；
 *    - `usage-normalize → usage-cli → usage-post`：归一化是幂等的，且恶意数值不会穿过落账口；
 *    - `cancel-dispatch`：abort 与 watchdog 双触发只发一次 cancel。
 * 2. **打不坏的点**（写成断言，改坏了会红）与**已知缺口**（明确标注，改的时候要主动翻断言）。
 *
 * 纯函数为主，不启 platform：这类接缝的失败模式是「两个模块各自实现一遍」，用同一份输入喂两侧最能钉住。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-acp-adversarial-'));
// 数据目录刻意不放在 `<HOME>/.pi-bot`：那个位置在 `PI_BOT_TEST=1` 下是 `src/config.ts` 眼里的生产目录（会 FATAL）。
const HOME = path.join(testDir, 'home');
const DATA = path.join(HOME, '.pi-bot-data');
fs.mkdirSync(path.join(DATA, 'secrets'), { recursive: true, mode: 0o700 });
fs.writeFileSync(path.join(DATA, 'secrets', 'slack.token'), 'xoxb-not-a-real-token\n');
process.env.HOME = HOME;
process.env.PI_BOT_DATA = DATA;
process.env.PI_BOT_TEST = '1';

const { PATHS } = await import('../src/config.js');
const { extractShellPathCandidates } = await import('../src/domain/shell-secrets-scan.js');
const { findProtectedSecretsInCommand, isProtectedSecretsTarget, protectedSecretsRefusal } = await import(
  '../src/runtime/approval-helpers.js'
);
const { createLineSplitter, createStderrCapture } = await import('../src/runtime/acp/protocol-log.js');
const { MAX_STDERR_TAIL_CHARS, redactSecretsInText, sanitizeStderrTail } = await import(
  '../src/runtime/acp/output-sanitize.js'
);
const { classifyAcpUsage, enforceAcpUsageInvariants, normalizeAcpTokenUsage, worseAcpUsageStatus } = await import(
  '../src/runtime/acp/usage-normalize.js'
);
const { createCancelDispatcher, waitForOrTimeout } = await import('../src/runtime/acp/cancel-dispatch.js');
const { noteUnconsumedSessionUpdate, summarizeUnconsumedUpdate } = await import(
  '../src/runtime/acp/unconsumed-update.js'
);

after(() => {
  fs.rmSync(testDir, { recursive: true, force: true });
});

const CWD = path.join(testDir, 'workspace');
fs.mkdirSync(CWD, { recursive: true });
const TILDE_SECRETS = '~/.pi-bot-data/secrets';

// ================================================================ 接缝 1：permission-gate → approvals
//
// 这条硬规则的说法是「归属判定只有一个实现」。这里不重测「命中就 deny」（`approval-secrets-shell.test.ts`
// 已经用真 `evaluateCall` 钉过），而是钉**同一路径在两份候选源上答案一致** —— 漂移才是真正的风险：
// `read` 拒、`bash` 放行这种组合，任何单侧用例都测不出来。

test('接缝1：同一个路径，文件工具与 shell 的归属判定必须一致（不存在 read 拒 / bash 放行）', () => {
  const forms = [
    path.join(PATHS.secrets, 'slack.token'), // 绝对路径
    `${TILDE_SECRETS}/slack.token`, // `~` 展开
    '~/.pi-bot-data/secrets/slack.token', // 同上，写法不同
    `${TILDE_SECRETS}/`, // 目录本身带尾斜杠
    '~/.pi-bot-data/secrets', // 目录本身
    '~/.pi-bot-data/secrets/../secrets/slack.token', // `..` 折叠之后仍落在里面
    '~/.pi-bot-data/./secrets/slack.token', // `.` 折叠
    path.join(DATA, 'auth.password'), // 凭据库旁边那个文件
    '~/.pi-bot-data/SECRETS/slack.token', // 大小写变体（mac 大小写不敏感 + realpath）
    // 负对照：不该命中的三条，任何一侧命中都是假阳性
    '~/.pi-bot-data/mcp.json',
    '~/.pi-bot-data',
    path.join(CWD, 'notes.txt'),
  ];
  for (const form of forms) {
    const byFileTool = isProtectedSecretsTarget(CWD, form);
    // shell 侧：命令里只放这一个 token，扫描器不做归属判定，归属仍交回同一个函数
    const candidates = extractShellPathCandidates(`cat ${form}`, { env: { HOME, PI_BOT_DATA: DATA } });
    assert.ok(candidates.includes(form), `扫描器应原样交出候选：${form} → ${JSON.stringify(candidates)}`);
    const byShell = findProtectedSecretsInCommand(CWD, `cat ${form}`) !== undefined;
    assert.equal(byShell, byFileTool, `文件工具与 shell 答案不一致（${form}）：file=${byFileTool} shell=${byShell}`);
    // 第三侧：deny 的形状（能力 + 措辞）也必须同步
    const refusal = protectedSecretsRefusal('read', { path: form }, CWD);
    assert.equal(refusal !== undefined, byFileTool, `protectedSecretsRefusal 与 isProtectedSecretsTarget 漂移：${form}`);
  }
});

test('接缝1：命中后的能力分类稳定（文件读 / 文件写 / 发文件 / 委派 / shell 各一档，未知工具不误判）', () => {
  const hit = path.join(PATHS.secrets, 'slack.token');
  const table: Array<[string, Record<string, unknown>, string | undefined]> = [
    ['read', { path: hit }, 'fs.read.outside'],
    ['list_dir', { path: hit }, 'fs.read.outside'],
    ['grep', { pattern: 'x', path: hit }, 'fs.read.outside'],
    ['glob', { pattern: '*.token', path: hit }, 'fs.read.outside'],
    ['write', { path: hit, content: 'x' }, 'fs.write.outside'],
    ['edit', { path: hit, edits: [] }, 'fs.write.outside'],
    ['send_file', { path: hit }, 'bot.message'],
    ['acp_run', { cwd: hit }, 'acp.delegate'],
    // 空 cwd 等同没给：不参与这条硬规则（`allowed` 由普通策略判）
    ['acp_run', { cwd: '   ' }, undefined],
    ['acp_run', {}, undefined],
    // shell 一律 shell.dangerous，不是 fs.read.outside —— 能力档位决定它压过 preset open
    ['bash', { command: `cat ${hit}` }, 'shell.dangerous'],
    ['secret_bash', { command: `cat ${hit}` }, 'shell.dangerous'],
    ['powershell', { command: `Get-Content ${hit}` }, 'shell.dangerous'],
    // 不认识 `path` 的工具不该被这条规则碰到
    ['web_fetch', { url: hit }, undefined],
    ['memory', { action: 'view', path: hit }, undefined],
  ];
  for (const [tool, args, capability] of table) {
    const refusal = protectedSecretsRefusal(tool, args, CWD);
    assert.equal(refusal?.capability, capability, `${tool} ${JSON.stringify(args)}`);
    assert.equal(refusal !== undefined, capability !== undefined, `${tool} 是否命中与能力档位不一致`);
    if (refusal) assert.match(refusal.refused, /凭据/, `${tool} 的拒绝措辞要能直接被模型读懂`);
  }
});

test('已知缺口（不是设计，改的时候请翻断言）：`cd <data> && cat secrets/x` 与遍历型挡不住', () => {
  // `~user/` 两种写法（`~someone` / `~root`）在本批把引号包变量、花括号、glob、反斜杠四类绕法收严时
  // 一并修好了，已从缺口移到下面的正对照。缺口只剩「`cd` 之后的隐含 cwd 不建模」与「遍历型命令的
  // 候选里没有 secrets」——两者都写在 `shell-secrets-scan.ts` 模块头的「挡不住」清单里。
  for (const command of [
    `cd ${DATA} && cat secrets/slack.token`, // `cd` 之后的隐含 cwd 不建模（模块头已列为已知挡不住）
    'find ~ -name "*.token"', // 遍历型：候选里没有 secrets
  ]) {
    assert.equal(findProtectedSecretsInCommand(CWD, command), undefined, `这一条已能命中，请把断言翻成命中：${command}`);
  }
  // 正对照：同一件事用 `~/` 写就必须命中，否则上面两条「没命中」可能只是因为整条规则没生效。
  assert.ok(findProtectedSecretsInCommand(CWD, 'cat ~/.pi-bot-data/secrets/slack.token'));
  // 同一条规则的 `~user/` 变体：换个箭头写不再能绕过（本批收严后命中）。
  assert.ok(findProtectedSecretsInCommand(CWD, 'cat ~someone/.pi-bot-data/secrets/slack.token'));
  assert.ok(findProtectedSecretsInCommand(CWD, 'cat ~root/.pi-bot-data/secrets/slack.token'));
});

// ================================================================ 接缝 2：process-pool → protocol-log → output-sanitize
//
// 协议帧日志的前提是「切行正确」：切错了会把两帧粘成一行（JSON.parse 全挂）或把一帧拆成两行（decode_failed
// 刷屏）。切行器不该对 chunk 边界有任何假设，所以用「同一份字节流、不同切片」做等价性断言。

const FRAME_STREAM = Buffer.from(
  [
    '{"jsonrpc":"2.0","id":1,"method":"session/new","params":{"cwd":"/tmp/项目",  "mcpServers":[]}}',
    '{"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"agent_message_chunk","content":{"text":"中文 + emoji 🚀 混排"}}}}',
    '{"jsonrpc":"2.0","id":null,"result":{"ok":true}}',
    '', // 空行：切行器应丢弃（不会让 JSON.parse 空串）
    '{"broken":',
  ].join('\r\n') + '\r\n',
  'utf8',
);

function collectLines(chunks: readonly Buffer[], maxLineChars?: number): Array<[string, boolean]> {
  const out: Array<[string, boolean]> = [];
  const splitter = createLineSplitter((line, truncated) => out.push([line, truncated]), maxLineChars);
  for (const chunk of chunks) splitter(chunk);
  splitter.flush();
  return out;
}

test('接缝2：切行结果只取决于字节内容，与 chunk 怎么切无关（1 字节 / 随机切 / 整块必须逐字相同）', () => {
  const whole = collectLines([FRAME_STREAM]);
  // 4 条非空帧 + 1 条空行：空行按设计被丢掉（否则 JSON.parse('') 会刷 decode_failed）
  assert.equal(whole.length, 4, `应切出恰好 4 条非空行，实际 ${whole.length}`);
  assert.ok(whole.every(([line]) => line.trim() !== ''), '空行不该被交出去');
  assert.ok(
    whole.every(([line]) => !line.includes('\uFFFD')),
    '多字节字符被切断时不该产出替换字符（TextDecoder stream 模式）',
  );

  const byteByByte = collectLines(Array.from(FRAME_STREAM, (_v, i) => FRAME_STREAM.subarray(i, i + 1)));
  assert.deepEqual(byteByByte, whole, '逐字节喂入的分行结果必须与整块一致');

  // 所有可能的切点各跑一次（流不长，穷举比随机更硬），再加一个不均匀的分片
  for (let cut = 1; cut < FRAME_STREAM.length; cut += 1) {
    const two = collectLines([FRAME_STREAM.subarray(0, cut), FRAME_STREAM.subarray(cut)]);
    assert.deepEqual(two, whole, `在字节 ${cut} 处切开后分行结果变了`);
  }
  const uneven: Buffer[] = [];
  for (let i = 0; i < FRAME_STREAM.length; i += 7) uneven.push(FRAME_STREAM.subarray(i, i + 7));
  assert.deepEqual(collectLines(uneven), whole);
});

test('接缝2：超长帧只留上限内的前缀 + 截断标志（不是把整帧攒进内存再打日志）', () => {
  const limit = 32;
  const huge = Buffer.from(`{"blob":"${'A'.repeat(200_000)}"}\n{"after":1}\n`, 'utf8');
  const lines = collectLines([huge], limit);
  assert.equal(lines.length, 2, `超长行只该算一行，实际 ${lines.length}`);
  const [first, firstTruncated] = lines[0]!;
  assert.equal(firstTruncated, true, '超长行必须带截断标志');
  assert.ok(first.length <= limit, `截断后长度不该超过上限：${first.length} > ${limit}`);
  // 关键：被截断的这一帧之后再来的帧照常切出来（truncated 是粘性标志，只能作用于当前行）
  assert.deepEqual(lines[1], ['{"after":1}', false]);
});

test('接缝2：stderr 保尾 = 先截尾再脱敏，且跨 chunk 截断多字节字符不产出替换字符', () => {
  const capture = createStderrCapture(64);
  const payload = Buffer.from('前缀 🚀 '.repeat(40) + 'Authorization: Bearer SI_PLACEHOLDER_TOKEN_1234567890', 'utf8');
  // 逐字节喂：StringDecoder 要自己接上被切断的 UTF-8
  for (let i = 0; i < payload.length; i += 1) capture.push(payload.subarray(i, i + 1));
  const tail = capture.read();
  assert.ok(tail.length <= 64, `保尾不该超过上限：${tail.length}`);
  assert.ok(!tail.includes('\uFFFD'), '被切断的多字节字符必须接上');
  assert.ok(!/Bearer\s+SI_PLACEHOLDER/.test(tail), 'stderr 里的 Bearer 原文不许出现在 read() 结果里');
  assert.ok(tail.includes('[已脱敏]'), `应留下脱敏痕迹：${tail}`);
  assert.equal(capture.read(), tail, 'read() 必须幂等（调用两次结果相同）');
  // 空 stderr → 空串，而不是空白
  assert.equal(createStderrCapture(16).read(), '');
});

test('接缝2：redactSecretsInText 幂等（重复过不会越涂越花）且不漏常见形态', () => {
  const samples = [
    'Authorization: Bearer SI_PLACEHOLDER_AAAAAAAAAAAA',
    'x-api-key: PLACEHOLDER_HEADER_VALUE', // 不带引号的头：会被 AUTH_HEADER_RE 认领
    'https://example.com/oauth/authorize?client_id=x&token=SI_PLACEHOLDER_CCCCCCCC',
    'sk-SI_PLACEHOLDER_DDDDDDDDDDDD',
    `token ghp_${'A'.repeat(24)}`, // 各家前缀：(ghp_ 后面必须是纯字母数字)
    '上线失败，请看 https://example.com/login 重新登录（不是密钥）',
    '',
  ];
  for (const sample of samples) {
    const once = redactSecretsInText(sample);
    assert.equal(redactSecretsInText(once), once, `第二次脱敏改变了文本：${sample}`);
  }
  // 各形态逐个点名：谁被规则认领写死在断言里，删一条规则要红。
  // 这里刻意用**本地拼出来的**串：占位符会被真实值替换，断言写死具体值等于在测密钥本身。
  const authToken = `SIADVAUTH${'Q'.repeat(12)}`;
  assert.equal(redactSecretsInText(`Authorization: ${authToken}`), 'Authorization: [已脱敏]');
  assert.equal(
    redactSecretsInText(`Authorization: Bearer ${authToken}`),
    'Authorization: Bearer [已脱敏]',
    '认证方案（Bearer）保留，值脱掉',
  );
  const headerRedacted = redactSecretsInText(`x-api-key: ${authToken}`);
  assert.ok(!headerRedacted.includes(authToken), 'x-api-key 的值必须脱掉');
  assert.match(headerRedacted, /\[已脱敏\]/);
  assert.equal(
    redactSecretsInText(`https://example.com/oauth/authorize?client_id=x&token=${authToken}`),
    'https://example.com[已脱敏授权链接]',
  );
  assert.equal(redactSecretsInText(`sk-${'a'.repeat(20)}`), '[已脱敏]');
  assert.equal(redactSecretsInText(`token ghp_${'A'.repeat(24)}`), 'token [已脱敏]');
  // 人话不该被涂掉：链接之外的正文与「不是密钥」这类描述原样保留
  assert.match(redactSecretsInText(samples[5]!), /重新登录/);
});

test('脱敏覆盖「键名前面有引号」的两种形态（JSON 帧 / curl -H 引号头）', () => {
  // 这两条以前是缺口：`KV_SECRET_RE` / `AUTH_HEADER_RE` 的前缀字符类不含引号，于是
  //   - 协议帧 raw 档就是 JSON：`{"params":{"password":"…"}}`；
  //   - shell 里给 curl 传头必然带引号：`curl -H "x-api-key: …"`。
  // 两种最常见的形态一起漏。现在前缀集合含 `"` / `'`，这里钉住「别再退回去」。
  const jsonToken = `SIADVJSON${'J'.repeat(10)}`;
  const json = `{"params":{"password":"${jsonToken}","api_key":"${jsonToken}"}}`;
  assert.ok(!redactSecretsInText(json).includes(jsonToken), 'JSON 引号键里的密钥必须脱敏');
  assert.ok(redactSecretsInText(json).includes('[已脱敏]'), '要留下脱敏痕迹');
  const quotedToken = `SIADVHDR${'X'.repeat(10)}`;
  const quotedHeader = `curl -H "x-api-key: ${quotedToken}" https://api.example.com`;
  assert.ok(!redactSecretsInText(quotedHeader).includes(quotedToken), 'curl -H "x-api-key: …" 必须脱敏');
  assert.match(redactSecretsInText('password=SI_PLACEHOLDER_JSONPW12345'), /\[已脱敏\]/);
  assert.match(redactSecretsInText('x-api-key: SI_PLACEHOLDER_JSONPW12345'), /\[已脱敏\]/);
});

// ================================================================ 接缝 3：usage-normalize → usage-cli → usage-post
//
// 落账口（`usage-post`）对上游只做一件事：**只加严不放松**。所以这里钉三件事：三态比较是良序的、
// 归一化幂等、恶意数值不会以「看起来自洽」的形态穿过去。

test('接缝3：worseAcpUsageStatus 与严重度一致（交换律 + 结合律 + complete 是单位元的反面）', () => {
  const all = ['unavailable', 'partial', 'complete'] as const;
  for (const a of all) {
    assert.equal(worseAcpUsageStatus(a, a), a, `幂等：${a}`);
    for (const b of all) {
      assert.equal(worseAcpUsageStatus(a, b), worseAcpUsageStatus(b, a), `交换律：${a} ${b}`);
      for (const c of all) {
        assert.equal(
          worseAcpUsageStatus(worseAcpUsageStatus(a, b), c),
          worseAcpUsageStatus(a, worseAcpUsageStatus(b, c)),
          `结合律：${a} ${b} ${c}`,
        );
      }
    }
  }
  // 「更差」的方向：unavailable 最弱，complete 最强 —— 落账口取更保守的那个
  assert.equal(worseAcpUsageStatus('complete', 'partial'), 'partial');
  assert.equal(worseAcpUsageStatus('partial', 'unavailable'), 'unavailable');
});

test('接缝3：enforceAcpUsageInvariants 幂等，且输出永远有限 / 非负 / total 不小于分项之和', () => {
  const hostile = [
    { inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0, totalTokens: 0 },
    { inputTokens: Number.NaN, outputTokens: Number.POSITIVE_INFINITY, cachedReadTokens: -1, cachedWriteTokens: 0.4, totalTokens: -7 },
    { inputTokens: 5, outputTokens: 1, cachedReadTokens: 2, cachedWriteTokens: 3, totalTokens: 1 }, // total 小于分项
    { inputTokens: -0, outputTokens: 1e3, cachedReadTokens: 0, cachedWriteTokens: 0, totalTokens: 1e3, thoughtTokens: -2 },
    { inputTokens: 1, outputTokens: 1, cachedReadTokens: 0, cachedWriteTokens: 0, totalTokens: 2, thoughtTokens: 9 },
  ];
  for (const usage of hostile) {
    const once = enforceAcpUsageInvariants(usage as never);
    const twice = enforceAcpUsageInvariants(once.usage);
    assert.deepEqual(twice.usage, once.usage, `归一化必须幂等：${JSON.stringify(usage)}`);
    assert.deepEqual(twice.issues, [], `第二遍不该再有修复记录：${JSON.stringify(twice.issues)}`);
    for (const key of ['inputTokens', 'outputTokens', 'cachedReadTokens', 'cachedWriteTokens', 'totalTokens'] as const) {
      const value = once.usage[key];
      assert.ok(Number.isFinite(value) && value >= 0 && Number.isInteger(value), `${key} 不是非负整数：${value}`);
    }
    if (once.usage.thoughtTokens !== undefined) {
      assert.ok(Number.isInteger(once.usage.thoughtTokens) && once.usage.thoughtTokens > 0);
    }
    assert.ok(
      once.usage.totalTokens >=
        once.usage.inputTokens + once.usage.outputTokens + once.usage.cachedReadTokens + once.usage.cachedWriteTokens,
      'total 必须不小于分项之和',
    );
  }
});

test('接缝3：normalizeAcpTokenUsage 对畸形输入不抛、不产出 NaN/负数，且空输入是 unavailable 而不是全 0 记录', () => {
  const malformed: unknown[] = [
    undefined,
    null,
    0,
    'usage',
    [],
    {},
    { usage: { prompt_tokens: 1 } }, // 嵌套一层（上游塞错层级）
    { prompt_tokens: '100', completion_tokens: '5' }, // 字符串数字：不认，按没报处理
    { prompt_tokens: -5, completion_tokens: -1, total_tokens: -3 },
    { prompt_tokens: Number.NaN, total_tokens: Number.POSITIVE_INFINITY },
    { prompt_tokens: 100, prompt_cache_hit_tokens: 500, prompt_cache_write_tokens: 500 }, // 缓存比 prompt 还大
    { total_tokens: 7 },
    { prompt_tokens_details: { cached_tokens: 3 }, prompt_tokens: 10, completion_tokens: 2 },
    Object.create(null) as Record<string, unknown>,
  ];
  for (const raw of malformed) {
    const result = normalizeAcpTokenUsage(raw);
    assert.ok(['complete', 'partial', 'unavailable'].includes(result.status), `三态之外的取值：${result.status}`);
    if (result.status === 'unavailable') {
      assert.equal(result.usage, undefined, 'unavailable 不该返回一条全 0 的假记录');
      assert.deepEqual(result.issues, [], 'unavailable 不该有修复记录');
      continue;
    }
    const usage = result.usage!;
    for (const [key, value] of Object.entries(usage)) {
      assert.ok(Number.isFinite(value) && (value as number) >= 0, `${key} 不是非负有限值：${String(value)}`);
    }
    // 「按保守下界补齐」与「真的修过」必须留痕，否则落账口无法分辨
    if (usage.totalTokens > 0) assert.ok(Number.isInteger(usage.totalTokens));
  }
  // 具体形态的期望（不是只跑一遍不抛）：缓存比 prompt 大 → clamp 留痕 + partial
  const clamped = normalizeAcpTokenUsage({ prompt_tokens: 100, prompt_cache_hit_tokens: 500, prompt_cache_write_tokens: 500 });
  assert.equal(clamped.status, 'partial');
  assert.ok(clamped.issues.some((issue) => issue.startsWith('clamp:cache_exceeds_prompt')), String(clamped.issues));
  assert.equal(clamped.usage!.cachedReadTokens + clamped.usage!.cachedWriteTokens, 100, '缓存段之和不该超过 prompt 总量');
});

test('接缝3：有 clamp: 记录时 classify 永不给 complete（落账口只加严不放松）', () => {
  const normalized = normalizeAcpTokenUsage({ prompt_tokens: 100, prompt_cache_hit_tokens: 500, completion_tokens: 4 });
  assert.notEqual(classifyAcpUsage(normalized.usage, normalized.issues), 'complete');
  // 同样一份 usage 丢掉 issues 会被判成 complete —— 这就是「三态必须带 issues 一起传」的原因，
  // 少传一次 issues 就等于把 clamp 悄悄洗白。
  assert.equal(classifyAcpUsage(normalized.usage), 'complete');
  assert.equal(worseAcpUsageStatus(normalized.status, classifyAcpUsage(normalized.usage)), 'partial', '取更保守的那个');
});

test('接缝3：极端值与「不可能」的字段都被夹住并留痕，两个入口在「别信这条账」上结论一致', () => {
  // 1e21 超过 2^53，一旦落账 SQLite 只能存 REAL，逐日汇总之和就不再是整数 —— 必须先夹住。
  const huge = normalizeAcpTokenUsage({ prompt_tokens: 1e21, completion_tokens: 5, total_tokens: 1e21 });
  assert.notEqual(huge.status, 'complete', '超大号不能被当成完整可信的用量');
  assert.ok(huge.issues.some((issue) => issue.startsWith('clamp:')), String(huge.issues));
  for (const value of Object.values(huge.usage!)) {
    assert.ok(Number.isSafeInteger(value), `落账值必须是安全整数：${String(value)}`);
  }

  // 同一个「全是负数」的输入：提取入口与落账口都要留下「源在乱报」的痕迹，且都不许给 complete。
  const extracted = normalizeAcpTokenUsage({ prompt_tokens: -5, completion_tokens: -1 });
  assert.notEqual(extracted.status, 'complete');
  // rv-usage 已修（2026-12-24）：`hasReportedTokenField` 现在只看「字段出现过没有」，早退不再发生在留痕之前，
  // 所以「所有字段都是垃圾」这一格也是 `partial` + 两行 clamp 账（两个入口终于一个结论）。
  assert.equal(extracted.status, 'partial', '报过非法值 ≠ 没报');
  assert.ok(
    extracted.issues.some((issue) => issue.startsWith('clamp:prompt_tokens')) &&
      extracted.issues.some((issue) => issue.startsWith('clamp:completion_tokens')),
    `垃圾值必须逐字段留痕：${extracted.issues.join('; ')}`,
  );
  const partialGarbage = normalizeAcpTokenUsage({ prompt_tokens: 100, completion_tokens: -1 });
  assert.ok(partialGarbage.issues.some((issue) => issue.startsWith('clamp:completion_tokens')), String(partialGarbage.issues));
  const enforced = enforceAcpUsageInvariants({
    inputTokens: -5,
    outputTokens: -1,
    cachedReadTokens: 0,
    cachedWriteTokens: 0,
    totalTokens: 0,
  });
  assert.ok(enforced.issues.some((issue) => issue.startsWith('clamp:')), '落账口要留痕');
  assert.equal(classifyAcpUsage(enforced.usage, enforced.issues), 'partial');
});

// =============================================== 协议层：session/update 未消费变体（风暴 / 循环引用 / 超长）
//
// 外部 agent 是**不可信**的一方：它可以每轮发几万条同变体更新，也可以塞循环引用的 JSON-like 对象。
// 这里钉住「同一变体只记一次、只投递一次」，以及摘要永远可读、永远有上限。

test('未消费变体：同一变体刷 1000 次只投递一次 notice（tally 只计数），不同变体各一次', () => {
  const tally: Map<string, { kind: 'known' | 'unknown'; count: number }> = new Map();
  const notices: Array<{ variant: string; kind: string; summary: string }> = [];
  const emit = (n: { type: 'notice'; variant: string; kind: 'known' | 'unknown'; summary: string }) => {
    notices.push(n);
  };
  const update = { sessionUpdate: 'plan_update', entries: [] };
  assert.equal(noteUnconsumedSessionUpdate(tally, 'agent-x', update, emit), true, '第一次要投递');
  for (let i = 0; i < 999; i += 1) {
    assert.equal(noteUnconsumedSessionUpdate(tally, 'agent-x', update, emit), false, '之后只该计数');
  }
  assert.equal(notices.length, 1, `同一变体只该投递一次，实际 ${notices.length}`);
  assert.deepEqual(tally.get('plan_update'), { kind: 'known', count: 1000 });

  // 不同变体各一次（含一个不在 v1 联合里的名字 → kind=unknown + warn 级别）
  noteUnconsumedSessionUpdate(tally, 'agent-x', { sessionUpdate: 'brand_new_thing' }, emit);
  noteUnconsumedSessionUpdate(tally, 'agent-x', { sessionUpdate: 'brand_new_thing' }, emit);
  assert.equal(notices.length, 2);
  assert.equal(notices[1]!.kind, 'unknown');
  assert.equal(tally.get('brand_new_thing')!.count, 2);

  // 缺 sessionUpdate 字段也要留痕，而不是静默丢掉
  noteUnconsumedSessionUpdate(tally, 'agent-x', { foo: 1 }, emit);
  assert.equal(notices[2]!.variant, '(missing sessionUpdate)');
});

test('未消费变体摘要：循环引用不抛、超长被截断、图片 base64 不进日志', () => {
  const cyclic: Record<string, unknown> = { sessionUpdate: 'plan_update' };
  cyclic.self = cyclic;
  const cyclicSummary = summarizeUnconsumedUpdate(cyclic);
  assert.match(cyclicSummary, /循环引用/, cyclicSummary);
  assert.ok(cyclicSummary.length <= 400 + 32, `摘要不该超过上限：${cyclicSummary.length}`);

  // 256+ 的纯 base64 blob 必须被折叠（否则一张图就把日志写了）
  const blob = 'A'.repeat(4096);
  const sized = summarizeUnconsumedUpdate({ sessionUpdate: 'plan_update', content: blob });
  assert.ok(!sized.includes(blob), 'base64 blob 必须折叠');
  assert.match(sized, /已省略 base64/, sized);
  assert.ok(sized.length <= 400 + 32, `摘要不该超过上限：${sized.length}`);

  // 层级过深同样有兜底（不是靠 16 层递归炸栈）
  let deep: Record<string, unknown> = { sessionUpdate: 'plan_update', leaf: true };
  for (let i = 0; i < 64; i += 1) deep = { sessionUpdate: 'plan_update', child: deep };
  assert.doesNotThrow(() => summarizeUnconsumedUpdate(deep));
});

// ================================================================ 接缝 4：cancel 调度
//
// `createCancelDispatcher` 的契约是「abort 与 watchdog 双触发只发一次，且只在 prompt 入队之后发」。
// 两侧（abort 路径 / 超时路径）都以为对方去重，就会发出两次 cancel —— 老 agent 收到第二个会报错。

test('接缝4：cancel 双触发只发一次，且必须等 prompt 入队；入队失败时走 onLateDispatch', async () => {
  const waits: Array<() => void> = [];
  let notifyCount = 0;
  let lateCount = 0;
  const dispatcher = createCancelDispatcher({
    waitForPromptDispatch: () =>
      new Promise<boolean>((resolve) => {
        waits.push(() => resolve(true));
      }),
    onLateDispatch: () => {
      lateCount += 1;
    },
    notify: async () => {
      notifyCount += 1;
    },
  });

  // abort 与 watchdog 同时到：两次 trigger 只能产生一次在途
  dispatcher.trigger();
  dispatcher.trigger();
  assert.equal(notifyCount, 0, 'prompt 还没入队就不能发 cancel');
  // 放行在途的等待，两个 trigger 共享的那一个 Promise 各 resolve
  for (const release of waits) release();
  await dispatcher.settled();
  assert.equal(notifyCount, 1, `cancel 必须只发一次，实际 ${notifyCount}`);
  assert.equal(lateCount, 0, '正常入队不该走 onLateDispatch');

  // 从未触发 → settled 立即完成，不挂起
  const idle = createCancelDispatcher({
    waitForPromptDispatch: async () => true,
    onLateDispatch: () => {},
    notify: async () => {},
  });
  await idle.settled();

  // 入队失败（prompt 已经结束）→ onLateDispatch 一次，notify 照样发
  let lateAfterFail = 0;
  let notified = 0;
  const failing = createCancelDispatcher({
    waitForPromptDispatch: async () => false,
    onLateDispatch: () => {
      lateAfterFail += 1;
    },
    notify: async () => {
      notified += 1;
    },
  });
  failing.trigger();
  await failing.settled();
  assert.equal(lateAfterFail, 1);
  assert.equal(notified, 1, 'notify 抛不抛都要发，失败只记 onLateDispatch');

  // notify 自己抛错不许把 settled 变成 rejected（abort 路径从不 await 它，但 prompt 收尾会）
  const throwing = createCancelDispatcher({
    waitForPromptDispatch: async () => true,
    onLateDispatch: () => {},
    notify: async () => {
      throw new Error('cancel notify boom');
    },
  });
  throwing.trigger();
  await throwing.settled();
});

test('接缝4：waitForOrTimeout 对非正/非有限超时立刻 false，且超时后不悬挂', async () => {
  for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(await waitForOrTimeout(new Promise<void>(() => {}), bad), false, `超时值 ${String(bad)}`);
  }
  assert.equal(await waitForOrTimeout(Promise.resolve(), 1_000), true);
  assert.equal(await waitForOrTimeout(new Promise<void>(() => {}), 5), false);
});

void MAX_STDERR_TAIL_CHARS;
void sanitizeStderrTail;
