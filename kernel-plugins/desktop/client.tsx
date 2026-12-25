import React from 'react';
import { defineClientPlugin } from 'pi-bot/client';
import type { DesktopQualitySetting } from './shared/types.js';
import './client/desktop.css';
import { DesktopView } from './client/DesktopView';
import { getDesktopCopy } from './client/i18n';
import { MonitorIcon } from './client/icons';

function parseDefaultQuality(raw: unknown): DesktopQualitySetting {
  if (raw === 'hd' || raw === 'saver') return raw;
  return 'auto';
}

export default defineClientPlugin({
  apply(ctx) {
    const defaultQuality = parseDefaultQuality(ctx.config?.defaultQuality);
    const DesktopPanelEntry: React.FC<{
      open: boolean;
      visible: boolean;
      fullscreen: boolean;
      onClose: () => void;
      onToggleFullscreen: () => void;
    }> = (props) => (
      <DesktopView
        open={props.open}
        visible={props.visible}
        fullscreen={props.fullscreen}
        onClose={props.onClose}
        onToggleFullscreen={props.onToggleFullscreen}
        defaultQuality={defaultQuality}
      />
    );

    const offPanel = ctx.panels.register({
      id: 'desktop',
      title: () => getDesktopCopy().title,
      openLabel: () => getDesktopCopy().openLabel,
      closeLabel: () => getDesktopCopy().closeLabel,
      description: () => getDesktopCopy().description,
      keywords: 'desktop vnc remote x11 电脑桌面 远程桌面 桌面 屏幕',
      icon: MonitorIcon,
      component: DesktopPanelEntry,
      defaultWidth: 640,
      minWidth: 420,
      maxWidthRatio: 0.72,
      showInHeader: true,
      showInCommandPalette: true,
      order: 10,
      errorTitle: getDesktopCopy().errorTitle,
    });

    ctx.effect(() => offPanel);
  },
});
