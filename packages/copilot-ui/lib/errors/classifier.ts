// src/lib/errors/classifier.ts

import {
  UserFacingError,
  AuthenticationError,
  PermissionError,
  NetworkError,
  TimeoutError,
  TurnTimedOutError,
  ProviderTimedOutError,
  ServerError,
  ValidationError,
  RateLimitError,
  CaseVersionConflictError,
  TurnInProgressError,
  RequestInProgressError,
  IdempotencyKeyReuseError,
  TurnReplayUnavailableError,
  CaseTerminalError,
  CaseWorkInProgressError,
  CaseDeleteUnavailableError,
  CaseDeleteInProgressError,
  CaseArchivedError,
  CaseArchiveInProgressError,
  CaseNotFoundError,
  QuotaExhaustedError,
  OptimisticUpdateError,
  UnknownError,
  ErrorContext
} from './types';
import { HttpError } from './http-error';
// import { AuthenticationError as ApiAuthError } from '../api';

/** `x-error-code` of a 404 whose case lookup came back empty (faultmaven#2806). */
export const CASE_NOT_FOUND = 'CASE_NOT_FOUND';

/**
 * Classifies technical errors into user-facing errors with friendly messages
 */
export class ErrorClassifier {
  /**
   * Type guard for HTTP errors
   */
  private static isHttpError(error: unknown): error is Error & { status: number; response?: any } {
    return (
      error instanceof Error &&
      'status' in error &&
      typeof (error as any).status === 'number'
    );
  }

  /**
   * Converts any error into a UserFacingError with appropriate messaging
   */
  static classify(error: unknown, context?: ErrorContext): UserFacingError {
    // Already a user-facing error
    if (error instanceof UserFacingError) {
      return error;
    }

    // Convert to Error object if it's not
    const err = error instanceof Error ? error : new Error(String(error));

    // HTTP Status-based classification takes precedence: a numeric status is
    // the authoritative signal. This must run before the name/message heuristic
    // below, otherwise a 403 whose body message happens to contain
    // "Authentication required" would be mis-classified as AuthenticationError
    // (blocking sign-in modal + forced logout) instead of PermissionError.
    if (this.isHttpError(err)) {
      return this.classifyHttpError(err.status, err, context);
    }

    // API Authentication Error (non-HTTP errors only, e.g. an AuthenticationError
    // whose class identity was lost crossing an extension context boundary).
    if (err.name === 'AuthenticationError' || err.message.includes('Authentication required')) {
      return new AuthenticationError(err.message, err, context);
    }

    // Network errors (fetch failures)
    if (this.isNetworkError(err)) {
      return new NetworkError(err.message, err, context);
    }

    // Timeout errors
    if (this.isTimeoutError(err)) {
      return new TimeoutError(err.message, 30000, err, context);
    }

    // Validation errors
    if (this.isValidationError(err)) {
      return new ValidationError(err.message, {}, err, context);
    }

    // Optimistic update failures
    if (context?.operation && err.message.includes('failed')) {
      const actionType = this.getActionTypeFromOperation(context.operation);
      return new OptimisticUpdateError(actionType, err.message, err, context);
    }

    // Unknown error
    return new UnknownError(err.message, err, context);
  }

