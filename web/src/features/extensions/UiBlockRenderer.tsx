import React from 'react';
import type { ExtensionActionPayload, UiBlock } from '../../types';
import { limitUiBlocks, MAX_RENDERED_IFRAME_BLOCKS, MAX_RENDERED_UI_BLOCKS } from '../../lib/extExpr';
import { asArray } from './ui-block/as-array';
import { renderUiBlock } from './ui-block/block-switch';
import { useI18n } from '../../lib/i18n';

export interface UiBlockRendererProps {
  blocks: readonly UiBlock[];
  disabled?: boolean;
  compact?: boolean;
  /** Whether `form` fields of `type: 'secret'` are allowed (true in chat cards, false in inspector panels). */
  allowSecretFields?: boolean;
  onAction?: (payload: ExtensionActionPayload) => Promise<void> | void;
}

/**
 * Native React renderer for the declarative `UiBlock` DSL.
 * Strictly data-only (no HTML injection, no dynamic code evaluation).
 */
export const UiBlockRenderer: React.FC<UiBlockRendererProps> = ({
  blocks,
  disabled = false,
  compact = false,
  allowSecretFields = true,
  onAction,
}) => {
  const { t } = useI18n();
  const safeBlocks = asArray(blocks);
  if (safeBlocks.length === 0) return null;
  const { blocks: visibleBlocks, droppedBlocks, droppedIframes } = limitUiBlocks(safeBlocks);
  const droppedTotal = droppedBlocks + droppedIframes;

  return (
    <div className={compact ? 'space-y-2' : 'space-y-2.5'}>
      {visibleBlocks.map((block, index) =>
        renderUiBlock(block, index, disabled, allowSecretFields, onAction),
      )}
      {droppedTotal > 0 ? (
        <div
          role="status"
          data-ui-blocks-truncated={droppedTotal}
          className="rounded-[var(--radius-md)] border border-amber-500/25 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-800 dark:text-amber-300"
        >
          {t('ws.ext.blocksOmitted', { dropped: droppedTotal, maxBlocks: MAX_RENDERED_UI_BLOCKS, maxIframes: MAX_RENDERED_IFRAME_BLOCKS })}
        </div>
      ) : null}
    </div>
  );
};
