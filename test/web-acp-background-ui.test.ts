/**
 * `acp_run` 后台任务 —— 前端独立交互验收（真挂载 + 真点击，不是只看 SSR 字符串）。
 *
 * 三件事只能靠「点了才知道」：
 *  1. 停止按钮的 pending 态（`disabled` + spinner）与失败行（`role=alert`），SSR 永远看不到状态迁移；
 *  2. 日志弹窗里 ACP sessionId 的复制按钮到底把什么写进剪贴板；
 *  3. 聊天区 / 工作台各只有**一个**入口，ACP 文案来自同一组 i18n key（没有两套硬编码中文）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import module from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import type { BackgroundJobView } from '../src/contracts/background-jobs.js';
import { h, importWeb, readWebSource, webSrcRoot } from './helpers/web.js';
import { installMinimalDom, renderer } from './helpers/web-render.js';

(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

/** 真 Radix Dialog 挂载会摸 window/document 的布局 API，本仓库没有 jsdom：换直通替身再导入弹窗。 */
const dialogStubUrl = pathToFileURL(
  path.join(path.dirname(fileURLToPath(import.meta.url)), 'helpers', 'renderer-dialog-stub.mjs'),
).href;
assert.equal(typeof module.registerHooks, 'function', '需要 Node 的 module.registerHooks');
module.registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@radix-ui/react-dialog') return { url: dialogStubUrl, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

const { BackgroundJobsPanel } = await importWeb<{ BackgroundJobsPanel: any }>(
  'features/chat/area/BackgroundJobsPanel',
);
const { BackgroundJobLogModal } = await importWeb<{ BackgroundJobLogModal: any }>(
  'features/chat/area/BackgroundJobLogModal',
);
const { LOCALE_MESSAGES, setLocalePreference } = await importWeb<{
  LOCALE_MESSAGES: Record<string, Record<string, string>>;
  setLocalePreference: (pref: string) => string;
}>('lib/i18n');

/** 挂载前显式钉住语言：Node 的 navigator.language 是 en-US，不钉会按英语渲染。 */
function useZhHans(): void {
  setLocalePreference('zh-Hans');
}

const NOW = Date.UTC(2026, 11, 8, 22, 30, 0);

const ACP_JOB: BackgroundJobView = {
  id: 'bg_3333cccc',
  botId: 'bot-1',
  conversationId: '101',
  kind: 'acp',
  acpAgent: 'mcode',
  acpSessionId: 'sess_9f8e7d6c',
  label: 'mcode · 建模',
  command: 'acp:mcode 把门板加厚到 3mm',
  envId: 'local',
  daemon: false,
  status: 'running',
  exitCode: null,
  outputBytes: 2048,
  tailPreview: '[acp] agent=mcode cwd=/mnt/www',
  error: '',
  createdAt: NOW - 65_000,
  startedAt: NOW - 65_000,
  finishedAt: null,
};

/** 取渲染后的可见文本：走 `toJSON()` 的树，避免 TestInstance.props.children 只拿到原始元素。 */
function textOf(node: any): string {
  const walk = (child: any): string => {
    if (child === null || child === undefined || child === false || child === true) return '';
    if (typeof child === 'string' || typeof child === 'number') return String(child);
    if (Array.isArray(child)) return child.map(walk).join('');
    if (typeof child === 'object') {
      if (child.children) return walk(child.children);
      if (child.props) return walk(child.props.children);
    }
    return '';
  };
  const json = node && typeof node === 'object' && typeof node.toJSON === 'function' ? node.toJSON() : node;
  return walk(json).replace(/\s+/g, ' ').trim();
}

function findByProp(root: any, prop: string): any[] {
  return root.findAll((node: any) => node.props && node.props[prop] !== undefined);
}

function byClassIncluding(root: any, needle: string): any[] {
  return root.findAll((node: any) => String(node.props?.className ?? '').includes(needle));
}

async function flush(times = 3): Promise<void> {
  for (let i = 0; i < times; i += 1) {
    await renderer.act(async () => {
      await Promise.resolve();
    });
  }
}