  /**
   * Classifies errors based on HTTP status code
   */
  private static classifyHttpError(status: number, error: Error, context?: ErrorContext): UserFacingError {
    // Billing / quota exhaustion. Backend signals it with 402 Payment Required
    // and an x-error-code: QUOTA_EXHAUSTED header. Check both: the code is the
    // authoritative signal, and 402 still classifies a response without it.
    // Both error shapes carry the code: `createHttpErrorFromResponse` snapshots
    // the signal headers onto an HttpError, and `authenticatedFetch` copies
    // x-error-code and the version headers onto its enriched Error's `headers`
    // (and Retry-After onto `retryAfter`).
    const errorCode = (error as HttpError).headers?.['x-error-code'];
    if (status === 402 || errorCode === 'QUOTA_EXHAUSTED') {
      return new QuotaExhaustedError(error.message, error, context);
    }

    switch (status) {
      case 401:
        return new AuthenticationError(error.message, error, context);

      // 403 is authorization, not authentication — the user is signed in but
      // lacks permission. Must NOT force a logout / sign-in modal (see
      // PermissionError). 401 alone drives re-authentication. A driver-only
      // case write by a reader who does not drive the case is labelled
      // `CASE_NOT_DRIVER` (faultmaven#2806); its callers read the case back to
      // say so, which also covers a core that does not label it.
      case 403:
        return new PermissionError(error.message, error, context);

      case 400:
      case 422:
        return new ValidationError(error.message, this.extractFieldErrors(error), error, context);

      case 409: {
        // The turn route's idempotency step (contract 12.2.0) answers three
        // 409s of its own, told apart by `x-error-code`. Each means something
        // different from a version conflict, and only one of them is retried.
        if (errorCode === 'TURN_IN_PROGRESS') {
          const seconds = this.retryAfterSeconds(error);
          return new TurnInProgressError(
            error.message,
            seconds === undefined ? undefined : seconds * 1000,
            error,
            context
          );
        }
        // Contract 15.14.0: the same answer for any other keyed POST (here, the create).
        if (errorCode === 'IDEMPOTENCY_REQUEST_IN_PROGRESS') {
          return new RequestInProgressError(error.message, error, context);
        }
        if (errorCode === 'IDEMPOTENCY_KEY_REUSE') {
          return new IdempotencyKeyReuseError(error.message, error, context);
        }
        if (errorCode === 'IDEMPOTENCY_REPLAY_UNAVAILABLE') {
          return new TurnReplayUnavailableError(error.message, error, context);
        }
        // Any route (contract 12.3.0): the case is resolved or closed. Not a
        // conflict a retry or a reload can clear.
        if (errorCode === 'CASE_TERMINAL') {
          return new CaseTerminalError(error.message, error, context);
        }
        // Contract 14.14.0: a case delete refused while work on the case runs,
        // and a turn refused while a delete of its case runs. Neither ran.
        if (errorCode === 'CASE_WORK_IN_PROGRESS') {
          const seconds = this.retryAfterSeconds(error);
          return new CaseWorkInProgressError(
            error.message,
            seconds === undefined ? undefined : seconds * 1000,
            error,
            context
          );
        }
        if (errorCode === 'CASE_DELETE_IN_PROGRESS') {
          return new CaseDeleteInProgressError(error.message, error, context);
        }
        if (errorCode === 'CASE_ARCHIVED') {
          return new CaseArchivedError(error.message, error, context);
        }

        // Case version conflict (`CASE_VERSION_CONFLICT`, and an unlabelled
        // 409 such as the close route's `concurrent_update`) — backend OCC
        // rejected the save because another writer updated the case while
        // this request was in flight.
        // The response carries x-expected-version / x-actual-version
        // headers on HttpError so we can surface the version drift if
        // we ever want to (currently just used for telemetry).
        const headers = (error as HttpError).headers || {};
        const expected = headers['x-expected-version']
          ? Number(headers['x-expected-version'])
          : undefined;
        const actual = headers['x-actual-version']
          ? Number(headers['x-actual-version'])
          : undefined;
        return new CaseVersionConflictError(
          error.message,
          Number.isFinite(expected as number) ? expected : undefined,
          Number.isFinite(actual as number) ? actual : undefined,
          error,
          context
        );
      }

      case 429: {
        // Try to extract Retry-After header value
        const retryAfter = this.extractRetryAfter(error);
        return new RateLimitError(error.message, retryAfter, error, context);
      }

      case 504: {
        // Coded 504s are the API's own answer that nothing committed (contract
        // 12.4.0). An uncoded one is a gateway's, and the turn may have run.
        if (errorCode === 'REQUEST_TIMEOUT') {
          return new TurnTimedOutError(error.message, 30000, error, context);
        }
        if (errorCode === 'LLM_TIMEOUT') {
          const seconds = this.retryAfterSeconds(error);
          return new ProviderTimedOutError(
            error.message,
            seconds === undefined ? undefined : seconds * 1000,
            error,
            context
          );
        }
        return new TimeoutError(error.message, 30000, error, context);
      }

      case 408: // Request Timeout
        return new TimeoutError(error.message, 30000, error, context);

      case 503:
        // Contract 14.14.0: a case delete that could not read whether work on
        // the case is running, so it cleared nothing.
        if (errorCode === 'CASE_DELETE_UNAVAILABLE') {
          return new CaseDeleteUnavailableError(error.message, error, context);
        }
        if (errorCode === 'CASE_ARCHIVE_IN_PROGRESS') {
          return new CaseArchiveInProgressError(CaseArchiveInProgressError.TURN_MESSAGE, error, context);
        }
        return new ServerError(error.message, status, error, context);

      case 500:
      case 502:
        return new ServerError(error.message, status, error, context);

      case 404:
        // The case itself is gone, on any route (faultmaven#2806): deleted, or
        // no longer readable by this account. A 404 for anything else (a file,
        // a document) carries no such label.
        if (errorCode === CASE_NOT_FOUND) {
          return new CaseNotFoundError(error.message, error, context);
        }
        return new ValidationError('Resource not found', { resource: 'The requested item was not found' }, error, context);

      default:
        if (status >= 500) {
          return new ServerError(error.message, status, error, context);
        }
        if (status >= 400) {
          return new ValidationError(error.message, {}, error, context);
        }
        return new UnknownError(error.message, error, context);
    }
  }

