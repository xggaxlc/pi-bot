import type { BotGroup } from '../../../types';
import type { LayoutRect, SidebarLayoutSnapshot } from './types.js';

function toLayoutRect(rect: DOMRect): LayoutRect {
  return {
    top: rect.top,
    bottom: rect.bottom,
    left: rect.left,
    right: rect.right,
    height: rect.height,
  };
}

export function captureLayoutSnapshot(
  container: HTMLElement,
  sortedGroups: readonly BotGroup[],
): SidebarLayoutSnapshot {
  const containerRect = toLayoutRect(container.getBoundingClientRect());

  const pinnedEl = container.querySelector<HTMLElement>('[data-drop-section="pinned"]');
  const pinnedSection = pinnedEl
    ? {
        rect: toLayoutRect(pinnedEl.getBoundingClientRect()),
        rowRects: Array.from(pinnedEl.querySelectorAll<HTMLElement>('[data-bot-row]')).map((r) =>
          toLayoutRect(r.getBoundingClientRect()),
        ),
      }
    : null;

  const groupNodeMap = new Map<string, HTMLElement>();
  for (const el of container.querySelectorAll<HTMLElement>('[data-drop-group-id]')) {
    const gid = el.dataset.dropGroupId;
    if (gid) groupNodeMap.set(gid, el);
  }
  const groupSections: SidebarLayoutSnapshot['groupSections'] = [];
  for (const group of sortedGroups) {
    const el = groupNodeMap.get(group.id);
    if (!el) continue;
    const headerEl = el.querySelector<HTMLElement>('[data-group-header]');
    groupSections.push({
      group,
      rect: toLayoutRect(el.getBoundingClientRect()),
      headerRect: headerEl ? toLayoutRect(headerEl.getBoundingClientRect()) : null,
      rowRects: Array.from(el.querySelectorAll<HTMLElement>('[data-bot-row]')).map((r) =>
        toLayoutRect(r.getBoundingClientRect()),
      ),
    });
  }

  const ungroupedEl = container.querySelector<HTMLElement>('[data-drop-section="ungrouped"]');
  const ungroupedSection = ungroupedEl
    ? {
        rect: toLayoutRect(ungroupedEl.getBoundingClientRect()),
        rowRects: Array.from(ungroupedEl.querySelectorAll<HTMLElement>('[data-bot-row]')).map((r) =>
          toLayoutRect(r.getBoundingClientRect()),
        ),
      }
    : null;

  const hiddenEl = container.querySelector<HTMLElement>('[data-drop-section="hidden"]');
  const hiddenRect = hiddenEl ? toLayoutRect(hiddenEl.getBoundingClientRect()) : null;

  return {
    containerRect,
    scrollTop: container.scrollTop,
    clientWidth: container.clientWidth,
    pinnedSection,
    groupSections,
    ungroupedSection,
    hiddenRect,
  };
}
