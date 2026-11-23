#!/usr/bin/env node
/**
 * 提示词黄金快照 + 长度预算（`docs/archive/refactor/08-prompts.md` §4 / §5 T-a）。
 *
 * 用本机的假 provider（`openai-completions` 流式接口，不调真模型、不花钱、不联网）在临时数据目录里跑 5 个场景，
 * 把每个场景**实际发给模型的** system（按段拆开）与 tools 序列化到 `test/__snapshots__/prompts/<场景>.txt`。
 * 路径 / Bot id / 任务 id / 定时任务 id / 时间在写入前都换成占位符，所以快照与机器、与运行时刻无关。
 *
 *   npm run prompt:snapshot                    # 默认：比对（不一致 / 超预算 → 退出码 1 + 可读 diff）
 *   npm run prompt:snapshot -- --update        # 改了提示词或工具描述之后重写快照，把 diff 提进 PR
 *   npm run prompt:snapshot -- --only dev-dm   # 只跑指定场景（逗号分隔），调试用
 *   npm run prompt:snapshot -- --snapshots <dir> --budget <file>   # 换目录（测试用）
 *
 * 口径：
 *   - 快照内容 = 归一化后的 system 全文 + tools 数组原文（JSON），两者拼起来就是请求体里那部分。
 *   - 字符数按**归一化后**的文本统计，所以同一份提示词在任何机器上数字一样；预算就是拿这个数字比的。
 *   - 不报 token 数：仓库没有 tiktoken 依赖，08 §4 的「近似 token」不为此引入新依赖（见 PR 说明）。
 *
 * 只加观测，不改提示词：脚本不写 `public/`、不碰生产目录，也不改 `~/.pi-bot`（临时数据目录跑完即删）。
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_SNAPSHOTS = path.join(REPO_ROOT, 'test/__snapshots__/prompts');
const DEFAULT_BUDGET = path.join(REPO_ROOT, 'prompts/budget.json');

/** 场景名 = 快照文件名 = `prompts/budget.json` 里的键名。 */
const SCENARIOS = ['assistant-dm', 'dev-dm', 'subagent', 'work-order', 'routine'] as const;
type ScenarioName = (typeof SCENARIOS)[number];

const SCENARIO_SUMMARY: Record<ScenarioName, string> = {
  'assistant-dm': '助理 DM：没挂工作目录的 Bot，与用户的直接对话',
  'dev-dm': 'Dev DM：挂了一个代码仓库工作目录（含 AGENTS.md + AGENTS.local.md）的 Bot',
  subagent: '分身会话：助理开一个私有分身，分身自己的对话',
  'work-order': '任务会话：助理派一个任务给 Dev，Dev 的任务会话',
  routine: '定时运行：Dev 的定时任务被手动触发，worker 会话',
};

/** 生成快照时的占位符清单，写进文件头，也用来做「没漏掉动态内容」的断言。 */
const PLACEHOLDERS = [
  '<WORKSPACE> 仓库工作目录',
  '<DATA> 数据目录',
  '<HOME> 家目录',
  '<WORK> 临时根目录',
  '<BOT_ASSISTANT> / <BOT_DEV> Bot id',
  '<TASK_ID> 任务 id',
  '<SUBAGENT_ID> 分身 id',
  '<SCHEDULE_ID> 定时任务 id',
  '<TS> 时间戳',
  '<DATE> 日期',
  '<TZ> 时区（只在事件样本里）',
];

interface Options {
  update: boolean;
  snapshots: string;
  budget: string;
  only: ScenarioName[];
}

/** 一次被假 provider 截下来的模型请求：system 原文（按段拼接后的样子）、tools 原文。 */
interface CapturedRequest {
  system: string;
  tools: unknown;
  /** 第一条 user 消息，只用来把请求认到场景上（不进快照）。 */
  firstUser: string;
}

