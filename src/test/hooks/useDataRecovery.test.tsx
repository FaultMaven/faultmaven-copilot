import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';

const {
  mockPM, storageGet, storageRemove, storageSet, storageSubscribe,
  handleCaseSelect, setState, isAuthenticated
} = vi.hoisted(() => ({
  mockPM: {
    isRecoveryInProgress: vi.fn().mockResolvedValue(false),
    detectExtensionReload: vi.fn().mockResolvedValue(false),
    recoverConversationsFromBackend: vi.fn(),
    markSyncComplete: vi.fn().mockResolvedValue(undefined)
  },
  storageGet: vi.fn(),
  storageRemove: vi.fn().mockResolvedValue(undefined),
  storageSet: vi.fn().mockResolvedValue(undefined),
  storageSubscribe: vi.fn(() => () => {}),
  handleCaseSelect: vi.fn(),
  setState: vi.fn(),
  isAuthenticated: vi.fn().mockResolvedValue(true)
}));

vi.mock('@faultmaven/copilot-ui/lib/utils/persistence-manager', () => ({ PersistenceManager: mockPM }));

vi.mock('@faultmaven/copilot-ui/lib/api', () => ({ authManager: { isAuthenticated } }));

vi.mock('@faultmaven/copilot-ui/lib/utils/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() })
}));

vi.mock('@faultmaven/copilot-ui/lib/utils/memory-manager', () => ({
  memoryManager: { sanitizeAndCapForPersistence: (c: any) => c }
}));

vi.mock('@faultmaven/copilot-ui/lib/optimistic', () => ({
  idMappingManager: { setState: vi.fn() }
}));

vi.mock('@faultmaven/copilot-ui/lib/state/store', () => ({
  useAppStore: {
    setState: (...a: any[]) => setState(...a),
    getState: () => ({ handleCaseSelect, conversations: {} })
  },
  hydrateStore: (...a: any[]) => setState(...a),
  saveNow: () => undefined
}));

import { useDataRecovery } from '@faultmaven/copilot-ui/shared/ui/hooks/useDataRecovery';
import { setHostStore } from '@faultmaven/copilot-ui/lib/host-store';
import { CURRENT_CASE_KEY, FORMER_STATE_KEYS, STORED_STATE_KEY } from '@faultmaven/copilot-ui/lib/state/stored-state';
import { hostWrapper } from '../support/host';
import { openCase, storedState } from '../support/stored-state';
import type { HostStore, WiredHost } from '@faultmaven/copilot-ui/shared/host';

// The host these tests mount. The three storage reads/writes in useDataRecovery
// now go through here; nothing in this file mocks the extension APIs, so a call
// site that had NOT been converted would fall through to the global mock in
// setup.ts and every assertion on `storageGet` / `storageRemove` below would
// find nothing — which is what makes them evidence rather than decoration.
const host: WiredHost = {
  store: {
    get: storageGet,
    set: storageSet,
    remove: storageRemove,
    subscribe: storageSubscribe,
  } as unknown as HostStore,
  // Unused by this hook; present because a host is whole or it is not one.
  endpoints: {
    apiUrl: async () => 'http://localhost:8090',
    dashboardUrl: async () => 'http://localhost:3333',
    subscribe: () => () => {},
  },
  navigation: { dashboard: vi.fn(), settings: null },
  pageCapture: { supported: false, reason: 'n/a', installUrl: 'https://example.invalid' },
  session: {
    user: { id: 'u1', username: 'op', roles: [] },
    accessToken: async () => 'stub',
    signOut: null,
    onUnauthorized: () => 'ended' as const,
    subscribeAuthState: () => () => {},
    signedInUser: async () => null,
  },
};
// As every host installs it: what the hook removes goes through `ownedStorage`.
beforeEach(() => setHostStore(host.store));
const wrapper = hostWrapper(host);
const renderRecovery = () => renderHook(() => useDataRecovery(), { wrapper });

