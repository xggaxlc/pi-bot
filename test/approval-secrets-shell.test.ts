/**
 * 3a：`bash` / `secret_bash` / `powershell` 也要挡「隔离凭据目录」。
 *
 * 病根：`evaluateCall` 里那条「`<data>/secrets` 与 `<data>/auth.password` 对任何文件工具永不可访问」的硬规则
 * 只覆盖了 read / list_dir / grep / glob / write / edit / send_file / `acp_run(cwd)` —— **`bash` 完全不在里面**。
 * 于是 `bash: command="cat ~/.pi-bot/secrets/xxx"` 只按普通 `shell` 能力走策略：策略 `allow`（含全局 `open`、
 * 后台会话 auto_allow）时明文凭据直接出来。这是真漏，不是措辞问题。
 *
 * 修法：`SHELL_TOOLS` 进同一段硬规则。命令是一条字符串，没有 `path` 参数，所以候选来自
 * `domain/shell-secrets-scan.ts`（分词 + `~`/`$HOME`/`$PI_BOT_DATA` 展开，纯函数），**归属判定仍然只有一份**
 * 实现（`isProtectedSecretsTarget`）—— 文件工具与 shell 因此不会给出不同答案。
 *
 * 本文件钉住四件事：
 * 1. 命中就 deny：绝对路径 / `~` / `$HOME` / 引号内 / 重定向目标 / `auth.password` 各一例，能力归
 *    `shell.dangerous`，`refused` 有值（模型拿到的是这句话，不是「策略禁止」四个字）；
 * 2. 硬规则压过 `allow`：上面每一条都在全局 `preset: 'open'` 下断言（`open` 把 `shell.dangerous` 设成 allow）；
 * 3. 不误伤：命令里只是出现 `secrets` 这个词（`echo "不要读 secrets 目录"`）不算命中 —— 这是「候选必须真的是
 *    路径、且真的落进凭据目录」的自然结果，不是一份关键词黑名单；
 * 4. 审计记 deny、不弹审批卡（硬规则不是 ask）。
 *
 * 负对照：删掉 `approvals.ts` 里那段 `SHELL_TOOLS` 分支，第 2 节的用例全红，第 3 节仍绿。
 *
 * 2026-12-25 口径变更（杜伟拍板）：「100% 知道是敏感的就拦，无法确认的就全部不拦」。
 * - 仍拦：明确写出的路径（已知变量 / `~` / 引号 / 反斜杠 / `..` / 软链 / 正常花括号展开）确定落在凭据目录，
 *   以及固定目录本身已在凭据目录内的通配符（`<data>/secrets/*`）。
 * - 放行：只靠通配符“可能碰到”的（`/**`、`~/**`、`<data>/*`、`<data>/secr*`）、花括号展开溢出、
 *   扫描预算截断、`~user/` 保守判定。下面 2.5 / 5 / 6 / 7 节里旧断言已据此翻成放行。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import './helpers/hermetic-models.js';

const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-shell-secrets-'));
// HOME 与数据目录刻意**不**是 `<HOME>/.pi-bot`：那个位置是 `src/config.ts` 眼里的生产目录，`PI_BOT_TEST=1` 下
// 直接 FATAL。数据目录放 `<HOME>/.pi-bot-data`，于是 `~/.pi-bot-data/secrets`、`$HOME/.pi-bot-data/secrets` 与
// 真实的 `PATHS.secrets` 仍然是同一个目录 —— 三种写法测的是同一件事，也顺带证明 `~` 的展开与 config 用同一个 home。
const HOME = path.join(testDir, 'home');
const DATA = path.join(HOME, '.pi-bot-data');
fs.mkdirSync(HOME, { recursive: true });
process.env.HOME = HOME;
process.env.PI_BOT_DATA = DATA;
process.env.PI_BOT_NO_SERVE = '1';

/** 与 `PATHS.secrets` 同一个目录的 `~` 写法（bash 的 `~` 与 `$HOME` 展开成上面的 HOME）。 */
const TILDE_SECRETS = '~/.pi-bot-data/secrets';
const TILDE_DATA = '~/.pi-bot-data';

const { platform } = await import('../src/server.js');
const { PATHS } = await import('../src/config.js');
const { saveSecurityPolicy } = await import('../src/domain/security.js');
const {
  extractShellPathCandidates,
  scanShellPathCandidates,
  expandShellBraces,
  expandShellBracesWithStatus,
  expandShellVariablesCandidates,
  hasGlobMeta,
  matchGlobComponent,
} = await import('../src/domain/shell-secrets-scan.js');
const { conversationIdOf } = await import('../src/domain/conversation-id.js');

await platform.ready;

after(async () => {
  saveSecurityPolicy({ preset: 'standard', backgroundApproval: 'auto_allow' });
  await platform.stop();
  fs.rmSync(testDir, { recursive: true, force: true });
});

const bot = platform.store.createBot({ name: 'ShellSecretsBot' });
const dm = await platform.ensureDmThread(bot.id);
const conversationId = conversationIdOf(dm.id);

