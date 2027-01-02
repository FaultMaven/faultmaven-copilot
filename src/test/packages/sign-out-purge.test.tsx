/**
 * Signing out leaves nothing of the previous user behind.
 *
 * The extension reaches sign-out through a screen that also purges, so the
 * store's reaction to "nobody is signed in" only had to fence the epoch. A host
 * whose sign-out arrives as a NOTIFICATION — a web host's own account menu,
 * another tab, a hard 401 — got no purge at all: the previous user's
 * conversations, titles, pins, active case and session id survived in storage
 * and in memory, and the next user hydrated them and sent the previous user's
 * `X-Session-Id`.
 *
 * Proved through a stub WEB host, which is the shape that was broken.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, waitFor } from '@testing-library/react';
import React from 'react';
import CopilotPanel from '@faultmaven/copilot-ui/shared/ui/CopilotPanel';
import { useAppStore } from '@faultmaven/copilot-ui/lib/state/store';
import { setHostStore, clearHostStore } from '@faultmaven/copilot-ui/lib/host-store';
import { idMappingManager, pendingOpsManager } from '@faultmaven/copilot-ui/lib/optimistic';
import {
  OWNED_KEYS_INDEX_KEY,
  forgetClaim,
  writeOnlyFor,
} from '@faultmaven/copilot-ui/lib/owned-storage';
import { caseCacheManager } from '@faultmaven/copilot-ui/lib/cache/case-cache';
import { STORED_STATE_KEY } from '@faultmaven/copilot-ui/lib/state/stored-state';
import { createStubHost } from '../support/host';
import { openCase, storedState } from '../support/stored-state';

vi.mock('@faultmaven/copilot-ui/shared/ui/components/ConversationsList', () => ({
  default: () => <div data-testid="conversations-list" />,
}));

/**
 * A web host namespaces what the package asks it to store — the Dashboard's
 * adapter writes `fm.copilot.<key>` — so the assertion is about the NAMESPACE
 * being empty, not about a bare key. The package never sees the prefix.
 */
const NS = 'fm.copilot.';

/** A value that belongs to the departing user and to nothing else. */
const SENTINEL = 'Disk pressure on worker-03 — user A only';

const STATE = {
  conversations: { 'case-1': [{ id: 't1', question: 'q', response: 'r' }] },
  conversationTitles: { 'case-1': 'Disk pressure' },
  pinnedCases: ['case-1'],
};
/** What a signed-in session leaves behind. */
const SEEDED = {
  ...storedState('stub-user', STATE),
  ...openCase('stub-user', 'case-1'),
  sessionId: 'sess-1',
  sessionCreatedAt: 1,
  sessionResumed: false,
  clientId: 'client-1',
  faultmaven_client_id: 'fm-client-1',
  // Its own session's: what removes it below is the sign-out, not the claim at the mount.
  faultmaven_data_owner_id: 'stub-user',
};
/** All a sign-out leaves: whose the data was. */
const OWNER = [`${NS}faultmaven_data_owner_id`];

