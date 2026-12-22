/** Run `work` when the browser is idle, or after a moment where it cannot say. Returns a function that cancels it. */
export function whenIdle(work: () => void): () => void {
  const w = window as typeof window & {
    requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
    cancelIdleCallback?: (handle: number) => void;
  };
  if (typeof w.requestIdleCallback === 'function') {
    const handle = w.requestIdleCallback(work, { timeout: 10_000 });
    return () => w.cancelIdleCallback?.(handle);
  }
  const timer = setTimeout(work, 3_000);
  return () => clearTimeout(timer);
}
