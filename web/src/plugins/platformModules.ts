import React from 'react';
import { Fragment, jsx, jsxs } from 'react/jsx-runtime';
import ReactDOM from 'react-dom';
import {
  AnimatePresence,
  LayoutGroup,
  MotionConfig,
  motion,
  useReducedMotion,
} from 'motion/react';
import { ErrorBoundary } from '../components/ErrorBoundary';
import { EntryTimestamp } from '../components/EntryTimestamp';
import { Hint } from '../components/Tooltip';
import { AttachmentList } from '../features/chat/AttachmentList';
import { CollapsibleTextBubble } from '../features/chat/entry/CollapsibleTextBubble';
import { ConfirmDialog } from '../features/dialogs/ConfirmDialog';
import { ExternalMcpSection } from '../features/settings/ExternalMcpSection';
import { api } from '../lib/api/client';
import { copyText } from '../lib/clipboard';
import { useI18n } from '../lib/i18n';
import { resolveSafeHttpUrl } from '../lib/safeUrl';
import {
  DEFAULT_THEME_PRESET,
  SKIN_BOOT_STORAGE_KEY,
  THEME_PRESET_STORAGE_KEY,
  THEME_STORAGE_KEY,
  applyThemePresetToDocument,
  applyThemeToDocument,
  getRegisteredThemePacks,
  getStoredTheme,
  getStoredThemePreset,
  getThemePack,
  persistThemeBootSnapshot,
  registerThemePack,
  resolveIsDark,
  setStoredTheme,
  setStoredThemePreset,
  subscribeThemePacks,
  useActiveThemePack,
  useThemeMode,
  useThemePack,
  useThemePacks,
  useThemePreset,
} from '../lib/theme';
import { usePresence } from '../lib/usePresence';
import { cn } from '../lib/utils';
import { useSlice } from '../store/useStore';
import { Button } from '../ui/Button';
import { QrCode } from '../ui/QrCode';
import { SegmentedControl } from '../ui/SegmentedControl';
import { Select } from '../ui/Select';
import { Surface } from '../ui/Surface';
import { Switch } from '../ui/Switch';
import { slotRegistry } from './slotRegistry';
import { toolLabelsRegistry } from './toolLabelsRegistry';
import { commandRegistry, panelRegistry } from './workbenchRegistry';
import { defineClientPlugin } from './defineClientPlugin';
import { createPluginI18n } from './createPluginI18n';
import type { PiBotClientExport } from '../../../src/contracts/kernel-client.js';

export { createPluginI18n, defineClientPlugin };

/**
 * 平台主题注册中心共享命名空间（供主题包插件通过 `import { theme } from 'pi-bot/client'`
 * 或 `globalThis.__PI_BOT_THEME__` 使用同一份注册表状态，避免重复打包 theme 模块导致注册表分裂）。
 */
export const theme = {
  registerThemePack,
  getRegisteredThemePacks,
  getThemePack,
  subscribeThemePacks,
  useThemePacks,
  useActiveThemePack,
  useThemePack,
  getStoredThemePreset,
  setStoredThemePreset,
  useThemePreset,
  applyThemeToDocument,
  applyThemePresetToDocument,
  persistThemeBootSnapshot,
  getStoredTheme,
  setStoredTheme,
  useThemeMode,
  resolveIsDark,
  DEFAULT_THEME_PRESET,
  THEME_STORAGE_KEY,
  THEME_PRESET_STORAGE_KEY,
  SKIN_BOOT_STORAGE_KEY,
};

export interface PlatformModules {
  react: typeof React & { default: typeof React };
  'react/jsx-runtime': {
    jsx: typeof jsx;
    jsxs: typeof jsxs;
    Fragment: typeof Fragment;
  };
  'react-dom': typeof ReactDOM & { default: typeof ReactDOM };
  'motion/react': {
    motion: typeof motion;
    AnimatePresence: typeof AnimatePresence;
    useReducedMotion: typeof useReducedMotion;
    LayoutGroup: typeof LayoutGroup;
    MotionConfig: typeof MotionConfig;
  };
  'pi-bot/client': {
    default: PiBotClientSdk;
  } & PiBotClientSdkComplete;
}