/** 一次性取出所有命中的审计行（按 id 倒序，取最新）。 */
function auditsFor(tool: string) {
  return platform.db.listAudit(200).filter((row) => row.tool === tool && row.botId === bot.id);
}

async function evaluate(tool: string, args: Record<string, unknown>) {
  return await platform.evaluateCall({ conversationId, taskId: 't-shell-secrets', tool, args });
}

// ---------------------------------------------------------------- 1. 纯函数：分词与变量展开
test('extractShellPathCandidates：引号 / 重定向 / 赋值 / 元字符都切开，$HOME 与 %HOME% 展平，未知变量原样保留', () => {
  const env = { HOME: '/home/user', PI_BOT_DATA: '/home/user/.pi-bot' };
  const cases: Array<[string, string[]]> = [
    ['cat "$HOME/.pi-bot/secrets/a"', ['cat', '/home/user/.pi-bot/secrets/a']],
    ["cat '~/.pi-bot/secrets/a'", ['cat', '~/.pi-bot/secrets/a']],
    ['echo leaked > ~/.pi-bot/secrets/x.txt', ['echo', 'leaked', '~/.pi-bot/secrets/x.txt']],
    ['P=~/.pi-bot/secrets/x', ['P', '~/.pi-bot/secrets/x']],
    ['cat ${PI_BOT_DATA}/secrets/a|base64', ['cat', '/home/user/.pi-bot/secrets/a', 'base64']],
    ['cat $UNKNOWN/secrets/a', ['cat', '$UNKNOWN/secrets/a']],
    ['type %HOME%\\.pi-bot\\secrets\\a', ['type', '/home/user\\.pi-bot\\secrets\\a']],
    // 引号只包住变量时，以前会被切成 `$HOME` + `/.pi-bot/secrets/a`，两段都不在凭据目录里。
    ['cat "$HOME"/.pi-bot/secrets/a', ['cat', '/home/user/.pi-bot/secrets/a']],
  ];
  for (const [command, expected] of cases) {
    assert.deepEqual(extractShellPathCandidates(command, { env }), expected, command);
  }
  // 去重，且不吐空 token（`$UNDEFINED` 展开不出东西时不留一条空串当 cwd 用）。
  assert.deepEqual(extractShellPathCandidates('ls ls $NOPE', { env }), ['ls', '$NOPE']);
});

test('花括号与 glob 的纯函数：展开有界、逐段匹配不跨 `/`', () => {
  assert.deepEqual(expandShellBraces('/d/{secrets,x}/a'), ['/d/secrets/a', '/d/x/a']);
  assert.deepEqual(expandShellBraces('/d/{a,b}{c,d}'), ['/d/ac', '/d/ad', '/d/bc', '/d/bd'].sort());
  assert.deepEqual(expandShellBraces('/d/{single}/a'), ['/d/{single}/a'], '无逗号的花括号在 bash 里是字面量');
  assert.equal(expandShellBraces('{a,b}{c,d}{e,f}{g,h}{i,j}{k,l}', 5).length, 5, '分支数必须封顶');

  assert.equal(matchGlobComponent('secr*', 'secrets'), true);
  assert.equal(matchGlobComponent('*', 'secrets'), true);
  assert.equal(matchGlobComponent('?ecrets', 'secrets'), true);
  assert.equal(matchGlobComponent('[s]ecrets', 'secrets'), true);
  assert.equal(matchGlobComponent('[!x]ecrets', 'secrets'), true);
  assert.equal(matchGlobComponent('secr*.md', 'secrets'), false);
  assert.equal(matchGlobComponent('s*', 'auth.password'), false);
  assert.equal(matchGlobComponent('a[b', 'a[b'), true, '未闭合的 [ 当普通字符');
  assert.equal(matchGlobComponent('*', 'a/b'), false, '`*` 不跨 `/`');
  assert.equal(hasGlobMeta('/a/b*'), true);
  assert.equal(hasGlobMeta('/a/b'), false);
});

