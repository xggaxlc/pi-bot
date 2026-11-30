import React from 'react';

interface PiBotLogoProps {
  size?: number | string;
  className?: string;
  variant?: 'badge' | 'glyph';
}

export const PiBotLogo: React.FC<PiBotLogoProps> = ({
  size = 24,
  className = '',
  variant = 'badge',
}) => {
  const pixelSize = typeof size === 'number' ? `${size}px` : size;

  if (variant === 'glyph') {
    return (
      <svg
        viewBox="0 0 100 100"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        style={{ width: pixelSize, height: pixelSize }}
        className={`inline-block select-none ${className}`}
        role="img"
        aria-label="Pi-Bot"
      >
        <defs>
          <linearGradient id="pibot-glyph-grad" x1="20" y1="20" x2="80" y2="80" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="var(--accent-brand, #10b981)" />
            <stop offset="100%" stopColor="var(--accent-brand-fill, #059669)" />
          </linearGradient>
        </defs>
        {/* Antenna */}
        <line x1="50" y1="15" x2="50" y2="25" stroke="var(--accent-brand, #10b981)" strokeWidth="4.5" strokeLinecap="round" />
        <circle cx="50" cy="13" r="5" fill="color-mix(in srgb, var(--accent-brand, #34d399) 75%, white)" />
        <circle cx="51.5" cy="11.5" r="1.8" fill="#ffffff" />

        {/* Left Pi Leg */}
        <path
          d="M 36 36 L 36 67 C 36 73 31 77 25 77 C 22 77 20 75 19 73"
          stroke="url(#pibot-glyph-grad)"
          strokeWidth="10"
          strokeLinecap="round"
          strokeLinejoin="round"
          fill="none"
        />

        {/* Right Pi Leg */}
        <path
          d="M 64 36 L 64 74 C 64 76 65.5 77 67 77"
          stroke="url(#pibot-glyph-grad)"
          strokeWidth="10"
          strokeLinecap="round"
          fill="none"
        />

        {/* Pi Top Bar */}
        <path
          d="M 21 35 C 21 29 27 25 34 25 L 70 25 C 76.5 25 81 29 81 34 C 81 39 76.5 41 70 41 L 33 41 C 26 41 21 38 21 35 Z"
          fill="url(#pibot-glyph-grad)"
        />

        {/* Robot Eyes */}
        <circle cx="36" cy="51" r="5.5" fill="#ffffff" />
        <circle cx="64" cy="51" r="5.5" fill="#ffffff" />
        <circle cx="37.5" cy="50" r="2.2" fill="var(--accent-brand-fill, #047857)" />
        <circle cx="65.5" cy="50" r="2.2" fill="var(--accent-brand-fill, #047857)" />

        {/* Smile */}
        <path
          d="M 46 56 Q 50 60 54 56"
          stroke="color-mix(in srgb, var(--accent-brand, #34d399) 75%, white)"
          strokeWidth="3"
          strokeLinecap="round"
          fill="none"
        />
      </svg>
    );
  }

  return (
    <svg
      viewBox="0 0 100 100"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      style={{ width: pixelSize, height: pixelSize }}
      className={`inline-block select-none shadow-xs ${className}`}
      role="img"
      aria-label="Pi-Bot"
    >
      <defs>
        <linearGradient id="pibot-badge-grad" x1="20" y1="20" x2="80" y2="80" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="color-mix(in srgb, var(--accent-brand, #10b981) 80%, white)" />
          <stop offset="100%" stopColor="var(--accent-brand, #059669)" />
        </linearGradient>
        <linearGradient id="pibot-badge-bg" x1="0" y1="0" x2="100" y2="100" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="var(--bg-code-header, #1f1e1b)" />
          <stop offset="100%" stopColor="var(--bg-code, #111110)" />
        </linearGradient>
      </defs>
      {/* Background container */}
      <rect width="100" height="100" rx="24" fill="url(#pibot-badge-bg)" />
      <rect x="1" y="1" width="98" height="98" rx="23" stroke="var(--border-code, #33312c)" strokeWidth="2" />

      {/* Antenna */}
      <line
        x1="50"
        y1="15"
        x2="50"
        y2="25"
        stroke="color-mix(in srgb, var(--accent-brand, #10b981) 85%, white)"
        strokeWidth="4.5"
        strokeLinecap="round"
      />
      <circle cx="50" cy="13" r="5" fill="color-mix(in srgb, var(--accent-brand, #34d399) 70%, white)" />
      <circle cx="51.5" cy="11.5" r="1.8" fill="#ffffff" />

      {/* Left Pi Leg */}
      <path
        d="M 36 36 L 36 67 C 36 73 31 77 25 77 C 22 77 20 75 19 73"
        stroke="url(#pibot-badge-grad)"
        strokeWidth="10"
        strokeLinecap="round"
        strokeLinejoin="round"
        fill="none"
      />

      {/* Right Pi Leg */}
      <path
        d="M 64 36 L 64 74 C 64 76 65.5 77 67 77"
        stroke="url(#pibot-badge-grad)"
        strokeWidth="10"
        strokeLinecap="round"
        fill="none"
      />

      {/* Pi Top Bar */}
      <path
        d="M 21 35 C 21 29 27 25 34 25 L 70 25 C 76.5 25 81 29 81 34 C 81 39 76.5 41 70 41 L 33 41 C 26 41 21 38 21 35 Z"
        fill="url(#pibot-badge-grad)"
      />

      {/* Robot Eyes */}
      <circle cx="36" cy="51" r="5.5" fill="#ffffff" />
      <circle cx="64" cy="51" r="5.5" fill="#ffffff" />
      <circle cx="37.5" cy="50" r="2.2" fill="var(--accent-brand-fill, #047857)" />
      <circle cx="65.5" cy="50" r="2.2" fill="var(--accent-brand-fill, #047857)" />

      {/* Smile */}
      <path
        d="M 46 56 Q 50 60 54 56"
        stroke="color-mix(in srgb, var(--accent-brand, #34d399) 70%, white)"
        strokeWidth="3"
        strokeLinecap="round"
        fill="none"
      />
    </svg>
  );
};
