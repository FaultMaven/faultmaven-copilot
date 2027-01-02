# packages/copilot-ui — contracts inside the shared UI

`@faultmaven/copilot-ui` is one source built by two hosts (this extension and
the Dashboard). Package boundary and host contract: `docs/HOST_INDEPENDENT_UI.md`.
This file holds the rules that constrain code *inside* the package.

## Requests

- `authenticatedFetch` / `authenticatedFetchWithRetry` (`lib/api/client.ts`).
  **A request takes its session before its first await and is never sent under
  another.** Call them with a path (`/api/v1/…`): they take the session epoch, then
  read the API address themselves, and throw `SessionSwitchedError` instead of
  sending once the epoch has moved. It moves at a sign-out, at a host's `'ended'`,
  when a claim removed what another account, or nobody recorded, left stored, and
  when the page's account changes to another: `establish` in `auth-slice.ts` moves it
  before it sets the new one, and drops the former one's session from the store in the
  same `set`. A page's first account is no change, nor is the same one said again.
  A function that awaits anything before its
  request (a cache read, an earlier page) takes `getEpoch()` on its first line and
  passes it. An absolute address (the turn's poll) is accepted only with an epoch;
  the types refuse it otherwise. The heartbeat and the mint have a fetch of their
  own and check the same.
  On a `401 SESSION_EXPIRED` the retry variant retries once after
  `refreshSession()` with no owner, which
  waits for any session ensure in flight and **mints nothing**. Only the
  session slice mints, through `refreshSession(owner)` (`lib/api/session-core.ts`)
  for the panel's user (faultmaven#1460): never without a bearer,
  **single-flighted** via the Web Locks API, with an in-context fallback that
  chains each caller behind the one in flight (parallel callers cost one
  `/sessions` POST when it succeeds; after a failed mint each queued caller
  makes its own attempt, as with Web Locks), and it **persists the new
  `session_id`** with its owner so later requests attach `X-Session-Id`. The
  persist is **epoch-fenced**: a sign-out while the ensure waits for the lock
  sends no POST, and one while the mint is out writes nothing. A stored
  session is reused, and read back into the store, only by its owner, and only
  while the panel still has that owner. A failed ensure is retried by the
  slice's one scheduler (15 s, doubling to 60 s, ±20% jitter, never sooner
  than the `Retry-After` of that ensure, up to 2 minutes, which alone puts off a retry
  that waits already; an upload's refused mint does not reach it). Nothing is minted while the stored data is not this page's account's (`canStoreSession`,
  the rule `ownedStorage` drops a write by; nobody's while another page claims it):
  the ensure then answers `null`, which is no failure and keeps no error, and the
  same scheduler asks again, a read of the store each time. A `null` because the
  session is over or the panel moved on schedules nothing. A session a heartbeat
  finds gone is re-ensured at once. The retries and the heartbeat stop when the
  panel unmounts (`useSessionManagement`). Do not call `createSession()` directly:
  it returns a session without persisting it.
- **The host's verdict on a 401** (`AuthOutcome`, `lib/api/transport.ts`):
  `'refreshed'` retries the request once; `'ended'` moves the epoch and throws
  `AuthenticationError`; `'unavailable'` (the host could not renew now, the
  session goes on) throws `CredentialUnavailableError`, a `NetworkError`, and
  moves nothing. The mint takes the same verdict (`lib/api/auth-verdict.ts`).
  A request or mint refused again with no `'ended'` verdict (a 401 on the
  retry after `'refreshed'`) throws the same error, never a sign-out. The
  async-turn poll waits out the `'unavailable'` verdict on `credentialWaitMs`
  (5 s doubling to 60 s, ±20 %) within its budget, and ends with it when the
  budget runs out; the re-refusal ends the poll at once. A keyed turn keeps
  its retry cap for both (faultmaven#2348).
- **One shape for a refusal** (faultmaven#3227). Every other non-OK answer is
  thrown by `refusalError`, also on the retry after `'refreshed'`: `status`,
  `retryAfter`, the body on `response.data`, `x-error-code` on `headers` (not on
  a 429). A returned `Response` is OK: callers have no `!response.ok` branch.
- **The host's reason for no token** (`accessToken()`, `lib/api/fetch-utils.ts`):
  `AuthenticationError`, `SessionSwitchedError` and `CredentialUnavailableError`
  (the session is kept, with no credential right now) propagate and the
  request is not sent. Any other throw means signed out: it sends the request
  with no bearer, and its 401 is `AuthenticationError`, not retried, with
  nothing cleared and no epoch moved (faultmaven#1460, faultmaven#2167). A host
  throws `CredentialUnavailableError` for anything transient. `getAuthHeaders`
  marks it `phase: 'before_send'`: a keyed turn retries it under its deadline,
  outside the attempt count, until the server accepts the turn, and the poll
  waits it out, both on `credentialWaitMs` (faultmaven#2348).
- `prepareBody()` (`lib/api/client.ts`) serializes every service body and turns
  `undefined` into `null`. `null` tells the backend "this field is empty"; a
  field absent from the object is truly missing (partial update). Type fields as
  `string | null` to force the choice.
- `submitTurn(caseId, request, { signal })` takes an `AbortSignal`; the
  side-panel hooks abort in-flight turns on unmount. Abort surfaces as a
  non-retryable `AbortError` treated as silent cancellation, not a failed turn.
- 202 polling (`lib/api/services/case-service.ts`, `VITE_POLL_*`):
  `POLL_MAX_TOTAL_MS` is a **wall-clock** budget from the first poll, counting
  request time and sleeps. Never go back to `elapsed += delay`: it counted only
  sleeps, so a stalled poll made the ceiling unbounded. A keyed turn's poll
  budget is the smaller of it and the time left on the turn's deadline, which
  the hooks pass as `deadlineLeftMs`.
- `resilientOperation` (`lib/utils/resilient-operation.ts`): non-idempotent
  writes pass `idempotent: false` and are not auto-retried on `network`
  failures (an ambiguous POST may already have committed). `deadlineMs` is a
  wall-clock bound counting in-request time (the `POLL_MAX_TOTAL_MS` rule),
  enforced in `retryWithBackoff` on the wait it actually sleeps (the
  caller's `waitFor` when it names one, else max(backoff, `Retry-After`)),
  from the one `retryDelay` that computes it
  (never sleep in `onRetry`: that wait escapes the bound, #324); a
  `retryOptions.shouldRetry` override replaces the default decision, so one
  that adds cases calls `defaultRetryDecision` for the rest.
- **Keyed turns** (`lib/utils/keyed-turn-retry.ts`, contract 12.2.0). Both turn
  paths send `Idempotency-Key = idempotencyKeyFor(aiMessageId)` and pass
  `keyedTurnRetryPolicy()`: a client `TimeoutError` or an UNCODED (gateway) 504
  is retried with the same key under `timing.deadlineMs`. A coded 504 is
  the API's own answer that nothing committed (and `isAmbiguousFailure` is
  false for it): `REQUEST_TIMEOUT` is NEVER retried automatically (the same
  input likely exhausts the ceiling again at full LLM cost; the user's manual
  Retry stays), `LLM_TIMEOUT` is retried once after its `Retry-After`. A 409
  `TURN_IN_PROGRESS` is polled every min(`Retry-After`, 5 s) (the header is an
  upper bound on the claim; `maxDelay` keeps the backoff from outgrowing it). A
  `CredentialUnavailableError` raised before sending (`phase: 'before_send'`)
  is retried under the deadline, spaced by `credentialWaitMs`, outside the
  attempt count, until the turn is accepted (202, `onAccepted`). From then on
  every `CredentialUnavailableError`, a 504 with an unknown code and everything
  else keep their default decision and attempt count. The retry replays a committed turn (200,
  `X-Idempotency-Replayed`), so it is reconciled like a first answer. The
  timings are derived, not policy (contract 12.4.0, `lib/utils/turn-timing.ts`):
  request timeout = `limits.turnResponseBoundSeconds` (from `/meta/capabilities`;
  accepted only within 30-1200 s) + 60 s network margin + an upload allowance of
  ceil(body bytes / 125 000) s (1 Mbps; the server binds its deadline after
  reading the body); recovery deadline = 2 x that. Capabilities are re-read
  before a turn when the network read held is older than 5 minutes
  (`refreshIfStale`; a failed re-read keeps the earlier read). The manager
  is keyed on the API URL (#324): what is held, the in-flight probe, the
  fallback warning and the persisted offline copies (`backendCapabilitiesByUrl`,
  one per server for the 4 read last: the options page and the panel share the
  store, and options probes unsaved URLs) all belong to one server, every read
  names its URL (the turn's is the transport's `baseUrl`), and nothing held for
  a URL (the user changed it) is read before the turn. A turn is held by one
  probe at most `REFRESH_WAIT_MS` counted from the PROBE's start, so its
  repeated timing reads (the hook, then `submitTurn` per attempt) never wait
  twice on the same probe. With no usable
  bound the old constants apply (300 s / 660 s, plus the same allowance) and a
  warning is logged once per capabilities object. The deadline bounds the START
  of a retry, so the worst case is about deadline + one request timeout.
  After `IDEMPOTENCY_KEY_REUSE` the manual Retry is a new logical turn and goes
  out under a fresh key (`rotateIdempotencyKey`).

## Errors (`lib/errors/`)

`UserFacingError` subclasses carry `userTitle` / `userMessage` / `userAction`,
`category`, `recovery` and `getDisplayOptions()`. Recovery per class
(`types.ts`): `SessionExpiredError` auto_retry_with_delay (a transient refresh
only; a header-less 401 is `AuthenticationError`) · `AuthenticationError`
show_modal · `PermissionError` graceful_degradation · `NetworkError`
retry_with_backoff (its subclass `CredentialUnavailableError` is a 401 the host
answered `'unavailable'`: no sign-out, no epoch move; one renewal per request
attempt, times the caller's retries — `resilientOperation`'s attempt budget, a
query's one retry, the async-turn poll's credential waits — and nothing is
duplicated; or the host's `accessToken()` throwing it for a kept session with
no credential now: nothing sent, one host read per attempt, which renews once
in the Dashboard and runs a 3-POST refresh ladder in the extension, so 3 or 9
per action, and for a keyed turn one read per credential wait within its
deadline: about 14 over the 660 s fallback with no upload before a 202, about
16 for an outage after one (the POST, about 13 polls, 2 capped re-sends), about
20 when the outage spans the 202 (the poll starts its own wait sequence), about
23 if a capped re-send gets through and is polled again, about 26 if both do;
so up to about 26 or 78 over the 660 s fallback with no upload; another
deadline fits more reads or fewer) ·
`TimeoutError`, `ServerError`, `CaseVersionConflictError`,
`CaseWorkInProgressError`, `CaseDeleteUnavailableError`, `CaseArchiveInProgressError`,
`RequestInProgressError`, `UnknownError` manual_retry · `ValidationError` user_fix_required ·
`QuotaExhaustedError`, `TurnReplayUnavailableError`, `CaseTerminalError`,
`CaseDeleteInProgressError`, `CaseArchivedError` graceful_degradation ·
`IdempotencyKeyReuseError` manual_retry (under a fresh key) ·
`SessionSwitchedError` none (category `notice`; the host's stored session is
another user's, or the request's own ended before it went out, a plain sign-out
included: it was not sent, and its words name both; never
`authentication`, whose "Sign In" action would sign the new user out, #350) ·
`TurnInProgressError` auto_retry_with_delay ·
`OptimisticUpdateError` rollback_and_retry · `RateLimitError` derived (below).

**A 409 is told apart by `x-error-code`** (contracts 12.2.0, 12.3.0): `TURN_IN_PROGRESS`
→ `TurnInProgressError` (`Retry-After` clamped to [1, 60] s, 2 s when absent);
`IDEMPOTENCY_REQUEST_IN_PROGRESS` (15.14.0, any other keyed POST; here the
create) → `RequestInProgressError` (ambiguous, never auto-retried: the list
reloads and the resend carries the same key, see "Optimistic ids");
`IDEMPOTENCY_KEY_REUSE` → `IdempotencyKeyReuseError` (a client defect, never
auto-retried; the manual Retry rotates the key); `IDEMPOTENCY_REPLAY_UNAVAILABLE`
→ `TurnReplayUnavailableError` (the turn committed: the bubble says it was
saved, and `reloadCommittedTurn` reads its rows back (`applyUnrepliedTurn` the case row), dropping the local pair only in
the write that merges the read, so a failed read loses nothing); `CASE_TERMINAL`, on
any route → `CaseTerminalError` (the case is resolved or closed: never retried,
no Retry anywhere. Both turn hooks remove the pending op instead of failing it,
put the reason in the bubble, naming any attachments that were not added and saying they are still in the
message box (the turn result carries `refused`, so the composer keeps the refused
text and attachments instead of clearing), and
call `refreshActiveCase` so the panel shows the case closed; the title rename
(`titleChangeDeps`, `lib/state/case-title-deps.ts`) rolls back, shows it, reads
the case back and refetches the list (no read once the session has changed). Every rename failure is a
`TitleNotChangedError`: "Failed to update title" and why, always a toast (a 401
opens no sign-in dialog from there); only a case found gone and a notice keep
their own. Why is the server's text (`serverText`, which `client.ts` sets on the
error only when the body has one, and never for a 429), else the class's `userMessage`, which also
stands for a closed or an archived case. A text-only question on a
closed case is still answered, so it never meets this); `CASE_DELETE_IN_PROGRESS`,
the turn route's → `CaseDeleteInProgressError` (contract 14.14.0: a delete of the
case is running and nothing ran; both turn hooks handle it as `CaseTerminalError`,
and also re-read the sidebar through `reloadDrivenCaseList` and tell the host
through `onCaseChanged`, which re-reads the case (the Dashboard's page). Title
generation (15.11.0) reads both back too, and says `CASE_DELETING_NOTICE`. Either
read can land before the delete commits; one after it meets the 404 below and
closes the case. A read during the delete says `deleting: true` (contract
14.15.0, #401): `readCaseBack` alone writes `deletingCaseIds` (lists carry no
flag), the panel renders that case read-only with `CASE_DELETING_NOTICE`
(`lib/cases/deleting.ts`) over any driver notice, and, while it is the open
case, re-reads it on the contract's backoff (`nextDeletingReread`: 2 s doubling
to 10 s, none starting past 60 s on the wall clock) until 404 or the flag
clears; one chain per case, stopped by a session change, another case opening
or the panel unmounting (`stopDeletingRereads`). Past the cap the flag stands
until the next read (opening the case again). For either code, both hooks write nothing once the session has
changed, as the success path); `CASE_VERSION_CONFLICT` and an unlabelled 409 →
`CaseVersionConflictError`.

**An archived case** (contract 19.13.0, faultmaven#3576) reads `archive` on
`GET /cases/{id}`. The panel shows it read-only: the notice with "Open the
record" for the composer, under a deleting notice and over the driver's; the
title for the header; no card, no suggestions, no Retry, no request for its
messages or `/ui`. 409 `CASE_ARCHIVED` → `CaseArchivedError`, on any route, says
the same until the row is read: `caseRefusedAsArchived` marks the case
(`archivedCaseIds`, memory only) and reads its row, once per refused act. An
opening whose row reads live and whose messages are refused has one old answer:
its row is read again, once per opening. With
no row the notice has no date; a row that reads live clears the mark and asks
for the content again (`undone`: only this fetch puts the rows the server never
took last; a live one leaves a failed turn in its place). Ask
`openCaseArchived`, not the row. Whichever read of the open case's row first says
`archive` (`readCaseBack`) also drops its kept messages, but for rows the server
never took, and the last-open pointer, unless it is the open case and reads live
by then. A fetched page that lands while the open case's row says `archive` is not
written. Nothing about being archived is stored,
so after an undo it opens as live. What no turn carried is listed as "Not sent" (`UnsentList`): the
composer's text, paste, page and file, and what the failed operations carried.
So both turn hooks fail the operation of a turn refused this way and do not
remove it; the manager drops no failed operation of a case it knows to be
archived by age (`setCaseArchived`, set by a refusal and by each row read). The host is NOT told (its page
would replace the panel), only "Open the record" tells it: through `onOpenRecord` alone
where the host passes it, else by going to the case's page and `onCaseChanged`.
The host's own word (`archived`, about the case of `initialCase`) shows that case the same
way while it is open. It is derived in the render and stored nowhere, so neither a row that
reads live nor a failed read takes it back; each change of it reads the row once. In a
component ask `useOpenCaseArchived`. When what had focus there goes, as the composer
gives way to a read-only notice for the same case, the notice to the composer, or one notice to
another, what stands there now takes focus: the notice, or the message box with the cursor at its
end (`InputArea`, `ChatInterface.tsx`). Focus on what stays, or anywhere else, is not moved: so the
textpad takes it as it is opened, not as it comes back with the composer. 503
`CASE_ARCHIVE_IN_PROGRESS` → `CaseArchiveInProgressError`: nothing ran, never
sent again by itself, the Retry sends the same key. The sentences and the rule
"due" are `lib/cases/archive.ts`; `archives_at` moves with a turn, so
`applyTurnCaseState` reads the case again.

**A case that is gone is `CaseNotFoundError`** (#384). The API labels the 404
of a case lookup that came back empty `x-error-code: CASE_NOT_FOUND`, on any
route, and answers a driver-only write by a reader who does not drive the case
403 `CASE_NOT_DRIVER` (faultmaven#2806). The classifier maps `CASE_NOT_FOUND`;
any other 404 is still `ValidationError`, and a 403 is `PermissionError`. An
unlabelled 404 (`isUnlabelledNotFound`, which reads a classified error through
the answer it wraps) is the case only where the route sends no other:
`asCaseReadError` maps it to `CaseNotFoundError` on `getCase` alone (a core
before #2806 labels nothing). Everywhere else the case row decides: a refused
turn (both hooks: a 403 or an unlabelled 404, which the turn route also sends
for evidence or a file inside the case), rename or title generation
(`isCaseWriteRefusal`: a 403, a `CASE_NOT_FOUND`, or an unlabelled 404, which
on an older core also means "not the driver") is read back
(`readBackRefusedWrite`, `lib/state/write-refused.ts`). The row decides:
`gone` (the case closes, see below), `driven_by_other` (marked denied, out of
the sidebar, the driver notice), or `unexplained` (the server's own text,
`refusalText`; the case stays open). Both turn hooks handle a labelled
`CaseNotFoundError` as `CaseTerminalError` (no failed op, no Retry; bubble
"This case no longer exists, so your message wasn't added.") and read the
case back.
`readCaseBack` (which `refreshActiveCase` wraps) reads errors through the
classifier; on `CaseNotFoundError` it closes the case if it is still the open
one (`namesCase`: by id, or an optimistic pointer the mapping resolves to it) (no case open, `hasUnsavedNewChat` false, the persisted pointer removed),
raises `goneCaseNotice`, and reloads the sidebar through `reloadDrivenCaseList`
whichever case is open. A labelled 404 also has what is stored of the case forgotten (see Persistence). `CopilotPanel` turns the notice into the toast ("Case
Not Found" / "This case no longer exists." / "It may have been deleted in another
window or on another device.") and tells the host through `onCaseChanged`; the
Dashboard's re-read meets the same 404 and shows its not-found view. Copy ruled
by the owner on 2026-11-05. Both labels are contract 15.0.0 (adopted, #400);
the classifier reads the header, which the generated types do not carry. A
case delete's own
refusals (14.14.0) clear nothing: 409 `CASE_WORK_IN_PROGRESS` →
`CaseWorkInProgressError` (`Retry-After` carried in ms) and 503
`CASE_DELETE_UNAVAILABLE` → `CaseDeleteUnavailableError`; `ConversationsList`
re-inserts only the refused row, in its place, before the reload (unless a list
was stored since the delete began), and shows the class's message. The list's
own error follows the message when the reload did not store the list; after
5 s only the message goes. Any other 409 (a duplicate delete's
`DUPLICATE_REQUEST`) takes the generic failure branch: the server's text and a
reloaded list.
This client never calls
`POST /cases/{id}/close`: closing is a `status_transition` turn.
`authenticatedFetch` carries `retryAfter` (seconds) on every non-OK, and
`resilientOperation` waits out any error implementing `ServerDirectedWait`
(`hasServerDirectedWait`), not one class.

**`RateLimitError` recovery is derived, not fixed.** The protection
middleware's `Retry-After` is measured and uncapped (seconds for a per-minute
bucket, up to 3600s for an hourly one). Within `MAX_AUTO_RETRY_WAIT_MS` (120s,
`types.ts`) recovery is `auto_retry_with_delay` and `resilientOperation` waits
the window out in full; past it, `manual_retry` — the quota provably has not
freed, so an automatic attempt only spends bounded attempts. 120s is derived:
`maxAttempts: 3` gave two waits of at most 60s, so every recovery that used to
happen automatically still does; lowering it hands the user a retry the client
used to perform. **Never clamp the wait and retry anyway** (fm#985 item 9).
`userAction` is a static string rendered once, not a countdown, and a toast
`duration` is a real auto-dismiss timer — never hand it a window length.

`QuotaExhaustedError` is HTTP 402 / `x-error-code: QUOTA_EXHAUSTED` (the AI
provider is out of credits): no auto-retry, no retry button, the user's input is
preserved.

`DuplicateUploadNotice` is not a failure: category `notice`, recovery `none`,
an `info` toast that dismisses itself, is announced politely (`role="status"`),
gives way first when the toasts are full, and is logged at info, never error.
The upload hook shows it for uploads whose content the case already held
(`AttachmentResult.duplicate_of`). `duplicateUploads` (`lib/state/turn-items.ts`)
recognises the one match that is not that: a second copy within one submission
names a sibling's new `file_id`. A RESENT turn is not an exception: a file is
committed only with the turn that carried it, so a retry is a fresh upload and a
match on it is real (and the only signal that a file landed when a turn
committed but the client showed an error). A failed turn that carried
attachments names them (`unsentAttachmentsNotice`, `lib/state/unsent-attachments.ts`,
used by the failed-operation banner and the failed assistant bubble): they were
not added to the case, and Retry sends them again ("may not have been added" when no HTTP response arrived, or a 409 TURN_IN_PROGRESS outlasted the deadline, since the turn may have committed: `isAmbiguousFailure`). A match whose `duplicate_turn` equals the response's `turn_number` is an older server reporting the failed attempt, and is skipped. The text says what
matched by content, never that the original had the same name, and says
"nothing new" only of what matched. `duplicate_turn` is the message clock, so
the turn is printed through `investigationTurnFor` over COMMITTED rows, and left
out when none labels it.

**Reading an error body: always `errorBodyText`** (`lib/errors/error-body.ts`).
The backend answers in two shapes — `{ detail }` from every FastAPI handler, and
`{ error, message, retry_after }` with **no `detail`** from the protection
middleware (429, 409/503 dedup). `errorData.detail || '<fallback>'` silently
discards the server's text on exactly the responses where it says the most
(fm#994); `src/test/lib/errors/error-body.test.ts` fails if a new one appears.
`errorBodyText` returns a string or nothing, never an array — a 422 puts field
errors in `detail`, which `ErrorClassifier.extractFieldErrors` reads. When you
throw from a raw `fetch`, **carry `status` and `retryAfter`** or a 429 becomes an
`UnknownError` and the wait is lost (see `lib/session/client-session-manager.ts`).
On a 429 the chat and toast render `RateLimitError.userMessage`; the server's
diagnostic text goes to the failed-operations banner, `error.message` and logs.

## Optimistic ids (`lib/optimistic/`, `lib/utils/data-integrity.ts`)

Optimistic ids start with `opt_`; real ids never do. The case list is real-only
(`sanitizeBackendCases`, `validateStateIntegrity`): a transient `opt_case_*`
exists only while a lazy case-create is in flight, is set as the active-case id,
and is reconciled to the real id via `idMappingManager`. If the create fails the
optimistic active-case id is rolled back. Both paths' lazy creates go through
`lib/state/lazy-case.ts` (#334): the create claims a fresh `opt_case_*` as the
active id when it starts, and its completion reconciles the id everywhere but
moves the active pointer and row to the real case (or rolls a failure back) only
while the active case is still THAT id. A user who opened another case, or
another new chat, meanwhile stays there; the new case reaches the sidebar
through `reloadDrivenCaseList` whether or not its turn commits.
**The create's key** (faultmaven#3227, `createLazyCase`) belongs to the new
chat, not to the send. There is one current new chat, with one
`Idempotency-Key` per path (the bodies differ and the server fingerprints
them); a create works on the chat it started in, however late it ends. The key
survives every failure, an unreadable 2xx included, so a resend replays the case
the first create may have made; only `IDEMPOTENCY_KEY_REUSE` drops it, on that
path. The chat and its keys end when the user or a host starts a new one
(`startNewChat`), a case is opened (`handleCaseSelect`, except the chat's own
pending `opt_case_*`), a create of it succeeds, or the session changes. A failed
create reopens the SAME chat: never end one on `hasUnsavedNewChat` or a null
active case. Limits: a resend over an hour after the create committed, or after
one of the server's own exceptions (core `api/middleware/idempotency.py`), makes
a second case; a side panel closed and opened again has lost its keys; a message
create that committed, then an upload, leaves one empty case; a create whose 2xx
is always unreadable repeats until another chat starts or a case is opened; and
if the case is used from another tab before this one resends, the resend lands
in it. The composer's
typed and staged input belongs to a case (#339): `UnifiedInputBar` resets when
another case opens, except where `isSameComposerCase`
(`lib/state/composer-case.ts`) says it is the same case: an optimistic id
reconciled to its real id, or the lazy case its OWN send claimed (heard through
`onLazyCaseClaimed` while that send is in flight), or that claim rolled back.
Never widen this to "a send is in flight": the user can open another case
meanwhile, and input a refused turn kept (#318) would follow them there.
From a new chat's first send to its answer `activeCaseId` or `hasUnsavedNewChat`
is always set: with neither, the panel unmounts the composer and its input is lost.
Whether unsent input is still in the message box is the composer's own answer
(`InputKept`, passed with its send and asked as the notice is made): never infer
it from the active case.
Both submit paths resolve a stale
`opt_case_*` (via the mapping, or a fresh real case) before POSTing a turn. Only
**case** ids are swapped; a message keeps its `opt_msg_*` id until the delta
fetch reconciles it (below), or until its turn's response finds the server's
copy already merged (`applyTurnResponse`, below). Pending operations carry `retryFn`/`rollbackFn`.

## Transcript rows (`lib/state/message-kind.ts`, `cases-slice.handleCaseSelect`)

`GET /cases/{id}/messages` serves roles `user` / `assistant` / `system`. The
delta mapper maps each row to exactly one slot on `OptimisticConversationItem`
by `messageKind`: `user` → `question` (right bubble), `assistant` → `response`
(left card), everything else → `notice` (full-width quiet row labelled
**System**). **`notice` is the default arm, not an equality test on `'system'`**,
and `messageKind` takes `string` rather than the generated `role` union: a role
added later must never be presented as something a participant said. `system`
is the channel the backend reports background work on (runbook conversion
outcome, `RunbookCreator._run_runbook_conversion` in
`milestone_engine/runbook_creation.py`); those strings live in the backend and
have been reworded before — cite the function, do not quote them.

**A `question` renders through `UserText`, never as markdown and never through
`InlineSourcesRenderer`.** Users paste logs and YAML: markdown turns `# cat x`
into a heading and `__init__` into bold, and `cleanResponseText` turns `[ERROR]`
into a redaction badge. Text is shown as typed; only fences and inline code are
set as code (`lib/utils/user-text.ts`). The Dashboard's Transcript tab reaches
the same component through `user-text.ts`.

Invariants when touching the mapper:

1. **No committed row may render nothing.** `notice` gives every role a slot,
   and a blank-content filter skips empty/whitespace rows (reachable:
   `QueryRequest.query` is `min_length=1`). Positions are counted before it, so
   the rows after a skipped one keep theirs.
2. **A notice carries `turn_number` but never displays it.** The claim is
   suppressed in `ChatWindow`
   (`formatTimestampWithTurn` is called without the turn).
3. **Two turn counters, not interchangeable** (#251, contract 3.5.0).
   `turn_number` / `current_turn` is the MESSAGE clock and advances on asides;
   `investigation_turn` is investigation progress and is what "Turn N" prints,
   via `displayedTurn` (`lib/state/turn-label.ts`, falls back to the clock for
   a server older than 3.5.0). **The clock is what addresses a turn**: `data-turn`
   and `scrollToTurn` stay on it because they are fed `uploaded_at_turn`; label
   and anchor differ on purpose. Evidence and file surfaces name a turn they do
   not render, so they take a `turnLabel` resolver threaded `ChatWindow` →
   `EnhancedCaseHeader` → `CaseDetails` → `EvidenceDetailsModal`, backed by
   `investigationTurnFor`. **That threading is superseded by contract 3.7.0**
   (faultmaven#1391), which puts `investigation_turn` on the evidence and file
   rows themselves; the resolver returns `undefined` once the conversation is
   trimmed past the row, where the served field always answers. It stays only
   until those surfaces read the field (and for rows from a server below
   3.7.0). On `undefined` they print no turn rather than the other counter.
   Adopting `TurnResponse.investigation_turn` onto a submitted row is gated on
   `serverSuppliesInvestigationTurn`.

**Where a row stands** (faultmaven#3689). A row read from the server keeps its
index there as `position`, in the store and in storage; a committed row without
one is an answered turn of the user's own that was not read back yet, whatever
its id, or a row stored before this: the next read normally gives it one. Never infer either from how many rows are held or from their turn
numbers: a turn answered before a page lands is held without what precedes it.
`fetchConversationDelta` reads from the highest position held, that row
included, so after an own turn the next opening reads the turn back, and the
text of the question is then the server's. An answer whose first row is not held
at that position is not written: rows went under the request (`forgetArchived`,
the hydrate of a second mount), or the server has a row in front (it orders by
time, and a question has the time it was asked at). The conversation is then
read once from 0, which is always written, but for what stands before the first
positioned row held: a copy cut for length stays cut, in whatever order the
hydrate and the answer come (a host's `initialCase` is asked for before the
hydrate). A copy with no positioned row, as builds before this stored it, does
not say whether it was cut. It is taken as cut where the cap would cut the whole
conversation behind its first row; else its missing head is put back.
`inServerOrder`
(`lib/state/server-order.ts`) is the one order, for the merge and for a turn's
reply: positions ascending, own answered turns not read back, what is on its way. An
own row whose turn was read, but which no copy could be told to be, stands in
front of the server's answer to that turn, so the last answer (whose buttons
work) stays the server's; with no such answer, in front of the
next turn. Any other row the server never took stays behind the committed row
before it, and with none before it in front of the whole conversation (a question
that failed before the messages landed, with nothing stored).

**Message-id reconciliation** (`lib/state/reconcile-message-ids.ts`, #213): an
incoming backend row matching a local committed row still carrying an `opt_` id
on **turn number AND slot** adopts that row's identity instead of appending a
duplicate. Of several candidates, on either side, the one with the row's very
text is taken; with none, nothing is adopted and the duplicate stays. **Slot matching is
load-bearing** — a notice shares a turn with the exchange it landed during but
never its slot. A committed turn takes the backend `turn_number` for the
**user** row too, not a `highestTurn + 1` prediction.

**Committing a turn** (`lib/state/turn-items.ts`, #305). Both turn paths
(`useMessageSubmission`, `useDataUpload`) turn a `TurnResponse` into rows
through `applyTurnResponse` and nothing else. The rows are typed, never cast
(`as OptimisticConversationItem` is what let `sources` reach neither path until
#298); `src/test/lib/state/turn-items.test.ts` fails if a hook grows its own
mapping. `suggestionFromResponse` narrows each suggestion: a `type` this build
does not know becomes `UNRECOGNIZED` (plain text, never clickable). A
suggestion's `intent` is kept **whole** and sent back verbatim on click: core
routes on keys and intent types this client does not declare (an offer key,
`file_reclassification`'s `file_id`, `save_chat_data`'s `offer_id`), so it is
never rebuilt from known fields or checked against `IntentType`. An EVIDENCE
carrying `prefill` (contract 13.3.0, #328; `""` included) is the **data-box
action** (`opensDataBox`): a click opens the composer's textpad holding it,
`body` as its placeholder, through `ComposerHandle.openDataBox`
(`ChatInterface` holds the ref), and sends nothing. Recognised by the field,
never by label; it is added after what the textpad holds, never in place of
it (already held = the same whole lines, `holdsBlock`, never a substring), and
is not offered where the composer takes no data (read-only, closed). It opens
exactly when the Paste button is enabled (`canOpenTextpad`): while a turn or a
capture is in flight the composer reports busy (`onBusyChange`) and the card is
a disabled button, since a landing turn clears the textpad. Its accessible name
says it opens Paste data, so it never reads like the sending DECIDE beside it.

**A turn's `case_state` belongs to its case** (#321). The user can open another
case while a turn is in flight, so both paths apply it through
`applyTurnCaseState` (`lib/state/turn-case-state.ts`), which writes it only onto
an open row that is the turn's case (by id, or the optimistic id the mapping
resolves to it). When the turn's case is no longer open, nothing open changes.
The sidebar is then re-read once: by the transition effect when the open case
changed state, otherwise by `applyTurnCaseState` through `reloadDrivenCaseList`
(the slot dropped FIRST: a bare `triggerRefreshSessions` is served the cached
page, so a title the server gave the case while answering never arrived, #333).
A turn committed without a servable reply (`IDEMPOTENCY_REPLAY_UNAVAILABLE`) has
no `case_state`: `applyUnrepliedTurn` reads the case row back
(`refreshActiveCase`, identity-guarded) for it and re-reads the list the same
one way.
The active-case pointer is set when a turn is SENT, never when it lands.

**Cache schema.** `CONVERSATION_CACHE_VERSION` (`lib/state/stored-state.ts`) stamps the
stored `conversations`, and on a mismatch the reader leaves them out and writes nothing
(no message is lost: committed ones live on the backend; titles, pins and
id-mappings are untouched. The suggestions of the user's own answers (each of
them is drawn, and the last one's are clickable) and the chips of the user's own
files are lost for good: `/messages` carries neither). **Bump it whenever a change alters which backend rows reach the
store, or which fields a row read from the backend carries** — the delta fetch
reads from the last row held, so it goes back neither for a row that an older
build dropped nor for a new field (v4 `investigation_turn`, v5 `sources`).
A row without a `position` needs no bump: the read then starts at 0 and gives it one.

**A copy merged while the turn was in flight** (faultmaven#1888). The
reconciliation skips in-flight rows, so a delta fetch during a keyed turn's wait
(panel reopened, case switched back) appends the server's copy beside the
loading pair. `applyTurnResponse` drops that copy and gives the pair its
identity, matching on the RESPONSE's `turn_number` (never the prediction) and
slot. Two guards: a row present when the turn was first sent
(`TurnRowIds.presentAtSend`) is never the copy, and both slots must have one
candidate, or one with the very text (a turn commits atomically, #1882), or
nothing changes.
`POST /cases` with an `initial_message` stamps that row turn 1 while
`current_turn` stays 0, so the first turn also commits as turn 1.

**Delivery.** `getCaseConversation` has one call site, `fetchConversationDelta`
(called by `handleCaseSelect`, by `reloadCommittedTurn` after
`IDEMPOTENCY_REPLAY_UNAVAILABLE`, and by `readCaseBack` after an undo), so a
notice is seen only when the case is re-opened. It resolves whether its merge
landed; a call that replaces rows, or follows an undo, chains a fresh fetch after one in flight instead of skipping (the one in flight
may predate the commit). Live push needs a structured
"background job started" marker on the turn response (none exists; no
SSE/WebSocket). Re-running the delta merge after each turn has been unblocked
since #213 but is not built.

The Dashboard classifies the same rows in `lib/cases/messageAttribution.ts` —
a parallel copy, not shared code. Change one, look at the other.

## Persistence (`lib/state/store.ts`)

The store persists via a debounced subscribe, as **one value that names its account**
(`STORED_STATE_KEY`, `lib/state/stored-state.ts`): conversations and their schema
version, titles and their sources, pins, id mappings. A save replaces the whole of it
(`saveStoredState`); `changeStoredState(userId, change)` is the one way to change part of
it, in one turn of the storage lock; `readStoredState(userId)` gives only that account's.
The keys older builds used are never read, and are removed after the hydrate. Two rules:

1. **Committed conversation data only.** `memoryManager.sanitizeAndCapForPersistence()`
   drops transient items (`optimistic` / `loading` / `failed` / `error`; see
   `isCommittedMessage`) and empty conversations, so a reload never rehydrates a
   stuck spinner or a turn that would duplicate on delta fetch.
2. **`pendingOperations` is never persisted** — its closures cannot survive
   JSON; `pendingOpsManager` is the in-session source of truth.

**A case that is deleted, or found gone, is forgotten** (`forgetStoredCase`,
`lib/state/forget-case.ts`; exported for a host that deletes one itself): it alone leaves
the stored state, the last-open pointer and the cached list, under every id it had, and the
page's memory. Nothing else is written by it: the stored state is changed under the lock, for that
case alone, and its leaving the memory starts no save (`changeUnsaved`, `store.ts`), which would put this
page's whole memory over what another page stored. A save that waited its second already still
comes, without the case. Only a DELETION is remembered (`deletedCases`, for the page's life and for any account):
each later save leaves it out, so an answer that lands later stores nothing. A case found gone
can come back and is then stored like any other; messages asked for before it was found gone can
land after it and are stored too. One found gone while the page's first read of the storage is
under way comes back with that read, and the next save stores it, until it is found gone again.
Found gone here means a 404 labelled `CASE_NOT_FOUND`: on an unlabelled one, which a proxy sends
too, the conversation, title, pin and id mappings stay. On either 404, and after the package's own
delete, the whole cached list is dropped and read again; if the case was the open one, a 404
removes the last-open pointer whichever case it names, and a delete moves it to the next case, where one is opened. A new
stored value that says something of a case is added there. Another open page that still holds
the case can save it again until it finds it gone.

Growth is bounded by capping the number of conversations and the messages within
each to recent turns. That is safe because the rows that are kept keep their
`position`: the delta fetch leaves out what stands before the first one. `capConversationToRecentTurns` snaps the cut to a turn boundary.

## Case titles

`CreateCaseRequest.title` is `string | null` — `null` makes the backend generate
the placeholder `Case-YYMMDD-N` (`isPlaceholderCaseTitle` also accepts the
older `Case-MMDD-N` form); a string is explicit. Rename is
`PUT /api/v1/cases/{id}`; LLM generation is `POST /api/v1/cases/{id}/title`.
What renders is resolved by `selectCaseTitle` (`lib/state/case-title.ts`):
store `conversationTitles[caseId]` **unless it is a placeholder** > backend
`UserCase.title` > fallback. A placeholder in the store yields to the backend
because older builds seeded the store with whatever the backend last reported,
pinning the placeholder ahead of the real title written later (fm#1069). The
store is written synchronously on rename/generate and rolled back if the PUT
fails; every title read goes through this one selector.

## Case status (`lib/api/services/case-service.ts`)

States: `inquiry`, `investigating`, `resolved` (terminal), `closed` (terminal).
`getValidActions(status)` returns what the status menu may offer; `getValidTransitions`,
`getStatusChangeMessage` and `isTerminalStatus` are deprecated aliases of
`getValidActions`, `getCaseActionMessage` and `isDisposition`.

**Only `closed` is ever selectable** (`inquiry` → `closed`, `investigating` →
`closed`); `investigating` is refused by every backend since fm#1608 and
`resolved` since contract 9.0.0. The client still gates the
Close control on `disposition_eligibility.closed === 'ready'` and on nothing
else; any other verdict leaves the menu **empty**. What each verdict means is
published by the API and vendored, at the pinned `ref`, in
`types/contract-vocabularies.json` (`CloseEligibility`, `ResolveEligibility`,
`SelectableNextState`); it is not restated here. Tests hold the client's
verdict handling to the published values.

- `inquiry → investigating` is earned by a confirmed problem statement (Gate 1).
- `investigating → resolved` is earned by a confirmed root-cause elimination;
  the agent offers it through the confirm/decline pair, or the user says so in
  conversation. **Resolving is something the user says, not clicks.**
  `disposition_eligibility.resolved` is FaultMaven's readiness verdict, not an
  affordance.

**Post-terminal card** (`shared/ui/components/ResolutionActionsCard.tsx`) is a
status banner, not navigation: "Case Resolved" with root cause and stats, or
"Case Closed" with the server's `outcome.closure.short_label`. Every closure
label is the server's, read verbatim from the case's outcome record
(`UserCase.outcome.closure`, #2615; every `CaseDetail` response carries
`outcome`, which the copilot reads from `GET /cases/{id}`, and a `CaseSummary`
row never does): the
CLOSED pill reads "Closed - {title}", and the CaseDetails Closure row shows
`title`, then `statement`, then the reason's published meaning
(`closureMeaningFor`, from `types/contract-vocabularies.json`). No copilot
source maps a closure reason to text; `reason` only branches or keys that
meaning. Without `outcome.closure.title` (a list row, a core before 16.12.0, a
case with no record) the pill reads a bare "Closed" and the card and row show
no label.
**No Dashboard link**: closure and resolution summaries are rendered inline in
the chat reply at generation time, so a card linking to the Dashboard's Report
tab for a summary already visible above is noise. Runbooks are user-requested
(the agent offers them as suggestions on terminal Q&A turns).

## The case driver (ADR-020, faultmaven#1898)

A case has a **creator** (`user_id` on the wire, `UserCase.owner_id`) and one
**driver** (`UserCase.driver_id`, always the EFFECTIVE driver on a served row).
Every reader views a case; only the driver writes it (turns, uploads, title,
close, reports); delete is the creator's.

- **The sidebar lists the cases its user drives**: `ConversationsList` asks for
  `SIDEBAR_CASE_LIST_QUERY` (`access=write`, first page). The filter is that
  query's, never `getUserCases`' default: `reconcileActiveCaseState` runs in
  both hosts and must find the open case among every case the user can READ.
- **The single-slot list cache holds that one query.** `getUserCases`'
  `isSidebarList` reads the issued URL and admits only `access=write` + the
  default page, so reconcile's unfiltered read neither fills the slot nor is
  served from it. It names its `owner`: any other account's is a miss, and a page
  that has claimed for nobody writes none. Changing the query or the cached row shape bumps
  `CASE_CACHE_VERSION` (`lib/cache/case-cache.ts`). Every writer captures the
  cache's **generation** when it starts (a list fetch as its request goes out,
  an optimistic edit before its read); `invalidateCache` moves it, and
  `setCachedCases` refuses a write captured before the move — a sidebar fetch
  in flight across an invalidation cannot refill the slot with its older page.
  The slot's `timestamp` is when its page was **fetched**, and the 5-minute
  TTL runs from it: only `setCachedCases` (a fresh page) stamps now; a local
  edit (`updateOptimisticCase`, for a rename or a generated title) keeps it,
  so editing rows never extends how long the page's membership is served
  (#325). Every operation on the slot runs through one in-manager queue, so an
  edit's read and write are adjacent and a fresh page cannot land between
  them (#330); never enter the queue from inside it. `createCase` only
  invalidates: an optimistic add could only duplicate the row on a page
  fetched since. **Sign-out fences the slot**: `signOutLocally` and the
  extension's `clearAuthState` call `fence()`, which moves the generation
  synchronously and queues the removal without awaiting it. The generation is
  the fence, so a fetch in flight for the departing user cannot refill the
  slot after the purge, and a storage call that never settles cannot hold a
  teardown back from its broadcast.
- **Rows**: every row came from `access=write` (or its slot), so the user
  drives it: no "Shared" mark, rename and title generation always offered;
  delete only where `isCreatedBy(row, viewer)`.
- **A failed refresh keeps the list** (#386): `loadCases` never empties it. A
  429 says when to refresh again; any other failure says "Couldn't refresh the
  list.", whatever the browser's network text. Every list error is shown (no
  text is hidden), and "No cases yet" waits until a list has been stored once.
  Beside "Couldn't refresh the list." a **Retry** loads the list again (#388);
  **Dismiss** shows only once a list has been stored, since before that the
  error is all the sidebar holds. The list's error and an action's message (a
  failed delete) are separate state, shown together, message first.
- **A failed or refused delete keeps its row**: the row comes back in its place
  (a refusal before its reload; any other failure after a reload that did not
  store the list), but never over a server list stored since the delete began.
  `deleteCase` drops the cached list page whatever its answer, so that reload
  reads the server: a delete whose answer was lost may have committed. Every
  case write does on failure (`caseWrite`: delete, rename, title generation),
  through `discard`, which does not wait on storage, so a storage call that
  never settles cannot hold the failure back.
  The failure's message shows, followed by the list's error when the reload
  failed; after 5 s the message goes and the list's error, if any, stays.
- **Who is looking** is `currentUser` in the store, in every host: the panel
  records its `session.user` as it mounts (`recordSignedInUser`), renders nothing
  until the stored data is that user's, and never records a session its host
  reported ended. It does not reload.
- **Whose the stored data is** stands beside it: `DATA_OWNER_KEY`
  (`lib/owned-storage.ts`), the one definition, outside the key index, so a
  sign-out leaves it. `claimOwnedStorage(userId)` (`lib/stored-data.ts`) runs
  before the first read, for every session object a page is given, also when the
  store already holds that user (another tab may have changed the owner). It first
  asks the host who is signed in (`session.signedInUser()`), at the mount and at
  every retry: for anybody else it claims nothing, and the panel does what it does
  when `subscribeAuthState`, which it listens to before it claims, says so. Same
  owner: nothing is removed, and no write the store refuses keeps the panel from
  opening. Another, or none recorded: the owner becomes nobody (`NO_OWNER`),
  everything is removed by `removeStoredData`, which sign-out uses too, and read
  back as gone, and the new owner is written last. If that fails the panel shows
  *Try again*; it never mounts over data it could not remove.
  - That record decides who may write and when to remove, **never whose a value is**:
    another process's late write can land behind a claim (and replace a value: the
    header of `lib/owned-storage.ts` says what that costs). So **every stored value
    that holds an account's content names that account inside itself, and its reader
    takes only its own**: the state, the open case (`CURRENT_CASE_KEY`,
    `{ owner, caseId }`, written by `cases-slice.ts` alone) and the case list's slot.
    Its owner is the account it was asked for, the writer's.
  - From its claim on, a page writes through `ownedStorage` only while the stored
    owner is its own; a refused write is dropped. Sign-out's removal leaves the
    store alone when the owner is another account by then; what the page holds in
    memory, the answers in `queryClient` too, is reset by every sign-out, whoever
    owns the store. A new field of the
    store that holds something of an account is reset in `signOutLocally` (a test
    lists the fields that stay). A context that never claims (the background
    worker, the options page) writes unchecked by owner, but under the same lock:
    the key index is read again for every write, never from a copy. Code that runs
    before the claim names its account (`ownedStorage.set(items, userId)`, `changeStoredState`).
  - Claim, fenced write and removal take one Web Lock (`exclusively`). It is the
    innermost: **nothing inside it takes a lock or calls `ownedStorage`**, which
    would wait for the lock its caller holds. Use the store you were given.
  - A closing page starts its save and does not wait. What is stored may be behind
    what the page shows, by the change that was not saved. While the store is full,
    saves fail, and what changed meanwhile lasts until the panel closes, or has read
    after it opened again.
  - A rename and a pin are saved at once (`saveNow`), not after a second: a page that
    closes before the lock is granted still loses them. Before the page has read what
    is stored, `saveNow` does nothing: it would put less over it.
  - Hydrate through `hydrateStore`, which is no change to save; nor is a sign-out's
    reset. A panel mounted again on its page starts its save before it claims and reads
    after it; a change made meanwhile is saved first too, and read again. What the
    first mount reads replaces a pin or a rename made in that moment.
  - A write into the store after an `await` checks the epoch taken before it, also
    where only the component that asked is gone: store actions outlive it. So does
    every request, last thing before it goes out, the first time or again (see
    "Requests"): the transport is by then the next account's.
  - A host says a sign-out with `accountSignedOut(userId)` (`index.ts`): with no
    panel mounted nobody hears `subscribeAuthState`. It is ignored only while
    another account is the page's present one.
  - The same user said again by `subscribeAuthState` reloads nothing, while the
    panel waits for its claim or once it is open. After a `null` it does.
  - State in memory that outlives a session goes by the session epoch, as
    `inFlightDeltaFetches` does.
- **Read-only open case** (`lib/cases/driver.ts`): the extension host's
  `useActiveCaseDrivenByOther` (`src/extension/useActiveCaseDriver.ts`)
  passes `readOnly={isDrivenByOther(activeCase, currentUser.id)}`; unknown (a
  placeholder, a locally minted case) is writable.
- **A case the user stops driving leaves the sidebar** through one sequence,
  `reloadDrivenCaseList` (`lib/state/case-list-reload.ts`): drop the slot,
  THEN reload the list, epoch-guarded. Its callers:
  - the extension host (`src/extension/useActiveCaseDriver.ts`), when the
    open case turns driven-by-other for a case id — this covers a case
    reassigned while not open (clicked from its cached row) and one reassigned
    during a turn (the 409 refresh). Fires once per flip; the reload changes
    neither the open case nor its driver;
  - the 403 backstop (`lib/state/write-refused.ts`), which reads the refused
    case back and, if another account drives it, marks it denied — needed
    when the user opened another case before the read landed. A fresh row
    naming the viewer as driver retires the denial (handed back), under both
    the optimistic and the real id;
  - a committed turn the transition effect does not already re-read the list
    for, and a turn that committed without a reply (`lib/state/turn-case-state.ts`);
  - a lazy case-create's completion (`lib/state/lazy-case.ts`), so the new case
    is listed even when the user opened another meanwhile;
  - both turn hooks, on a turn refused while a delete of its case runs
    (`CASE_DELETE_IN_PROGRESS`);
  - `refreshActiveCase`, when the case answers 404 (#384): gone needs no host
    to judge it.
  Whether the user still drives a case is never judged in `refreshActiveCase`,
  which also runs in the Dashboard. The Dashboard host passes its own
  `initialCase.readOnly` and never mounts the sidebar.
- **Redacted sources** (contract 13.1.0): a `knowledge_base` source with
  `metadata.access === 'restricted'` (`isRestrictedSource`,
  `lib/state/turn-sources.ts`) is a runbook this viewer may not open; it renders
  as "A runbook you don't have access to" — no "Source N", link, preview or
  score — and still counts toward "Sources: N runbooks". Its trigger is
  stripped with the rest, so the card lists it in a group of its own. Its
  `metadata.runbook` (contract 16.2.0, `restrictedRunbookKey`) numbers the
  hidden runbooks within that one list: entries sharing it are counted and
  listed once; an entry without a valid one (an older core) counts as its own.
- **A reply's sources** (`InlineSourcesRenderer`): the runbook sections the reply
  used, and those found for a question about the knowledge base. The card groups
  them by `metadata.trigger` — `question`, then `kb_qa`, then what was found for
  the case (`symptom`, `root_cause` on older turns, and any unknown trigger) — as labelled groups (not headings), labels shown only when more
  than one group is present. It counts runbooks by one identity
  (`runbookIdentity`): a visible entry by its `document_id` (a runbook can
  give several sections), a hidden one by its `metadata.runbook` (one per entry
  without a valid one). Each excerpt renders as markdown with headings
  demoted to bold lines, absolute http(s) links opened in a new tab (a
  followed link would replace the side panel or the Dashboard page), relative
  links as text, and no images.
