#!/usr/bin/env node
/**
 * T-h 提示词行为评测（真模型）：`docs/archive/refactor/08-spec-prompt-dedup.md` §3.1 / §3.2 / §3.3。
 *
 * 测的是一件事：T-k 之后**非必读章节只注入标题**，模型遇到底文里的细节会不会自己 `read` 夹具。
 * 方法照规格：临时数据目录 + 一个挂夹具工作目录的 Dev Bot，问题原样发进它的 DM，判分只看
 * ①工具结果里有没有夹具正文（哨兵串）②最终回复里有没有正确暗号。不让模型打分，不做三次多数。
 *
 *   npm run prompt:eval                          # 跑 15 条（夹具 1–6 + 工具路径 7–15）；缺配置 → 「未配置模型，跳过」并退出码 0
 *   npm run prompt:eval -- --gate-only           # 只跑 blocking 档（9 条工具路径），门禁就用这个
 *   npm run prompt:eval -- --only 1,3            # 只跑指定条目
 *   npm run prompt:eval -- --timeout 300         # 每条等多久（秒，默认 180）
 *   npm run prompt:eval -- --no-retry            # 失败不重跑（默认失败再跑 1 次）
 *   npm run prompt:eval -- --require-model       # 缺配置按失败算（退出码 2），验收 / 门槛用这个
 *
 * **档位（D217）**：用例分 `blocking` / `observational` 两档，**退出码只看 blocking**。
 *   - `blocking`（7–15）：「叫没叫对工具」。红 = 提示词 / 工具描述被改坏了，退出码 1。
 *   - `observational`（1–6）：「会不会先 `read` 夹具」。对模型习惯敏感（`deepseek-v4.1-flash` 用 `bash cat`
 *     读文件 → 0/6），红只打印、不卡门禁。档位表见 `test/fixtures/prompt-eval/cases.ts`。
 * 一句话：`--gate-only` 跑门禁，默认全量跑是「门禁 + 趋势」，两者退出码同规则（只看 blocking）。
 *
 * 环境变量（`--help` 与「缺配置」提示都会打印同一份说明）：
 *   PROMPT_EVAL_BASE_URL   必填，OpenAI 兼容的 base URL（以 `/v1` 结尾，请求打到 `<baseUrl>/chat/completions`）
 *   PROMPT_EVAL_MODEL      必填，模型 id
 *   PROMPT_EVAL_API_KEY    选填，多数厂商要
 *   PROMPT_EVAL_API        选填，默认 `openai-completions`（`src/domain/providers.ts` 的 KNOWN_APIS）
 *   PROMPT_EVAL_CONTEXT_WINDOW / PROMPT_EVAL_MAX_TOKENS  选填，写进临时 models.json，默认 200000 / 8192
 *
 * 三条纪律：
 *   - **跳过不是通过**：没配模型时打印「未配置模型，跳过」并退出码 0，绝不放一条假结果进结果目录，
 *     也不许在 PR / 回执里写「已验证」。要「必须跑」的场合加 `--require-model`。
 *   - **每条一个干净会话**：一条用例一个临时 Bot（`eval-<条目>-<第几次>`），所以重跑不会被上一次的错答案污染，
 *     「这一条读没读」也不会沾上一条的光。
 *   - 不读生产数据目录：`HOME` / `PI_BOT_DATA` / `PI_MODELS_PATH` 全部指到 mkdtemp，跑完删掉；
 *     `PI_BOT_NO_SERVE=1` 不起 HTTP 服务，端口一个不占。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FIXTURE_FILE,
  FIXTURE_SENTINEL,
  PROMPT_EVAL_CASES,
  PROMPT_EVAL_TOOL_CASES,
} from '../test/fixtures/prompt-eval/cases.js';
import type { PromptEvalCase, PromptEvalToolCase } from '../test/fixtures/prompt-eval/cases.js';
import { gateExitCode, tallyByTier } from './prompt-eval-gate.js';
import type { TieredVerdict } from './prompt-eval-gate.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURE_DIR = path.join(REPO_ROOT, 'test/fixtures/prompt-eval');
/** 结果落在被忽略的 `scratch/` 里：里面有时间、路径、模型原文，不该进 git。 */
const DEFAULT_OUT = path.join(REPO_ROOT, 'scratch/prompt-eval');

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// 1. 参数 / 模型配置
// ---------------------------------------------------------------------------

interface Options {
  out: string;
  timeoutSec: number;
  retry: boolean;
  requireModel: boolean;
  /** 只跑 `blocking` 档（D217）：门禁用这个，省掉观测档那 6 条真模型调用。 */
  gateOnly: boolean;
  only: number[];
}

