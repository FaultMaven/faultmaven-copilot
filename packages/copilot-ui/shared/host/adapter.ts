/**
 * The host boundary for the Copilot UI.
 *
 * `src/shared/ui` reached the extension APIs through 27 direct calls and,
 * transitively, through ~106 more in the modules it imports under `src/lib`.
 * Every one of those is a statement about the HOST — the extension — not about
 * the UI. This interface is that set of statements, named once, so a second
 * host (the Dashboard page) can answer them differently.
 *
 * Design rules, each of which a call site today violates:
 *
 * 1. NOTHING HERE IS OPTIONAL-BY-UNDEFINED. A capability a host cannot provide
 *    is modelled as a discriminated union with a reason the UI can render, not
 *    as a missing method the UI probes for. a `typeof browser` guard
 *    (CollapsibleNavigation.tsx:185, :323) is a guard that silently does
 *    nothing in the host that needs the affordance most.
 *
 * 2. `session` IS NON-NULLABLE. That is what makes "the shared UI renders no
 *    sign-in in the web host" structural rather than a branch someone can
 *    forget: there is no adapter without a session, so the UI has no state in
 *    which it must decide whether to show `AuthScreen`. Authentication happens
 *    ABOVE this boundary, in each host's own entry point.
 *
 * 3. THE UI NEVER HOLDS A REFRESH TOKEN. It asks for an access token and the
 *    host answers. Two independent token refreshers in one page rotate the
 *    same single-use refresh token against each other; the two that exist
 *    today do not even share a Web Lock name (one name in the extension,
 *    `fm-auth-refresh` in the Dashboard), so they would not exclude each other.
 *
 * This file declares the contract only. It is not wired into the extension:
 * doing that is the migration, and it happens one call site at a time.
 */
import { createContext, useContext } from 'react';

/** Values a host key-value store round-trips. */
export type StoredValue = unknown;

/**
 * Per-user, per-host key-value storage.
 *
 * Extension: extension `storage.local` (survives side-panel teardown, shared with
 * the background worker). Web: `localStorage` under a namespace prefix.
 *
 * `subscribe` exists because `useConfiguredEndpoint` needs it and because the
 * extension genuinely has two writers (background + panel). A host with one
 * writer returns a no-op unsubscribe; it does not omit the method.
 */
export interface HostStore {
  get(keys: string[]): Promise<Record<string, StoredValue>>;
  /** Rejects when anything of `items` was not stored. */
  set(items: Record<string, StoredValue>): Promise<void>;
  remove(keys: string[]): Promise<void>;
  /** Returns an unsubscribe. Fires only for keys in `keys`. */
  subscribe(keys: string[], onChange: (changed: Record<string, StoredValue>) => void): () => void;
}

/**
 * Where the backend is, and whether that can change under the UI.
 *
 * Extension: user-configured on the Options page, so it changes at runtime and
 * `subscribe` fires. Web: the origin that served the app already decided, so
 * `subscribe` never fires — but it is still called, and still returns an
 * unsubscribe, so the calling hook needs no host branch.
 */
export interface HostEndpoints {
  apiUrl(): Promise<string>;
  dashboardUrl(): Promise<string>;
  subscribe(onChange: () => void): () => void;
}

/**
 * A navigation the UI can ask for but must not perform itself.
 *
 * `dashboard(path)` is the extension `tabs` query/update/create calls in the extension
 * (SidePanelApp.tsx:313-324: focus an existing dashboard tab, else open one)
 * and a router push in the web host, which IS the dashboard.
 */
export interface HostNavigation {
  dashboard(path: string): Promise<void>;
  external(url: string): Promise<void>;
  /**
   * the extension options-page call in the extension.
   *
   * `null` in a host with no settings page of its own — and `null`, not a
   * no-op, so the UI renders no dead "Open Settings" button. Three call sites
   * (SidePanelApp.tsx:260, CollapsibleNavigation.tsx:186, :324) currently
   * render the affordance unconditionally.
   */
  settings: (() => Promise<void>) | null;
}

/**
 * What the host did about a credential the API rejected.
 *
 * Re-exported from the transport so a host implementing `HostSession` and a
 * host implementing `ApiTransport` are answering the same question with the
 * same type, rather than two look-alike unions that can drift.
 */
export type { AuthOutcome } from '../../lib/api/transport';
import type { AuthOutcome } from '../../lib/api/transport';