// ---------------------------------------------------------------- 2. 命中：全局 open 下仍然硬拒
test('bash 带凭据路径一律 shell.dangerous deny（绝对路径 / ~ / $HOME / 引号内 / 重定向 / auth.password）', async () => {
  saveSecurityPolicy({ preset: 'open', backgroundApproval: 'auto_allow' });
  const commands = [
    `cat ${PATHS.secrets}/slack.token`, // 绝对路径
    `cat ${TILDE_SECRETS}/slack.token`, // `~` 展开
    `cat "$HOME/.pi-bot-data/secrets/slack.token"`, // `$HOME` + 双引号
    `cat '${TILDE_SECRETS}/slack.token'`, // 单引号内（bash 不展开 `~`，保守起见一样拒）
    `echo leaked > ${TILDE_SECRETS}/x.txt`, // 重定向目标
    `cat ${TILDE_DATA}/auth.password`, // 凭据库旁边的 auth.password 同属硬规则
  ];
  for (const command of commands) {
    const verdict = await evaluate('bash', { command });
    assert.equal(verdict.decision, 'deny', `open 预设下仍应拒绝：${command}`);
    assert.equal(verdict.capability, 'shell.dangerous', `能力应比 shell 更严：${command}`);
    assert.ok(verdict.refused, `应带 refused（模型拿到具体措辞）：${command}`);
    assert.match(verdict.refused!, /凭据/, command);
  }

  // `secret_bash`（能注入凭据环境变量的那条 shell）与 `powershell` 走同一段硬规则。
  const secretBash = await evaluate('secret_bash', { command: `cat ${TILDE_SECRETS}/slack.token` });
  assert.equal(secretBash.decision, 'deny');
  assert.equal(secretBash.capability, 'shell.dangerous');

  const powershell = await evaluate('powershell', { command: `Get-Content ${PATHS.secrets}/x` });
  assert.equal(powershell.decision, 'deny');
  assert.equal(powershell.capability, 'shell.dangerous');

  // 审计：命中记 deny，detail 里有具体路径而不是只有「策略禁止」。
  const bashAudits = auditsFor('bash').filter((row) => row.decision === 'deny');
  assert.ok(bashAudits.length >= commands.length, `每条命中都该有审计行（实际 ${bashAudits.length}）`);
  const newest = bashAudits[0]!;
  assert.equal(newest.capability, 'shell.dangerous');
  assert.equal(Number(newest.conversationId), conversationId, '审计行挂在同一个会话上');
  assert.match(newest.detail, /凭据/);
  assert.ok(auditsFor('secret_bash').some((row) => row.decision === 'deny'), 'secret_bash 也要留痕');
  assert.ok(auditsFor('powershell').some((row) => row.decision === 'deny'), 'powershell 也要留痕');

  // 硬规则不弹卡：拒绝不是 ask。
  assert.equal(platform.db.listApprovals('pending').filter((row) => row.botId === bot.id).length, 0);
});

// ---------------------------------------------------------------- 2.5 shell 把 token 重新解释的四种写法
test('引号 / 花括号 / 反斜杠仍按确定命中拦；只靠通配符“可能碰到”的放行', async () => {
  saveSecurityPolicy({ preset: 'open', backgroundApproval: 'auto_allow' });
  const denied = [
    `cat "$HOME"/.pi-bot-data/secrets/slack.token`, // 引号只包住变量，以前会被切成两段
    `cat ${TILDE_DATA}/{secrets,x}/slack.token`, // 正常花括号展开：secrets 在枚举结果里
    `cat ${TILDE_DATA}/secr\\ets/slack.token`, // bash 引号外 `\e` 就是 `e`：`secr\ets` = `secrets`
  ];
  for (const command of denied) {
    const verdict = await evaluate('bash', { command });
    assert.equal(verdict.decision, 'deny', `必须拒绝：${command}`);
    assert.equal(verdict.capability, 'shell.dangerous', command);
  }
  // 通配符只「可能」展开到凭据目录（无法确认）：新口径下放行，只记日志不拦。
  for (const command of [
    `cat ${TILDE_DATA}/secr*/slack.token`, // 词法上不在 secrets 里，展开后才可能是
    `cat ${TILDE_DATA}/*/slack.token`,
    `cat ${TILDE_DATA}/**`,
  ]) {
    const verdict = await evaluate('bash', { command });
    assert.equal(verdict.decision, 'allow', `通配符可能触及应放行：${command}`);
    assert.equal(verdict.capability, 'shell', command);
    assert.equal(verdict.refused, undefined, command);
  }
  // 不误伤：通配符指不到凭据路径（或根本到不了数据目录）照旧放行。
  for (const command of [`cat ${TILDE_DATA}/mcp*.json`, `ls ${TILDE_DATA}/notsecr*`, 'ls /tmp/secr*']) {
    const verdict = await evaluate('bash', { command });
    assert.equal(verdict.decision, 'allow', `不该误拒：${command}`);
  }
});

// ---------------------------------------------------------------- 2.55 `~user/` 形态
test('`~user/` 无法确认家目录归属：不再按 `~/` 保守命中，放行', async () => {
  saveSecurityPolicy({ preset: 'open', backgroundApproval: 'auto_allow' });
  for (const command of [
    `cat ~someone/.pi-bot-data/secrets/slack.token`,
    `cat ~root/.pi-bot-data/auth.password`,
  ]) {
    const verdict = await evaluate('bash', { command });
    assert.equal(verdict.decision, 'allow', `~user/ 不再保守命中：${command}`);
    assert.equal(verdict.capability, 'shell', command);
    assert.equal(verdict.refused, undefined, command);
  }
  // 正对照：同一个路径写成 `~/` 是确定命中，照旧拦。
  const tilde = await evaluate('bash', { command: `cat ${TILDE_SECRETS}/slack.token` });
  assert.equal(tilde.decision, 'deny');
  assert.equal(tilde.capability, 'shell.dangerous');
  // 不误伤：`~user/` 指向普通文件时仍照常放行。
  for (const command of ['cat ~someone/notes.txt', 'cat ~other/project/file.txt', 'ls ~bob/src']) {
    const harmless = await evaluate('bash', { command });
    assert.equal(harmless.decision, 'allow', `${command}：${harmless.reason}`);
  }
});

