import React, { useEffect } from 'react';
import type { ModelInfo } from '../../types';
import { fetchSwarmsForConversation, useSwarmSelector } from '../../store/swarmStore';
import { SwarmCoordinatorTranscriptHost } from './SwarmCoordinatorTranscriptHost';
import { SwarmDrawer } from './SwarmDrawer';

export const SwarmOverlay: React.FC<{
  conversationId: string | null;
  availableModels: ModelInfo[];
}> = ({ conversationId, availableModels }) => {
  const hasActiveDrawer = useSwarmSelector((s) => Boolean(s.activeDrawerSwarmId));

  useEffect(() => {
    if (conversationId) void fetchSwarmsForConversation(conversationId);
  }, [conversationId]);

  return (
    <>
      <SwarmDrawer availableModels={availableModels} />
      {!hasActiveDrawer && <SwarmCoordinatorTranscriptHost />}
    </>
  );
};
