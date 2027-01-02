import { AuthenticationError, CredentialUnavailableError, SessionExpiredError, SessionSwitchedError, UserFacingError } from '../errors/types';
import { getAuthHeaders } from './fetch-utils';
import { getApiTransport } from './transport';
import { clearPersistedSessionIf, refreshSession } from './session-core';
import { handleAuthError } from './auth-verdict';
import { getEpoch } from '../state/session-epoch';
import { createLogger } from '../utils/logger';
import { fetchWithTimeout } from '../utils/fetch-timeout';
import { errorBodyText } from '../errors/error-body';

const log = createLogger('APIClient');

// Default request timeout. Bounds hung connections (network stalls with no RST)
// that would otherwise leave a promise pending forever — which is especially
// damaging on the credential-renewal / poll paths. Generous enough for the 10 MB
// max file upload on a slow link; callers may override per request.
//
// Every request but a turn. `POST /cases/{id}/turns` does not use this: its
// timeout is derived from the response bound the API publishes on
// `/meta/capabilities` (`lib/utils/turn-timing.ts`), so a client timeout is
// never shorter than a turn the server is still allowed to finish.
const DEFAULT_REQUEST_TIMEOUT_MS = 300_000;

/**
 * Prepares a request body for JSON serialization.
 *
 * Converts undefined values to null to ensure consistent backend behavior.
 * This addresses the TypeScript-to-REST semantic mismatch where JSON.stringify
 * silently strips undefined values, which can cause unexpected backend defaults.
 *
 * Design rationale:
 * - undefined → null: Explicitly tells backend "this field is empty"
 * - Missing field: Use optional types (field?: T) and don't include in object
 * - null: Preserved as-is
 * - Other values: Preserved as-is
 *
 * @param body - The request body object to serialize
 * @returns JSON string with undefined values converted to null
 */
export function prepareBody(body: unknown): string | undefined {
  if (body === undefined || body === null) return undefined;

  return JSON.stringify(body, (_key, value) => {
    // Convert undefined to null for explicit backend signaling
    return value === undefined ? null : value;
  });
}

/**
 * Handle session expiration by clearing the stale session.
 *
 * `sentSessionId` is the session id the failing request actually carried (its
 * `X-Session-Id`), and only that id is cleared (`clearPersistedSessionIf`,
 * under the session lock). A late 401 from a request carrying an OLD session
 * id must not wipe a sessionId that a concurrent refresh already rotated to a
 * fresh one (#104) — clearing the fresh id would send subsequent requests out
 * session-less.
 */
async function handleSessionExpired(sentSessionId?: string): Promise<void> {
  // This is the FaultMaven session, not the credential: clearing it is a thing
  // the shared UI legitimately does.
  if (sentSessionId) await clearPersistedSessionIf(sentSessionId);

  log.warn('Session expired - cleared');
  throw new SessionExpiredError('Session expired - please refresh');
}

/** A path under the host's API address, which the client reads itself, once it has the request's session. */
type ApiPath = `/api/v1/${string}`;
/** A path, or an absolute address with the epoch it was read under. */
type RequestArgs =
  | [path: ApiPath, options?: RequestInit, timeoutMs?: number, epoch?: number]
  | [url: string, options: RequestInit | undefined, timeoutMs: number | undefined, epoch: number];

async function addressOf(target: string): Promise<string> {
  return target.startsWith('/') ? `${await getApiTransport().baseUrl()}${target}` : target;
}

/**
 * Wrapper for authenticated fetch with automatic session refresh on expiration
 *
 * Session Expiration Handling (Option C):
 * 1. If backend returns 401 with SESSION_EXPIRED error code
 * 2. Clear the stale session_id from storage
 * 3. refreshSession() with no owner waits for any session ensure in flight and
 *    mints nothing: minting is the session slice's, for the panel's user
 *    (faultmaven#1460)
 * 4. Retry the request once — getAuthHeaders reads whatever session_id is
 *    persisted now and attaches X-Session-Id
 *
 * `epoch` is the session the request belongs to: as it stands when this is called,
 * or as the caller took it on its first line, where it awaits anything before. The
 * request is never sent under another. An absolute address was read by the caller,
 * which is such an await, so it always comes with one.
 */
export async function authenticatedFetchWithRetry(
  ...[target, options = {}, timeoutMs, epoch = getEpoch()]: RequestArgs
): Promise<Response> {
  try {
    return await authenticatedFetch(target, options, timeoutMs, epoch);
  } catch (error) {
    // If session expired, refresh and retry once
    if (error instanceof SessionExpiredError ||
        (error instanceof Error && error.name === 'SessionExpiredError')) {
      log.info('Session expired, attempting refresh and retry...');

      try {
        // No owner: waits for an ensure in flight, so the retry carries its
        // X-Session-Id, and never mints itself.
        await refreshSession();

        // Retry the request with the same options
        return await authenticatedFetch(target, options, timeoutMs, epoch);
      } catch (refreshError) {
        // Covers both a failed refresh and a retry that 401s again (no second
        // retry — the error propagates rather than looping).
        log.error('Session refresh/retry failed:', refreshError);
        throw refreshError;
      }
    }

    // Re-throw other errors
    throw error;
  }
}