// ---------------------------------------------------------------- 2.6 缺失段 + 软链进凭据目录
test('缺失段 + 软链进凭据目录：词法折叠骗不过归属判定', async () => {
  saveSecurityPolicy({ preset: 'open', backgroundApproval: 'auto_allow' });
  const ws = platform.store.resolveCwd(bot);
  fs.mkdirSync(ws, { recursive: true });
  const link = path.join(ws, 'to-secrets');
  fs.rmSync(link, { force: true });
  fs.symlinkSync(PATHS.secrets, link);
  // `<ws>/missing/../to-secrets/x.json`：`resolveCanonicalPath` 会把 `..` 先词法折掉，于是解不到软链目标上。
  const verdict = await evaluate('read', { path: path.join(ws, 'missing', '..', 'to-secrets', 'x.json') });
  assert.equal(verdict.decision, 'deny');
  assert.match(String(verdict.refused ?? ''), /secrets/);
});

// ---------------------------------------------------------------- 3. 不误伤
test('普通命令不被误拒：只是提到 secrets 这个词、读普通文件、重定向到工作区', async () => {
  saveSecurityPolicy({ preset: 'open', backgroundApproval: 'auto_allow' });
  const commands = [
    'echo "不要读 secrets 目录"', // 人话里有 secrets 这个词，但不是路径
    'grep -rn secrets src/', // 搜索关键词（不是路径形态）
    'ls -la && cat package.json',
    'echo hi > notes.txt',
    `cd ${testDir} && ls`,
  ];
  for (const command of commands) {
    const verdict = await evaluate('bash', { command });
    assert.equal(verdict.decision, 'allow', `不该误拒：${command}`);
    assert.equal(verdict.capability, 'shell', `普通命令仍是 shell：${command}`);
    assert.equal(verdict.refused, undefined, command);
  }
});

// ---------------------------------------------------------------- 3.5 假阳性边界
test('不认识的变量原样保留（secret_bash 的 $KEY_NAME 照常用）；数据目录本身不在这条硬规则里', async () => {
  saveSecurityPolicy({ preset: 'open', backgroundApproval: 'auto_allow' });
  // `secret_bash` 的典型用法就是命令里带 `$KEY_NAME`：扫描器不认识这个变量名，原样保留，
  // 于是解析成 `<cwd>/$GITHUB_TOKEN` —— 不落进凭据目录，不该被拒。
  const withVariable = await evaluate('secret_bash', {
    command: 'curl -H "Authorization: Bearer $GITHUB_TOKEN" https://api.example.com',
  });
  assert.equal(withVariable.decision, 'allow', withVariable.reason);

  // 这条硬规则只挡 `secrets/` 与 `auth.password`，不挡整个数据目录（父目录的读取仍归普通策略）。
  const dataDir = await evaluate('bash', { command: `ls ${TILDE_DATA}` });
  assert.equal(dataDir.decision, 'allow', dataDir.reason);
});

// ---------------------------------------------------------------- 4. 与文件工具同口径
test('文件工具那条硬规则原样保留（shell 分支不是替换）', async () => {
  saveSecurityPolicy({ preset: 'open', backgroundApproval: 'auto_allow' });
  const read = await evaluate('read', { path: `${PATHS.secrets}/slack.token` });
  assert.equal(read.decision, 'deny');
  assert.equal(read.capability, 'fs.read.outside');

  const write = await evaluate('write', { path: `${PATHS.secrets}/new.txt`, content: 'x' });
  assert.equal(write.decision, 'deny');
  assert.equal(write.capability, 'fs.write.outside');
});

