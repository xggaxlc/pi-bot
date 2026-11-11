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

/** 夹具文件名：挂到临时工作目录之后，`workspace-rules` 段读的就是它。 */
export const FIXTURE_FILE = 'AGENTS.md';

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
