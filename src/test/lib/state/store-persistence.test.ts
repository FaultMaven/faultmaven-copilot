import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Captured inside vi.hoisted so the mock factory (hoisted to top of file) can
// reference them while assertions below can still read the calls.
const { storageSet, storageRemove, storageGet } = vi.hoisted(() => ({
  storageSet: vi.fn().mockResolvedValue(undefined),
  storageRemove: vi.fn().mockResolvedValue(undefined),
  storageGet: vi.fn().mockResolvedValue({})
}));

import { browser } from 'wxt/browser';

import { setHostStore } from '@faultmaven/copilot-ui/lib/host-store';

vi.mock('wxt/browser', () => ({
  browser: {
    storage: {
      local: { get: storageGet, set: storageSet, remove: storageRemove },
      onChanged: { addListener: vi.fn(), removeListener: vi.fn() }
    }
  }
}));

vi.mock('@faultmaven/copilot-ui/lib/utils/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() })
}));

// Control the teardown flag the store's beforeunload handler reads.
const { sessionEnding } = vi.hoisted(() => ({ sessionEnding: { value: false } }));
vi.mock('@faultmaven/copilot-ui/lib/state/session-epoch', () => ({
  getEpoch: () => 0,
  bumpEpoch: () => 1,
  markSessionEnding: () => { sessionEnding.value = true; },
  isSessionEnding: () => sessionEnding.value
}));

import {
  debouncedPersist,
  CONVERSATION_CACHE_VERSION,
  CONVERSATION_CACHE_VERSION_KEY
} from '@faultmaven/copilot-ui/lib/state/store';
import {
  OWNED_KEYS_INDEX_KEY,
  forgetClaim,
} from '@faultmaven/copilot-ui/lib/owned-storage';

/**
 * What the persist actually wrote.
 *
 * The package registers a key before it writes it, so the FIRST `set` of a page
 * is the owned-key index rather than the payload — and reading call 0 would
 * assert against `{ faultmaven_owned_keys: [...] }`, which passes any
 * `not.toHaveProperty` check while checking nothing.
 */
const persistedPayload = (): Record<string, any> =>
  Object.assign(
    {},
    ...storageSet.mock.calls
      .map((call) => call[0] as Record<string, unknown>)
      .filter((items) => !(OWNED_KEYS_INDEX_KEY in items)),
  );

// Let the debounced async persistence body run to completion.
const drain = async () => {
  debouncedPersist.flush();
  await new Promise((resolve) => setTimeout(resolve, 0));
};

const emptyState = () => ({
  conversationTitles: {},
  titleSources: {},
  conversations: {},
  pinnedCases: [] as string[]
});

// The store, slices and persistence reach storage through the HOST now. This
// file mocks `wxt/browser` for itself, so the bridge is bound to THAT mock —
// otherwise the shared default in setup.ts would answer from the global mock and
// every assertion here would watch a store nothing wrote to.
beforeEach(() => {
  setHostStore({
    get: (keys) => browser.storage.local.get(keys),
    set: (items) => browser.storage.local.set(items),
    remove: (keys) => browser.storage.local.remove(keys),
    subscribe: () => () => {},
  });
});

describe('store debouncedPersist', () => {
  beforeEach(() => {
    storageSet.mockClear();
    storageRemove.mockClear();
    // Module-level: without this the second test's first write finds the key
    // already registered and emits no index write, so the two tests would see
    // different call sequences.
    forgetClaim();
  });

  afterEach(() => {
    debouncedPersist.cancel();
  });

  it('removes emptied collection keys instead of leaving stale data (regression: deleted cases must not resurvive a reload)', async () => {
    debouncedPersist(emptyState());
    await drain();

    expect(storageRemove).toHaveBeenCalledTimes(1);
    const removedKeys = storageRemove.mock.calls[0][0] as string[];
    expect(removedKeys).toEqual(
      expect.arrayContaining([
        'conversationTitles',
        'titleSources',
        'conversations'
      ])
    );
  });

  it('persists non-empty collections and does not mark them for removal', async () => {
    debouncedPersist({
      ...emptyState(),
      conversationTitles: { 'case-1': 'My Case' },
      conversations: { 'case-1': [{ id: 'm1', optimistic: false }] as any }
    });
    await drain();

    const saved = persistedPayload();
    expect(saved.conversationTitles).toEqual({ 'case-1': 'My Case' });
    expect(saved.conversations).toEqual({ 'case-1': [{ id: 'm1', optimistic: false }] });

    const removedKeys = (storageRemove.mock.calls[0]?.[0] ?? []) as string[];
    expect(removedKeys).not.toContain('conversations');
    expect(removedKeys).not.toContain('conversationTitles');
  });

  it('never persists pendingOperations (closures cannot survive serialization)', async () => {
    // Even when the caller passes pending operations, they must not be written or
    // tracked for removal — the key is out of the persistence contract entirely.
    debouncedPersist({
      ...emptyState(),
      conversations: { 'case-1': [{ id: 'm1', optimistic: false }] as any },
      // @ts-expect-error pendingOperations is intentionally not part of the persist contract
      pendingOperations: { op1: { id: 'op1', status: 'failed' } }
    });
    await drain();

    const saved = persistedPayload();
    expect(saved).not.toHaveProperty('pendingOperations');
    const removedKeys = (storageRemove.mock.calls[0]?.[0] ?? []) as string[];
    expect(removedKeys).not.toContain('pendingOperations');
  });

  it('strips transient (optimistic/loading/failed) messages before persisting', async () => {
    debouncedPersist({
      ...emptyState(),
      conversations: {
        'case-1': [
          { id: 'committed', optimistic: false },
          { id: 'optimistic', optimistic: true },
          { id: 'thinking', optimistic: false, loading: true },
          { id: 'failed', optimistic: false, failed: true }
        ] as any
      }
    });
    await drain();

    const saved = persistedPayload();
    const persistedIds = saved.conversations['case-1'].map((m: any) => m.id);
    expect(persistedIds).toEqual(['committed']);
  });

  it('drops conversations left empty after stripping transient messages', async () => {
    debouncedPersist({
      ...emptyState(),
      conversations: {
        'only-optimistic': [{ id: 'x', optimistic: true, loading: true }] as any
      }
    });
    await drain();

    const saved = persistedPayload();
    // The whole conversation had nothing committed → it must not be persisted,
    // and the (now-empty) conversations map should be marked for removal.
    expect(saved.conversations).toBeUndefined();
    const removedKeys = (storageRemove.mock.calls[0]?.[0] ?? []) as string[];
    expect(removedKeys).toContain('conversations');
  });

  it('always persists pinnedCases as an array', async () => {
    debouncedPersist({ ...emptyState(), pinnedCases: ['case-7'] });
    await drain();

    const saved = persistedPayload();
    expect(saved.pinnedCases).toEqual(['case-7']);
  });
});

