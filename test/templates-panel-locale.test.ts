import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';
import { h, importWeb, renderUi, repoRoot } from './helpers/web.js';

const i18n = await importWeb<{ setLocalePreference: (pref: string) => void }>('lib/i18n');
const { TemplatesPanel } = await importWeb<{ TemplatesPanel: React.FC<any> }>(
  'features/settings/TemplatesPanel',
);

const SHIPPED_IDS = ['researcher', 'ops', 'assistant', 'dev', 'pm', 'reviewer', 'tester'] as const;

interface TemplateSummaryLike {
  id: string;
  name: string;
  title: string;
  description: string;
  avatar: unknown;
}

/** 以仓库里的 `templates/bots/<id>/bot.yaml` 为准构造列表数据，避免测试自己抄一份原文。 */
function shippedTemplates(): TemplateSummaryLike[] {
  return SHIPPED_IDS.map((id) => {
    const yaml = parse(
      fs.readFileSync(path.join(repoRoot, 'templates', 'bots', id, 'bot.yaml'), 'utf8'),
    ) as Record<string, unknown>;
    return {
      id,
      name: String(yaml.name ?? ''),
      title: String(yaml.title ?? ''),
      description: String(yaml.description ?? ''),
      avatar: yaml.avatar,
    };
  });
}

function renderPanel(templates: TemplateSummaryLike[]): Promise<string> {
  return renderUi(
    h(TemplatesPanel, { templates, onUseTemplate: () => {}, onChanged: () => {} }),
  );
}

test('TemplatesPanel: 7 个内置模板在英语下显示英文名字/职务/简介，切回简体仍是原文', async () => {
  const templates = shippedTemplates();
  try {
    i18n.setLocalePreference('zh-Hans');
    const zh = await renderPanel(templates);
    for (const template of templates) {
      assert.ok(zh.includes(template.name), `简体应显示模板原文名字：${template.id}`);
      assert.ok(zh.includes(template.title), `简体应显示模板原文职务：${template.id}`);
    }
    assert.ok(zh.includes('查资料、读文档、给出带来源的结论。'));

    i18n.setLocalePreference('en');
    const en = await renderPanel(templates);
    assert.ok(en.includes('Researcher'));
    assert.ok(en.includes('Research &amp; summaries'));
    assert.ok(en.includes('Finds sources, reads docs, and answers with citations.'));
    assert.ok(en.includes('Ops'));
    assert.ok(en.includes('Infrastructure &amp; servers'));
    assert.ok(en.includes('Assistant'));
    assert.ok(en.includes('Everyday tasks'));
    assert.ok(en.includes('Software engineer'));
    assert.ok(en.includes('Architecture &amp; coordination'));
    assert.ok(en.includes('Code review'));
    assert.ok(en.includes('Testing &amp; acceptance'));
    assert.equal(en.includes('资料检索与综述'), false, '英语界面不得残留内置模板中文职务');
    assert.equal(en.includes('查资料、读文档'), false, '英语界面不得残留内置模板中文简介');
    assert.equal(en.includes('运维'), false);
  } finally {
    i18n.setLocalePreference('zh-Hans');
  }
});

test('TemplatesPanel: 用户改过的字段保持原样，只替换仍是仓库原文的字段', async () => {
  const templates = shippedTemplates().map((template) => {
    if (template.id === 'researcher') return { ...template, name: 'My Researcher' };
    if (template.id === 'ops') {
      return { ...template, title: '我的运维', description: '自定义简介' };
    }
    return template;
  });

  try {
    i18n.setLocalePreference('en');
    const html = await renderPanel(templates);
    assert.ok(html.includes('My Researcher'), '用户改过的名字不能被翻译覆盖');
    assert.ok(html.includes('Research &amp; summaries'), '未改的职务仍可翻译');
    assert.ok(html.includes('Finds sources, reads docs, and answers with citations.'), '未改的简介仍可翻译');
    assert.ok(html.includes('我的运维'), '用户改过的职务保持原样');
    assert.ok(html.includes('自定义简介'), '用户改过的简介保持原样');
    assert.equal(html.includes('Infrastructure &amp; servers'), false);
  } finally {
    i18n.setLocalePreference('zh-Hans');
  }
});

test('TemplatesPanel: 非内置 id 即使文案相同也不翻译', async () => {
  const custom = [
    {
      id: 'tpl_custom',
      name: '研究员',
      title: '资料检索与综述',
      description: '查资料、读文档、给出带来源的结论。',
      avatar: { icon: 'search', color: '#8b5cf6', shape: 'squircle' },
    },
  ];
  try {
    i18n.setLocalePreference('en');
    const html = await renderPanel(custom);
    assert.ok(html.includes('研究员'));
    assert.ok(html.includes('资料检索与综述'));
    assert.equal(html.includes('Researcher'), false);
  } finally {
    i18n.setLocalePreference('zh-Hans');
  }
});