test('BackgroundJobsPanel（真挂载）：ACP 停止按钮 pending 态 → 失败行 → 恢复可点', async () => {
  useZhHans();
  const restoreDom = installMinimalDom();
  const stoppedIds: string[] = [];
  let acceptStop!: () => void;
  let rejectStop!: (error: Error) => void;
  const onStopJob = (id: string) => {
    stoppedIds.push(id);
    return new Promise<void>((resolve, reject) => {
      acceptStop = resolve;
      rejectStop = reject;
    });
  };
  let tree: any;
  try {
    await renderer.act(async () => {
      tree = renderer.create(
        h(BackgroundJobsPanel, { jobs: [ACP_JOB], nowMs: NOW, defaultExpanded: true, onStopJob }),
      );
    });

    // 组件级确认 ACP 呈现（不是 SSR 字符串）：徽标 + 主文案 + 命令摘要都在展开行里。
    assert.ok(findByProp(tree.root, 'data-bg-job-acp-badge').length >= 1, 'ACP 徽标');
    assert.ok(textOf(tree.root).includes('外部智能体 · mcode'), '主文案');
    assert.ok(textOf(tree.root).includes('acp:mcode 把门板加厚到 3mm'), '命令摘要');
    assert.ok(textOf(tree.root).includes('终止后台任务：外部智能体 · mcode') === false, 'aria 文案不该进正文');

    const rowStop = () => tree.root.find((node: any) => node.props?.['data-bg-job-stop'] !== undefined);
    const quickStop = () => tree.root.find((node: any) => node.props?.['data-bg-jobs-quick-stop'] !== undefined);
    assert.equal(rowStop().props.disabled, false);
    assert.equal(quickStop().props.disabled, false);

    await renderer.act(async () => {
      rowStop().props.onClick();
      await Promise.resolve();
    });
    await flush();
    assert.deepEqual(stoppedIds, [ACP_JOB.id], '点击必须把当前 job id 交给停止回调');
    assert.equal(rowStop().props.disabled, true, 'pending 时行内按钮 disabled');
    assert.equal(quickStop().props.disabled, true, 'pending 时顶部快捷按钮也 disabled');
    assert.ok(byClassIncluding(tree.root, 'animate-spin').length >= 1, 'pending 时要有 spinner');

    await renderer.act(async () => {
      rejectStop(new Error('终止后台任务失败（stub）'));
      await Promise.resolve();
    });
    await flush();
    const alert = tree.root.find((node: any) => node.props?.role === 'alert');
    assert.ok(textOf(alert).includes('终止后台任务失败（stub）'), `失败行：${textOf(alert)}`);
    assert.equal(rowStop().props.disabled, false, '失败后恢复可点');
    assert.equal(byClassIncluding(tree.root, 'animate-spin').length, 0, '失败后 spinner 必须消失');

    // 成功路径：pending 结束后同样要清空（否则会永远转圈）。
    await renderer.act(async () => {
      rowStop().props.onClick();
      await Promise.resolve();
    });
    await flush();
    assert.equal(rowStop().props.disabled, true);
    await renderer.act(async () => {
      acceptStop();
      await Promise.resolve();
    });
    await flush();
    assert.equal(rowStop().props.disabled, false);
    assert.equal(tree.root.findAll((node: any) => node.props?.role === 'alert').length, 0);
  } finally {
    if (tree) {
      await renderer.act(async () => {
        tree.unmount();
      });
    }
    restoreDom();
  }
});

test('BackgroundJobLogModal（真挂载）：ACP 标题/sessionId 行存在，复制按钮把 sessionId 写进剪贴板', async () => {
  useZhHans();
  const restoreDom = installMinimalDom();
  // BackgroundJobLogModal 对 running 任务用 window.setInterval 轮询；最小 DOM 桩只给了 setTimeout。
  (window as any).setInterval = setInterval;
  (window as any).clearInterval = clearInterval;
  const writes: string[] = [];
  const nav = (globalThis as unknown as { navigator?: any }).navigator;
  let restoreClipboard: () => void = () => {};
  const clipboard = { writeText: async (text: string) => { writes.push(text); } };
  if (nav && typeof nav === 'object') {
    Object.defineProperty(nav, 'clipboard', { value: clipboard, configurable: true });
    restoreClipboard = () => {
      try {
        delete nav.clipboard;
      } catch {
        // Navigator 上删不掉也无所谓：测试进程用完就退。
      }
    };
  } else {
    Object.defineProperty(globalThis, 'navigator', { value: { clipboard }, configurable: true });
    restoreClipboard = () => {
      delete (globalThis as unknown as { navigator?: unknown }).navigator;
    };
  }

  const originalFetch = (globalThis as unknown as { fetch: any }).fetch;
  (globalThis as unknown as { fetch: any }).fetch = async () => {
    const payload = {
      job: ACP_JOB,
      content: '[acp] agent=mcode cwd=/mnt/www\nstep-1;',
      totalBytes: 32,
      offsetBytes: 0,
      truncated: false,
    };
    const text = JSON.stringify(payload);
    return { ok: true, status: 200, json: async () => payload, text: async () => text };
  };

  let tree: any;
  try {
    await renderer.act(async () => {
      tree = renderer.create(
        h(BackgroundJobLogModal, {
          open: true,
          onOpenChange: () => {},
          conversationId: '101',
          job: ACP_JOB,
          onStopJob: async () => {},
        }),
      );
    });
    await renderer.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });

    const body = textOf(tree.root);
    assert.ok(body.includes('外部智能体日志 · mcode'), `ACP 标题：${body.slice(0, 200)}`);
    assert.ok(body.includes('会话 ID'), 'sessionId 行');
    assert.ok(body.includes(ACP_JOB.acpSessionId), 'sessionId 值');
    const copyBtn = tree.root.find((node: any) => node.props?.['data-bg-job-copy-session'] !== undefined);
    await renderer.act(async () => {
      copyBtn.props.onClick();
      await Promise.resolve();
    });
    await flush();
    assert.deepEqual(writes, [ACP_JOB.acpSessionId], '复制按钮必须写 ACP sessionId，而不是日志正文');
    assert.ok(textOf(tree.root).includes('已复制'), '复制后要有反馈文案');

    // 停止失败：弹窗内的错误行（不是控制台）。
    let rejectStop!: (error: Error) => void;
    const tree2Props = {
      open: true,
      onOpenChange: () => {},
      conversationId: '101',
      job: ACP_JOB,
      onStopJob: () => new Promise<void>((_resolve, reject) => { rejectStop = reject; }),
    };
    await renderer.act(async () => {
      tree.unmount();
      tree = renderer.create(h(BackgroundJobLogModal, tree2Props));
    });
    await renderer.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    const stopBtn = tree.root.find(
      (node: any) => node.props?.onClick && String(node.props?.children ?? '').length >= 0 && node.type === 'button' && textOf(node).includes('终止'),
    );
    await renderer.act(async () => {
      stopBtn.props.onClick();
      await Promise.resolve();
    });
    await renderer.act(async () => {
      rejectStop(new Error('终止后台任务失败（modal stub）'));
      await Promise.resolve();
    });
    await flush();
    assert.ok(textOf(tree.root).includes('终止后台任务失败（modal stub）'), '弹窗内要有失败行');
  } finally {
    if (tree) {
      await renderer.act(async () => {
        tree.unmount();
      });
    }
    (globalThis as unknown as { fetch: any }).fetch = originalFetch;
    restoreClipboard();
    restoreDom();
  }
});

