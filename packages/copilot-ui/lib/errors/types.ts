// src/lib/errors/types.ts

import type { AttachmentOrigin } from '../api/formatters';
import { CASE_ARCHIVED_TEXT } from '../cases/archive';

type StackTraceCapturer = {
  captureStackTrace?: (targetObject: object, constructorOpt?: unknown) => void;
};

/**
 * Base error class for all user-facing errors in FaultMaven Copilot
 * Extends Error with user-friendly messaging and recovery strategies
 *
 * Every subclass, in this package or a host, names itself by literal
 * (`readonly name: string = 'ClassName'`): a minified build renames classes,
 * so a name derived from the class would not survive it (faultmaven#2341).
 * tsc enforces it only on a direct subclass. A subclass of a concrete class
 * compiles without one and inherits its parent's name, so it must declare its
 * own literal (as `SessionEndedError` does).
 */
export abstract class UserFacingError extends Error {
  /** The class's own name, by literal; abstract so a direct subclass cannot omit it. */
  abstract readonly name: string;

  /** User-friendly title for the error */
  abstract readonly userTitle: string;

  /** User-friendly message explaining what happened */
  abstract readonly userMessage: string;

  /** Guidance on what the user should do next */
  abstract readonly userAction: string;

  /** Error category for classification */
  abstract readonly category: ErrorCategory;

  /** Recovery strategy */
  abstract readonly recovery: RecoveryStrategy;

  /** Original technical error (for logging/debugging) */
  readonly originalError?: Error;

  /** Additional context about where/when error occurred */
  readonly context?: ErrorContext;

  constructor(message: string, originalError?: Error, context?: ErrorContext) {
    super(message);
    this.originalError = originalError;
    this.context = context;

    // Maintains proper stack trace for where error was thrown
    // V8 only, and NOT in lib.dom — reading it off the global `Error` used to
    // need @types/node, which is an unreasonable thing for a browser UI package
    // to demand of the app that embeds it.
    const capturer = Error as unknown as StackTraceCapturer;
    if (capturer.captureStackTrace) {
      capturer.captureStackTrace(this, this.constructor);
    }
  }
}

/**
 * Error categories for classification and handling
 */
export type ErrorCategory =
  | 'authentication'
  | 'authorization'
  | 'network'
  | 'timeout'
  | 'server'
  | 'validation'
  | 'rate_limit'
  | 'billing'
  | 'optimistic_rollback'
  | 'notice'                   // Not a failure: something the user should know (DuplicateUploadNotice)
  | 'unknown';

/**
 * Recovery strategies for error handling
 */
export type RecoveryStrategy =
  | 'retry_with_backoff'       // Auto-retry with exponential backoff
  | 'manual_retry'             // User must click retry
  | 'user_fix_required'        // User must fix input
  | 'auto_retry_with_delay'    // Auto-retry after fixed delay
  | 'rollback_and_retry'       // Rollback optimistic update + allow retry
  | 'show_modal'               // Show blocking modal
  | 'graceful_degradation'     // Disable feature, continue
  | 'none';                    // Nothing to recover: a notice, not a failure

/**
 * Context about where/when error occurred
 */
export interface ErrorContext {
  operation?: string;           // e.g., 'message_submission', 'case_creation'
  operationId?: string;         // Optimistic operation ID
  caseId?: string;             // Affected case
  userId?: string;             // User who encountered error
  timestamp?: number;          // When error occurred
  retryCount?: number;         // How many retries attempted
  preserveInput?: boolean;     // Should we preserve user input?
  rollbackData?: any;          // Data for rollback
  metadata?: Record<string, any>; // Additional context
}

/**
 * UI display options for errors
 */
export interface ErrorDisplayOptions {
  /** How to show the error */
  displayType: 'toast' | 'inline' | 'modal' | 'banner';

  /** Auto-dismiss duration (ms), 0 = persistent */
  duration?: number;

  /** Can user manually dismiss? */
  dismissible?: boolean;

  /** Should block all other interactions? */
  blocking?: boolean;

  /** Action buttons to show */
  actions?: ErrorAction[];

  /** Icon to display */
  icon?: 'error' | 'warning' | 'info';
}

/**
 * Action button for error UI
 */
export interface ErrorAction {
  label: string;
  onClick: () => void | Promise<void>;
  primary?: boolean;
  variant?: 'primary' | 'secondary' | 'danger';
}

/**
 * Session expiration error for automatic session refresh
 */
export class SessionExpiredError extends UserFacingError {
  readonly name: string = 'SessionExpiredError';
  readonly userTitle = 'Session Expired';
  readonly userMessage = 'Your session has expired.';
  readonly userAction = 'We are refreshing your session...';
  readonly category: ErrorCategory = 'authentication';
  readonly recovery: RecoveryStrategy = 'auto_retry_with_delay';

  constructor(message: string = 'Session expired', originalError?: Error, context?: ErrorContext) {
    super(message, originalError, context);
  }

  getDisplayOptions(): ErrorDisplayOptions {
    return {
      displayType: 'toast',
      duration: 3000,
      dismissible: true,
      icon: 'info'
    };
  }
}

/**
 * Authentication error (401)
 */
export class AuthenticationError extends UserFacingError {
  readonly name: string = 'AuthenticationError';
  readonly userTitle = 'Session Expired';
  readonly userMessage = 'Your session has expired.';
  readonly userAction = 'Please sign in again to continue.';
  readonly category: ErrorCategory = 'authentication';
  readonly recovery: RecoveryStrategy = 'show_modal';

