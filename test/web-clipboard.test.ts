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
import { importWeb } from './helpers/web.js';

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