/**
 * The one error a non-OK answer becomes (a 401 aside), on the first request and
 * on the retry after a credential refresh alike (faultmaven#3227): its status,
 * the server's text and body, `x-error-code` and `Retry-After`.
 */
async function refusalError(response: Response): Promise<Error> {
  // Handle 429 Rate Limit - extract retry-after and throw special error
  if (response.status === 429) {
    const retryAfter = response.headers.get('Retry-After') || response.headers.get('retry-after');
    const retryAfterSeconds = retryAfter ? parseInt(retryAfter, 10) : 60;

    const errorData = await response.json().catch(() => ({ detail: 'Rate limit exceeded' }));
    const error: any = new Error(errorBodyText(errorData) || `Rate limit exceeded. Please try again in ${retryAfterSeconds} seconds.`);
    error.name = 'RateLimitError';
    error.status = 429;
    error.retryAfter = retryAfterSeconds;
    error.response = { data: errorData };

    log.warn(`Rate limit exceeded, retry after ${retryAfterSeconds}s`);
    return error;
  }

  // The HTTP status is what the classifier reads first.
  // `serverText` is the server's own words or nothing; `message` always says something.
  const errorData = await response.json().catch(() => undefined);
  const serverText = errorBodyText(errorData);
  const error: any = new Error(serverText || (errorData === undefined ? 'Unknown error' : `HTTP ${response.status}`));
  error.serverText = serverText;
  error.name = 'HTTPError';
  error.status = response.status;
  error.response = { data: errorData };
  // Preserve the backend's typed error code so the classifier can map it
  // independently of status (e.g. x-error-code: QUOTA_EXHAUSTED → billing),
  // and the version pair a CASE_VERSION_CONFLICT carries.
  // Guard against responses/mocks that omit a real Headers object.
  if (response.headers && typeof response.headers.get === 'function') {
    const signals: Record<string, string> = {};
    for (const name of ['x-error-code', 'x-expected-version', 'x-actual-version']) {
      const value = response.headers.get(name);
      if (value) signals[name] = value;
    }
    if (Object.keys(signals).length > 0) error.headers = signals;
    // Retry-After in seconds, on every non-OK as on the 429 above: a 409
    // TURN_IN_PROGRESS names the seconds left on the running turn, and a
    // coded 504 (REQUEST_TIMEOUT, LLM_TIMEOUT) carries one too.
    const retryAfter = response.headers.get('Retry-After');
    const retryAfterSeconds = retryAfter ? parseInt(retryAfter, 10) : NaN;
    if (Number.isFinite(retryAfterSeconds)) error.retryAfter = retryAfterSeconds;
  }
  return error;
}

/**
 * The headers a request goes out with, on the first request and on the retry
 * after a credential refresh alike (faultmaven#3565): the host's, then the
 * caller's.
 */
async function requestHeaders(options: RequestInit): Promise<Record<string, string>> {
  const headers = (await getAuthHeaders()) as Record<string, string>;

  // IMPORTANT: For binary data (FormData, Blob, File, ArrayBuffer), we must NOT set Content-Type
  const { body } = options;
  const isBinaryData = body instanceof FormData ||
                      body instanceof Blob ||
                      body instanceof ArrayBuffer ||
                      body instanceof Uint8Array;
  if (isBinaryData) delete headers['Content-Type'];

  return { ...headers, ...((options.headers || {}) as Record<string, string>) };
}

/**
 * The one retry after a host said it refreshed the credential.
 *
 * A separate entry point rather than a flag, because what must NOT happen is a
 * second trip through the 401 branch: asking the host again for a request
 * still rejected with a freshly minted bearer would hammer its refresh path.
 */
async function authenticatedFetchAfterRefresh(
  url: string,
  options: RequestInit,
  timeoutMs: number, epoch: number,
): Promise<Response> {
  const headers = await requestHeaders(options);
  if (epoch !== getEpoch()) throw new SessionSwitchedError();
  const response = await fetchWithTimeout(url, { ...options, headers }, timeoutMs);

  // Still rejected, with a credential the host renewed moments ago. It
  // surfaces rather than going back round to the host. Not as a sign-out: the
  // host kept the session, and only it may end one (faultmaven#1460).
  if (response.status === 401) {
    throw new CredentialUnavailableError('The renewed credential was refused');
  }
  if (!response.ok) throw await refusalError(response);
  return response;
}