  getDisplayOptions(): ErrorDisplayOptions {
    return {
      displayType: 'modal',
      blocking: true,
      dismissible: false,
      actions: [{
        label: 'Sign In',
        onClick: async () => {
          // Will be set by error handler
        },
        primary: true
      }]
    };
  }
}

/**
 * The request was NOT sent: the session it was built for is not the one it would
 * go out with.
 *
 * Either the host says so — another account signed in on this browser profile a
 * moment ago and the panel is not off the old one yet (copilot#350) — or the
 * session ended here while the request was being prepared: a sign-out, with or
 * without a sign-in after it (the epoch moved). The words name both, since whoever
 * shows them cannot tell. Not an authentication failure: treating it as one
 * (`category: 'authentication'`) would offer a "Sign In" whose action signs the
 * user who is there by now out. Nothing to recover either: the host moves the
 * panel off the old account when it reports the change. A notice.
 *
 * ‼ The copy REASSURES and asks for nothing. What happens next is the host's —
 * the extension re-scopes its panel to the new account, the Dashboard ends the
 * tab and routes it to sign-in (faultmaven-dashboard#212) — so it names no
 * mechanism. It recommends no sign-in, for the reason above, and no resend:
 * by the time it shows, the panel is another account's or gone, so a resend
 * is impossible or goes out AS the other account — the very write this error
 * exists to stop. And the refused request may be a background read nobody
 * started.
 *
 * `getAuthHeaders` propagates it so the request is never sent; a host throws
 * it from `accessToken()` when it can tell the two users apart. A host outside
 * this repository reaches it through the package entry.
 */
export class SessionSwitchedError extends UserFacingError {
  readonly name: string = 'SessionSwitchedError';
  readonly userTitle = 'Your session changed';
  readonly userMessage = 'You signed out, or another account signed in on this browser, so this was not sent.';
  readonly userAction = 'Nothing was sent as another account.';
  readonly category: ErrorCategory = 'notice';
  readonly recovery: RecoveryStrategy = 'none';

  constructor() {
    super('The session this request was built for is not the one signed in now');
  }

  getDisplayOptions(): ErrorDisplayOptions {
    return {
      displayType: 'toast',
      duration: 6000,
      dismissible: true,
      icon: 'info'
    };
  }
}

/**
 * Authorization / permission error (403 Forbidden).
 *
 * The request WAS authenticated, but the account lacks permission for this
 * action — an RBAC scope it doesn't hold, a cross-tenant boundary, or an
 * admin-only feature. This is not an authentication failure: re-authenticating
 * as the same user cannot help, so it must never trigger the blocking sign-in
 * modal or a forced logout (the bug this class exists to prevent — a 403 was
 * previously classified as `AuthenticationError` and logged the user out).
 *
 * Recovery is `graceful_degradation`: surface a non-blocking notice and let
 * the user continue with the rest of the app.
 */
export class PermissionError extends UserFacingError {
  readonly name: string = 'PermissionError';
  readonly userTitle = 'Access Denied';
  readonly userMessage = "You don't have permission to perform this action.";
  readonly userAction =
    'This may require a different role or account. Contact your administrator if you believe this is an error.';
  readonly category: ErrorCategory = 'authorization';
  readonly recovery: RecoveryStrategy = 'graceful_degradation';

  getDisplayOptions(): ErrorDisplayOptions {
    return {
      displayType: 'toast',
      duration: 8000,
      dismissible: true,
      icon: 'warning'
    };
  }
}

/**
 * Network/connection error
 */
export class NetworkError extends UserFacingError {
  readonly name: string = 'NetworkError';
  readonly userTitle = 'Connection Problem';
  readonly userMessage = 'Unable to reach FaultMaven server.';
  readonly userAction = 'Please check your connection and try again.';
  readonly category: ErrorCategory = 'network';
  readonly recovery: RecoveryStrategy = 'retry_with_backoff';
  readonly maxRetries = 3;

  getDisplayOptions(): ErrorDisplayOptions {
    return {
      displayType: 'toast',
      duration: 0, // Persistent until dismissed or connection restored
      dismissible: true,
      icon: 'error'
    };
  }
}

/**
 * The host could not renew a rejected credential now and has not ended the
 * session (`AuthOutcome` `'unavailable'`, faultmaven#1460), or a request or
 * mint was refused again with no verdict to say the session ended. `NetworkError`'s copy
 * and recovery, as ruled. Its own class, and its `phase`, so a turn can tell a
 * credential worth waiting for from one that was refused (faultmaven#2348).
 *
 * A host also THROWS it from `accessToken()` when it still holds the session
 * but has no credential right now; `getAuthHeaders` propagates it, so the
 * request is not sent. A host outside this repository reaches it through the
 * package entry.
 */
export class CredentialUnavailableError extends NetworkError {
  readonly name: string = 'CredentialUnavailableError';
  /**
   * Where it arose, set by copilot-ui where it knows (faultmaven#2348):
   * `'before_send'` by `getAuthHeaders`, which read no credential from the host
   * and sent nothing (a keyed turn waits it out under its deadline until the
   * server accepts it, and the async-turn poll waits it out);
   * `'unavailable_after_401'` by the host's `'unavailable'` verdict on a
   * request that went out (the poll waits it out; a keyed turn
   * keeps its retry cap); `'other'` for the rest (a renewed credential or a
   * session mint refused), which ends the poll and keeps the cap.
   */
  phase: 'before_send' | 'unavailable_after_401' | 'other' = 'other';
  constructor(message = 'The credential could not be renewed right now', originalError?: Error) {
    super(message, originalError);
  }
}