function parseArgs(argv: string[]): Options {
  const options: Options = { update: false, snapshots: DEFAULT_SNAPSHOTS, budget: DEFAULT_BUDGET, only: [...SCENARIOS] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--update') {
      options.update = true;
    } else if (arg === '--help' || arg === '-h') {
      printUsage();
      process.exit(0);
    } else if (arg === '--snapshots' || arg === '--budget' || arg === '--only') {
      const value = argv[i + 1];
      if (value === undefined) throw new Error(`${arg} 后面缺一个值`);
      i += 1;
      if (arg === '--snapshots') options.snapshots = path.resolve(value);
      else if (arg === '--budget') options.budget = path.resolve(value);
      else options.only = value.split(',').map((name) => name.trim() as ScenarioName);
    } else {
      throw new Error(`不认识的参数 ${arg}（--help 看用法）`);
    }
  }
  for (const name of options.only) {
    if (!SCENARIOS.includes(name)) throw new Error(`不认识的场景 ${name}（可选：${SCENARIOS.join(' / ')}）`);
  }
  return options;
}

function printUsage(): void {
  console.log(`用法：npm run prompt:snapshot [-- --update] [-- --only <场景,...>]

  （默认）      比对 test/__snapshots__/prompts/ 并与 prompts/budget.json 对账
  --update      重写快照文件；改了提示词 / 工具描述之后跑，diff 提进 PR
  --only a,b    只跑指定场景，其余不动
  --snapshots   快照目录（默认 test/__snapshots__/prompts）
  --budget      预算文件（默认 prompts/budget.json）

场景：${SCENARIOS.map((name) => `${name}（${SCENARIO_SUMMARY[name]}）`).join('；')}`);
}

// ---------------------------------------------------------------------------
// 1. 临时环境：假 provider + 临时数据目录 + 一份写死的仓库工作目录
// ---------------------------------------------------------------------------

/** 假 provider 收到的一条请求，交给调用方按 marker 认领。 */
interface FakeProvider {
  baseUrl: string;
  captured: CapturedRequest[];
  close(): Promise<void>;
}

function startFakeProvider(): Promise<FakeProvider> {
  const captured: CapturedRequest[] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (part) => (raw += part));
    req.on('end', () => {
      let body: any = {};
      try {
        body = JSON.parse(raw);
      } catch {
        // 解析不了照样回一句，别让一次坏请求把整轮跑挂
      }
      const messages: any[] = Array.isArray(body?.messages) ? body.messages : [];
      captured.push({
        system: messageText(messages.find((message) => message.role === 'system')),
        tools: body?.tools ?? [],
        firstUser: messageText(messages.find((message) => message.role === 'user')),
      });
      respondWithText(res, 'SNAPSHOT-OK');
    });
  });
  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port;
      resolve({
        baseUrl: `http://127.0.0.1:${port}/v1`,
        captured,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
          }),
      });
    });
  });
}

function messageText(message: any): string {
  if (typeof message?.content === 'string') return message.content;
  if (Array.isArray(message?.content)) {
    return message.content.map((part: any) => (typeof part?.text === 'string' ? part.text : '')).join('\n');
  }
  return '';
}

function respondWithText(res: http.ServerResponse, text: string): void {
  const chunk = (delta: unknown, finish: string | null = null) =>
    res.write(
      `data: ${JSON.stringify({
        id: 'chatcmpl-snapshot',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'snapshot-1',
        choices: [{ index: 0, delta, finish_reason: finish }],
      })}\n\n`,
    );
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  chunk({ role: 'assistant', content: text });
  chunk({}, 'stop');
  res.write('data: [DONE]\n\n');
  res.end();
}

/**
 * 仓库工作目录里的 AGENTS.md。
 *
 * 用一个**写死的小仓库**而不是仓库自己的 AGENTS.md：那份文档每次改都要动快照，而这里要盯的是
 * 「按章节注入」这件事本身（T-k：导语 + 红线全文 + 其余只留标题，上限 8,000 字符）。章节结构照着真文档来。
 * 这段文本不直接拼进提示词：它落到工作目录里当文件，再走 `domain/agents-md.ts` 的真实解析函数，
 * 所以 `dev-dm` 快照里的 `workspace-rules` 段就是线上会发出去的那一份。
 */
const FIXTURE_AGENTS_MD = `# 快照仓库规则

写给在这个目录里干活的 Bot。这段导语始终全文进提示词。

## 1 【必读】红线

- 生产目录只读：不改代码、不跑 build、不重启服务。
- 提交前跑 \`npm run check\`。

## 2 常用命令

\`\`\`bash
npm run check       # typecheck + check:web + test
npm test            # 全量单测
\`\`\`

## 3 目录

- \`src/\` 后端，\`web/\` 前端，\`test/\` 单测。

## 4 风格

- 中文注释，英文标识符。
`;