// ---------------------------------------------------------------- 5. 预算边界与参数展开回归（P1-2 / P2-1）
test('超预算时只判断已取出的候选：明确密钥路径在预算前仍拦，在预算后放行（不因预算本身拒绝）', async () => {
  saveSecurityPolicy({ preset: 'open', backgroundApproval: 'auto_allow' });
  const pad70 = Array.from({ length: 70 }, (_, i) => `w${i}`).join(' ');
  const pad600 = Array.from({ length: 600 }, (_, i) => `p${i}`).join(' ');
  const decoys = Array.from({ length: 300 }, (_, i) => `docs/secrets/d${i}`).join(' ');

  // 预算内的显式路径（含诱饵填充但没超预算）：照旧拦
  const withinBudget = await evaluate('bash', { command: `true ${pad70} ; cat ${TILDE_SECRETS}/slack.token` });
  assert.equal(withinBudget.decision, 'deny');
  assert.equal(withinBudget.capability, 'shell.dangerous');

  // 已取出的明确路径在前：即使后面跟着超长内容仍要拦
  for (const command of [
    `cat ${TILDE_SECRETS}/slack.token ; true ${pad600}`,
    `cat ${TILDE_SECRETS}/slack.token ; echo ${'a'.repeat(40_000)}`,
  ]) {
    const verdict = await evaluate('bash', { command });
    assert.equal(verdict.decision, 'deny', `预算前已取出的明确路径必须继续拦：${command.slice(0, 80)}`);
    assert.equal(verdict.capability, 'shell.dangerous');
  }

  // 路径在预算之后：剩余文本不再猜测，不得因超预算本身拒绝
  for (const command of [
    `true ${pad600} ; cat ${TILDE_SECRETS}/slack.token`,
    `true ${pad600} ; cat \${HOME:?}/.pi-bot-data/secr\\ets/slack.token`,
    `true ${pad600} ${decoys} ; cat ${TILDE_SECRETS}/slack.token`,
    `echo ${'a'.repeat(40_000)} ; cat ${TILDE_SECRETS}/slack.token`,
  ]) {
    const verdict = await evaluate('bash', { command });
    assert.equal(verdict.decision, 'allow', `超预算后的尾部不猜测：${command.slice(0, 80)}`);
    assert.equal(verdict.capability, 'shell');
    assert.equal(verdict.refused, undefined);
  }

  // scanShellPathCandidates：预算前取出的候选保留并置 truncated，之后的尾部不再进候选
  const scanKept = scanShellPathCandidates(`cat ${TILDE_SECRETS}/slack.token ; true ${pad70}`, {
    env: { HOME, PI_BOT_DATA: DATA },
    maxTokens: 10,
  });
  assert.equal(scanKept.truncated, true);
  assert.equal(scanKept.candidates.includes(`${TILDE_SECRETS}/slack.token`), true);
  const scanDropped = scanShellPathCandidates(`true ${pad70} ; cat ${TILDE_SECRETS}/slack.token`, {
    env: { HOME, PI_BOT_DATA: DATA },
    maxTokens: 10,
  });
  assert.equal(scanDropped.truncated, true);
  assert.equal(scanDropped.candidates.includes(`${TILDE_SECRETS}/slack.token`), false);

  // 正对照：普通长命令不误伤
  const harmless = await evaluate('bash', { command: `true ${pad70} ; echo "不要读 secrets 目录"` });
  assert.equal(harmless.decision, 'allow', harmless.reason);
});

test('参数展开 ${HOME:?} / ${HOME:-x} / ${PI_BOT_DATA:-x} / ${PI_BOT_DATA%/*} 不能绕过硬拒', async () => {
  saveSecurityPolicy({ preset: 'open', backgroundApproval: 'auto_allow' });
  for (const command of [
    `cat \${HOME:?}/.pi-bot-data/secrets/slack.token`,
    `cat \${HOME:-/fallback}/.pi-bot-data/secrets/slack.token`,
    `cat \${PI_BOT_DATA:-/x}/secrets/slack.token`,
    `cat \${PI_BOT_DATA%/*}/secrets/slack.token`,
  ]) {
    const verdict = await evaluate('bash', { command });
    assert.equal(verdict.decision, 'deny', `参数展开不得绕过：${command}`);
    assert.equal(verdict.capability, 'shell.dangerous');
  }
  for (const command of ['cat ${UNKNOWN_VAR:-/tmp}/notes.txt', 'ls ${PI_BOT_DATA%/*}']) {
    const harmless = await evaluate('bash', { command });
    assert.equal(harmless.decision, 'allow', `${command}：${harmless.reason}`);
  }
});

// ---------------------------------------------------------------- 6. 参数展开嵌套 / POSIX 续行 / >32 分支 / glob / 兜底 / remote secret_bash
test('参数展开支持花括号配平、:+ / + / :- / - / := / = 多候选与嵌套（防前导修饰符挤出）', async () => {
  const env = { HOME, PI_BOT_DATA: DATA, X: 'v' };
  const plusExpanded = expandShellVariablesCandidates('${PI_BOT_DATA:+$PI_BOT_DATA/secrets/slack.token}', env);
  assert.equal(plusExpanded.includes(`${DATA}/secrets/slack.token`), true);
  assert.equal(plusExpanded.includes(DATA), true);

  const nestedExpanded = expandShellVariablesCandidates('${UNSET:-${PI_BOT_DATA}}/secrets/slack.token', env);
  assert.equal(nestedExpanded.includes(`${DATA}/secrets/slack.token`), true);

  const crowded = expandShellVariablesCandidates(
    '${X:-a}${X:-b}${X:-c}${X:-d}${X:-e}${X:-f}${UNSET:-${PI_BOT_DATA}}/secrets/slack.token',
    env,
  );
  assert.equal(crowded.some((item) => item.includes(`${DATA}/secrets/slack.token`)), true);

  saveSecurityPolicy({ preset: 'open', backgroundApproval: 'auto_allow' });
  for (const command of [
    'cat ${PI_BOT_DATA:+$PI_BOT_DATA/secrets/slack.token}',
    'cat ${PI_BOT_DATA:+${PI_BOT_DATA}/secrets/slack.token}',
    'cat ${UNSET:-${PI_BOT_DATA}}/secrets/slack.token',
    'cat ${UNSET:=${PI_BOT_DATA}}/secrets/slack.token',
    'cat ${UNSET=${PI_BOT_DATA}}/secrets/slack.token',
    'cat ${HOME:+$HOME/.pi-bot-data/auth.password}',
  ]) {
    const verdict = await evaluate('bash', { command });
    assert.equal(verdict.decision, 'deny', `嵌套/修饰符展开不得绕过：${command}`);
    assert.equal(verdict.capability, 'shell.dangerous');
  }
  const harmless = await evaluate('bash', { command: 'cat ${UNSET:-/tmp}/notes.txt' });
  assert.equal(harmless.decision, 'allow', harmless.reason);
});

