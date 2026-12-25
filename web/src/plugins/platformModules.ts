import React from 'react';
import { Fragment, jsx, jsxs } from 'react/jsx-runtime';
import ReactDOM from 'react-dom';
import { ErrorBoundary } from '../components/ErrorBoundary';
import { api } from '../lib/api/client';
import { useI18n } from '../lib/i18n';
import { useSlice } from '../store/useStore';
import { Button } from '../ui/Button';
import { Switch } from '../ui/Switch';
import { slotRegistry } from './slotRegistry';
import type { ClientPluginDefinition } from './types';

export function defineClientPlugin<T extends ClientPluginDefinition>(definition: T): T {
  return definition;
}

export interface PlatformModules {
  react: typeof React & { default: typeof React };
  'react/jsx-runtime': {
    jsx: typeof jsx;
    jsxs: typeof jsxs;
    Fragment: typeof Fragment;
  };
  'react-dom': typeof ReactDOM & { default: typeof ReactDOM };
  'pi-bot/client': {
    default: PiBotClientSdk;
    slots: typeof slotRegistry;
    api: typeof api;
    useSlice: typeof useSlice;
    useI18n: typeof useI18n;
    Button: typeof Button;
    Switch: typeof Switch;
    ErrorBoundary: typeof ErrorBoundary;
    defineClientPlugin: typeof defineClientPlugin;
  };
}

export interface PiBotClientSdk {
  slots: typeof slotRegistry;
  api: typeof api;
  useSlice: typeof useSlice;
  useI18n: typeof useI18n;
  Button: typeof Button;
  Switch: typeof Switch;
  ErrorBoundary: typeof ErrorBoundary;
  defineClientPlugin: typeof defineClientPlugin;
}

declare global {
  // eslint-disable-next-line no-var
  var __PI_BOT_MODULES__: PlatformModules | undefined;
}

let cachedModules: PlatformModules | null = null;

export function createPlatformModules(): PlatformModules {
  const sdk: PiBotClientSdk = {
    slots: slotRegistry,
    api,
    useSlice,
    useI18n,
    Button,
    Switch,
    ErrorBoundary,
    defineClientPlugin,
  };

  return {
    react: { ...React, default: React },
    'react/jsx-runtime': { jsx, jsxs, Fragment },
    'react-dom': { ...ReactDOM, default: ReactDOM },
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
    return cachedModules;
  }
  if (!cachedModules) {
    cachedModules = createPlatformModules();
  }
  globalThis.__PI_BOT_MODULES__ = cachedModules;
  return cachedModules;
}