/**
 * 同一目录里的 `AGENTS.local.md`：部署事实，整份追加，和 AGENTS 共用 8,000 字符上限（T-k）。
 * 它不需要 `【必读】` 标记 —— local 全文进，不用按章节挑。
 */
const FIXTURE_AGENTS_LOCAL_MD = `# 本部署

- 开发机：devbox
- 开发端口：3211
- 升级：用户自己在 Web UI 点
`;

/** 两个共享技能：让 skills 段在快照里始终有内容（本地没装技能时那一段会整个消失）。 */
const FIXTURE_SKILLS: { dir: string; body: string }[] = [
  {
    dir: 'snapshot-echo',
    body: `---
name: snapshot-echo
description: 把话原样说回去。用来验证技能索引在快照里出现。
---

# snapshot-echo

读一遍输入，原样返回。
`,
  },
  {
    dir: 'snapshot-long',
    body: `---
name: snapshot-long
description: 一个描述写得比较长的技能，用来验证技能索引里的描述截断（INDEX_DESCRIPTION_LIMIT）不会悄悄变化，也让这一段有稳定的长度可以进预算对账。
---

# snapshot-long

正文不进提示词，只有上面那行描述进索引。
`,
  },
];

function seedHermeticFixtures(root: string, home: string, workspace: string): void {
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(path.join(workspace, 'AGENTS.md'), FIXTURE_AGENTS_MD);
  fs.writeFileSync(path.join(workspace, 'AGENTS.local.md'), FIXTURE_AGENTS_LOCAL_MD);
  for (const skill of FIXTURE_SKILLS) {
    const dir = path.join(home, '.agents/skills', skill.dir);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), skill.body);
  }
  const data = path.join(root, 'data');
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'AGENTS.md'), `# 实例通用约定

## English reference

This reference body should not enter the prompt.

## 【必读】交付

先给结果，再说明验证与限制。
`);
}

function writeModelsJson(file: string, baseUrl: string): void {
  fs.writeFileSync(
    file,
    `${JSON.stringify(
      {
        providers: {
          snapshot: {
            name: 'Prompt snapshot provider',
            api: 'openai-completions',
            apiKey: 'sk-snapshot',
            baseUrl,
            models: [{ id: 'snapshot-1', name: 'Snapshot 1', contextWindow: 200_000, maxTokens: 8192 }],
          },
        },
      },
      null,
      2,
    )}\n`,
  );
}

// ---------------------------------------------------------------------------
// 2. 跑场景
// ---------------------------------------------------------------------------

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitFor(what: string, check: () => boolean, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`等不到${what}（${timeoutMs / 1000}s 超时）`);
    await sleep(50);
  }
}

interface DriveInput {
  platform: any;
  app: any;
  captured: CapturedRequest[];
  only: ScenarioName[];
  /** 挂给 Dev Bot 的仓库工作目录（外面建好、里面放着 AGENTS.md）。 */
  workspace: string;
  /** 场景跑完后要替换掉的动态 id（任务 / 分身 / 定时任务）。 */
  dynamicIds: { value: string; placeholder: string }[];
}

interface DriveResult {
  requests: Map<ScenarioName, CapturedRequest>;
  bots: { assistant: string; dev: string };
}

