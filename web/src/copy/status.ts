/**
 * 状态 → 文案的**唯一来源**（07-web-copy.md §3「状态词表」，07-web §2.1 的 `copy/` 分层）。
 */
import { t } from '../lib/i18n';
import type { BoardTask } from '../types';

export type WorkStatus = BoardTask['status'];

export function workStatusLabel(status: WorkStatus): string {
  switch (status) {
    case 'queued':
      return t('status.queued');
    case 'running':
      return t('status.running');
    case 'completed':
      return t('status.completed');
    case 'failed':
      return t('status.failed');
    case 'cancelled':
      return t('status.cancelled');
    case 'timeout':
      return t('status.timeout');
    default:
      return t('status.running');
  }
}

export function workStatusHint(status: WorkStatus, facts: { error?: string } = {}): string {
  switch (status) {
    case 'queued':
      return t('status.hint.queued');
    case 'running':
      return t('status.hint.running');
    case 'completed':
      return t('status.hint.completed');
    case 'failed':
      return facts.error ? t('status.hint.failedWithError', { error: facts.error }) : t('status.hint.failed');
    case 'cancelled':
      return t('status.hint.cancelled');
    case 'timeout':
      return t('status.hint.timeout');
    default:
      return '';
  }
}
