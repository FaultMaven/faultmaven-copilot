/**
 * One browser's storage, in the two shapes the hosts have, and the Web Locks its
 * tabs share. `at` is called before each operation lands, so a test can act
 * between any two of them; a throw or a rejection from it is that operation failing.
 */
import type { HostStore, StoredValue } from '@faultmaven/copilot-ui/shared/host';

export type Op = { kind: 'get' | 'set' | 'remove'; keys: string[]; items?: Record<string, StoredValue> };

export function sharedStore(shape: 'chrome.storage' | 'localStorage', seed: Record<string, StoredValue> = {}) {
  const raw = new Map<string, string>(Object.entries(seed).map(([k, v]) => [k, JSON.stringify(v)]));
  const browser = { at: (_op: Op): void | Promise<void> => {}, ops: [] as Op[] };
  const before = async (op: Op) => { browser.ops.push(op); await browser.at(op); };
  const store: HostStore = {
    get: async (keys) => {
      await before({ kind: 'get', keys });
      return Object.fromEntries(keys.filter((k) => raw.has(k)).map((k) => [k, JSON.parse(raw.get(k)!)]));
    },
    set: async (items) => {
      // `chrome.storage` lands one call whole; a web page writes key by key.
      const parts = shape === 'chrome.storage' ? [items] : Object.entries(items).map(([k, v]) => ({ [k]: v }));
      for (const part of parts) {
        await before({ kind: 'set', keys: Object.keys(part), items: part });
        for (const [k, v] of Object.entries(part)) if (v !== undefined) raw.set(k, JSON.stringify(v));
      }
    },
    remove: async (keys) => {
      await before({ kind: 'remove', keys });
      for (const key of keys) raw.delete(key);
    },
    subscribe: () => () => {},
  };
  return {
    store,
    browser,
    /** What is stored now. */
    data: () => Object.fromEntries([...raw].map(([k, v]) => [k, JSON.parse(v)])) as Record<string, any>,
    put: (items: Record<string, StoredValue>) => { for (const [k, v] of Object.entries(items)) raw.set(k, JSON.stringify(v)); },
  };
}

/** Web Locks, exclusive by name and in the order asked, for every module copy of the test. */
export function installWebLocks(): () => void {
  const tails = new Map<string, Promise<unknown>>();
  const request = (name: string, _options: unknown, work: () => Promise<unknown>) => {
    const run = (tails.get(name) ?? Promise.resolve()).then(work);
    tails.set(name, run.catch(() => undefined));
    return run;
  };
  Object.defineProperty(globalThis.navigator, 'locks', { value: { request }, configurable: true });
  return () => { Object.defineProperty(globalThis.navigator, 'locks', { value: undefined, configurable: true }); };
}
