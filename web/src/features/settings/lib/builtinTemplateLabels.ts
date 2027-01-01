import type { BotTemplateSummary } from '../../../types';
import { t, type MessageKey, type UiLocale } from '../../../lib/i18n';

/**
 * Display-only localization for the seven shipped templates in `templates/bots/<id>/bot.yaml`.
 *
 * The data dir still holds the original YAML (and Bot creation keeps copying it verbatim); only the
 * Settings → Templates list swaps a field when the saved value still equals the shipped original.
 * Once the user edits a template, that field stays exactly as the user wrote it.
 */
interface BuiltinTemplateOriginal {
  name: string;
  title: string;
  description: string;
}

const BUILTIN_TEMPLATE_ORIGINALS: Record<string, BuiltinTemplateOriginal> = {
  researcher: {
    name: '研究员',
    title: '资料检索与综述',
    description: '查资料、读文档、给出带来源的结论。',
  },
  ops: {
    name: '运维',
    title: '基础设施与服务器',
    description: 'Linux / Docker / 网络与服务状态，危险操作会先征求你的同意。',
  },
  assistant: {
    name: '助理',
    title: '日常事务',
    description: '日程、待办、写作、检索、文件与脚本处理等各类日常事务，继承平台默认能力，不做额外限制。',
  },
  dev: {
    name: 'Dev',
    title: '研发工程师',
    description: '读代码、写代码、跑构建与命令，把任务做成可验收的交付。',
  },
  pm: {
    name: 'PM',
    title: '架构与协调',
    description: '拆解需求、做架构决策、把实现分派给其他 Bot，并统一向你汇报。',
  },
  reviewer: {
    name: 'Reviewer',
    title: '代码审查',
    description: '只读审查：挑架构问题、隐患与不一致，不改代码。',
  },
  tester: {
    name: 'Tester',
    title: '测试与验收',
    description: '写用例、跑验证、挑毛病，对交付物给出明确的通过/不通过结论。',
  },
};

const BUILTIN_TEMPLATE_KEYS: Record<
  string,
  { name: MessageKey; title: MessageKey; description: MessageKey }
> = {
  researcher: {
    name: 'settings.templates.builtin.researcher.name',
    title: 'settings.templates.builtin.researcher.title',
    description: 'settings.templates.builtin.researcher.description',
  },
  ops: {
    name: 'settings.templates.builtin.ops.name',
    title: 'settings.templates.builtin.ops.title',
    description: 'settings.templates.builtin.ops.description',
  },
  assistant: {
    name: 'settings.templates.builtin.assistant.name',
    title: 'settings.templates.builtin.assistant.title',
    description: 'settings.templates.builtin.assistant.description',
  },
  dev: {
    name: 'settings.templates.builtin.dev.name',
    title: 'settings.templates.builtin.dev.title',
    description: 'settings.templates.builtin.dev.description',
  },
  pm: {
    name: 'settings.templates.builtin.pm.name',
    title: 'settings.templates.builtin.pm.title',
    description: 'settings.templates.builtin.pm.description',
  },
  reviewer: {
    name: 'settings.templates.builtin.reviewer.name',
    title: 'settings.templates.builtin.reviewer.title',
    description: 'settings.templates.builtin.reviewer.description',
  },
  tester: {
    name: 'settings.templates.builtin.tester.name',
    title: 'settings.templates.builtin.tester.title',
    description: 'settings.templates.builtin.tester.description',
  },
};

export interface LocalizedTemplateText {
  name: string;
  title: string;
  description: string;
}

export function localizeBuiltinTemplate(
  template: Pick<BotTemplateSummary, 'id' | 'name' | 'title' | 'description'>,
  locale?: UiLocale,
): LocalizedTemplateText {
  const original = BUILTIN_TEMPLATE_ORIGINALS[template.id];
  const keys = BUILTIN_TEMPLATE_KEYS[template.id];
  if (!original || !keys) {
    return { name: template.name, title: template.title, description: template.description };
  }

  const pick = (current: string, source: string, key: MessageKey): string =>
    current === source ? t(key, undefined, locale) : current;

  return {
    name: pick(template.name, original.name, keys.name),
    title: pick(template.title, original.title, keys.title),
    description: pick(template.description, original.description, keys.description),
  };
}
