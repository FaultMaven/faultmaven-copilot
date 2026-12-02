/**
 * A rename's `PUT /cases/{case_id}` body is the title alone.
 *
 * Contract 16.0.0 (fm#2823): the route changes the title or description only,
 * and a body carrying any field it does not declare answers 422 and changes
 * nothing. Driven down to `fetchWithTimeout`, so the body asserted is the one
 * `prepareBody` serialized.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { setApiTransport } from '@faultmaven/copilot-ui/lib/api/transport';
import { setHostStore } from '@faultmaven/copilot-ui/lib/host-store';
import { updateCaseTitle } from '@faultmaven/copilot-ui/lib/api';
import { createStubHost } from '../../support/host';

vi.mock('@faultmaven/copilot-ui/lib/utils/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
const fetchWithTimeout = vi.fn();
vi.mock('@faultmaven/copilot-ui/lib/utils/fetch-timeout', () => ({
  fetchWithTimeout: (...args: unknown[]) => fetchWithTimeout(...args),
}));

beforeEach(() => {
  vi.clearAllMocks();
  setHostStore(createStubHost().store);
  setApiTransport({
    baseUrl: async () => 'http://localhost:8090',
    accessToken: async () => 'test-token',
    sessionId: async () => null,
    clearSession: async () => undefined,
    onUnauthorized: async () => 'ended' as const,
  });
  fetchWithTimeout.mockResolvedValue({ ok: true, status: 200, statusText: '', headers: new Headers(), json: async () => ({}) });
});

describe('updateCaseTitle sends the title alone (contract 16.0.0)', () => {
  it('PUTs exactly {"title": …} to the case', async () => {
    await updateCaseTitle('case-A', 'Renamed');

    const puts = (fetchWithTimeout.mock.calls as [string, RequestInit?][]).filter(([, init]) => init?.method === 'PUT');
    expect(puts).toHaveLength(1);
    const [url, init] = puts[0];
    expect(new URL(url).pathname).toBe('/api/v1/cases/case-A');
    expect(init?.body).toBe(JSON.stringify({ title: 'Renamed' }));
  });
});
