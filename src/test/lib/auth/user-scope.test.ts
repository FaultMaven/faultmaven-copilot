/**
 * A sign-in claims the stored data for its user (#144). What a claim removes and
 * how it fails is the package's (`stored-data-owner.test.tsx`); here: what the
 * extension asks of it, and what survives it.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { enforceUserDataScope } from '../../../extension/auth/user-scope';
import { LocalAuthClient } from '../../../extension/auth/local-auth-client';
import { resetOwnedStorageIndex } from '@faultmaven/copilot-ui/lib/owned-storage';
import { setHostStore } from '@faultmaven/copilot-ui/lib/host-store';
import { sharedStore } from '../../support/shared-store';

const { mockStorage } = vi.hoisted(() => ({ mockStorage: { local: { get: vi.fn(), set: vi.fn(), remove: vi.fn() } } }));
vi.mock('wxt/browser', () => ({ browser: { storage: mockStorage, runtime: {} } }));
vi.mock('@faultmaven/copilot-ui/lib/utils/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() })
}));

const OWNER = 'faultmaven_data_owner_id';
const KEPT = { access_token: 't', authState: { user: { user_id: 'userA' } }, apiBaseUrl: 'https://fm.internal.example', hasCompletedFirstRun: true };
const DATA = {
  conversations: { caseA: [{ id: '1' }] }, conversationTitles: { caseA: 'Renamed' }, faultmaven_current_case: 'caseA',
  pinnedCases: ['caseA'], sessionId: 's', clientId: 'c', faultmaven_client_id: 'f',
};
let profile: ReturnType<typeof sharedStore>;
const stage = (seed: Record<string, unknown>) => {
  profile = sharedStore('chrome.storage', { ...KEPT, ...seed });
  setHostStore(profile.store);
  for (const op of ['get', 'set', 'remove'] as const) mockStorage.local[op].mockImplementation(profile.store[op] as never);
};
const left = () => { const { faultmaven_owned_keys: _index, ...rest } = profile.data(); return rest; };

beforeEach(() => resetOwnedStorageIndex());

describe('enforceUserDataScope (#144 user-isolation)', () => {
  it.each([
    ['another account\'s', { ...DATA, [OWNER]: 'userB' }],
    ['nobody\'s, as far as recorded', DATA],
    ['titles alone, of nobody recorded', { conversationTitles: DATA.conversationTitles }],
  ])('removes what is %s, pins too, and keeps the credentials, endpoints and first-run flag', async (_whose, seed) => {
    stage(seed);
    expect(await enforceUserDataScope('userA')).toBe(true);
    expect(left()).toEqual({ ...KEPT, [OWNER]: 'userA' });
  });

  it('removes nothing when the same user signs in again', async () => {
    stage({ ...DATA, [OWNER]: 'userA' });
    expect(await enforceUserDataScope('userA')).toBe(false);
    expect(left()).toEqual({ ...KEPT, ...DATA, [OWNER]: 'userA' });
  });

  it.each([undefined, ''])('does nothing without a user id (%s)', async (userId) => {
    stage({ ...DATA, [OWNER]: 'userB' });
    expect(await enforceUserDataScope(userId)).toBe(false);
    expect(profile.browser.ops).toEqual([]);
  });

  it('never throws, and records no owner over data it could not remove', async () => {
    stage({ ...DATA, [OWNER]: 'userB' });
    profile.browser.at = (op) => { if (op.kind === 'remove') throw new Error('storage is broken'); };
    expect(await enforceUserDataScope('userA')).toBe(false);
    expect(profile.data()[OWNER]).toBe('');
  });

  it('a local sign-in runs it after its credential is stored, and that stays', async () => {
    stage({ ...DATA, [OWNER]: 'userB' });
    global.fetch = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({
      access_token: 'fresh', token_type: 'bearer', expires_in: 3600, user: { user_id: 'userA', username: 'a', roles: [] } }) });
    expect(await new LocalAuthClient().signIn({ username: 'a', password: 'p' } as never)).toMatchObject({ success: true });
    expect(left()).toMatchObject({ access_token: 'fresh', hasCompletedFirstRun: true, [OWNER]: 'userA' });
    for (const key of Object.keys(DATA)) expect(left()).not.toHaveProperty(key);
  });
});
