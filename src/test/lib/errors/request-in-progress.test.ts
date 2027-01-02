/**
 * 409 `x-error-code: IDEMPOTENCY_REQUEST_IN_PROGRESS` (contract 15.14.0,
 * faultmaven#3227): an earlier request under this key may still be running. It
 * was read as a case version conflict, for a case that does not exist yet.
 */
import { describe, it, expect } from 'vitest';
import { ErrorClassifier } from '@faultmaven/copilot-ui/lib/errors/classifier';
import { RequestInProgressError } from '@faultmaven/copilot-ui/lib/errors/types';
import { isAmbiguousFailure, notSentError } from '@faultmaven/copilot-ui/lib/state/unsent-attachments';
import { defaultRetryDecision } from '@faultmaven/copilot-ui/lib/utils/resilient-operation';

const refusal = () => Object.assign(new Error('still being processed'), {
  status: 409, retryAfter: 5, headers: { 'x-error-code': 'IDEMPOTENCY_REQUEST_IN_PROGRESS' },
});

describe('409 IDEMPOTENCY_REQUEST_IN_PROGRESS', () => {
  it('has its own class, retried by the user and never automatically', () => {
    const classified = ErrorClassifier.classify(refusal());
    expect(classified).toBeInstanceOf(RequestInProgressError);
    expect(classified).toMatchObject({ category: 'timeout', recovery: 'manual_retry' });
    expect(defaultRetryDecision(classified, { idempotent: true })).toBe(false);
  });

  it('is ambiguous, raw or classified: the first request may have committed', () => {
    expect(isAmbiguousFailure(refusal())).toBe(true);
    expect(isAmbiguousFailure(ErrorClassifier.classify(refusal()))).toBe(true);
  });

  it('is told whole, with what was not sent', () => {
    const says = (attachments: { name: string; isFile: boolean }[]) => {
      const shown = notSentError({ attachments, hasQuery: true }, 'The case could not be created.', refusal(), { inputKept: true });
      return `${shown.userMessage} ${shown.userAction}`;
    };
    const rest = 'An earlier try may still be running on the server. Your input is still in the message box. Send again to retry.';
    expect(says([])).toBe(`Your message was not sent. ${rest}`);
    expect(says([{ name: 'app.log', isFile: true }])).toBe(`Your message and 1 file (app.log) were not sent. ${rest}`);
  });
});