/**
 * The signed-in user, as the host knows them.
 *
 * There is no tenant field, and adding one would be a claim nothing checks.
 * `GET /auth/me` names no enterprise at all, and its nullable `organization`
 * is a BILLING stamp (ADR-017 D1/D2) — neither answers a question this package
 * asks. The organization id this interface used to carry was written by the
 * hosts and read by nobody, in this package or in either of them, so it is
 * gone rather than renamed (ADR-017 Phase 7a).
 */
export interface HostUser {
  id: string;
  username: string;
  displayName?: string;
  email?: string;
  roles: string[];
}

/**
 * An authenticated session, supplied BY the host.
 *
 * The UI never logs in, never stores a token, and never refreshes one. It asks
 * for a bearer token per request and the host — which owns the refresh lock,
 * the storage key and the rotation — answers.
 */
export interface HostSession {
  user: HostUser;
  /**
   * A currently-valid access token. The host refreshes as needed.
   *
   * THROWS rather than resolving null when it cannot produce one. The contract
   * is non-null on purpose: a null would hand the shared UI a decision about
   * what an absent credential means, and that decision belongs to whoever owns
   * the credential.
   *
   * WHICH throw matters, and it is the only thing the shared side branches on:
   *
   *   - `AuthenticationError` (or a subclass) — the session is OVER. The request
   *     is not sent; the caller gets it, and its recovery is `show_modal`.
   *   - `SessionSwitchedError` (exported by the package entry) — the stored
   *     session is ANOTHER user's than `user` (another account signed in, and
   *     the host has not moved this panel off the old one yet). The request is
   *     not sent and nothing is torn down. The host then reports the switch
   *     through `subscribeAuthState` as usual — the new identity, from a host
   *     that re-scopes the panel in place (the extension), or `null` from one
   *     that ends this panel's session instead (the Dashboard) (copilot#350,
   *     faultmaven-dashboard#212). A host that cannot tell users apart never
   *     throws it.
   *   - `CredentialUnavailableError` (exported by the package entry) — the
   *     host still holds `user`'s session, or could not read whether it does,
   *     but has no credential RIGHT NOW (a token expired while its renewal
   *     endpoint is down, or its storage read failed). The request is not
   *     sent, nothing moves the epoch, and the caller sees the `NetworkError`
   *     copy and retries (faultmaven#1460). Each attempt costs one call here,
   *     with its renewal (one attempt in the Dashboard, a 3-POST refresh
   *     ladder in the extension: 3 or 9 per action, up to about 26 or 78 for
   *     a keyed turn over the 660 s fallback with no upload), and no request
   *     (`ApiTransport.accessToken` gives the figures). The
   *     heartbeat is not sent either, so a session idle past the server's TTL
   *     lapses, and the first beat after the outage re-ensures it.
   *   - anything else — signed out. The request goes out header-less, and
   *     its 401 is `AuthenticationError`, keeping both the credential and the
   *     stored session and minting nothing (faultmaven#2167). The session
   *     mint itself is not sent without a bearer (faultmaven#1460).
   *
   * A plain throw means signed out; a host throws `CredentialUnavailableError`
   * for anything transient.
   */
  accessToken(): Promise<string>;
  /**
   * The API rejected the credential this session handed out.
   *
   * The shared UI reports it and stops; it does not refresh, retry with a new
   * token, or clear any storage — it holds no refresh token and has no way to
   * mint one. What a dead credential means is the host's decision, because the
   * host owns the token chain, its storage key and its rotation lock.
   *
   * The host SAYS which decision it made. `'refreshed'` means it renewed the
   * credential and the session continues, and the client retries the request
   * once with the new bearer; `'ended'` means the session is over. Without the
   * answer the client threw regardless, so a host that had just refreshed
   * successfully still got a blocking "session expired" modal whose only action
   * wiped the panel while the surrounding app stayed signed in.
   *
   * `'unavailable'` means the host could not renew the credential now but has
   * not ended the session (a 5xx or offline renewal): the request fails with
   * `CredentialUnavailableError` (a `NetworkError`), and nothing is retried at
   * once, fenced or signed out (`ApiTransport.onUnauthorized` states the cost:
   * one renewal per request attempt, times the caller's own retries). A host
   * that cannot tell a transient failure from a definitive one never answers
   * it.
   */
  onUnauthorized(): AuthOutcome | Promise<AuthOutcome>;
  /**
   * `null` when the host owns sign-out (the Dashboard has its own account
   * menu). The UI then renders no sign-out of its own rather than a second
   * one that clears half the state.
   */
  signOut: (() => Promise<void>) | null;
  /**
   * The signed-in identity changed somewhere ELSE. `null` means signed out.
   * Returns an unsubscribe.
   *
   * This is the whole of what the shared UI needed cross-context messaging for.
   * The extension had a general typed event bus over `runtime.onMessage` with
   * four event types, three of which had no emitter and no consumer; the one
   * that did carried exactly this. A bus on the adapter would have obliged
   * every host to invent a transport for messages nothing sends, so what is
   * modelled here is the fact, not the mechanism.
   *
   * Both hosts have the fact. The extension broadcasts on `runtime.onMessage`
   * when the background completes a sign-in or a sign-out lands in another
   * context. A web host has the same event whenever another tab signs out — the
   * page is still open and its credential is gone — and answers from its own
   * auth layer.
   *
   * A host where the identity genuinely cannot change under the UI returns an
   * unsubscribe and never calls back, exactly as `HostEndpoints.subscribe`
   * does, so the caller needs no branch for the difference.
   */
  subscribeAuthState(onChange: (user: HostUser | null) => void): () => void;

