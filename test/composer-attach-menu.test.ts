import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';

import { h, importWeb, readWebSource, renderUi, webRoot } from './helpers/web.js';
import { installMinimalDom } from './helpers/web-render.js';

const { shouldUseMobileAttachMenu } = await importWeb<{
  shouldUseMobileAttachMenu: () => boolean;
}>('features/chat/Composer');
const { pickFilesViaSystemOrInput, isAbortError, canUseSystemFilePicker } = await importWeb<{
  isAbortError: (err: unknown) => boolean;
  canUseSystemFilePicker: (host?: { showOpenFilePicker?: unknown; isSecureContext?: boolean } | null) => boolean;
  pickFilesViaSystemOrInput: (params: {
    host?: {
      showOpenFilePicker?: (opts?: { multiple?: boolean }) => Promise<Array<{ getFile: () => Promise<File> }>>;
      isSecureContext?: boolean;
    } | null;
    fallbackClick: () => void;
    onFiles: (files: File[]) => void;
  }) => Promise<'picker' | 'cancelled' | 'fallback' | 'empty'>;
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
  const samplePdf = new File(['%PDF-1.7'], 'spec.pdf', { type: 'application/pdf' });
  const sampleTxt = new File(['hello'], 'notes.txt', { type: 'text/plain' });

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
    assert.equal(await promise, 'picker');
    assert.equal(fallbackCalled, false);
    assert.deepEqual(delivered, [samplePdf]);
  }

  // 2. AbortError (async rejection) -> silent cancel, no fallback
  {
    let fallbackCalled = false;
    let deliveredCount = 0;
    const abortErr = new DOMException('User cancelled', 'AbortError');
    assert.equal(isAbortError(abortErr), true);

    const res = await pickFilesViaSystemOrInput({
      host: {
        isSecureContext: true,
        showOpenFilePicker: () => Promise.reject(abortErr),
      },
      fallbackClick: () => {
        fallbackCalled = true;
      },
      onFiles: (files) => {
        deliveredCount += files.length;
      },
    });

    assert.equal(res, 'cancelled');
    assert.equal(fallbackCalled, false);
    assert.equal(deliveredCount, 0);
  }

  // 3. AbortError (sync throw) -> silent cancel, no fallback
  {
    let fallbackCalled = false;
    const res = await pickFilesViaSystemOrInput({
      host: {
        isSecureContext: true,
        showOpenFilePicker: () => {
          throw { name: 'AbortError' };
        },
      },
      fallbackClick: () => {
        fallbackCalled = true;
      },
      onFiles: () => {},
    });
    assert.equal(res, 'cancelled');
    assert.equal(fallbackCalled, false);
  }

  // 4. Non-AbortError (sync and async) -> falls back to input.click()
  for (const mode of ['sync', 'async'] as const) {
    let fallbackCalled = false;
    const res = await pickFilesViaSystemOrInput({
      host: {
        isSecureContext: true,
        showOpenFilePicker: () => {
          const err = new DOMException('Blocked', mode === 'sync' ? 'SecurityError' : 'NotSupportedError');
          if (mode === 'sync') throw err;
          return Promise.reject(err);
        },
      },
      fallbackClick: () => {
        fallbackCalled = true;
      },
      onFiles: () => {},
    });
    assert.equal(res, 'fallback', `Non-AbortError (${mode}) must fall back`);
    assert.equal(fallbackCalled, true);
  }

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
    assert.equal(await promise, 'fallback');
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
    assert.equal(partialRes, 'picker');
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
    assert.equal(emptyRes, 'empty');
    assert.equal(fallbackCalled, false);
    assert.equal(emptyDelivered, false);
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

  const mountMenu = async (opts: { forceMobileMenu: boolean; onFiles?: (files: File[]) => void }) => {
    const clickCounts: Record<string, number> = { file: 0, image: 0, camera: 0 };
    let tree: any;
    await act(async () => {
      tree = create(
        h(
          TooltipProvider,
          null,
          h(ComposerAttachMenu, {
            onFiles: opts.onFiles ?? (() => {}),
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
        assert.equal(tree.root.findAllByProps({ type: 'file' }).length, 3, 'All 3 file inputs must stay mounted');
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
  } finally {
    restoreDom();
  }
});

test('Composer.tsx wires ComposerAttachMenu and removes accept={FILE_ACCEPT}', () => {
  const composerSrc = readWebSource('features/chat/Composer.tsx');
  assert.ok(composerSrc.includes('<ComposerAttachMenu'), 'Composer must render ComposerAttachMenu');
  assert.ok(!composerSrc.includes('accept={FILE_ACCEPT}'), 'Composer must not hardcode accept={FILE_ACCEPT}');
});
