import assert from 'node:assert/strict';
import test from 'node:test';
import { importWeb } from './helpers/web.js';

// 草稿规则是纯逻辑（Storage 可注入），根测试运行器能直接 import `web/src/lib/drafts.ts`：文件里只有类型位置
// 提到 `Storage`，不需要 DOM。与 test/unread-indicators.test.ts 同一套做法。
const { DRAFT_KEY_PREFIX, draftStorageKey, readDraft, writeDraft } = await importWeb('features/chat/lib/drafts');

/** 最少够用的 `Storage`：只在内存里，且可以模拟隐私模式 / 配额写失败。 */
class FakeStorage {
  private map = new Map<string, string>();
  throwOnWrite = false;
  throwOnRead = false;

  getItem(key: string): string | null {
    if (this.throwOnRead) throw new Error('SecurityError');
    return this.map.has(key) ? (this.map.get(key) as string) : null;
  }

  setItem(key: string, value: string): void {
    if (this.throwOnWrite) throw new Error('QuotaExceededError');
    this.map.set(key, value);
  }

  removeItem(key: string): void {
    this.map.delete(key);
  }

  clear(): void {
    this.map.clear();
  }

  key(index: number): string | null {
    return [...this.map.keys()][index] ?? null;
  }

  get length(): number {
    return this.map.size;
  }
}

const storage = (): FakeStorage => new FakeStorage();
const asStorage = (store: FakeStorage): Storage => store as unknown as Storage;

// ------------------------------------------------------------------ key 格式

test('draft key is namespaced per bot', () => {
  assert.equal(DRAFT_KEY_PREFIX, 'pibot:draft:');
  assert.equal(draftStorageKey('bot-8rfn'), 'pibot:draft:bot-8rfn');
  assert.equal(draftStorageKey('  bot-8rfn  '), 'pibot:draft:bot-8rfn');
});

test('no active bot means no storage key, so the draft never leaves memory', () => {
  // 无 activeBot 时行为与旧实现一致：能打字，草稿不落盘（也不会写出 `pibot:draft:undefined`）。
  assert.equal(draftStorageKey(undefined), null);
  assert.equal(draftStorageKey(null), null);
  assert.equal(draftStorageKey(''), null);
  assert.equal(draftStorageKey('   '), null);
});

// ------------------------------------------------------------------ 读写

test('drafts of two bots do not leak into each other', () => {
  const store = storage();
  writeDraft('bot-a', '给 A 的草稿', asStorage(store));
  writeDraft('bot-b', '给 B 的草稿', asStorage(store));

  assert.equal(readDraft('bot-a', asStorage(store)), '给 A 的草稿');
  assert.equal(readDraft('bot-b', asStorage(store)), '给 B 的草稿');
  assert.equal(readDraft('bot-c', asStorage(store)), '', 'a bot without a draft starts empty');
  assert.equal(store.getItem('pibot:draft:bot-a'), '给 A 的草稿');
});

test('a bot switched away from keeps its draft (survives the switch, same as a reload)', () => {
  const store = storage();
  // 打字 → 写盘；切到别的 Bot 后再切回来，草稿还在。
  writeDraft('bot-a', '半句话', asStorage(store));
  writeDraft('bot-b', '', asStorage(store)); // 切走时 B 没有草稿，删除是 no-op
  writeDraft('bot-a', readDraft('bot-a', asStorage(store)), asStorage(store)); // 切回时的「先存后取」
  assert.equal(readDraft('bot-a', asStorage(store)), '半句话');
});

test('empty text removes the key instead of leaving an empty draft behind', () => {
  const store = storage();
  writeDraft('bot-a', '要发的内容', asStorage(store));
  assert.equal(store.length, 1);

  writeDraft('bot-a', '', asStorage(store));
  assert.equal(store.length, 0, 'an empty draft must not stay in localStorage');
  assert.equal(readDraft('bot-a', asStorage(store)), '');

  writeDraft('bot-a', '   \n  ', asStorage(store));
  assert.equal(store.length, 0, 'whitespace-only text is not a draft either');
});

test('a cleared draft does not touch other bots', () => {
  const store = storage();
  writeDraft('bot-a', 'A 的草稿', asStorage(store));
  writeDraft('bot-b', 'B 的草稿', asStorage(store));
  writeDraft('bot-a', '', asStorage(store)); // 发送成功：只清当前 Bot

  assert.equal(readDraft('bot-a', asStorage(store)), '');
  assert.equal(readDraft('bot-b', asStorage(store)), 'B 的草稿');
});

test('writing without a draft key is a no-op, not a crash', () => {
  const store = storage();
  writeDraft(undefined, '没有 Bot 时打的字', asStorage(store));
  assert.equal(store.length, 0);
  assert.equal(readDraft(undefined, asStorage(store)), '');
});

// ------------------------------------------------------------------ 异常兜底

test('a read failure degrades to an empty draft', () => {
  const store = storage();
  writeDraft('bot-a', '草稿', asStorage(store));
  store.throwOnRead = true; // 隐私模式下 getItem 抛 SecurityError
  assert.equal(readDraft('bot-a', asStorage(store)), '');
});

test('a write failure (quota / private mode) is swallowed', () => {
  const store = storage();
  store.throwOnWrite = true;
  assert.doesNotThrow(() => writeDraft('bot-a', '草稿', asStorage(store)));
  assert.equal(store.getItem('pibot:draft:bot-a'), null);
});

test('no browser storage at all (node / SSR) never throws', () => {
  // 没有 window 时不落盘、读到空串 —— 输入框仍可用。
  assert.doesNotThrow(() => writeDraft('bot-a', '草稿'));
  assert.equal(readDraft('bot-a'), '');
});

test('a getter that throws is treated like missing storage', () => {
  const origWindow = globalThis.window;
  try {
    // @ts-expect-error 模拟禁 cookie：读 window.localStorage 本身抛错
    globalThis.window = {
      get localStorage(): Storage {
        throw new Error('SecurityError');
      },
    };
    assert.doesNotThrow(() => writeDraft('bot-a', '草稿'));
    assert.equal(readDraft('bot-a'), '');
  } finally {
    if (origWindow === undefined) {
      // @ts-expect-error test-only teardown
      delete globalThis.window;
    } else {
      globalThis.window = origWindow;
    }
  }
});