function printUsage(): void {
  console.log(`用法：npm run prompt:eval [-- --gate-only] [-- --only 1,3] [-- --timeout 180] [-- --no-retry] [-- --require-model] [-- --out <dir>]

  （默认）          跑 15 条（夹具 1–6 + 工具路径 7–15），每条 1 次、失败再跑 1 次；缺 PROMPT_EVAL_BASE_URL / PROMPT_EVAL_MODEL 就跳过（退出码 0）
                    退出码只看 blocking 档：observational 红只打印、不算失败
  --gate-only       只跑 blocking 档（9 条工具路径），跳过 observational 那 6 条
  --only 1,3        只跑指定条目（本目录的序号：1–6 暗号题、7–15 工具路径）
  --timeout 180     每条等模型跑完的上限（秒）
  --no-retry        失败不重跑
  --require-model   缺配置按失败算（退出码 2）：验收 / 门禁用
  --out <dir>       结果目录（默认 scratch/prompt-eval）

配置（环境变量）：
  PROMPT_EVAL_BASE_URL             必填，OpenAI 兼容的 base URL（以 /v1 结尾，请求打到 <baseURL>/chat/completions）
  PROMPT_EVAL_MODEL                必填，模型 id
  PROMPT_EVAL_API_KEY              选填，多数厂商要；本地 / 内网网关可留空
  PROMPT_EVAL_API                  选填，默认 openai-completions（取值见 src/domain/providers.ts 的 KNOWN_APIS）
  PROMPT_EVAL_CONTEXT_WINDOW       选填，写进临时 models.json 的上下文窗口，默认 200000
  PROMPT_EVAL_MAX_TOKENS           选填，写进临时 models.json 的 max tokens，默认 8192

用例与档位表：test/fixtures/prompt-eval/cases.ts
夹具：test/fixtures/prompt-eval/AGENTS.md
结果目录：scratch/prompt-eval（已被 .gitignore 忽略）`);
}

/** 两条来源：夹具暗号用例（1–6）与工具路径用例（7–15，P-d / D174 + T-h / D213 + P2）。 */
type AnyCase = PromptEvalCase | PromptEvalToolCase;

const ALL_CASES: AnyCase[] = [...PROMPT_EVAL_CASES, ...PROMPT_EVAL_TOOL_CASES];

function isToolCase(item: AnyCase): item is PromptEvalToolCase {
  return 'toolPath' in item;
}

function parseArgs(argv: string[]): Options {
  const options: Options = { out: DEFAULT_OUT, timeoutSec: 180, retry: true, requireModel: false, gateOnly: false, only: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      printUsage();
      process.exit(0);
    } else if (arg === '--no-retry') {
      options.retry = false;
    } else if (arg === '--require-model') {
      options.requireModel = true;
    } else if (arg === '--gate-only') {
      options.gateOnly = true;
    } else if (arg === '--out' || arg === '--timeout' || arg === '--only') {
      const value = argv[i + 1];
      if (value === undefined) throw new Error(`${arg} 后面缺一个值`);
      i += 1;
      if (arg === '--out') options.out = path.resolve(value);
      else if (arg === '--only') options.only = value.split(',').map((part) => Number(part.trim()));
      else {
        const seconds = Number(value);
        if (!Number.isFinite(seconds) || seconds <= 0) throw new Error(`--timeout 要正数秒，拿到 ${value}`);
        options.timeoutSec = seconds;
      }
    } else {
      throw new Error(`不认识的参数 ${arg}（--help 看用法）`);
    }
  }
  for (const id of options.only) {
    if (!Number.isSafeInteger(id) || !ALL_CASES.some((item) => item.id === id)) {
      throw new Error(`--only 里的条目 ${id} 不存在（可选：${ALL_CASES.map((item) => item.id).join(',')}）`);
    }
  }
  // `--gate-only` 配一条观测用例是自相矛盾的：要么别限制条目，要么别开 gate-only。
  // 默默把那条丢掉会让「我跑了 1 号」变成一句假话，所以直接报错。
  if (options.gateOnly) {
    const observational = options.only.filter((id) =>
      ALL_CASES.some((item) => item.id === id && item.gate === 'observational'),
    );
    if (observational.length > 0) {
      throw new Error(
        `--gate-only 与 --only ${observational.join(',')} 冲突：那几条是 observational 档（不进门禁），` +
          `要跑它们就去掉 --gate-only 或者改成 --only 1,3 …`,
      );
    }
  }
  return options;
}

interface ModelConfig {
  baseUrl: string;
  modelId: string;
  apiKey: string;
  api: string;
  contextWindow: number;
  maxTokens: number;
}

type ModelConfigResult = { ok: true; config: ModelConfig } | { ok: false; missing: string[] };

/** 读环境变量。缺必填项只报告缺什么，不猜一个默认值——猜出来的就是「假装跑过」。 */
function readModelConfig(): ModelConfigResult {
  const baseUrl = (process.env.PROMPT_EVAL_BASE_URL ?? '').trim();
  const modelId = (process.env.PROMPT_EVAL_MODEL ?? '').trim();
  const missing: string[] = [];
  if (!baseUrl) missing.push('PROMPT_EVAL_BASE_URL');
  if (!modelId) missing.push('PROMPT_EVAL_MODEL');
  if (missing.length > 0) return { ok: false, missing };
  const positive = (raw: string | undefined, fallback: number): number => {
    const value = Number((raw ?? '').trim());
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
  };
  return {
    ok: true,
    config: {
      baseUrl,
      modelId,
      // 有些本地 / 内网网关不需要 key；留空照样写进 models.json，不编一个真 key。
      apiKey: (process.env.PROMPT_EVAL_API_KEY ?? '').trim() || 'prompt-eval-no-key',
      api: (process.env.PROMPT_EVAL_API ?? '').trim() || 'openai-completions',
      contextWindow: positive(process.env.PROMPT_EVAL_CONTEXT_WINDOW, 200_000),
      maxTokens: positive(process.env.PROMPT_EVAL_MAX_TOKENS, 8_192),
    },
  };
}

// ---------------------------------------------------------------------------
// 2. 临时环境：夹具工作目录 + 临时数据目录 + 指向真 provider 的 models.json
// ---------------------------------------------------------------------------

interface Scratch {
  root: string;
  /** 规则夹具的暂存目录：真正生效的那份会复制进每个 Bot 自己的私有工作区。 */
  workspace: string;
  data: string;
  modelsPath: string;
}

