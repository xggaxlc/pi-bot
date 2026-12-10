/**
 * #791：供应商表单的本地提示不能在触发时把 `t(...)` 的译文存进 state。
 *
 * 判据：表单**保持挂载**，英语下点「Fetch Models」触发缺少 Base URL 的校验，再切繁体 —— 已显示的
 * 提示要立刻换成繁体，不用重新触发。服务器返回的原始错误仍是字符串，不参与翻译（本用例只钉本地提示）。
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

const { EditProviderModal } = await importWeb<{ EditProviderModal: any }>('features/settings/EditProviderModal');
const i18n = await importWeb<{
  setLocalePreference: (pref: string) => string;
}>('lib/i18n');

function textOf(node: any): string {
  const walk = (child: any): string => {
    if (child === null || child === undefined || child === false || child === true) return '';
    if (typeof child === 'string' || typeof child === 'number') return String(child);
    if (Array.isArray(child)) return child.map(walk).join('');
    if (typeof child === 'object' && child.props) return walk(child.props.children);
    return '';
  };
  return walk(node?.props?.children).replace(/\s+/g, ' ').trim();
}

function renderedText(tree: any): string {
  return JSON.stringify(tree.toJSON());
}

/** 按可见文字点按钮（切「自定义端点」页签、点「Fetch Models」）。 */
async function click(root: any, label: string): Promise<void> {
  const buttons = root.findAll((node: any) => node.type === 'button' && textOf(node).includes(label));
  assert.ok(buttons.length > 0, `找不到「${label}」按钮（匹配到 ${buttons.length} 个）`);
  await renderer.act(async () => {
    buttons[0].props.onClick({ preventDefault() {}, stopPropagation() {} });
  });
}

test('切语言后已显示的供应商表单提示立刻换语言，不用重新触发', async () => {
  const restoreDom = installMinimalDom();
  i18n.setLocalePreference('en');
  let tree: any;
  try {
    await renderer.act(async () => {
      tree = renderer.create(
        h(EditProviderModal, {
          open: true,
          onOpenChange: () => {},
          onSaved: () => {},
        }),
      );
    });

    // 切到自定义端点：此时 ID 与 Base URL 都为空，点「Fetch Models」只触发本地校验，不发网络请求。
    await click(tree.root, 'Custom Endpoint / Ollama');
    await click(tree.root, 'Fetch Models');
    assert.match(renderedText(tree), /Enter a Base URL first/);

    // 只切语言，不再触发校验。
    await renderer.act(async () => {
      i18n.setLocalePreference('zh-Hant');
    });
    const hant = renderedText(tree);
    assert.match(hant, /請先填寫 Base URL 端點位址/);
    assert.doesNotMatch(hant, /Enter a Base URL first/, '切语言后旧语言的提示不能残留');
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
