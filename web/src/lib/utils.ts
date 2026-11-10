import { type ClassValue, clsx } from 'clsx';

/**
 * 首屏还债（候选 A，07-spec-web-batch2 §4.1）：这里**只**用 `clsx`，不再 `twMerge`。
 *
 * `cn` 的两个调用方在首屏的只有 `CapabilitiesSection`，它的 class 不冲突（基础类 + 一个条件类），
 * `clsx` 就够。需要真合并冲突类的 `MemoryManagerModal` 是懒加载的，自己带一份 `twMerge`，
 * 别把它拉回头屏（`vite.config.ts` 的 `manualChunks` 也不再把它收进 `vendor-misc`）。
 */
export function cn(...inputs: ClassValue[]) {
  return clsx(inputs);
}