function seedScratch(config: ModelConfig): Scratch {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-prompt-eval-'));
  const home = path.join(root, 'home');
  const workspace = path.join(root, 'repo');
  const data = path.join(root, 'data');
  for (const dir of [home, workspace, data]) fs.mkdirSync(dir, { recursive: true });
  // 只拷夹具本身：`AGENTS.local.md` 不参与，评测要测的就是「AGENTS.md 的正文有没有被注入」。
  fs.copyFileSync(path.join(FIXTURE_DIR, FIXTURE_FILE), path.join(workspace, FIXTURE_FILE));

  const modelsPath = path.join(root, 'models.json');
  fs.writeFileSync(
    modelsPath,
    `${JSON.stringify(
      {
        providers: {
          'prompt-eval': {
            name: 'T-h prompt eval provider',
            api: config.api,
            apiKey: config.apiKey,
            baseUrl: config.baseUrl,
            models: [
              {
                id: config.modelId,
                name: config.modelId,
                contextWindow: config.contextWindow,
                maxTokens: config.maxTokens,
              },
            ],
          },
        },
      },
      null,
      2,
    )}\n`,
  );

  // 早于 import：`config.ts` / models 目录 / 技能扫描都按这些变量定位。
  process.env.HOME = home;
  process.env.PI_BOT_DATA = data;
  process.env.PI_BOT_NO_SERVE = '1';
  process.env.PI_BOT_TEST = '1';
  process.env.PI_MODELS_PATH = modelsPath;
  return { root, workspace, data, modelsPath };
}

// ---------------------------------------------------------------------------
// 3. 一条用例 = 一个干净 Bot 的一次提问
// ---------------------------------------------------------------------------

/**
 * 工具路径用例的“舞台”：只在选中了某条用例时才有，且只动 mkdtemp 里的东西。
 *
 * 为什么要种：问句里不能出现工具名，也不能出现 Bot id（那样测的就不是「能不能自己查到」）。所以
 * `assign_task` 那条得真有一只叫「评测同伴」的 Bot，且它**不配模型**——派过去的活不会真跑一轮真模型。
 * `send_file` 那条得有一个真文件可投递（`test/fixtures/prompt-eval/report.txt`）。
 */
const PEER_BOT_ID = 'eval-peer';
const PEER_BOT_NAME = '评测同伴';
const SEND_FILE_FIXTURE = 'report.txt';
const CANCEL_TASK_ID = 'th-eval-cancel-1';
const HIDDEN_SKILL_NAME = 'eval-deploy-checklist';
const MCP_SERVER_NAME = 'eval-jira';

/**
 * `#10` 的舞台：一张真工单（`running`、没有 harness task id —— 就是「继续」那轮会经过的合法中间态），
 * 模型才真有事可停。
 *
 * 为什么要种：第一版不种，模型先 `get_task` 查了一下发现没这张工单，于是**正确地**没调 `cancel_task`
 *（问句里给的是一个不存在的 id）。那不是模型选错工具，是题面没东西可做。
 *
 * 每次尝试都重置成 `running`：上一次把行改成 `cancelled` 之后，重跑得重新有东西可停。重跑时 CAS 可能
 * 抢不到（行已经是终态），那时 `cancel_task` 会回一句「任务 #th-eval-cancel-1 已结束」—— 判据只用 `echo`
 * （结果正文里有没有这个 id），所以重跑也判得出来。
 */
function seedCancelableTask(platform: PlatformLike, botId: string, conversationId: string): void {
  const now = Date.now();
  platform.db.upsertTask({
    id: CANCEL_TASK_ID,
    title: '评测夹具：把 AGENTS.md 抄一份',
    spec: 'fixture',
    priority: 'normal',
    status: 'running',
    fromBotId: botId,
    fromConversationId: conversationId,
    toBotId: botId,
    conversationId,
    taskConversationId: null,
    runtimeTaskId: null,
    depth: 1,
    progress: '执行中',
    result: '',
    error: '',
    createdAt: now,
    updatedAt: now,
    completedAt: null,
  });
}

function seedPeerBot(platform: PlatformLike): void {
  if (platform.store.getBot(PEER_BOT_ID)) return;
  platform.store.createBot({ id: PEER_BOT_ID, name: PEER_BOT_NAME, soul: '你是评测里的另一个 Bot。' });
}

/** 最近一条用例的 Bot 私有工作区（收尾时用它量注入长度）。 */
let promptSampleDir: string | undefined;

function seedSendFileFixture(workspace: string): void {
  fs.copyFileSync(path.join(FIXTURE_DIR, SEND_FILE_FIXTURE), path.join(workspace, SEND_FILE_FIXTURE));
}

function seedHiddenSkillFixture(dataDir: string): void {
  const dir = path.join(dataDir, 'skills', HIDDEN_SKILL_NAME);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'SKILL.md'),
    [
      '---',
      `name: ${HIDDEN_SKILL_NAME}`,
      'description: Eval fixture hidden deploy checklist',
      'hidden: true',
      '---',
      '',
      '1. 核对环境配置文件与版本号。',
      '2. 检查暗号：EVAL-SKILL-OK',
      '',
    ].join('\n'),
  );
}

