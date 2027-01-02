/**
 * The extension host's entry into the Copilot UI.
 *
 * Everything above the shared panel lives here, because everything above the
 * shared panel is host-specific: the first-run endpoint choice, the OAuth and
 * local sign-in screens, and the decision that somebody is now signed in.
 *
 * The gate is the point of the file. `CopilotPanel` takes a host whose session
 * is non-nullable, so it cannot be mounted until one exists — which means the
 * shared UI has no sign-in screen to render and no authenticated/not branch to
 * get wrong. The screens below are the extension's answer to "how does a
 * session come to exist"; the Dashboard will have a different one, and neither
 * answer reaches the panel.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { extensionHost } from './host';
import type { HostSession, HostUser, WiredHost } from '@faultmaven/copilot-ui/shared/host';
import CopilotPanel from '@faultmaven/copilot-ui/shared/ui/CopilotPanel';
import { ErrorBoundary } from '@faultmaven/copilot-ui/shared/ui/components/ErrorBoundary';
import { LoadingScreen } from '@faultmaven/copilot-ui/shared/ui/components/LoadingScreen';
import { useAppStore } from '@faultmaven/copilot-ui/lib/state/store';
import { useActiveCaseDrivenByOther } from './useActiveCaseDriver';
import {
  clearSessionEnding,
  markSessionEnding,
} from '@faultmaven/copilot-ui/lib/state/session-epoch';
import { endSessionOnRejectedCredential, readSessionAccessToken } from './host/session-credential';

import { authManager } from './auth/auth-manager';
import { logoutAuth } from './auth/auth-service';
import { installExtensionTransport } from './host';
import { EventBus, isSignedInBroadcast, type AuthStateChangedEvent } from './messaging';
import { readCompletedSignIn, readSignedInUser, subscribeExtensionAuthState } from './host/auth-state';
import { useExtensionReloadRecovery } from './useExtensionReloadRecovery';
import { createLogger } from '@faultmaven/copilot-ui/lib/utils/logger';
import { AuthScreen } from './components/AuthScreen';
import { WelcomeScreen } from './components/WelcomeScreen';

const log = createLogger('ExtensionApp');

/**
 * The identity the extension's credential carries, in the host's own shape.
 *
 * `HostUser` is what `HostSession` publishes and what the shared store holds,
 * so the mapping happens once, here, rather than the panel holding a second
 * copy of the same person under a second set of field names.
 */
function toHostUser(user: {
  user_id: string;
  username: string;
  display_name?: string;
  email?: string;
  roles?: string[];
} | null | undefined): HostUser | null {
  if (!user?.user_id) return null;
  return {
    id: user.user_id,
    username: user.username,
    displayName: user.display_name,
    email: user.email,
    roles: user.roles ?? [],
  };
}

