/** Bounded process admission shared by sibling batches and their descendants. */
export function createChildSlots(limit: number) {
  let occupied = 0;
  const listeners = new Set<() => void>();
  let scheduled = false;
  const notify = () => {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      for (const listener of [...listeners]) listener();
    });
  };
  const tryHold = () => {
    if (occupied >= limit) return;
    occupied++;
    let released = false;
    return () => { if (!released) { released = true; occupied--; notify(); } };
  };
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  };
  return {
    tryHold, subscribe,
    async hold(signal: AbortSignal): Promise<() => void> {
      for (;;) {
        signal.throwIfAborted();
        const release = tryHold();
        if (release) return release;
        const { promise, resolve } = Promise.withResolvers<void>();
        const wake = () => resolve();
        const unsubscribe = subscribe(wake);
        signal.addEventListener("abort", wake, { once: true });
        try { await promise; }
        finally { unsubscribe(); signal.removeEventListener("abort", wake); }
      }
    },
  };
}

export type ChildSlots = ReturnType<typeof createChildSlots>;
