import React, { useEffect } from 'react';
import type { ApprovalRequest, ModelInfo } from '../../types';
import { fetchSwarmsForConversation, setSwarmApprovals } from '../../store/swarmStore';
import { SwarmDrawer } from './SwarmDrawer';

export const SwarmOverlay: React.FC<{
  conversationId: string | null;
  availableModels: ModelInfo[];
  approvals: ApprovalRequest[];
  onDecideApproval?: (id: string, decision: 'allow' | 'deny' | 'always') => Promise<void>;
}> = ({ conversationId, availableModels, approvals, onDecideApproval }) => {
  useEffect(() => {
    setSwarmApprovals(approvals);
  }, [approvals]);

  useEffect(() => {
    if (conversationId) void fetchSwarmsForConversation(conversationId);
  }, [conversationId]);

  return <SwarmDrawer availableModels={availableModels} approvals={approvals} onDecideApproval={onDecideApproval} />;
};
