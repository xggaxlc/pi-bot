import React, { useEffect } from 'react';
import type { ModelInfo } from '../../types';
import { fetchSwarmsForConversation } from '../../store/swarmStore';
import { SwarmDrawer } from './SwarmDrawer';

export const SwarmOverlay: React.FC<{
  conversationId: string | null;
  availableModels: ModelInfo[];
}> = ({ conversationId, availableModels }) => {
  useEffect(() => {
    if (conversationId) void fetchSwarmsForConversation(conversationId);
  }, [conversationId]);

  return <SwarmDrawer availableModels={availableModels} />;
};