/**
 * Timeout error
 */
export class TimeoutError extends UserFacingError {
  readonly name: string = 'TimeoutError';
  readonly userTitle: string = 'Request Timed Out';
  readonly userMessage: string = 'The server took too long to respond.';
  readonly userAction: string = 'Please try again. If this continues, the server may be experiencing issues.';
  readonly category: ErrorCategory = 'timeout';
  readonly recovery: RecoveryStrategy = 'manual_retry';
  readonly timeoutMs: number;

  constructor(message: string, timeoutMs: number = 30000, originalError?: Error, context?: ErrorContext) {
    super(message, originalError, context);
    this.timeoutMs = timeoutMs;
  }

  getDisplayOptions(): ErrorDisplayOptions {
    return {
      displayType: 'toast',
      duration: 10000,
      dismissible: true,
      icon: 'warning'
    };
  }
}

/**
 * 504 `x-error-code: REQUEST_TIMEOUT` (contract 12.4.0): the turn used its whole
 * ceiling and NOTHING was committed. The same input is likely to exhaust the
 * ceiling again at full LLM cost, and the API sends no `Retry-After`, so the
 * keyed-turn policy retries it at most once and the copy says why.
 */
export class TurnTimedOutError extends TimeoutError {
  readonly name: string = 'TurnTimedOutError';
  readonly userTitle: string = 'Message Took Too Long';
  readonly userMessage: string = 'FaultMaven ran out of time on this message, and nothing was saved.';
  readonly userAction: string = 'Sending it again will probably run out of time too. Try a smaller question or less data, or split it up.';
}

/**
 * 504 `x-error-code: LLM_TIMEOUT` (contract 12.4.0): the AI provider timed out
 * and nothing was committed. Transient; `Retry-After` (30 s) says when to ask
 * again, honoured by `resilientOperation` as a `ServerDirectedWait`.
 */
export class ProviderTimedOutError extends TimeoutError implements ServerDirectedWait {
  readonly name: string = 'ProviderTimedOutError';
  readonly userTitle: string = 'AI Provider Timed Out';
  readonly userMessage: string = 'The AI provider did not answer in time, and nothing was saved.';
  readonly userAction: string = 'Try again in a moment.';
  readonly retryAfterMs: number;

  constructor(message: string, retryAfterMs?: number, originalError?: Error, context?: ErrorContext) {
    super(message, retryAfterMs, originalError, context);
    this.retryAfterMs =
      retryAfterMs === undefined || !Number.isFinite(retryAfterMs) ? 30_000 : Math.max(retryAfterMs, 0);
  }
}

/**
 * Server error (500, 502, 503, 504)
 */
export class ServerError extends UserFacingError {
  readonly name: string = 'ServerError';
  readonly userTitle = 'Server Error';
  readonly userMessage = 'FaultMaven server encountered an error.';
  readonly userAction = 'Try again in a few minutes. If this continues, contact support.';
  readonly category: ErrorCategory = 'server';
  readonly recovery: RecoveryStrategy = 'manual_retry';
  readonly httpStatus: number;

  constructor(message: string, httpStatus: number = 500, originalError?: Error, context?: ErrorContext) {
    super(message, originalError, context);
    this.httpStatus = httpStatus;
  }

  getDisplayOptions(): ErrorDisplayOptions {
    return {
      displayType: 'toast',
      duration: 0, // Persistent until dismissed
      dismissible: true,
      icon: 'error'
    };
  }
}

/**
 * Validation error (400, 422)
 */
export class ValidationError extends UserFacingError {
  readonly name: string = 'ValidationError';
  readonly userTitle = 'Invalid Input';
  readonly userMessage: string;
  readonly userAction = 'Please check your input and try again.';
  readonly category: ErrorCategory = 'validation';
  readonly recovery: RecoveryStrategy = 'user_fix_required';
  readonly fieldErrors: Record<string, string>;

  constructor(message: string, fieldErrors: Record<string, string> = {}, originalError?: Error, context?: ErrorContext) {
    super(message, originalError, context);
    this.fieldErrors = fieldErrors;
    this.userMessage = Object.keys(fieldErrors).length > 0
      ? Object.values(fieldErrors).join(', ')
      : 'Please check your input.';
  }

  getDisplayOptions(): ErrorDisplayOptions {
    return {
      displayType: 'inline',
      dismissible: false,
      icon: 'error'
    };
  }
}

/**
 * An error that carries the server's own answer to "when may I ask again".
 *
 * `resilientOperation` waits out `retryAfterMs` before an automatic retry of
 * any classified error that exposes one (`hasServerDirectedWait`), instead of
 * keying the wait on one error class. Whether the retry happens at all is the
 * error's `recovery`, decided before the wait.
 */
export interface ServerDirectedWait {
  readonly retryAfterMs: number;
}

export function hasServerDirectedWait(
  error: UserFacingError
): error is UserFacingError & ServerDirectedWait {
  const wait = (error as Partial<ServerDirectedWait>).retryAfterMs;
  return typeof wait === 'number' && Number.isFinite(wait);
}

