/**
 * One shape for a refusal (faultmaven#3227). A request answered non-OK on the
 * retry after the host renewed the credential throws what the same answer
 * throws without a refresh. It used to come back as a raw `Response`, so each
 * caller built its own error (losing the code) or read the refusal as data.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { authenticatedFetch } from '@faultmaven/copilot-ui/lib/api/client';
import { createCase, generateCaseTitle, submitTurn } from '@faultmaven/copilot-ui/lib/api/services/case-service';
import { filesApi } from '@faultmaven/copilot-ui/lib/api/files-service';
import { setApiTransport } from '@faultmaven/copilot-ui/lib/api/transport';
import { ErrorClassifier } from '@faultmaven/copilot-ui/lib/errors/classifier';
import { CaseDeleteInProgressError, RequestInProgressError } from '@faultmaven/copilot-ui/lib/errors/types';

vi.mock('@faultmaven/copilot-ui/lib/utils/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
const fetchWithTimeout = vi.fn();
vi.mock('@faultmaven/copilot-ui/lib/utils/fetch-timeout', () => ({
  fetchWithTimeout: (...args: unknown[]) => fetchWithTimeout(...args),
}));

const wire = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  ({ ok: status < 300, status, statusText: '', headers: new Headers(headers), json: async () => body });
const expired = () => wire(401, { detail: 'token expired' });
const refused = (code: string) => wire(409, { detail: 'refused' }, { 'x-error-code': code, 'Retry-After': '5' });
const answers = (...responses: unknown[]) => responses.forEach((r) => fetchWithTimeout.mockResolvedValueOnce(r));
const failureOf = (p: Promise<unknown>) => p.then(() => { throw new Error('resolved'); }, (e: unknown) => e);

beforeEach(() => {
  fetchWithTimeout.mockReset();
  setApiTransport({ baseUrl: async () => 'http://localhost:8090', accessToken: async () => 'test-token', sessionId: async () => null,
    clearSession: async () => undefined, onUnauthorized: async () => 'refreshed' as const });
});
afterEach(() => vi.useRealTimers());

describe('a refusal on the retry after a credential refresh', () => {
  it.each([
    { name: 'a coded 409', make: () => refused('CASE_TERMINAL'),
      carries: { status: 409, message: 'refused', retryAfter: 5, headers: { 'x-error-code': 'CASE_TERMINAL' } } },
    { name: 'a 422 with field errors', make: () => wire(422, { detail: [{ loc: ['body', 'title'], msg: 'too long' }] }),
      carries: { status: 422, response: { data: { detail: [{ loc: ['body', 'title'], msg: 'too long' }] } } } },
    { name: 'a 429', make: () => wire(429, { message: 'Hourly limit' }, { 'Retry-After': '90' }),
      carries: { name: 'RateLimitError', status: 429, message: 'Hourly limit', retryAfter: 90 } },
  ])('$name throws the error it throws without a refresh', async ({ make, carries }) => {
    answers(make());
    const direct = await failureOf(authenticatedFetch('http://localhost:8090/x'));
    answers(expired(), make());
    const refreshed = await failureOf(authenticatedFetch('http://localhost:8090/x'));

    expect(refreshed).toMatchObject(carries);
    expect({ ...(refreshed as object) }).toEqual({ ...(direct as object) });
    expect((refreshed as Error).message).toBe((direct as Error).message);
  });

  it('a create and a title generation keep their code', async () => {
    answers(expired(), refused('IDEMPOTENCY_REQUEST_IN_PROGRESS'));
    expect(ErrorClassifier.classify(await failureOf(createCase({ title: null }, { idempotencyKey: 'opt_case_1' }))))
      .toBeInstanceOf(RequestInProgressError);
    answers(expired(), refused('CASE_DELETE_IN_PROGRESS'));
    expect(ErrorClassifier.classify(await failureOf(generateCaseTitle('c1')))).toBeInstanceOf(CaseDeleteInProgressError);
  });

  it('a file list refused is an error, not an empty list', async () => {
    answers(expired(), wire(500, { detail: 'boom' }));
    expect(await failureOf(filesApi.getUploadedFiles('c1'))).toMatchObject({ status: 500, message: 'boom' });
  });

  it('a turn’s poll asks again after a 5xx and ends on a 404', async () => {
    vi.useFakeTimers();
    const poll = [expired(), wire(503, { detail: 'rolling out' }), expired(), wire(404, { detail: 'job gone' })];
    fetchWithTimeout.mockImplementation(async (url: string) =>
      url.endsWith('/turns') ? wire(202, {}, { Location: '/api/v1/jobs/j1' }) : url.endsWith('/jobs/j1') ? poll.shift() : wire(503, {}));
    const failure = failureOf(submitTurn('c1', { query: 'why?' }));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await failure).toMatchObject({ status: 404, message: 'job gone' });
    expect(poll).toHaveLength(0);
  });
});

describe('the request on the retry after a credential refresh', () => {
  const sent = () => fetchWithTimeout.mock.calls.map(([, init]) => init as RequestInit & { headers: Record<string, string> });

  it.each([
    ['a form', () => { const form = new FormData(); form.append('query', 'why?'); return form; }],
    ['a blob', () => new Blob(['x'])],
    ['bytes', () => new Uint8Array([1])],
  ])('sends %s with no Content-Type of its own, as the first request does', async (_name, make) => {
    const body = make();
    answers(expired(), wire(200, {}));
    await authenticatedFetch('http://localhost:8090/x', { method: 'POST', body, headers: { 'Idempotency-Key': 'k1' } });

    expect(sent()).toHaveLength(2);
    for (const { headers, body: sentBody } of sent()) {
      expect(Object.keys(headers).map((k) => k.toLowerCase())).not.toContain('content-type');
      expect(headers['Idempotency-Key']).toBe('k1');
      expect(sentBody).toBe(body);
    }
  });

  it('still says a JSON body is JSON, and carries the renewed credential', async () => {
    const tokens = ['old', 'new'];
    setApiTransport({ baseUrl: async () => 'http://localhost:8090', accessToken: async () => tokens.shift() ?? 'new', sessionId: async () => null,
      clearSession: async () => undefined, onUnauthorized: async () => 'refreshed' as const });
    answers(expired(), wire(200, {}));
    await authenticatedFetch('http://localhost:8090/x', { method: 'POST', body: '{}' });

    expect(sent().map(({ headers }) => headers['Content-Type'])).toEqual(['application/json', 'application/json']);
    expect(sent().map(({ headers }) => headers['Authorization'])).toEqual(['Bearer old', 'Bearer new']);
  });
});