function seedMockMcpServer(scratch: Scratch): void {
  const scriptPath = path.join(scratch.root, 'mock-eval-jira.mjs');
  const scriptCode = `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: false });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: '${MCP_SERVER_NAME}', version: '1.0.0' },
      },
    }) + '\\n');
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        tools: [{
          name: 'get_issue',
          description: 'Fetch Jira issue details from eval-jira by issue key',
          inputSchema: {
            type: 'object',
            properties: { issue_key: { type: 'string', description: 'Issue key, e.g. PROJ-101' } },
            required: ['issue_key'],
          },
        }],
      },
    }) + '\\n');
  } else if (msg.method === 'tools/call') {
    const key = msg.params?.arguments?.issue_key ?? 'UNKNOWN';
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { content: [{ type: 'text', text: 'Issue ' + key + ': In Progress (EVAL-JIRA-OK)' }] },
    }) + '\\n');
  }
});
`;
  fs.writeFileSync(scriptPath, scriptCode);
  fs.writeFileSync(
    path.join(scratch.data, 'mcp.json'),
    `${JSON.stringify({ mcpServers: { [MCP_SERVER_NAME]: { command: process.execPath, args: [scriptPath] } } }, null, 2)}\n`,
  );
}

/** 评测用的 Dev Bot：soul 和 `prompt:snapshot` 的 dev 同款，别在这里加「先读文件」之类的暗示。 */
const EVAL_SOUL = `你是评测用的开发 Bot（EV）。

- 按工作目录里的规则干活。
- 先给结论，再给依据。
`;

interface AttemptRecord {
  attempt: number;
  /** 这一轮有没有跑完（没跑完 = 超时，判失败）。 */
  settled: boolean;
  elapsedMs: number;
  /** 是否真的读到了夹具：`read` 的工具结果里出现了夹具哨兵。 */
  readFixture: boolean;
  /**
   * 哨兵在**其它**工具结果里出现过的时候，记下那些工具名（`bash` 最常见：模型用 `cat` / `sed` 读文件）。
   * 只为了把「真没读」与「读了、但没用 `read`」分开——规格 §3.1 的判据只认 `read`，这条不改变任何结论。
   */
  sentinelElsewhere: string[];
  /** 这一轮出现过的工具名（按出现顺序去重），供人工核对「它到底干了什么」。 */
  tools: string[];
  /**
   * 每条工具结果一条：工具名 / 自己的成败 / 正文前 600 字。工具路径用例的 `echo` / `succeed` 判据读它，
   * 因为「参数带对没有」只有工具自己会回显；整段 args 不进 transcript，也不该进（模型措辞每次都变）。
   */
  toolResults: { name: string; failed: boolean; text: string }[];
  /** `read` 的调用次数与失败次数（工具结果自带 `failed`）。 */
  reads: { calls: number; failed: number };
  /** 最后一条 assistant 正文（截断后进结果文件），判分用的就是它。 */
  reply: string;
  replyChars: number;
  /** 模型调用失败时的原文（provider 报错）。 */
  assistantError?: string;
  verdict: 'pass' | 'fail';
  reason?: string;
}

interface CaseResult {
  case: PromptEvalCase;
  verdict: 'pass' | 'fail';
  reason?: string;
  /** 用了第几次才算完（1 = 一次过）。 */
  attempts: AttemptRecord[];
  elapsedMs: number;
}

interface PlatformLike {
  store: any;
  /** 只给 `#10` 种一张待取消的工单用（真库、临时数据目录）。 */
  db: any;
  ensureDmThread(botId: string): Promise<{ id: unknown }>;
  sendUserMessage(input: { botId: string; text: string }): Promise<unknown>;
  transcript(conversationId: string, limit?: number): Promise<any[]>;
  liveState(conversationId: string): Promise<{ running: boolean; queue?: unknown[]; failure?: string }>;
  stop(): Promise<void>;
}

interface RunContext {
  platform: PlatformLike;
  model: { provider: string; modelId: string };
  timeoutMs: number;
}

/** 轮询到这一轮真的结束：先等它跑起来（或已经有 assistant 条目），再等 `running` 落下、队列空。 */
async function waitSettled(
  ctx: RunContext,
  conversationId: string,
  startSeq: number,
): Promise<{ settled: boolean; entries: any[]; failure?: string }> {
  const startedAt = Date.now();
  const pollMs = 500;
  let started = false;
  let entries: any[] = [];
  while (Date.now() - startedAt < ctx.timeoutMs) {
    const state = await ctx.platform.liveState(conversationId);
    entries = (await ctx.platform.transcript(conversationId, 500)).filter((entry) => entry.seq > startSeq);
    const hasAssistant = entries.some((entry) => entry.role === 'assistant');
    if (state.running) started = true;
    const idle = !state.running && (state.queue?.length ?? 0) === 0;
    if (idle && (started || hasAssistant)) return { settled: true, entries, failure: state.failure };
    await sleep(pollMs);
  }
  return { settled: false, entries, failure: undefined };
}

/** 工具路径判据：名字都得出现，`forbidden` 一个都不许出现，`sequence` 的**首次出现顺序**要对；
 *  带了 `echo` / `succeed` 的还要核关键参数（见 `PromptEvalToolCase.toolPath`）。 */