describe('a null auth state purges the panel', () => {
  let stub: ReturnType<typeof createStubHost>;

  beforeEach(() => {
    vi.clearAllMocks();
    // Module-level, so one test's registrations would answer the next one's.
    writeOnlyFor('stub-user');
    stub = createStubHost(
      Object.fromEntries(Object.entries(SEEDED).map(([k, v]) => [NS + k, v])),
    );
    // Wrap the stub's store so every key it holds is namespaced, as a web host
    // adapter does. `stub.data` is then the host's real key space.
    setHostStore({
      get: async (keys: string[]) => {
        const out = await stub.store.get(keys.map((k) => NS + k));
        return Object.fromEntries(
          Object.entries(out).map(([k, v]) => [k.slice(NS.length), v]),
        );
      },
      set: (items) =>
        stub.store.set(Object.fromEntries(Object.entries(items).map(([k, v]) => [NS + k, v]))),
      remove: (keys: string[]) => stub.store.remove(keys.map((k) => NS + k)),
      subscribe: (keys: string[], onChange) =>
        stub.store.subscribe(keys.map((k) => NS + k), onChange),
    });
    useAppStore.setState({
      initializingCapabilities: false,
      capabilitiesError: null,
      currentUser: stub.host.session.user,
      conversations: STATE.conversations,
      conversationTitles: STATE.conversationTitles,
      pinnedCases: new Set(['case-1']),
      writeDeniedCaseIds: { 'case-1': true },
      activeCaseId: 'case-1',
      hasUnsavedNewChat: false,
    } as never);
    idMappingManager.setState({
      optimisticToReal: new Map([['opt_1', 'case-1']]),
      realToOptimistic: new Map([['case-1', 'opt_1']]),
    });
  });

  afterEach(() => {
    useAppStore.setState({ currentUser: null } as never);
  });

  const signOutThroughTheHost = async () => {
    render(<CopilotPanel host={stub.host} />);
    await waitFor(() => expect(stub.subscribeAuthState).toHaveBeenCalled());
    stub.authStateChanged(null);
  };

  it('empties the persisted namespace', async () => {
    await signOutThroughTheHost();

    await waitFor(() => {
      const surviving = Object.keys(stub.data);
      expect(surviving, `left in the ${NS} namespace: ${surviving.join(', ')}`).toEqual(OWNER);
    });
  });

  it('empties the in-memory store', async () => {
    await signOutThroughTheHost();

    await waitFor(() => {
      const s = useAppStore.getState();
      expect(s.currentUser).toBeNull();
      expect(s.conversations).toEqual({});
      expect(s.conversationTitles).toEqual({});
      expect(s.pinnedCases.size).toBe(0);
      // A refusal belongs to the account that met it (fm#1898).
      expect(s.writeDeniedCaseIds).toEqual({});
      expect(s.activeCaseId).toBeNull();
    });
  });

  it('clears the optimistic singletons, which outlive a session', async () => {
    await signOutThroughTheHost();

    await waitFor(() => {
      const mappings = idMappingManager.getState();
      expect(mappings.optimisticToReal.size).toBe(0);
      expect(mappings.realToOptimistic.size).toBe(0);
      expect(Object.keys(pendingOpsManager.getAll())).toEqual([]);
    });
  });

  // The keep-alive interval is what would otherwise keep pinging with a
  // credential the host has just discarded.
  it('stops the session heartbeat', async () => {
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');

    await signOutThroughTheHost();

    await waitFor(() => expect(useAppStore.getState().sessionId).toBeNull());
    expect(useAppStore.getState().isSessionInitialized).toBe(false);
    clearIntervalSpy.mockRestore();
  });

  // A queued debounced persist holds a snapshot of the PRE-purge state. Without
  // the guard it lands after the clear and puts it all back.
  it('a persist queued before the sign-out cannot repopulate the purge', async () => {
    const { debouncedPersist } = await import('@faultmaven/copilot-ui/lib/state/store');
    debouncedPersist({
      conversationTitles: STATE.conversationTitles,
      titleSources: {},
      conversations: STATE.conversations as never,
      pinnedCases: ['case-1'],
    });

    await signOutThroughTheHost();
    await waitFor(() => expect(useAppStore.getState().currentUser).toBeNull());

    debouncedPersist.flush();
    await new Promise((r) => setTimeout(r, 20));

    const surviving = Object.keys(stub.data);
    expect(surviving, `repopulated: ${surviving.join(', ')}`).toEqual(OWNER);
  });

  // …and signing in again must not leave persistence latched off for the life
  // of a page that never reloads.
  it('persistence works again for the next user', async () => {
    await signOutThroughTheHost();
    await waitFor(() => expect(useAppStore.getState().currentUser).toBeNull());

    const bob = { id: 'user-b', username: 'bob', roles: ['user'] };
    const session = { user: bob, signedInUser: async () => bob };
    await useAppStore.getState().recordSignedInUser(session); // as the mount of their panel does
    useAppStore.getState().recordSignedInUser(session);

    const { debouncedPersist } = await import('@faultmaven/copilot-ui/lib/state/store');
    debouncedPersist({
      conversationTitles: { 'case-b': 'B only' },
      titleSources: {},
      conversations: {} as never,
      pinnedCases: [],
    });
    debouncedPersist.flush();

    await waitFor(() =>
      expect(stub.data[NS + STORED_STATE_KEY]).toMatchObject({ owner: 'user-b', conversationTitles: { 'case-b': 'B only' } }),
    );
  });
  /**
   * The list was the bug, so the interesting key is one nobody listed.
   *
   * `faultmaven_case_cache` is the package's own `UserCase[]` cache — case ids
   * and titles — written by `CaseCacheManager` and never named by any of the
   * clears above. The Dashboard, running the real package, found the previous
   * user's titles still under `fm.copilot.faultmaven_case_cache` after a null
   * auth state.
   *
   * Seeded the way the package writes it, not by poking the host's map: what is
   * being tested is that WRITING a key is what makes it purgeable.
   */
  it('removes a key no purge list ever named', async () => {
    await caseCacheManager.setCachedCases([
      {
        case_id: 'case-1',
        title: SENTINEL,
        state: 'investigating',
        created_at: '2026-01-01T00:00:00Z',
        owner_id: 'user-a',
        enterprise_id: 'ent-a',
        closure_reason: null,
        closed_at: null,
      },
    ], caseCacheManager.currentGeneration());
    // Guards the guard: the sentinel is really in the host's key space first,
    // so its absence afterwards is the purge and not a write that never landed.
    expect(JSON.stringify(stub.data)).toContain(SENTINEL);

    await signOutThroughTheHost();

    await waitFor(() => {
      const carrying = Object.entries(stub.data)
        .filter(([, value]) => JSON.stringify(value).includes(SENTINEL))
        .map(([key]) => key);
      expect(carrying, `still carrying the previous user's title: ${carrying.join(', ')}`).toEqual(
        [],
      );
    });
  });

  /**
   * And a key this page never wrote.
   *
   * A page that loads and signs out without the panel writing anything has only
   * what the PREVIOUS page life left: the data, and the index beside it. An
   * in-memory registry would purge nothing here, which is the whole reason the
   * index is persisted.
   */
  it("removes what a previous page life wrote, with no write in this one", async () => {
    stub.data[NS + 'faultmaven_case_cache'] = {
      cases: [{ case_id: 'case-1', title: SENTINEL }],
      timestamp: Date.now(),
    } as never;
    stub.data[NS + OWNED_KEYS_INDEX_KEY] = ['faultmaven_case_cache'] as never;
    forgetClaim();

    await signOutThroughTheHost();

    await waitFor(() => {
      const carrying = Object.entries(stub.data)
        .filter(([, value]) => JSON.stringify(value).includes(SENTINEL))
        .map(([key]) => key);
      expect(carrying, `survived from the previous page: ${carrying.join(', ')}`).toEqual([]);
    });
  });
});

