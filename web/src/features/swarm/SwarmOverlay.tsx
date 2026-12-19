import React from 'react';
import type { BotConfig, ModelInfo } from '../../types';
import { useSwarmSelector } from '../../store/swarmStore';
import { SwarmKickoffModal } from './SwarmKickoffModal';
import { SwarmDrawer } from './SwarmDrawer';

export const SwarmOverlay: React.FC<{
  activeBot: BotConfig | null;
  conversationId: string | null;
  availableModels: ModelInfo[];
}> = ({ activeBot, conversationId, availableModels }) => {
  const kickoffOpen = useSwarmSelector((s) => s.kickoffOpen);

  return (
    <>
      <SwarmKickoffModal open={kickoffOpen} activeBot={activeBot} conversationId={conversationId} />
      <SwarmDrawer availableModels={availableModels} />
    </>
  );
};