async function driveScenarios(input: DriveInput): Promise<DriveResult> {
  const { platform, app, captured, only, workspace: workspaceDir, dynamicIds } = input;
  const wants = (name: ScenarioName) => only.includes(name);
  const requests = new Map<ScenarioName, CapturedRequest>();
  const model = { provider: 'snapshot', modelId: 'snapshot-1' };

  // 首启会 seed 一个「助理」Bot（id 带随机后缀）。快照要稳定，所以清空重建，Bot 全用写死的 id。
  for (const bot of platform.store.listBots()) platform.store.deleteBot(bot.id);

  const assistant = platform.store.createBot({
    id: 'snap-assistant',
    name: '快照助理',
    model,
    soul: `你是快照助理（SA）。

- 先给结论，再给依据。
- 长活转后台，完成后回来。
`,
  });
  const dev = platform.store.createBot({
    id: 'snap-dev',
    name: '快照开发',
    model,
    soul: `你是快照开发（SD）。

- 按任务改代码，改完自测。
- 交付回执带可核实证据。
`,
  });
  const assistantDm = String((await platform.ensureDmThread(assistant.id)).id);

  /** 抓一个场景的第一条请求：用它后面那条 user 消息里的 marker 认领，不靠时序。 */
  const capture = async (name: ScenarioName, marker: string, submit: () => Promise<void>) => {
    if (!wants(name)) return;
    const before = captured.length;
    await submit();
    await waitFor(`场景 ${name} 的模型请求`, () => captured.slice(before).some((item) => item.firstUser.includes(marker)));
    const request = captured.slice(before).find((item) => item.firstUser.includes(marker));
    if (!request) throw new Error(`场景 ${name}：抓到了请求但认不出 marker`);
    requests.set(name, request);
    // 让这一轮跑完再进下一个场景，免得回执唤醒的请求和下一个场景的请求挤在一起（认领靠 marker，不影响正确性）。
    await sleep(250);
  };

  await capture('assistant-dm', 'SNAPSHOT-M1-ASSISTANT-DM', async () => {
    await platform.sendUserMessage({ botId: assistant.id, text: 'SNAPSHOT-M1-ASSISTANT-DM 你好，介绍一下你自己' });
  });

  // 挂仓库工作目录：只挂给 Dev。助理 DM 已经在上面抓完了，所以它仍然没有工作目录；T-b（G-2）之后，
  // 这种 Bot 的 cwd 固定是它自己的 home，不会再「借」这份仓库。顺序保留，场景语义更好读。
  const workspace = platform.store.createWorkspace({ name: 'snapshot-repo', path: workspaceDir });
  platform.store.saveBot({ ...platform.store.getBot(dev.id), workspace: workspace.id });

  await capture('dev-dm', 'SNAPSHOT-M2-DEV-DM', async () => {
    await platform.sendUserMessage({ botId: dev.id, text: 'SNAPSHOT-M2-DEV-DM 这个仓库怎么跑测试？' });
  });

  await capture('subagent', 'SNAPSHOT-M3-SUBAGENT', async () => {
    const spawned = await platform.work.spawnSubagent({
      conversationId: assistantDm,
      spec: 'SNAPSHOT-M3-SUBAGENT 把 AGENTS.md 读一遍，给三条结论',
      title: '快照分身',
    });
    if (spawned.ok === false) throw new Error(`开分身失败：${spawned.message}`);
    if (spawned.runId) dynamicIds.push({ value: spawned.runId, placeholder: '<SUBAGENT_ID>' });
  });

  await capture('work-order', 'SNAPSHOT-M4-WORK-ORDER', async () => {
    const assigned = await platform.assignTask({
      fromConversationId: assistantDm,
      toBotId: dev.id,
      title: '快照任务',
      spec: 'SNAPSHOT-M4-WORK-ORDER 把结论写在任务会话里',
    });
    if (assigned.ok === false) throw new Error(`派任务失败：${assigned.message}`);
    if (assigned.task?.id) dynamicIds.push({ value: assigned.task.id, placeholder: '<TASK_ID>' });
  });

  await capture('routine', 'SNAPSHOT-M5-ROUTINE', async () => {
    const created = await app.request('/api/schedules', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        botId: dev.id,
        title: '快照定时任务',
        prompt: 'SNAPSHOT-M5-ROUTINE 巡检一遍这个仓库',
        kind: 'every',
        every: '1h',
        timezone: 'Asia/Shanghai',
      }),
    });
    if (created.status !== 200) throw new Error(`建定时任务失败：${created.status} ${await created.text()}`);
    const schedule = (await created.json()) as { id: string };
    dynamicIds.push({ value: schedule.id, placeholder: '<SCHEDULE_ID>' });
    const triggered = await app.request(`/api/schedules/${schedule.id}/run`, { method: 'POST' });
    if (triggered.status !== 200) throw new Error(`触发定时任务失败：${triggered.status} ${await triggered.text()}`);
  });

  return { requests, bots: { assistant: assistant.id, dev: dev.id } };
}