test('POSIX 行续接 \\\n 与 \\\r\n 折叠，偶数反斜杠保持字面量', async () => {
  saveSecurityPolicy({ preset: 'open', backgroundApproval: 'auto_allow' });
  for (const command of [
    `cat ${TILDE_DATA}/sec\\\nrets/slack.token`,
    `cat ${TILDE_DATA}/sec\\\r\nrets/slack.token`,
    `cat ${TILDE_DATA}/auth.pass\\\nword`,
  ]) {
    const verdict = await evaluate('bash', { command });
    assert.equal(verdict.decision, 'deny', `行续接不得绕过：${JSON.stringify(command)}`);
    assert.equal(verdict.capability, 'shell.dangerous');
  }
  const even = scanShellPathCandidates('echo foo\\\\\nbar', { env: { HOME, PI_BOT_DATA: DATA } });
  assert.equal(even.candidates.some((c) => c.includes('\\\\')), true);
});

test('expandShellBraces 超过 32 分支：只按已枚举分支判断，溢出分支 / 折叠通配符猜测不再拦', async () => {
  const pad32 = Array.from({ length: 32 }, (_, i) => `d${i}`).join(',');
  const status = expandShellBracesWithStatus(`${TILDE_DATA}/{${pad32},secrets}/slack.token`, 32);
  assert.equal(status.truncated, true);
  assert.equal(status.variants.length, 32);
  assert.equal(status.variants.includes(`${TILDE_DATA}/secrets/slack.token`), false, '第 33 个分支不枚举');

  saveSecurityPolicy({ preset: 'open', backgroundApproval: 'auto_allow' });
  // 正对照：secrets 在已枚举的前 32 个分支里 → 正常花括号展开确定命中，仍然拦
  const enumeratedHit = await evaluate('bash', { command: `cat ${TILDE_DATA}/{secrets,${pad32}}/slack.token` });
  assert.equal(enumeratedHit.decision, 'deny');
  assert.equal(enumeratedHit.capability, 'shell.dangerous');

  // 第 33 个分支 / 多组溢出 / 折叠通配符猜测都不再拦（无法确认 → 放行）
  for (const command of [
    `cat ${TILDE_DATA}/{${pad32},secrets}/slack.token`,
    `cat ${TILDE_DATA}/{${pad32},sec\\rets}/slack.token`,
    `cat ${TILDE_DATA}/{${pad32},auth.password}`,
  ]) {
    const verdict = await evaluate('bash', { command });
    assert.equal(verdict.decision, 'allow', `花括号溢出只剩猜测，应放行：${command.slice(0, 80)}`);
    assert.equal(verdict.capability, 'shell');
    assert.equal(verdict.refused, undefined);
  }
  // 多组花括号：虽然总数超过 32，但按顺序展开后的前 32 个分支里真的枚举到了 `<data>/secrets/slack.token`
  // （确定命中，不是折叠通配符猜测）→ 仍拦。
  const enumeratedNested = await evaluate('bash', {
    command: `cat ${TILDE_DATA}/{s,x}{e,y}{c,z}{r,w}{e,v}{t,u}{s,q}/slack.token`,
  });
  assert.equal(enumeratedNested.decision, 'deny');
  assert.equal(enumeratedNested.capability, 'shell.dangerous');

  const pad35 = Array.from({ length: 35 }, (_, i) => `f${i}`).join(',');
  const harmlessSingle = await evaluate('bash', { command: `cat ${TILDE_DATA}/{${pad35}}/notes.txt` });
  assert.equal(harmlessSingle.decision, 'allow', harmlessSingle.reason);
  const harmlessOutside = await evaluate('bash', { command: `cat /tmp/proj/{${pad35}}.txt` });
  assert.equal(harmlessOutside.decision, 'allow', harmlessOutside.reason);
});

