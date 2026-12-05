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

test('GeneralTab 不再渲染「VS Code 远程连接」：SSH 目标一律 user@host，设置项已删除', async () => {
  const html = await renderUi(
    h(GeneralTab, {
      specs: GENERAL_SPECS,
      drafts: {},
      models: [],
      disabled: false,
      onDraftChange: () => {},
    }),
  );

  assert.ok(html.includes('模型与默认行为'), '「模型与默认行为」卡片仍在');
  assert.equal(html.includes('VS Code 远程连接'), false, '不再有独立的 VS Code 配置卡片');
  assert.equal(html.includes('setting-editor-localSshTarget'), false);
  assert.equal(html.includes('setting-editor-sshAliases'), false);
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