/**
 * The host tearing its own store down mid-purge.
 *
 * The Dashboard's shell unmounts the panel on the SAME event that delivers the
 * null auth state, and its cleanup cleared the host store while the purge was
 * still awaiting: four `No HostStore installed` throws, caught by the per-step
 * catches, and eight keys left behind. The host is fixing its ordering — and
 * the package must not need it to.
 */
describe('a sign-out purge outlives the store installation', () => {
  let stub: ReturnType<typeof createStubHost>;
  let said: string[];

  const install = () => {
    setHostStore({
      get: async (keys: string[]) => {
        const out = await stub.store.get(keys.map((k) => NS + k));
        return Object.fromEntries(
          Object.entries(out).map(([k, v]) => [k.slice(NS.length), v]),
        );
      },
      set: (items) =>
        stub.store.set(Object.fromEntries(Object.entries(items).map(([k, v]) => [NS + k, v]))),
      remove: (keys: string[]) => stub.store.remove(keys.map((k) => NS + k)),
      subscribe: (keys: string[], onChange) =>
        stub.store.subscribe(keys.map((k) => NS + k), onChange),
    });
  };

  beforeEach(() => {
    vi.clearAllMocks();
    writeOnlyFor('stub-user');
    said = [];
    for (const level of ['warn', 'error'] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        said.push(args.map((a) => (typeof a === 'string' ? a : String(a))).join(' '));
      });
    }
    stub = createStubHost(
      Object.fromEntries(Object.entries(SEEDED).map(([k, v]) => [NS + k, v])),
    );
    install();
    useAppStore.setState({
      initializingCapabilities: false,
      capabilitiesError: null,
      currentUser: stub.host.session.user,
      conversations: STATE.conversations,
      conversationTitles: STATE.conversationTitles,
      pinnedCases: new Set(['case-1']),
      activeCaseId: 'case-1',
      hasUnsavedNewChat: false,
    } as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    useAppStore.setState({ currentUser: null } as never);
  });

  it('empties the store it started with, even after the host clears it', async () => {
    // The key nobody listed, written the way the package writes it.
    await caseCacheManager.setCachedCases([
      {
        case_id: 'case-1',
        title: SENTINEL,
        state: 'investigating',
        created_at: '2026-01-01T00:00:00Z',
        owner_id: 'user-a',
        enterprise_id: 'ent-a',
        closure_reason: null,
        closed_at: null,
      },
    ], caseCacheManager.currentGeneration());
    expect(JSON.stringify(stub.data)).toContain(SENTINEL); // there to begin with

    render(<CopilotPanel host={stub.host} />);
    await waitFor(() => expect(stub.subscribeAuthState).toHaveBeenCalled());

    stub.authStateChanged(null);
    // What the host's cleanup does: on the very next microtask, while the purge
    // is between its awaits.
    await Promise.resolve();
    clearHostStore();

    await waitFor(() => {
      const surviving = Object.keys(stub.data);
      expect(surviving, `left behind: ${surviving.join(', ')}`).toEqual(OWNER);
    });
    expect(
      said.filter((line) => line.includes('No HostStore installed')),
      `the purge went looking for the store again:\n${said.join('\n')}`,
    ).toEqual([]);
  });

  /**
   * And with no store at ALL, one line rather than four failures — the
   * in-memory half still happens, because that is the half that does not need
   * the host.
   */
  it('says so once when there is no store to purge through, and does not throw', async () => {
    render(<CopilotPanel host={stub.host} />);
    await waitFor(() => expect(stub.subscribeAuthState).toHaveBeenCalled());

    clearHostStore();
    expect(() => stub.authStateChanged(null)).not.toThrow();

    await waitFor(() => expect(useAppStore.getState().currentUser).toBeNull());
    expect(useAppStore.getState().conversationTitles).toEqual({});

    const complaints = said.filter((line) =>
      line.includes('Signed out with no host store installed'),
    );
    expect(complaints.length, `said it ${complaints.length} times`).toBe(1);
  });
});