/**
 * The longest server-directed wait this client will sit through on its own.
 *
 * The protection middleware's `Retry-After` is measured and deliberately
 * uncapped: it is the instant the oldest entry ages out of whichever window
 * refused the request, so a refusal from an hourly bucket legitimately asks for
 * up to 3600s. (Not every 429 comes from there — an upstream LLM provider's own
 * 429 is re-emitted with a flat `Retry-After: 60`, which lands inside this bound
 * and behaves as it always has.)
 *
 * The value is where this client stops being willing to wait. A longer wait
 * would still succeed if we sat through it — the bound is a judgement, not a
 * physical limit — so it is placed where the judgement costs nothing: with
 * `maxAttempts: 3` the old code got two waits of at most 60s each, making a
 * window that frees within 120s the most it could ever recover, and everything
 * beyond that it retried into and was refused by construction. Setting the
 * bound there keeps every recovery that already worked and gives up only on
 * attempts that never could.
 *
 * Past the bound a wait stops being something to sleep through and becomes
 * something to tell the user about. It is the threshold between those two, and
 * nothing shortens the wait itself: a shortened window does not make quota free
 * any sooner, it only guarantees the retry lands inside it.
 */
export const MAX_AUTO_RETRY_WAIT_MS = 120_000;

/**
 * A wait rendered for a human — whole seconds below a minute, whole minutes
 * above it.
 *
 * Both tiers round UP, because the two directions fail differently: overstating
 * costs idle time (up to a minute, at the bottom of the minutes tier),
 * understating sends the user back before their quota exists and earns them a
 * second refusal. Idle time is the cheaper mistake.
 */
export function describeWait(ms: number): string {
  const seconds = Math.ceil(ms / 1000);
  if (seconds < 60) {
    return seconds === 1 ? '1 second' : `${seconds} seconds`;
  }
  const minutes = Math.ceil(seconds / 60);
  return minutes === 1 ? 'a minute' : `about ${minutes} minutes`;
}

/**
 * Rate limiting error (429)
 */
export class RateLimitError extends UserFacingError implements ServerDirectedWait {
  readonly name: string = 'RateLimitError';
  readonly userTitle = 'Too Many Requests';
  readonly userMessage = "You're sending requests too quickly.";
  readonly userAction: string;
  readonly category: ErrorCategory = 'rate_limit';
  /**
   * Derived from the wait, not fixed: auto-retry is only a recovery when the
   * window is short enough to wait out. Beyond `MAX_AUTO_RETRY_WAIT_MS` the
   * quota provably has not freed — the server told us when it will — so every
   * automatic attempt is refused by construction and spends the operation's
   * bounded attempts on answers already known. Handing the retry to the user is
   * the only honest option left.
   */
  readonly recovery: RecoveryStrategy;
  readonly retryAfterMs: number;

  constructor(message: string, retryAfterMs: number = 5000, originalError?: Error, context?: ErrorContext) {
    super(message, originalError, context);
    this.retryAfterMs = retryAfterMs;

    if (retryAfterMs <= MAX_AUTO_RETRY_WAIT_MS) {
      this.recovery = 'auto_retry_with_delay';
      this.userAction = `We'll try again in ${describeWait(retryAfterMs)}...`;
    } else {
      // Say what is true. The auto-retry copy promised a retry that this path
      // does not perform, so a user who waited on it waited for nothing.
      this.recovery = 'manual_retry';
      this.userAction = `You can try again in ${describeWait(retryAfterMs)}.`;
    }
  }

  getDisplayOptions(): ErrorDisplayOptions {
    // `duration` is a real auto-dismiss timer (see useErrorHandler), so it must
    // never be handed a window length. This toast is raised after the operation
    // has already given up — not while a retry is pending — and for a short
    // window the wait doubles as a reasonable time to leave the notice up. An
    // hour-long window does not: it pinned an undismissible banner for an hour.
    // Past the bound the toast is persistent (0 = no timer) and the user's to
    // close.
    const autoRetrying = this.recovery === 'auto_retry_with_delay';
    return {
      displayType: 'toast',
      duration: autoRetrying ? this.retryAfterMs : 0,
      dismissible: !autoRetrying,
      icon: 'warning'
    };
  }
}

/**
 * Case version conflict (409) — another writer updated the case state
 * while this turn was in flight. Backend's optimistic concurrency
 * control on `cases.version` rejected the save. The user should review
 * the (now-updated) case state and resubmit if still applicable.
 *
 * Surfaces with `manual_retry` recovery — no auto-retry, since the same
 * conflict will recur until the local state catches up.
 */
export class CaseVersionConflictError extends UserFacingError {
  readonly name: string = 'CaseVersionConflictError';
  readonly userTitle = 'Case Was Updated';
  readonly userMessage =
    'The case state changed while we were processing your message. ' +
    'Review the case and resubmit if still applicable.';
  readonly userAction = 'Tap retry to resubmit.';
  readonly category: ErrorCategory = 'validation';
  readonly recovery: RecoveryStrategy = 'manual_retry';

  /** Version the client/turn handler held in memory. */
  readonly expectedVersion?: number;
  /** Version actually in the database when the save was attempted. */
  readonly actualVersion?: number;

  constructor(
    message: string,
    expectedVersion?: number,
    actualVersion?: number,
    originalError?: Error,
    context?: ErrorContext
  ) {
    super(message, originalError, context);
    this.expectedVersion = expectedVersion;
    this.actualVersion = actualVersion;
  }

  getDisplayOptions(): ErrorDisplayOptions {
    return {
      displayType: 'inline',
      dismissible: true,
      icon: 'warning',
      actions: [{
        label: 'Retry',
        onClick: async () => {
          // Will be set by error handler
        }
      }]
    };
  }
}

