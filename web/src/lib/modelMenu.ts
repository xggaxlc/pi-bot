import { t } from './i18n';
import { modelVisibilityKey } from '../../../src/contracts/model-visibility.js';
import type { ModelInfo } from '../types';
import { groupModelOptions } from './modelGroups';
import { modelKey } from './modelIdentity';

/** 被可见性设置藏起来、但当前会话正在用的模型：单独成组钉在菜单顶部。 */
export const CURRENT_MODEL_GROUP = '__current__';
export function getCurrentModelLabel(): string {
  return t('dialogs.modelSelector.currentTag');
}

export interface MenuModelGroup<T> {
  provider: string;
  label: string;
  models: T[];
}

/**
 * 聊天菜单的分组列表：先按可见性设置（`ui.visibleModels`）过滤，再分组、排序。
 *
 * **当前会话正在用的模型永远在列表里**：用户把正在用的模型取消勾选之后，触发器还显示着它、会话也照常跑，
 * 菜单里却找不到它了 —— 想切回它或者看它的思考深度都没有入口。被隐藏的当前模型钉在最上面单独成组（「当前使用」），
 * 搜索时也保留：搜索是临时操作，可见性是持久设置，找不着自己在用的模型最难受。
 */
export function buildMenuGroups<T extends Pick<ModelInfo, 'id' | 'name' | 'provider'>>(
  models: readonly T[],
  searchQuery: string,
  allowed: Set<string> | null,
  currentModelKey: string | null | undefined,
): MenuModelGroup<T>[] {
  if (!allowed) return groupModelOptions(models, searchQuery);

  const shown = models.filter((model) => allowed.has(modelVisibilityKey(model)));
  const groups: MenuModelGroup<T>[] = groupModelOptions(shown, searchQuery);
  const current = currentModelKey ? models.find((model) => modelKey(model) === currentModelKey) : undefined;
  if (!current || allowed.has(modelVisibilityKey(current))) return groups;

  return [{ provider: CURRENT_MODEL_GROUP, label: getCurrentModelLabel(), models: [current] }, ...groups];
}
