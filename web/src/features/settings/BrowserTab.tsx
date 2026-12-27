import React from 'react';
import { BrowserPairingCard } from './BrowserPairingCard';
import { BrowserCapabilityCard } from './BrowserCapabilityCard';

/** 设置 → 浏览器：独立页签，避免和功能扩展混在一起。上半是已连接的浏览器，下半是能力开关。 */
export function BrowserTab(): React.ReactElement {
  return (
    <div className="space-y-6">
      <BrowserPairingCard />
      <BrowserCapabilityCard />
    </div>
  );
}
