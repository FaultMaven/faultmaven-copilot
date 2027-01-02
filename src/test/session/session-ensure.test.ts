/**
 * The panel's session ensure in a host that renews credentials
 * (faultmaven#1460; the findings of faultmaven-dashboard#255's review).
 *
 * Through the real request, mint, ensure and slice modules; only the network
 * (`fetchWithTimeout`) is stubbed. Each test gets a fresh copy of the package —
 * its store, epoch, ensure chain and timers — with the heartbeat interval
 * stubbed BEFORE the slice is imported, since the slice reads it at import.
 * Fake timers throughout, advanced step by step; `settle` drains the
 * microtasks a step started with one real macrotask, so nothing polls.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook } from '@testing-library/react';
import { createStubHost } from '../support/host';

const { fetchWithTimeout } = vi.hoisted(() => ({ fetchWithTimeout: vi.fn() }));
vi.mock('@faultmaven/copilot-ui/lib/utils/fetch-timeout', () => ({ fetchWithTimeout }));
vi.mock('@faultmaven/copilot-ui/lib/utils/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

const API = 'http://localhost:8090';
const MINT = `${API}/api/v1/sessions`;
const CASES = `${API}/api/v1/cases`;
const HEARTBEAT_MS = 10 * 60 * 1000;

const reply = (status: number, body: unknown = {}) =>
  ({ ok: status < 300, status, headers: new Headers(), json: async () => body }) as unknown as Response;
const minted = (sessionId: string, userId: string) =>
  reply(200, { session_id: sessionId, user_id: userId, status: 'active', created_at: 'now' });
const mints = () => fetchWithTimeout.mock.calls.filter(([url]) => url === MINT);
const heartbeats = () => fetchWithTimeout.mock.calls.filter(([url]) => String(url).endsWith('/heartbeat'));
const limited = (seconds: number) =>
  ({ ok: false, status: 429, headers: new Headers({ 'Retry-After': String(seconds) }), json: async () => ({}) }) as unknown as Response;
const deferred = () => {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((r) => { resolve = r; });
  return { promise, resolve };
};

// Captured before any test fakes the timers.
const realSetTimeout = globalThis.setTimeout;
const settle = () => new Promise<void>((resolve) => { realSetTimeout(resolve, 0); });
/** Advance fake time in steps, settling after each, so every retry is scheduled when it would be. */
const runFor = async (ms: number, step = 1_000) => {
  for (let elapsed = 0; elapsed < ms; elapsed += step) {
    await vi.advanceTimersByTimeAsync(step);
    await settle();
  }
};

async function loadPackage() {
  vi.stubEnv('VITE_HEARTBEAT_INTERVAL_MS', String(HEARTBEAT_MS));
  vi.resetModules();
  const [store, core, transport, hostStore, epoch, client, errors, hook, owned] = await Promise.all([
    import('@faultmaven/copilot-ui/lib/state/store'),
    import('@faultmaven/copilot-ui/lib/api/session-core'),
    import('@faultmaven/copilot-ui/lib/api/transport'),
    import('@faultmaven/copilot-ui/lib/host-store'),
    import('@faultmaven/copilot-ui/lib/state/session-epoch'),
    import('@faultmaven/copilot-ui/lib/api/client'),
    import('@faultmaven/copilot-ui/lib/errors/types'),
    import('@faultmaven/copilot-ui/shared/ui/hooks/useSessionManagement'),
    import('@faultmaven/copilot-ui/lib/owned-storage'),
  ]);
  return { ...store, ...core, ...transport, ...hostStore, ...epoch, ...client, ...errors, ...hook, ...owned };
}

let pkg: Awaited<ReturnType<typeof loadPackage>>;
let stub: ReturnType<typeof createStubHost>;
let token: string | null;
const onUnauthorized = vi.fn();
const init = (owner = 'u1') => pkg.useAppStore.getState().initializeSession(true, owner);

