import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';

import { h, importWeb, readWebSource, renderUi, webRoot } from './helpers/web.js';
import { installMinimalDom } from './helpers/web-render.js';

const { shouldUseMobileAttachMenu } = await importWeb<{
  shouldUseMobileAttachMenu: () => boolean;
}>('features/chat/Composer');
const {
  pickFilesViaSystemOrInput,
  isAbortError,
  canUseSystemFilePicker,
  __resetSystemPickerStateForTests,
} = await importWeb<{
  isAbortError: (err: unknown) => boolean;
  canUseSystemFilePicker: (host?: { showOpenFilePicker?: unknown; isSecureContext?: boolean } | null) => boolean;
  __resetSystemPickerStateForTests: () => void;
  pickFilesViaSystemOrInput: (params: {
    host?: {
      showOpenFilePicker?: (opts?: { multiple?: boolean }) => Promise<Array<{ getFile: () => Promise<File> }>>;
      isSecureContext?: boolean;
    } | null;
    fallbackClick: () => void;
    onFiles: (files: File[]) => void;
  }) => Promise<{ result: 'picker' | 'cancelled' | 'fallback' | 'empty'; failedCount: number }>;
}>('features/chat/composer/attachPicker');
const { ComposerAttachMenu } = await importWeb<{
  ComposerAttachMenu: any;
}>('features/chat/composer/ComposerAttachMenu');
const { TooltipProvider } = await importWeb<{ TooltipProvider: any }>('components/Tooltip');

const requireFromWeb = createRequire(path.join(webRoot, 'package.json'));
const { act, create } = requireFromWeb('react-test-renderer') as {
  act: (fn: () => void | Promise<void>) => Promise<void>;
  create: (element: any, options?: { createNodeMock?: (element: any) => any }) => any;
};

function makeMatchMedia(coarse: boolean) {
  return (query: string) => ({
    matches: coarse && query === '(pointer: coarse)',
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  });
}

test('shouldUseMobileAttachMenu: distinguishes mobile/coarse devices from desktop touchscreen laptops', () => {
  const origWindow = globalThis.window;
  const origNavigator = globalThis.navigator;

  try {
    // @ts-expect-error test-only teardown
    delete globalThis.window;
    // @ts-expect-error test-only teardown
    delete globalThis.navigator;
    assert.equal(shouldUseMobileAttachMenu(), false, 'SSR environment must return false');

    // @ts-expect-error mock window
    globalThis.window = { matchMedia: makeMatchMedia(false) };
    // @ts-expect-error mock navigator
    globalThis.navigator = {
      maxTouchPoints: 0,
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_7) AppleWebKit/537.36',
    };
    assert.equal(shouldUseMobileAttachMenu(), false, 'Desktop mouse environment must return false');

    // Windows touchscreen laptop: maxTouchPoints > 0 but pointer is fine
    // @ts-expect-error mock navigator
    globalThis.navigator = {
      maxTouchPoints: 10,
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/135.0.0.0',
    };
    assert.equal(
      shouldUseMobileAttachMenu(),
      false,
      'Desktop touchscreen laptop with pointer: fine must stay single-click desktop mode',
    );

    // Coarse pointer (phones, tablets, iPadOS desktop-mode UA)
    // @ts-expect-error mock window
    globalThis.window = { matchMedia: makeMatchMedia(true) };
    assert.equal(shouldUseMobileAttachMenu(), true, 'pointer: coarse must return true');

    // Mobile OS UAs even if matchMedia is missing or returns false
    // @ts-expect-error mock window
    globalThis.window = { matchMedia: makeMatchMedia(false) };
    for (const ua of [
      'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/135.0.0.0 Mobile Safari/537.36',
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148',
      'Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15',
      'Mozilla/5.0 (iPod touch; CPU iPhone OS 15_0 like Mac OS X) AppleWebKit/605.1.15',
      'Mozilla/5.0 (Phone; OpenHarmony 5.0) AppleWebKit/537.36 ArkWeb/4.1.6.1',
      'Mozilla/5.0 (Linux; HarmonyOS 4.2) AppleWebKit/537.36 Mobile',
    ]) {
      // @ts-expect-error mock navigator
      globalThis.navigator = { maxTouchPoints: 5, userAgent: ua };
      assert.equal(shouldUseMobileAttachMenu(), true, `Mobile UA should return true: ${ua}`);
    }
  } finally {
    if (origWindow !== undefined) globalThis.window = origWindow;
    else {
      // @ts-expect-error test-only teardown
      delete globalThis.window;
    }
    if (origNavigator !== undefined) globalThis.navigator = origNavigator;
    else {
      // @ts-expect-error test-only teardown
      delete globalThis.navigator;
    }
  }
});

