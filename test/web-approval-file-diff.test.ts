import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { buildOneThemePack } from '../kernel-plugins/app-skins/skins/packs.js';
import { findChromium, launchChromium, tempDir } from './helpers/cdp.js';
import { h, importWeb, renderUi, webRoot } from './helpers/web.js';

const i18n = await importWeb<{
  setLocalePreference: (pref: 'auto' | 'en' | 'zh-Hans' | 'zh-Hant') => void;
  resetLocaleStateForTests: () => void;
}>('lib/i18n');

const { SafetyApprovalCard } = await importWeb<typeof import('../web/src/features/board/SafetyApprovalCard.js')>(
  'features/board/SafetyApprovalCard',
);

const BASE = {
  id: 'ap-file',
  botId: 'bot-1',
  capability: 'fs.write.outside',
  reason: '写入外部路径',
  createdAt: 1_800_000_000_000,
};

function extractDiffRows(html: string): Array<{ kind: string; html: string }> {
  const rows: Array<{ kind: string; html: string }> = [];
  const re = /<div\b[^>]*data-diff-kind="(context|remove|add)"[^>]*>([\s\S]*?)<\/div>/g;
  for (const match of html.matchAll(re)) {
    rows.push({ kind: match[1]!, html: match[2]! });
  }
  return rows;
}

function extractWriteLineContents(html: string): string[] {
  const lines: string[] = [];
  const preMatch = /<pre\b[^>]*>([\s\S]*?)<\/pre>/.exec(html);
  if (!preMatch) return lines;
  const rowRe = /<div\b[^>]*>([\s\S]*?)<\/div>/g;
  for (const match of preMatch[1]!.matchAll(rowRe)) {
    lines.push(match[1]!);
  }
  return lines;
}