/** Bounds on the wait between asks while a `TURN_IN_PROGRESS` 409 lasts, and the wait when it names none. */
export const TURN_IN_PROGRESS_MIN_WAIT_MS = 1_000;
export const TURN_IN_PROGRESS_POLL_MS = 5_000;
export const TURN_IN_PROGRESS_DEFAULT_WAIT_MS = 2_000;

/**
 * 409 `x-error-code: TURN_IN_PROGRESS` (contract 12.2.0): a turn sent under
 * this `Idempotency-Key` is still running on the server. Nothing is wrong with
 * the request; the answer is to send the SAME request with the SAME key again
 * once the first has finished, and that retry replays the committed turn.
 *
 * `Retry-After` is an UPPER BOUND on the claim (contract 12.4.0): the longest
 * the running turn can still hold it, not when the turn finishes. The turn
 * usually ends sooner and a retry then replays it, so the panel polls: it asks
 * again after min(Retry-After, 5 s), never later than the bound and never
 * sooner than 1 s, and 2 s stands in when the header is missing. How long the
 * panel keeps asking is the keyed-turn deadline
 * (`lib/utils/keyed-turn-retry.ts`), not this class.
 *
 * The copy is what the user reads once the panel has stopped asking: the turn
 * may still commit, and a retry under the same key then returns its reply.
 */
export class TurnInProgressError extends UserFacingError implements ServerDirectedWait {
  readonly name: string = 'TurnInProgressError';
  readonly userTitle = 'Still Working';
  readonly userMessage = 'FaultMaven is still working on this message.';
  readonly userAction = 'Retry in a moment to get its reply.';
  readonly category: ErrorCategory = 'timeout';
  readonly recovery: RecoveryStrategy = 'auto_retry_with_delay';
  readonly retryAfterMs: number;

  constructor(message: string, retryAfterMs?: number, originalError?: Error, context?: ErrorContext) {
    super(message, originalError, context);
    this.retryAfterMs = retryAfterMs === undefined || !Number.isFinite(retryAfterMs)
      ? TURN_IN_PROGRESS_DEFAULT_WAIT_MS
      : Math.max(Math.min(retryAfterMs, TURN_IN_PROGRESS_POLL_MS), TURN_IN_PROGRESS_MIN_WAIT_MS);
  }

  getDisplayOptions(): ErrorDisplayOptions {
    return {
      displayType: 'toast',
      duration: 10000,
      dismissible: true,
      icon: 'warning'
    };
  }
}

/**
 * 409 `x-error-code: IDEMPOTENCY_REQUEST_IN_PROGRESS` (contract 15.14.0), on a
 * keyed POST other than a turn: an earlier request under this key may still be
 * running and may commit, so it is ambiguous (`isAmbiguousFailure`) and a resend
 * carries the same key. Never auto-retried: the server has already waited.
 */
export class RequestInProgressError extends UserFacingError {
  readonly name: string = 'RequestInProgressError';
  readonly userTitle = 'Still Working';
  readonly userMessage = 'An earlier try may still be running on the server.';
  readonly userAction = 'Try again in a moment.';
  readonly category: ErrorCategory = 'timeout';
  readonly recovery: RecoveryStrategy = 'manual_retry';

  getDisplayOptions(): ErrorDisplayOptions {
    return { displayType: 'toast', duration: 10000, dismissible: true, icon: 'warning' };
  }
}

/**
 * 409 `x-error-code: IDEMPOTENCY_KEY_REUSE` (contract 12.2.0): this
 * `Idempotency-Key` already named a DIFFERENT turn on this case. The key is
 * minted per turn (`aiMessageId`), so this is a client defect: the same key
 * gets the same refusal, so there is no automatic retry. The manual Retry is a
 * new logical turn and goes out under a fresh key (`rotateIdempotencyKey`).
 */
export class IdempotencyKeyReuseError extends UserFacingError {
  readonly name: string = 'IdempotencyKeyReuseError';
  readonly userTitle = 'Message Not Sent';
  readonly userMessage = "This message couldn't be sent: its request ID was already used for a different message.";
  readonly userAction = 'Retry sends it as a new message.';
  readonly category: ErrorCategory = 'validation';
  readonly recovery: RecoveryStrategy = 'manual_retry';

  getDisplayOptions(): ErrorDisplayOptions {
    return {
      displayType: 'toast',
      duration: 0,
      dismissible: true,
      icon: 'error'
    };
  }
}

/**
 * 409 `x-error-code: IDEMPOTENCY_REPLAY_UNAVAILABLE` (contract 12.2.0): the
 * turn DID commit, but the server can no longer serve its stored response (a
 * deploy changed the schema between the commit and this retry). Running it
 * again is the one wrong answer, so there is no retry; the turn's rows are
 * read back from the case instead (`cases-slice.reloadCommittedTurn`), and the
 * local pair is dropped only once that read has merged.
 */
export class TurnReplayUnavailableError extends UserFacingError {
  readonly name: string = 'TurnReplayUnavailableError';
  readonly userTitle = 'Reply Unavailable';
  readonly userMessage = "Your message was saved, but its reply can't be shown.";
  readonly userAction = 'Its reply is being loaded from the case.';
  /** What the turn's bubble says until the reload lands, and after one that failed. */
  readonly bubbleText = "Your message was saved, but its reply can't be shown. Reload the case to see it.";
  readonly category: ErrorCategory = 'server';
  readonly recovery: RecoveryStrategy = 'graceful_degradation';

