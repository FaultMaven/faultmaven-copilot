/**
 * A create answered 2xx with a body that cannot be read made a case all the
 * same, so the resend carries its key (faultmaven#3227). Through the real
 * `createCase`: only the wire is stubbed.
 */
import { it, expect, vi, beforeEach } from 'vitest';
import { setApiTransport } from '@faultmaven/copilot-ui/lib/api/transport';
import { setHostStore } from '@faultmaven/copilot-ui/lib/host-store';
import { claimLazyCase, createLazyCase } from '@faultmaven/copilot-ui/lib/state/lazy-case';
import { bumpEpoch } from '@faultmaven/copilot-ui/lib/state/session-epoch';
import { createStubHost } from '../support/host';

vi.mock('@faultmaven/copilot-ui/lib/utils/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
const fetchWithTimeout = vi.fn();
vi.mock('@faultmaven/copilot-ui/lib/utils/fetch-timeout', () => ({
  fetchWithTimeout: (...args: unknown[]) => fetchWithTimeout(...args),
}));

const row = { case_id: 'case-new', title: 'Case-261227-1', state: 'inquiry', enterprise_id: 'e1' };
const made = (body: string) => new Response(body, { status: 201 });

beforeEach(() => {
  fetchWithTimeout.mockReset();
  bumpEpoch();
  setHostStore(createStubHost().store);
  setApiTransport({ baseUrl: async () => 'http://localhost:8090', accessToken: async () => 'test-token', sessionId: async () => null,
    clearSession: async () => undefined, onUnauthorized: async () => 'ended' as const });
});

it.each([
  { what: 'truncated JSON', body: JSON.stringify(row).slice(0, 30) },
  { what: 'nothing', body: '' },
  { what: 'no case_id', body: JSON.stringify({ ...row, case_id: undefined }) },
  { what: 'a row that fails validation', body: JSON.stringify({ ...row, enterprise_id: undefined }) },
  { what: 'no title', body: JSON.stringify({ ...row, title: undefined }) },
].flatMap((answer) => [{ ...answer, path: 'message' as const }, { ...answer, path: 'upload' as const }]))(
  'a create on the $path path answered with $what keeps its key', async ({ body, path }) => {
    fetchWithTimeout.mockResolvedValueOnce(made(body)).mockResolvedValueOnce(made(JSON.stringify(row)));
    const create = () => createLazyCase(path, claimLazyCase(), { title: null });
    await expect(create()).rejects.toThrow();
    await expect(create()).resolves.toMatchObject({ case_id: 'case-new' });
    const keys = fetchWithTimeout.mock.calls.map(([, init]) => new Headers(init.headers).get('Idempotency-Key'));
    expect(keys[0]).toMatch(/^opt_case_/);
    expect(keys[1]).toBe(keys[0]);
  });