test('入口唯一 + 文案同源：聊天区 / 工作台各一处入口，ACP key 三语齐全', () => {
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(ts|tsx)$/.test(entry.name)) files.push(full);
    }
  };
  walk(webSrcRoot);
  const sourceOf = (file: string) => fs.readFileSync(file, 'utf8');
  const count = (needle: string) =>
    files.filter((file) => !file.endsWith('BackgroundJobsPanel.tsx') && !file.endsWith('BackgroundJobsSection.tsx'))
      .reduce((total, file) => total + (sourceOf(file).match(new RegExp(needle, 'g'))?.length ?? 0), 0);

  assert.equal(count('<BackgroundJobsPanel'), 1, '聊天区只允许一个后台任务入口');
  assert.equal(count('<BackgroundJobsSection'), 1, '工作台只允许一个后台任务区块');

  // 三处 ACP 文案都来自 i18n key，组件里不许再写一套硬编码中文。
  const panel = readWebSource('features/chat/area/BackgroundJobsPanel.tsx');
  const modal = readWebSource('features/chat/area/BackgroundJobLogModal.tsx');
  const section = readWebSource('features/inspector/BackgroundJobsSection.tsx');
  // 注释里出现中文是允许的（说明文案），只检查真正的代码行。
  const codeOnly = (source: string) =>
    source
      .split('\n')
      .filter((line) => !/^\s*(\*|\/\/|\/\*)/.test(line))
      .join('\n');
  for (const [label, source] of [['panel', panel], ['modal', modal], ['section', section]] as const) {
    const code = codeOnly(source);
    assert.equal(code.includes('外部智能体 ·'), false, `${label} 里不许硬编码主文案`);
    assert.equal(code.includes('外部智能体日志'), false, `${label} 里不许硬编码日志标题`);
  }
  assert.ok(panel.includes("translate('chat.bg.acpPrimary'"));
  assert.ok(panel.includes("translate('chat.bg.acpLogTitle'"));
  assert.ok(section.includes('bgJobPrimaryLabel'));
  assert.ok(modal.includes('bgJobLogTitle'));

  const keys = [
    'chat.bg.acpBadge',
    'chat.bg.acpPrimary',
    'chat.bg.acpPlain',
    'chat.bg.acpLogTitle',
    'chat.bg.acpLogTitlePlain',
    'chat.bg.sessionIdLabel',
    'chat.bg.copySession',
    'chat.bg.copySessionAria',
  ];
  for (const key of keys) {
    for (const locale of ['zh-Hans', 'zh-Hant', 'en']) {
      assert.ok(LOCALE_MESSAGES[locale]?.[key], `${locale} 缺 key ${key}`);
    }
    const values = ['zh-Hans', 'zh-Hant', 'en'].map((locale) => LOCALE_MESSAGES[locale]![key]!);
    const placeholders = values.map((value) => (value.match(/\{\w+\}/g) ?? []).sort().join(','));
    assert.equal(new Set(placeholders).size, 1, `${key} 三个语言的占位符不一致：${JSON.stringify(values)}`);
  }
});
