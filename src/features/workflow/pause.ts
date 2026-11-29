/** The attached run can hold admission without aborting already-admitted work. */
export function createWorkflowPause() {
  let paused = false;
  const listeners = new Set<() => void>();
  const notify = () => { for (const listener of [...listeners]) listener(); };
  return {
    get paused() { return paused; },
    toggle() { paused = !paused; notify(); },
    onChange(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    async wait(signal: AbortSignal): Promise<void> {
      while (paused) {
        signal.throwIfAborted();
        await new Promise<void>((resolve, reject) => {
          const changed = () => { cleanup(); resolve(); };
          const aborted = () => { cleanup(); reject(signal.reason); };
          const cleanup = () => { listeners.delete(changed); signal.removeEventListener("abort", aborted); };
          listeners.add(changed);
          signal.addEventListener("abort", aborted, { once: true });
        });
      }
      signal.throwIfAborted();
    },
  };
}

export type WorkflowPause = ReturnType<typeof createWorkflowPause>;
