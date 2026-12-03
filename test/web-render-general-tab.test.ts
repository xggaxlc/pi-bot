import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const testDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-general-tab-test-'));
process.env.PI_BOT_DATA = testDataDir;
after(() => {
  fs.rmSync(testDataDir, { recursive: true, force: true });
});

import { h, importWeb, renderUi } from './helpers/web.js';
import type { SettingSpec } from '../src/contracts/settings.js';

const { GeneralTab } = await importWeb<typeof import('../web/src/features/settings/modal/GeneralTab.js')>(
  'features/settings/modal/GeneralTab',
);
const { SettingControl } = await importWeb<typeof import('../web/src/features/settings/SettingControl.js')>(
  'features/settings/SettingControl',
);
const { SETTINGS } = await import('../src/domain/settings.js');

const GENERAL_SPECS = SETTINGS.filter((spec) => spec.group === 'general');

test('GeneralTab 将 VS Code 远程连接拆成独立卡片，不再混入「模型与默认行为」', async () => {
  const html = await renderUi(
    h(GeneralTab, {
      specs: GENERAL_SPECS,
      drafts: {
        'editor.localSshTarget': 'user@192.168.1.10',
        'editor.sshAliases': 'build-box=my-build\ngpu-node=gpu-dev',
      },
      sources: {
        'editor.localSshTarget': 'global',
        'editor.sshAliases': 'global',
      },
      models: [],
      disabled: false,
      onDraftChange: () => {},
    }),
  );

  const modelSectionStart = html.indexOf('模型与默认行为');
  const vscodeSectionStart = html.indexOf('aria-label="VS Code 远程连接"');
  assert.ok(modelSectionStart > 0, '应渲染「模型与默认行为」卡片');
  assert.ok(vscodeSectionStart > modelSectionStart, '应渲染独立的「VS Code 远程连接」卡片');

  const modelHtml = html.slice(modelSectionStart, vscodeSectionStart);
  const vscodeHtml = html.slice(vscodeSectionStart);

  assert.equal(modelHtml.includes('setting-editor-localSshTarget'), false, '本机 SSH 目标不应留在「模型与默认行为」卡片里');
  assert.equal(modelHtml.includes('setting-editor-sshAliases'), false, 'SSH 别名不应留在「模型与默认行为」卡片里');

  assert.match(vscodeHtml, /VS Code 远程连接/);
  assert.match(vscodeHtml, /全局生效/);
  assert.match(vscodeHtml, /<input[^>]*id="setting-editor-localSshTarget"[^>]*w-full[^>]*font-mono/);
  assert.match(vscodeHtml, /<textarea[^>]*id="setting-editor-sshAliases"[^>]*w-full[^>]*font-mono/);
  assert.ok(vscodeHtml.includes('build-box=my-build\ngpu-node=gpu-dev'), '多行 SSH 别名应原样渲染在 textarea 中');
  assert.equal(vscodeHtml.includes('不支持按 Bot 单独设置'), false, 'VS Code 卡片顶部已标明全局生效，不应逐行重复挤占说明');
  assert.equal([...vscodeHtml.matchAll(/已自定义/g)].length, 2, '两项均设为 global 时应各自显示「已自定义」');
});

test('GeneralTab 在无 editor 设置项时不渲染空的 VS Code 卡片', async () => {
  const html = await renderUi(
    h(GeneralTab, {
      specs: GENERAL_SPECS.filter((spec) => !spec.key.startsWith('editor.')),
      drafts: {},
      models: [],
      disabled: false,
      onDraftChange: () => {},
    }),
  );
  assert.equal(html.includes('VS Code 远程连接'), false);
});

test('SettingControl 对 string 使用通栏上下布局，对 enum 使用响应式布局，不再在窄屏挤压左侧文案', async () => {
  const textSpec: SettingSpec = {
    key: 'custom.text',
    group: 'general',
    label: '自定义文本项',
    hint: '这是一段较长的说明文字，用来确认窄屏下不会被右侧输入框挤成竖条。',
    type: 'string',
    default: '',
    overridable: false,
  };
  const enumSpec: SettingSpec = {
    key: 'custom.mode',
    group: 'general',
    label: '自定义模式',
    hint: '窄屏上下堆叠，桌面端左右对齐。',
    type: 'enum',
    default: 'a',
    options: [
      { value: 'a', label: '模式 A' },
      { value: 'b', label: '模式 B' },
    ],
    overridable: true,
  };

  const textHtml = await renderUi(
    h(SettingControl, {
      spec: textSpec,
      draft: 'hello',
      overridden: true,
      disabled: false,
      onChange: () => {},
    }),
  );
  assert.match(textHtml, /<input[^>]*id="setting-custom-text"[^>]*w-full/);
  assert.equal(textHtml.includes('w-44'), false, '文本输入不应再用固定 w-44 并排挤占左侧宽度');
  assert.ok(textHtml.includes('已自定义'));

  const enumHtml = await renderUi(
    h(SettingControl, {
      spec: enumSpec,
      draft: 'a',
      overridden: false,
      disabled: false,
      onChange: () => {},
    }),
  );
  assert.match(enumHtml, /flex-col sm:flex-row/);
  assert.match(enumHtml, /w-full sm:w-44/);
});
