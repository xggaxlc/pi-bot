import React, { useCallback, useEffect, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { ChevronLeft, ChevronRight, Download, ExternalLink, X } from 'lucide-react';
import { Hint } from '../../components/Tooltip';
import { attachmentDownloadHref, isDirectDownloadable } from '../../lib/attachments';
import { DIALOG_EXIT_MS, usePresence, usePresenceValue } from '../../lib/usePresence';
import { cn } from '../../lib/utils';
import { useI18n } from '../../lib/i18n';
import {
  DEFAULT_ZOOM_STATE,
  LIGHTBOX_DRAG_THRESHOLD,
  clampScale,
  distance,
  isDoubleTap,
  panBy,
  pinchZoom,
  sameZoomState,
  toggleDoubleTapZoom,
  wheelZoomFactor,
  zoomAround,
  type PinchStart,
  type Point,
  type Size,
  type TapRecord,
  type ZoomState,
} from './lib/imageLightboxZoom';

export interface LightboxImage {
  url: string;
  name?: string;
  /**
   * 可选的高清文件对象（如待发附件区的已处理图片）：缩略图仍用小图 URL 省内存，
   * 仅在弹窗展示该张图时按需生成 Object URL，切换或关闭后立即回收。
   */
  fullBlob?: Blob;
}

interface ImageLightboxProps {
  images: LightboxImage[];
  /** `null` 关闭；否则是 `images` 里的下标。 */
  index: number | null;
  onIndexChange: (index: number | null) => void;
}

/**
 * 单指 / 双指手势的状态机快照（存 ref，不进 React state）。
 * - `pan`：单指按住；`panStart` 是起点（视口中心相对坐标），`panStartZoom` 是按下时的缩放快照；
 * - `pinch`：两根及以上手指；`pinchStart` 固定捏合开始时的缩放与两指位置；
 * - `moved`：本次手势是否发生过超过阈值的位移（或出现过第二根手指），用来压制松手后的 click 与双击判定；
 * - `tapCandidate`：按下至今是否仍可能是一次轻点（单指、未移动、没经历多指）。
 */
interface LightboxGesture {
  mode: 'none' | 'pan' | 'pinch';
  moved: boolean;
  tapCandidate: boolean;
  tapOnImage: boolean;
  panStart: Point | null;
  panStartZoom: ZoomState;
  pinchStart: PinchStart | null;
}

const idleGesture = (): LightboxGesture => ({
  mode: 'none',
  moved: false,
  tapCandidate: false,
  tapOnImage: false,
  panStart: null,
  panStartZoom: DEFAULT_ZOOM_STATE,
  pinchStart: null,
});

interface ViewportMetrics {
  rect: DOMRect;
  viewport: Size;
  content: Size;
}

/** 指针的 client 坐标 → 视口中心相对坐标（灯箱内容区整屏居中，与未缩放图片中心重合）。 */
function toViewportPoint(clientX: number, clientY: number, rect: DOMRect): Point {
  return { x: clientX - rect.left - rect.width / 2, y: clientY - rect.top - rect.height / 2 };
}

function firstTwoPoints(pointers: Map<number, Point>): [Point, Point] | null {
  const iterator = pointers.values();
  const first = iterator.next();
  if (first.done) return null;
  const second = iterator.next();
  if (second.done) return null;
  return [first.value, second.value];
}

/** 交互按钮 / 链接上的按下不参与手势（缩放状态下它们必须照常可点）。 */
function isInteractiveTarget(target: EventTarget | null): boolean {
  const element = target as Element | null;
  return Boolean(element && typeof element.closest === 'function' && element.closest('button, a, [role="button"]'));
}

/** 铺满整屏的手势层（空白区域）—— 点它等同点空白，关闭灯箱。 */
function isBlankLayerTarget(target: EventTarget | null): boolean {
  const element = target as Element | null;
  return Boolean(element && typeof element.hasAttribute === 'function' && element.hasAttribute('data-lightbox-gesture'));
}

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

/**
 * 图片大图查看：Radix Dialog 负责 Esc、焦点陷阱与 portal，左右翻页自己实现（不引第三方库）。
 * 遮罩整屏当内容区，点空白处关闭；点图片/按钮不会冒泡成关闭。
 *
 * 手势缩放（双指捏合 / 放大后单指平移 / 双击 / 桌面滚轮）走 Pointer Events + 原生非 passive wheel 监听，
 * 数学都在 `lib/imageLightboxZoom.ts`；这里是 DOM 接线与指针状态机。
 */
export const ImageLightbox: React.FC<ImageLightboxProps> = ({ images, index, onIndexChange }) => {
  const { t } = useI18n();
  const open = index !== null && images.length > 0;
  const { present, visible } = usePresence(open, DIALOG_EXIT_MS);
  const currentTarget = index !== null && images[index] ? { image: images[index], index } : null;
  const currentPresence = usePresenceValue(currentTarget, DIALOG_EXIT_MS);
  const current = open ? currentTarget?.image : currentPresence.value?.image;
  const displayIndex = open ? index : (currentPresence.value?.index ?? null);
  const multiple = images.length > 1;
  const activeBlob = present && current?.fullBlob instanceof Blob ? current.fullBlob : null;
  const [fullPreview, setFullPreview] = useState<{ blob: Blob; url: string } | null>(null);

  useEffect(() => {
    if (!activeBlob || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
      setFullPreview(null);
      return;
    }
    let created: string | null = null;
    try {
      created = URL.createObjectURL(activeBlob);
      setFullPreview({ blob: activeBlob, url: created });
    } catch {
      setFullPreview(null);
    }
    return () => {
      if (created && typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(created);
      }
    };
  }, [activeBlob]);

  const contentRef = useRef<HTMLDivElement | null>(null);
  const [contentNode, setContentNode] = useState<HTMLDivElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const [zoom, setZoom] = useState<ZoomState>(DEFAULT_ZOOM_STATE);
  const [smooth, setSmooth] = useState(false);
  const zoomRef = useRef<ZoomState>(DEFAULT_ZOOM_STATE);
  const pointersRef = useRef<Map<number, Point>>(new Map());
  const gestureRef = useRef<LightboxGesture>(idleGesture());
  const suppressClickRef = useRef(false);
  const lastTapRef = useRef<TapRecord | null>(null);

  // Radix Portal 的挂载是 layout effect 里异步（首帧返回 null）的，effect 首次跑时 ref 还是空的；
  // 用回调 ref + state 记录真实 DOM 节点，节点就绪后 effect 重新挂监听。
  const attachContentRef = useCallback((node: HTMLDivElement | null) => {
    contentRef.current = node;
    setContentNode(node);
  }, []);

  const applyZoom = useCallback((next: ZoomState, options?: { smooth?: boolean }) => {
    if (options?.smooth !== undefined) setSmooth(options.smooth);
    if (sameZoomState(zoomRef.current, next)) return;
    zoomRef.current = next;
    setZoom(next);
  }, []);

  // 切图 / 关闭重开回到 1× 与零偏移。渲染期同步重置（render-phase update）——否则新图会先带着上一张的
  // 缩放画一帧；关闭时的退场动画不重置，避免淡出时突然缩回去。
  const viewKey = `${index ?? ''}:${current?.url ?? ''}`;
  const viewKeyRef = useRef(viewKey);
  const prevOpenRef = useRef(open);
  const needsReset = open && (!prevOpenRef.current || viewKeyRef.current !== viewKey);
  if (needsReset) {
    zoomRef.current = DEFAULT_ZOOM_STATE;
    pointersRef.current.clear();
    gestureRef.current = idleGesture();
    suppressClickRef.current = false;
    lastTapRef.current = null;
    if (!sameZoomState(zoom, DEFAULT_ZOOM_STATE)) setZoom(DEFAULT_ZOOM_STATE);
    if (smooth) setSmooth(false);
  }
  prevOpenRef.current = open;
  viewKeyRef.current = viewKey;

  useEffect(() => {
    if (!present || !contentNode) return;
    const node = contentNode;

    const measure = (): ViewportMetrics | null => {
      const container = contentRef.current;
      const img = imgRef.current;
      if (!container || !img) return null;
      const rect = container.getBoundingClientRect();
      const viewport: Size = { width: rect.width, height: rect.height };
      const content: Size = { width: img.offsetWidth, height: img.offsetHeight };
      if (!(viewport.width > 0 && viewport.height > 0 && content.width > 0 && content.height > 0)) {
        return null;
      }
      return { rect, viewport, content };
    };

    /** 进入（或重新基线化）捏合：以当前缩放与当前最前两根手指为起点，后续移动都相对它算。 */
    const startPinch = () => {
      const pair = firstTwoPoints(pointersRef.current);
      gestureRef.current = {
        mode: 'pinch',
        moved: true,
        tapCandidate: false,
        tapOnImage: false,
        panStart: null,
        panStartZoom: zoomRef.current,
        pinchStart: pair ? { state: zoomRef.current, a: pair[0], b: pair[1] } : null,
      };
      suppressClickRef.current = true;
      setSmooth(false);
    };

    /** 指针增减后重建状态机：>=2 根继续捏合（新基线），剩 1 根则改为该指拖动（已有手势，不再算轻点）。 */
    const rebalanceAfterPointerChange = () => {
      const pointers = pointersRef.current;
      if (pointers.size === 0) {
        gestureRef.current = idleGesture();
        return;
      }
      if (pointers.size === 1) {
        const remaining = pointers.values().next().value as Point;
        gestureRef.current = {
          mode: 'pan',
          moved: true,
          tapCandidate: false,
          tapOnImage: false,
          panStart: remaining,
          panStartZoom: zoomRef.current,
          pinchStart: null,
        };
        return;
      }
      startPinch();
    };

    const onPointerDown = (event: PointerEvent) => {
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      if (isInteractiveTarget(event.target)) return;
      const metrics = measure();
      if (!metrics) return;
      const pointers = pointersRef.current;
      if (pointers.size === 0) suppressClickRef.current = false;
      pointers.set(event.pointerId, toViewportPoint(event.clientX, event.clientY, metrics.rect));
      // 捕获在按下时的实际元素上（不是 Content）：鼠标拖出窗口也能收到 pointerup，且 click 的 target
      // 保持原样（img 上的轻点不会被当成点空白）。不手动 releasePointerCapture，up/cancel 浏览器会自动释放。
      const captureTarget = event.target as Element | null;
      if (captureTarget && typeof captureTarget.setPointerCapture === 'function') {
        try {
          captureTarget.setPointerCapture(event.pointerId);
        } catch {
          // 某些环境（合成事件 / 已释放指针）会抛 NotFoundError，忽略即可。
        }
      }
      setSmooth(false);
      if (pointers.size === 1) {
        gestureRef.current = {
          mode: 'pan',
          moved: false,
          tapCandidate: true,
          tapOnImage: event.target === imgRef.current,
          panStart: pointers.get(event.pointerId) ?? null,
          panStartZoom: zoomRef.current,
          pinchStart: null,
        };
        return;
      }
      startPinch();
    };

    const onPointerMove = (event: PointerEvent) => {
      const pointers = pointersRef.current;
      if (!pointers.has(event.pointerId)) return;
      const metrics = measure();
      if (!metrics) return;
      const point = toViewportPoint(event.clientX, event.clientY, metrics.rect);
      pointers.set(event.pointerId, point);
      const gesture = gestureRef.current;

      if (gesture.mode === 'pinch' && gesture.pinchStart) {
        const pair = firstTwoPoints(pointers);
        if (!pair) return;
        applyZoom(pinchZoom(gesture.pinchStart, { a: pair[0], b: pair[1] }, metrics.content, metrics.viewport));
        return;
      }

      if (gesture.mode !== 'pan' || !gesture.panStart || pointers.size !== 1) return;
      if (!gesture.moved) {
        if (distance(gesture.panStart, point) <= LIGHTBOX_DRAG_THRESHOLD) return;
        gesture.moved = true;
        suppressClickRef.current = true;
      }
      // 只有放大后才允许单指平移；1× 时移动只用于标记「拖过了」，避免误触关闭。
      if (gesture.panStartZoom.scale <= 1) return;
      const delta = { x: point.x - gesture.panStart.x, y: point.y - gesture.panStart.y };
      applyZoom(panBy(gesture.panStartZoom, delta, metrics.content, metrics.viewport));
    };

    const onPointerUp = (event: PointerEvent) => {
      const pointers = pointersRef.current;
      if (!pointers.has(event.pointerId)) return;
      const metrics = measure();
      if (metrics) {
        pointers.set(event.pointerId, toViewportPoint(event.clientX, event.clientY, metrics.rect));
      }
      pointers.delete(event.pointerId);
      const gesture = gestureRef.current;

      if (pointers.size === 0) {
        const wasTap = gesture.tapCandidate && !gesture.moved && gesture.mode !== 'pinch';
        gestureRef.current = idleGesture();
        if (!wasTap) return;
        const container = contentRef.current;
        if (!container) return;
        const rect = container.getBoundingClientRect();
        const tapPoint = toViewportPoint(event.clientX, event.clientY, rect);
        const record: TapRecord = { time: nowMs(), x: tapPoint.x, y: tapPoint.y, onImage: gesture.tapOnImage };
        if (isDoubleTap(lastTapRef.current, record)) {
          lastTapRef.current = null;
          suppressClickRef.current = true;
          const currentMetrics = measure();
          if (currentMetrics) {
            applyZoom(
              toggleDoubleTapZoom(zoomRef.current, tapPoint, currentMetrics.content, currentMetrics.viewport),
              { smooth: true },
            );
          }
        } else {
          lastTapRef.current = record;
        }
        return;
      }

      // 还有手指留在屏幕上：这一轮手势已不是轻点（双指先后抬起也一样）。
      suppressClickRef.current = true;
      rebalanceAfterPointerChange();
    };

    const onPointerCancel = (event: PointerEvent) => {
      const pointers = pointersRef.current;
      if (!pointers.has(event.pointerId)) return;
      pointers.delete(event.pointerId);
      const gesture = gestureRef.current;
      if (gesture.moved || gesture.mode === 'pinch') suppressClickRef.current = true;
      rebalanceAfterPointerChange();
    };

    const onWheel = (event: WheelEvent) => {
      if (pointersRef.current.size > 0) return;
      if (isInteractiveTarget(event.target)) return;
      const metrics = measure();
      if (!metrics) return;
      // React 的 onWheel 是 passive 的，preventDefault 无效，必须挂原生非 passive 监听。
      event.preventDefault();
      const factor = wheelZoomFactor(event.deltaY, { ctrlKey: event.ctrlKey, deltaMode: event.deltaMode });
      if (factor === 1) return;
      const currentZoom = zoomRef.current;
      const nextScale = clampScale(currentZoom.scale * factor);
      if (nextScale === currentZoom.scale) return;
      const anchor = toViewportPoint(event.clientX, event.clientY, metrics.rect);
      applyZoom(zoomAround(currentZoom, nextScale, anchor, metrics.content, metrics.viewport), { smooth: false });
    };

    node.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerCancel);
    node.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      node.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerCancel);
      node.removeEventListener('wheel', onWheel);
      pointersRef.current.clear();
      gestureRef.current = idleGesture();
    };
  }, [present, contentNode, applyZoom]);

  if (!present) return null;

  const displayUrl = current
    ? (fullPreview && fullPreview.blob === activeBlob ? fullPreview.url : current.url)
    : '';

  const move = (step: number) => {
    if (index === null || !multiple) return;
    onIndexChange((index + step + images.length) % images.length);
  };

  return (
    <Dialog.Root open={visible} onOpenChange={(next) => onIndexChange(next ? index : null)}>
      <Dialog.Portal forceMount>
        <Dialog.Content
          ref={attachContentRef}
          forceMount
          aria-describedby={undefined}
          className="fixed inset-0 z-[100] bg-black/90 backdrop-blur-sm flex items-center justify-center outline-none overscroll-none data-[state=open]:animate-in data-[state=open]:fade-in data-[state=closed]:animate-out data-[state=closed]:fade-out data-[state=closed]:!pointer-events-none"
          onClick={(event) => {
            // 捏合 / 拖动 / 平移过之后松手可能还会派发 click（落点可能是空白）：吃掉这一次，不关闭灯箱。
            if (suppressClickRef.current) {
              suppressClickRef.current = false;
              return;
            }
            if (event.target === event.currentTarget || isBlankLayerTarget(event.target)) {
              onIndexChange(null);
            }
          }}
          onKeyDown={(event) => {
            if (event.key === 'ArrowLeft') {
              event.preventDefault();
              move(-1);
            } else if (event.key === 'ArrowRight') {
              event.preventDefault();
              move(1);
            }
          }}
        >
          <Dialog.Title className="sr-only">{current?.name || t('dialogs.lightbox.aria')}</Dialog.Title>

          {/* 右上角：原图 / 下载 / 关闭 */}
          <div className="absolute top-3 right-3 flex items-center gap-1.5 z-10 pt-safe pr-safe">
            {current && (
              <Hint label={t('dialogs.lightbox.openNewTab')}>
                <a
                  href={attachmentDownloadHref(displayUrl, current.name)}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1.5 px-3 h-8 rounded-full border border-white/25 bg-black/65 text-white shadow-md backdrop-blur-md hover:bg-black/85 transition-colors text-[11px] font-medium"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  <span className="hidden sm:inline">{t('dialogs.lightbox.original')}</span>
                </a>
              </Hint>
            )}
            {/* 跨域图片的 `download` 会被浏览器忽略并改成当前页导航，只保留「原图」新标签入口。 */}
            {current && isDirectDownloadable(displayUrl) && (
              <Hint label={t('dialogs.lightbox.downloadAria')}>
                <a
                  href={attachmentDownloadHref(displayUrl, current.name)}
                  download={current.name || ''}
                  aria-label={t('dialogs.lightbox.downloadAria')}
                  className="w-8 h-8 rounded-full flex items-center justify-center border border-white/25 bg-black/65 text-white shadow-md backdrop-blur-md hover:bg-black/85 transition-colors cursor-pointer"
                >
                  <Download className="w-4 h-4" />
                </a>
              </Hint>
            )}
            <Dialog.Close asChild>
              <button
                type="button"
                aria-label={t('common.close')}
                className="w-8 h-8 rounded-full flex items-center justify-center border border-white/25 bg-black/65 text-white shadow-md backdrop-blur-md hover:bg-black/85 transition-colors cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </Dialog.Close>
          </div>

          {multiple && (
            <button
              type="button"
              aria-label={t('dialogs.lightbox.prev')}
              onClick={() => move(-1)}
              className="absolute left-2 sm:left-4 z-10 w-10 h-10 rounded-full flex items-center justify-center border border-white/25 bg-black/65 text-white shadow-md backdrop-blur-md hover:bg-black/85 transition-colors cursor-pointer"
            >
              <ChevronLeft className="w-5 h-5" />
            </button>
          )}

          {current && (
            <div
              data-lightbox-gesture=""
              className="absolute inset-0 flex items-center justify-center touch-none select-none [-webkit-touch-callout:none]"
            >
              <img
                key={current.url}
                ref={imgRef}
                src={displayUrl}
                alt={current.name ?? ''}
                draggable={false}
                onDragStart={(event) => event.preventDefault()}
                style={{
                  transform: `translate3d(${zoom.x}px, ${zoom.y}px, 0) scale(${zoom.scale})`,
                  transformOrigin: 'center center',
                  transition: smooth ? 'transform 180ms cubic-bezier(0.16, 1, 0.3, 1)' : 'none',
                  WebkitTouchCallout: 'none',
                  WebkitUserSelect: 'none',
                }}
                className={cn(
                  'object-contain max-h-[88vh] max-w-[92vw] rounded-[var(--radius-md)] select-none touch-none',
                  visible ? 'animate-dialog-in' : 'animate-dialog-out',
                )}
              />
            </div>
          )}

          {multiple && (
            <button
              type="button"
              aria-label={t('dialogs.lightbox.next')}
              onClick={() => move(1)}
              className="absolute right-2 sm:right-4 z-10 w-10 h-10 rounded-full flex items-center justify-center border border-white/25 bg-black/65 text-white shadow-md backdrop-blur-md hover:bg-black/85 transition-colors cursor-pointer"
            >
              <ChevronRight className="w-5 h-5" />
            </button>
          )}

          {multiple && (
            <div className="absolute bottom-4 left-1/2 -translate-x-1/2 px-3 h-7 inline-flex items-center rounded-full border border-white/25 bg-black/65 text-white shadow-md backdrop-blur-md text-[11px] tabular-nums select-none pb-safe">
              {(displayIndex ?? 0) + 1} / {images.length}
            </div>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
};
