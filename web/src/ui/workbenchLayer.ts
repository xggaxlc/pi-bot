/**
 * Settings / Handoff 工作台层的共用 Overlay、安全区与入场动效。
 * 这两处禁止压进默认 `max-w-lg` 的 DialogShell；只抽这一层 chrome。
 */
export const WORKBENCH_OVERLAY_CLASS =
  'fixed inset-0 z-50 bg-black/45 backdrop-blur-xs animate-in fade-in overscroll-contain';

export const WORKBENCH_CONTENT_MOTION_CLASS = 'outline-none animate-dialog-in overscroll-contain';

export const WORKBENCH_SAFE_AREA_CLASS =
  'pt-[env(safe-area-inset-top,0px)] pb-[env(safe-area-inset-bottom,0px)] pl-[env(safe-area-inset-left,0px)] pr-[env(safe-area-inset-right,0px)]';