  /**
   * Checks if error is a network/connection error
   */
  private static isNetworkError(error: Error): boolean {
    const message = error.message.toLowerCase();
    const networkIndicators = [
      'network',
      'fetch',
      'econnrefused',
      'enotfound',
      'econnreset',
      'etimedout',
      'unable to reach',
      'connection',
      'offline',
      'no internet'
    ];

    // Explicit checks for clarity
    const hasNetworkIndicator = networkIndicators.some(indicator => message.includes(indicator));
    const isNetworkErrorType = error.name === 'NetworkError';
    const isTypeErrorWithFetch = error.name === 'TypeError' && message.includes('fetch');

    return hasNetworkIndicator || isNetworkErrorType || isTypeErrorWithFetch;
  }

  /**
   * Checks if error is a timeout
   */
  private static isTimeoutError(error: Error): boolean {
    const message = error.message.toLowerCase();
    return message.includes('timeout') ||
           message.includes('timed out') ||
           message.includes('took too long') ||
           error.name === 'TimeoutError';
  }

  /**
   * Checks if error is a validation error
   */
  private static isValidationError(error: Error): boolean {
    const message = error.message.toLowerCase();
    return message.includes('invalid') ||
           message.includes('validation') ||
           message.includes('required field') ||
           message.includes('must be') ||
           error.name === 'ValidationError';
  }

  /**
   * `Retry-After` in seconds as the API client carried it, or nothing.
   *
   * `authenticatedFetch` puts it on `error.retryAfter` for every non-OK
   * response; `createHttpErrorFromResponse` snapshots the header instead.
   * Unlike `extractRetryAfter` this has no default: the caller decides what an
   * absent header means.
   */
  private static retryAfterSeconds(error: Error): number | undefined {
    const carried = (error as Error & { retryAfter?: unknown }).retryAfter;
    if (typeof carried === 'number' && Number.isFinite(carried)) return carried;
    const header = (error as HttpError).headers?.['retry-after'];
    if (header !== undefined) {
      const seconds = parseInt(header, 10);
      if (!isNaN(seconds)) return seconds;
    }
    return undefined;
  }