  /**
   * Who is signed in NOW, by the stored credential. `null` for nobody, and for somebody
   * this host does not move the panel to. Asked before the panel makes the stored data
   * `user`'s, which removes another account's; anybody but `user` is then taken as said
   * by `subscribeAuthState`. Asked under the storage lock: answer from storage alone, with
   * no request and no wait for the package, and reject when it cannot be read.
   */
  signedInUser(): Promise<HostUser | null>;
}

/**
 * Page capture: the one capability the web host cannot provide.
 *
 * A union, not an optional method, because the issue's requirement is that the
 * affordance stays VISIBLE and explains itself. `supported: false` carries the
 * text and the install link the UI renders; there is no shape in which the UI
 * can render the button and have nothing to say when it is pressed.
 *
 * Extension: `tabs.query` + `permissions.contains`/`request` +
 * `scripting.executeScript` (host/extension-page-capture.ts).
 */
export type HostPageCapture =
  | { supported: true; capture(): Promise<{ content: string; url: string }> }
  | { supported: false; reason: string; installUrl: string };

/**
 * Everything the Copilot UI needs from the environment it runs in.
 *
 * `kind` is for telemetry and copy, never for behaviour: a branch on `kind` is
 * a capability this interface failed to model, and the next host makes it
 * wrong. Branch on the capability.
 */
export interface HostAdapter {
  readonly kind: 'extension' | 'web';
  readonly store: HostStore;
  readonly endpoints: HostEndpoints;
  readonly navigation: HostNavigation;
  readonly session: HostSession;
  readonly pageCapture: HostPageCapture;
}

/**
 * The adapter members the shared UI actually consumes TODAY.
 *
 * `HostAdapter` above is the target shape. This is how much of it is wired, and
 * it widens one member per migration step. Typing the context on the wired
 * subset rather than on the whole target is what keeps each step honest: a
 * member nobody has converted yet cannot be read, so no host is obliged to
 * implement a member that nothing exercises, and no reviewer has to take
 * "it works" on trust for code with no caller.
 *
 * Every member is wired: storage, endpoints, navigation, page capture and the
 * session. When the last call site converts, `WiredHost` and `HostAdapter` are
 * the same type and this alias goes away.
 */
export type HostCapabilities = Pick<HostAdapter, 'store' | 'pageCapture' | 'endpoints'> & {
  /**
   * Only the navigation members that have a call site. `external` is in the
   * target `HostNavigation` but nothing in the shared UI asks for it yet, so no
   * host is made to implement it — same rule as the type above.
   */
  navigation: Pick<HostNavigation, 'dashboard' | 'settings'>;
};

/**
 * A host, as the Copilot shell requires one: its capabilities AND a session.
 *
 * The split is the point. Capabilities are properties of the environment and
 * are known before anyone signs in, so a host can publish them as a module
 * singleton. A session is not: it exists only once someone is authenticated.
 * Requiring both here is what makes "the shell never renders a sign-in" a
 * property of the type rather than a branch someone has to remember — there is
 * no value of this type that lacks a session, so `CopilotPanel` has no state in
 * which it would need to ask for one.
 */
export type WiredHost = HostCapabilities & Pick<HostAdapter, 'session'>;

/**
 * No default. A `useHost()` that returns a stub when no provider is mounted is
 * the fail-open shape this boundary exists to remove: the UI would render, do
 * nothing, and stay green.
 */
const HostAdapterContext = createContext<WiredHost | null>(null);

export const HostAdapterProvider = HostAdapterContext.Provider;

export function useHost(): WiredHost {
  const host = useContext(HostAdapterContext);
  if (!host) {
    throw new Error(
      'No host in context. Mount <HostAdapterProvider value={…}> above the Copilot UI.',
    );
  }
  return host;
}