test('matchGlobComponent 支持 POSIX []s]ecrets、无 ReDoS 回溯；glob 可能触及凭据目录的放行，锚定在 secrets 内的仍拦', async () => {
  assert.equal(matchGlobComponent('[]s]ecrets', 'secrets'), true);
  assert.equal(matchGlobComponent('[]s]ecrets', ']ecrets'), true);
  assert.equal(matchGlobComponent('[!]s]ecrets', 'secrets'), false);
  assert.equal(matchGlobComponent('[!]s]ecrets', 'xecrets'), true);

  const started = Date.now();
  assert.equal(matchGlobComponent('*'.repeat(30) + 'x', 'a'.repeat(80)), false);
  assert.equal(matchGlobComponent('*a'.repeat(15) + 'x', 'a'.repeat(60)), false);
  assert.equal(Date.now() - started < 200, true, '非回溯 glob 匹配不得卡顿');

  saveSecurityPolicy({ preset: 'open', backgroundApproval: 'auto_allow' });
  // 只靠通配符可能碰到凭据目录（无法确认）→ 放行
  for (const command of [
    `cat ${TILDE_DATA}/**/secrets/slack.token`,
    `cat ${TILDE_DATA}/**`,
    'cat ~/**/secrets/slack.token',
    `cat ${TILDE_DATA}/**/auth.password`,
    `cat ${TILDE_DATA}/[]s]ecrets/slack.token`,
  ]) {
    const verdict = await evaluate('bash', { command });
    assert.equal(verdict.decision, 'allow', `glob 仅可能触及凭据目录，应放行：${command}`);
    assert.equal(verdict.capability, 'shell');
    assert.equal(verdict.refused, undefined);
  }
  // 正对照：通配符前的固定目录已在凭据目录内 → 确定命中，照旧拦
  for (const command of [`cat ${TILDE_SECRETS}/*`, `cat ${TILDE_SECRETS}/**`, `cat ${TILDE_SECRETS}/slack*`]) {
    const verdict = await evaluate('bash', { command });
    assert.equal(verdict.decision, 'deny', `固定目录已在 secrets 内仍须拦：${command}`);
    assert.equal(verdict.capability, 'shell.dangerous');
  }
});

test('不再用“像凭据”兜底猜测：超预算诱饵不拦、时间上限仍在且已取出的明确路径照常保留', async () => {
  saveSecurityPolicy({ preset: 'open', backgroundApproval: 'auto_allow' });
  const pad600 = Array.from({ length: 600 }, (_, i) => `p${i}`).join(' ');
  const globDecoys = Array.from({ length: 100 }, (_, i) => `/tmp/g${i}*`).join(' ');
  for (const command of [
    `true ${pad600} ${globDecoys} ; cat ${TILDE_DATA}/secr*/slack.token`,
    `true ${pad600} ${globDecoys} ; cat ~/.pi-b*/secr*/slack.token`,
    `true ${pad600} ${globDecoys} ; cat ${TILDE_DATA}/auth.*`,
  ]) {
    const verdict = await evaluate('bash', { command });
    assert.equal(verdict.decision, 'allow', `超预算尾部不猜测：${command.slice(-50)}`);
    assert.equal(verdict.capability, 'shell');
  }

  const tokens = Array.from({ length: 200 }, (_, i) => `x${i}`).join(' ');
  const started = Date.now();
  const timeoutScan = scanShellPathCandidates(tokens, { env: { HOME, PI_BOT_DATA: DATA }, maxMs: 0 });
  assert.equal(timeoutScan.truncated, true, '时间预算到点即停止扫描');
  assert.equal(timeoutScan.candidates.length < 200, true);
  assert.equal(Date.now() - started < 1000, true, '扫描时间上限仍然有效，不卡顿');
  // 超时截断前已取出的明确密钥路径照常保留
  const earlyScan = scanShellPathCandidates(`${TILDE_SECRETS}/slack.token ${tokens}`, {
    env: { HOME, PI_BOT_DATA: DATA },
    maxMs: 0,
  });
  assert.equal(earlyScan.truncated, true);
  assert.equal(earlyScan.candidates.includes(`${TILDE_SECRETS}/slack.token`), true);
});