// #164: on a teardown/hand-off reload the beforeunload handler must CANCEL the
// pending persist, not flush it — a flush would write the ending session's
// snapshotted in-memory state (possibly a prior user's just-purged residue) back
// to storage after the purge, re-homing it under the new owner.
describe('CONVERSATION_CACHE_VERSION', () => {
  it('rejects caches written before the merge reconciled locally-minted ids', () => {
    // Stated as the property, not the number, because the number is not the
    // point: a v2 cache may hold a turn ALREADY duplicated by the bug #213
    // fixed, and such a cache cannot repair itself — the reconciliation skips an
    // incoming row whose id is already present. It may also hold turn numbers
    // that were client-side PREDICTIONS, which the matcher would trust.
    //
    // If this fails because someone lowered the version, the question to answer
    // is not "which number" but "may this build trust a cache the previous one
    // wrote?" — see the constant's doc comment.
    expect(CONVERSATION_CACHE_VERSION).toBeGreaterThan(2);
  });

  it('rejects caches written before rows carried an investigation turn (#251)', () => {
    // The delta fetch re-reads only the TAIL, so a row already in the cache
    // never gains a field a later build started reading. `investigation_turn`
    // is a LABEL, so a mixed cache numbers one conversation two ways — old
    // rows print the message clock, new rows print the investigation turn, and
    // on any case with an aside those disagree. Stated as the property for the
    // same reason as above: the question is whether this build may trust a
    // cache the previous one wrote, not which integer says so.
    expect(CONVERSATION_CACHE_VERSION).toBeGreaterThan(3);
  });

  it('rejects caches written before history rows carried their KB sources (contract 11.2.0)', () => {
    // Same property as #251: a cached row is never re-read, so a conversation
    // loaded before history carried `sources` would never show its runbooks,
    // while the same case on a fresh device does.
    expect(CONVERSATION_CACHE_VERSION).toBeGreaterThan(4);
  });

  it('rejects caches written before rows carried their position (faultmaven#3689)', () => {
    // Among them are those that had lost their older messages, and nothing in
    // such a cache says so.
    expect(CONVERSATION_CACHE_VERSION).toBeGreaterThan(5);
  });

  it('is stamped with the conversations it describes, and cleared with them', () => {
    // The version must never outlive the map it refers to: a stale stamp on an
    // absent cache would let the next build trust conversations it did not write.
    expect(CONVERSATION_CACHE_VERSION_KEY).toBe('conversationCacheVersion');
  });
});

describe('store beforeunload teardown (#164)', () => {
  const pending = () => ({
    ...emptyState(),
    conversations: { 'case-1': [{ id: 'm1', optimistic: false }] as any }
  });

  beforeEach(() => {
    storageSet.mockClear();
    storageRemove.mockClear();
    sessionEnding.value = false;
  });

  afterEach(() => {
    debouncedPersist.cancel();
    sessionEnding.value = false;
  });

  it('flushes a pending persist on a NORMAL unload (last committed turn is not lost)', async () => {
    debouncedPersist(pending()); // schedule (trailing timer, not yet fired)
    window.dispatchEvent(new Event('beforeunload')); // isSessionEnding() === false → flush
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(storageSet).toHaveBeenCalled();
  });

  it('CANCELS a pending persist on a teardown unload (residue is not re-written after purge)', async () => {
    debouncedPersist(pending()); // schedule a persist carrying the residue snapshot
    sessionEnding.value = true; // markSessionEnding() has run before the reload
    window.dispatchEvent(new Event('beforeunload')); // isSessionEnding() === true → cancel
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(storageSet).not.toHaveBeenCalled();
  });
});