test('pickFilesViaSystemOrInput: invokes showOpenFilePicker synchronously, handles cancel, fallback, and partial read errors', async () => {
  __resetSystemPickerStateForTests();
  const samplePdf = new File(['%PDF-1.7'], 'spec.pdf', { type: 'application/pdf' });
  const sampleTxt = new File(['hello'], 'notes.txt', { type: 'text/plain' });
  try {

  // 1. Secure context with showOpenFilePicker -> synchronous call + delivers File[]
  {
    let pickerCalledSync = false;
    let passedOptions: { multiple?: boolean } | undefined;
    let fallbackCalled = false;
    let delivered: File[] = [];

    const promise = pickFilesViaSystemOrInput({
      host: {
        isSecureContext: true,
        showOpenFilePicker(opts) {
          pickerCalledSync = true;
          passedOptions = opts;
          return Promise.resolve([{ getFile: async () => samplePdf }]);
        },
      },
      fallbackClick: () => {
        fallbackCalled = true;
      },
      onFiles: (files) => {
        delivered = files;
      },
    });

    assert.equal(pickerCalledSync, true, 'showOpenFilePicker must be invoked synchronously within user gesture');
    assert.deepEqual(passedOptions, { multiple: true });
    assert.deepEqual(await promise, { result: 'picker', failedCount: 0 });
    assert.equal(fallbackCalled, false);
    assert.deepEqual(delivered, [samplePdf]);
  }

  // 2. AbortError (async rejection) -> silent cancel, no fallback, does not disable system picker
  {
    let fallbackCalled = false;
    let deliveredCount = 0;
    let pickerCalls = 0;
    const abortErr = new DOMException('User cancelled', 'AbortError');
    assert.equal(isAbortError(abortErr), true);
    const abortHost = {
      isSecureContext: true,
      showOpenFilePicker: () => {
        pickerCalls += 1;
        return Promise.reject(abortErr);
      },
    };

    const res = await pickFilesViaSystemOrInput({
      host: abortHost,
      fallbackClick: () => {
        fallbackCalled = true;
      },
      onFiles: (files) => {
        deliveredCount += files.length;
      },
    });

    assert.deepEqual(res, { result: 'cancelled', failedCount: 0 });
    assert.equal(fallbackCalled, false);
    assert.equal(deliveredCount, 0);
    assert.equal(canUseSystemFilePicker(abortHost), true, 'AbortError must not disable system picker');

    const retryRes = await pickFilesViaSystemOrInput({
      host: abortHost,
      fallbackClick: () => {
        fallbackCalled = true;
      },
      onFiles: () => {},
    });
    assert.deepEqual(retryRes, { result: 'cancelled', failedCount: 0 });
    assert.equal(pickerCalls, 2, 'Subsequent call after AbortError must still try showOpenFilePicker');
    assert.equal(fallbackCalled, false);
  }

  // 3. AbortError (sync throw) -> silent cancel, no fallback, does not disable system picker
  {
    let fallbackCalled = false;
    const abortHost = {
      isSecureContext: true,
      showOpenFilePicker: () => {
        throw { name: 'AbortError' };
      },
    };
    const res = await pickFilesViaSystemOrInput({
      host: abortHost,
      fallbackClick: () => {
        fallbackCalled = true;
      },
      onFiles: () => {},
    });
    assert.deepEqual(res, { result: 'cancelled', failedCount: 0 });
    assert.equal(fallbackCalled, false);
    assert.equal(canUseSystemFilePicker(abortHost), true, 'Sync AbortError must not disable system picker');
  }

  // 4a. Non-AbortError (sync throw) -> synchronous fallback, keeps system picker enabled
  {
    let fallbackCalledSync = false;
    const syncHost = {
      isSecureContext: true,
      showOpenFilePicker: () => {
        throw new DOMException('Blocked', 'SecurityError');
      },
    };
    const promise = pickFilesViaSystemOrInput({
      host: syncHost,
      fallbackClick: () => {
        fallbackCalledSync = true;
      },
      onFiles: () => {},
    });
    assert.equal(fallbackCalledSync, true, 'Sync non-AbortError fallback must run synchronously');
    assert.deepEqual(await promise, { result: 'fallback', failedCount: 0 });
    assert.equal(canUseSystemFilePicker(syncHost), true, 'Sync throw stays inside gesture and should not disable picker');
  }

  // 4b. Non-AbortError (async reject) -> best-effort fallback, disables system picker so next click falls back synchronously
  for (const errName of ['SecurityError', 'NotAllowedError'] as const) {
    __resetSystemPickerStateForTests();
    let pickerCalls = 0;
    let fallbackCalls = 0;
    const host = {
      isSecureContext: true,
      showOpenFilePicker: () => {
        pickerCalls += 1;
        return Promise.reject(new DOMException('Blocked', errName));
      },
    };

    const firstRes = await pickFilesViaSystemOrInput({
      host,
      fallbackClick: () => {
        fallbackCalls += 1;
      },
      onFiles: () => {},
    });
    assert.deepEqual(firstRes, { result: 'fallback', failedCount: 0 }, `Async ${errName} must return fallback`);
    assert.equal(pickerCalls, 1);
    assert.equal(fallbackCalls, 1, `Async ${errName} should still attempt best-effort fallback`);
    assert.equal(canUseSystemFilePicker(host), false, `Async ${errName} must disable system picker for session`);

    let secondFallbackSync = false;
    const secondPromise = pickFilesViaSystemOrInput({
      host,
      fallbackClick: () => {
        fallbackCalls += 1;
        secondFallbackSync = true;
      },
      onFiles: () => {},
    });
    assert.equal(secondFallbackSync, true, `Second call after async ${errName} must fall back synchronously`);
    assert.equal(pickerCalls, 1, `Second call after async ${errName} must bypass showOpenFilePicker`);
    assert.equal(fallbackCalls, 2);
    assert.deepEqual(await secondPromise, { result: 'fallback', failedCount: 0 });
  }
  __resetSystemPickerStateForTests();

  // 5. Missing API or insecure context (plain HTTP) -> synchronous fallback
  for (const host of [
    null,
    undefined,
    { isSecureContext: true },
    { isSecureContext: false, showOpenFilePicker: async () => [] },
  ]) {
    assert.equal(canUseSystemFilePicker(host), false);
    let fallbackCalledSync = false;
    const promise = pickFilesViaSystemOrInput({
      host,
      fallbackClick: () => {
        fallbackCalledSync = true;
      },
      onFiles: () => {},
    });
    assert.equal(fallbackCalledSync, true, 'Fallback click must execute synchronously');
    assert.deepEqual(await promise, { result: 'fallback', failedCount: 0 });
  }

  // 6. Partial getFile() failure still delivers readable files; all failed returns empty without fallback
  {
    let fallbackCalled = false;
    let delivered: File[] = [];
    const partialRes = await pickFilesViaSystemOrInput({
      host: {
        isSecureContext: true,
        showOpenFilePicker: async () => [
          { getFile: async () => { throw new Error('unreadable'); } },
          { getFile: async () => sampleTxt },
        ],
      },
      fallbackClick: () => {
        fallbackCalled = true;
      },
      onFiles: (files) => {
        delivered = files;
      },
    });
    assert.deepEqual(partialRes, { result: 'picker', failedCount: 1 });
    assert.equal(fallbackCalled, false);
    assert.deepEqual(delivered, [sampleTxt]);

    let emptyDelivered = false;
    const emptyRes = await pickFilesViaSystemOrInput({
      host: {
        isSecureContext: true,
        showOpenFilePicker: async () => [{ getFile: async () => { throw new Error('gone'); } }],
      },
      fallbackClick: () => {
        fallbackCalled = true;
      },
      onFiles: () => {
        emptyDelivered = true;
      },
    });
    assert.deepEqual(emptyRes, { result: 'empty', failedCount: 1 });
    assert.equal(fallbackCalled, false);
    assert.equal(emptyDelivered, false);

    // Fulfilled handle returning empty value counts as failure too
    let nullDelivered = false;
    const nullRes = await pickFilesViaSystemOrInput({
      host: {
        isSecureContext: true,
        showOpenFilePicker: async () => [{ getFile: async () => null as unknown as File }],
      },
      fallbackClick: () => {
        fallbackCalled = true;
      },
      onFiles: () => {
        nullDelivered = true;
      },
    });
    assert.deepEqual(nullRes, { result: 'empty', failedCount: 1 });
    assert.equal(fallbackCalled, false);
    assert.equal(nullDelivered, false);

    // Empty handle list returns empty with failedCount=0
    const zeroRes = await pickFilesViaSystemOrInput({
      host: {
        isSecureContext: true,
        showOpenFilePicker: async () => [],
      },
      fallbackClick: () => {
        fallbackCalled = true;
      },
      onFiles: () => {
        nullDelivered = true;
      },
    });
    assert.deepEqual(zeroRes, { result: 'empty', failedCount: 0 });
    assert.equal(fallbackCalled, false);
    assert.equal(nullDelivered, false);

    // Synchronous throw from handle.getFile() is captured by Promise.allSettled instead of escaping
    const okSyncFile = new File(['ok'], 'ok.txt', { type: 'text/plain' });
    const deliveredSync: File[] = [];
    const syncAllFail = await pickFilesViaSystemOrInput({
      host: {
        isSecureContext: true,
        showOpenFilePicker: async () => [
          {
            getFile: () => {
              throw new Error('sync throw 1');
            },
          },
          {
            getFile: () => {
              throw new Error('sync throw 2');
            },
          },
        ],
      },
      fallbackClick: () => {
        fallbackCalled = true;
      },
      onFiles: (files) => deliveredSync.push(...files),
    });
    assert.deepEqual(syncAllFail, { result: 'empty', failedCount: 2 });
    assert.deepEqual(deliveredSync, []);
    assert.equal(fallbackCalled, false);

    const syncPartial = await pickFilesViaSystemOrInput({
      host: {
        isSecureContext: true,
        showOpenFilePicker: async () => [
          { getFile: async () => okSyncFile },
          {
            getFile: () => {
              throw new Error('sync throw partial');
            },
          },
        ],
      },
      fallbackClick: () => {
        fallbackCalled = true;
      },
      onFiles: (files) => deliveredSync.push(...files),
    });
    assert.deepEqual(syncPartial, { result: 'picker', failedCount: 1 });
    assert.deepEqual(deliveredSync, [okSyncFile]);
    assert.equal(fallbackCalled, false);
  }
  } finally {
    __resetSystemPickerStateForTests();
  }
});

