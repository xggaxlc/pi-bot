/**
 * File System Access API (`window.showOpenFilePicker`) 的最小结构化类型定义。
 * `web/tsconfig.json` 的 DOM lib 未包含该实验性接口，这里只声明本模块用到的字段。
 */
export interface FileSystemFileHandleLike {
  getFile(): Promise<File>;
}

export interface OpenFilePickerOptionsLike {
  multiple?: boolean;
  excludeAcceptAllOption?: boolean;
}

export type ShowOpenFilePickerFn = (
  options?: OpenFilePickerOptionsLike,
) => Promise<FileSystemFileHandleLike[]>;

export interface OpenFilePickerHost {
  showOpenFilePicker?: ShowOpenFilePickerFn;
  isSecureContext?: boolean;
}

export type SystemFilePickResult = 'picker' | 'cancelled' | 'fallback' | 'empty';

export interface SystemFilePickOutcome {
  result: SystemFilePickResult;
  failedCount: number;
  /** Synchronous exception thrown by `onFiles`; kept separate from `getFile()` read failures. */
  deliveryError?: unknown;
}

/**
 * 本次会话内系统选择器不可用标记。
 * 异步 reject 时调用栈已脱离瞬时用户手势，浏览器多半会静默拦截 `fallbackClick()`；
 * 置此标记后下一次点击经 `canUseSystemFilePicker()` 直接走同步 fallback（仍在手势内），保证第二次点击一定可用。
 */
let systemPickerUnavailable = false;

/**
 * 仅供测试重置模块级不可用标记，避免用例间相互污染。
 */
export function __resetSystemPickerStateForTests(): void {
  systemPickerUnavailable = false;
}

/**
 * 用户取消系统文件选择器时抛出 `AbortError`（含同步抛错与 Promise reject）。
 */
export function isAbortError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'AbortError';
}

/**
 * 判断宿主环境是否可调用 `window.showOpenFilePicker`。
 * 在 Android Chrome 132+ / Edge / WebView 132+ 的安全上下文（HTTPS / localhost）下，
 * 该接口直接拉起系统 `Files`（`ACTION_OPEN_DOCUMENT`），避开 `拍照 / 录像 / 照片和视频` chooser。
 */
export function canUseSystemFilePicker(host?: OpenFilePickerHost | null): boolean {
  if (systemPickerUnavailable) return false;
  return Boolean(
    host && typeof host.showOpenFilePicker === 'function' && host.isSecureContext !== false,
  );
}

/**
 * 优先使用 `showOpenFilePicker({ multiple: true })` 直接唤起系统文件管理器，不可用或非取消异常时回退到隐藏 `<input type="file">`。
 *
 * 注意：调用 `host.showOpenFilePicker` 与 `fallbackClick` 之前**不能** `await`，
 * 否则在移动端浏览器里会丢失瞬时用户手势激活（transient user activation）。
 */
export function pickFilesViaSystemOrInput(params: {
  host?: OpenFilePickerHost | null;
  fallbackClick: () => void;
  onFiles: (files: File[]) => void;
}): Promise<SystemFilePickOutcome> {
  const { host, fallbackClick, onFiles } = params;
  if (!canUseSystemFilePicker(host)) {
    fallbackClick();
    return Promise.resolve({ result: 'fallback', failedCount: 0 });
  }

  let handlesPromise: Promise<FileSystemFileHandleLike[]>;
  try {
    handlesPromise = host!.showOpenFilePicker!({ multiple: true });
  } catch (err) {
    if (isAbortError(err)) return Promise.resolve({ result: 'cancelled', failedCount: 0 });
    fallbackClick();
    return Promise.resolve({ result: 'fallback', failedCount: 0 });
  }

  return handlesPromise.then(
    async (handles) => {
      // Wrap with async so a synchronous throw from handle.getFile() becomes a rejected entry instead of escaping allSettled.
      const settled = await Promise.allSettled(handles.map(async (handle) => handle.getFile()));
      const files: File[] = [];
      let failedCount = 0;
      for (const item of settled) {
        if (item.status === 'fulfilled' && item.value) {
          files.push(item.value);
        } else {
          failedCount += 1;
        }
      }
      if (files.length === 0) return { result: 'empty', failedCount };
      try {
        onFiles(files);
      } catch (deliveryError) {
        return { result: 'picker', failedCount, deliveryError };
      }
      return { result: 'picker', failedCount };
    },
    (err: unknown) => {
      if (isAbortError(err)) return { result: 'cancelled', failedCount: 0 };
      // 异步失败时已失去瞬时用户手势：先置标记让下次点击同步回退，再 best-effort 尝试打开。
      systemPickerUnavailable = true;
      fallbackClick();
      return { result: 'fallback', failedCount: 0 };
    },
  );
}
