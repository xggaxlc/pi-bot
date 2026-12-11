/**
 * 剪贴板写入的真实结果（`web/src/lib/clipboard.ts`）。
 *
 * 这几条都是在钉住同一类线上事故：**界面说「已复制」，粘贴出来是空的**。
 * 成因有三条，缺一条测试就会复发：
 * 1. 非安全上下文（局域网 http 地址）没有 `navigator.clipboard`，必须退回 execCommand；
 * 2. `execCommand('copy')` 失败只返回 `false`、不抛异常，不看返回值就会谎报成功；
 * 3. 非安全上下文要**直接**走 execCommand —— 先 await 一次注定被拒的 clipboard 写入，
 *    用户手势过期，兜底也会被拒。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { h, importWeb } from './helpers/web.js';
import { installMinimalDom, renderElement, renderer } from './helpers/web-render.js';

type GlobalName = 'navigator' | 'window' | 'document';

const { copyText } = (await importWeb('lib/clipboard')) as {
  copyText: (text: string) => Promise<boolean>;
};

/** 临时替换全局对象，跑完无论如何都还原（node 的 `navigator` 是只读 getter，必须用 defineProperty）。 */
async function withGlobals<T>(
  values: Partial<Record<GlobalName, unknown>>,
  fn: () => Promise<T> | T,
): Promise<T> {
  const undo: Array<() => void> = [];
  for (const [name, value] of Object.entries(values)) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    undo.push(() => {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete (globalThis as Record<string, unknown>)[name];
    });
  }
  try {
    return await fn();
  } finally {
    for (const step of undo.reverse()) step();
  }
}

/** 一个够 copyWithExecCommand 用的假 document；`calls` 记录它走过的分支。 */
function fakeDocument(execResult: boolean) {
  const calls: string[] = [];
  const area = {
    value: '',
    style: {} as Record<string, string>,
    setAttribute: () => {},
    focus: () => calls.push('focus'),
    select: () => calls.push('select'),
    setSelectionRange: () => calls.push('setSelectionRange'),
  };
  const document = {
    createElement: () => area,
    body: {
      appendChild: () => calls.push('appendChild'),
      removeChild: () => calls.push('removeChild'),
    },
    execCommand: (command: string) => {
      calls.push(`execCommand:${command}`);
      return execResult;
    },
  };
  return { document, calls, area };
}

/** 不带 clipboard 的 navigator（等价于非安全上下文里浏览器的真实样子）。 */
const navigatorWithoutClipboard = { userAgent: 'test' };

test('安全上下文优先用 navigator.clipboard，成功就返回 true 且不碰 execCommand', async () => {
  const calls: string[] = [];
  const { document, calls: domCalls } = fakeDocument(true);
  const navigator = {
    clipboard: {
      writeText: async (text: string) => {
        calls.push(`clipboard:${text}`);
      },
    },
  };

  const ok = await withGlobals({ navigator, window: { isSecureContext: true }, document }, () =>
    copyText('hello'),
  );

  assert.equal(ok, true);
  assert.deepEqual(calls, ['clipboard:hello']);
  assert.deepEqual(domCalls, [], 'clipboard 成功时不应再走 textarea 兜底');
});

test('clipboard 被拒时退回 execCommand，并按 execCommand 的真实结果回报', async () => {
  const { document, calls } = fakeDocument(true);
  const navigator = {
    clipboard: {
      writeText: async () => {
        throw new Error('NotAllowedError');
      },
    },
  };

  const ok = await withGlobals({ navigator, window: { isSecureContext: true }, document }, () =>
    copyText('fallback me'),
  );

  assert.equal(ok, true);
  assert.ok(calls.includes('execCommand:copy'), '被拒后必须尝试 execCommand');
});

test('execCommand 返回 false 时 copyText 必须返回 false —— 不许谎报「已复制」', async () => {
  const { document } = fakeDocument(false);

  const ok = await withGlobals({ navigator: navigatorWithoutClipboard, document }, () =>
    copyText('blocked'),
  );

  assert.equal(ok, false);
});

test('非安全上下文（局域网 http）直接走 execCommand，不先浪费一次被拒的 clipboard 写入', async () => {
  const clipboardCalls: string[] = [];
  const { document, calls } = fakeDocument(true);
  const navigator = {
    clipboard: {
      writeText: async (text: string) => {
        clipboardCalls.push(text);
      },
    },
  };

  const ok = await withGlobals({ navigator, window: { isSecureContext: false }, document }, () =>
    copyText('insecure origin'),
  );

  assert.equal(ok, true);
  assert.deepEqual(clipboardCalls, [], '非安全上下文不该先 await clipboard —— await 完手势就过期了');
  assert.ok(calls.includes('execCommand:copy'));
});