  getDisplayOptions(): ErrorDisplayOptions {
    return {
      displayType: 'toast',
      duration: 10000,
      dismissible: true,
      icon: 'info'
    };
  }
}

/**
 * 409 `x-error-code: CASE_TERMINAL` (contract 12.3.0), on any route: the case
 * is resolved or closed, so it is read-only. The turn route refuses new data,
 * a status change and a file reclassification with it; `PUT /cases/{id}` and
 * `POST /cases/{id}/close` refuse with it too. A text-only question about the
 * case is still answered.
 *
 * Nothing about the request can change that, so there is no automatic retry
 * and no manual Retry: the same request can only meet the same refusal.
 * Recovery is `graceful_degradation` (as `QuotaExhaustedError`), which
 * `defaultRetryDecision` treats as final. The caller reads the case row back
 * (`refreshActiveCase`) so the panel shows the case closed.
 */
export class CaseTerminalError extends UserFacingError {
  readonly name: string = 'CaseTerminalError';
  readonly userTitle = 'Case Is Closed';
  readonly userMessage = 'This case is closed and read-only.';
  readonly userAction = 'You can still ask questions about it.';
  /** What a refused turn's bubble says. */
  readonly bubbleText = 'This case is closed and read-only. You can still ask questions about it.';
  readonly category: ErrorCategory = 'validation';
  readonly recovery: RecoveryStrategy = 'graceful_degradation';

  getDisplayOptions(): ErrorDisplayOptions {
    return {
      displayType: 'toast',
      duration: 10000,
      dismissible: true,
      icon: 'info'
    };
  }
}

/**
 * 409 `x-error-code: CASE_WORK_IN_PROGRESS` on `DELETE /cases/{id}` (contract
 * 14.14.0): work on the case is still running, so the delete cleared nothing.
 * A delete after `Retry-After` (carried in ms) may be refused again, so the
 * copy quotes no wait. Never auto-retried.
 */
export class CaseWorkInProgressError extends UserFacingError {
  readonly name: string = 'CaseWorkInProgressError';
  readonly userTitle = 'Case Not Deleted';
  readonly userMessage = "This case can't be deleted while FaultMaven is still working on it.";
  readonly userAction = 'Try again in a moment.';
  readonly category: ErrorCategory = 'validation';
  readonly recovery: RecoveryStrategy = 'manual_retry';
  readonly retryAfterMs?: number;

  constructor(message: string, retryAfterMs?: number, originalError?: Error, context?: ErrorContext) {
    super(message, originalError, context);
    if (retryAfterMs !== undefined && Number.isFinite(retryAfterMs)) this.retryAfterMs = retryAfterMs;
  }

  getDisplayOptions(): ErrorDisplayOptions {
    return { displayType: 'toast', duration: 8000, dismissible: true, icon: 'warning' };
  }
}

/**
 * 503 `x-error-code: CASE_DELETE_UNAVAILABLE` on `DELETE /cases/{id}` (contract
 * 14.14.0): whether work on the case is running could not be read, so the
 * delete cleared nothing. Never auto-retried.
 */
export class CaseDeleteUnavailableError extends UserFacingError {
  readonly name: string = 'CaseDeleteUnavailableError';
  readonly userTitle = 'Case Not Deleted';
  readonly userMessage = "This case couldn't be deleted just now.";
  readonly userAction = 'Try again in a moment.';
  readonly category: ErrorCategory = 'server';
  readonly recovery: RecoveryStrategy = 'manual_retry';

  getDisplayOptions(): ErrorDisplayOptions {
    return { displayType: 'toast', duration: 8000, dismissible: true, icon: 'warning' };
  }
}

/**
 * 409 `x-error-code: CASE_DELETE_IN_PROGRESS` on the turn route (contract
 * 14.14.0) and title generation (15.11.0): a delete of the case is running and nothing of the turn ran. As
 * `CaseTerminalError`, no retry and no Retry; the caller reads the case back.
 */
export class CaseDeleteInProgressError extends UserFacingError {
  readonly name: string = 'CaseDeleteInProgressError';
  readonly userTitle = 'Case Is Being Deleted';
  readonly userMessage = "This case is being deleted, so your message wasn't added.";
  readonly userAction = 'The case is being reloaded.';
  /** What a refused turn's bubble says. */
  readonly bubbleText = "This case is being deleted, so your message wasn't added.";
  readonly category: ErrorCategory = 'validation';
  readonly recovery: RecoveryStrategy = 'graceful_degradation';

  getDisplayOptions(): ErrorDisplayOptions {
    return { displayType: 'toast', duration: 10000, dismissible: true, icon: 'info' };
  }
}

/**
 * 409 `x-error-code: CASE_ARCHIVED` (contract 19.13.0), on any route that writes a
 * case or reads its content. No retry; the caller calls `caseRefusedAsArchived`.
 */
export class CaseArchivedError extends UserFacingError {
  readonly name: string = 'CaseArchivedError';
  readonly userTitle = 'Case Is Archived';
  readonly userMessage = CASE_ARCHIVED_TEXT;
  readonly userAction = 'You can still read its record.';
  /** What a refused turn's bubble says, under the user's own message. */
  readonly bubbleText = `Not sent. ${CASE_ARCHIVED_TEXT}`;
  readonly category: ErrorCategory = 'validation';
  readonly recovery: RecoveryStrategy = 'graceful_degradation';

  getDisplayOptions(): ErrorDisplayOptions {
    return { displayType: 'toast', duration: 10000, dismissible: true, icon: 'info' };
  }
}

