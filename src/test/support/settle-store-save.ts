// Captured when setup.ts loads, before a test file can install fake timers.
const realSetTimeout = globalThis.setTimeout;

/**
 * Leave the store with no save pending.
 *
 * The store saves 1 s after its last change. A save still pending when a test
 * file ends logs while Vitest closes the worker, and the run fails with every
 * test passed (fm#2860). Every copy of the store a file loaded answers
 * `beforeunload` by flushing its pending save, or cancelling it while a session ends.
 */
export async function settleStoreSave(): Promise<void> {
  if (typeof window === 'undefined') return; // `@vitest-environment node`
  window.dispatchEvent(new Event('beforeunload'));
  // The flushed save is async: let it write and log before the hook ends.
  await new Promise<void>((resolve) => realSetTimeout(resolve, 0));
}