  /**
   * Extracts retry-after value from error (if available)
   */
  private static extractRetryAfter(error: any): number {
    // The API client (client.ts 429 branch) already parses the Retry-After
    // header and exposes it as `error.retryAfter` in SECONDS. Prefer it — the
    // client attaches `error.response = { data }` with no `headers`, so the
    // header-based path below never fires for a real 429 and the backend's
    // Retry-After would otherwise be silently dropped for the hardcoded default.
    if (typeof error.retryAfter === 'number' && Number.isFinite(error.retryAfter)) {
      return error.retryAfter * 1000; // seconds → ms
    }

    // Fall back to a raw Response-style headers object if one is attached.
    if (error.response?.headers && typeof error.response.headers.get === 'function') {
      const retryAfter = error.response.headers.get('Retry-After');
      if (retryAfter) {
        const seconds = parseInt(retryAfter, 10);
        if (!isNaN(seconds)) {
          return seconds * 1000; // Convert to ms
        }
      }
    }

    // Default to 5 seconds
    return 5000;
  }

  /**
   * Converts operation name to user-friendly action type
   */
  private static getActionTypeFromOperation(operation: string): string {
    const operationMap: Record<string, string> = {
      'message_submission': 'message',
      'query_submission': 'message',
      'case_creation': 'chat',
      'title_update': 'title change',
      'data_upload': 'upload',
      'session_creation': 'session'
    };

    return operationMap[operation] || 'action';
  }

  /**
   * Extracts field-level validation errors from API response
   */
  static extractFieldErrors(error: any): Record<string, string> {
    const fieldErrors: Record<string, string> = {};

    // Check for FastAPI-style validation errors
    if (error.response?.data?.detail && Array.isArray(error.response.data.detail)) {
      for (const validationError of error.response.data.detail) {
        const field = validationError.loc?.join('.') || 'unknown';
        const message = validationError.msg || 'Invalid value';
        fieldErrors[field] = message;
      }
    }

    // Check for generic error detail.
    //
    // Deliberately does NOT fall back to `data.message`. This method is reached
    // only from `classifyHttpError` for 400 and 422, and every backend body at
    // those statuses uses `detail` — FastAPI's own validation handler, the
    // ValidationException handler, and the idempotency middleware's 400 all do.
    // `message` is the `ProtectionErrorResponse` shape, which is only ever
    // emitted at 409, 429 and 503. A fallback here would be a branch nothing
    // can reach, and an unreachable branch reads as coverage that isn't there.
    // The `message` shape is handled where it actually arrives: in
    // `createHttpErrorFromResponse` and `authenticatedFetch`.
    if (error.response?.data?.detail && typeof error.response.data.detail === 'string') {
      fieldErrors['general'] = error.response.data.detail;
    }

    return fieldErrors;
  }

  /**
   * Determines if multiple errors should be aggregated
   */
  static shouldAggregate(error1: UserFacingError, error2: UserFacingError): boolean {
    // Same category and same user message = aggregate
    return error1.category === error2.category &&
           error1.userTitle === error2.userTitle &&
           error1.userMessage === error2.userMessage;
  }

  /**
   * Creates aggregate error from multiple similar errors
   */
  static aggregate(errors: UserFacingError[]): UserFacingError {
    if (errors.length === 0) {
      return new UnknownError('No errors provided');
    }

    if (errors.length === 1) {
      return errors[0];
    }

    // Use the first error as template
    const template = errors[0];
    const count = errors.length;

    // Create new error with aggregated context
    const aggregatedContext: ErrorContext = {
      ...template.context,
      metadata: {
        ...template.context?.metadata,
        aggregatedCount: count,
        aggregatedTimestamp: Date.now()
      }
    };

    // Return same type of error but with aggregated context
    const AggregatedErrorClass = template.constructor as any;
    return new AggregatedErrorClass(
      `${template.message} (${count} occurrences)`,
      template.originalError,
      aggregatedContext
    );
  }
}
