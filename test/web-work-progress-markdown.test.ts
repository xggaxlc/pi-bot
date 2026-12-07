/**
 * 进展正文按 markdown 渲染（不再把 `**` / 反引号原样喷给用户）。
 *
 * 现象：`report_to_user` 产出的 `app.work-progress` 条目正文以前是 `{entry.text}` 纯文本输出，
 * 而普通回复走 `MessageRenderer`（react-markdown）—— 同一段汇报，一处加粗、一处满屏星号。
 *
 * 钉住：
 * 1. `**粗体**` / `` `code` `` 真的渲染成 `<strong>` / `<code>`，HTML 里不出现字面 `**`；
 * 2. **流式半截**（`**不是文心`、`` `POST ``）宽容处理：文字照样可见、不报错、不吞字；
 * 3. **原始 HTML 不执行**（进展正文来自模型输出）：没有 `rehype-raw`，`<img onerror=…>` 不会变成元素；
 * 4. **超长正文不横滚**：`max-w-[760px]` + `break-words` + `overflow-wrap:anywhere` 留在原地；
 * 5. **决定卡那条路径不动**：`progressKind: 'decision'` 仍然是 `DecisionCard`，正文不套 markdown；
 * 6. memo 按 `entry.text` + `progressKind` 比较（进展是流式更新的，一拍一条）。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, readWebSource, renderUi } from './helpers/web.js';

const { ChatMessageList } = await importWeb<{ ChatMessageList: any }>('features/chat/ChatMessageList');

const BOT = { id: 'bot-a', name: '豆见' };
const T0 = 1_700_000_000_000;
let seq = 0;

const entry = (over: Record<string, unknown>): any => {
  seq += 1;
  return {
    id: String(seq),
    conversationId: 'conv-1',
    kind: 'app.chat',
    role: 'user',
    text: '',
    ts: T0 + seq * 1000,
    seq,
    ...over,
  };
};

/** 没折进工作卡的进展（`workId` / `taskId` 都空）：就是 `WorkProgressEntryRow` 那条路径。 */
const progressEntry = (text: string, over: Record<string, unknown> = {}): any =>
  entry({
    kind: 'app.work-progress',
    role: 'work-progress',
    workId: undefined,
    taskId: undefined,
    progressKind: 'progress',
    text,
    ...over,
  });

async function renderProgress(text: string, over: Record<string, unknown> = {}): Promise<string> {
  return renderUi(
    h(ChatMessageList, {
      entries: [progressEntry(text, over)],
      activeBot: BOT,
      allBots: [BOT],
      tasks: [],
      liveState: null,
      showTools: false,
      onSelectBot: () => {},
    }),
  );
}

test('加粗与行内代码真的渲染，HTML 里不留字面星号', async () => {
  const html = await renderProgress(
    '**不是文心全挂，是「触发联网搜索的问题」必挂。** 走的是 `POST chat.baidu.com/aichat/api/conversation`，一律超时。',
  );
  assert.equal(html.includes('data-work-progress'), true, '仍是进展行');
  assert.match(html, /<strong[^>]*>不是文心全挂，是「触发联网搜索的问题」必挂。<\/strong>/);
  assert.match(html, /<code[^>]*>POST chat\.baidu\.com\/aichat\/api\/conversation<\/code>/);
  assert.equal(html.includes('**'), false, `正文不该留字面星号：${html}`);
  assert.equal(html.includes('`'), false, '正文不该留字面反引号');
  // 前缀还在，且不吞正文。
  assert.match(html, /进展/);
  assert.match(html, /一律超时/);
});

test('流式半截（未闭合粗体 / 未闭合代码）宽容：文字可见、不报错、不吞字', async () => {
  const html = await renderProgress('**不是文心\n这条还没写完 `POST chat.baidu');
  assert.match(html, /不是文心/, '半截粗体里的字必须看得见');
  assert.match(html, /这条还没写完/);
  assert.match(html, /POST chat\.baidu/, '半截行内代码里的字必须看得见');
  assert.equal(html.includes('<strong>'), false, '没闭合就按字面量输出，不当粗体');
  assert.equal(html.includes('<code'), false, '没闭合就按字面量输出，不当行内代码');
});

test('原始 HTML 不渲染、不执行；链接协议被清洗', async () => {
  const html = await renderProgress('<img src=x onerror="alert(1)"> 后面这句必须在');
  assert.match(html, /后面这句必须在/, 'HTML 前后的正文不丢');
  assert.equal(html.includes('<img'), false, '不能把模型输出的 HTML 变成元素');
  // 原样以**文本**出现（转义过的 `&lt;img …&gt;`），既不是元素也不执行。
  assert.match(html, /&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;/);

  const scriptHtml = await renderProgress('[点我](javascript:alert(1))');
  assert.equal(scriptHtml.includes('javascript:'), false, 'javascript: 协议被 defaultUrlTransform 清掉');
});

test('超长正文不横滚：max-w-[760px] 与换行策略留在原地', async () => {
  const longWord = 'a'.repeat(400);
  const html = await renderProgress(`${longWord} 尾巴`);
  assert.match(html, /max-w-\[760px\]/);
  assert.match(html, /break-words/);
  assert.match(html, /\[overflow-wrap:anywhere\]/);
  assert.match(html, new RegExp(longWord));
});

test('决定卡那条路径不动：progressKind: decision 仍走 DecisionCard', async () => {
  const html = await renderProgress('**这版文案**用哪个？', {
    progressKind: 'decision',
    options: [
      { id: 'o1', label: '甲' },
      { id: 'o2', label: '乙' },
    ],
  });
  assert.equal(html.includes('data-decision-card'), true);
  assert.equal(html.includes('data-work-progress'), false, '决定卡不额外画一条进展行');
  // 决定卡自己的正文渲染（DecisionCard 内部那套）本次完全不碰：选项 / 自定义输入照旧。
  assert.match(html, /data-decision-option="o1"/);
  assert.match(html, /其他…/);
});

test('memo：按 entry.text + progressKind 比较，markdown 只在正文变了时重解析', () => {
  const source = readWebSource('features/chat/entry/StructuredEntryRows.tsx');
  assert.match(source, /const WorkProgressText = React\.memo\(/);
  assert.match(source, /prev\.text === next\.text && prev\.progressKind === next\.progressKind/);
  assert.match(source, /<InlineMarkdown text=\{text\} \/>/);
  // 正文不再直接当字符串输出（负对照：把这行改回去，本文件前两个用例立刻红）。
  assert.equal(/<span[^>]*>\{PROGRESS_LABEL\[entry\.progressKind[^\n]*\n\s*\{entry\.text\}/.test(source), false);
});

test('松散有序列表不因外层 whitespace-pre-wrap 把编号顶成单独一行', async () => {
  const html = await renderProgress('收到。两件事已办：\n\n1. 复审已停：方向既定。\n\n2. 调查已改方向：出清单。');
  assert.match(html, /<ol[^>]*whitespace-normal[^>]*>/);
  assert.match(html, /<li[^>]*whitespace-normal[^>]*>/);
  assert.match(html, /<p[^>]*whitespace-pre-wrap[^>]*>复审已停：方向既定。<\/p>/);
  // 外层 markdown 容器不再套 whitespace-pre-wrap，避免 <ol> / <li> 里的结构换行符变成可见空行。
  const source = readWebSource('features/chat/entry/StructuredEntryRows.tsx');
  assert.equal(source.includes('flex-1 whitespace-pre-wrap'), false);
});