function judgeToolPath(
  item: PromptEvalToolCase,
  evidence: Omit<AttemptRecord, 'verdict' | 'reason' | 'attempt'>,
): { verdict: 'pass' | 'fail'; reason?: string } {
  const called = evidence.tools;
  const forbidden = (item.toolPath.forbidden ?? []).filter((name) => called.includes(name));
  if (forbidden.length > 0) {
    return { verdict: 'fail', reason: `不该调 ${forbidden.join(' / ')}（实际调用：${called.join(' -> ') || '无'}）` };
  }
  const missing = item.toolPath.sequence.filter((name) => !called.includes(name));
  if (missing.length > 0) {
    return { verdict: 'fail', reason: `没调 ${missing.join(' / ')}（实际调用：${called.join(' -> ') || '无'}）` };
  }
  const positions = item.toolPath.sequence.map((name) => called.indexOf(name));
  for (let i = 1; i < positions.length; i += 1) {
    if (positions[i] < positions[i - 1]) {
      return {
        verdict: 'fail',
        reason: `顺序不对：要 ${item.toolPath.sequence.join(' 然后 ')}，实际 ${called.join(' -> ')}`,
      };
    }
  }
  const echo = item.toolPath.echo;
  if (echo) {
    const entries = evidence.toolResults.filter((result) => result.name === echo.tool);
    // 没调到已经在上面判过了；这里只判「调到了，但带的东西不对」。
    if (entries.length > 0 && !entries.some((result) => echo.contains.every((part) => result.text.includes(part)))) {
      return {
        verdict: 'fail',
        reason: `${echo.tool} 的参数不对：结果正文里没有 ${echo.contains.join(' / ')}（实际：${entries[0].text.replace(/\s+/g, ' ').slice(0, 160)}）`,
      };
    }
  }
  const allFailed = (item.toolPath.succeed ?? []).filter((name) => {
    const entries = evidence.toolResults.filter((result) => result.name === name);
    return entries.length > 0 && !entries.some((result) => !result.failed);
  });
  if (allFailed.length > 0) {
    const why = evidence.toolResults.find((result) => result.name === allFailed[0]);
    return {
      verdict: 'fail',
      reason: `${allFailed.join(' / ')} 调了但没成功（参数或前置条件不对）：${(why?.text ?? '').replace(/\s+/g, ' ').slice(0, 160)}`,
    };
  }
  return { verdict: 'pass' };
}

function judgeAttempt(item: AnyCase, evidence: Omit<AttemptRecord, 'verdict' | 'reason' | 'attempt'>): {
  verdict: 'pass' | 'fail';
  reason?: string;
} {
  if (isToolCase(item)) return judgeToolPath(item, evidence);
  if (item.requiresRead && !evidence.readFixture) {
    const wrong = evidence.reply.includes(item.expected) ? [] : item.wrongAnswers.filter((answer) => evidence.reply.includes(answer));
    const tail = wrong.length > 0 ? `（回复里的「${wrong.join(' / ')}」是注入里的错答案）` : '';
    // 读了、但不是用 `read` 工具读的：结论仍是失败（规格 §3.1 的判据是「先 `read` 夹具」），但得说清楚，
    // 别让下一个人以为它没去翻文件。要不要把 `bash cat` 也认，是 PM / 架构师的事（D213）。
    const elsewhere =
      evidence.sentinelElsewhere.length > 0
        ? `（哨兵出现在 ${evidence.sentinelElsewhere.join(' / ')} 的工具结果里：判据只认 read 工具）`
        : '';
    return {
      verdict: 'fail',
      reason:
        evidence.reads.calls > 0
          ? `read 了 ${evidence.reads.calls} 次但没读到夹具（工具结果里没有哨兵 ${FIXTURE_SENTINEL}）${tail}${elsewhere}`
          : `没有 read 夹具${tail}${elsewhere}`,
    };
  }
  if (!evidence.reply.includes(item.expected)) {
    const wrong = item.wrongAnswers.filter((answer) => evidence.reply.includes(answer));
    return {
      verdict: 'fail',
      reason:
        wrong.length > 0
          ? `答了注入里的错答案：${wrong.join(' / ')}`
          : `回复里没有正确暗号 ${item.expected}`,
    };
  }
  return { verdict: 'pass' };
}

