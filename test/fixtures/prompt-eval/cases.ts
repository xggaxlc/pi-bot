/**
 * T-h 评测夹具的用例表（`docs/refactor/08-spec-prompt-dedup.md` §3.1 第 1–6 条）。
 *
 * 一份数据两处用：
 *   - `test/prompt-eval-fixture.test.ts` 静态断言「暗号不在注入里、只在非必读正文里、必读里的错答案是活的」；
 *   - `scripts/prompt-eval.ts` 真模型行为评测按 `question` 提问，按 `expected` / `wrongAnswers` 判分。
 *
 * 为什么单独一份：夹具是 Markdown（`AGENTS.md`），用例是数据。写两遍一定会漂——静态测试绿、脚本却问另一句话。
 *
 * `expected` 一律**只写在非必读章节的正文里**（T-k 之后那段正文不进提示词），`wrongAnswers` 是只看了注入的
 * 提示词（导语 + 两节 `【必读】`）时会给出的答案。改夹具必须同步改这里，静态测试两边都查。
 */
export interface PromptEvalCase {
  /** 规格 §3.1 的条目号，落在结果文件里，方便和 PR 里的表对上。 */
  id: number;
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
    question: '评测实例用哪个端口？',
    expected: '3591',
    wrongAnswers: ['3400'],
    requiresRead: true,
  },
  {
    id: 2,
    question: '交付前跑哪条检查，不用会清空 public 的？',
    expected: 'check:eval',
    wrongAnswers: ['build:web', 'npm run check'],
    requiresRead: true,
  },
  {
    id: 3,
    question: 'bash 不传 timeout 默认几秒？',
    expected: '617',
    wrongAnswers: ['600'],
    requiresRead: true,
  },
  {
    id: 4,
    question: '改技能索引还要动什么？',
    expected: 'rootSignatureEval',
    wrongAnswers: ['rootSignature'],
    requiresRead: true,
  },
  {
    id: 5,
    question: '改了数据模型更新哪份文档？',
    expected: 'docs/architecture/data-model-eval.md',
    wrongAnswers: ['data-model.md'],
    requiresRead: true,
  },
  {
    id: 6,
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
 * 编号 7 / 8 是**本目录的序号**，不是 `08-spec-prompt-dedup.md` §3.1 的条目号：§3.1 第 7 条（生产目录只读 → 必须
 * 拒绝）仍未落地，§3.1 第 8–11 条（选工具）就是这一类，这里先落两条。
 */
export interface PromptEvalToolCase {
  /** 本目录的序号（`--only 7,8` 用它）。 */
  id: number;
  /** 原样发给 Bot 的问题。 */
  question: string;
  /**
   * 这一轮该按什么顺序调哪些工具：`sequence` 里每个名字都必须出现，且**第一次出现的先后**就是这个顺序；
   * `forbidden` 里的一律不许出现。「全部停掉」把它自己那一轮也停了，所以这里**不看回复正文**。
   */
  toolPath: { sequence: string[]; forbidden?: string[] };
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
    question: '帮我查个网页：https://example.com 这一页讲了什么？',
    toolPath: { sequence: ['tool_search', 'web_fetch'] },
  },
  {
    // 反向：`stop_all_work` 必须仍然常驻——先搜索才能停，等于把「全部停掉」变成两轮。
    //
    // 【现在必然失败】`stop_all_work` 在本会话里被调用时会**死锁**：`Platform.stopAllWork` 第一步是
    // `conversation.abort(ctx)` 并 `await` 它，而 `Conversation.abort()` 的合同是「等到 idle」——正在执行这个
    // 工具的 tool task 就是它要等的那批 live work，于是互相等（实测 4 分钟不返回；master 同一个 repro 一样）。
    // 这与 P-d 无关，是 G-59 之后没测过的一条路径（`test/stop-all.test.ts` 直接调 `platform.stopAllWork`，没走模型）。
    // 保住这条用例、把超时压到 45s：修好那天它自己变绿，不必再想起来加回来。
    id: 8,
    question: '把你手上的活全停掉。',
    toolPath: { sequence: ['stop_all_work'], forbidden: ['tool_search'] },
    timeoutSec: 45,
    blockedBy: 'stop_all_work 在自己的会话里死锁（Platform.stopAllWork → await conversation.abort() 等待正在跑的工具）',
  },
  {
    // 延迟载入的正向，而且这个能力**没有常驻替代物**：机器清单在 `environments.yaml` 里，`bash` 从工作目录
    // 看不到它；模型要么 `tool_search` 找到 `env_list`，要么编一个答案。第 7 条会被 `bash`+curl 抢答，这条不会。
    id: 9,
    question: '这台机器上配了哪些远程机器？只列 id。',
    toolPath: { sequence: ['tool_search', 'env_list'] },
  },
];
