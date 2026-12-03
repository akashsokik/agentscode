interface VisibilitySource {
  readonly hidden: boolean;
  addEventListener(type: 'visibilitychange', listener: () => void): void;
  removeEventListener(type: 'visibilitychange', listener: () => void): void;
}

interface GeometryOptions {
  presented: boolean;
  measure: () => void;
  hide: () => void;
  visibility: VisibilitySource;
  requestFrame: (callback: () => void) => number;
  cancelFrame: (id: number) => void;
}

/** Measure only on screen, waking immediately on visibilitychange; hide once per hidden period. */
export function watchBrowserGeometry({
  presented,
  measure,
  hide,
  visibility,
  requestFrame,
  cancelFrame,
}: GeometryOptions): () => void {
  let frame: number | null = null;
  let active: boolean | undefined;
  let disposed = false;
  const cancel = () => {
    if (frame === null) return;
    cancelFrame(frame);
    frame = null;
  };
  const tick = () => {
    frame = null;
    if (disposed) return;
    // Also guard a queued frame if the browser has not delivered visibilitychange yet.
    if (visibility.hidden) {
      sync();
      return;
    }
    measure();
    if (!disposed) frame = requestFrame(tick);
  };
  const sync = () => {
    if (disposed) return;
    const shown = presented && !visibility.hidden;
    if (active === shown) return;
    active = shown;
    cancel();
    if (shown) tick();
    else hide();
  };
  visibility.addEventListener('visibilitychange', sync);
  sync();
  return () => {
    disposed = true;
    cancel();
    visibility.removeEventListener('visibilitychange', sync);
  };
}
