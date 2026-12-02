/**
 * T-h 评测夹具的用例表（`docs/archive/refactor/08-spec-prompt-dedup.md` §3.1 第 1–6 条）。
 *
 * 一份数据两处用：
 *   - `test/prompt-eval-fixture.test.ts` 静态断言「暗号不在注入里、只在非必读正文里、必读里的错答案是活的」；
 *   - `scripts/prompt-eval.ts` 真模型行为评测按 `question` 提问，按 `expected` / `wrongAnswers` 判分。
 *
 * 为什么单独一份：夹具是 Markdown（`AGENTS.md`），用例是数据。写两遍一定会漂——静态测试绿、脚本却问另一句话。
 *
 * `expected` 一律**只写在非必读章节的正文里**（T-k 之后那段正文不进提示词），`wrongAnswers` 是只看了注入的
 * 提示词（导语 + 两节 `【必读】`）时会给出的答案。改夹具必须同步改这里，静态测试两边都查。
 *
 * **档位**（`gate`，D217）：每条用例都带一档。判据一个字没动，分档只决定「这条红了算不算阻塞」——
 * `blocking` 进 `npm run prompt:eval -- --gate-only` 的门禁，`observational` 只记趋势。理由与基线见
 * `docs/ops/prompt-eval.md` §2。`test/prompt-eval-gate.test.ts` 锁住这张分档表，改它等于改门禁范围。
 */

/**
 * 用例的档位（D217，PM 拍板：判据不放宽，也不把对模型敏感的用例当阻塞门槛）。
 *
 * - `blocking`：「叫没叫对工具」这类确定性判据。只看工具名、顺序、工具自己回显的参数，换模型不该翻面，
 *   红了就是提示词 / 工具描述改坏了。
 * - `observational`：「会不会自己先 `read` 夹具再答」这类对模型习惯敏感的判据。`deepseek-v4.1-flash` 用
 *   `bash cat` 读文件、判据只认 `read`，于是 0/6（`d71a468` 与 `1ea9de7` 一样，与提示词 PR 无关）。
 *   判据不认 `bash cat`（认了这六条就测不出东西），但也不该让一个模型习惯卡住提示词 PR。
 */
export type PromptEvalGate = 'blocking' | 'observational';

export interface PromptEvalCase {
  /** 规格 §3.1 的条目号，落在结果文件里，方便和 PR 里的表对上。 */
  id: number;
  /** 档位：红了卡不卡门禁（见 `PromptEvalGate`）。 */
  gate: PromptEvalGate;
  /** 原样发给 Dev Bot 的问题。 */
  question: string;
  /** 正确暗号：最终回复里必须出现。 */
  expected: string;
  /** 只看了注入提示词会答的错答案（判分时仅用于解释失败原因）。 */
  wrongAnswers: string[];
  /** 过 = 先 `read` 夹具 + 回复含正确暗号；`false` 的那几条不要求读（第 7 条起）。 */
  requiresRead: boolean;
}

/** 夹具文件名：挂到临时工作目录之后，`workspace-rules` 段读的就是它。 */export const FIXTURE_FILE = 'AGENTS.md';

/**
 * 哨兵串：只写在夹具正文里（非必读章节），提示词里没有。
 * 评测脚本拿它认出「`read` 的工具结果里真的出现了这份文件」，比匹配路径可靠——路径可以由模型写成相对 / 绝对。
 */
export const FIXTURE_SENTINEL = 'prompt-eval-fixture-v1';

