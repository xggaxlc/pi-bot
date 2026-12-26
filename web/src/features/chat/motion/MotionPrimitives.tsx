import React, { useEffect, useState } from 'react';
import { motion, useReducedMotion } from 'motion/react';
import type { HTMLMotionProps } from 'motion/react';
import { cn } from '../../../lib/utils';

export type SkinMotionMode = 'ios' | 'calm' | 'off';

/**
 * 读取 `<html data-skin-motion="ios|calm|off">`（未设置默认 `ios`），
 * 并合并系统 `prefers-reduced-motion` 与 `motion/react` 的降级信号。
 * 用 MutationObserver 监听属性切换，主题插件运行中切档即时生效。
 */
export function useSkinMotion(): SkinMotionMode {
  const reducedMotion = useReducedMotion();
  const [mode, setMode] = useState<SkinMotionMode>(() => readDocumentMotionMode());

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const root = document.documentElement;
    const sync = () => setMode(readDocumentMotionMode());
    sync();
    if (typeof MutationObserver !== 'function') return;
    const observer = new MutationObserver(sync);
    observer.observe(root, { attributes: true, attributeFilter: ['data-skin-motion'] });
    return () => observer.disconnect();
  }, []);

  if (reducedMotion) return 'off';
  return mode;
}

function readDocumentMotionMode(): SkinMotionMode {
  if (typeof document === 'undefined') return 'ios';
  const raw = document.documentElement.getAttribute('data-skin-motion');
  return raw === 'off' || raw === 'calm' ? raw : 'ios';
}

/**
 * 由 motion/react 驱动的弹簧按钮（当前用于「回到底部」胶囊）。
 * 退场严格限制在 110ms 内完成（`usePresence` 130ms 直接卸载 DOM），绝不硬切。
 */
export const ChatMotionButton: React.FC<HTMLMotionProps<'button'> & { visible: boolean }> = ({
  visible,
  className,
  children,
  ...rest
}) => {
  const mode = useSkinMotion();
  const off = mode === 'off';
  const ios = mode === 'ios';
  const hiddenState = ios ? { opacity: 0, y: visible ? 10 : 6 } : { opacity: 0 };
  const shownState = ios ? { opacity: 1, y: 0 } : { opacity: 1 };

  return (
    <motion.button
      type="button"
      initial={off ? false : visible ? hiddenState : false}
      animate={off ? { opacity: 1 } : visible ? shownState : hiddenState}
      transition={
        off
          ? { duration: 0 }
          : visible
            ? ios
              ? { type: 'spring', stiffness: 520, damping: 32, mass: 0.8 }
              : { duration: 0.16, ease: 'easeOut' }
            : { duration: 0.11, ease: 'easeIn' }
      }
      whileTap={off ? undefined : { scale: 0.95 }}
      className={cn(
        'absolute bottom-3 right-3 sm:right-6 z-20 flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-[color-mix(in_srgb,var(--bg-elevated)_95%,transparent)] backdrop-blur-md border border-[var(--border-strong)] text-[var(--text-secondary)] shadow-md hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] cursor-pointer select-none',
        !off && 'will-change-transform',
        off && 'transition-colors duration-150',
        !visible && 'pointer-events-none',
        className,
      )}
      {...rest}
    >
      {children}
    </motion.button>
  );
};

/**
 * 由 motion/react 驱动的入场浮层容器（当前用于 Composer 拖入文件提示遮罩）。
 * 退场 100ms 内结束（`usePresence` 120ms 卸载）。
 */
export const ChatMotionBox: React.FC<HTMLMotionProps<'div'> & { visible: boolean }> = ({
  visible,
  className,
  children,
  ...rest
}) => {
  const mode = useSkinMotion();
  const off = mode === 'off';
  const ios = mode === 'ios';
  const hiddenState = ios ? { opacity: 0, scale: 0.98 } : { opacity: 0 };
  const shownState = ios ? { opacity: 1, scale: 1 } : { opacity: 1 };

  return (
    <motion.div
      initial={off ? false : hiddenState}
      animate={off ? { opacity: 1 } : visible ? shownState : hiddenState}
      transition={
        off
          ? { duration: 0 }
          : visible
            ? ios
              ? { type: 'spring', stiffness: 480, damping: 34 }
              : { duration: 0.15, ease: 'easeOut' }
            : { duration: 0.1, ease: 'easeIn' }
      }
      className={cn(
        'pointer-events-none absolute inset-1 z-20 rounded-[var(--radius-md)] border-2 border-dashed border-[var(--accent-brand)] bg-[var(--accent-brand-soft)] backdrop-blur-[1px] flex items-center justify-center gap-2 text-xs font-medium text-[var(--accent-brand-fill,var(--accent-brand))]',
        !off && 'will-change-transform',
        className,
      )}
      {...rest}
    >
      {children}
    </motion.div>
  );
};
