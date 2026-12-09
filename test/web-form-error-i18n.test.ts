/**
 * #791：表单校验提示不能在提交时把 `t(...)` 的结果存进 state。
 *
 * 判据：表单**保持挂载**，先触发必填错误，再切语言 —— 已显示的错误句子要立刻换成新语言，
 * 不用重新提交。服务器返回的原始错误仍是字符串，不参与翻译（本用例只钉本地提示）。
 */
import assert from 'node:assert/strict';
import module from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { h, importWeb } from './helpers/web.js';
import { installMinimalDom, renderer } from './helpers/web-render.js';

(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

/** 真 Radix 弹窗在 `react-test-renderer` 下会摸 `window.getComputedStyle` 等浏览器 API，这里换成直通替身。 */
const dialogStubUrl = pathToFileURL(
  path.join(path.dirname(fileURLToPath(import.meta.url)), 'helpers', 'renderer-dialog-stub.mjs'),
).href;
module.registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@radix-ui/react-dialog') return { url: dialogStubUrl, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

const { EditMcpModal } = await importWeb<{ EditMcpModal: any }>('features/settings/EditMcpModal');
const i18n = await importWeb<{
  setLocalePreference: (pref: string) => string;
}>('lib/i18n');

function renderedText(tree: any): string {
  return JSON.stringify(tree.toJSON());
}

test('切语言后已显示的必填错误立刻换语言，不用重新提交', async () => {
  const restoreDom = installMinimalDom();
  i18n.setLocalePreference('zh-Hans');
  let tree: any;
  try {
    await renderer.act(async () => {
      tree = renderer.create(
        h(EditMcpModal, {
          open: true,
          onOpenChange: () => {},
          onSaved: () => {},
        }),
      );
    });

    // 服务名留空直接提交：触发「服务名称 / ID 不能为空」，表单不卸载。
    const form = tree.root.findByProps({ id: 'mcp-form' });
    await renderer.act(async () => {
      await form.props.onSubmit({ preventDefault() {} });
    });
    assert.match(renderedText(tree), /服务名称 \/ ID 不能为空/);

    // 只切语言，不再提交。
    await renderer.act(async () => {
      i18n.setLocalePreference('en');
    });
    const en = renderedText(tree);
    assert.match(en, /Server ID \/ name is required/);
    assert.doesNotMatch(en, /服务名称/, '切语言后旧语言的错误句子不能残留');

    await renderer.act(async () => {
      i18n.setLocalePreference('zh-Hant');
    });
    const hant = renderedText(tree);
    assert.match(hant, /服務名稱 \/ ID 不能為空/);
    assert.doesNotMatch(hant, /服务名称/, '切回繁体后简体句子不能残留');
  } finally {
    if (tree) {
      try {
        await renderer.act(async () => {
          tree.unmount();
        });
      } catch {
        // 断言失败时树可能已经半卸，卸载报错不该盖住真正的失败信息。
      }
    }
    restoreDom();
    i18n.setLocalePreference('zh-Hans');
  }
});