test('没有 document（SSR）时返回 false 而不是抛异常', async () => {
  const ok = await withGlobals({ navigator: navigatorWithoutClipboard }, () =>
    copyText('server side'),
  );
  assert.equal(ok, false);
});

test('空文本直接 false，不碰任何浏览器 API', async () => {
  const { document, calls } = fakeDocument(true);
  const clipboardCalls: string[] = [];
  const navigator = {
    clipboard: {
      writeText: async (text: string) => {
        clipboardCalls.push(text);
      },
    },
  };

  const ok = await withGlobals({ navigator, window: { isSecureContext: true }, document }, () =>
    copyText(''),
  );

  assert.equal(ok, false);
  assert.deepEqual(clipboardCalls, []);
  assert.deepEqual(calls, []);
});

/* ------------------------------------------------------------------------------------------------
 * 以下几条钉住的是**入口统一**：所有复制按钮都只能走 `lib/clipboard` 的 `copyText`。
 *
 * 未迁移前的三种病，每条都能单独复发：
 * 1. `useCopyFeedback` 在 `navigator.clipboard` 不存在时直接 `return` —— 局域网 http 地址下点了没反应；
 * 2. 失败只 catch 掉、不给失败态 —— 界面照样亮「已复制」，粘贴出来是空的；
 * 3. 各入口各写一套 clipboard→execCommand —— 修一处漏三处（AboutTab 就是这么重复的）。
 * ---------------------------------------------------------------------------------------------- */

type CopyFeedback = {
  copiedKey: string | null;
  failedKey: string | null;
  copyText: (value: string, key?: string) => void;
};

const { useCopyFeedback } = (await importWeb('features/chat/ToolInvocationPanel')) as {
  useCopyFeedback: () => CopyFeedback;
};

/** `copyText` 是 fire-and-forget（返回 void）：多跑几轮微任务才能让 `.then` 里的 setState 落地。 */
async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
}

/** 把 hook 挂到真组件树里，拿回它每一轮渲染后的返回值（`api()` 永远是最新那次）。 */
function mountHook(): { api: () => CopyFeedback; unmount: () => void } {
  let current: CopyFeedback | undefined;
  function Probe() {
    current = useCopyFeedback();
    return null;
  }
  const rendered = renderElement(h(Probe));
  return {
    api: () => {
      assert.ok(current, 'hook 还没渲染完');
      return current;
    },
    unmount: rendered.unmount,
  };
}

test('hook：局域网 http（没有 navigator.clipboard）时走 execCommand 兜底并给出成功态', async () => {
  const { document, calls } = fakeDocument(true);
  const hook = mountHook();
  try {
    await withGlobals({ navigator: navigatorWithoutClipboard, document }, async () => {
      await renderer.act(async () => {
        hook.api().copyText('hello', 'k');
        await flushMicrotasks();
      });
      assert.equal(hook.api().copiedKey, 'k', '兜底成功也要亮「已复制」');
      assert.equal(hook.api().failedKey, null);
    });
    assert.ok(calls.includes('execCommand:copy'), '没有 clipboard 时必须真的走 execCommand');
  } finally {
    hook.unmount();
  }
});

test('hook：execCommand 返回 false 时给失败态，不再谎报成功', async () => {
  const { document } = fakeDocument(false);
  const hook = mountHook();
  try {
    await withGlobals({ navigator: navigatorWithoutClipboard, document }, async () => {
      await renderer.act(async () => {
        hook.api().copyText('blocked', 'k');
        await flushMicrotasks();
      });
      assert.equal(hook.api().copiedKey, null, '写失败不能亮「已复制」');
      assert.equal(hook.api().failedKey, 'k', '失败要说出来，调用点才有「复制失败」可显示');
    });
  } finally {
    hook.unmount();
  }
});

test('hook：document 也不存在（SSR / 极端环境）时报失败态而不是抛异常', async () => {
  const hook = mountHook();
  try {
    await withGlobals({ navigator: navigatorWithoutClipboard }, async () => {
      await renderer.act(async () => {
        hook.api().copyText('server side', 'k');
        await flushMicrotasks();
      });
      assert.equal(hook.api().failedKey, 'k');
      assert.equal(hook.api().copiedKey, null);
    });
  } finally {
    hook.unmount();
  }
});

test('hook：空文本不动任何浏览器 API，也不亮任何态', async () => {
  const { document, calls } = fakeDocument(true);
  const clipboardCalls: string[] = [];
  const navigator = {
    clipboard: {
      writeText: async (text: string) => {
        clipboardCalls.push(text);
      },
    },
  };
  const hook = mountHook();
  try {
    await withGlobals({ navigator, document }, async () => {
      await renderer.act(async () => {
        hook.api().copyText('', 'k');
        await flushMicrotasks();
      });
      assert.equal(hook.api().copiedKey, null);
      assert.equal(hook.api().failedKey, null);
    });
    assert.deepEqual(clipboardCalls, []);
    assert.deepEqual(calls, []);
  } finally {
    hook.unmount();
  }
});