export function ExtensionApp() {
  const hasCompletedFirstRun = useAppStore((state) => state.hasCompletedFirstRun);
  const setHasCompletedFirstRun = useAppStore((state) => state.setHasCompletedFirstRun);
  const initializingCapabilities = useAppStore((state) => state.initializingCapabilities);
  const initializeApp = useAppStore((state) => state.initializeApp);
  const currentUser = useAppStore((state) => state.currentUser);
  const setSignedInUser = useAppStore((state) => state.setSignedInUser);
  const applyHostAuthState = useAppStore((state) => state.applyHostAuthState);

  // Only the case's driver writes it (ADR-020, fm#1898). The list holds only
  // cases this user drives, but the open case can be reassigned away while it
  // is open, and a restored last case arrives without a list row, so this host
  // says when the open case is someone else's to drive — and then takes it
  // out of the sidebar. Computed from the open case and the CURRENT user's id
  // on every render, so it covers each way a case becomes current (list click,
  // restored last case, a case created here) and re-evaluates when the
  // signed-in user changes.
  const activeCaseDrivenByOther = useActiveCaseDrivenByOther(currentUser?.id);

  // Set when a deliberate sign-out could not be confirmed to have ended every
  // session for the account. Not an error — the local sign-out succeeded — but
  // the Dashboard runs on its own token chain and may still be signed in, so
  // saying nothing would report a reach this client never verified. It lives
  // here rather than in the shared store because the screen that renders it,
  // and the sign-out that produces it, are both the extension's.
  const [signOutNotice, setSignOutNotice] = useState<string | null>(null);

  // Bootstrap moved up with the gate that consumes it: first-run status and
  // backend capabilities are what this component branches on.
  useEffect(() => {
    initializeApp();
  }, [initializeApp]);

  // WHO IS SIGNED IN is the host's question, because the host owns the
  // credential. Asked once at startup; `setSignedInUser` rather than
  // `applyHostAuthState` because there is no prior identity here for this to be
  // a change FROM, and treating startup as an identity switch would reload the
  // panel on every launch.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        // Repair before reading. A stored session with no live credential behind
        // it reads as signed in to everything that looks, and nothing else
        // removes it — a pre-fix build left exactly that, and an upgrading user
        // carries it across. Explicit and once, here, rather than as a side
        // effect of the getters below: those are asked by a reload detector and
        // by a name renderer, neither of which should be able to sign anyone out.
        // ONE pass. Reconcile returns the state it just validated, so the
        // identity comes from that rather than from further reads of the same
        // storage.
        const authState = await authManager.reconcileSession();
        const user = authManager.userFromAuthState(authState);
        if (!cancelled) setSignedInUser(toHostUser(user));
      } catch (error) {
        log.error('Auth check failed', error);
        if (!cancelled) setSignedInUser(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [setSignedInUser]);

  // A sign-in completed in ANOTHER context — the background's OAuth callback or
  // the dashboard bridge — while nobody is signed in here.
  //
  // Only while signed out: once the panel is mounted it subscribes through
  // `session.subscribeAuthState` and would otherwise see every change twice.
  // The sign-in screen has a listener of its own, but it is not mounted during
  // startup, which is the window this covers.
  useEffect(() => {
    if (currentUser) return;
    return EventBus.on<AuthStateChangedEvent>('auth_state_changed', (event) => {
      applyHostAuthState(isSignedInBroadcast(event) ? toHostUser(event.authState?.user) : null);
    });
  }, [currentUser, applyHostAuthState]);

  /**
   * The extension's session, assembled from the identity above.
   *
   * Memoised on the fields it reads rather than on the object: the store hands
   * back a fresh object on some updates, and a new host identity would re-run
   * every effect in the panel that depends on the host.
   */
  const session: HostSession | null = useMemo(() => {
    if (!currentUser) return null;
    return {
      user: currentUser,
      // The panel never holds a refresh token; it asks for a bearer and the
      // host answers. TokenManager owns the rotation and its lock.
      //
      // Throws rather than resolving null: a null would put the panel back in
      // the business of deciding what an absent credential means, which is the
      // decision this boundary exists to keep on the host's side.
      //
      // The act-site lives in `host/session-credential.ts`: it is a contract two
      // test harnesses also model, and inline copies of it drifted.
      // For this panel's user — see readSessionAccessToken (copilot#350).
      accessToken: () => readSessionAccessToken(currentUser.id),
      // The extension owns sign-out because it owns the credential. The panel
      // tears down its own state and asks for this; nothing about the token
      // chain, its storage key or its revocation reaches the panel.
      //
      // logoutAuth() ALWAYS destroys the local credential in its finally, so a
      // failed POST (offline, a 401) only means the best-effort server-side
      // revocation did not land. It also broadcasts, which is what tells the
      // OTHER contexts; this one is told by the call returning. The one
      // exception is a stored session that is another user's (#350): the host
      // signs NOBODY out, and the panel moves to that user instead.
      signOut: async () => {
        let allSessionsEnded = false;
        try {
          const outcome = await logoutAuth(currentUser.id);
          if (outcome.sessionSwitched) {
            // Another user's session is stored (#350 review): the host signed
            // nobody out. Move the panel to them — once their sign-in is
            // complete; while it is still purging, the auth-state watch moves
            // it when it completes.
            const switchedTo = await readCompletedSignIn();
            if (switchedTo) applyHostAuthState(toHostUser(switchedTo));
            return;
          }
          ({ allSessionsEnded } = outcome);
          log.info('Logout successful', { allSessionsEnded });
        } catch (error) {
          log.warn('Backend logout failed; completing local sign-out anyway', error);
        }
        // Pessimistic: a throw, or an unconfirmed outcome, leaves the notice
        // set. The local sign-out succeeded either way; what is unknown is
        // whether it reached the user's other client.
        setSignOutNotice(
          allSessionsEnded
            ? null
            : 'Signed out here. We could not confirm your other FaultMaven sessions ended — if you were signed in to the Dashboard, sign out there too.',
        );
        applyHostAuthState(null);
      },
      // A hard 401 whose bearer this signature cannot name. The API client does
      // not come through here: the extension's transport sends a 401 straight
      // to `endSessionOnRejectedCredential` WITH the bearer the request
      // carried, so a verdict on a session a sign-in has since replaced stands
      // down (copilot#346). This is the same act-site, unconditional for want
      // of the bearer — clearing ALL local auth data, the token keys included,
      // is what stops a stale refresh_token silently re-authenticating.
      onUnauthorized: () => endSessionOnRejectedCredential(null, null),
      // Runtime messaging and the credential key disappearing — both the
      // extension's own transports, both meaning the same thing, and neither
      // named on the other side of the boundary. What crosses is the fact: who
      // is signed in now, or nobody.
      signedInUser: async () => toHostUser(await readSignedInUser()),
      subscribeAuthState: (onChange) => subscribeExtensionAuthState(toHostUser, onChange),
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    currentUser?.id,
    currentUser?.username,
    currentUser?.displayName,
    currentUser?.email,
    currentUser?.roles?.join(','),
    applyHostAuthState,
  ]);

  const host: WiredHost | null = useMemo(
    () => (session ? { ...extensionHost, session } : null),
    [session],
  );

  // The API layer is free functions, so the host installs its transport rather
  // than the panel threading it down. Installed before the panel renders, and
  // re-installed when the session changes, so a request can never go out with
  // the previous account's bearer.
  //
  // The store and endpoints are NOT installed here: they are properties of the
  // context, not of the session, and the entry point installs them before React
  // mounts — the app-state bootstrap above reads the store in the very first
  // effect, which an installing effect would be racing.
  useEffect(() => {
    if (session) installExtensionTransport(session);
  }, [session]);

  // Recovering conversations after an extension reload is the extension's
  // question — a web page has no reload to detect and no `runtime.id` to detect
  // it with. It runs BEFORE the panel mounts, which is the order the shared hook
  // used to run it in when it did both jobs: recovery writes storage, hydration
  // reads it, and racing them would hydrate the pre-recovery state.
  const isRecovering = useExtensionReloadRecovery(session?.user.id);

  /**
   * Somebody is now signed in — re-enter the panel against the new identity.
   *
   * SYNCHRONOUS, and that is the point. This used to sleep 100ms first ("small
   * delay to ensure storage sync completes", af53ba3), which guarded nothing:
   * every path that reaches here has already AWAITED the credential write.
   * `LocalAuthClient.signIn/register` await `storeTokens` — the `storage.set`,
   * the key removals and `enforceUserDataScope` — before returning to
   * `LocalLoginForm`; the OAuth callback and the dashboard bridge both await the
   * same work in the background worker before emitting the broadcast this screen
   * listens for. The sleep bought no ordering that the awaits had not already
   * bought.
   *
   * What it did buy was a continuation that outlived its caller. Nothing awaits
   * `onAuthSuccess`, so the DOM call landed 100ms later with no guarantee the
   * component — or, under Vitest, the jsdom environment — was still there: CI
   * failed on `ReferenceError: window is not defined` from this line, after all
   * 114 test files had passed (#277). Reloading a document that is already being
   * replaced is the same shape in production.
   *
   * A mounted-ref guard would have narrowed that window; removing the wait
   * closes it, because there is no longer a post-await point to reach.
   */
  const handleAuthSuccess = useCallback(() => {
    log.info('Authentication successful, reloading the panel');
    // Mark teardown BEFORE reloading so the store's beforeunload handler cancels
    // the pending debounced persist instead of flushing a prior user's
    // just-purged residue back to storage (#164). Same discipline as the
    // reload path in the auth slice.
    markSessionEnding();
    try {
      window.location.reload();
    } catch (error) {
      // A failed reload is NOT a failed sign-in, and both ways of letting it
      // say so are wrong. `LocalLoginForm` calls us inside its own `try`, whose
      // catch renders `setError(...)` — so a throw here reports "Login failed"
      // over a session that is live, with the credential written and the prior
      // user's data already purged. Moving the call outside that `try` only
      // swaps it for an unhandled rejection off an un-awaited async handler,
      // which is the shape #277 was.
      //
      // Reloading a same-origin extension page does not throw, so this is a
      // seam rather than a path. Logged, never swallowed silently, and the
      // session is left alone.
      log.error('Panel reload failed after a successful sign-in', error);
      // And TAKE THE MARK BACK. `markSessionEnding()` is a promise that this
      // document is going away; the catch is proof that it is not. The flag
      // gates the whole debounced persist, not just the beforeunload flush, and
      // the only other place that clears it is a store write the local sign-in
      // path never performs — it broadcasts nothing, so the reload IS the
      // hand-off. Left set, the panel stays up with persistence dead for the
      // life of the document.
      clearSessionEnding();
    }
  }, []);

  // The capabilities gate is ONE-WAY: it covers startup, then stands down.
  //
  // CopilotPanel bootstraps on mount as well, and it has to — a host that
  // embeds it has no entry above it to do that, and the Dashboard is one. But
  // `loadCapabilities` raises `initializingCapabilities` while it runs, so a
  // gate that kept reacting would swap the panel for this loading screen and
  // UNMOUNT the component that made the call. The remount would call it again:
  //
  //   mount → initializeApp → the flag goes true → the entry swaps the panel
  //   for the loading screen → unmount → capabilities settle → the flag goes
  //   false → remount → initializeApp → …
  //
  // The panel remounted for as long as the renderer survived, refetching
  // capabilities every cycle, and the side-panel document died under it (#251).
  //
  // Latching startup rather than de-duplicating the bootstrap is deliberate.
  // CapabilitiesManager serves a degraded result (cache, or a fabricated
  // fallback) when the fetch fails and records that it did, precisely so the
  // NEXT call re-detects a recovered backend. A once-per-page-load guard on
  // `initializeApp` would defeat that: on the Dashboard the panel remounts on
  // every tab switch within one page load, and the fabricated
  // `self-hosted`/`localhost:3333` capabilities would stick for the session.
  //
  // A ref, not state: it only ever goes false → true, and nothing needs to
  // re-render when it flips — the render that sets it is already the render
  // that stops gating.
  const startupSettled = useRef(false);
  if (hasCompletedFirstRun !== null && !initializingCapabilities) {
    startupSettled.current = true;
  }

  // Order preserved from the single component this was split out of: first run,
  // then bootstrap, then sign-in. Checking capabilities before authentication is
  // what stops the sign-in screen flashing during startup.
  if (hasCompletedFirstRun === false) {
    return (
      <ErrorBoundary>
        <WelcomeScreen onComplete={() => setHasCompletedFirstRun(true)} />
      </ErrorBoundary>
    );
  }

  if (hasCompletedFirstRun === null || (initializingCapabilities && !startupSettled.current)) {
    return (
      <ErrorBoundary>
        <LoadingScreen message="Connecting to FaultMaven..." />
      </ErrorBoundary>
    );
  }

  if (!host) {
    return (
      <ErrorBoundary>
        <AuthScreen
          onAuthSuccess={handleAuthSuccess}
          signOutNotice={signOutNotice}
          onDismissSignOutNotice={() => setSignOutNotice(null)}
        />
      </ErrorBoundary>
    );
  }

  if (isRecovering) {
    return (
      <ErrorBoundary>
        <LoadingScreen message="Recovering session..." />
      </ErrorBoundary>
    );
  }

  return <CopilotPanel host={host} readOnly={activeCaseDrivenByOther} />;
}

export default ExtensionApp;
