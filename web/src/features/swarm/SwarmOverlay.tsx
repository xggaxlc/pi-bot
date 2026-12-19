import React, { useEffect } from 'react';
import type { ApprovalRequest, BotConfig, ModelInfo } from '../../types';
import { fetchSwarmsForConversation, setSwarmApprovals, useSwarmSelector } from '../../store/swarmStore';
import { SwarmKickoffModal } from './SwarmKickoffModal';
import { SwarmDrawer } from './SwarmDrawer';

export const SwarmOverlay: React.FC<{
  activeBot: BotConfig | null;
  conversationId: string | null;
  availableModels: ModelInfo[];
  approvals: ApprovalRequest[];
  onDecideApproval?: (id: string, decision: 'allow' | 'deny' | 'always') => Promise<void>;
}> = ({ activeBot, conversationId, availableModels, approvals, onDecideApproval }) => {
  const kickoffOpen = useSwarmSelector((s) => s.kickoffOpen);

  useEffect(() => {
    setSwarmApprovals(approvals);
  }, [approvals]);

  useEffect(() => {
    if (conversationId) void fetchSwarmsForConversation(conversationId);
  }, [conversationId]);

  return (
    <>
      <SwarmKickoffModal open={kickoffOpen} activeBot={activeBot} conversationId={conversationId} />
      <SwarmDrawer availableModels={availableModels} approvals={approvals} onDecideApproval={onDecideApproval} />
    </>
  );
};
