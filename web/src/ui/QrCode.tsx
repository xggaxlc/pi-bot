import React, { useEffect, useState } from 'react';
import { cn } from '../lib/utils';

export interface QrSvgData {
  size: number;
  path: string;
}

const QR_QUIET_MARGIN = 2;

type QrFactory = ((
  typeNumber: number,
  errorCorrectionLevel: 'L' | 'M' | 'Q' | 'H',
) => {
  addData(data: string, mode?: 'Byte'): void;
  make(): void;
  getModuleCount(): number;
  isDark(row: number, col: number): boolean;
}) & { stringToBytes: (s: string) => number[] };

/**
 * Dynamically imports `qrcode-generator` and encodes UTF-8 text into a compact SVG path.
 */
export async function generateQrSvgData(text: string): Promise<QrSvgData> {
  const mod: unknown = await import('qrcode-generator');
  const factory = (
    typeof mod === 'function'
      ? mod
      : (mod as { default: unknown }).default
  ) as QrFactory;
  // Encode UTF-8 bytes directly via Web API without pulling in qrcode_UTF8.mjs.
  factory.stringToBytes = (s: string) => Array.from(new TextEncoder().encode(s));
  const qr = factory(0, 'M');
  qr.addData(text, 'Byte');
  qr.make();
  const count = qr.getModuleCount();
  const parts: string[] = [];
  for (let row = 0; row < count; row += 1) {
    for (let col = 0; col < count; col += 1) {
      if (qr.isDark(row, col)) {
        parts.push(`M${col + QR_QUIET_MARGIN},${row + QR_QUIET_MARGIN}h1v1h-1z`);
      }
    }
  }
  return { size: count + QR_QUIET_MARGIN * 2, path: parts.join('') };
}

export interface QrCodeProps {
  value: string;
  ariaLabel: string;
  loadingText: string;
  errorText: string;
  className?: string;
}

/**
 * Generic SVG QR code renderer backed by lazy-loaded `qrcode-generator`.
 */
export const QrCode: React.FC<QrCodeProps> = ({
  value,
  ariaLabel,
  loadingText,
  errorText,
  className,
}) => {
  const [svgData, setSvgData] = useState<QrSvgData | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setSvgData(null);
    setFailed(false);
    generateQrSvgData(value)
      .then((next) => {
        if (!cancelled) setSvgData(next);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [value]);

  if (failed) {
    return (
      <p
        role="alert"
        className={cn(
          'rounded-[var(--radius-md)] border border-amber-500/25 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-800 dark:text-amber-200',
          className,
        )}
      >
        {errorText}
      </p>
    );
  }

  if (!svgData) {
    return (
      <div
        className={cn(
          'w-[184px] h-[184px] max-w-full rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--bg-surface-2)] flex items-center justify-center px-3 text-center text-[11px] text-[var(--text-muted)]',
          className,
        )}
        aria-live="polite"
      >
        {loadingText}
      </div>
    );
  }

  return (
    <div
      className={cn(
        'inline-flex rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-white p-2 shadow-xs',
        className,
      )}
    >
      <svg
        role="img"
        aria-label={ariaLabel}
        viewBox={`0 0 ${svgData.size} ${svgData.size}`}
        className="w-[176px] h-[176px] max-w-full block"
        shapeRendering="crispEdges"
      >
        <rect width={svgData.size} height={svgData.size} fill="#ffffff" />
        <path d={svgData.path} fill="#111111" />
      </svg>
    </div>
  );
};