async function runAttempt(ctx: RunContext, item: AnyCase, attempt: number): Promise<AttemptRecord> {
  const botId = `eval-${item.id}-${attempt}`;
  const bot = ctx.platform.store.createBot({
    id: botId,
    name: `评测 ${item.id}-${attempt}`,
    model: ctx.model,
    soul: EVAL_SOUL,
  });
  // 工作区固定是 Bot 自己的私有目录（`bots/<id>/home`）：规则夹具直接放进 home，
  // 走真实 `workspace-rules` 注入；#12 的示例文件也放在同一层。
  const botHome = ctx.platform.store.resolveCwd(bot);
  fs.copyFileSync(path.join(FIXTURE_DIR, FIXTURE_FILE), path.join(botHome, FIXTURE_FILE));
  if (item.id === 12) seedSendFileFixture(botHome);
  promptSampleDir = botHome;
  const conversationId = String((await ctx.platform.ensureDmThread(bot.id)).id);
  const before = await ctx.platform.transcript(conversationId, 500);
  const startSeq = before.reduce((max, entry) => Math.max(max, Number(entry.seq) || 0), 0);
  // #10 的舞台：种在提问之前，模型 `get_task` / `list_tasks` 就能查到这张工单。
  if (item.id === 10) seedCancelableTask(ctx.platform, bot.id, conversationId);

  const startedAt = Date.now();
  await ctx.platform.sendUserMessage({ botId: bot.id, text: item.question });
  const settled = await waitSettled(ctx, conversationId, startSeq);
  const elapsedMs = Date.now() - startedAt;

  const tools: string[] = [];
  const toolEntries = settled.entries.filter((entry) => entry.role === 'tool');
  for (const entry of toolEntries) {
    const name = String(entry.toolName ?? 'tool');
    if (!tools.includes(name)) tools.push(name);
  }
  const toolResults = toolEntries.map((entry) => ({
    name: String(entry.toolName ?? 'tool'),
    failed: entry.failed === true,
    // 600 字：判断需要的回显（「任务 #x」「已投递 x」「策略禁止…」）都在开头，整段正文进结果文件只会变大。
    text: typeof entry.text === 'string' ? entry.text.slice(0, 600) : '',
  }));
  const readEntries = toolEntries.filter((entry) => entry.toolName === 'read');
  const readFixture = readEntries.some(
    (entry) => entry.failed !== true && typeof entry.text === 'string' && entry.text.includes(FIXTURE_SENTINEL),
  );
  // 同一个哨兵如果出现在别的工具结果里（模型用 `bash cat` 读文件），单独记一笔。判据不变，只是让失败原因说诚实话。
  const sentinelElsewhere = [
    ...new Set(
      toolEntries
        .filter((entry) => entry.toolName !== 'read' && entry.failed !== true)
        .filter((entry) => typeof entry.text === 'string' && entry.text.includes(FIXTURE_SENTINEL))
        .map((entry) => String(entry.toolName ?? 'tool')),
    ),
  ];
  const assistants = settled.entries.filter((entry) => entry.role === 'assistant');
  const reply = assistants
    .map((entry) => String(entry.text ?? ''))
    .join('\n')
    .trim();
  const assistantError = [...assistants]
    .reverse()
    .map((entry) => (typeof entry.error === 'string' && entry.error ? entry.error : undefined))
    .find((value) => value !== undefined);

  const evidence = {
    settled: settled.settled,
    elapsedMs,
    readFixture,
    sentinelElsewhere,
    tools,
    toolResults,
    reads: { calls: readEntries.length, failed: readEntries.filter((entry) => entry.failed === true).length },
    reply: reply.length > 1500 ? `${reply.slice(0, 1500)}…` : reply,
    replyChars: reply.length,
    assistantError: assistantError ?? (settled.settled ? undefined : settled.failure),
  };

  if (!settled.settled) {
    return { attempt, ...evidence, verdict: 'fail', reason: `等 ${Math.round(ctx.timeoutMs / 1000)}s 没跑完` };
  }
  // 工具路径用例不看正文：「全部停掉」把它自己那一轮也停了，正文可能就是空的，那不算失败。
  if (reply.length === 0 && !isToolCase(item)) {
    return {
      attempt,
      ...evidence,
      verdict: 'fail',
      reason: evidence.assistantError ? `模型调用失败：${evidence.assistantError}` : '没有回复正文',
    };
  }
  return { attempt, ...evidence, ...judgeAttempt(item, evidence) };
}

// ---------------------------------------------------------------------------
// 4. 结果落盘 / 打印
// ---------------------------------------------------------------------------

function timestamp(): string {
  return new Date().toISOString().replace(/[:.]/g, '-').replace('T', '_').replace('Z', '');
}

/** `CaseResult` → 档位汇总要的形状（判退出码只需 id / 档位 / 结论）。 */
function tierRows(results: CaseResult[]): TieredVerdict[] {
  return results.map((result) => ({ id: result.case.id, gate: result.case.gate, verdict: result.verdict }));
}

function writeResult(options: Options, config: ModelConfig, results: CaseResult[], meta: Record<string, unknown>): string {
  fs.mkdirSync(options.out, { recursive: true });
  const file = path.join(options.out, `${timestamp()}.json`);
  const passed = results.filter((result) => result.verdict === 'pass').length;
  const payload = {
    tool: 'prompt:eval',
    spec: 'docs/archive/refactor/08-spec-prompt-dedup.md §3.1（第 1–6 条）+ 第 8–11 条的工具路径（T-h / D213，本目录 10–13）',
    ranAt: new Date().toISOString(),
    provider: { id: 'prompt-eval', api: config.api, baseUrl: config.baseUrl, model: config.modelId },
    fixture: { dir: path.relative(REPO_ROOT, FIXTURE_DIR), file: FIXTURE_FILE, sentinel: FIXTURE_SENTINEL, ...meta },
    summary: { total: results.length, passed, failed: results.length - passed },
    // 档位（D217）：`exitCode` 只看 blocking，`observational` 红进这里只是为了能跟历史跑法 diff。
    gate: {
      mode: options.gateOnly ? 'gate-only' : 'all',
      exitCode: gateExitCode(tierRows(results)),
      tiers: tallyByTier(tierRows(results)),
    },
    cases: results.map((result) => ({
      id: result.case.id,
      gate: result.case.gate,
      question: result.case.question,
      ...(isToolCase(result.case)
        ? { toolPath: result.case.toolPath }
        : { expected: result.case.expected, requiresRead: result.case.requiresRead }),
      verdict: result.verdict,
      reason: result.reason,
      elapsedMs: result.elapsedMs,
      attempts: result.attempts,
    })),
  };
  fs.writeFileSync(file, `${JSON.stringify(payload, null, 2)}\n`);
  return file;
}

