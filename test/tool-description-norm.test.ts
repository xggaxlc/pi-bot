import assert from 'node:assert/strict';
import test from 'node:test';
import { renderPrompt } from '../src/prompts/render.js';

/**
 * T-f 段 1：五个超长工具描述收成中文短句（`docs/refactor/08-spec-prompt-dedup.md` §2.2 / §2.4 / §2.5，D212）。
 *
 * 判据只描述**文字本身**的性质，不看实现：
 *   1. 每个描述不超过 `LIMITS` 里的字数。`≤ 90` 是这一段的硬目标；`spawn_subagent` 是唯一例外（§2.4 定稿
 *      121 字）—— 它必须同时装下「什么时候用」「分身会话 / 定时执行里不要调用」「spec 必须自包含」和唯一
 *      被允许的行为句（「说完就停」），压到 90 就得删掉规格要求保留的内容。
 *   2. 是中文：没有英文散文。工具名、参数名、`mode` 枚举值仍是英文标识符，所以只拦常用虚词。
 *   3. 不复述参数：路径 / 类型 / 大小这类约束交给 schema 的参数 description（段 2 补齐），描述里最多留一句
 *      「见参数」，不列清单、不举长例子。
 *
 * 变化方向：字数只会往下压。要把某条上限调大，先改规格 §2.4 的表，再改这里的数字。
 */
const LIMITS: Record<string, number> = {
  send_file: 90,
  spawn_subagent: 121,
  message_task: 90,
  report_to_user: 90,
  cancel_task: 90,
};

/** 常用英文虚词。工具名 / 参数名是英文标识符，不在拦截范围里。 */
const ENGLISH_PROSE = /\b(?:the|and|that|this|when|with|from|into|only|after|before|does|doesn't|must)\b/i;

test('五个超长工具描述都不超过目标字数，且是中文', () => {
  for (const [name, limit] of Object.entries(LIMITS)) {
    const text = renderPrompt(`tools/${name}`);
    const length = Array.from(text).length;
    assert.ok(length <= limit, `${name} 的描述 ${length} 字，超过 ${limit}：${text}`);
    assert.doesNotMatch(text, ENGLISH_PROSE, `${name} 的描述里还有英文散文：${text}`);
    assert.equal(text.includes('\n'), false, `${name} 的描述应当是一段，不分行：${text}`);
  }
});

test('send_file：安全约束没为了短丢掉，参数清单也没搬回描述里', () => {
  const text = renderPrompt('tools/send_file');
  for (const must of ['工作目录', '软链', '目录', '空文件', '密钥', '脚本']) {
    assert.ok(text.includes(must), `send_file 的描述里少了「${must}」：${text}`);
  }
  // 参数约束由 schema 承载（§2.2 第 2 条）：不再复述 path / caption，也不再列大小与张数。
  for (const gone of ['path', 'caption', 'MB', 'lightbox', 'Deliver']) {
    assert.equal(text.includes(gone), false, `send_file 的描述里又出现了「${gone}」：${text}`);
  }
});

test('spawn_subagent：必须保留的边界与唯一被允许的行为句都还在', () => {
  const text = renderPrompt('tools/spawn_subagent');
  for (const must of ['assign_task', 'spec 必须自包含', '定时执行', '已转到后台，完成后会回来']) {
    assert.ok(text.includes(must), `spawn_subagent 的描述里少了「${must}」：${text}`);
  }
  // C1-e 的 `continueId` 不写进描述（§2.4），改由参数说明承载。
  assert.equal(text.includes('continueId'), false, `spawn_subagent 的描述里又出现 continueId：${text}`);
});

test('§2.5：spawn_subagent 的返回值只说事实，不再下指令', () => {
  const text = renderPrompt('events/spawn-result', { run: { id: 'sa1', title: '快照分身' } });
  assert.equal(text, '已启动分身 #sa1（「快照分身」）。它在后台跑，完成后会回到这个会话。');
  // 停止只留两处：工具描述（§2.4 那句）与 DM 的 system（`prompts/thread/dm.md`）。
  for (const gone of ['现在收尾', '已转到后台', '不要再调用工具']) {
    assert.equal(text.includes(gone), false, `spawn_subagent 的返回值里又出现「${gone}」：${text}`);
  }
});
