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
}): Promise<SystemFilePickResult> {
  const { host, fallbackClick, onFiles } = params;
  if (!canUseSystemFilePicker(host)) {
    fallbackClick();
    return Promise.resolve('fallback');
  }

  let handlesPromise: Promise<FileSystemFileHandleLike[]>;
  try {
    handlesPromise = host!.showOpenFilePicker!({ multiple: true });
  } catch (err) {
    if (isAbortError(err)) return Promise.resolve('cancelled');
    fallbackClick();
    return Promise.resolve('fallback');
  }

  return handlesPromise.then(
    async (handles) => {
      const settled = await Promise.allSettled(handles.map((handle) => handle.getFile()));
      const files: File[] = [];
      for (const item of settled) {
        if (item.status === 'fulfilled' && item.value) {
          files.push(item.value);
        }
      }
      if (files.length === 0) return 'empty';
      onFiles(files);
      return 'picker';
    },
    (err: unknown) => {
      if (isAbortError(err)) return 'cancelled';
      fallbackClick();
      return 'fallback';
    },
  );
}
