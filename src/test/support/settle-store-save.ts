// Captured when setup.ts loads, before a test file can install fake timers.
const realSetTimeout = globalThis.setTimeout;

/**
 * Leave the store with no save pending.
 *
 * The store saves 1 s after its last change. A save still pending when a test
 * file ends logs while Vitest closes the worker, and the run fails with every
 * test passed (fm#2860). Every copy of the store a file loaded answers
 * `beforeunload` by flushing its pending save, or cancelling it while a session ends.
 * One whose page has claimed the store leaves a record instead and schedules the save
 * again, for a page that lives on: here none does, so that timer is dropped.
 */
export async function settleStoreSave(): Promise<void> {
  if (typeof window === 'undefined') return; // `@vitest-environment node`
  const scheduled: Array<ReturnType<typeof setTimeout>> = [];
  const schedule = globalThis.setTimeout;
  globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
    const timer = schedule(...args);
    scheduled.push(timer);
    return timer;
  }) as typeof setTimeout;
  window.dispatchEvent(new Event('beforeunload'));
  globalThis.setTimeout = schedule;
  scheduled.forEach((timer) => clearTimeout(timer));
  // The flushed save is async: let it write and log before the hook ends.
  await new Promise<void>((resolve) => realSetTimeout(resolve, 0));
}