export interface PiBotClientSdk {
  slots: typeof slotRegistry;
  panels: typeof panelRegistry;
  commands: typeof commandRegistry;
  api: typeof api;
  useSlice: typeof useSlice;
  useI18n: typeof useI18n;
  createPluginI18n: typeof createPluginI18n;
  Button: typeof Button;
  Switch: typeof Switch;
  Select: typeof Select;
  ErrorBoundary: typeof ErrorBoundary;
  Hint: typeof Hint;
  SegmentedControl: typeof SegmentedControl;
  cn: typeof cn;
  copyText: typeof copyText;
  usePresence: typeof usePresence;
  defineClientPlugin: typeof defineClientPlugin;
  Surface: typeof Surface;
  ConfirmDialog: typeof ConfirmDialog;
  AttachmentList: typeof AttachmentList;
  CollapsibleTextBubble: typeof CollapsibleTextBubble;
  EntryTimestamp: typeof EntryTimestamp;
  resolveSafeHttpUrl: typeof resolveSafeHttpUrl;
  QrCode: typeof QrCode;
  ExternalMcpSection: typeof ExternalMcpSection;
  toolLabels: typeof toolLabelsRegistry;
  theme: typeof theme;
  motion: typeof motion;
  AnimatePresence: typeof AnimatePresence;
  useReducedMotion: typeof useReducedMotion;
  LayoutGroup: typeof LayoutGroup;
}

// 编译期守卫：若契约（src/contracts/kernel-client.ts）新增导出而 PiBotClientSdk 漏声明，
// MissingPiBotClientSdkExports 非 never，Record<..., never> 会要求对应 never 字段，
// 使 PlatformModules / createPlatformModules 编译失败；正常时等价于 PiBotClientSdk。
type MissingPiBotClientSdkExports = Exclude<PiBotClientExport, keyof PiBotClientSdk>;
type PiBotClientSdkComplete = PiBotClientSdk & Record<MissingPiBotClientSdkExports, never>;

declare global {
  // eslint-disable-next-line no-var
  var __PI_BOT_MODULES__: PlatformModules | undefined;
  // eslint-disable-next-line no-var
  var __PI_BOT_THEME__: typeof theme | undefined;
}

let cachedModules: PlatformModules | null = null;

export function createPlatformModules(): PlatformModules {
  const sdk: PiBotClientSdk = {
    slots: slotRegistry,
    panels: panelRegistry,
    commands: commandRegistry,
    api,
    useSlice,
    useI18n,
    createPluginI18n,
    Button,
    Switch,
    Select,
    ErrorBoundary,
    Hint,
    SegmentedControl,
    cn,
    copyText,
    usePresence,
    defineClientPlugin,
    Surface,
    ConfirmDialog,
    AttachmentList,
    CollapsibleTextBubble,
    EntryTimestamp,
    resolveSafeHttpUrl,
    QrCode,
    ExternalMcpSection,
    toolLabels: toolLabelsRegistry,
    theme,
    motion,
    AnimatePresence,
    useReducedMotion,
    LayoutGroup,
  };

  return {
    react: { ...React, default: React },
    'react/jsx-runtime': { jsx, jsxs, Fragment },
    'react-dom': { ...ReactDOM, default: ReactDOM },
    'motion/react': {
      motion,
      AnimatePresence,
      useReducedMotion,
      LayoutGroup,
      MotionConfig,
    },
    'pi-bot/client': {
      default: sdk,
      ...sdk,
    },
  };
}

/**
 * Installs shared host modules onto `globalThis.__PI_BOT_MODULES__`.
 * Idempotent and invoked lazily only when at least one client plugin bundle is loaded.
 */
export function installPlatformModules(): PlatformModules {
  if (globalThis.__PI_BOT_MODULES__) {
    cachedModules = globalThis.__PI_BOT_MODULES__;
    if (!globalThis.__PI_BOT_THEME__ && cachedModules['pi-bot/client']?.theme) {
      globalThis.__PI_BOT_THEME__ = cachedModules['pi-bot/client'].theme;
    }
    return cachedModules;
  }
  if (!cachedModules) {
    cachedModules = createPlatformModules();
  }
  globalThis.__PI_BOT_MODULES__ = cachedModules;
  globalThis.__PI_BOT_THEME__ = theme;
  return cachedModules;
}