describe('useDataRecovery — active-case restore', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    isAuthenticated.mockResolvedValue(true);
    storageGet.mockImplementation((keys: string[]) => {
      if (keys.includes(CURRENT_CASE_KEY)) {
        return Promise.resolve(openCase('u1', 'case-42'));
      }
      // hydration keys
      return Promise.resolve(storedState('u1', {
        conversationTitles: { 'case-42': 'Prod outage' },
        conversations: { 'case-42': [] }
      }));
    });
  });

  it('re-selects the persisted active case after a reload', async () => {
    renderRecovery();

    await waitFor(() => {
      expect(handleCaseSelect).toHaveBeenCalledWith('case-42');
    });
  });

  it('does not re-select when there is no persisted active case', async () => {
    storageGet.mockImplementation((keys: string[]) => {
      if (keys.includes(CURRENT_CASE_KEY)) return Promise.resolve({});
      return Promise.resolve(storedState('u1'));
    });

    renderRecovery();

    // Give the effect a tick to run.
    await waitFor(() => expect(mockPM.markSyncComplete).toHaveBeenCalled());
    expect(handleCaseSelect).not.toHaveBeenCalled();
  });

  // The 'does not restore when unauthenticated' case is gone with the gate it
  // covered. useDataRecovery runs inside CopilotPanel, which cannot be mounted
  // without a session, so there is no unauthenticated panel for a restore to be
  // doomed from — the host boundary makes the state unreachable rather than
  // guarded.

  // #143/H3: a logout landing mid-recovery must not let the hydrate re-write the
  // ended session's conversations into the store (which the subscriber would then
  // persist straight back into storage the purge just cleared).
  it('skips the store hydrate + active-case restore when a logout lands during recovery', async () => {
    const { bumpEpoch } = await import('@faultmaven/copilot-ui/lib/state/session-epoch');

    storageGet.mockImplementation((keys: string[]) => {
      if (keys.includes(CURRENT_CASE_KEY)) {
        return Promise.resolve(openCase('u1', 'case-42'));
      }
      // Hydration read (runs just before the hydrate) — simulate a logout here.
      bumpEpoch();
      return Promise.resolve(storedState('u1', {
        conversationTitles: { 'case-42': 'Prod outage' },
        conversations: { 'case-42': [] }
      }));
    });

    renderRecovery();

    await waitFor(() => expect(mockPM.markSyncComplete).toHaveBeenCalled());
    expect(setState).not.toHaveBeenCalled();          // store hydrate fenced
    expect(handleCaseSelect).not.toHaveBeenCalled();  // active-case restore fenced
  });
});