/** 一棵子树里的可见文案（`JSON.stringify` 不行：Radix / fiber props 里有循环引用）。 */
function visibleText(node: any): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(visibleText).join('');
  if (typeof node === 'object' && node.props) return visibleText(node.props.children);
  return '';
}

/** `react-test-renderer` 里按「这棵子树里挂着某段文案」找 `<button>`（host 节点）。 */
function findButton(root: any, label: string): any {
  const hits = root.findAll(
    (node: any) =>
      node.type === 'button'
      && (visibleText(node.props.children).includes(label) || node.props['aria-label'] === label),
  );
  assert.ok(hits.length > 0, `没找到文案为「${label}」的按钮`);
  return hits[0];
}

test('渲染：消息复制按钮在写失败时显示「复制失败」（aria-label + data-copy-failed）', async () => {
  const { document } = fakeDocument(false);
  const { MessageCopyButton } = (await importWeb('features/chat/MessageCopyButton')) as {
    MessageCopyButton: any;
  };
  const { TooltipProvider } = (await importWeb('components/Tooltip')) as { TooltipProvider: any };
  const { t } = (await importWeb('lib/i18n')) as { t: (key: string) => string };

  const restore = installMinimalDom();
  const rendered = renderElement(h(TooltipProvider, null, h(MessageCopyButton, { text: 'hello', isBot: true })));
  try {
    await withGlobals({ navigator: navigatorWithoutClipboard, document }, async () => {
      const button = findButton(rendered.root, t('chat.copy.copyAll'));
      await renderer.act(async () => {
        await button.props.onClick({ stopPropagation() {} });
      });
    });
    const after = findButton(rendered.root, t('common.copyFailed'));
    assert.equal(after.props['data-copy-failed'], '', '失败态要有稳定标记，别让测试去猜图标');
    assert.ok(
      String(after.props.title).includes(t('common.copyFailedHint')),
      'title 要提示用户手动选中复制，否则用户不知道下一步做什么',
    );
  } finally {
    rendered.unmount();
    restore();
  }
});

test('渲染：工具面板的输出复制在写失败时显示「复制失败」', async () => {
  const { document } = fakeDocument(false);
  const { ToolInvocationPanel } = (await importWeb('features/chat/ToolInvocationPanel')) as {
    ToolInvocationPanel: any;
  };
  const { t } = (await importWeb('lib/i18n')) as { t: (key: string) => string };

  const rendered = renderElement(
    h(ToolInvocationPanel, { toolName: 'bash', toolArgs: { command: 'echo hi' }, output: 'hi' }),
  );
  try {
    await withGlobals({ navigator: navigatorWithoutClipboard, document }, async () => {
      const button = findButton(rendered.root, t('chat.stepDialog.copyOutput'));
      await renderer.act(async () => {
        await button.props.onClick();
      });
    });
    const after = findButton(rendered.root, t('common.copyFailed'));
    assert.ok(String(after.props.title).includes(t('common.copyFailedHint')));
  } finally {
    rendered.unmount();
  }
});

test('静态：web/src 里除 lib/clipboard.ts 外不允许出现裸的剪贴板写入', async () => {
  const { listWebSources } = (await import('./helpers/web-ast.js')) as { listWebSources: () => string[] };
  const { readWebSource } = (await import('./helpers/web.js')) as { readWebSource: (rel: string) => string };
  /** 去掉注释再匹配：`PromptPreviewSection` 的说明注释里就写着 `navigator.clipboard`。 */
  const stripComments = (source: string): string =>
    source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

  const offenders: string[] = [];
  for (const rel of listWebSources()) {
    if (rel === 'lib/clipboard.ts') continue;
    const code = stripComments(readWebSource(rel));
    if (/navigator\s*\.\s*clipboard/.test(code)) offenders.push(`${rel}: navigator.clipboard`);
    if (/execCommand\(\s*['"]copy['"]\s*\)/.test(code)) offenders.push(`${rel}: execCommand('copy')`);
  }
  assert.deepEqual(offenders, [], '复制入口必须统一走 lib/clipboard 的 copyText');

  const hookSource = stripComments(readWebSource('features/chat/ToolInvocationPanel.tsx'));
  assert.ok(
    /from '\.\.\/\.\.\/lib\/clipboard'/.test(hookSource),
    'useCopyFeedback 必须复用 lib/clipboard，不要自己再写一份 clipboard/execCommand',
  );
});