beforeEach(async () => {
  fetchWithTimeout.mockReset();
  onUnauthorized.mockReset();
  // The retry jitter at its midpoint (factor 1); a test that measures it sets its own.
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  Reflect.deleteProperty(navigator, 'locks');
  pkg = await loadPackage();
  stub = createStubHost({ faultmaven_client_id: 'client-1' });
  pkg.setHostStore(stub.store);
  token = 't1';
  pkg.setApiTransport({
    baseUrl: async () => API,
    accessToken: async () => {
      if (!token) throw new Error('no token right now');
      return token;
    },
    sessionId: async () => (stub.data.sessionId as string | undefined) ?? null,
    clearSession: () => pkg.clearPersistedSession(),
    onUnauthorized: (bearer: string) => onUnauthorized(bearer),
  });
  vi.useFakeTimers();
});

afterEach(async () => {
  await pkg.useAppStore.getState().clearSession();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.mocked(Math.random).mockRestore();
  Reflect.deleteProperty(navigator, 'locks');
});

describe('a mint the session outlived', () => {
  it('writes nothing when the session ends between its send and its answer', async () => {
    const mint = deferred();
    fetchWithTimeout.mockImplementation((url: string) => (url === MINT ? mint.promise : reply(200)));
    const started = init();
    await settle();
    expect(mints()).toHaveLength(1);

    pkg.bumpEpoch(); // a sign-out
    mint.resolve(minted('s1', 'u1'));
    await started;

    expect(stub.data.sessionId).toBeUndefined();
    expect(stub.data.sessionUserId).toBeUndefined();
    expect(pkg.useAppStore.getState().sessionId).toBeNull();
  });

  // The slice's two checks: after the ensure (before it requires a stored id),
  // and after its read-back.
  it('returns null, not a failure, from the slice for a mint the session outlived', async () => {
    token = null;
    await init(); // the panel's owner, no session yet
    token = 't1';
    const mint = deferred();
    fetchWithTimeout.mockImplementation((url: string) => (url === MINT ? mint.promise : reply(200)));
    const refreshed = pkg.useAppStore.getState().refreshSession();
    await settle();

    pkg.bumpEpoch();
    mint.resolve(minted('s1', 'u1'));

    await expect(refreshed).resolves.toBeNull();
  });

  it.each([['its session', () => minted('s1', 'u1')], ['its failure', () => reply(500)]])(
    'puts nothing of %s into the store of the account that replaced it', async (_what, answer) => {
      vi.stubGlobal('location', { reload: vi.fn() });
      pkg.useAppStore.setState({ currentUser: { id: 'u1', username: 'u1', roles: [] } });
      const mint = deferred();
      fetchWithTimeout.mockImplementation((url: string) => (url === MINT ? mint.promise : reply(200)));
      const started = init();
      await settle();
      expect(mints()).toHaveLength(1);

      pkg.useAppStore.getState().applyHostAuthState({ id: 'u2', username: 'u2', roles: [] });
      mint.resolve(answer());
      await started;
      vi.unstubAllGlobals();

      expect(pkg.useAppStore.getState()).toMatchObject({ currentUser: { id: 'u2' }, sessionId: null, isSessionInitialized: false, sessionError: null });
      expect(stub.data.sessionId).toBeUndefined();
    },
  );

  it('stores nothing when the session ends during the slice read-back', async () => {
    let reads = 0;
    stub.get.mockImplementation(async (keys: string[]) => {
      // The second read of these keys is the slice's read-back; the first, session-core's.
      if (keys.join().startsWith('sessionId,sessionUserId') && ++reads === 2) pkg.bumpEpoch();
      return Object.fromEntries(keys.filter((k) => k in stub.data).map((k) => [k, stub.data[k]]));
    });
    fetchWithTimeout.mockImplementation(async (url: string) => (url === MINT ? minted('s1', 'u1') : reply(200)));

    await init();

    expect(mints()).toHaveLength(1);
    expect(reads).toBe(2);
    expect(pkg.useAppStore.getState().sessionId).toBeNull();
  });

  it('is never sent when the session ends while it waits for the session lock', async () => {
    // Another context holds the lock (its own ensure, or a dead session's clear).
    let tail: Promise<unknown> = Promise.resolve();
    const request = vi.fn((_name: string, _opts: unknown, task: () => Promise<unknown>) => {
      const run = tail.then(task);
      tail = run.catch(() => {});
      return run;
    });
    Object.defineProperty(navigator, 'locks', { value: { request }, configurable: true });
    let release!: () => void;
    tail = new Promise<void>((resolve) => { release = resolve; });
    fetchWithTimeout.mockImplementation(async (url: string) => (url === MINT ? minted('s1', 'u1') : reply(200)));

    const started = init();
    await settle();
    expect(request).toHaveBeenCalledTimes(1);

    pkg.bumpEpoch(); // a sign-out while queued
    release();
    await started;

    expect(mints()).toHaveLength(0);
    expect(stub.data.sessionId).toBeUndefined();
    expect(pkg.useAppStore.getState().sessionId).toBeNull();
  });
});

