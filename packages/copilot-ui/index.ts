/**
 * `@faultmaven/copilot-ui` — the Copilot UI, and the host contract it runs
 * against.
 *
 * WHAT A HOST NEEDS is everything below and nothing else. A host builds an
 * object satisfying `HostAdapter`, installs the two module singletons for the
 * plain modules that cannot read React context, and mounts `CopilotPanel` with
 * a session. There is no sign-in in this tree, no token, no `browser` — those
 * are the host's, and the types here are what say so.
 *
 * Deep subpaths resolve as well, because the extension in this repository
 * implements the host and needs the pieces the panel is assembled from. THIS
 * file is the supported surface for a second host; a Dashboard importing
 * `@faultmaven/copilot-ui/lib/...` is reaching past the contract.
 */

/** The shell. Takes a host whose session is non-nullable, so it renders no sign-in. */
export { default as CopilotPanel } from './shared/ui/CopilotPanel';
export { default } from './shared/ui/CopilotPanel';
export type { CopilotPanelProps, InitialCase, PanelChrome } from './shared/ui/CopilotPanel';
/**
 * The class the package's stylesheet is scoped to. Every rule in
 * `@faultmaven/copilot-ui/styles/globals.css` sits inside it, so importing that
 * stylesheet cannot restyle the rest of a host's application.
 */
export { PANEL_ROOT_CLASS } from './shared/ui/CopilotPanel';

/** The transcript on its own, for a host embedding the conversation alone. */
export { ChatInterface } from './shared/ui/components/ChatInterface';

/** The host contract. */
export {
  HostAdapterProvider,
  useHost,
} from './shared/host';
export type {
  AuthOutcome,
  HostAdapter,
  HostCapabilities,
  HostEndpoints,
  HostNavigation,
  HostPageCapture,
  HostSession,
  HostStore,
  HostUser,
  StoredValue,
  WiredHost,
} from './shared/host';

/**
 * The Dashboard-panel advertisement: a page that renders the panel itself says
 * so, and the extension's side panel stands down on that tab. One definition,
 * because a copy in either repository can drift while both stay green — and the
 * subtle half is the predicate, where the empty string and `"false"` do not
 * advertise.
 */
export {
  DASHBOARD_PANEL_ATTR,
  DASHBOARD_PANEL_MESSAGE,
  DASHBOARD_PANEL_WITHDRAWN_MESSAGE,
  dashboardAdvertisesPanel,
} from './contract';

/**
 * How a host hands its answers to the modules that cannot ask React for them —
 * the Zustand store, its slices, the session machinery, the credential-free
 * request path. Installed once per context, at the host's entry point, before
 * anything reads them; reads before installation throw, because a request that
 * silently went out unauthenticated or to the wrong origin is the failure this
 * boundary exists to prevent.
 */
export { setHostStore, getHostStore, clearHostStore } from './lib/host-store';
export { setHostEndpoints, getHostEndpoints, clearHostEndpoints } from './lib/host-endpoints';
export { setApiTransport, getApiTransport, clearApiTransport, hasApiTransport } from './lib/api/transport';
export type { ApiTransport } from './lib/api/transport';

/** The host's word that an account has signed out, with or without a panel mounted. */
export { accountSignedOut } from './lib/state/store';
/** For a host that deleted a case: takes it, and no other, out of what is stored for the account and out of this page's later saves. */
export { forgetStoredCase } from './lib/state/forget-case';

/**
 * WHICH keys a FaultMaven session occupies — and therefore what ending one
 * clears.
 *
 * A host's transport still answers `clearSession()`, though the package no
 * longer calls it (kept until its retirement from the host contract,
 * faultmaven#2166). The only way to answer it without this is to restate the
 * key list. Four copies of that list already existed once and had drifted over
 * whether `clientId` survives; the answer is here, in the module that WRITES
 * them, and a host delegates rather than repeating it.
 */
export { clearPersistedSession } from './lib/api/session-core';
export type { ClearPersistedSessionOptions } from './lib/api/session-core';

/**
 * What a host's `session.accessToken()` throws when its stored credential is
 * ANOTHER user's than the session's (copilot#350): the request is not sent and
 * nothing is torn down. Re-exported, never copied — `getAuthHeaders` tells it
 * apart with `instanceof`, so a host must throw this very class. The extension
 * reaches it by path; a host outside this repository has only the entry
 * (faultmaven-dashboard#212).
 */
export { SessionSwitchedError } from './lib/errors/types';

/**
 * What a host's `session.accessToken()` throws when it still holds this user's
 * session but has no credential right now (a token expired while its renewal
 * endpoint is down): the request is not sent, and the caller sees a
 * `NetworkError` (faultmaven#1460). The very class, for the same `instanceof`.
 */
export { CredentialUnavailableError } from './lib/errors/types';

/** The shapes a host renders or hands in. */
export type { UserCase, UserCaseState, Message, CaseDetail } from './types/case';
export type { OptimisticConversationItem, PendingOperation } from './lib/optimistic';
