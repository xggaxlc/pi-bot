import { useCallback, useEffect, useRef, useState } from 'react';
import type React from 'react';
import { domButtonsToRfbMask, domKeyToKeysym, mapCanvasPointerCoords } from './desktopHelpers';

export interface UseDesktopInputOptions {
  canvasRef: React.RefObject<HTMLCanvasElement>;
  sendWsJson: (payload: Record<string, unknown>) => boolean;
  shouldConnectWs: boolean;
  isRunning: boolean;
  canInteractStream: boolean;
}

export interface UseDesktopInputResult {
  quickText: string;
  setQuickText: React.Dispatch<React.SetStateAction<string>>;
  handleCompositionStart: () => void;
  handleCompositionEnd: () => void;
  handlePointerDown: (e: React.PointerEvent<HTMLCanvasElement>) => void;
  handlePointerMove: (e: React.PointerEvent<HTMLCanvasElement>) => void;
  handlePointerUp: (e: React.PointerEvent<HTMLCanvasElement>) => void;
  handleKeyDown: (e: React.KeyboardEvent<HTMLCanvasElement>) => void;
  handleKeyUp: (e: React.KeyboardEvent<HTMLCanvasElement>) => void;
  handleCanvasBlur: () => void;
  handleSendQuickText: (e: React.FormEvent) => void;
  handleShortcut: (keys: number[]) => void;
}

export function useDesktopInput({
  canvasRef,
  sendWsJson,
  shouldConnectWs,
  isRunning,
  canInteractStream,
}: UseDesktopInputOptions): UseDesktopInputResult {
  const [quickText, setQuickText] = useState<string>('');
  const isComposingRef = useRef<boolean>(false);
  const pressedKeysRef = useRef<Map<string, number>>(new Map());
  const lastButtonsRef = useRef<number>(0);

  // 为 canvas 绑定非 passive 的滚轮事件，防止滚动外层容器
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const handleWheel = (event: WheelEvent) => {
      event.preventDefault();
      const coords = mapCanvasPointerCoords(canvas, event.clientX, event.clientY);
      if (!coords) return;

      let wheelMask = 0;
      if (event.deltaY < 0) wheelMask |= 8;
      else if (event.deltaY > 0) wheelMask |= 16;
      if (event.deltaX < 0) wheelMask |= 32;
      else if (event.deltaX > 0) wheelMask |= 64;
      if (wheelMask === 0) return;

      const baseMask = lastButtonsRef.current;
      sendWsJson({ type: 'pointer', x: coords.x, y: coords.y, mask: baseMask | wheelMask });
      sendWsJson({ type: 'pointer', x: coords.x, y: coords.y, mask: baseMask });
    };

    canvas.addEventListener('wheel', handleWheel, { passive: false });
    return () => canvas.removeEventListener('wheel', handleWheel);
  }, [canvasRef, sendWsJson, shouldConnectWs, isRunning, canInteractStream]);

  const handlePointerDown = useCallback(
    (e: React.PointerEvent<HTMLCanvasElement>) => {
      e.currentTarget.focus({ preventScroll: true });
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // ignore if unsupported
      }
      const canvas = canvasRef.current;
      if (!canvas) return;
      const coords = mapCanvasPointerCoords(canvas, e.clientX, e.clientY);
      if (!coords) return;
      let mask = domButtonsToRfbMask(e.buttons);
      if (mask === 0) {
        if (e.button === 0) mask = 1;
        else if (e.button === 1) mask = 2;
        else if (e.button === 2) mask = 4;
      }
      lastButtonsRef.current = mask;
      sendWsJson({ type: 'pointer', x: coords.x, y: coords.y, mask });
    },
    [canvasRef, sendWsJson],
  );

  const handlePointerMove = useCallback(
    (e: React.PointerEvent<HTMLCanvasElement>) => {
      if (e.pointerType === 'touch' && e.buttons === 0) return;
      const canvas = canvasRef.current;
      if (!canvas) return;
      const coords = mapCanvasPointerCoords(canvas, e.clientX, e.clientY);
      if (!coords) return;
      const mask = domButtonsToRfbMask(e.buttons);
      lastButtonsRef.current = mask;
      sendWsJson({ type: 'pointer', x: coords.x, y: coords.y, mask });
    },
    [canvasRef, sendWsJson],
  );

  const handlePointerUp = useCallback(
    (e: React.PointerEvent<HTMLCanvasElement>) => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const coords = mapCanvasPointerCoords(canvas, e.clientX, e.clientY);
      if (!coords) return;
      const mask = domButtonsToRfbMask(e.buttons);
      lastButtonsRef.current = mask;
      sendWsJson({ type: 'pointer', x: coords.x, y: coords.y, mask });
    },
    [canvasRef, sendWsJson],
  );

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLCanvasElement>) => {
      if (e.nativeEvent.isComposing || e.key === 'Process') return;
      const keysym = domKeyToKeysym(e.key, e.code);
      if (keysym === null) return;
      e.preventDefault();
      e.stopPropagation();
      const keyId = e.code || e.key;
      const prevKeysym = pressedKeysRef.current.get(keyId);
      if (prevKeysym !== undefined && prevKeysym !== keysym) {
        sendWsJson({ type: 'key', keysym: prevKeysym, down: false });
      }
      pressedKeysRef.current.set(keyId, keysym);
      sendWsJson({ type: 'key', keysym, down: true });
    },
    [sendWsJson],
  );

  const handleKeyUp = useCallback(
    (e: React.KeyboardEvent<HTMLCanvasElement>) => {
      if (e.nativeEvent.isComposing || e.key === 'Process') return;
      const keyId = e.code || e.key;
      const recordedKeysym = pressedKeysRef.current.get(keyId);
      const keysym = recordedKeysym ?? domKeyToKeysym(e.key, e.code);
      if (keysym === null) return;
      e.preventDefault();
      e.stopPropagation();
      pressedKeysRef.current.delete(keyId);
      sendWsJson({ type: 'key', keysym, down: false });
    },
    [sendWsJson],
  );

  const handleCanvasBlur = useCallback(() => {
    if (pressedKeysRef.current.size === 0) return;
    for (const keysym of pressedKeysRef.current.values()) {
      sendWsJson({ type: 'key', keysym, down: false });
    }
    pressedKeysRef.current.clear();
  }, [sendWsJson]);

  const handleCompositionStart = useCallback(() => {
    isComposingRef.current = true;
  }, []);

  const handleCompositionEnd = useCallback(() => {
    isComposingRef.current = false;
  }, []);

  const handleSendQuickText = useCallback(
    (e: React.FormEvent) => {
      e.preventDefault();
      if (isComposingRef.current || !quickText) return;
      if (sendWsJson({ type: 'text', text: quickText })) {
        setQuickText('');
      }
    },
    [quickText, sendWsJson],
  );

  const handleShortcut = useCallback(
    (keys: number[]) => {
      sendWsJson({ type: 'shortcut', keys });
      canvasRef.current?.focus({ preventScroll: true });
    },
    [canvasRef, sendWsJson],
  );

  return {
    quickText,
    setQuickText,
    handleCompositionStart,
    handleCompositionEnd,
    handlePointerDown,
    handlePointerMove,
    handlePointerUp,
    handleKeyDown,
    handleKeyUp,
    handleCanvasBlur,
    handleSendQuickText,
    handleShortcut,
  };
}
