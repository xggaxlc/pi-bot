import React from 'react';
import { BotAvatar, BotShape } from '../types';

interface BotAvatarIconProps {
  avatar?: BotAvatar;
  name: string;
  size?: 'xs' | 'sm' | 'md' | 'lg' | 'xl';
  className?: string;
  badge?: number | string;
}

export const BotAvatarIcon: React.FC<BotAvatarIconProps> = ({
  avatar,
  name,
  size = 'md',
  className = '',
  badge,
}) => {
  const shape: BotShape = avatar?.shape || 'squircle';
  const color = avatar?.color || '#10b981';

  const sizeClasses = {
    xs: 'w-4 h-4 text-[8px]',
    sm: 'w-5 h-5 text-[10px]',
    md: 'w-7 h-7 text-xs',
    lg: 'w-9 h-9 text-sm',
    xl: 'w-16 h-16 text-2xl',
  }[size];

  const getShapeStyle = () => {
    switch (shape) {
      case 'circle':
        return 'rounded-full';
      case 'hexagon':
        return 'clip-hexagon';
      case 'triangle':
        return 'clip-triangle';
      case 'cloud':
        return 'rounded-[40%_40%_35%_45%]';
      case 'star':
        return 'clip-star';
      case 'squircle':
      default:
        return size === 'xl' ? 'rounded-2xl' : 'rounded-[6px]';
    }
  };

  const isGrokStyle = size === 'xl';

  return (
    <div className={`relative inline-flex items-center justify-center flex-shrink-0 select-none ${className}`}>
      {isGrokStyle ? (
        <div
          className={`${sizeClasses} ${getShapeStyle()} bg-[#111] text-white flex items-center justify-center font-bold shadow-md ring-1 ring-black/10`}
          style={{ backgroundColor: color || '#18181b' }}
        >
          {name.toLowerCase().includes('grok') ? (
            <div className="relative w-10 h-10 flex items-center justify-center">
              <div className="w-8 h-8 rounded-full bg-black border-2 border-white/20 flex items-center justify-center">
                <span className="w-2.5 h-2.5 rounded-full bg-white/90"></span>
              </div>
            </div>
          ) : (
            <span className="text-xl font-bold tracking-tight text-white">
              {name.slice(0, 2).toUpperCase()}
            </span>
          )}
        </div>
      ) : (
        <div
          className={`${sizeClasses} ${getShapeStyle()} flex items-center justify-center text-white shadow-2xs transition-transform`}
          style={{ backgroundColor: color }}
        >
          {/* 小尺寸和常规尺寸只显示统一精致的图标，彻底避免文字重叠 */}
          <svg
            className={`${size === 'xs' || size === 'sm' ? 'w-2.5 h-2.5' : 'w-3.5 h-3.5'} fill-current opacity-95`}
            viewBox="0 0 24 24"
            fill="none"
            xmlns="http://www.w3.org/2000/svg"
          >
            <path d="M7 11V7a5 5 0 0 1 10 0v4" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" />
            <rect x="4" y="11" width="16" height="10" rx="3" fill="currentColor" />
            <circle cx="9" cy="16" r="1.3" fill="#18181b" />
            <circle cx="15" cy="16" r="1.3" fill="#18181b" />
          </svg>
        </div>
      )}

      {badge !== undefined && (
        <span className="absolute -top-1 -right-1 bg-amber-500 text-white text-[10px] font-bold px-1.5 py-0.2 rounded-full min-w-4 text-center border-2 border-white dark:border-zinc-900 shadow-sm">
          {badge}
        </span>
      )}
    </div>
  );
};