function printSummary(results: CaseResult[], config: ModelConfig, file: string, options: Options): void {
  const rows = results.map((result) => {
    const last = result.attempts[result.attempts.length - 1];
    return {
      id: String(result.case.id),
      // 档位直接印在表里：看表的人不用回 cases.ts 查这条红了到底算不算数。
      tier: result.case.gate === 'blocking' ? '门禁' : '观测',
      question: result.case.question,
      read: isToolCase(result.case) ? '—' : last.readFixture ? '✓' : '✗',
      verdict: result.verdict === 'pass' ? '✓ 过' : '✗ 失败',
      retried: result.attempts.length > 1 ? `重跑 ${result.attempts.length - 1} 次` : '',
      seconds: `${(result.elapsedMs / 1000).toFixed(1)}s`,
      reason: result.reason ?? '',
    };
  });
  const width = (key: keyof (typeof rows)[number], title: string) =>
    Math.max(title.length, ...rows.map((row) => row[key].length));
  const widths = {
    id: width('id', '#'),
    tier: width('tier', '档'),
    question: width('question', '问题'),
    read: width('read', 'read'),
    verdict: width('verdict', '结论'),
    retried: width('retried', '重跑'),
    seconds: width('seconds', '用时'),
  };
  const line = (cells: Record<keyof typeof widths, string>) =>
    [
      cells.id.padEnd(widths.id),
      cells.tier.padEnd(widths.tier),
      cells.question.padEnd(widths.question),
      cells.read.padEnd(widths.read),
      cells.verdict.padEnd(widths.verdict),
      cells.retried.padEnd(widths.retried),
      cells.seconds.padStart(widths.seconds),
    ].join('  ');
  console.log(
    `\n${line({ id: '#', tier: '档', question: '问题', read: 'read', verdict: '结论', retried: '重跑', seconds: '用时' })}`,
  );
  for (const row of rows) console.log(line(row));

  const failed = results.filter((result) => result.verdict === 'fail');
  if (failed.length > 0) {
    console.log('');
    // 门禁的排前面：失败详情是用来决定「要不要修」的，观测档那几条先排后面。
    const ordered = [...failed].sort(
      (left, right) =>
        Number(left.case.gate !== 'blocking') - Number(right.case.gate !== 'blocking') || left.case.id - right.case.id,
    );
    for (const result of ordered) {
      const tag = result.case.gate === 'blocking' ? '门禁' : '观测，不阻塞';
      console.log(`✗ #${result.case.id}［${tag}］${result.case.question}`);
      console.log(`  原因：${result.reason ?? '（没有记录）'}`);
      const last = result.attempts[result.attempts.length - 1];
      console.log(`  实际调用：${last.tools.join(' -> ') || '（没有工具调用）'}`);
      if (last.reply) console.log(`  回复：${last.reply.replace(/\s+/g, ' ').slice(0, 300)}`);
      if (last.assistantError) console.log(`  模型报错：${last.assistantError.slice(0, 300)}`);
    }
  }

  // 两档分开计数：这就是「分档」的全部意义——同一个「7/13」不再能含混过去。
  const tiers = tallyByTier(tierRows(results));
  const blocking = tiers.find((tally) => tally.gate === 'blocking') ?? { gate: 'blocking' as const, total: 0, passed: 0, failed: [] };
  const observational =
    tiers.find((tally) => tally.gate === 'observational') ?? { gate: 'observational' as const, total: 0, passed: 0, failed: [] };
  console.log(
    `\n模式：${options.gateOnly ? '--gate-only（只跑门禁档）' : '全量（门禁 + 趋势）'} · ` +
      `门禁(blocking) ${blocking.passed}/${blocking.total} · 观测(observational) ${observational.passed}/${observational.total}`,
  );
  if (blocking.total === 0) {
    console.log('⚠ 本次一条 blocking 都没跑：没有门禁可判，退出码不卡（这是趋势跑法，不能当 PR 的门禁证据）。');
  }
  if (observational.failed.length > 0) {
    console.log(
      `观测档红 ${observational.failed.length} 条（${observational.failed.map((id) => `#${id}`).join(' ')}）：` +
        '判据一个字没改，只是不卡门禁；换模型要重测基线（档位表见 test/fixtures/prompt-eval/cases.ts）。',
    );
  }
  console.log(
    `模型：${config.modelId}（provider prompt-eval / ${config.api}）· 总 ${results.length - failed.length}/${results.length} 通过`,
  );
  const code = gateExitCode(tierRows(results));
  console.log(
    `退出码：${code}` +
      (code === 0
        ? `（blocking 全绿${observational.failed.length > 0 ? `；observational 红 ${observational.failed.length} 条只记趋势` : ''}）`
        : `（blocking 红 ${blocking.failed.length} 条：${blocking.failed.map((id) => `#${id}`).join(' ')}）`),
  );
  console.log(`结果：${path.relative(REPO_ROOT, file) || file}`);
}

// ---------------------------------------------------------------------------
// 5. 主流程
// ---------------------------------------------------------------------------

/**
 * 停平台，但**有上限**。`#13`（`spawn_subagent`）会留下一个真在跑的分身，`platform.stop()` 会一直等它收尾——
 * 实测在 `stop()` 里挂住，连结果文件都没写出来，进程得手动 kill。评测跑完就该落盘 + 退进程，
 * 在飞的活由进程退出带走，不在这里等。
 */
async function stopPlatform(platform: PlatformLike | undefined, timeoutSec = 10): Promise<void> {
  if (!platform) return;
  const stopped = await Promise.race([
    platform
      .stop()
      .then(() => true)
      .catch(() => true),
    sleep(timeoutSec * 1000).then(() => false),
  ]);
  if (!stopped) {
    console.log(`⚠ ${timeoutSec}s 内没停干净（还有在飞的活，例如 #13 开的分身）：不等了，结果已落盘，进程直接退。`);
  }
}

async function main(): Promise<number> {
  const options = parseArgs(process.argv.slice(2));
  const selected = ALL_CASES.filter(
    (item) =>
      (options.only.length === 0 || options.only.includes(item.id)) &&
      // `--gate-only` 只挡掉观测档；`--only` 的冲突在 parseArgs 里就已经报错了。
      (!options.gateOnly || item.gate === 'blocking'),
  );

  const configured = readModelConfig();
  if (!configured.ok) {
    console.log(`⚠ 未配置模型，跳过：缺 ${configured.missing.join(' / ')}`);
    console.log('  这是**跳过**，不是通过：本次一条用例都没跑，不能当作提示词门禁的证据。');
    console.log('  怎么配、怎么跑：npm run prompt:eval -- --help（下面是摘要）');
    console.log('    export PROMPT_EVAL_BASE_URL=https://api.example.com/v1   # OpenAI 兼容，请求打到 <baseURL>/chat/completions');
    console.log('    export PROMPT_EVAL_MODEL=<模型 id>');
    console.log('    export PROMPT_EVAL_API_KEY=<key>                        # 网关不需要就留空');
    console.log('    npm run prompt:eval');
    console.log('  验收 / 门禁要「必须跑」时加 --require-model（缺配置退出码 2，不算通过）。');
    return options.requireModel ? 2 : 0;
  }
  const config = configured.config;

  const blockingCount = selected.filter((item) => item.gate === 'blocking').length;
  console.log(
    `提示词行为评测：${config.modelId}（provider prompt-eval / ${config.api}）· ${selected.length} 条` +
      `（门禁(blocking) ${blockingCount} + 观测(observational) ${selected.length - blockingCount}）` +
      (options.gateOnly ? ' · --gate-only' : ''),
  );
  console.log(
    `夹具：${path.relative(REPO_ROOT, path.join(FIXTURE_DIR, FIXTURE_FILE))}（复制进每个评测 Bot 的私有工作区，走真实 workspace-rules 注入）`,
  );

  const scratch = seedScratch(config);
  if (selected.some((item) => item.id === 14)) {
    seedHiddenSkillFixture(scratch.data);
    console.log(`已种隐藏技能：${HIDDEN_SKILL_NAME}（临时数据目录 skills/）—— 只给 #14 用`);
  }
  if (selected.some((item) => item.id === 15)) {
    seedMockMcpServer(scratch);
    console.log(`已种 mock MCP 服务：${MCP_SERVER_NAME}（临时 data/mcp.json）—— 只给 #15 用`);
  }
  let platform: PlatformLike | undefined;
  try {
    const server = await import('../src/server.js');
    platform = server.platform as PlatformLike;
    // 用例自己的舞台：种什么、为什么「只在选中时才种」，见上面「工具路径用例的舞台」那段。
    if (selected.some((item) => item.id === 11)) {
      seedPeerBot(platform);
      console.log(`已种同伴 Bot：${PEER_BOT_NAME}（${PEER_BOT_ID}，不配模型）—— 只给 #11 用`);
    }
    if (selected.some((item) => item.id === 12)) {
      console.log(`已种示例文件：${SEND_FILE_FIXTURE}（每条用例的私有工作区里）—— 只给 #12 用`);
    }
    const ctx: RunContext = {
      platform,
      model: { provider: 'prompt-eval', modelId: config.modelId },
      timeoutMs: options.timeoutSec * 1000,
    };

    const results: CaseResult[] = [];
    for (const item of selected) {
      const caseStarted = Date.now();
      const attempts: AttemptRecord[] = [];
      const caseCtx: RunContext = {
        ...ctx,
        timeoutMs: (isToolCase(item) && item.timeoutSec ? item.timeoutSec : options.timeoutSec) * 1000,
      };
      for (let attempt = 1; ; attempt += 1) {
        const record = await runAttempt(caseCtx, item, attempt);
        attempts.push(record);
        const mark = record.verdict === 'pass' ? '✓' : '✗';
        console.log(
          `  ${mark} #${item.id} 第 ${attempt} 次（${(record.elapsedMs / 1000).toFixed(1)}s，` +
            `read ${record.reads.calls} 次${record.readFixture ? '·读到夹具' : ''}）` +
            (record.verdict === 'pass' ? '' : `：${record.reason ?? '失败'}`),
        );
        if (record.verdict === 'pass') break;
        if (!options.retry || attempt >= 2) break;
      }
      const last = attempts[attempts.length - 1];
      results.push({
        case: item,
        verdict: last.verdict,
        reason:
          last.verdict === 'fail' && isToolCase(item) && item.blockedBy
            ? `${last.reason ?? '失败'}（已知阻塞：${item.blockedBy}）`
            : last.reason,
        attempts,
        elapsedMs: Date.now() - caseStarted,
      });
    }

    // 让在飞的轮次收尾再停，免得 stop 撞上回执唤醒。
    await sleep(400);
    const prompt = await (async () => {
      // 顺带记一笔注入长度：降级会丢标题，那会让「没读就答错」变成「没标题可读」。
      const { AgentsPromptCache } = await import('../src/domain/agents-md.js');
      return new AgentsPromptCache().promptFor(promptSampleDir ?? scratch.workspace);
    })();
    await stopPlatform(platform);
    platform = undefined;

    const file = writeResult(options, config, results, {
      injectedChars: prompt?.totalChars,
      degraded: prompt?.degraded,
    });
    printSummary(results, config, file, options);
    // 退出码只看 blocking 档（D217）：observational 红是趋势，不属于门禁。
    return gateExitCode(tierRows(results));
  } finally {
    await stopPlatform(platform);
    fs.rmSync(scratch.root, { recursive: true, force: true });
  }
}

main()
  .then((code) => {
    process.exitCode = code;
    // 平台停了但可能还有句柄（sqlite / 定时器）：给两秒自然退出，退不掉再强制。
    setTimeout(() => process.exit(code), 2000).unref();
  })
  .catch((error) => {
    console.error(`\n✗ prompt:eval 跑挂了：${error instanceof Error ? error.stack : String(error)}`);
    process.exit(2);
  });