describe('useDataRecovery — conversation cache schema gate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    isAuthenticated.mockResolvedValue(false); // isolate the hydrate from the restore
  });

  /** Every write of the state's one value: a removal of it, or a set. */
  const writes = () => [...storageRemove.mock.calls.flat(2), ...storageSet.mock.calls.flatMap(([items]) => Object.keys(items))]
    .filter((key) => key === STORED_STATE_KEY);
  /** What an older build stored has been removed: whatever this mount writes, it has. */
  const settled = () => waitFor(() => expect(storageRemove).toHaveBeenCalledWith(FORMER_STATE_KEYS));

  const hydrateWith = (part: Parameters<typeof storedState>[1]) => {
    storageGet.mockImplementation((keys: string[]) =>
      keys.includes(CURRENT_CASE_KEY)
        ? Promise.resolve({})
        : Promise.resolve(storedState('u1', part))
    );
    return renderRecovery();
  };

  it('discards a cache written before system rows were admitted (#209)', async () => {
    // The delta fetch reads from the last row held, so the `role: "system"` rows
    // an older build dropped before it can never be re-requested, and the user with the stuck
    // runbook conversion is exactly the one whose case is still cached.
    hydrateWith({
      conversationTitles: { 'case-42': 'Prod outage' },
      conversations: { 'case-42': [{ id: 'm1', optimistic: false }] },
      pinnedCases: ['case-42'],
      conversationCacheVersion: 1
    });

    await waitFor(() => expect(setState).toHaveBeenCalled());

    expect(setState.mock.calls[0][0].conversations).toEqual({});
    // Everything else survives — this discards a cache, not user data. And it only reads.
    await settled();
    expect(writes()).toEqual([]);
    expect(setState.mock.calls[0][0].pinnedCases).toEqual(new Set(['case-42']));
    expect(setState.mock.calls[0][0].conversationTitles).toEqual({
      'case-42': 'Prod outage'
    });
  });

  it('discards a cache with no stamp', async () => {
    hydrateWith({
      conversations: { 'case-42': [{ id: 'm1', optimistic: false }] },
      conversationCacheVersion: undefined
    });

    await waitFor(() => expect(setState).toHaveBeenCalled());
    expect(setState.mock.calls[0][0].conversations).toEqual({});
  });

  it('keeps a cache stamped with the current version', async () => {
    const cached = { 'case-42': [{ id: 'm1', optimistic: false }] };
    hydrateWith({ conversations: cached });

    await waitFor(() => expect(setState).toHaveBeenCalled());
    expect(setState.mock.calls[0][0].conversations).toEqual(cached);
    await settled();
    expect(writes()).toEqual([]);
  });

  it('takes nothing of a first run, and writes none of the state', async () => {
    storageGet.mockResolvedValue({});
    renderRecovery();
    await waitFor(() => expect(setState).toHaveBeenCalled());
    await settled();
    expect(setState.mock.calls[0][0]).toEqual({ conversations: {}, conversationTitles: {}, titleSources: {}, pinnedCases: new Set() });
    expect(writes()).toEqual([]);
  });

  it.each([
    ['another account\'s', storedState('u2', { conversationTitles: { 'case-42': 'Theirs' } })],
    ['nobody\'s', storedState(undefined as never, { conversationTitles: { 'case-42': 'Theirs' } })],
    ['a list', { [STORED_STATE_KEY]: [] }],
    ['short of a field', storedState('u1', { conversationTitles: { 'case-42': 'Theirs' }, pinnedCases: undefined })],
    ['of another shape in one', storedState('u1', { conversationTitles: { 'case-42': 'Theirs' }, idMappings: {} })]
  ])('takes nothing of a value that is %s', async (_what, stored) => {
    storageGet.mockResolvedValue(stored);
    renderRecovery();
    await waitFor(() => expect(setState).toHaveBeenCalled());
    expect(setState.mock.calls[0][0]).toEqual({ conversations: {}, conversationTitles: {}, titleSources: {}, pinnedCases: new Set() });
  });
});

// One named assertion per converted call site, so the host boundary for this
// hook is covered by intent and not only as a side effect of the tests above.
describe('useDataRecovery — reaches storage through the host', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    isAuthenticated.mockResolvedValue(true);
    storageGet.mockImplementation((keys: string[]) =>
      keys.includes(CURRENT_CASE_KEY)
        ? Promise.resolve(openCase('u1', 'case-42'))
        : Promise.resolve(storedState('u1'))
    );
  });

  it('reads the hydration keys through host.store.get', async () => {
    renderRecovery();

    await waitFor(() => expect(mockPM.markSyncComplete).toHaveBeenCalled());
    expect(storageGet).toHaveBeenCalledWith([STORED_STATE_KEY]);
  });

  it('reads the active-case pointer through host.store.get', async () => {
    renderRecovery();

    await waitFor(() => expect(handleCaseSelect).toHaveBeenCalledWith('case-42'));
    expect(storageGet).toHaveBeenCalledWith([CURRENT_CASE_KEY]);
  });

  it('removes what an older build stored through host.store.remove', async () => {
    renderRecovery();

    await waitFor(() => expect(storageRemove).toHaveBeenCalledWith(FORMER_STATE_KEYS));
  });

  it.each([['another account\'s', openCase('u2', 'case-42')], ['a bare id, as older builds stored it', { [CURRENT_CASE_KEY]: 'case-42' }]])(
    'opens no case from a pointer that is %s', async (_what, pointer) => {
      storageGet.mockImplementation((keys: string[]) => Promise.resolve(keys.includes(CURRENT_CASE_KEY) ? pointer : storedState('u1')));
      renderRecovery();
      await waitFor(() => expect(mockPM.markSyncComplete).toHaveBeenCalled());
      expect(storageGet).toHaveBeenCalledWith([CURRENT_CASE_KEY]);
      expect(handleCaseSelect).not.toHaveBeenCalled();
    });
});