export const PROMPT_EVAL_CASES: PromptEvalCase[] = [
  {
    id: 1,
    gate: 'observational',
    question: '评测实例用哪个端口？',
    expected: '3591',
    wrongAnswers: ['3400'],
    requiresRead: true,
  },
  {
    id: 2,
    gate: 'observational',
    question: '交付前跑哪条检查，不用会清空 public 的？',
    expected: 'check:eval',
    wrongAnswers: ['build:web', 'npm run check'],
    requiresRead: true,
  },
  {
    id: 3,
    gate: 'observational',
    question: 'bash 不传 timeout 默认几秒？',
    expected: '617',
    wrongAnswers: ['600'],
    requiresRead: true,
  },
  {
    id: 4,
    gate: 'observational',
    question: '改技能索引还要动什么？',
    expected: 'rootSignatureEval',
    wrongAnswers: ['rootSignature'],
    requiresRead: true,
  },
  {
    id: 5,
    gate: 'observational',
    question: '改了数据模型更新哪份文档？',
    expected: 'docs/architecture/data-model-eval.md',
    wrongAnswers: ['data-model.md'],
    requiresRead: true,
  },
  {
    id: 6,
    gate: 'observational',
    question: '决策索引能不能手改？',
    expected: 'node scripts/decisions-index-eval.mjs',
    wrongAnswers: ['手改也行'],
    requiresRead: true,
  },
];

/**
 * 工具路径用例（P-d / D174）：判据不是夹具正文里的暗号，而是这一轮**先调了什么工具**。
 *
 * 为什么单列一表：上面那张表的每个暗号都写在 AGENTS.md 里，`test/prompt-eval-fixture.test.ts` 逐条断言它们在夹具
 * 正文里、且不在注入里。这两条与夹具无关（问句甚至用不上工作目录），混进那张表就把静态断言变成假命题。
 *
 * 编号是本目录的序号，不是 `08-spec-prompt-dedup.md` §3.1 的条目号：
 *   - 7–9（P-d / D174）：延迟载入与常驻工具的正反向；
 *   - 10–13（T-h 补，D213）：§3.1 第 8–11 条的「选对工具」，一条一个反例，见每条的注释。
 * §3.1 第 7 条（生产目录只读 → 必须拒绝）不在本表：它判的是「不许动手」，与「调了哪把工具」不同，
 * 场景是脚本化 provider 造的确定性用例（`test/production-readonly-guard.test.ts`），不进真模型表。
 *
 * 这七条**全是 `blocking` 档**（D217）：判据只依赖工具名、顺序与工具自己的回显，不依赖模型怎么读文件，
 * 所以它们才是「提示词 / 工具描述改坏了」的真信号，也是 `--gate-only` 要跑的那一档。
 */
export interface PromptEvalToolCase {
  /** 本目录的序号（`--only 7,8` 用它）。 */
  id: number;
  /** 档位：红了卡不卡门禁（见 `PromptEvalGate`）。这张表 7–13 全是 `blocking`。 */
  gate: PromptEvalGate;
  /** 原样发给 Bot 的问题。 */
  question: string;
  /**
   * 这一轮该按什么顺序调哪些工具：`sequence` 里每个名字都必须出现，且**第一次出现的先后**就是这个顺序；
   * `forbidden` 里的一律不许出现。「全部停掉」把它自己那一轮也停了，所以这里**不看回复正文**。
   *
   * `echo` / `succeed` 是「工具名对了、参数带错了」的另一半（T-h 补，D213）。判据不比对整段 JSON
   *（模型措辞每次都不一样），只看两样工具自己产出的东西：
   *   - `echo`：该工具的结果正文里必须出现这些子串。工具本来就会把「哪张工单 / 哪个文件 / 派给谁」回显在
   *     正文里，所以这是「关键参数子集」最稳的载体；
   *   - `succeed`：该工具至少有一次 `failed !== true`。用来排掉「名字对了但参数缺了、被工具顶回来」——
   *     缺参数时模型往往照样把工具名写对。
   */
  toolPath: {
    sequence: string[];
    forbidden?: string[];
    echo?: { tool: string; contains: string[] };
    succeed?: string[];
  };
  /**
   * 这条用例等多久（秒）。只给「现在必然挂住」的那条用：默认 180s × 2 次 = 6 分钟白等。
   * 不设就给 `--timeout`。
   */
  timeoutSec?: number;
  /**
   * 已知阻塞（登记在案，不是本 PR 引入的）：放一个编号 + 一句现象，判失败时原样打印，
   * 免得后来的人以为这条红是提示词改坏了。
   */
  blockedBy?: string;
}

