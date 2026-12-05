import type { BotConfig, BotGroup, ReorderBotsRequest, ReorderGroupsRequest } from '../../../types';
import type { BotDropTarget } from '../sidebarHelpers';

export interface LayoutRect {
  top: number;
  bottom: number;
  left: number;
  right: number;
  height: number;
}

export type ActiveSidebarDrag =
  | {
      kind: 'bot';
      bot: BotConfig;
      isPinned: boolean;
      sourceGroupId: string | null;
      pointerId: number;
      pointerX: number;
      pointerY: number;
      width: number;
      containerRight?: number;
    }
  | {
      kind: 'group';
      group: BotGroup;
      isPinned: boolean;
      pointerId: number;
      pointerX: number;
      pointerY: number;
      width: number;
      containerRight?: number;
    };

export interface DropLineRect {
  /** 相对滚动容器的 Y（渲染指示线用）。 */
  top: number;
  /** 相对滚动容器的 X。 */
  left: number;
  width: number;
  /** 视口坐标里的指示线中线 Y（提示浮层选边用，不受容器滚动/偏移影响）。 */
  viewportTop: number;
}

export type DropHintTone = 'valid' | 'blocked' | 'cancel' | 'neutral';

export type DropPreview =
  | {
      kind: 'bot';
      target: BotDropTarget | null;
      line: DropLineRect | null;
      lineLabel?: string | null;
      highlightGroupId: string | null;
      highlightUngrouped: boolean;
      blockedSection?: 'pinned' | 'hidden' | null;
      hintLabel: string | null;
      hintTone?: DropHintTone;
    }
  | {
      kind: 'group';
      isPinned: boolean;
      targetIndex: number | null;
      line: DropLineRect | null;
      lineLabel?: string | null;
      hintLabel: string | null;
      hintTone?: DropHintTone;
    };

export interface SidebarLayoutSnapshot {
  containerRect: LayoutRect;
  scrollTop: number;
  clientWidth: number;
  pinnedSection: { rect: LayoutRect; rowRects: LayoutRect[] } | null;
  groupSections: Array<{
    group: BotGroup;
    rect: LayoutRect;
    headerRect: LayoutRect | null;
    rowRects: LayoutRect[];
  }>;
  ungroupedSection: { rect: LayoutRect; rowRects: LayoutRect[] } | null;
  hiddenRect: LayoutRect | null;
}

export interface DropEvaluationResult {
  preview: DropPreview | null;
  hoverExpandGroupId: string | null;
}

export interface UseSidebarDragOptions {
  enabled: boolean;
  collapseKey: string;
  bots: readonly BotConfig[];
  groups: readonly BotGroup[];
  pinnedBots: readonly BotConfig[];
  sortedGroups: readonly BotGroup[];
  groupMap: Map<string, BotConfig[]>;
  ungroupedBots: readonly BotConfig[];
  isGroupCollapsed: (groupId: string) => boolean;
  onExpandGroup: (groupId: string) => void;
  onReorderBots?: (input: ReorderBotsRequest, optimisticBots?: BotConfig[]) => Promise<void> | void;
  onReorderGroups?: (input: ReorderGroupsRequest, optimisticGroups?: BotGroup[]) => Promise<void> | void;
}