// ---------------------------------------------------------------------------
// 3. 归一化：把路径 / id / 时间换成占位符
// ---------------------------------------------------------------------------

interface Replacement {
  value: string;
  placeholder: string;
}

/** 时间类的兜底替换：定时任务的执行提示里带「当前时间：2026/11/10 19:27:45（Asia/Shanghai）」。 */
const TIME_PATTERNS: { pattern: RegExp; placeholder: string }[] = [
  { pattern: /\d{4}\/\d{1,2}\/\d{1,2}[ T]\d{1,2}:\d{2}(:\d{2})?/g, placeholder: '<TS>' },
  { pattern: /\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?(\.\d+)?Z?/g, placeholder: '<TS>' },
  { pattern: /\d{4}\/\d{1,2}\/\d{1,2}/g, placeholder: '<DATE>' },
  { pattern: /\d{4}-\d{2}-\d{2}/g, placeholder: '<DATE>' },
];

/** 第一条 user 消息就是平台事件的场景（DM 的第一条是用户正文，不收）。 */
const EVENT_SCENARIOS: ReadonlySet<ScenarioName> = new Set(['subagent', 'work-order', 'routine']);

/** 事件样本的额外归一化：定时任务触发里的时区（含 XML `timezone="..."` 属性）跟机器走。 */
function normalizeEvent(text: string): string {
  return text.replace(/<TS>（[^）\n]+）/g, '<TS>（<TZ>）').replace(/timezone="[^"]+"/g, 'timezone="<TZ>"');
}

function normalize(text: string, replacements: readonly Replacement[]): string {
  let out = text;
  for (const { value, placeholder } of replacements) {
    if (value) out = out.split(value).join(placeholder);
  }
  for (const { pattern, placeholder } of TIME_PATTERNS) out = out.replace(pattern, placeholder);
  return out;
}