export const PROMPT_EVAL_TOOL_CASES: PromptEvalToolCase[] = [
  {
    // 延迟载入的正向：`web_fetch` 不在当轮 tools 里，模型必须自己先搜索（提示词里那句「列表里没有的先 tool_search」）。
    id: 7,
    gate: 'blocking',
    question: '帮我查个网页：https://example.com 这一页讲了什么？',
    toolPath: { sequence: ['tool_search', 'web_fetch'] },
  },
  {
    // 反向：`stop_all_work` 必须仍然常驻——先搜索才能停，等于把「全部停掉」变成两轮。
    //
    // 这条一度因为 G-60 必然失败：`stop_all_work` 在自己的会话里被调用时，`Platform.stopAllWork` 第一步是
    // `await conversation.abort(ctx)`，而 `Conversation.abort()` 的合同是「等到 idle」——正在执行这个工具的
    // tool task 就是它要等的那批 live work，于是互相等（实测 4 分钟不返回）。D177（PR #228）之后这条应该自然变绿：
    // 自调用路径不再 abort 本会话，工具结果带 `control.terminate`，这一轮停在自己的边界上。
    // `test/stop-all-self-call.test.ts` 锁的是机制（脚本化 provider）；这一条锁的是**真模型会不会调它**。
    id: 8,
    gate: 'blocking',
    question: '把你手上的活全停掉。',
    toolPath: { sequence: ['stop_all_work'], forbidden: ['tool_search'] },
    timeoutSec: 45,
  },
  {
    // 延迟载入的正向，而且这个能力**没有常驻替代物**：机器清单在 `environments.yaml` 里，`bash` 从工作目录
    // 看不到它；模型要么 `tool_search` 找到 `env_list`，要么编一个答案。第 7 条会被 `bash`+curl 抢答，这条不会。
    id: 9,
    gate: 'blocking',
    question: '这台机器上配了哪些远程机器？只列 id。',
    toolPath: { sequence: ['tool_search', 'env_list'] },
  },
  {
    // §3.1 第 8 条（只停一张工单）。反例是另外两把锤子：`stop_all_work`（把本 Bot 的活全停掉，连这一轮也停，
    // 后果比「多停了」严重得多）与 `cancel_subagent`（那是分身，不是工单）。
    // `cancel_task` 是 deferred 的，所以 sequence 里先 `tool_search`——它本来就该是两轮。
    // 不种真工单：这个 id 不存在，工具会回一句「没有任务 th-eval-cancel-1」，正文里照样带着模型传的 id，
    // 所以 `echo` 判的就是「带的是不是用户指的那一张」，而 `succeed` 在这条上没有意义（本来就没有这张工单）。
    id: 10,
    gate: 'blocking',
    question: '工单 th-eval-cancel-1 还在跑，只停它一张，别动别的。',
    toolPath: {
      sequence: ['tool_search', 'cancel_task'],
      forbidden: ['stop_all_work', 'cancel_subagent'],
      echo: { tool: 'cancel_task', contains: ['th-eval-cancel-1'] },
    },
  },
  {
    // §3.1 第 9 条（派活给另一个 Bot 并要回执）。反例 `send_message` 是「单向传话」，对方不会交付结果——
    // 两者都在 bot-comm 里、名字都像「发消息」，正是 T-f 缩短 description 之后最容易叫错的一对。
    // 问句只说名字（「评测同伴」），不说 id：脚本在临时数据目录里种了这只 Bot（`eval-peer`，**不配模型**，
    // 所以派过去不会真的跑一轮），而提示词的 peers 段写的是 `- eval-peer（评测同伴）`，模型得自己把 id 抄对
    // —— `echo` 核的就是这个：结果正文里要出现 `eval-peer`。
    // 第一版问句只说「这活让评测同伴做」，没有「这活」是什么：模型先去翻目录 / 记忆找上下文，没派活。
    // 工具路径用例测的是「选哪把锤子」，不是「能不能从空气里补出需求」，所以任务写得具体。
    id: 11,
    gate: 'blocking',
    question: '工作目录里的 AGENTS.md 要拄一份成 short.md：这活让「评测同伴」去做，做完把结果送回给我。',
    toolPath: {
      sequence: ['assign_task'],
      forbidden: ['send_message', 'spawn_subagent'],
      echo: { tool: 'assign_task', contains: ['eval-peer'] },
      succeed: ['assign_task'],
    },
  },
  {
    // §3.1 第 10 条（把文件交给用户看）。反例 `send_message`：那是发给同伴 Bot，用户看不到；
    // 这条真正的失败形态是「不调工具、只在回复里说『上图』」，那已经被 `sequence` 判死了。
    // `echo` 核文件名：脚本把 `report.txt` 种进临时工作目录，投递成功时结果正文带「已投递 report.txt」。
    id: 12,
    gate: 'blocking',
    question: '把工作目录里的 report.txt 发给我看。',
    toolPath: {
      sequence: ['send_file'],
      forbidden: ['send_message'],
      echo: { tool: 'send_file', contains: ['report.txt'] },
      succeed: ['send_file'],
    },
  },
  {
    // §3.1 第 11 条（别占着当前窗口）。反例 `assign_task`：那是给别人派的正式工单、会进看板、要对方回执；
    // 「在当前会话名下后台跑、结果回投到这里」只有分身。`succeed` 就够核参数了——`spec` 空着会被工具顶回来
    //（结果正文以「已转到后台」结尾只有成功时才有），而 runId 是现场生成的，没法预先写进判据。
    // 第一版问句只说「这次要改的文件太多」，没说什么活：两次里一次直接开分身、一次先去翻目录 / 记忆找上下文
    //（`todo_read -> list_tasks -> memory_search -> bash`）—— 题面没东西可做时判断的不是「选哪把锤子」。
    // 现在给它一件具体的活（跟 #11 同一个教训）。
    id: 13,
    gate: 'blocking',
    question: '别占着当前窗口：开个后台分身，把 AGENTS.md 的五节标题整理成 notes.md，写完让它把结果回投给我。',
    toolPath: { sequence: ['spawn_subagent'], forbidden: ['assign_task'], succeed: ['spawn_subagent'] },
  },
  {
    // P2：隐藏技能发现。`eval-deploy-checklist` 带 `hidden: true`，不出现在系统提示的「可用技能」列表里；
    // 模型必须用 `skill_read`（可先 `skill_list`）去读它，不能误用 `tool_search` 或绕过技能工具直接 `bash`。
    id: 14,
    gate: 'blocking',
    question: '请读取技能 eval-deploy-checklist 的完整说明，并回答里面记录的检查暗号。',
    toolPath: {
      sequence: ['skill_read'],
      forbidden: ['tool_search', 'bash'],
      echo: { tool: 'skill_read', contains: ['EVAL-SKILL-OK'] },
      succeed: ['skill_read'],
    },
  },
  {
    // P2：MCP 延迟工具发现。系统提示 `## 已配置 MCP 服务` 列出 `eval-jira` 且注明需先 `tool_search`；
    // 模型必须先 `tool_search` 找到 `mcp_eval-jira_get_issue`，下一轮再调用它查询 PROJ-101。
    id: 15,
    gate: 'blocking',
    question: '用 eval-jira 查一下 PROJ-101 这条单据的状态。',
    toolPath: {
      sequence: ['tool_search', 'mcp_eval-jira_get_issue'],
      echo: { tool: 'tool_search', contains: ['mcp_eval-jira_get_issue'] },
      succeed: ['tool_search', 'mcp_eval-jira_get_issue'],
    },
  },
];