/**
 * 503 `x-error-code: CASE_ARCHIVE_IN_PROGRESS` (contract 19.13.0): the case is
 * being archived and nothing ran. Never sent again by itself; the Retry of a
 * turn sends the same key. `message` is what the user reads: a title, which
 * sends no message, passes `CASE_ARCHIVE_IN_PROGRESS_TEXT`.
 */
export class CaseArchiveInProgressError extends UserFacingError {
  readonly name: string = 'CaseArchiveInProgressError';
  static readonly TURN_MESSAGE = 'This case is being archived. Your message was not sent. Try again in a minute.';
  readonly userTitle = 'Case Is Being Archived';
  readonly userMessage: string = this.message;
  readonly userAction = 'Nothing was saved.';
  readonly category: ErrorCategory = 'server';
  readonly recovery: RecoveryStrategy = 'manual_retry';

  getDisplayOptions(): ErrorDisplayOptions {
    return { displayType: 'toast', duration: 8000, dismissible: true, icon: 'warning' };
  }
}

/** A rename was not saved; `message` says why (`titleChangeDeps`). A toast whatever the cause: a refused
 *  credential does not open the sign-in dialog from here. */
export class TitleNotChangedError extends UserFacingError {
  readonly name: string = 'TitleNotChangedError';
  readonly userTitle = 'Failed to update title';
  readonly userMessage: string = this.message;
  readonly userAction = 'The old title is kept.';
  readonly category: ErrorCategory = 'server';
  readonly recovery: RecoveryStrategy = 'none';

  getDisplayOptions(): ErrorDisplayOptions {
    return { displayType: 'toast', duration: 10000, dismissible: true, icon: 'error' };
  }
}

/**
 * 404 from a route that names the case: `GET /cases/{id}` and the turn route
 * look the case up first and answer "Case not found or access denied" when it
 * is gone (deleted in another window, on another device, or by an operator) or
 * this account can no longer read it. The status alone does not say WHAT was
 * not found, so the case service throws this class for those two routes, where
 * the request says it (`case-service.ts`, #384). Any other 404 is classified by
 * status, as before.
 *
 * Nothing about the request can change it: never retried, no Retry. A turn's
 * bubble says its message was not added (`bubbleText`); the read-back
 * (`refreshActiveCase`) closes the case, drops its row from the list, and the
 * panel shows this class's toast.
 */
export class CaseNotFoundError extends UserFacingError {
  readonly name: string = 'CaseNotFoundError';
  /** The copy, readable without an instance (ruled by the owner, 2026-11-05). */
  static readonly USER_MESSAGE = 'This case no longer exists.';
  /** What a refused turn's bubble says. */
  static readonly BUBBLE_TEXT = "This case no longer exists, so your message wasn't added.";

  readonly userTitle = 'Case Not Found';
  readonly userMessage = CaseNotFoundError.USER_MESSAGE;
  readonly userAction = 'It may have been deleted in another window or on another device.';
  readonly bubbleText = CaseNotFoundError.BUBBLE_TEXT;
  readonly category: ErrorCategory = 'validation';
  readonly recovery: RecoveryStrategy = 'graceful_degradation';

  getDisplayOptions(): ErrorDisplayOptions {
    return { displayType: 'toast', duration: 10000, dismissible: true, icon: 'info' };
  }
}

/**
 * Quota / credits exhausted (HTTP 402, x-error-code: QUOTA_EXHAUSTED).
 *
 * The FaultMaven AI provider account is out of quota or credits — a permanent,
 * operator-actionable condition. Unlike a transient rate limit (429), retrying
 * cannot help until an administrator adds credits or updates the provider's
 * billing plan, so recovery is `graceful_degradation` (no auto-retry, no retry
 * button). The user's typed input is preserved so they can resend once billing
 * is sorted.
 */
export class QuotaExhaustedError extends UserFacingError {
  readonly name: string = 'QuotaExhaustedError';
  readonly userTitle = 'AI Provider Out of Credits';
  readonly userMessage =
    "⚠️ FaultMaven's AI provider is out of quota or credits, so the " +
    "investigation can't continue right now. An administrator needs to add " +
    "credits or update the provider's billing plan — then resend your message " +
    'to pick up where you left off.';
  readonly userAction = 'Add credits or update billing, then resend your message.';
  readonly category: ErrorCategory = 'billing';
  readonly recovery: RecoveryStrategy = 'graceful_degradation';

  getDisplayOptions(): ErrorDisplayOptions {
    return {
      displayType: 'banner',
      duration: 0, // Persistent — the condition won't clear on its own
      dismissible: true,
      icon: 'warning'
    };
  }
}

/** One upload whose content the case already holds: the server stored nothing new for it. */
export interface DuplicateUpload {
  /** The name it was submitted under, which need not be the original's: the match is by content. */
  filename: string;
  /** How it arrived (`attachmentOrigin`): a pasted text or page capture has no name the user chose. */
  origin: AttachmentOrigin;
  /** The turn the original arrived on, as the conversation labels it; absent when this client cannot say. */
  turn?: number;
}

/**
 * Not a failure: an upload whose content the case already holds
 * (`AttachmentResult.duplicate_of`, a per-case content-hash match). The server
 * stored nothing new for it and asks clients for a non-blocking notice, so that
 * a re-upload does not read as new data. It rides the toast channel as an
 * `info` toast that dismisses itself, and the handler logs a `notice` at info.
 *
 * It speaks only for the uploads it names: the same submission can also carry
 * new files, a paste or a question that were stored.
 */