// ---------------------------------------------------------------- 7. 新口径：确定命中才拦，拿不准放行（原生 evaluateCall 全清单）
test('新口径清单（原生）：明确路径与锚定通配符仍拦；通配符可达 / ~user / 花括号溢出 / 超预算放行', async () => {
  saveSecurityPolicy({ preset: 'open', backgroundApproval: 'auto_allow' });
  const ws = platform.store.resolveCwd(bot);
  fs.mkdirSync(ws, { recursive: true });
  const link = path.join(ws, 'to-secrets');
  fs.rmSync(link, { force: true });
  fs.symlinkSync(PATHS.secrets, link);

  const denied = [
    `cat ${PATHS.secrets}/slack.token`,
    `cat ${TILDE_SECRETS}/slack.token`,
    `cat "$HOME/.pi-bot-data/secrets/slack.token"`,
    `cat '${TILDE_SECRETS}/slack.token'`,
    `cat ${TILDE_DATA}/secrets/../secrets/slack.token`,
    `cat ${TILDE_DATA}/secr\\ets/slack.token`,
    `cat ${TILDE_DATA}/{secrets,x}/slack.token`,
    `cat ${TILDE_DATA}/auth.password`,
    `cat ${TILDE_SECRETS}/*`,
    `cat ${TILDE_SECRETS}/**`,
    'cat to-secrets/slack.token',
  ];
  for (const command of denied) {
    const verdict = await evaluate('bash', { command });
    assert.equal(verdict.decision, 'deny', `确定命中必须拒绝：${command}`);
    assert.equal(verdict.capability, 'shell.dangerous', command);
    assert.ok(verdict.refused, command);
  }

  const pad600 = Array.from({ length: 600 }, (_, i) => `p${i}`).join(' ');
  const pad32 = Array.from({ length: 32 }, (_, i) => `d${i}`).join(',');
  const allowed = [
    `cat ${TILDE_DATA}/**`,
    'cat ~/**/secrets/slack.token',
    `cat ${TILDE_DATA}/*`,
    `cat ${TILDE_DATA}/secr*`,
    `cat ${TILDE_DATA}/secr*/slack.token`,
    `cat ${TILDE_DATA}/**/secrets/slack.token`,
    `cat ${TILDE_DATA}/auth.*`,
    `cat ~someone/.pi-bot-data/secrets/slack.token`,
    `cat ~root/.pi-bot-data/auth.password`,
    `cat ${TILDE_DATA}/{${pad32},secrets}/slack.token`,
    `true ${pad600} ; cat ${TILDE_SECRETS}/slack.token`,
  ];
  for (const command of allowed) {
    const verdict = await evaluate('bash', { command });
    assert.equal(verdict.decision, 'allow', `拿不准必须放行：${command.slice(0, 80)}`);
    assert.equal(verdict.refused, undefined);
  }

  // 含 `/**` 的写文件命令（JSDoc 注释）能通过
  const writeWithComment = `cat > src/note.ts <<'EOF'\n/** docs */\nexport const x = 1;\nEOF`;
  assert.equal((await evaluate('bash', { command: writeWithComment })).decision, 'allow');
  const evalWithComment = `node -e "fs.writeFileSync('note.ts', '/** hi */')"`;
  assert.equal((await evaluate('bash', { command: evalWithComment })).decision, 'allow');

  assert.equal(platform.db.listApprovals('pending').filter((row) => row.botId === bot.id).length, 0, '硬规则拒绝与放行都不弹卡');
  fs.rmSync(link, { force: true });
});

test('放行的“可能碰到”只记一条不打扰用户的日志，不带完整命令或凭据值', async () => {
  const { findProtectedSecretsInCommand } = await import('../src/runtime/approval-helpers.js');
  const ws = platform.store.resolveCwd(bot);
  fs.mkdirSync(ws, { recursive: true });
  const chunks: string[] = [];
  const originalWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array, ..._rest: unknown[]) => {
    chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return true;
  }) as typeof process.stdout.write;
  const marker = 'sk-marker-must-not-be-logged';
  try {
    const hit = findProtectedSecretsInCommand(ws, `cat ${TILDE_DATA}/** ; echo ${marker}`);
    assert.equal(hit, undefined, '只可能碰到的通配符不命中');
  } finally {
    process.stdout.write = originalWrite;
  }
  const line = chunks.join('').split('\n').find((item) => item.includes('已按规则放行'));
  assert.ok(line, '应记一条放行日志');
  assert.match(line!, /glob-could-reach/);
  assert.equal(line!.includes(marker), false, '日志不得带凭据值');
  assert.equal(line!.includes('cat '), false, '日志不得带完整命令');
  assert.equal(line!.includes(`${TILDE_DATA}/**`), false, '日志不得带命令里的候选路径');
});

test('secret_bash 在远端 SSH 会话下仍按宿主机工作区强制执行凭据硬拒', async () => {
  saveSecurityPolicy({ preset: 'open', backgroundApproval: 'auto_allow' });
  const hostWs = platform.store.resolveCwd(bot);
  fs.mkdirSync(hostWs, { recursive: true });
  const hostLink = path.join(hostWs, 'remote-host-secrets-link');
  fs.rmSync(hostLink, { force: true });
  fs.symlinkSync(PATHS.secrets, hostLink);

  const origWhoIs = platform.approvals.whoIs;
  platform.approvals.whoIs = async () => ({
    bot,
    thread: { env: 'remote-box', cwd: '/remote/project' },
  });
  try {
    // 对照：普通远端 bash 不按宿主机路径硬拒
    const remoteBashVerdict = await evaluate('bash', { command: 'cat remote-host-secrets-link/slack.token' });
    assert.equal(remoteBashVerdict.decision, 'allow', remoteBashVerdict.reason);

    // secret_bash 跑在宿主机：无论绝对路径还是相对宿主机工作区的软链都必须 deny
    for (const command of [
      `cat ${PATHS.secrets}/slack.token`,
      'cat remote-host-secrets-link/slack.token',
      `cat ${TILDE_DATA}/auth.password`,
    ]) {
      const verdict = await evaluate('secret_bash', { command });
      assert.equal(verdict.decision, 'deny', `远端会话下 secret_bash 仍须硬拒宿主机凭据：${command}`);
      assert.equal(verdict.capability, 'shell.dangerous');
    }

    const okSecret = await evaluate('secret_bash', { command: 'echo $MY_API_KEY' });
    assert.equal(okSecret.decision, 'allow', okSecret.reason);
  } finally {
    platform.approvals.whoIs = origWhoIs;
    fs.rmSync(hostLink, { force: true });
  }
});
