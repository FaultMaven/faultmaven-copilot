# src/extension/auth — the credential chain

This directory owns sign-in, token storage, refresh and teardown for the
extension host. The shared UI (`packages/copilot-ui`) never sees a refresh token;
it asks the host for an access token through `HostSession.accessToken()`, which
`src/extension/host/session-credential.ts` answers from here.

## Authentication modes

Auto-detected from `GET /api/v1/auth/config` (`auth-config.ts`, cached; the cache
is cleared when the configured endpoints change).

- **`local`** — username/password against `POST /api/v1/auth/login` /
  `/register` (`local-auth-client.ts`). Refresh is `POST /api/v1/auth/refresh`
  with `{ refresh_token }` → `{ access_token, token_type, expires_in, refresh_token }`
  (rotated; **no** `refresh_expires_in`). `/oauth/token` is **not mounted** in
  local mode — refreshing there 404s and forces a re-login, so never hardcode it.
- **`oauth`** — PKCE via the Dashboard (`dashboard-oauth.ts`). The extension
  calls `identity.launchWebAuthFlow`, which opens the Dashboard's
  `/auth/authorize` page in a browser-owned window and settles **only** on a
  real navigation to the browser-derived redirect URI
  (`https://<id>.chromiumapp.org/` on Chromium; on Firefox a host derived from
  the add-on id, `https://<hash>.extensions.allizom.org/`) — which is why the Dashboard's approve path must navigate rather
  than rewrite the address bar. There is no tab watcher; the browser closes the
  window itself. The code is exchanged at `POST /api/v1/auth/oauth/token`, and
  refresh is the RFC 6749 refresh grant on the same endpoint (includes
  `refresh_expires_in`). `state` is still verified against the value this flow
  minted: `launchWebAuthFlow` proves the redirect reached *this* extension, not
  which request produced it.
- **Dashboard-bridge sessions** (`background.ts` `handleStoreAuth`, fed by
  `auth-bridge.content.ts`) persist every TokenManager key — including
  `refresh_token` — from the Dashboard's `fm_auth_state` payload, not just the
  composite `authState`; otherwise a bridge session has no refresh material and
  silently logs out at access-token expiry.

`TokenManager.performRefreshOnce` picks the refresh endpoint from the cached
auth config. `refresh_expires_in` is OAuth-only, so it is not part of the
well-formed-payload check; when absent, `refresh_expires_at` is removed (an
undefined refresh window means "refresh until the backend definitively rejects").

Cloud admits the OAuth redirect of the **published** extension id only. An
unpacked build takes an id derived from its directory, so it cannot sign in to
Cloud unless built with `FM_STORE_KEY` (`wxt.config.ts` `storeIdentity`).

## Storage keys

`storage-keys.ts` holds `AUTH_STATE_KEY` (`authState`, the composite identity
row), `CREDENTIAL_KEYS` (every credential key) and `isUsableTimestamp`. All three
credential writers — `handleStoreAuth`, the OAuth exchange, `LocalAuthClient.storeTokens`
— write through those lists and **omit** an unusable expiry rather than storing a
sentinel: one encoding of "unknown" (an absent key), with `AuthState.expires_at`
optional to match. A key a response cannot supply is **removed**, never left to
be inherited from the previous session (`storage.set` drops an undefined value
instead of clearing). A key added to the writers and forgotten in the teardown
stays at rest after a "full" logout — a partial teardown no test sees.

