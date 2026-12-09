import {
  type MouseEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

export type LineSelection = { anchor: number; start: number; end: number };

/**
 * Click, Shift+click, and drag-selection across numbered code lines.
 * Opens the composer only on mouseup after a selection starts.
 */
export function useLineSelection(enabled: boolean, resetKey?: unknown) {
  const [selection, setSelection] = useState<LineSelection | null>(null);
  const [dragging, setDragging] = useState(false);
  const [composerOpen, setComposerOpen] = useState(false);
  const latest = useRef<LineSelection | null>(null);
  const mouseup = useRef<(() => void) | null>(null);
  const prevReset = useRef(resetKey);

  const stopDragging = useCallback(() => {
    if (mouseup.current) {
      window.removeEventListener("mouseup", mouseup.current);
      mouseup.current = null;
    }
    setDragging(false);
  }, []);

  const clear = useCallback(() => {
    stopDragging();
    latest.current = null;
    setSelection(null);
    setComposerOpen(false);
  }, [stopDragging]);

  useEffect(() => stopDragging, [stopDragging]);

  useEffect(() => {
    if (!enabled) clear();
  }, [enabled, clear]);

  useEffect(() => {
    if (prevReset.current === resetKey) return;
    prevReset.current = resetKey;
    clear();
  }, [resetKey, clear]);

  const select = (line: number, extend: boolean) => {
    const anchor = extend && latest.current ? latest.current.anchor : line;
    const next = {
      anchor,
      start: Math.min(anchor, line),
      end: Math.max(anchor, line),
    };
    latest.current = next;
    setSelection(next);
  };

  const lineProps = (line: number) => ({
    onMouseDown: enabled
      ? (event: MouseEvent) => {
          event.preventDefault(); // no text selection while dragging
          select(line, event.shiftKey);
          stopDragging();
          setDragging(true);
          // Registered here, not in an effect, so a quick click's
          // mouseup cannot arrive before the listener exists.
          const onUp = () => {
            mouseup.current = null;
            setDragging(false);
            setComposerOpen(latest.current !== null);
          };
          mouseup.current = onUp;
          window.addEventListener("mouseup", onUp, { once: true });
        }
      : undefined,
    onMouseEnter: enabled && dragging ? () => select(line, true) : undefined,
  });

  return { selection, composerOpen, clear, lineProps };
}