test('ComposerAttachMenu static render: closed keeps 3 inputs mounted (file omits accept); open shows localized menu', async () => {
  const closedHtml = await renderUi(
    h(ComposerAttachMenu, { onFiles: () => {}, open: false, forceMobileMenu: true }),
  );
  assert.ok(closedHtml.includes('data-composer-attach-trigger'), 'Must render + trigger');
  assert.ok(closedHtml.includes('aria-label="添加图片、文档或文件"'));
  assert.ok(closedHtml.includes('aria-expanded="false"'));
  assert.ok(!closedHtml.includes('data-composer-attach-panel'), 'Closed state must not render menu panel');

  const fileInputMatch = closedHtml.match(/<input[^>]*data-composer-file-input="file"[^>]*>/);
  assert.ok(fileInputMatch, 'File input must stay mounted while closed');
  assert.ok(fileInputMatch[0].includes('multiple'), 'File input must support multiple selection');
  assert.ok(!fileInputMatch[0].includes('accept='), 'File input must omit accept attribute');

  const imageInputMatch = closedHtml.match(/<input[^>]*data-composer-file-input="image"[^>]*>/);
  assert.ok(imageInputMatch, 'Image input must stay mounted while closed');
  assert.ok(imageInputMatch[0].includes('multiple'));
  assert.ok(imageInputMatch[0].includes('accept="image/*"'));

  const cameraInputMatch = closedHtml.match(/<input[^>]*data-composer-file-input="camera"[^>]*>/);
  assert.ok(cameraInputMatch, 'Camera input must stay mounted while closed');
  assert.ok(cameraInputMatch[0].includes('accept="image/*"'));
  assert.ok(cameraInputMatch[0].includes('capture="environment"'));

  const openHtml = await renderUi(
    h(ComposerAttachMenu, { onFiles: () => {}, open: true, forceMobileMenu: true }),
  );
  assert.ok(openHtml.includes('data-composer-attach-panel'));
  assert.ok(openHtml.includes('data-side="top"'));
  assert.ok(openHtml.includes('animate-popover-in'));
  assert.ok(openHtml.includes('role="group"'));
  assert.ok(openHtml.includes('aria-expanded="true"'));
  assert.ok(openHtml.includes('选择文件'));
  assert.ok(openHtml.includes('选择图片'));
  assert.ok(openHtml.includes('拍照'));
});