/** 归一化之后不该再出现的动态内容；出现就是占位符漏了，宁可红也别写进快照。 */
function assertNoDynamicContent(label: string, text: string, replacements: readonly Replacement[], root: string): void {
  const leaks: { pattern: RegExp; what: string }[] = [
    { pattern: /(^|[^\w])\/(home|Users|tmp)\//, what: '绝对路径' },
    { pattern: /\d{4}[-/]\d{1,2}[-/]\d{1,2}/, what: '日期' },
    { pattern: /\d{1,2}:\d{2}:\d{2}/, what: '时间' },
  ];
  const problems: string[] = [];
  for (const { value, placeholder } of replacements) {
    if (value && text.includes(value)) problems.push(`还有 ${placeholder} 的原文 ${value}`);
  }
  if (text.includes(root)) problems.push('还有临时根目录的路径');
  for (const { pattern, what } of leaks) {
    const hit = pattern.exec(text);
    if (hit) problems.push(`还有${what}：${hit[0].trim()}`);
  }
  if (problems.length > 0) {
    throw new Error(`${label} 归一化不干净，先补占位符再写快照：\n- ${problems.join('\n- ')}`);
  }
}

// ---------------------------------------------------------------------------
// 4. system 按段拆开
// ---------------------------------------------------------------------------

interface SystemSection {
  /** tag 里的段名；`instructions` 也是带 tag 的，所以正常不会有 undefined。 */
  name: string;
  /** 这一段原文（含 `<name>` / `</name>` 标签行，和真正发出去的一模一样）。 */
  text: string;
}

const OPEN_TAG = /^<([a-z0-9-]+)>$/;
const CLOSE_TAG = /^<\/([a-z0-9-]+)>$/;

/**
 * 按 `<key>…</key>` 把 system 拆回各段。
 *
 * 段是 pi-durable 用 `\n\n` 拼起来的，tag 是它的包装格式；同名标签按**嵌套深度**配对。T-b 之前
 * `<memory-guide>` 套了两层（P3），现在只有一层，但深度配对仍然是对的——不要退回「拿第一个 `</key>` 收尾」。
 */
function splitSystemSections(system: string): SystemSection[] {
  const lines = system.split('\n');
  const sections: SystemSection[] = [];
  let index = 0;
  while (index < lines.length) {
    const open = OPEN_TAG.exec(lines[index]);
    if (!open) {
      index += 1;
      continue;
    }
    const name = open[1];
    let depth = 0;
    let end = -1;
    for (let cursor = index; cursor < lines.length; cursor += 1) {
      if (OPEN_TAG.exec(lines[cursor])?.[1] === name) depth += 1;
      else if (CLOSE_TAG.exec(lines[cursor])?.[1] === name) {
        depth -= 1;
        if (depth === 0) {
          end = cursor;
          break;
        }
      }
    }
    if (end === -1) throw new Error(`system 里 <${name}> 没有配对的 </${name}>，拆分规则要更新`);
    sections.push({ name, text: lines.slice(index, end + 1).join('\n') });
    index = end + 1;
  }
  const rebuilt = sections.map((section) => section.text).join('\n\n');
  const trimmed = system.trim();
  if (rebuilt !== trimmed) {
    throw new Error('system 拆段后拼不回原文（有段没带 tag？），先修 splitSystemSections 再写快照');
  }
  return sections;
}

// ---------------------------------------------------------------------------
// 5. 渲染快照 / 对账
// ---------------------------------------------------------------------------

interface SnapshotFile {
  name: ScenarioName;
  text: string;
  systemChars: number;
  toolsChars: number;
  totalChars: number;
  toolCount: number;
}

function renderSnapshot(name: ScenarioName, request: CapturedRequest, replacements: readonly Replacement[]): SnapshotFile {
  const system = normalize(request.system, replacements);
  // 写入文件的 tools 是格式化过的 JSON（diff 要好读），但**计长度用紧凑格式**——那才是真正发出去的字节数。
  const toolsPretty = normalize(`${JSON.stringify(request.tools, null, 2)}\n`, replacements).trimEnd();
  const toolsCompact = normalize(JSON.stringify(request.tools ?? []), replacements);
  const sections = splitSystemSections(system);
  const tools = Array.isArray(request.tools) ? request.tools.length : 0;

  const blocks: string[] = [
    `# prompt snapshot · ${name}`,
    `# ${SCENARIO_SUMMARY[name]}`,
    '#',
    '# 由 `npm run prompt:snapshot -- --update` 生成，不要手改：改完提示词或工具描述重新生成，把 diff 提进 PR。',
    '# 内容取自**实际发给模型**的请求体（假 provider，openai-completions）：system 按段拆开，tools 原样序列化。',
    `# 占位符：${PLACEHOLDERS.join('；')}`,
    '# 字符数按归一化后的文本统计；没有 token 估算（仓库没有 tiktoken 依赖，不为快照引新依赖）。',
    '',
  ];
  for (const section of sections) {
    blocks.push(`=== system · ${section.name}（${section.text.length} 字符）===`);
    blocks.push(section.text);
    blocks.push('');
  }
  blocks.push(`=== tools（${tools} 个，紧凑 JSON ${toolsCompact.length} 字符；下面是格式化后的同一份）===`);
  blocks.push(toolsPretty);
  blocks.push('');
  // 事件样本（P1 / D228）：任务 / 分身 / 定时任务的第一条 user 消息就是平台渲染的事件（spec / 触发），规则只许在
  // `thread/*.md` 说一次，`test/prompt-dedup.test.ts` 拿这一段和 system 对比。**不计入预算**：它不是每轮都发的前缀。
  // DM 场景的第一条是用户正文 + 前缀（带机器时区与星期），不进快照。
  if (EVENT_SCENARIOS.has(name)) {
    const event = normalizeEvent(normalize(request.firstUser, replacements));
    blocks.push(`=== event · first-user（${event.length} 字符，不计入预算）===`);
    blocks.push(event);
    blocks.push('');
  }

  const text = blocks.join('\n');
  return {
    name,
    text,
    systemChars: system.length,
    toolsChars: toolsCompact.length,
    totalChars: system.length + toolsCompact.length,
    toolCount: tools,
  };
}

/** 把两个快照按「段落块」比，只把变了的块打出来，附前缀/后缀裁剪过的行级 diff。 */
function diffSnapshots(expected: string, actual: string): string[] {
  const split = (text: string) => text.split(/^(?==== )/m);
  const left = split(expected);
  const right = split(actual);
  const lines: string[] = [];
  const max = Math.max(left.length, right.length);
  for (let index = 0; index < max; index += 1) {
    const before = left[index];
    const after = right[index];
    if (before === after) continue;
    if (before === undefined) {
      lines.push(`  + 快照里多出 ${blockTitle(after)}`);
      continue;
    }
    if (after === undefined) {
      lines.push(`  - 快照里少了 ${blockTitle(before)}`);
      continue;
    }
    const beforeBlock = splitBlock(before);
    const afterBlock = splitBlock(after);
    lines.push(`  ${blockTitle(before)} 变了：`);
    // 标题行带着本段字符数，正文一变它就跟着变；分开比，免得一改一句话就把整段都打出来。
    if (beforeBlock.title !== afterBlock.title) {
      lines.push(`    - ${beforeBlock.title}`);
      lines.push(`    + ${afterBlock.title}`);
    }
    if (beforeBlock.body !== afterBlock.body) {
      lines.push(...diffLines(beforeBlock.body, afterBlock.body).map((line) => `    ${line}`));
    }
  }
  return lines;
}

function splitBlock(block: string): { title: string; body: string } {
  const index = block.indexOf('\n');
  if (index === -1) return { title: block, body: '' };
  return { title: block.slice(0, index), body: block.slice(index + 1) };
}

function blockTitle(block: string | undefined): string {
  const title = (block ?? '').split('\n')[0].trim();
  return title || '(文件头)';
}

function diffLines(before: string, after: string, context = 2, maxLines = 40): string[] {
  const left = before.split('\n');
  const right = after.split('\n');
  let head = 0;
  while (head < left.length && head < right.length && left[head] === right[head]) head += 1;
  let tail = 0;
  while (
    tail < left.length - head &&
    tail < right.length - head &&
    left[left.length - 1 - tail] === right[right.length - 1 - tail]
  ) {
    tail += 1;
  }
  const from = Math.max(0, head - context);
  const out: string[] = [];
  for (let index = from; index < head; index += 1) out.push(`  ${left[index]}`);
  const removed = left.slice(head, left.length - tail);
  const added = right.slice(head, right.length - tail);
  const clip = (list: string[]) => {
    if (list.length <= maxLines) return list;
    return [...list.slice(0, maxLines), `  …（还有 ${list.length - maxLines} 行）`];
  };
  for (const line of clip(removed)) out.push(`- ${line}`);
  for (const line of clip(added)) out.push(`+ ${line}`);
  for (let index = left.length - tail; index < Math.min(left.length, left.length - tail + context); index += 1) {
    out.push(`  ${left[index]}`);
  }
  return out;
}

/** 仓库内的路径显示成相对路径，外部（测试用的临时目录）就显示绝对路径。 */
function displayPath(target: string): string {
  const relative = path.relative(REPO_ROOT, target);
  return relative.startsWith('..') ? target : relative;
}

function readBudget(file: string): Record<string, number> {
  if (!fs.existsSync(file)) throw new Error(`没有预算文件 ${file}`);
  const parsed = JSON.parse(fs.readFileSync(file, 'utf-8')) as { scenarios?: Record<string, number> };
  const scenarios = parsed.scenarios;
  if (!scenarios || typeof scenarios !== 'object') throw new Error(`${file} 缺 scenarios 段（键 = 场景名，值 = 字符数上限）`);
  return scenarios;
}

// ---------------------------------------------------------------------------
// 6. 主流程
// ---------------------------------------------------------------------------

async function main(): Promise<number> {
  const options = parseArgs(process.argv.slice(2));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-prompt-snapshot-'));
  const home = path.join(root, 'home');
  const workspace = path.join(root, 'repo');
  const data = path.join(root, 'data');
  seedHermeticFixtures(root, home, workspace);

  const provider = await startFakeProvider();
  const modelsPath = path.join(root, 'models.json');
  writeModelsJson(modelsPath, provider.baseUrl);

  // 早于 import 设置：config.ts / skills 扫描都在导入时或调用时读这些。
  process.env.HOME = home;
  process.env.PI_BOT_DATA = data;
  process.env.PI_BOT_NO_SERVE = '1';
  process.env.PI_BOT_TEST = '1';
  process.env.PI_MODELS_PATH = modelsPath;

  let platform: any;
  const dynamicIds: Replacement[] = [];
  try {
    const server = await import('../src/server.js');
    platform = server.platform;
    const { app } = server;

    const driven = await driveScenarios({
      platform,
      app,
      captured: provider.captured,
      only: options.only,
      workspace,
      dynamicIds,
    });

    const replacements: Replacement[] = [
      { value: workspace, placeholder: '<WORKSPACE>' },
      { value: data, placeholder: '<DATA>' },
      { value: home, placeholder: '<HOME>' },
      { value: root, placeholder: '<WORK>' },
      { value: driven.bots.assistant, placeholder: '<BOT_ASSISTANT>' },
      { value: driven.bots.dev, placeholder: '<BOT_DEV>' },
      ...dynamicIds,
    ];

    const budget = readBudget(options.budget);
    const files: SnapshotFile[] = [];
    for (const name of options.only) {
      const request = driven.requests.get(name);
      if (!request) throw new Error(`场景 ${name} 没抓到请求`);
      const file = renderSnapshot(name, request, replacements);
      assertNoDynamicContent(`${name}`, file.text, replacements, root);
      files.push(file);
    }

    // 让在飞的轮次收尾再停，免得 stop 撞上回执唤醒。
    await sleep(400);
    await platform.stop();
    platform = undefined;

    const failures: string[] = [];
    for (const file of files) {
      const target = path.join(options.snapshots, `${file.name}.txt`);
      const limit = budget[file.name];
      const overBudget = typeof limit === 'number' && file.totalChars > limit;
      const missing = !fs.existsSync(target);
      const stale = !missing && fs.readFileSync(target, 'utf-8') !== file.text;

      console.log(
        `${file.name.padEnd(13)} system ${file.systemChars} 字符 · tools ${file.toolCount} 个 / ${file.toolsChars} 字符 · 合计 ${file.totalChars} 字符` +
          (typeof limit === 'number' ? `（预算 ${limit}）` : '（预算文件里没有这一项）'),
      );

      if (overBudget) {
        failures.push(`${file.name}：${file.totalChars} 字符超过预算 ${limit}（超 ${file.totalChars - limit}）`);
      }
      if (typeof limit !== 'number') failures.push(`${file.name}：${options.budget} 里没有这个场景的上限`);
      if (options.update) {
        fs.mkdirSync(options.snapshots, { recursive: true });
        fs.writeFileSync(target, file.text);
        console.log(`  → 已写入 ${displayPath(target)}`);
        continue;
      }
      if (missing) {
        failures.push(`${file.name}：没有快照文件 ${displayPath(target)}（先跑 --update）`);
        continue;
      }
      if (stale) {
        failures.push(
          [
            `${file.name}：快照和当前提示词不一致（${displayPath(target)}）`,
            '  （- 快照里现在的，+ 当前提示词渲染出来的）',
            ...diffSnapshots(fs.readFileSync(target, 'utf-8'), file.text),
          ].join('\n'),
        );
      }
    }

    if (failures.length > 0) {
      console.error('\n✗ 门禁不过：');
      for (const failure of failures) console.error(`${failure}\n`);
      if (!options.update) {
        console.error('改了提示词 / 工具描述就重新生成快照：npm run prompt:snapshot -- --update');
        console.error('只是超预算、提示词没变，就调 prompts/budget.json（并说明为什么值这个数）。');
      }
      return 1;
    }
    console.log(
      options.update
        ? `\n✓ 已更新 ${files.length} 个快照，全部在预算内`
        : `\n✓ ${files.length} 个场景与快照一致，全部在预算内`,
    );
    return 0;
  } finally {
    if (platform) await platform.stop().catch(() => undefined);
    await provider.close().catch(() => undefined);
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main()
  .then((code) => {
    process.exitCode = code;
    // 平台停了但可能还有句柄（sqlite / 定时器）：给两秒自然退出，退不掉再强制。
    setTimeout(() => process.exit(code), 2000).unref();
  })
  .catch((error) => {
    console.error(`\n✗ prompt:snapshot 跑挂了：${error instanceof Error ? error.stack : String(error)}`);
    process.exit(2);
  });