function probeChromeBinary(): string | null {
  if (process.env.CHROME_PATH && fs.existsSync(process.env.CHROME_PATH)) {
    return process.env.CHROME_PATH;
  }
  const fromHelper = findChromium();
  if (fromHelper) return fromHelper;
  for (const name of ['google-chrome', 'chromium', 'chromium-browser']) {
    try {
      const out = execFileSync('which', [name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      if (out && fs.existsSync(out)) return out;
    } catch {
      // Not on PATH.
    }
  }
  return null;
}

const CHROME_BINARY = probeChromeBinary();

test('SafetyApprovalCard：write 显示文件路径与「写入内容」，不整段 JSON.stringify', async () => {
  const approval = {
    ...BASE,
    tool: 'write',
    args: { path: '/etc/demo.conf', content: 'host=example.com\nport=8080' },
  };
  const html = await renderUi(h(SafetyApprovalCard, { approval, botName: 'Helper', onDecide: async () => {} }));
  assert.ok(html.includes('/etc/demo.conf'), '应显示文件路径');
  assert.ok(html.includes('写入内容'), '应明确标明写入内容，不假装知道原文件');
  assert.ok(html.includes('host=example.com'));
  assert.ok(html.includes('port=8080'));
  assert.equal(html.includes('&quot;content&quot;:'), false, '不应整段 JSON.stringify');
  assert.equal(html.includes('详细参数'), false, '无额外参数时不应重复整段 JSON');
});

test('SafetyApprovalCard：remote_write 带机器名显示路径与写入内容', async () => {
  const approval = {
    ...BASE,
    tool: 'remote_write',
    args: { machine: 'jp-arm', path: '/srv/app/config.yaml', content: 'mode: prod\n' },
  };
  const html = await renderUi(h(SafetyApprovalCard, { approval, botName: 'Helper', onDecide: async () => {} }));
  assert.ok(html.includes('jp-arm'), '远程写入应显示机器名');
  assert.ok(html.includes('/srv/app/config.yaml'), '远程写入应显示文件路径');
  assert.ok(html.includes('写入内容'));
  assert.ok(html.includes('mode: prod'));
  assert.equal(html.includes('&quot;content&quot;:'), false);
});

test('SafetyApprovalCard：edit / remote_edit 显示旧文本与新文本对比，支持多处编辑', async () => {
  const approval = {
    ...BASE,
    tool: 'remote_edit',
    args: {
      machine: 'dev-box',
      path: 'src/app.ts',
      edits: [
        { oldText: 'const a = 1;\nconst b = 2;', newText: 'const a = 1;\nconst b = 3;\nconst c = 4;' },
        { oldText: 'oldLine', newText: '' },
      ],
    },
  };
  const html = await renderUi(h(SafetyApprovalCard, { approval, botName: 'Helper', onDecide: async () => {} }));
  assert.ok(html.includes('dev-box'), '远程编辑应显示机器名');
  assert.ok(html.includes('src/app.ts'), '应显示文件路径');
  assert.ok(html.includes('const b = 2;'), '应显示旧行');
  assert.ok(html.includes('const b = 3;'), '应显示新行');
  assert.ok(html.includes('const c = 4;'), '应显示新增行');
  assert.ok(html.includes('oldLine'), '应显示删除行');
  assert.ok(html.includes('data-diff-kind="remove"'), '删除行应有对比标记');
  assert.ok(html.includes('data-diff-kind="add"'), '新增行应有对比标记');
  assert.equal(html.includes('&quot;oldText&quot;:'), false, '不应整段 JSON.stringify');
});

test('SafetyApprovalCard：长内容默认折叠并提供展开全部按钮', async () => {
  const longLines = Array.from({ length: 60 }, (_, idx) => `line-${idx + 1}-value`);
  const writeHtml = await renderUi(
    h(SafetyApprovalCard, {
      approval: {
        ...BASE,
        tool: 'write',
        args: { path: 'long.txt', content: longLines.join('\n') },
      },
      botName: 'Helper',
      onDecide: async () => {},
    }),
  );
  assert.ok(writeHtml.includes('line-1-value'), '折叠时应展示开头预览');
  assert.equal(writeHtml.includes('line-60-value'), false, '折叠时不应直接撑满整页');
  assert.ok(writeHtml.includes('展开全部'), '应提供展开全部入口');
  assert.ok(writeHtml.includes('60'), '应标明总行数');

  const editHtml = await renderUi(
    h(SafetyApprovalCard, {
      approval: {
        ...BASE,
        tool: 'edit',
        args: {
          path: 'long.ts',
          edits: [
            {
              oldText: longLines.map((l) => `old-${l}`).join('\n'),
              newText: longLines.map((l) => `new-${l}`).join('\n'),
            },
          ],
        },
      },
      botName: 'Helper',
      onDecide: async () => {},
    }),
  );
  assert.equal(editHtml.includes('new-line-60-value'), false, '长编辑默认应折叠');
  assert.ok(editHtml.includes('展开全部'));
});

test('SafetyApprovalCard：参数缺失、形状未知或含额外参数时绝不隐藏审批参数', async () => {
  const fallbackCases = [
    { name: 'write missing content', tool: 'write', args: { path: '/tmp/a' } },
    { name: 'write empty path', tool: 'write', args: { path: '  ', content: 'hi' } },
    { name: 'remote_write missing machine', tool: 'remote_write', args: { path: '/tmp/a', content: 'hi' } },
    { name: 'edit empty edits', tool: 'edit', args: { path: '/tmp/a', edits: [] } },
    { name: 'edit invalid shape', tool: 'edit', args: { path: '/tmp/a', edits: [{ oldText: 123, newText: 'x' }] } },
    { name: 'edit extra item key', tool: 'edit', args: { path: '/tmp/a', edits: [{ oldText: 'a', newText: 'b', mode: 'regex' }] } },
  ];
  for (const c of fallbackCases) {
    const html = await renderUi(
      h(SafetyApprovalCard, { approval: { ...BASE, tool: c.tool, args: c.args }, botName: 'Helper', onDecide: async () => {} }),
    );
    assert.equal(/<details[^>]*\bopen\b/.test(html), true, `${c.name} 必须退回默认展开的 JSON`);
    assert.ok(html.includes('详细参数'), `${c.name} 必须保留详细参数`);
  }

  // 含额外顶层参数：展示文件对比的同时必须展开显示额外参数
  const extraHtml = await renderUi(
    h(SafetyApprovalCard, {
      approval: {
        ...BASE,
        tool: 'write',
        args: { path: '/tmp/x.txt', content: 'hello', chmod: '0755' },
      },
      botName: 'Helper',
      onDecide: async () => {},
    }),
  );
  assert.ok(extraHtml.includes('写入内容'));
  assert.equal(/<details[^>]*\bopen\b/.test(extraHtml), true, '额外参数必须默认展开');
  assert.ok(extraHtml.includes('chmod'));
  assert.ok(extraHtml.includes('0755'));
  assert.equal(extraHtml.includes('&quot;content&quot;:'), false, '额外参数里不应重复 content');
});

test('SafetyApprovalCard：edit diff 区分空行与单空格行（正反方向 HTML 不同，#1204）', async () => {
  i18n.setLocalePreference('zh-Hans');
  try {
    const fwdHtml = await renderUi(
      h(SafetyApprovalCard, {
        approval: {
          ...BASE,
          tool: 'edit',
          args: { path: 'demo.txt', edits: [{ oldText: 'A\n\nB', newText: 'A\n \nB' }] },
        },
        botName: 'Helper',
        onDecide: async () => {},
      }),
    );
    const revHtml = await renderUi(
      h(SafetyApprovalCard, {
        approval: {
          ...BASE,
          tool: 'edit',
          args: { path: 'demo.txt', edits: [{ oldText: 'A\n \nB', newText: 'A\n\nB' }] },
        },
        botName: 'Helper',
        onDecide: async () => {},
      }),
    );

    assert.notEqual(fwdHtml, revHtml, '空行改单空格与单空格改空行的审批卡 HTML 必须不同');

    const fwdRows = extractDiffRows(fwdHtml);
    assert.deepEqual(
      fwdRows.map((r) => r.kind),
      ['context', 'remove', 'add', 'context'],
    );
    assert.ok(fwdRows[1]!.html.includes('data-line-kind="empty"'), '正向删除行应标识为空行');
    assert.equal(fwdRows[1]!.html.includes('␣'), false, '空行不应画出空格符号');
    assert.equal(fwdRows[1]!.html.includes('仅含空白'), false, '空行不应标为仅含空白');
    assert.ok(fwdRows[2]!.html.includes('data-line-kind="whitespace"'), '正向新增行应标识为纯空白行');
    assert.ok(fwdRows[2]!.html.includes('␣'), '单空格行应显示可见标记 ␣');
    assert.ok(fwdRows[2]!.html.includes('title="仅含空白（1 个空格）"'), '单空格行应提供 title 说明');
    assert.match(
      fwdRows[2]!.html,
      /<span(?![^>]*aria-hidden)[^>]*>仅含空白（1 个空格）<\/span>/,
      '单空格行的说明应是读屏可读的正文，不能 aria-hidden',
    );

    const revRows = extractDiffRows(revHtml);
    assert.deepEqual(
      revRows.map((r) => r.kind),
      ['context', 'remove', 'add', 'context'],
    );
    assert.ok(revRows[1]!.html.includes('data-line-kind="whitespace"'), '反向删除行应标识为纯空白行');
    assert.ok(revRows[1]!.html.includes('␣'), '反向删除行应显示可见标记 ␣');
    assert.ok(revRows[1]!.html.includes('title="仅含空白（1 个空格）"'));
    assert.ok(revRows[2]!.html.includes('data-line-kind="empty"'), '反向新增行应标识为空行');
    assert.equal(revRows[2]!.html.includes('␣'), false, '反向新增空行不应画出空格符号');
  } finally {
    i18n.resetLocaleStateForTests();
  }
});

test('SafetyApprovalCard：edit diff 区分多空格、制表符、混合空白、CRLF/NBSP、字面 ␣ 与超长空白行', async () => {
  i18n.setLocalePreference('zh-Hans');
  try {
    const html = await renderUi(
      h(SafetyApprovalCard, {
        approval: {
          ...BASE,
          tool: 'edit',
          args: {
            path: 'ws.txt',
            edits: [
              { oldText: ' ', newText: '\t' },
              { oldText: '   ', newText: ' \t ' },
              { oldText: '\r', newText: '\u00a0' },
              { oldText: '␣', newText: ' ' },
            ],
          },
        },
        botName: 'Helper',
        onDecide: async () => {},
      }),
    );
    const rows = extractDiffRows(html);

    assert.ok(rows[0]!.html.includes('␣') && rows[0]!.html.includes('1 个空格'));
    assert.ok(rows[1]!.html.includes('⇥') && rows[1]!.html.includes('1 个制表符'));
    assert.ok(rows[2]!.html.includes('␣␣␣') && rows[2]!.html.includes('3 个空格'));
    assert.ok(rows[3]!.html.includes('␣⇥␣') && rows[3]!.html.includes('2 个空格 · 1 个制表符'));
    assert.ok(rows[4]!.html.includes('\\r') && rows[4]!.html.includes('1 个其他空白字符'));
    assert.ok(rows[5]!.html.includes('\\u00a0') && rows[5]!.html.includes('1 个其他空白字符'));
    assert.equal(rows[6]!.html.includes('data-line-kind="whitespace"'), false, '字面 ␣ 不是纯空白行，不应误标');
    assert.ok(rows[7]!.html.includes('data-line-kind="whitespace"'));

    // 超长空白行作为首行触发单行截断（clipSingleLine），计数仍按完整原始行显示 2500
    const longHtml = await renderUi(
      h(SafetyApprovalCard, {
        approval: {
          ...BASE,
          tool: 'edit',
          args: { path: 'long-ws.txt', edits: [{ oldText: ' '.repeat(2500), newText: 'ok' }] },
        },
        botName: 'Helper',
        onDecide: async () => {},
      }),
    );
    const longRows = extractDiffRows(longHtml);
    assert.equal(longRows.length, 1);
    assert.ok(longRows[0]!.html.includes('data-line-kind="whitespace"'), '超长纯空白行截断后仍应标识为纯空白行');
    assert.ok(longRows[0]!.html.includes('…'), '超长纯空白行截断后应保留省略号');
    assert.ok(longRows[0]!.html.includes('仅含空白（2500 个空格）'), '截断后计数应按完整原始行显示 2500');
  } finally {
    i18n.resetLocaleStateForTests();
  }
});

test('SafetyApprovalCard：write 与 remote_write 写入预览区分空行与纯空白行', async () => {
  i18n.setLocalePreference('zh-Hans');
  try {
    const emptyLineHtml = await renderUi(
      h(SafetyApprovalCard, {
        approval: { ...BASE, tool: 'write', args: { path: 'demo.txt', content: 'A\n\nB' } },
        botName: 'Helper',
        onDecide: async () => {},
      }),
    );
    const spaceLineHtml = await renderUi(
      h(SafetyApprovalCard, {
        approval: { ...BASE, tool: 'write', args: { path: 'demo.txt', content: 'A\n \nB' } },
        botName: 'Helper',
        onDecide: async () => {},
      }),
    );
    assert.notEqual(emptyLineHtml, spaceLineHtml, '写入预览中空行与单空格行 HTML 必须不同');

    const emptyRows = extractWriteLineContents(emptyLineHtml);
    assert.equal(emptyRows.length, 3);
    assert.ok(emptyRows[1]!.includes('data-line-kind="empty"'));
    assert.equal(emptyRows[1]!.includes('␣'), false);

    const spaceRows = extractWriteLineContents(spaceLineHtml);
    assert.equal(spaceRows.length, 3);
    assert.ok(spaceRows[1]!.includes('data-line-kind="whitespace"'));
    assert.ok(spaceRows[1]!.includes('␣'));
    assert.ok(spaceRows[1]!.includes('仅含空白（1 个空格）'));

    const emptyFileHtml = await renderUi(
      h(SafetyApprovalCard, {
        approval: { ...BASE, tool: 'write', args: { path: 'empty.txt', content: '' } },
        botName: 'Helper',
        onDecide: async () => {},
      }),
    );
    const singleSpaceFileHtml = await renderUi(
      h(SafetyApprovalCard, {
        approval: { ...BASE, tool: 'write', args: { path: 'space.txt', content: ' ' } },
        botName: 'Helper',
        onDecide: async () => {},
      }),
    );
    assert.ok(emptyFileHtml.includes('（空）'), '完全空文件仍应显示（空）');
    assert.equal(emptyFileHtml.includes('data-line-kind="whitespace"'), false);
    assert.ok(singleSpaceFileHtml.includes('data-line-kind="whitespace"'), '仅含一个空格的文件不应误显为空文件');
    assert.ok(singleSpaceFileHtml.includes('1 个空格'));

    const remoteWriteHtml = await renderUi(
      h(SafetyApprovalCard, {
        approval: {
          ...BASE,
          tool: 'remote_write',
          args: { machine: 'jp-arm', path: '/tmp/ws.txt', content: 'A\n\n\t\n  \nB' },
        },
        botName: 'Helper',
        onDecide: async () => {},
      }),
    );
    const remoteRows = extractWriteLineContents(remoteWriteHtml);
    assert.equal(remoteRows.length, 5);
    assert.ok(remoteRows[1]!.includes('data-line-kind="empty"'));
    assert.ok(remoteRows[2]!.includes('data-line-kind="whitespace"') && remoteRows[2]!.includes('⇥') && remoteRows[2]!.includes('1 个制表符'));
    assert.ok(remoteRows[3]!.includes('data-line-kind="whitespace"') && remoteRows[3]!.includes('␣␣') && remoteRows[3]!.includes('2 个空格'));
  } finally {
    i18n.resetLocaleStateForTests();
  }
});

test('SafetyApprovalCard：纯空白行说明在 en / zh-Hant 语言下正确切换与处理单复数', async () => {
  try {
    i18n.setLocalePreference('en');
    const enHtml = await renderUi(
      h(SafetyApprovalCard, {
        approval: {
          ...BASE,
          tool: 'edit',
          args: { path: 'demo.txt', edits: [{ oldText: ' \t\r', newText: '  \t\t\r\u00a0' }] },
        },
        botName: 'Helper',
        onDecide: async () => {},
      }),
    );
    assert.ok(enHtml.includes('Whitespace only (1 space · 1 tab · 1 other whitespace char)'));
    assert.ok(enHtml.includes('Whitespace only (2 spaces · 2 tabs · 2 other whitespace chars)'));

    i18n.setLocalePreference('zh-Hant');
    const hantHtml = await renderUi(
      h(SafetyApprovalCard, {
        approval: {
          ...BASE,
          tool: 'edit',
          args: { path: 'demo.txt', edits: [{ oldText: '', newText: ' \t\r' }] },
        },
        botName: 'Helper',
        onDecide: async () => {},
      }),
    );
    assert.ok(hantHtml.includes('僅含空白（1 個空格 · 1 個定位字元 · 1 個其他空白字元）'));
  } finally {
    i18n.resetLocaleStateForTests();
  }
});

test('Real Chrome readability: 文件审批空行与纯空白行在桌面/手机和明暗主题下可区分且无高度塌陷或溢出', {
  skip: CHROME_BINARY ? false : 'No Chromium / Chrome found (set PI_BOT_TEST_CHROME or CHROME_PATH)',
}, async () => {
  const prevEnvChrome = process.env.PI_BOT_TEST_CHROME;
  if (!process.env.PI_BOT_TEST_CHROME && CHROME_BINARY) process.env.PI_BOT_TEST_CHROME = CHROME_BINARY;

  const workDir = tempDir('pibot-approval-blank-line-');
  const cssOut = path.join(workDir, 'tailwind.css');
  const htmlFile = path.join(workDir, 'index.html');
  let browser: Awaited<ReturnType<typeof launchChromium>> | null = null;

  try {
    i18n.setLocalePreference('zh-Hans');
    const twBin = path.join(webRoot, 'node_modules', '.bin', 'tailwindcss');
    execFileSync(
      twBin,
      ['-i', path.join(webRoot, 'src', 'index.css'), '-o', cssOut, '--minify'],
      { cwd: webRoot, stdio: 'pipe' },
    );
    const tailwindCss = fs.readFileSync(cssOut, 'utf8');
    const pack = buildOneThemePack('imessage');
    const varsCss = (vars: Record<string, string>) =>
      Object.entries(vars)
        .map(([k, v]) => `${k}:${v}`)
        .join(';');

    const fwdCard = await renderUi(
      h(SafetyApprovalCard, {
        approval: {
          ...BASE,
          tool: 'edit',
          args: { path: 'demo.txt', edits: [{ oldText: 'A\n\nB', newText: 'A\n \nB' }] },
        },
        botName: 'Helper',
        onDecide: async () => {},
      }),
    );
    const revCard = await renderUi(
      h(SafetyApprovalCard, {
        approval: {
          ...BASE,
          tool: 'edit',
          args: { path: 'demo.txt', edits: [{ oldText: 'A\n \nB', newText: 'A\n\nB' }] },
        },
        botName: 'Helper',
        onDecide: async () => {},
      }),
    );
    const writeCard = await renderUi(
      h(SafetyApprovalCard, {
        approval: {
          ...BASE,
          tool: 'write',
          args: { path: 'demo.txt', content: 'A\n\n \n\t\n   \nB' },
        },
        botName: 'Helper',
        onDecide: async () => {},
      }),
    );

    const html = `<!DOCTYPE html>
<html lang="zh-Hans" data-theme-preset="imessage">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<style>${tailwindCss}</style>
<style>
  .theme-light { ${varsCss(pack.light)}; background: var(--bg-app, #fff); color: var(--text-primary, #111); }
  .theme-dark { ${varsCss(pack.dark)}; background: var(--bg-app, #111); color: var(--text-primary, #eee); }
</style>
</head>
<body class="m-0 p-4 space-y-6">
  <section id="light" class="theme-light p-4 rounded-xl space-y-4">
    <div data-case="fwd">${fwdCard}</div>
    <div data-case="rev">${revCard}</div>
    <div data-case="write">${writeCard}</div>
  </section>
  <section id="dark" class="dark theme-dark p-4 rounded-xl space-y-4">
    <div data-case="dark-fwd">${fwdCard}</div>
  </section>
</body>
</html>`;
    fs.writeFileSync(htmlFile, html, 'utf8');

    browser = await launchChromium({ userDataDir: path.join(workDir, 'profile') });
    const page = await browser.newPage();

    for (const vp of [
      { name: 'desktop', width: 1280, height: 900, mobile: false },
      { name: 'mobile', width: 375, height: 812, mobile: true },
    ]) {
      await page.setViewport(vp.width, vp.height, vp.mobile);
      await page.navigate(pathToFileURL(htmlFile).href);
      // 等最后一个用例节点出现：只等 readyState 会把浏览器错误页也当成加载成功。
      await page.waitFor(`document.readyState === "complete" && document.querySelector('[data-case="dark-fwd"] [data-line-kind]')`);

      const report = await page.evaluate<{
        pageOverflow: boolean;
        fwdRemoveText: string;
        fwdAddText: string;
        revRemoveText: string;
        revAddText: string;
        emptyRowHeightDiffs: number[];
        wsRectsOk: boolean;
        writeEmptyText: string;
        writeSpaceText: string;
        writeTabText: string;
      }>(`(() => {
        const pageOverflow = document.documentElement.scrollWidth > window.innerWidth + 1;
        const pick = (sel) => document.querySelector(sel);
        const fwdRemove = pick('[data-case="fwd"] [data-diff-kind="remove"] [data-line-kind]');
        const fwdAdd = pick('[data-case="fwd"] [data-diff-kind="add"] [data-line-kind]');
        const revRemove = pick('[data-case="rev"] [data-diff-kind="remove"] [data-line-kind]');
        const revAdd = pick('[data-case="rev"] [data-diff-kind="add"] [data-line-kind]');

        const emptyRowHeightDiffs = [];
        for (const el of document.querySelectorAll('[data-line-kind="empty"]')) {
          const row = el.parentElement;
          const sibling = row.parentElement.querySelector(':scope > div:not(:has([data-line-kind="empty"]))');
          const refHeight = sibling ? sibling.getBoundingClientRect().height : 0;
          emptyRowHeightDiffs.push(Math.abs(row.getBoundingClientRect().height - refHeight));
        }

        const wsNodes = [...document.querySelectorAll('[data-line-kind="whitespace"]')];
        const wsRectsOk = wsNodes.length > 0 && wsNodes.every((el) => {
          const rect = el.getBoundingClientRect();
          const sym = el.querySelector('span');
          const symRect = sym ? sym.getBoundingClientRect() : null;
          return rect.height > 10 && rect.width > 10 && symRect && symRect.width > 0 && symRect.height > 0;
        });

        const writeLines = [...document.querySelectorAll('[data-case="write"] pre > div')];
        return {
          pageOverflow,
          fwdRemoveText: fwdRemove ? fwdRemove.textContent : '',
          fwdAddText: fwdAdd ? fwdAdd.textContent : '',
          revRemoveText: revRemove ? revRemove.textContent : '',
          revAddText: revAdd ? revAdd.textContent : '',
          emptyRowHeightDiffs,
          wsRectsOk,
          writeEmptyText: writeLines[1]?.querySelector('[data-line-kind]')?.textContent ?? '',
          writeSpaceText: writeLines[2]?.querySelector('[data-line-kind]')?.textContent ?? '',
          writeTabText: writeLines[3]?.querySelector('[data-line-kind]')?.textContent ?? '',
        };
      })()`);

      assert.equal(report.pageOverflow, false, `${vp.name} 视口不应横向溢出`);
      assert.equal(report.fwdRemoveText, '', `${vp.name} 正向删除空行应为空白文本`);
      assert.ok(report.fwdAddText.includes('␣'), `${vp.name} 正向新增单空格行应包含 ␣`);
      assert.ok(report.revRemoveText.includes('␣'), `${vp.name} 反向删除单空格行应包含 ␣`);
      assert.equal(report.revAddText, '', `${vp.name} 反向新增空行应为空白文本`);
      assert.notEqual(report.fwdRemoveText, report.fwdAddText);
      assert.notEqual(report.revRemoveText, report.revAddText);
      assert.equal(report.wsRectsOk, true, `${vp.name} 纯空白行及其符号必须有非零可见尺寸`);
      for (const diff of report.emptyRowHeightDiffs) {
        assert.ok(diff <= 1.5, `${vp.name} 空行高度不应塌陷（与参考行高度差 ${diff}px）`);
      }
      assert.equal(report.writeEmptyText, '', `${vp.name} 写入预览空行应为空白文本`);
      assert.ok(report.writeSpaceText.includes('␣'), `${vp.name} 写入预览空格行应包含 ␣`);
      assert.ok(report.writeTabText.includes('⇥'), `${vp.name} 写入预览制表符行应包含 ⇥`);

      if (process.env.PI_BOT_UI_SHOTS) {
        const shotsDir = path.resolve(process.env.PI_BOT_UI_SHOTS);
        fs.mkdirSync(shotsDir, { recursive: true });
        await page.screenshot(path.join(shotsDir, `approval-blank-line-${vp.name}.png`));
      }
    }
  } finally {
    i18n.resetLocaleStateForTests();
    if (browser) await browser.close();
    fs.rmSync(workDir, { recursive: true, force: true });
    if (prevEnvChrome === undefined) delete process.env.PI_BOT_TEST_CHROME;
    else process.env.PI_BOT_TEST_CHROME = prevEnvChrome;
  }
});