/** One request, without the retry; its arguments are `authenticatedFetchWithRetry`'s. */
export async function authenticatedFetch(
  ...[target, options = {}, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS, epoch = getEpoch()]: RequestArgs
): Promise<Response> {
  const url = await addressOf(target); // Not in the `try`: a host's bad address is no network failure.
  try {
    const mergedHeaders = await requestHeaders(options);
    if (epoch !== getEpoch()) throw new SessionSwitchedError();

    // Did we actually attach a credential? getAuthHeaders returns no
    // Authorization header when the host could not produce a token and could
    // not say why, which the transport contract reads as signed out
    // (`ApiTransport.accessToken`). A host that KEPT the session through a
    // renewal outage says so with `CredentialUnavailableError`, and that
    // request is never sent (faultmaven#1460).
    const sentAuthKey = Object.keys(mergedHeaders).find(
      (k) => k.toLowerCase() === 'authorization' && !!(mergedHeaders as any)[k]
    );
    const sentAuthHeader = sentAuthKey !== undefined;
    // The bearer itself, for the host: a 401 is a verdict on THIS token, and
    // the host may hold a newer one by the time it lands (copilot#346).
    const sentBearer = sentAuthKey
      ? String((mergedHeaders as any)[sentAuthKey]).replace(/^Bearer\s+/i, '')
      : '';

    // The session id this request actually carried — used for the compare-and-
    // remove in handleSessionExpired so a late 401 can't wipe a fresher session (#104).
    const sentSessionKey = Object.keys(mergedHeaders).find(
      (k) => k.toLowerCase() === 'x-session-id'
    );
    const sentSessionId = sentSessionKey ? (mergedHeaders as any)[sentSessionKey] : undefined;

    const response = await fetchWithTimeout(url, {
      ...options,
      headers: mergedHeaders
    }, timeoutMs);

    // Handle 401 errors - distinguish between auth failure and session expiration
    if (response.status === 401) {
      const errorData = await response.json().catch(() => ({ detail: 'Unauthorized' }));

      // The backend flags session expiry: clear the session and re-mint.
      if (errorData.code === 'SESSION_EXPIRED' ||
          errorData.detail?.toLowerCase().includes('session expired') ||
          errorData.detail?.toLowerCase().includes('session not found')) {
        await handleSessionExpired(sentSessionId);
        throw new SessionExpiredError('Session expired'); // Fallback in case handleSessionExpired doesn't throw
      }

      // We sent no credential: the host had none to give and no transient
      // reason, and the transport contract makes that signed out, the
      // not-signed-in path (`ApiTransport.accessToken`). So the sign-in
      // prompt, not a refresh: the retry wrapper does not retry it, since no
      // refresh can recover it (faultmaven#2167). It clears and mints
      // nothing, and moves no epoch: the host, not this request, ends a
      // session, and the stored session is not what was refused.
      if (!sentAuthHeader) {
        log.warn('401 on a request with no Authorization header — signed out (token and session preserved)');
        throw new AuthenticationError('No credential is stored: signed out');
      }

      // A 401 on a request that DID carry a credential. Whether that ends the
      // session is the HOST's call, not ours — it owns the token chain and may
      // have renewed it already. 'ended' and 'unavailable' throw inside, so
      // this is 'refreshed': retry once. `getAuthHeaders` now reads the
      // renewed bearer, and a second 401 surfaces without asking the host
      // again, and without a sign-out the host never declared.
      await handleAuthError(sentBearer, epoch);
      return await authenticatedFetchAfterRefresh(url, options, timeoutMs, epoch);
    }

    if (!response.ok) throw await refusalError(response);

    return response;
  } catch (error) {
    // Timeout (from fetchWithTimeout) or caller-initiated cancellation →
    // propagate as-is rather than masking it as a generic network failure.
    if (error instanceof Error && error.name === 'TimeoutError') {
      throw error;
    }
    if (options.signal?.aborted) {
      throw error;
    }

    // Already-classified errors (AuthenticationError, SessionExpiredError, …
    // thrown from the auth/session branches above) must propagate with their
    // real class and category intact. Rebranding them as 'NetworkError' below
    // would make a hard 401 look retryable — the async-turn poll loop decides
    // its terminal check by class (`instanceof AuthenticationError` and its
    // siblings), so a rewrapped auth failure would be retried instead of aborted.
    if (error instanceof UserFacingError) {
      throw error;
    }

    // If already thrown from above (HTTP error), re-throw as-is
    if (error instanceof Error && 'status' in error) {
      throw error;
    }

    // Network errors (ECONNREFUSED, etc.) - wrap with context
    const networkError = error instanceof Error ? error : new Error(String(error));
    networkError.name = 'NetworkError';

    // Add HTTP status if available for better classification
    if ('status' in (error as any)) {
      (networkError as any).status = (error as any).status;
    }

    throw networkError;
  }
}
