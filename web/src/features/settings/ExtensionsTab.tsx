import React from 'react';
import type { BotConfig } from '../../types';
import { KernelPluginsSection } from './extensions/KernelPluginsSection';

export interface ExtensionsTabProps {
  bots?: BotConfig[];
}

export const ExtensionsTab: React.FC<ExtensionsTabProps> = ({ bots = [] }) => {
  return <KernelPluginsSection bots={bots} />;
};