test('ComposerAttachMenu interactions: desktop clicks file input directly; mobile menu routes file/image/camera correctly', async () => {
  __resetSystemPickerStateForTests();
  const restoreDom = installMinimalDom();
  const globals = globalThis as unknown as Record<string, unknown>;
  const win = globals.window as Record<string, unknown>;
  globals.IS_REACT_ACT_ENVIRONMENT = true;

  const makeMockNode = (clickCounts: Record<string, number>, key?: string) => ({
    style: {},
    click: () => {
      if (key) clickCounts[key] = (clickCounts[key] ?? 0) + 1;
    },
    focus() {},
    blur() {},
    contains: () => false,
    addEventListener() {},
    removeEventListener() {},
    getAttribute: () => null,
    setAttribute() {},
    removeAttribute() {},
    getBoundingClientRect: () => ({ top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 }),
  });

  const mountMenu = async (opts: {
    forceMobileMenu: boolean;
    onFiles?: (files: File[]) => void;
    onPickError?: (message: string) => void;
  }) => {
    const clickCounts: Record<string, number> = { file: 0, image: 0, camera: 0 };
    let tree: any;
    await act(async () => {
      tree = create(
        h(
          TooltipProvider,
          null,
          h(ComposerAttachMenu, {
            onFiles: opts.onFiles ?? (() => {}),
            onPickError: opts.onPickError,
            forceMobileMenu: opts.forceMobileMenu,
          }),
        ),
        {
          createNodeMock: (el: any) =>
            makeMockNode(clickCounts, el?.props?.['data-composer-file-input']),
        },
      );
    });
    return { tree, clickCounts };
  };

  try {
    // Desktop mode: single click opens file input directly, no popover
    {
      const { tree, clickCounts } = await mountMenu({ forceMobileMenu: false });
      try {
        const trigger = tree.root.findByProps({ 'data-composer-attach-trigger': '' });
        await act(async () => {
          trigger.props.onClick();
        });
        assert.deepEqual(clickCounts, { file: 1, image: 0, camera: 0 });
        assert.equal(tree.root.findAllByProps({ 'data-composer-attach-panel': '' }).length, 0);
      } finally {
        await act(async () => tree.unmount());
      }
    }

    // Mobile mode with showOpenFilePicker: opens menu, picks file via system picker, keeps 3 inputs mounted
    {
      const delivered: File[] = [];
      const pickErrors: string[] = [];
      const docFile = new File(['hello'], 'doc.md', { type: 'text/markdown' });
      let pickerCalls = 0;
      win.isSecureContext = true;
      win.showOpenFilePicker = (opts: { multiple?: boolean }) => {
        pickerCalls += 1;
        assert.deepEqual(opts, { multiple: true });
        return Promise.resolve([{ getFile: async () => docFile }]);
      };

      const { tree, clickCounts } = await mountMenu({
        forceMobileMenu: true,
        onFiles: (files) => delivered.push(...files),
        onPickError: (msg) => pickErrors.push(msg),
      });
      try {
        const trigger = tree.root.findByProps({ 'data-composer-attach-trigger': '' });
        await act(async () => {
          trigger.props.onClick();
        });
        assert.deepEqual(clickCounts, { file: 0, image: 0, camera: 0 });
        assert.equal(tree.root.findAllByProps({ 'data-composer-attach-panel': '' }).length, 1);

        const fileItem = tree.root.findByProps({ 'data-composer-attach-item': 'file' });
        await act(async () => {
          fileItem.props.onClick();
        });
        assert.equal(pickerCalls, 1);
        assert.deepEqual(clickCounts, { file: 0, image: 0, camera: 0 });
        assert.deepEqual(delivered, [docFile]);
        assert.deepEqual(pickErrors, [], 'Successful pick must not invoke onPickError');
        const inputs = tree.root.findAllByProps({ type: 'file' });
        assert.equal(inputs.length, 3, 'All 3 file inputs must stay mounted');
        for (const input of inputs) {
          assert.equal(input.props['aria-hidden'], 'true', 'Hidden file input must be hidden from screen readers');
          assert.equal(input.props.tabIndex, -1, 'Hidden file input must stay out of tab order');
        }
      } finally {
        await act(async () => tree.unmount());
      }
    }

    // Mobile mode with showOpenFilePicker: all getFile() failures notify onPickError without calling onFiles
    {
      const delivered: File[] = [];
      const pickErrors: string[] = [];
      win.isSecureContext = true;
      win.showOpenFilePicker = () =>
        Promise.resolve([
          { getFile: async () => { throw new Error('unreadable-1'); } },
          { getFile: async () => { throw new Error('unreadable-2'); } },
        ]);

      const { tree, clickCounts } = await mountMenu({
        forceMobileMenu: true,
        onFiles: (files) => delivered.push(...files),
        onPickError: (msg) => pickErrors.push(msg),
      });
      try {
        await act(async () => tree.root.findByProps({ 'data-composer-attach-trigger': '' }).props.onClick());
        await act(async () => tree.root.findByProps({ 'data-composer-attach-item': 'file' }).props.onClick());
        assert.deepEqual(clickCounts, { file: 0, image: 0, camera: 0 });
        assert.deepEqual(delivered, [], 'All-failed pick must not invoke onFiles');
        assert.equal(pickErrors.length, 1, 'All-failed pick must invoke onPickError once');
        assert.ok(pickErrors[0].includes('无法读取'), `Expected unreadable message, got: ${pickErrors[0]}`);
      } finally {
        await act(async () => tree.unmount());
      }
    }

    // Mobile mode with showOpenFilePicker: partial getFile() failure delivers readable file and reports count
    {
      const delivered: File[] = [];
      const pickErrors: string[] = [];
      const okFile = new File(['ok'], 'ok.txt', { type: 'text/plain' });
      win.isSecureContext = true;
      win.showOpenFilePicker = () =>
        Promise.resolve([
          { getFile: async () => okFile },
          { getFile: async () => { throw new Error('unreadable'); } },
        ]);

      const { tree, clickCounts } = await mountMenu({
        forceMobileMenu: true,
        onFiles: (files) => delivered.push(...files),
        onPickError: (msg) => pickErrors.push(msg),
      });
      try {
        await act(async () => tree.root.findByProps({ 'data-composer-attach-trigger': '' }).props.onClick());
        await act(async () => tree.root.findByProps({ 'data-composer-attach-item': 'file' }).props.onClick());
        assert.deepEqual(clickCounts, { file: 0, image: 0, camera: 0 });
        assert.deepEqual(delivered, [okFile]);
        assert.equal(pickErrors.length, 1, 'Partial failure must invoke onPickError once');
        assert.ok(pickErrors[0].includes('1'), `Expected failed count 1 in message, got: ${pickErrors[0]}`);
        assert.ok(pickErrors[0].includes('无法读取'), `Expected unreadable message, got: ${pickErrors[0]}`);
      } finally {
        await act(async () => tree.unmount());
      }
    }

    // Mobile mode with showOpenFilePicker: sync getFile() throw notifies onPickError without unhandled rejection
    {
      const pickErrors: string[] = [];
      win.isSecureContext = true;
      win.showOpenFilePicker = () =>
        Promise.resolve([
          {
            getFile: () => {
              throw new Error('sync boom');
            },
          },
        ]);

      const { tree } = await mountMenu({
        forceMobileMenu: true,
        onPickError: (msg) => pickErrors.push(msg),
      });
      try {
        await act(async () => tree.root.findByProps({ 'data-composer-attach-trigger': '' }).props.onClick());
        await act(async () => tree.root.findByProps({ 'data-composer-attach-item': 'file' }).props.onClick());
        assert.equal(pickErrors.length, 1);
        assert.ok(pickErrors[0].includes('无法读取'), `Expected unreadable message, got: ${pickErrors[0]}`);
      } finally {
        await act(async () => tree.unmount());
      }
    }

    // Mobile mode with showOpenFilePicker: pickingRef blocks duplicate clicks while pending, and .catch handles delivery errors
    {
      const pickErrors: string[] = [];
      let resolvePicker!: (handles: Array<{ getFile: () => Promise<File> }>) => void;
      let pickerCalls = 0;
      let shouldThrowOnFiles = true;
      const sampleFile = new File(['hello'], 'hello.txt', { type: 'text/plain' });
      win.isSecureContext = true;
      win.showOpenFilePicker = () => {
        pickerCalls += 1;
        return new Promise((resolve) => {
          resolvePicker = resolve;
        });
      };

      const { tree } = await mountMenu({
        forceMobileMenu: true,
        onFiles: () => {
          if (shouldThrowOnFiles) throw new Error('deliver boom');
        },
        onPickError: (msg) => pickErrors.push(msg),
      });
      try {
        await act(async () => tree.root.findByProps({ 'data-composer-attach-trigger': '' }).props.onClick());
        const fileItem = tree.root.findByProps({ 'data-composer-attach-item': 'file' });
        await act(async () => {
          fileItem.props.onClick();
          fileItem.props.onClick();
        });
        assert.equal(pickerCalls, 1, 'pickingRef must suppress concurrent duplicate clicks');

        await act(async () => {
          resolvePicker([{ getFile: async () => sampleFile }]);
          await Promise.resolve();
        });
        assert.equal(pickErrors.length, 1, '.catch must report delivery failure via onPickError');
        assert.ok(pickErrors[0].includes('无法读取'), `Expected unreadable message, got: ${pickErrors[0]}`);

        // After settling, pickingRef must reset so a subsequent pick succeeds.
        shouldThrowOnFiles = false;
        await act(async () => tree.root.findByProps({ 'data-composer-attach-trigger': '' }).props.onClick());
        await act(async () => {
          tree.root.findByProps({ 'data-composer-attach-item': 'file' }).props.onClick();
          resolvePicker([{ getFile: async () => sampleFile }]);
          await Promise.resolve();
        });
        assert.equal(pickerCalls, 2, 'pickingRef must reset after settlement');
      } finally {
        await act(async () => tree.unmount());
      }
    }

    // Mobile mode with showOpenFilePicker: AbortError stays completely silent
    {
      const delivered: File[] = [];
      const pickErrors: string[] = [];
      win.isSecureContext = true;
      win.showOpenFilePicker = () => Promise.reject(new DOMException('Cancelled', 'AbortError'));

      const { tree, clickCounts } = await mountMenu({
        forceMobileMenu: true,
        onFiles: (files) => delivered.push(...files),
        onPickError: (msg) => pickErrors.push(msg),
      });
      try {
        await act(async () => tree.root.findByProps({ 'data-composer-attach-trigger': '' }).props.onClick());
        await act(async () => tree.root.findByProps({ 'data-composer-attach-item': 'file' }).props.onClick());
        assert.deepEqual(clickCounts, { file: 0, image: 0, camera: 0 });
        assert.deepEqual(delivered, []);
        assert.deepEqual(pickErrors, [], 'AbortError must not invoke onPickError');
      } finally {
        await act(async () => tree.unmount());
      }
    }

    // Mobile mode without showOpenFilePicker: file / image / camera items click their respective inputs
    {
      delete win.showOpenFilePicker;
      const { tree, clickCounts } = await mountMenu({ forceMobileMenu: true });
      try {
        const trigger = tree.root.findByProps({ 'data-composer-attach-trigger': '' });

        await act(async () => trigger.props.onClick());
        await act(async () => tree.root.findByProps({ 'data-composer-attach-item': 'file' }).props.onClick());
        assert.deepEqual(clickCounts, { file: 1, image: 0, camera: 0 });

        await act(async () => trigger.props.onClick());
        await act(async () => tree.root.findByProps({ 'data-composer-attach-item': 'image' }).props.onClick());
        assert.deepEqual(clickCounts, { file: 1, image: 1, camera: 0 });

        await act(async () => trigger.props.onClick());
        await act(async () => tree.root.findByProps({ 'data-composer-attach-item': 'camera' }).props.onClick());
        assert.deepEqual(clickCounts, { file: 1, image: 1, camera: 1 });
      } finally {
        await act(async () => tree.unmount());
      }
    }

    // handleInputChange: clears value before invoking onFiles so sync throw still allows re-selecting same file
    {
      const sameFile = new File(['same'], 'same.txt', { type: 'text/plain' });
      const samePath = 'C:\\fakepath\\same.txt';
      const observed: Array<{ files: File[]; valueDuringCallback: string }> = [];
      let callCount = 0;

      const { tree } = await mountMenu({
        forceMobileMenu: true,
        onFiles: (files) => {
          callCount += 1;
          observed.push({ files, valueDuringCallback: target.value });
          if (callCount === 1) {
            throw new Error('sync onFiles failure');
          }
        },
      });

      const target = {
        value: '',
        files: [] as unknown as FileList,
      };
      const fileInput = tree.root.findByProps({ 'data-composer-file-input': 'file' });
      const selectSameFile = async () => {
        if (target.value === samePath) {
          // Browsers do not emit change when re-selecting the same path on an un-cleared input.
          return false;
        }
        target.value = samePath;
        target.files = [sameFile] as unknown as FileList;
        await act(async () => {
          fileInput.props.onChange({ target });
        });
        return true;
      };

      try {
        await assert.rejects(() => selectSameFile(), /sync onFiles failure/);
        assert.equal(target.value, '', 'input value must be cleared even when onFiles throws synchronously');
        assert.equal(observed.length, 1);
        assert.equal(observed[0].valueDuringCallback, '');
        assert.deepEqual(observed[0].files, [sameFile]);

        const reTriggered = await selectSameFile();
        assert.equal(reTriggered, true, 'Re-selecting the same file after throw must trigger change again');
        assert.equal(observed.length, 2);
        assert.deepEqual(observed[1].files, [sameFile]);
        assert.equal(target.value, '');
      } finally {
        await act(async () => tree.unmount());
      }
    }
  } finally {
    __resetSystemPickerStateForTests();
    restoreDom();
  }
});

test('Composer.tsx wires ComposerAttachMenu and removes accept={FILE_ACCEPT}', () => {
  const composerSrc = readWebSource('features/chat/Composer.tsx');
  assert.ok(composerSrc.includes('<ComposerAttachMenu'), 'Composer must render ComposerAttachMenu');
  assert.ok(composerSrc.includes('onPickError={onPickError}'), 'Composer must forward onPickError to ComposerAttachMenu');
  assert.ok(!composerSrc.includes('accept={FILE_ACCEPT}'), 'Composer must not hardcode accept={FILE_ACCEPT}');
  const inputBarSrc = readWebSource('features/chat/ChatInputBar.tsx');
  assert.ok(inputBarSrc.includes('onPickError={(message) => setAttachError(message)}'), 'ChatInputBar must wire onPickError to setAttachError');
});
