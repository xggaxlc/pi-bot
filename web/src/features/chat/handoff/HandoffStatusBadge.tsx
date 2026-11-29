import React from 'react';
import { StatusBadge } from '../../../ui/StatusBadge';

/** 工作详情头状态徽标：同一词表 / 同一色板，外观走 StatusBadge 的 icon 变体。 */
export const HandoffStatusBadge: React.FC<{ status: string }> = ({ status }) => (
  <StatusBadge status={status} surface="headline" appearance="icon" />
);