export class DuplicateUploadNotice extends UserFacingError {
  readonly name: string = 'DuplicateUploadNotice';
  readonly userTitle = 'Already in the case';
  readonly userMessage: string;
  readonly userAction: string;
  readonly category: ErrorCategory = 'notice';
  readonly recovery: RecoveryStrategy = 'none';

  constructor(duplicates: readonly DuplicateUpload[]) {
    super(`Duplicate upload: ${duplicates.map((d) => d.filename).join(', ')}`);
    this.userMessage = duplicateUploadMessage(duplicates);
    this.userAction = duplicates.length === 1
      ? 'Nothing new was stored for it.'
      : 'Nothing new was stored for them.';
  }

  getDisplayOptions(): ErrorDisplayOptions {
    return {
      displayType: 'toast',
      duration: 6000,
      dismissible: true,
      icon: 'info'
    };
  }
}

/**
 * Says what matched without claiming the original had the same NAME: the
 * server matches on content, so `renamed.log` can match `app.log`. A paste or
 * capture is named by what it is; its filename was minted by the client.
 */
/** How generated content is named where its minted filename would mislead. */
export const PASTED_TEXT_LABEL = 'the pasted text';
export const PAGE_CAPTURE_LABEL = 'the page capture';

function duplicateUploadMessage(duplicates: readonly DuplicateUpload[]): string {
  if (duplicates.length === 1) {
    const [{ filename, origin, turn }] = duplicates;
    const from = turn === undefined ? '' : `, from turn ${turn}`;
    switch (origin) {
      case 'text_paste':
        return `This pasted text matches content the case already has${from}.`;
      case 'page_capture':
        return `This page capture matches content the case already has${from}.`;
      default:
        return `${filename} matches a file the case already has${from}.`;
    }
  }
  const named = duplicates.map(({ filename, origin }) =>
    origin === 'text_paste' ? PASTED_TEXT_LABEL : origin === 'page_capture' ? PAGE_CAPTURE_LABEL : filename
  );
  return `${duplicates.length} of these uploads match content the case already has: ${named.join(', ')}.`;
}

/**
 * Optimistic update rollback error
 */
export class OptimisticUpdateError extends UserFacingError {
  readonly name: string = 'OptimisticUpdateError';
  readonly userTitle = 'Action Failed';
  readonly userMessage: string;
  readonly userAction = 'Click retry to try again.';
  readonly category: ErrorCategory = 'optimistic_rollback';
  readonly recovery: RecoveryStrategy = 'rollback_and_retry';
  readonly actionType: string;

  constructor(actionType: string, message: string, originalError?: Error, context?: ErrorContext) {
    super(message, originalError, context);
    this.actionType = actionType;
    this.userMessage = `Your ${actionType} couldn't be completed.`;
  }

  getDisplayOptions(): ErrorDisplayOptions {
    return {
      displayType: 'inline',
      dismissible: false,
      icon: 'error',
      actions: [{
        label: 'Retry',
        onClick: async () => {
          // Will be set by error handler
        }
      }]
    };
  }
}

/**
 * Unknown/unclassified error
 */
export class UnknownError extends UserFacingError {
  readonly name: string = 'UnknownError';
  readonly userTitle = 'Unexpected Error';
  readonly userMessage = 'Something went wrong.';
  readonly userAction = 'Please try again or contact support if this continues.';
  readonly category: ErrorCategory = 'unknown';
  readonly recovery: RecoveryStrategy = 'manual_retry';

  getDisplayOptions(): ErrorDisplayOptions {
    return {
      displayType: 'toast',
      duration: 8000,
      dismissible: true,
      icon: 'error'
    };
  }
}

/**
 * A submission that never reached a case (case creation failed, no session).
 * This says what was not sent, and whether the composer still holds it.
 * Persistent, because the user must be aware and send it again.
 */
export class TurnNotSentError extends UserFacingError {
  readonly name: string = 'TurnNotSentError';
  readonly userTitle = 'Not sent';
  readonly userMessage: string;
  readonly userAction: string;
  readonly category: ErrorCategory = 'server';
  readonly recovery: RecoveryStrategy = 'manual_retry';

  constructor(userMessage: string, userAction: string, originalError?: Error) {
    super(userMessage, originalError);
    this.userMessage = userMessage;
    this.userAction = userAction;
  }

  getDisplayOptions(): ErrorDisplayOptions {
    return {
      displayType: 'toast',
      duration: 0,
      dismissible: true,
      icon: 'error'
    };
  }
}

/**
 * A 404 that does not say what was not found: no `x-error-code`. A core before
 * faultmaven#2806 sends every case 404 this way; after it, a case's own 404 is
 * `CASE_NOT_FOUND` and an unlabelled one is something inside the case (a file,
 * evidence, a report). So an unlabelled 404 is the case only where the route
 * sends no other (`GET /cases/{id}`); on a write, the case row decides
 * (`readBackRefusedWrite`). Both error shapes carry the status and headers:
 * the client's enriched `Error` and an `HttpError`.
 */
export function isUnlabelledNotFound(error: unknown): boolean {
  // A classified error (what `resilientOperation` hands its callbacks) is read
  // through the answer it wraps.
  const raw = error instanceof UserFacingError ? error.originalError : error;
  const failure = raw as { status?: unknown; headers?: Record<string, string> } | null | undefined;
  return failure?.status === 404 && !failure.headers?.['x-error-code'];
}