describe('the ensure scheduler', () => {
  // 403 is defensive: the server's heartbeat answers none today.
  it.each([404, 403])('re-mints at once when a heartbeat is answered %i, not at the next tick', async (status) => {
    Object.assign(stub.data, { sessionId: 's1', sessionUserId: 'u1' });
    fetchWithTimeout.mockImplementation(async (url: string) => {
      if (url === MINT) return minted('s2', 'u1');
      return reply(String(url).endsWith('/s1/heartbeat') ? status : 200);
    });
    await init();
    expect(pkg.useAppStore.getState().sessionId).toBe('s1');

    await vi.advanceTimersByTimeAsync(HEARTBEAT_MS); // the first tick: s1 is refused
    await settle();

    expect(mints()).toHaveLength(1);
    expect(stub.data).toMatchObject({ sessionId: 's2', sessionUserId: 'u1' });
    expect(pkg.useAppStore.getState().sessionId).toBe('s2');
  });

  it('holds a session within seconds of a credential arriving after a failed init', async () => {
    token = null;
    fetchWithTimeout.mockImplementation(async (url: string) => (url === MINT ? minted('s1', 'u1') : reply(200)));
    await init();
    expect(pkg.useAppStore.getState().sessionId).toBeNull();

    await vi.advanceTimersByTimeAsync(15_000); // the first retry: still no credential
    await settle();
    expect(mints()).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(25_000); // 40 s: the credential arrives
    token = 't1';
    await settle();
    expect(mints()).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(5_000); // 45 s: the second retry, 30 s after the first
    await settle();

    expect(mints()).toHaveLength(1);
    expect(pkg.useAppStore.getState().sessionId).toBe('s1');
  });

  it('leaves the store without a session when the re-ensure after a heartbeat 404 fails', async () => {
    Object.assign(stub.data, { sessionId: 's1', sessionUserId: 'u1' });
    fetchWithTimeout.mockImplementation(async (url: string) => {
      if (url === MINT) return reply(500);
      return reply(String(url).endsWith('/s1/heartbeat') ? 404 : 200);
    });
    await init();

    await vi.advanceTimersByTimeAsync(HEARTBEAT_MS);
    await settle();

    expect(mints()).toHaveLength(1);
    expect(stub.data.sessionId).toBeUndefined();
    // The upload gate reads the store.
    expect(pkg.useAppStore.getState().sessionId).toBeNull();
  });

  it('keeps the heartbeat running through a refused retry', async () => {
    token = null;
    fetchWithTimeout.mockImplementation(async (url: string) => (url === MINT ? minted('s1', 'u1') : reply(200)));
    await init();
    await vi.advanceTimersByTimeAsync(15_000); // the first retry: refused, no credential
    await settle();
    token = 't1';
    await vi.advanceTimersByTimeAsync(30_000); // the second retry mints
    await settle();
    expect(pkg.useAppStore.getState().sessionId).toBe('s1');

    await vi.advanceTimersByTimeAsync(HEARTBEAT_MS - 45_000); // the first tick
    await settle();

    expect(heartbeats().map(([url]) => url)).toEqual([`${API}/api/v1/sessions/s1/heartbeat`]);
  });

  it('jitters each wait by up to 20%', async () => {
    vi.mocked(Math.random).mockReturnValue(0); // the low end: 0.8 of each wait
    fetchWithTimeout.mockImplementation(async (url: string) => (url === MINT ? reply(500) : reply(200)));
    await init();
    expect(mints()).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(11_999);
    await settle();
    expect(mints()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1); // 12 s: 0.8 of 15 s
    await settle();
    expect(mints()).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(24_000); // 0.8 of 30 s later
    await settle();
    expect(mints()).toHaveLength(3);
  });

  // A floor, not a replacement: the next attempt waits max(backoff × jitter,
  // the server's wait), so jitter never undercuts the server and a shorter
  // server wait never shortens the backoff.
  it("never retries sooner than a rate-limited mint's Retry-After, jitter included", async () => {
    vi.mocked(Math.random).mockReturnValue(0); // jitter 0.8
    fetchWithTimeout.mockResolvedValueOnce(limited(90)).mockResolvedValue(minted('s1', 'u1'));
    await init();
    expect(mints()).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(89_999);
    await settle();
    expect(mints()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await settle();

    expect(mints()).toHaveLength(2);
    expect(pkg.useAppStore.getState().sessionId).toBe('s1');
  });

  it('keeps the backoff when the Retry-After is shorter', async () => {
    fetchWithTimeout.mockResolvedValueOnce(limited(5)).mockResolvedValue(minted('s1', 'u1'));
    await init();

    await vi.advanceTimersByTimeAsync(14_999);
    await settle();
    expect(mints()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await settle();

    expect(mints()).toHaveLength(2);
  });

  /** Refused until one retry waits from 585 s to 645 s; the heartbeat's tick at 600 s is answered `tick`. */
  const aTickWhileARetryWaits = async (tick: () => Response) => {
    fetchWithTimeout.mockResolvedValue(reply(500));
    await init();
    await runFor(HEARTBEAT_MS - 1_000);
    const count = mints().length;
    fetchWithTimeout.mockImplementationOnce(async () => tick()).mockResolvedValue(minted('s1', 'u1'));
    await runFor(1_000);
    expect(mints()).toHaveLength(count + 1);
    expect(vi.getTimerCount()).toBe(2); // The heartbeat's, and still one retry's.
    return async (seconds: number) => {
      await runFor((seconds - 1) * 1_000);
      expect(mints()).toHaveLength(count + 1);
      await runFor(1_000);
      expect(mints()).toHaveLength(count + 2);
      expect(pkg.useAppStore.getState().sessionId).toBe('s1');
    };
  };

  it.each([['puts off a retry that waits already, to the longer wait the server directs', () => limited(100), 100],
    ['leaves it for a shorter one', () => limited(20), 45], ['leaves it for a failure with none', () => reply(500), 45]])(
    '%s', async (_what, tick, seconds) => {
      const mintsAfter = await aTickWhileARetryWaits(tick);
      await mintsAfter(seconds);
    },
  );

  it('caps an enormous Retry-After at the longest wait the client sits through: one retry, not a loop', async () => {
    fetchWithTimeout.mockResolvedValue(limited(3_000_000)); // past what a timer can hold
    await init();

    await vi.advanceTimersByTimeAsync(1_000);
    await settle();
    expect(mints()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(pkg.MAX_AUTO_RETRY_WAIT_MS - 1_001);
    await settle();
    expect(mints()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await settle();

    expect(mints()).toHaveLength(2);
  });

  it('uses a credential back after an 8-minute outage within one capped wait (60 s, +20%)', async () => {
    token = null;
    fetchWithTimeout.mockImplementation(async (url: string) => (url === MINT ? minted('s1', 'u1') : reply(200)));
    await init();
    await runFor(8 * 60_000);
    expect(pkg.useAppStore.getState().sessionId).toBeNull();
    token = 't1';

    await runFor(72_000);

    expect(mints()).toHaveLength(1);
    expect(pkg.useAppStore.getState().sessionId).toBe('s1');
  });
});

describe('a panel that unmounts', () => {
  it('stops its ensure retries and its heartbeat', async () => {
    token = null;
    fetchWithTimeout.mockImplementation(async (url: string) => (url === MINT ? minted('s1', 'u1') : reply(200)));
    const panel = renderHook(() => pkg.useSessionManagement(true, 'u1'));
    await settle();
    panel.unmount();
    token = 't1';

    await runFor(HEARTBEAT_MS + 60_000, 5_000);

    expect(mints()).toHaveLength(0);
    expect(heartbeats()).toHaveLength(0);
  });
});

describe('a panel that moves to another user', () => {
  it("never holds the previous user's session in the new user's store", async () => {
    const forU1 = deferred();
    fetchWithTimeout.mockReturnValueOnce(forU1.promise).mockResolvedValueOnce(minted('s-u2', 'u2'));
    const held: Array<string | null> = [];
    pkg.useAppStore.subscribe((state) => { held.push(state.sessionId); });

    const first = init('u1');
    await settle();
    const second = init('u2'); // a re-init, with no epoch move
    forU1.resolve(minted('s-u1', 'u1'));
    await Promise.all([first, second]);

    expect(held).not.toContain('s-u1');
    expect(pkg.useAppStore.getState().sessionId).toBe('s-u2');
  });
});

// The fenced write drops a session minted while the stored data is another account's, so
// the read back found none and another was minted every 15 to 60 s (faultmaven#3681).
describe("while the stored data is not this page's account's", () => {
  beforeEach(() => {
    fetchWithTimeout.mockImplementation(async (url: string) => (url === MINT ? minted('s1', 'u1') : reply(200)));
  });

  /** Past the longest wait of the scheduler, at a jitter of 1. */
  const BACKOFF_MS = 60_000;
  const isNowTheAccounts = async () => {
    stub.data[pkg.DATA_OWNER_KEY] = 'u1';
    await runFor(BACKOFF_MS);
    expect(stub.data).toMatchObject({ sessionId: 's1', sessionUserId: 'u1' });
    expect(pkg.useAppStore.getState().sessionId).toBe('s1');
    expect(vi.getTimerCount()).toBe(1); // The heartbeat's: no retry waits.
  };

  it.each([["another account's", 'u2'], ["nobody's, under a claim", ''], ["nobody's on record", undefined]])(
    'mints nothing for 30 minutes while it is %s, and one session within the backoff once it is its own',
    async (_whose, owner) => {
      pkg.writeOnlyFor('u1');
      if (owner !== undefined) stub.data[pkg.DATA_OWNER_KEY] = owner;
      await init();
      await runFor(3 * HEARTBEAT_MS, 15_000);

      expect(mints()).toHaveLength(0);
      expect(heartbeats()).toHaveLength(0);
      expect(pkg.useAppStore.getState().sessionError).toBeNull();
      expect(vi.getTimerCount()).toBe(2); // The heartbeat's, and one retry's.

      await isNowTheAccounts();
      expect(mints()).toHaveLength(1);
    },
  );

  it('asks again after 15 s, then 30, and after 15 again once it has had a session', async () => {
    const mintsAfter = async (seconds: number, count: number) => {
      await runFor((seconds - 1) * 1_000);
      expect(mints()).toHaveLength(count - 1);
      await runFor(1_000);
      expect(mints()).toHaveLength(count);
    };
    pkg.writeOnlyFor('u1');
    stub.data[pkg.DATA_OWNER_KEY] = '';
    await init();
    await runFor(15_000);
    stub.data[pkg.DATA_OWNER_KEY] = 'u1';
    await mintsAfter(30, 1);

    Object.assign(stub.data, { [pkg.DATA_OWNER_KEY]: '', sessionId: undefined });
    await runFor(HEARTBEAT_MS - 45_000); // The tick, which finds none.
    stub.data[pkg.DATA_OWNER_KEY] = 'u1';
    await mintsAfter(15, 2);
  });

  it("keeps the session it has, in the store too, while another page claims the account's data", async () => {
    pkg.writeOnlyFor('u1');
    stub.data[pkg.DATA_OWNER_KEY] = 'u1';
    await init();
    stub.data[pkg.DATA_OWNER_KEY] = '';
    delete stub.data.sessionId; // What a claim removes.
    await runFor(1.5 * HEARTBEAT_MS, 15_000);

    expect(mints()).toHaveLength(1);
    expect(pkg.useAppStore.getState()).toMatchObject({ sessionId: 's1', isSessionInitialized: true, sessionError: null });
  });

  /** A claim is under way, and the page's first mint out: what it answers can be stored by nobody here. */
  const mintsUnderAClaim = async () => {
    pkg.writeOnlyFor('u1');
    stub.data[pkg.DATA_OWNER_KEY] = 'u1';
    const mint = deferred();
    fetchWithTimeout.mockImplementationOnce(() => mint.promise);
    const started = init();
    await settle();
    expect(mints()).toHaveLength(1);
    stub.data[pkg.DATA_OWNER_KEY] = '';
    return async () => { mint.resolve(minted('s1', 'u1')); await started; await settle(); };
  };

  it.each([['the session has ended', 1, () => pkg.bumpEpoch()], ['the panel has closed', 0, () => pkg.useAppStore.getState().stopSessionTimers()]])(
    'asks no more once %s', async (_what, timers, ends) => {
      const answers = await mintsUnderAClaim();
      ends();
      await answers();
      expect(vi.getTimerCount()).toBe(timers); // The heartbeat's own ends at its next tick.
      stub.data[pkg.DATA_OWNER_KEY] = 'u1';
      await runFor(3 * HEARTBEAT_MS, 15_000);
      expect(mints()).toHaveLength(1);
    },
  );

  it("asks for the next user's once the panel has moved on, not for the former one's", async () => {
    const answers = await mintsUnderAClaim();
    pkg.writeOnlyFor('u2');
    const next = init('u2');
    await answers();
    await next;
    expect(vi.getTimerCount()).toBe(2); // The next one's heartbeat and retry.
    fetchWithTimeout.mockImplementation(async (url: string) => (url === MINT ? minted('s2', 'u2') : reply(200)));
    stub.data[pkg.DATA_OWNER_KEY] = 'u2';
    await runFor(15_000);
    expect(mints()).toHaveLength(2);
    expect(stub.data).toMatchObject({ sessionId: 's2', sessionUserId: 'u2' });
  });

  it.each([["another account's", 'u2'], ["nobody's, under a claim", '']])(
    'mints no second one while the data is %s since the first was out, and one within the backoff once it is its own', async (_whose, owner) => {
    pkg.writeOnlyFor('u1');
    stub.data[pkg.DATA_OWNER_KEY] = 'u1';
    const mint = deferred();
    fetchWithTimeout.mockImplementation((url: string) => (url === MINT ? mint.promise : reply(200)));
    const started = init();
    await settle();
    stub.data[pkg.DATA_OWNER_KEY] = owner;
    mint.resolve(minted('s1', 'u1'));
    await started;
    await runFor(3 * HEARTBEAT_MS, 15_000);

    expect(mints()).toHaveLength(1);
    expect(stub.data.sessionId).toBeUndefined();

    await isNowTheAccounts();
    expect(mints()).toHaveLength(2);
  });

  it('still mints in a context that never claims, whoever owns the data', async () => {
    stub.data[pkg.DATA_OWNER_KEY] = 'u2';
    await init();

    expect(mints()).toHaveLength(1);
    expect(stub.data.sessionId).toBe('s1');
  });
});

describe('a heartbeat', () => {
  it.each(['accessToken', 'baseUrl'] as const)(
    'is not sent when the session ends while its %s is read, and nothing is minted for it',
    async (read) => {
      Object.assign(stub.data, { sessionId: 's1', sessionUserId: 'u1' });
      fetchWithTimeout.mockResolvedValue(reply(200));
      await init();
      await runFor(HEARTBEAT_MS, 15_000);
      expect(heartbeats()).toHaveLength(1);

      const transport = pkg.getApiTransport();
      pkg.setApiTransport({
        ...transport,
        [read]: async () => {
          const answer = await transport[read]();
          if (pkg.getEpoch() === 0) pkg.bumpEpoch();
          return answer;
        },
      });
      await runFor(2.5 * HEARTBEAT_MS, 15_000);

      expect(pkg.getEpoch()).toBe(1); // It did end under that heartbeat.
      expect(heartbeats()).toHaveLength(1);
      expect(mints()).toHaveLength(0);
      expect(vi.getTimerCount()).toBe(0);
    },
  );
});

describe("a host that answers 'unavailable'", () => {
  beforeEach(() => {
    onUnauthorized.mockReturnValue('unavailable');
  });

  it('fails the request with NetworkError, once, and leaves the session where it was', async () => {
    fetchWithTimeout.mockResolvedValue(reply(401, { detail: 'Could not validate credentials' }));
    const epoch = pkg.getEpoch();

    await expect(pkg.authenticatedFetchWithRetry('/api/v1/cases')).rejects.toBeInstanceOf(pkg.NetworkError);

    expect(fetchWithTimeout.mock.calls.filter(([url]) => url === CASES)).toHaveLength(1);
    expect(onUnauthorized).toHaveBeenCalledWith('t1');
    expect(pkg.getEpoch()).toBe(epoch);
  });

  it('fails the mint with NetworkError, once, and leaves the session where it was', async () => {
    fetchWithTimeout.mockResolvedValue(reply(401));
    const epoch = pkg.getEpoch();

    await expect(pkg.refreshSession('u1')).rejects.toBeInstanceOf(pkg.NetworkError);

    expect(mints()).toHaveLength(1);
    expect(pkg.getEpoch()).toBe(epoch);
  });

  it('has its refused mint retried by the scheduler', async () => {
    fetchWithTimeout.mockResolvedValueOnce(reply(401)).mockResolvedValue(minted('s1', 'u1'));
    const epoch = pkg.getEpoch();
    await init();
    expect(mints()).toHaveLength(1);
    expect(pkg.useAppStore.getState().sessionId).toBeNull();

    await vi.advanceTimersByTimeAsync(15_000);
    await settle();

    expect(mints()).toHaveLength(2);
    expect(pkg.useAppStore.getState().sessionId).toBe('s1');
    expect(pkg.getEpoch()).toBe(epoch);
  });
});

describe('without Web Locks, an ensure for one user never adopts another user\'s session', () => {
  it("mints the second user's own session while the first user's is in flight", async () => {
    const first = deferred();
    fetchWithTimeout.mockReturnValueOnce(first.promise).mockResolvedValueOnce(minted('sB', 'uB'));

    const forA = pkg.refreshSession('uA');
    const forB = pkg.refreshSession('uB');
    first.resolve(minted('sA', 'uA'));
    await Promise.all([forA, forB]);

    expect(mints()).toHaveLength(2);
    expect(stub.data).toMatchObject({ sessionId: 'sB', sessionUserId: 'uB' });
  });

  it("does not set another user's stored session in the panel's store", async () => {
    // Another tab's ensure, for another account, stores its session just after ours.
    stub.set.mockImplementation(async (items: Record<string, unknown>) => {
      Object.assign(stub.data, items);
      if (items.sessionUserId === 'uB') Object.assign(stub.data, { sessionId: 'sA', sessionUserId: 'uA' });
    });
    fetchWithTimeout.mockResolvedValue(minted('sB', 'uB'));

    await init('uB');

    expect(mints()).toHaveLength(1);
    expect(pkg.useAppStore.getState().sessionId).toBeNull();
  });
});