`subscribeExtensionAuthState` watches `authState`, whose disappearance is the
sign-out. Clearing credential keys without it ends a session unobservably. It
also watches the data owner (`DATA_OWNER_KEY`, the shared UI's, which a claim of
the stored data writes AFTER purging the previous user's; while it purges, the
owner is the empty string, which completes no sign-in). When the owner becomes the user the row
names, that user's sign-in is complete, and the panel re-scopes to it with no
broadcast needed. It checks once on subscribing too, so a sign-in that completed
before the panel subscribed (the startup gap) is not missed (#350). It never
reports on the row alone: the row lands before the purge, and re-scoping then
would hydrate the previous user's residue.

`readSignedInUser` does answer from the row alone. The panel asks it before it
claims the stored data (`session.signedInUser()`): in the startup gap the owner can
be the new user already, and a claim for the former one would remove their data. A
row of somebody else is enough to stop that claim, and the reload that follows
claims for them, so nobody's residue is read.

## Auth teardown — who DECIDES, who REPORTS, who ENDS

**One verdict.** `TokenManager.assess()` is the only code that rules on a
credential — applies `USABLE_TOKEN_MARGIN_MS`, rules on a missing expiry, weighs
refreshability — and it writes nothing. It returns `absent` / `usable` /
`refreshable` / `dead`; `getValidAccessToken` acts on it and `isAuthenticated`
reduces it to a boolean, so there is no second opinion. The order inside it
matters — refreshability is decided before an unmeasurable expiry is ruled on:

- Unmeasurable expiry + a refresh token → `refreshable`. The refresh writes a
  real `expires_at` and the state heals. Calling it `usable` means no refresh is
  ever attempted and the backend's 401 (with a bearer) becomes the *hard*
  teardown, destroying a refresh token that would have renewed the session.
- Unmeasurable expiry, nothing to refresh with → `usable`. The backend can rule
  and a 401 converges; calling it dead destroys a session that may be fine.
- A closed refresh window is **not** death. It only stops a proactive refresh;
  once the access token's life is spent, a refresh token we still hold is
  presented anyway and the backend rules. Deciding locally turned a window that
  lapsed while the backend was merely *down* into a `dead` on every later read.
  **`dead` means only: nothing to present, and nothing to present it with.**

**TokenManager reports; it never ends a session.** `getValidAccessToken()`
answers a token, or `null` meaning *nothing usable right now* (nothing
stored: signed out; a credential kept: transient, a later call retries), or
throws `SessionEndedError`
(`session-ended-error.ts`), which extends the package's `AuthenticationError`.
That inheritance is the contract: `getAuthHeaders` propagates it (as it does
`SessionSwitchedError` and `CredentialUnavailableError`) and swallows every
other throw into a header-less request, so a dead session is never
sent header-less — the request is not sent and the caller
gets an error whose recovery is a sign-in prompt. A plain throw means signed out;
a host throws `CredentialUnavailableError` for anything transient.
The act-site reads `null` beside the stored credential (`peekCredential`,
faultmaven#1460). None stored is signed out: a plain throw, so the request goes
out header-less and its 401 is `AuthenticationError`, keeping the stored
session and minting nothing (faultmaven#2167; the session mint itself is never
sent header-less). One KEPT through a failed
refresh throws `CredentialUnavailableError`: nothing is sent, and the panel
shows a connection problem, never "Sign in first". So does a storage read that
FAILS in either call: TokenManager throws nothing else but its verdict, and a
failed read is not a read that the session is gone.

**A request carries the user it was built for (copilot#350).** The credential
read for a request is `readSessionAccessToken(forUserId)`, called by the
extension's transport with `HostSession.user.id`. It hands out the token only
if the `user` stored beside it, read in the same storage read
(`TokenManager.getValidCredential`), is that user. Otherwise it throws the
package's `SessionSwitchedError`, which `getAuthHeaders` propagates, so nothing
is sent and nothing is torn down. Another user's sign-in lands in storage some
milliseconds before the panel hears its broadcast and reloads (7–58 ms measured
on the bridge path). A `POST /cases` built for the previous user in that window
would otherwise create their content in the new user's account. A stored
credential naming no user is refused to a panel that has one (unknown is never
the same user). `forUserId === null` compares nothing. A refusal is not a
verdict: TokenManager still only reports, and the act-site ends nothing. The
extension's transport asks `HostSession.accessToken()`, the one path the
HostAdapter contract names, and `ExtensionApp` answers it with
`readSessionAccessToken(currentUser.id)`. **Sign-out carries its user too:**
`logoutAuth(forUserId)` checks the owner of the credential it would send (one
read: `getValidCredential`, else `peekCredential`). If the owner is KNOWN and is
someone else, it sends nothing, tears down nothing, broadcasts and revokes
nothing, and returns `sessionSwitched`; `ExtensionApp` then re-scopes the panel
to the completed sign-in rather than signing anyone out. Its teardown is judged
against that credential, so another user signing in during the POST is left
alone. An unknown owner does not block a sign-out the user asked for.

**`readSessionAccessToken()` (`../host/session-credential.ts`) is the one place
that acts**, catching `SessionEndedError` and calling `clearAllAuthData()` —
JUDGED against the error's `judgedAccessToken` and `judgedUserId` (the `user`
stored with the chain). If the SAME user's session now holds a newer credential
(`'superseded'`), the request is answered once from it; if ANOTHER user's
session replaced it (`'replaced'`), that session is left alone and the verdict
surfaces — never a retry with someone else's bearer. A second verdict is not
retried. Its sibling `endSessionOnRejectedCredential()` answers a hard 401: the
extension's transport hands it the bearer the rejected request carried
(`ApiTransport.onUnauthorized(rejectedBearer)`) and the user the panel built
the request for (`HostSession.user.id`). Only `'superseded'` answers
`'refreshed'` (the client retries once, the epoch does not move); `'replaced'`
and `'ended'` answer `'ended'`. Identity is compared by `user_id`, the stored
side read from the `authState` row (falling back to the `user` key); an unknown
identity is never the same user. It is a module rather than inline in
`ExtensionApp` because two test harnesses model this contract and inline copies
drifted; all three import the same function.
`getValidAccessToken` has exactly two callers — the act-site (through its
`getValidCredential` form), and `logoutAuth`,
which deliberately **swallows** the verdict so its own POST can never tear the
session down. `background.ts` uses `fetchWithTimeout` directly and has no path
to cover.

**A transient outage never ends a session.** The refresh ladder can burn ~48s,
enough to carry a short refresh window past its end; a `dead` reached only
because the clock moved while the backend was down returns `null` (tokens
preserved) rather than throwing. Revocation arrives as `SessionEndedError` from
the attempt itself.

**Compare-and-swap on `refresh_token` before acting on any refresh verdict**, on
the rejection path *and* the success path: a sign-in landing mid-refresh rotates
the chain, and the success path would otherwise stamp the pre-flight snapshot's
`session_id` / `user` / `authState.user` over storage the new sign-in just
re-seeded. On the success path the check and the write run inside the
**session-write lock**, so a sign-in lands wholly before the check or wholly
after the write — and so does a sign-out, which takes the same lock, so a
refresh can no longer put a signed-out user's credentials back (copilot#346).
The rejection path writes nothing; its verdict reaches the act-site as a
`SessionEndedError` carrying the access token it judged.

**Reads never destroy.** `getAuthState()` / `isAuthenticated()` /
`getCurrentUser()` answer a question and nothing else. Repair is
`authManager.reconcileSession()`, explicit and run once at panel startup: it
clears a row with no live credential behind it, a row with no `user`
(copilot#185), and credentials with no row. It looks (one snapshot of the row
and the credential keys) and acts **inside the session-write lock**. Outside
it, a sign-in landing between the look and the act was swept as an orphan, and
the user who had just signed in saw the sign-in screen (copilot#342). It asks
`tokenManager.isAuthenticated()` **directly**, not through `getAuthState()`,
which folds "the read threw" into the same `null` as "no live session" —
reconciling on that conflation turns a transient storage error into an
irreversible sign-out. It returns the state it validated; `userFromAuthState()`
maps it so startup reads storage once.

### The three clearing functions

- `authManager.clearAllAuthData(judged?)` — **the teardown**: `authState`, the case
  cache (`caseCacheManager.fence()`: fenced synchronously, removal queued and
  not awaited, so a wedged storage call cannot stall the teardown) and every
  credential key, both halves even if the first throws. Callers:
  `logoutAuth()`, options `handleSignOut()`, `LocalAuthClient.signOut()` (all
  unconditional), and the two act-sites, judged: `readSessionAccessToken` on a
  session verdict and `endSessionOnRejectedCredential` on a hard 401 (what
  `auth-verdict.ts handleAuthError()` delegates to through the transport; also behind
  `ExtensionApp`'s `HostSession.onUnauthorized`, unconditionally, since that
  signature carries no bearer).
  It runs inside the session-write lock with a **bounded wait**
  (`TEARDOWN_LOCK_WAIT_MS`, 2s; past it the teardown runs without the lock and
  logs a warning — a holder wedged on storage must not hold a sign-out back
  from its broadcast). With `judged`, it stands down when the stored access
  token is no longer the judged one, returning `'superseded'` when the stored
  row is the judged user's and `'replaced'` when it is anyone else's; without,
  it removes whatever is there (a deliberate sign-out) and returns `'ended'`.
  `reconcileSession` already holds the lock, so it calls the private
  `runTeardown` directly.
  It **single-flights and never rejects** — both are contracts. Single-flight
  is keyed by what is torn down, so a sign-out never joins a judged teardown
  that may stand down. The act-sites fire once per failing request, so a
  revoked credential would
  otherwise mean three teardowns and three sign-out notifications; and every
  caller does something load-bearing immediately afterwards (`logoutAuth` and
  `LocalAuthClient.signOut` broadcast `auth_state_changed`; `onUnauthorized` must
  return an `AuthOutcome` because `client.ts` awaits it unguarded and turns
  anything else into an `UnknownError`, so the sign-in prompt never appears).
- `authManager.clearAuthState()` — the **identity half**; one legitimate
  caller, `clearAllAuthData()`. Alone it leaves a live Bearer that TokenManager
  re-mints from. Treat as private.
- `tokenManager.clearTokens()` — credential keys only, **not** a teardown.

What `clearAllAuthData()` does **not** cover: persisted conversations, titles,
pinned cases and the resumable client id are purged by
`auth-slice.signOutLocally()` in the package, which needs a **mounted panel** to
observe the `authState` change (or a host that calls `accountSignedOut`; this one does not). With none mounted they stay until the next
sign-in (`enforceUserDataScope`) or panel, whose claim removes them unless they
are that same user's (`packages/copilot-ui/CLAUDE.md`, "Whose the stored data is").

### Logout

`logoutAuth(forUserId)` (`auth-service.ts`) does not use `authenticatedFetch`.
It asks `getValidCredential()` directly, swallows the verdict, falls back to
`peekCredential()`, checks the owner (above, #350), and POSTs
`/api/v1/auth/logout` by hand. Going through
`getAuthHeaders` would let a near-expiry proactive refresh's verdict reach the
act-site and tear the session down *mid-logout*, before the broadcast. Both
halves matter: a healthy near-expiry session refreshes so the account-wide
revocation is actually written, and a dead chain tears nothing down.

Order in the `finally`: read the refresh token → `clearAllAuthData()` (judged
when the caller named its user; `'replaced'` stops here, with no broadcast and no
revoke) → **broadcast** → revoke, and the revoke is **not awaited**. `ExtensionApp.signOut`
awaits `logoutAuth`, so awaiting a ~20s best-effort network call there stalls
the panel; and the teardown must never sit behind it, or a panel closed
mid-revoke leaves a "signed out" user holding live tokens at rest.

`POST /api/v1/auth/logout` revokes the **access** token. The **refresh** token is
revoked separately, in OAuth mode only, by a best-effort
`POST /api/v1/auth/oauth/revoke` (`token_type_hint: refresh_token`, RFC 7009),
skipped in local mode where it is not mounted. That call is **handed to the
background worker** (`revoke-refresh-token.ts`): an un-awaited fetch belongs to
the document that started it, and a user who signs out and closes the panel
would take it with them. `runtime.sendMessage` reaches extension pages and the
worker, never a content script, and the worker's `sender.id` gate is what makes
carrying the token in a payload safe. The hand-off **falls back to calling
in-context** when no worker takes the message (evicted, a test environment, or
`logoutAuth` called from the worker itself, where Chrome does not deliver a
message to the sender's own listener).

## The session-write lock

`session-write-lock.ts` (`withSessionWriteLock`, Web Locks name
`faultmaven-session-write`) is the one exclusive section shared by code that
writes a session and code that decides a stored session must go (copilot#342,
#346). Holders: the three sign-in writers (`handleStoreAuth`, the OAuth exchange,
`LocalAuthClient.storeTokens`), `reconcileSession`'s look-and-sweep, the
refresh's CAS + rotated write, and the teardown (`clearAllAuthData`). Only
storage work is held; no network call runs inside it. Nothing awaited inside
it may take it again: Web Locks are not re-entrant, which is why the repair
calls `runTeardown` rather than `clearAllAuthData`. The shared UI's storage lock
(`exclusively`, `lib/owned-storage.ts`) may be taken under this one, never the
other way round.

What the lock adds over a one-snapshot read is exclusion between a decision and
its act. The repair's snapshot alone already keeps a sign-in landing in an EMPTY
profile safe (e2e `07-sign-in-during-panel-startup` passes without the lock);
the lock is what keeps one safe when the snapshot finds real debris — a genuine
orphan or a dead row — and the sign-in lands before the sweep acts, and what
keeps a teardown's verdict check and its removal adjacent. Those windows are
pinned by `reconcile-sign-in-race.test.ts` and `teardown-stale-verdict.test.ts`,
which fail with the lock removed.

Writers wait for the lock without a bound (a sign-in that waits is late, not
lost); the teardown waits at most `TEARDOWN_LOCK_WAIT_MS`.

Without `navigator.locks` the fallback serializes within one JS context only.
Chromium's MV3 worker and pages have the API, and so do Firefox 96+ windows,
which is what the MV2 background page is.
